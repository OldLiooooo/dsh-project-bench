// PM 轮换（ADR-0005）：交接文档 + 旧 PM 归档 + 新 PM 继承。
//
// 为什么需要这个模块
// ----------------
// lumio 的 PM 会话 `session-bdbd31d7…` 跑了 978 轮 / 9 天，真实上下文中位数 44 万 token。
// 这类「永生的 PM 会话」必然被 compaction 反复砍，而 PM 又**没有**任何交接机制：
// `bindPmSession` 只把旧 PM 行标 ended，新 PM 从零开始，只能靠 L0（进度）+ 摘要（如果有）。
// 结果是「换人 = 失忆」，于是没人敢换，上下文越滚越大。
//
// 本模块把「换 PM」做成和参考实现（淋雨家工作台 §五 换会话与归档）一致的**原子操作**：
//   ① 写交接（进度 / 下一步 / 卡点 / 用户最新指令）
//   ② 旧 PM 归档（DB status='archived' + DSH 会话真归档，不只是改名）
//   ③ 新 PM 继承（首步 L2 注入交接正文）
//
// 三条硬规则（都来自实测教训）
// --------------------------
// 1. **改名 ≠ 归档**。只改 DB 状态，旧会话还挂在侧边栏里，用户下次点进去就在一个
//    死会话里接着聊。必须调 DSH 的 `workspaceRegistry.archiveSession`。
// 2. **不能没有交接就换**。没有交接的轮换 = 记忆断档；所以没写交接时**自动生成**一份
//    确定性交接（从 DB 推导），保证新 PM 至少知道「在办什么、谁在跑、卡在哪」。
// 3. **先落 DB 再归档会话**。`archiveSession(stopActivity:true)` 会停掉正在跑的会话 ——
//    而调用方往往就是那个会话自己。顺序反了会「人停了、账没记」。
import { newId } from './util.js'

/** 交接文档的逻辑键。固定一个，每轮换写新版本（文档只增不改）。 */
export const HANDOVER_LOGICAL_KEY = 'handoff/pm-handover'
export const HANDOVER_TITLE = 'PM 交接'

/** 交接正文里「上一任自由文本」的上限。再长就是写小说，L2 也装不下。 */
const HANDOVER_TEXT_MAX = 2000
/** L2 注入时的字符上限（L2 总预算 900 token，交接要占大头但不能吃光）。 */
export const HANDOVER_PREVIEW_MAX = 700

function oneLine(value, limit) {
  const text = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim()
  if (text.length <= limit) return text
  return text.slice(0, limit - 1) + '…'
}

function agoText(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '未知'
  const min = Math.round(ms / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return min + ' 分钟前'
  const hour = Math.round(min / 60)
  if (hour < 48) return hour + ' 小时前'
  return Math.round(hour / 24) + ' 天前'
}

/**
 * 从 DB 确定性推导「交接必须包含的事实」。
 * 全部只读；任何一段查不出来就降级为空，绝不让交接整体失败。
 * @returns {{stage:string, progress:string, slices:object, sessions:object[], decisions:object[]}}
 */
export function collectFacts(db, deps) {
  const store = deps.store
  const facts = { stage: '', progress: '', slices: { total: 0, inFlight: 0, blocked: 0 }, sessions: [], decisions: [] }
  try {
    const stages = db.db.prepare('SELECT key, name, gate, status FROM stages WHERE project_id = ? ORDER BY position ASC').all(db.projectId)
    const active = stages.find(function (row) { return row.status === 'active' })
    if (active) facts.stage = active.key + ' ' + active.name + '｜门禁 ' + (active.gate || '-')
  } catch (error) { /* 阶段表缺失时留空 */ }
  try {
    const rows = db.db.prepare('SELECT status, COUNT(*) AS n FROM slices WHERE project_id = ? GROUP BY status').all(db.projectId)
    const by = new Map()
    for (const row of rows) by.set(String(row.status), Number(row.n))
    const verified = by.get('verified') || 0
    const done = by.get('done') || 0
    const inFlight = (by.get('in_progress') || 0) + (by.get('review') || 0)
    const blocked = by.get('blocked') || 0
    const open = by.get('open') || 0
    const total = verified + done + inFlight + blocked + open
    facts.slices = { total, inFlight, blocked, open }
    facts.progress = total === 0
      ? '（还没有切片）'
      : '已验收 ' + verified + '/' + total + '(' + Math.round((verified / total) * 100) + '%)'
        + (done > 0 ? '｜已交付未验收 ' + done : '')
        + (blocked > 0 ? '｜阻塞 ' + blocked : '')
  } catch (error) { /* 同上 */ }
  try {
    const rows = store.listSessions(db, { status: 'active' })
    const now = Date.now()
    facts.sessions = rows
      .filter(function (row) { return row.kind === 'task' || row.kind === 'qa' })
      .slice(0, 12)
      .map(function (row) {
        let liveness = ''
        try {
          const live = store.sessionLiveness(row)
          liveness = live.state + (live.ageMs ? '·' + agoText(live.ageMs) : '')
        } catch (error) { liveness = 'unknown' }
        return { name: row.name, kind: row.kind, role: row.role, sliceId: row.sliceId, liveness }
      })
  } catch (error) { /* 同上 */ }
  try {
    facts.decisions = store.listDecisions(db, { status: 'pending' }).slice(0, 5).map(function (row) {
      return { title: row.title, question: oneLine(row.question, 80) }
    })
  } catch (error) { /* 同上 */ }
  return facts
}

/**
 * 渲染交接正文。确定性事实在前，上一任的自由文本在后。
 * @param {object} facts collectFacts 的返回
 * @param {object} input {text, reason, fromName, at, rotation}
 */
export function renderHandover(facts, input = {}) {
  const at = input.at || new Date().toISOString()
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  const lines = []
  lines.push('# PM 交接')
  lines.push('')
  lines.push('> 自动生成于 ' + at
    + (input.fromName ? '｜上一任：' + input.fromName : '')
    + (Number.isFinite(Number(input.rotation)) ? '｜第 ' + input.rotation + ' 次轮换' : ''))
  lines.push('')
  lines.push('## 当前状态（由项目库确定性推导，不是自述）')
  if (facts.stage) lines.push('- 阶段：' + facts.stage)
  if (facts.progress) lines.push('- 进度：' + facts.progress)
  lines.push('- 在办切片：' + facts.slices.inFlight + ' 个在做/待验收｜阻塞 ' + (facts.slices.blocked || 0) + '｜未开始 ' + (facts.slices.open || 0))
  if (facts.sessions.length > 0) {
    lines.push('- 活跃任务会话（' + facts.sessions.length + '）：')
    for (const session of facts.sessions) {
      lines.push('  - ' + session.name + '（' + (session.role || session.kind) + (session.liveness ? '｜' + session.liveness : '') + '）')
    }
  } else {
    lines.push('- 活跃任务会话：无')
  }
  if (facts.decisions.length > 0) {
    lines.push('- 待决策（' + facts.decisions.length + '）：')
    for (const decision of facts.decisions) lines.push('  - ' + decision.title + '｜' + decision.question)
  } else {
    lines.push('- 待决策：无')
  }
  if (text) {
    lines.push('')
    lines.push('## 上一任 PM 的话（下一步 / 卡点 / 用户最新指令）')
    lines.push(text.length > HANDOVER_TEXT_MAX ? text.slice(0, HANDOVER_TEXT_MAX) + '\\n（已截断）' : text)
  }
  if (input.reason) {
    lines.push('')
    lines.push('换人原因：' + oneLine(input.reason, 300))
  }
  lines.push('')
  lines.push('## 接手须知')
  lines.push('- 你就是本项目的 PM，上一任已归档。先读本交接，再按 L0 的进度推进。')
  lines.push('- 上表「活跃任务会话」是**当前还在跑**的，不要重复派同（切片,角色）的会话。')
  lines.push('- 若你判断该轮换了，用 `session_rotate_pm` 写交接并让位；上下文吃紧时先交接比硬撑好。')
  return lines.join('\n')
}

/** 取最新一版交接文档。 */
export function latestHandover(db, deps) {
  try {
    const doc = deps.docs.findDocumentByLogicalKey(db, HANDOVER_LOGICAL_KEY)
    if (!doc) return undefined
    const version = deps.docs.getDocVersion(db, doc.id, doc.currentVersion)
    return {
      docId: doc.id,
      version: doc.currentVersion,
      title: doc.title,
      content: version ? String(version.content || '') : '',
      createdAt: version ? version.createdAt : doc.updatedAt,
      updatedAt: doc.updatedAt,
    }
  } catch (error) {
    return undefined
  }
}

/**
 * 写一版交接（没有文档就新建）。
 * 必须在调用方的事务内调用（db.tx 可嵌套）。
 * @returns {{docId:string, version:number, created:boolean}}
 */
export function writeHandover(db, deps, input = {}) {
  const facts = collectFacts(db, deps)
  const content = renderHandover(facts, input)
  const existing = deps.docs.findDocumentByLogicalKey(db, HANDOVER_LOGICAL_KEY)
  if (existing) {
    const result = deps.docs.writeDocumentVersion(db, {
      docId: existing.id,
      content: content,
      title: HANDOVER_TITLE,
      authorSession: input.authorSession,
    })
    return { docId: existing.id, version: result.version.version, created: result.created }
  }
  const doc = deps.docs.createDocument(db, {
    type: 'handoff',
    logicalKey: HANDOVER_LOGICAL_KEY,
    title: HANDOVER_TITLE,
    ownerSession: input.authorSession,
  })
  const result = deps.docs.writeDocumentVersion(db, {
    docId: doc.id,
    content: content,
    title: HANDOVER_TITLE,
    authorSession: input.authorSession,
  })
  return { docId: doc.id, version: result.version.version, created: true }
}

/**
 * 把 L2 用的交接预览裁到预算内。
 * 裁的时候**保头部**（当前状态）和**保「上一任 PM 的话」这一段**，其余按顺序丢：
 * 新 PM 最需要的是「在办什么」和「上一任交代了什么」，不是历史事件。
 */
export function handoverPreview(content, maxChars = HANDOVER_PREVIEW_MAX) {
  const text = typeof content === 'string' ? content.trim() : ''
  if (!text) return ''
  if (text.length <= maxChars) return text
  const blocks = text.split('\n')
  const out = []
  let used = 0
  let dropped = 0
  for (const line of blocks) {
    // 跳过一级标题与空行（L2 自己有标题，重复占预算）
    if (/^#\s/.test(line)) continue
    if (line.trim() === '' && out.length === 0) continue
    const cost = line.length + 1
    if (used + cost > maxChars) { dropped += 1; continue }
    out.push(line)
    used += cost
  }
  const joined = out.join('\n').trim()
  return (dropped > 0 ? '（交接已按预算裁剪，全文用 doc_get 取）\n' : '') + joined
}

/**
 * 归档一个 DSH 会话（真归档：从侧边栏隐藏）。
 *
 * 为什么必须做：只把 DB 行标 archived，DSH 侧那条会话还在侧边栏里，用户下次点进去
 * 就在一个「工具面已关闭」的死会话里接着聊 —— 参考实现把它列为「手工会漏的三处」之一。
 *
 * 容错：
 * - 服务不可用（headless/CLI/profile 没挂 workspaceRegistry）→ 返回 {archived:false, reason:'no-service'}
 * - 会话未知（已删/从未落盘）→ 返回 {archived:false, reason:'unknown-session'}
 * - 会话仍有活动 → 带 stopActivity 重试一次（参考实现实测：不带就一直失败）
 * @returns {Promise<{archived:boolean, reason?:string, activity?:unknown}>}
 */
export async function archiveDshSession(ctx, dshSessionId) {
  if (!dshSessionId) return { archived: false, reason: 'no-session-id' }
  let ws
  try {
    ws = ctx && typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
  } catch (error) { ws = undefined }
  if (!ws || typeof ws.archiveSession !== 'function') return { archived: false, reason: 'no-service' }
  try {
    await ws.archiveSession(dshSessionId)
    return { archived: true }
  } catch (first) {
    const code = first && first.constructor ? first.constructor.name : ''
    if (code === 'WorkspaceUnknownSessionError') return { archived: false, reason: 'unknown-session' }
    if (code !== 'WorkspaceActiveSessionError') {
      return { archived: false, reason: 'error', message: String(first && first.message ? first.message : first) }
    }
    // 还有活动（最典型：会话自己归档自己）→ 带 stopActivity 再试一次。
    try {
      await ws.archiveSession(dshSessionId, { stopActivity: true })
      return { archived: true, stopped: true }
    } catch (second) {
      return { archived: false, reason: 'active-after-retry', message: String(second && second.message ? second.message : second) }
    }
  }
}

/** 项目级轮换序号（写 project_meta，跨进程可见）。 */
export function rotationCounter(db) {
  try {
    return Number(db.getMeta('pm.rotation') || 0)
  } catch (error) {
    return 0
  }
}

export function bumpRotation(db) {
  const next = rotationCounter(db) + 1
  try { db.setMeta('pm.rotation', String(next)) } catch (error) { /* meta 写失败不影响轮换主体 */ }
  return next
}

// ---------------------------------------------------------------------------
// 上下文压力（给面板的「交接换人」按钮报警用）
// ---------------------------------------------------------------------------
//
// 为什么不落库：这是**每步都会变**的观测值，写 SQLite 是纯写放大；重启后第一步就会重算。
// 为什么不由 client 读 contextPressure 投影：那个投影 `wire.summary === false`，
// 不在会话列表快照里，只有会话作用域的按需 wire 才有 —— 面板组件拿不到。
// 所以 Host 在 `session/event` 里顺手记（assistant/message 带 usage，request/context 带窗口），
// 面板从已有的 /snapshot 读，零额外请求。
const PRESSURE_LIMIT = 64
const pressureBySession = new Map()

/** 记录一步的真实上下文占用（= 输入 + 缓存读写，不含输出）。 */
export function noteUsage(dshSessionId, usage) {
  if (!dshSessionId || !usage) return
  const tokens = (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0) + (Number(usage.cacheWriteTokens) || 0)
  if (tokens <= 0) return
  const prev = pressureBySession.get(dshSessionId) || {}
  if (prev.tokens === tokens) return
  if (pressureBySession.size >= PRESSURE_LIMIT && !pressureBySession.has(dshSessionId)) {
    const oldest = pressureBySession.keys().next().value
    if (oldest !== undefined) pressureBySession.delete(oldest)
  }
  pressureBySession.set(dshSessionId, Object.assign({}, prev, { tokens: tokens, at: Date.now() }))
}

/** 记录模型窗口（来自 request/context 事件）。 */
export function noteContextWindow(dshSessionId, contextWindow) {
  const window = Number(contextWindow)
  if (!dshSessionId || !Number.isFinite(window) || window <= 0) return
  const prev = pressureBySession.get(dshSessionId) || {}
  if (prev.window === window) return
  pressureBySession.set(dshSessionId, Object.assign({}, prev, { window: window }))
}

/**
 * 读某会话的压力读数。
 * @returns {{tokens:number, window?:number, percent?:number, level:'ok'|'warn'|'critical', at?:number}|null}
 */
export function readPressure(dshSessionId, thresholds = {}) {
  if (!dshSessionId) return null
  const raw = pressureBySession.get(dshSessionId)
  if (!raw || !raw.tokens) return null
  const warn = Number.isFinite(thresholds.warn) ? thresholds.warn : 0.7
  const critical = Number.isFinite(thresholds.critical) ? thresholds.critical : 0.85
  const window = raw.window
  const percent = Number.isFinite(window) && window > 0 ? raw.tokens / window : undefined
  const level = percent === undefined ? 'ok' : percent >= critical ? 'critical' : percent >= warn ? 'warn' : 'ok'
  return { tokens: raw.tokens, window: window, percent: percent, level: level, at: raw.at }
}

/** 测试/dispose 用。 */
export function resetPressure() {
  pressureBySession.clear()
}

export { newId as _newId }
