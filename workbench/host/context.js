// 2k 上下文编译（T4，契约 §6）与 per-session 注入状态。
//
// 预算：L0≤400 / L1≤300 / L2≤900（合计 1600，余量 400 留给工具结果），
// 总注入硬上限 2000 tokens（estimateTokens 保守估算）；任一层被裁剪或总量超限即降级。
//
// 注入状态机（与 host/prompts.js、host/session-hooks.js 共用）：
// - session/created 时 markSessionStartInjection：首步注入 L1/L2；
// - agent/pre-step 比较当前切片，切片变化时 markSliceChange：下一步重新注入 L1/L2；
// - prompts 只读 pendingFullInjection，pre-step 侧 consumeFullInjection 落账。
import { estimateTokens, truncateToTokens } from './util.js'
import { applyBudget, planPromptBudget } from '../application/context-budget.js'
import { defaultBudget } from './project-defaults.js'
import { PM_ROLE, roleCardText } from './roles.js'
import * as docsApi from './docs.js'
import { latestHandover, handoverPreview } from './pm-rotation.js'
import { renderNotesForL0 } from './pm-notes.js'
import { pendingRotationRequest } from './pm-rotation.js'

const EVENTS_LIMIT = 3
const DOC_LIMIT = 4
const SLICE_LIMIT = 5
const DECISION_LIMIT = 3

function textOf(value, fallback = '') {
  if (value === undefined || value === null) return fallback
  return String(value)
}

function oneLine(value, limit = 80) {
  const text = textOf(value).replace(/\s+/g, ' ').trim()
  if (text.length <= limit) return text
  return text.slice(0, limit - 1) + '…'
}

function safeQuery(fn, fallback) {
  try { return fn() } catch (error) { return fallback }
}

/**
 * 进度（v5）：口径与 snapshot.projectProgress 保持**完全相同** ——
 * 分母排除 archived/cut，doneUnverified 单列不进百分比。
 *
 * 为什么不直接 import snapshot.js：L0 是每步注入的热路径，
 * 而 snapshot 会拉 docs/store 一大串；这里只数两列，代价可忽略。
 * 但口径必须一致 —— 两处算错一处，PM 说的进度和面板显示的就会对不上。
 */
function progressOf(db) {
  const rows = safeQuery(() => db.db.prepare('SELECT status, COUNT(*) AS n FROM slices WHERE project_id = ? GROUP BY status').all(db.projectId), [])
  const by = new Map()
  for (const row of rows) by.set(String(row.status), Number(row.n))
  const num = (key) => Number(by.get(key) || 0)
  const verified = num('verified')
  const doneUnverified = num('done')
  const inFlight = num('in_progress') + num('review')
  const blocked = num('blocked')
  const notStarted = num('open')
  const total = verified + doneUnverified + inFlight + blocked + notStarted
  return {
    total, verified, doneUnverified, inFlight, blocked, notStarted,
    abandoned: num('archived') + num('cut'),
    percent: total === 0 ? 0 : Math.round((verified / total) * 100),
  }
}

function resolveBudget(explicit) {
  const base = typeof defaultBudget === 'function' ? defaultBudget() : { l0: 400, l1: 300, l2: 900, spare: 400, recall: 500, hardLimit: 2000 }
  const value = { ...base, ...(explicit && typeof explicit === 'object' ? explicit : {}) }
  return {
    l0: Math.max(1, Number(value.l0) || 400),
    l1: Math.max(0, Number(value.l1) || 300),
    l2: Math.max(0, Number(value.l2) || 900),
    botMemory: Math.max(0, Number(value.botMemory ?? 0)),
    recall: Math.max(1, Number(value.recall) || 500),
    hardLimit: Math.max(1, Number(value.hardLimit) || 2000),
  }
}

function listStages(db) {
  return safeQuery(() => db.db.prepare('SELECT * FROM stages WHERE project_id = ? ORDER BY position ASC').all(db.projectId), [])
}

function currentStageRow(db) {
  const stages = listStages(db)
  return stages.find((stage) => stage.status === 'active') || stages[stages.length - 1] || undefined
}

function countOf(db, sql, params = []) {
  const row = safeQuery(() => db.db.prepare(sql).get(db.projectId, ...params), undefined)
  return Number(row && row.n ? row.n : 0)
}

function sliceRow(db, sliceId) {
  if (!sliceId) return undefined
  return safeQuery(() => db.db.prepare('SELECT * FROM slices WHERE id = ? AND project_id = ?').get(sliceId, db.projectId), undefined)
}

function taskRow(db, taskId) {
  if (!taskId) return undefined
  return safeQuery(() => db.db.prepare('SELECT * FROM tasks WHERE id = ? AND project_id = ?').get(taskId, db.projectId), undefined)
}

function acceptanceText(task) {
  if (!task) return ''
  const acceptance = safeParse(task.acceptance_json, {})
  const text = typeof acceptance === 'string' ? acceptance : JSON.stringify(acceptance)
  return oneLine(text, 700)
}

function safeParse(text, fallback) {
  if (text === undefined || text === null || text === '') return fallback
  try { return JSON.parse(text) } catch (error) { return fallback }
}

function projectRow(db) {
  return safeQuery(() => db.project(), undefined) || {}
}

function activeSliceRows(db) {
  return safeQuery(
    () => db.db.prepare("SELECT * FROM slices WHERE project_id = ? AND status NOT IN ('done','archived') ORDER BY updated_at DESC LIMIT ?").all(db.projectId, SLICE_LIMIT),
    [],
  )
}

function pendingDecisions(db, sliceId) {
  if (sliceId) {
    return safeQuery(
      () => db.db.prepare("SELECT * FROM decisions WHERE project_id = ? AND slice_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT ?").all(db.projectId, sliceId, DECISION_LIMIT),
      [],
    )
  }
  return safeQuery(
    () => db.db.prepare("SELECT * FROM decisions WHERE project_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT ?").all(db.projectId, DECISION_LIMIT),
    [],
  )
}

function documentRows(db, sliceId) {
  if (sliceId) {
    return safeQuery(
      () => db.db.prepare('SELECT *, d.title AS doc_title FROM documents d WHERE project_id = ? AND slice_id = ? ORDER BY updated_at DESC LIMIT ?')
        .all(db.projectId, sliceId, DOC_LIMIT),
      [],
    )
  }
  return safeQuery(
    () => db.db.prepare('SELECT * FROM documents WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?').all(db.projectId, DOC_LIMIT),
    [],
  )
}

/**
 * 取本切片最新一版 handoff 文档的正文节选（按段落边界截断）。
 *
 * 只取 handoff 类文档：PRD/ADR 的正文不该进 2k 预算（那是 doc_get 的事），
 * 而交接是「下一个人接手必须知道的事」，属于 L2 该付的预算。
 * @returns {string} 空串表示没有可用交接
 */
function latestHandoffPreview(db, sliceId, maxChars) {
  if (!sliceId) return ''
  const doc = safeQuery(
    () => db.db.prepare("SELECT id, current_version FROM documents WHERE project_id = ? AND slice_id = ? AND type = 'handoff' AND current_version > 0 ORDER BY updated_at DESC LIMIT 1")
      .get(db.projectId, sliceId),
    undefined,
  )
  if (!doc) return ''
  const row = safeQuery(
    () => db.db.prepare('SELECT content FROM doc_versions WHERE document_id = ? AND version = ? LIMIT 1').get(doc.id, doc.current_version),
    undefined,
  )
  const content = row && typeof row.content === 'string' ? row.content : ''
  if (!content.trim()) return ''
  const limit = Math.max(200, Number(maxChars) || 1200)
  if (content.length <= limit) return content.trim()
  // 按段落边界截，避免给出半句话；标题行保留（它说明这一轮做了什么）
  // 按二级标题切段，但**只有标题行的段要并进后一段**：
  // 否则 "# 交接：实现" 会独占一个极短的段，导致预算全花在标题上、真正正文被挤掉（实测踩到）。
  const blocks = []
  let pendingHeading = ''
  for (const block of content.split(/\n(?=##\s)/)) {
    const text = block.trim()
    if (!text) continue
    const isBareHeading = /^#{1,6}\s[^\n]*$/.test(text)
    if (isBareHeading) {
      pendingHeading = pendingHeading ? pendingHeading + '\n' + text : text
      continue
    }
    blocks.push(pendingHeading ? pendingHeading + '\n' + text : text)
    pendingHeading = ''
  }
  if (pendingHeading) blocks.push(pendingHeading)
  const out = []
  let used = 0
  for (const block of blocks) {
    const text = block.trim()
    if (!text) continue
    if (used + text.length > limit && out.length > 0) break
    out.push(text.length > limit - used ? text.slice(0, limit - used) : text)
    used += Math.min(text.length, limit - used)
    if (used >= limit) break
  }
  const joined = out.join('\n').trim()
  if (joined.length >= content.trim().length) return joined
  // 截断标记必须放在**开头**：这个预览后面还会被 compileContext 按 2k 预算再裁一次
  // （实测 L2 已到 900 token 上限时，尾部整段会被砍掉），标记写在尾部等于没写 ——
  // 模型会以为交接就这么短，而不是「这里被截了、全文要 doc_get」。
  return '（交接正文已截断，以下为节选；全文用 doc_get 取）\n' + joined
}

function docSummaryLine(db, doc) {
  const row = safeQuery(
    () => db.db.prepare('SELECT content FROM doc_versions WHERE document_id = ? AND version = ? LIMIT 1').get(doc.id, doc.current_version),
    undefined,
  )
  const content = row && typeof row.content === 'string' ? row.content : ''
  const line = content.split(/\r?\n/).map((item) => item.replace(/^#+\s*/, '').trim()).find((item) => item.length > 0) || ''
  const type = doc.type || 'doc'
  const head = doc.logical_key || doc.title || doc.id
  const version = Number(doc.current_version || 0)
  return '· ' + type + '｜' + head + '｜v' + version + (line ? '｜' + oneLine(line, 100) : '')
}

function recentEventLines(db, sliceId) {
  const events = safeQuery(() => db.listEvents({ limit: EVENTS_LIMIT, sliceId: sliceId || undefined }), [])
  return events.map((event) => {
    const payload = event.payload && Object.keys(event.payload).length > 0 ? oneLine(JSON.stringify(event.payload), 60) : ''
    return '· #' + event.seq + ' ' + event.kind + (event.role ? '[' + event.role + ']' : '') + (sliceId ? '' : (event.sliceId ? '·slice=' + event.sliceId : '')) + (payload ? '｜' + payload : '')
  })
}

/**
 * L0 的「本会话临时目录」一行（v6.8）。
 *
 * 为什么要有这一行：DSH 平台**已经**给每个会话分配了独立的临时目录 ——
 * `dsh-sandbox-local` 用 `mkdtempSync(join(tmpdir(), 'dsh-'))` 按 `[sessionId, workspaceRoot]`
 * 建目录，`dsh-sandbox-windows-acl` 的 runner 在 spawn 前把子进程的 TMP/TEMP 改写成它。
 * 实测：主 agent / 每个子 agent / 子 agent 再派出的子 agent 拿到的都是不同的 `dsh-XXXXXX`，
 * 同一会话内的前台命令、后台 job、terminal 共享同一个。
 *
 * 真正的缺口不是「不独立」，而是**路径随机且不可预测**（每次会话、每次 app 重启都换名字），
 * 于是模型只能在派单 brief 里手工指定一个临时路径。用环境变量就绕开了这个随机性：
 * 脚本里写 `$TMP` / `%TEMP%` / `os.tmpdir()` 永远指向本会话自己的目录。
 *
 * 注意 `TMPDIR` 不是 DSH 设的（源码里 0 处赋值），是 MSYS bash 从 `TEMP` → `TMP` 派生的；
 * 所以这一行让模型「用环境变量」而不是「用 TMPDIR」，才是跨 shell 都成立的写法。
 */
export const TEMP_DIR_HINT = process.platform === 'win32'
  ? '临时目录：本会话已独立分配（%TEMP% / %TMP%，Node 用 os.tmpdir()），不必在派单里指定路径；脚本里用环境变量，别写死绝对路径。'
  : '临时目录：本会话已独立分配（$TMPDIR / $TMP，Node 用 os.tmpdir()），不必在派单里指定路径；脚本里用环境变量，别写死绝对路径。'

/**
 * 写文件的编码红线（v6.8）。
 *
 * 为什么这条要进 L0 而不是角色卡：它**不分角色** —— 码农写代码、测试写报告、发布写证据、
 * 复盘写总结，任何一个角色用 PowerShell 文本 cmdlet 改仓库文件都会踩同一组坑。
 * 而角色卡受 L1 的 300 token 预算约束，往 10 张卡里各加一句会整体推高降级概率。
 *
 * 四次事故的共同点都是「工具默认值和仓库约定不一致」，且**没有任何报错**：
 *   ① Set-Content -Encoding UTF8          → 加 BOM，JSON.parse 抛 `Unexpected token`
 *   ② Out-File / `>` 默认                 → 写成 UTF-16LE，UTF-8 读取器全废
 *   ③ Set-Content 不带 -Encoding          → 按系统 ANSI(本机 936/GBK) 写，中文不可逆损坏
 *   ④ Get-Content | Set-Content 往返      → 私用区字符 + BOM + CRLF 三处污染
 *
 * 写「用 Node / write 工具」而不是「用 -Encoding UTF8」：后者正是坑①的来源，
 * 且 PS 5.1 根本没有 UTF8NoBOM 这个取值（只有 pwsh 7 才有）。
 */
export const WRITE_ENCODING_HINT = '写文件：用 write/edit 工具或 Node（fs.writeFileSync(p, t, "utf8")），禁用 PowerShell 的 Set-Content/Out-File/Get-Content 改仓库文件——它们会静默加 BOM、写成 UTF-16 或按 GBK 损坏中文；门禁 check-encoding 会拒。'

/** L0：项目名/阶段/门禁/当前切片/待决策数/活跃任务会话数（每步注入）。 */
export function buildL0(db, options = {}) {
  const project = projectRow(db)
  const stage = currentStageRow(db)
  const slice = sliceRow(db, options.sliceId)
  const pendingCount = countOf(db, "SELECT COUNT(*) AS n FROM decisions WHERE project_id = ? AND status = 'pending'")
  const activeTasks = countOf(db, "SELECT COUNT(*) AS n FROM sessions WHERE project_id = ? AND kind = 'task' AND status = 'active'")
  const lines = []
  lines.push('【工作台 L0】项目：' + textOf(project.name || project.id, '(未命名)'))
  if (stage) {
    lines.push('阶段：' + textOf(stage.key) + ' ' + textOf(stage.name) + '｜门禁 ' + textOf(stage.gate || '-') + '（' + textOf(stage.status) + '）')
  } else {
    lines.push('阶段：（未初始化）')
  }
  if (slice) {
    lines.push('当前切片：' + textOf(slice.key) + ' ' + textOf(slice.title) + '（' + textOf(slice.status) + '）')
  } else if (options.roleKind === 'pm') {
    lines.push('当前切片：（PM 未指定；按需 project_status/brief 查询）')
  }
  lines.push('待决策 ' + pendingCount + '｜活跃任务会话 ' + activeTasks)
  // v5：进度进 L0。PM 若只看到「待决策/活跃会话」，回答「到哪了」就只能现场查 ——
  // 而设计 §6.2 要求 30 秒内答出三问。这里给最省字的形态：已验收 x/y（z%），外加待验收数。
  const progress = progressOf(db)
  const progressLine = progress.total > 0
    ? ('进度：已验收 ' + progress.verified + '/' + progress.total + '（' + progress.percent + '%）'
        + (progress.doneUnverified > 0 ? '｜已交付未验收 ' + progress.doneUnverified : '')
        + (progress.blocked > 0 ? '｜阻塞 ' + progress.blocked : ''))
    : '进度：（还没有切片）'
  lines.push(progressLine)
  // ADR-0005：轮换提示。只给 PM —— 任务会话不该换 PM，看到这条只会困惑。
  //
  // 为什么必须进 L0：PM 不会主动想起「我可以换人」。lumio 实测里，PM 在上下文快满时
  // 的反应是「赶工派活」（推理里连续 8 次 "context nearly exhausted"），而不是交接。
  // 这条提示就是给它一个明确的替代动作，成本约 60 token。
  if (options.roleKind === 'pm') {
    lines.push('轮换：上下文吃紧时用 session_rotate_pm(handoff) 交接让位；旧 PM 自动归档，新 PM 读交接。')
  }
  // ADR-0007：用户指令段。**每步重述**，因为这是唯一不该被压缩掉的东西 ——
  // 「无人值守有限」「派活优先 workbuddy」这类约定一旦丢，用户就得重说一遍（他已经说过很多遍）。
  // 放在轮换提示之后、固定红线之前：既有上下文相关性，又保证固定红线不被挤掉。
  //
  // PM 拿全部四类（禁止/要做/偏好/待办）；任务会话只拿「禁止/要做」——
  // 偏好与待办是 PM 层面的调度决策，给码农看只是白烧预算。
  // 待交接请求：让 PM 每步都看得到「用户要求交接」，而不是只靠一条可能过期的消息。
  if (options.roleKind === 'pm' && options.sessionDshId) {
    const pending = safeQuery(function () { return pendingRotationRequest(db, options.sessionDshId) }, undefined)
    if (pending) lines.push('【待交接】用户已请求交接（' + String(pending.at || '').slice(0, 16).replace('T', ' ') + '）：用 session_rotate_pm 按 10 节模板写交接后让位。')
  }
  const notes = safeQuery(
    function () {
      return options.roleKind === 'pm'
        ? renderNotesForL0(db)
        : renderNotesForL0(db, { kinds: ['veto', 'directive'], maxItems: 3, maxChars: 90 })
    },
    { text: '', shown: 0, total: 0, truncated: false },
  )
  if (notes && notes.text) lines.push(notes.text)
  // v6.8：临时目录。放在 L0 而不是派单 brief 里，是因为它对**每个**会话都成立，
  // 而 brief 只覆盖被派单的任务会话（PM 自己跑脚本时同样需要）。
  lines.push(TEMP_DIR_HINT)
  // v6.8：编码红线。同样不分角色，且事故代价是「文件被静默改坏」——
  // 这种失败没有报错，事后才发现（解 zstd 找原因那种时间黑洞就是这么来的）。
  lines.push(WRITE_ENCODING_HINT)
  return lines.join('\n')
}

/** L1：角色卡（读写边界 + 开工/收工清单），会话启动/切切片时注入。 */
export function buildL1(options = {}) {
  // qa 会话没有「角色词」（它不是 7 个任务角色之一），必须显式映射到验收卡，
  // 否则它的 L1 注入是空串 —— 会话会不知道自己来干什么（v5 接线时踩到的同一个坑）。
  const role = options.roleKind === 'pm' ? PM_ROLE
    : options.roleKind === 'qa' ? 'QA'
    : textOf(options.role)
  return roleCardText(role)
}

/** L2：当前切片简报（任务验收/交接/相关文档摘要/最近事件 + 待决策）。 */
export function buildL2(db, options = {}) {
  const lines = []
  const sliceId = options.sliceId
  if (options.roleKind === 'pm') {
    // ADR-0005：PM 接手时**先**看交接，再看在办切片。
    // ADR-0012：只有 PM 任职才注入 PM 交接/在办切片；普通 Bot/任务会话即使没有切片也不等于 PM。
    //
    // 为什么放最前：新 PM 的第一需求不是「有哪些切片」，而是「上一任做到哪、交代了什么」。
    // 实测（lumio，978 轮）换 PM 时新 PM 从零开始，只能靠 L0 进度 + 摘要瞎猜，
    // 于是重复派活、丢掉用户指令。有交接时把它顶到最前面，并让出「最近事件」的预算。
    const handover = safeQuery(() => latestHandover(db, { docs: docsApi }), undefined)
    const preview = handover ? handoverPreview(handover.content) : ''
    if (preview) {
      lines.push('【工作台 L2 · PM 交接】' + (handover.version ? 'v' + handover.version : '') + (handover.updatedAt ? '（' + String(handover.updatedAt).slice(0, 16).replace('T', ' ') + '）' : ''))
      for (const line of preview.split('\n')) lines.push(line)
      lines.push('')
    } else if (safeQuery(function () { return Number(db.getMeta('pm.rotation') || 0) }, 0) > 0) {
      // 已经轮换过，但没有交接文档（上一任没写，我们也不造假）——必须让新 PM 知道。
      lines.push('【工作台 L2 · PM 交接】⚠ 上一任没有留下交接。不要假设现状：先用 project_status/project_brief 复核，')
      lines.push('并先向用户确认口径再动手（尤其是「现在该先做什么」「哪些已被否决」）。')
    }
    // 有交接摘要时，切片/会话各只列 3 条：交接摘要（§0/§1/§2/§9/§10）是接手时最该读的，
    // L2 总预算 900 token，不能让它和长清单抢位置。完整清单随时 project_status 可查。
    const allSlices = activeSliceRows(db)
    const slices = preview ? allSlices.slice(0, 3) : allSlices
    lines.push('【工作台 L2】在办切片（' + allSlices.length + (preview && allSlices.length > slices.length ? '，只列前 ' + slices.length : '') + '）')
    if (slices.length === 0) lines.push('· （暂无在办切片）')
    for (const slice of slices) {
      lines.push('· ' + textOf(slice.key) + ' ' + textOf(slice.title) + '（' + textOf(slice.status) + '｜owner ' + textOf(slice.owner_role || '-') + '）')
    }
    const sessionLimit = preview ? 3 : SLICE_LIMIT
    const allSessions = safeQuery(
      () => db.db.prepare("SELECT name, role, provider, model FROM sessions WHERE project_id = ? AND kind = 'task' AND status = 'active' ORDER BY started_at DESC LIMIT ?").all(db.projectId, SLICE_LIMIT),
      [],
    )
    const sessions = allSessions.slice(0, sessionLimit)
    lines.push('活跃任务会话（' + allSessions.length + (preview && allSessions.length > sessions.length ? '，只列前 ' + sessions.length : '') + '）')
    for (const session of sessions) {
      const model = [session.provider, session.model].filter(Boolean).join('/')
      lines.push('· ' + textOf(session.name) + (session.role ? '（' + session.role + '）' : '') + (model ? '｜' + model : ''))
    }
    for (const decision of pendingDecisions(db, undefined)) {
      lines.push('待决策：' + oneLine(decision.title, 60) + '｜' + oneLine(decision.question, 80))
    }
    // 有交接时省掉「最近事件」：交接里已经写了卡点与下一步，事件是重复信息且最占预算。
    if (!preview) {
      for (const line of recentEventLines(db, undefined)) lines.push(line)
    }
    return lines.join('\n')
  }

  if (!sliceId) return '【工作台 L2】当前任务会话未绑定切片。'
  const slice = sliceRow(db, sliceId)
  if (!slice) return '【工作台 L2】当前切片不存在（id=' + sliceId + '）'
  lines.push('【工作台 L2】切片：' + textOf(slice.key) + ' ' + textOf(slice.title) + '｜状态 ' + textOf(slice.status) + '｜owner ' + textOf(slice.owner_role || '-'))
  // 交接：优先注入 handoff 文档的正文节选，而不是 slices.current_handoff 那一行摘要。
  //
  // 为什么换：v6.1 实测 lumio 的最新交接 2594 字，原来只注入 current_handoff 的 400 字，丢 85%。
  // 新派的任务会话于是「不知道上一轮做到哪、为什么停」，只能重新查一遍 ——
  // 这是「同一个切片反复派活」的真实成本来源。
  //
  // 为什么**不**两个都注入：current_handoff 在实践中往往就是那份交接的开头
  // （lumio 的 slice 摘要是 doc_write 被门禁拒绝后的兜底），两份一起给等于同一段话说两遍，
  // 实测白烧 405 字符（≈200 token），把 L2 挤出预算并触发降级。
  // 兜底：没有 handoff 文档时才退回摘要（老项目/早期切片仍在用 current_handoff）。
  // 700 字（不是 900）：L2 的总预算是 900 token，而 CJK 大约 1 字 1 token。
  // 留出切片行/验收/文档摘要的位置，否则预览会独占预算、把别的段挤掉。
  const handoffPreview = latestHandoffPreview(db, sliceId, 700)
  if (handoffPreview) {
    lines.push('上一轮交接（节选，全文用 doc_get 取）：')
    for (const line of handoffPreview.split('\n')) lines.push(line)
  } else if (slice.current_handoff) {
    lines.push('交接摘要：' + oneLine(slice.current_handoff, 400))
  }
  const sliceAcceptance = acceptanceText(slice)
  if (sliceAcceptance) lines.push('切片验收：' + sliceAcceptance)
  const task = taskRow(db, options.taskId)
  if (task) {
    lines.push('本任务：' + textOf(task.title) + '（' + textOf(task.status) + '）')
    const acceptance = acceptanceText(task)
    if (acceptance) lines.push('本任务验收：' + acceptance)
  }
  const docs = documentRows(db, sliceId)
  if (docs.length > 0) {
    lines.push('相关文档：')
    for (const doc of docs) lines.push(docSummaryLine(db, doc))
  }
  for (const decision of pendingDecisions(db, sliceId)) {
    lines.push('待决策：' + oneLine(decision.title, 60) + '｜' + oneLine(decision.question, 80))
  }
  for (const line of recentEventLines(db, sliceId)) lines.push(line)
  return lines.join('\n')
}

/**
 * 编译 2k 注入上下文。
 * @returns {{text:string, used:number, parts:{l0:string,l1:string,l2:string}, degraded:boolean, budget:object}}
 */
export function compileContext(db, options = {}) {
  const budget = resolveBudget(options.budget)
  // 三态：pm / qa / task。qa 不能被降级成 task（那会让它拿到任务角色卡与写心智）。
  const roleKind = options.roleKind === 'pm' ? 'pm' : options.roleKind === 'qa' ? 'qa' : 'task'
  const opts = { roleKind, ...options }
  const raw = {
    l0: buildL0(db, opts),
    l1: options.includeL1 === false ? '' : buildL1(opts),
    l2: options.includeL2 === false ? '' : buildL2(db, opts),
  }
  // ADR-0009 §11.1 / ADR-0012 §6：统一走同一份预算规划器（先块预算，再 toolHistory→taskBrief→l2→l1→botMemory→l0 压 hardLimit）。
  // 调用方可以把宿主提供的实际文本（systemPolicy/botMemory/taskBrief/toolHistory）传进来一起分配；
  // 返回的 parts/text 就是最终实际注入文本，diagnostics 基于同一份实际文本生成。
  const extra = {
    systemPolicy: options.systemPolicy !== undefined ? String(options.systemPolicy) : '',
    botMemory: options.botMemory !== undefined ? String(options.botMemory) : '',
    taskBrief: options.taskBrief !== undefined ? String(options.taskBrief) : '',
    toolHistory: options.toolHistory !== undefined ? String(options.toolHistory) : '',
  }
  const blockBudget = {
    systemPolicy: 0, botMemory: 0, taskBrief: 0, toolHistory: 0,
    l0: budget.l0, l1: budget.l1, l2: budget.l2, hardLimit: budget.hardLimit,
    ...(options.blockBudgets && typeof options.blockBudgets === 'object' ? options.blockBudgets : {}),
  }
  // 兼容旧调用：没提供某个外部块时保持空串占位（已知为 0）；调用方要表达“未知”请用 promptBudgetPlan/diagnose。
  const applied = planPromptBudget(
    { systemPolicy: extra.systemPolicy, botMemory: extra.botMemory, l0: raw.l0, l1: raw.l1, l2: raw.l2, taskBrief: extra.taskBrief, toolHistory: extra.toolHistory },
    blockBudget,
    { hardConstraints: options.hardConstraints, hostUsage: options.hostUsage },
  )
  const parts = {
    l0: (applied.blocks && applied.blocks.l0) || '',
    l1: (applied.blocks && applied.blocks.l1) || '',
    l2: (applied.blocks && applied.blocks.l2) || '',
    systemPolicy: (applied.blocks && applied.blocks.systemPolicy) || '',
    botMemory: (applied.blocks && applied.blocks.botMemory) || '',
    taskBrief: (applied.blocks && applied.blocks.taskBrief) || '',
    toolHistory: (applied.blocks && applied.blocks.toolHistory) || '',
  }
  const coreChanged = ['l0', 'l1', 'l2'].some((layer) => parts[layer] !== raw[layer])
  const externalChanged = ['systemPolicy', 'botMemory', 'taskBrief', 'toolHistory'].some((key) => (applied.blocks[key] || '') !== extra[key])
  const degraded = coreChanged || externalChanged
  const join = (value) => ['systemPolicy', 'l0', 'l1', 'l2', 'botMemory', 'taskBrief', 'toolHistory']
    .map((key) => value[key]).filter((part) => part && part.length > 0).join('\n\n')
  let text = join(parts)
  if (applied.paused) {
    // ADR-0012：必需约束放不下 → 暂停并请求缩小范围，不能带着被截断的限定语继续。
    text = '【上下文暂停】必需约束在预算内放不下（' + applied.pauseReason + '）：请缩小范围或调高预算后再继续；未注入被截断的约束。'
  } else if (degraded) {
    text = (text ? text + '\n\n' : '') + '【上下文已降级】注入超出预算，使用 project_recall/doc_get 按需查询。'
  }
  return {
    text, used: estimateTokens(text), parts, degraded, budget,
    paused: Boolean(applied.paused), pauseReason: applied.pauseReason, action: applied.action,
    missingConstraints: applied.missingConstraints || [], budgetDiagnostics: applied.diagnostics,
  }
}

// ---------------------------------------------------------------------------
// per-session 注入状态（prompts 读，session-hooks 写）
// ---------------------------------------------------------------------------

const sessions = new Map()

function stateOf(dshSessionId) {
  if (!dshSessionId) return undefined
  let state = sessions.get(dshSessionId)
  if (!state) {
    state = { dshSessionId, pendingFull: false, lastSliceId: undefined, lastStep: -1, steps: 0, downgrades: 0 }
    sessions.set(dshSessionId, state)
  }
  return state
}

/** 会话启动（session/created）：首步注入 L1/L2。 */
export function markSessionStartInjection(dshSessionId, sliceId) {
  const state = stateOf(dshSessionId)
  if (!state) return
  state.pendingFull = true
  state.lastSliceId = sliceId === undefined ? state.lastSliceId : sliceId
  state.steps = 0
}

/** 每步记账（agent/pre-step）：步数、当前切片；切片变化时标记下一步重新注入。 */
export function noteStep(dshSessionId, options = {}) {
  const state = stateOf(dshSessionId)
  if (!state) return
  if (Number.isFinite(Number(options.step))) state.lastStep = Number(options.step)
  state.steps += 1
  const sliceId = options.sliceId
  if (sliceId !== undefined && state.lastSliceId !== sliceId) {
    state.lastSliceId = sliceId
    state.pendingFull = true
  }
}

/** prompts 只读：本步是否包含 L1/L2。 */
export function pendingFullInjection(dshSessionId) {
  const state = dshSessionId ? sessions.get(dshSessionId) : undefined
  return Boolean(state && state.pendingFull)
}

/** pre-step 落账：本步已注入（或已确认不需要注入）后清空标记。 */
export function consumeFullInjection(dshSessionId, sliceId) {
  const state = stateOf(dshSessionId)
  if (!state) return
  state.pendingFull = false
  if (sliceId !== undefined) state.lastSliceId = sliceId
}

/** 会话释放时清状态，避免进程内泄漏。 */
export function forgetSessionInjection(dshSessionId) {
  sessions.delete(dshSessionId)
}

/** 降级计数（session-hooks 记 context/downgrade 事件）。 */
export function markDowngrade(dshSessionId, detail) {
  const state = stateOf(dshSessionId)
  if (!state) return false
  const token = detail && detail.sliceId !== undefined ? String(detail.sliceId) : 'l0'
  const key = String(token)
  state.downgradedKeys = state.downgradedKeys || new Set()
  if (state.downgradedKeys.has(key)) return false
  state.downgradedKeys.add(key)
  state.downgrades += 1
  return true
}

/** 测试/诊断快照。 */
export function injectionDiagnostics(dshSessionId) {
  const state = dshSessionId ? sessions.get(dshSessionId) : undefined
  if (!state) return undefined
  return {
    dshSessionId: state.dshSessionId,
    pendingFull: state.pendingFull,
    lastSliceId: state.lastSliceId,
    lastStep: state.lastStep,
    steps: state.steps,
    downgrades: state.downgrades,
  }
}

/** 清空全部状态（插件 dispose / 测试）。 */
export function resetInjectionState() {
  sessions.clear()
}
