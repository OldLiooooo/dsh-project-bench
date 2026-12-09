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
import { renderHandover, handoverPreview, HANDOVER_PREVIEW_MAX } from './pm-handover-render.js'
// 渲染实现搬到 pm-handover-render.js（10 节模板），这里保持旧导出路径不变。
export { renderHandover, handoverPreview, HANDOVER_PREVIEW_MAX }

/** 交接文档的逻辑键。固定一个，每轮换写新版本（文档只增不改）。 */
export const HANDOVER_LOGICAL_KEY = 'handoff/pm-handover'
export const HANDOVER_TITLE = 'PM 交接'

/** L2 注入时的字符上限（L2 总预算 900 token，交接要占大头但不能吃光）。 */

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
export async function archiveDshSession(ctx, dshSessionId, options = {}) {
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
    // 同时看 error.name 与 constructor.name：真实 DSH 抛的是类实例（constructor.name 命中），
    // 而测试/替身可能只给 name。两个都认，避免把「有活动」误判成「未知错误」。
    const ctorName = first && first.constructor ? String(first.constructor.name || '') : ''
    const ownName = first && first.name ? String(first.name) : ''
    const isUnknown = ctorName === 'WorkspaceUnknownSessionError' || ownName === 'WorkspaceUnknownSessionError'
    const isActive = ctorName === 'WorkspaceActiveSessionError' || ownName === 'WorkspaceActiveSessionError'
    const name = isUnknown ? 'WorkspaceUnknownSessionError' : isActive ? 'WorkspaceActiveSessionError' : (ctorName || ownName)
    if (isUnknown) return { archived: false, reason: 'unknown-session' }
    if (!isActive) {
      return { archived: false, reason: 'error', message: String(first && first.message ? first.message : first) }
    }
    // 会话还有活动。
    //
    // ADR-0005 §2.8（P0，实测事故 2026-12-09 15:01）：这里原先无条件带 stopActivity 重试，
    // 结果 `workspace/session-stop` 把**该 PM 树下的在飞任务会话一起停了** —— 交接一次，
    // 两个正在跑的 QA/码农被标 interrupted。交接不能以杀掉别人的活为代价。
    //
    // 现在的规则：先看它还有没有活的子会话。
    //   有 → 不归档、不停（宁可它在侧边栏里留着，工具面反正已经关了），返回 has-live-children；
    //   没有 → 才带 stopActivity 重试（此时停的是这条会话自己，无连带）。
    const children = await liveChildrenOf(ctx, dshSessionId)
    if (children === undefined) {
      return { archived: false, reason: 'active-unknown-children' }
    }
    if (children.length > 0) {
      return { archived: false, reason: 'has-live-children', children: children.slice(0, 8) }
    }
    if (options.allowStop === false) {
      return { archived: false, reason: 'active-not-stopped' }
    }
    try {
      await ws.archiveSession(dshSessionId, { stopActivity: true })
      return { archived: true, stopped: true }
    } catch (second) {
      return { archived: false, reason: 'active-after-retry', message: String(second && second.message ? second.message : second) }
    }
  }
}

/**
 * 列出某会话当前还活着的子会话。
 * 用只读目录（listChildren）；服务不可用或调用失败返回 undefined，表示「判定不出来」——
 * 调用方必须按「可能有活」处理（宁可不归档，也不要误杀）。
 */
async function liveChildrenOf(ctx, dshSessionId) {
  const subagents = ctx && ctx.subagents
  if (!subagents || typeof subagents.listChildren !== 'function') return undefined
  let list
  try { list = await subagents.listChildren(dshSessionId) } catch (error) { return undefined }
  if (!Array.isArray(list)) return undefined
  // 只读目录给的是「持久化子会话清单」，里面可能有已结束的；保守起见按「有清单就算有活」处理，
  // 因为这一步的代价是「不归档」（可接受），误判成没有则会杀会话（不可接受）。
  return list
}

// ---------------------------------------------------------------------------
// 待交接请求（ADR-0005 §2.8）
// ---------------------------------------------------------------------------
//
// 为什么需要它：面板「交接换人」是给当前 PM 发一条消息让它写交接。但消息是**持久**的 ——
// 实测（2026-12-09 15:04）用户中途反复换人，那条请求留在会话里，最后被一个**已经不是**目标
// 的 PM 执行了（「最后一个 pm 也被下达了交接命令」）。
// 所以请求要带 target 与时间，写交接/换人时清掉；L0 也显示它，避免请求只活在一条消息里。
const ROTATE_REQUEST_KEY = 'pm.rotate.request'

export function requestRotation(db, dshSessionId) {
  const payload = { at: new Date().toISOString(), target: dshSessionId || null }
  try { db.setMeta(ROTATE_REQUEST_KEY, JSON.stringify(payload)) } catch (error) { /* meta 失败不影响 */ }
  return payload
}

/** 该会话是否还有待执行的交接请求（target 必须匹配）。 */
export function pendingRotationRequest(db, dshSessionId) {
  try {
    const raw = db.getMeta(ROTATE_REQUEST_KEY)
    if (!raw) return undefined
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return undefined
    if (parsed.target && dshSessionId && parsed.target !== dshSessionId) return undefined
    return parsed
  } catch (error) {
    return undefined
  }
}

export function clearRotationRequest(db) {
  try { db.setMeta(ROTATE_REQUEST_KEY, '') } catch (error) { /* 忽略 */ }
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
