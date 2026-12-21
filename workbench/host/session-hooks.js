// 会话生命周期钩子（T4，契约 §8）：
// - session/created：project-office → 确保项目初始化 + 登记/切换 PM 行；project-task → 绑定预登记 task 行；
// - session/event(model/selection)：记录 sessions.provider/model（不写时间线事件，避免噪音）；
// - agent/pre-step：维护 per-session 注入状态（首步注入 L1/L2，切切片重新注入）；
// - session/disposed：active 任务行标 interrupted（不删数据），释放租约；
// - 插件 apply 时对账：DB 中 active 但无 live agent 的任务会话 → interrupted（PM 保留 active）。
import { randomUUID } from 'node:crypto'
import * as store from './store.js'
import * as leases from './leases.js'
import * as project from './project.js'
import { findProjectRoot } from './util.js'
import {
  resolveActor, isProjectActor, reconcileStaleSessions, invalidateActorCache, presetOfSession, syncUnifiedRunOnInterrupt,
} from './orchestration.js'
import {
  markSessionStartInjection, noteStep, pendingFullInjection, consumeFullInjection, forgetSessionInjection,
} from './context.js'
import { archiveDshSession, noteUsage, noteContextWindow } from './pm-rotation.js'
import { createDeathNotifier, formatDeathNotice } from './session-notice.js'
import { recordTurn as recordMeterTurn } from './usage-meter.js'
import { recordMetricsSample } from '../application/metrics.js'
import { notifyPm } from './orchestration.js'

const PROJECT_PRESETS = ['project-office', 'project-task', 'project-qa', 'project-research', 'project-task-restricted']

// preset 一律投影优先（见 orchestration.presetOfSession）：header 是创建事实且被冻结，
// 空白会话切换 preset 后不更新，只读 header 会把切换后的会话认成旧口径。
function presetOf(ctx, session) {
  return presetOfSession(ctx, session)
}

/** 把 assistant/message 的 usage 采集为 metrics/sample（项目库；失败不影响会话）。 */
export function recordUsageMetrics(registry, session, event) {
  try {
    const usage = event && event.data && event.data.usage
    if (!usage || !session || !session.header) return
    const rootInfo = registry && typeof registry.rootForWorkspace === 'function' ? registry.rootForWorkspace(session.header.cwd) : undefined
    if (!rootInfo) return
    const db = registry.open(rootInfo.root || rootInfo.workspaceId)
    if (!db) return
    const pick = (key) => { const n = Number(usage[key]); return Number.isFinite(n) && n > 0 ? n : 0 }
    const input = pick('inputTokens') + pick('cacheReadTokens') + pick('cacheWriteTokens')
    const totalTokens = input + pick('outputTokens')
    if (totalTokens <= 0) return
    const messageId = event.data && event.data.message && event.data.message.id
    recordMetricsSample(db, {
      totalTokens, inputTokens: input, cachedTokens: pick('cacheReadTokens'),
      retryTokens: 0, retrievals: 0, duplicateRetrievals: 0, humanInterventions: 0,
      at: new Date().toISOString(),
      idempotencyKey: messageId ? 'usage:' + messageId : undefined,
      sliceId: session.header && session.header.sliceId,
    })
  } catch { /* 采集失败不影响会话 */ }
}

function isProjectPreset(ctx, session) {
  return PROJECT_PRESETS.includes(presetOf(ctx, session))
}

function cwdOf(session) {
  return session && session.header ? session.header.cwd : undefined
}

/** cwd → 已登记工作区根（fallback：向上找 .project/project.json）。 */
function resolveRoot(registry, cwd) {
  if (!cwd) return undefined
  try { return registry.rootForWorkspace(cwd) } catch (error) { /* 继续 fallback */ }
  const root = findProjectRoot(cwd)
  if (!root) return undefined
  try { return registry.rootForWorkspace(root) } catch (error) { return undefined }
}

function warn(ctx, message) {
  try { ctx.logger.warn('project-workbench: ' + message) } catch (error) { /* logger 不可用 */ }
}

function emitChange(bus, db, root) {
  try {
    if (bus && db && root) bus.emit(root, db.revision())
  } catch (error) { /* 广播失败不影响领域写 */ }
}

function indexOf(sessionIndex, dshSessionId) {
  return sessionIndex.get(dshSessionId)
}

function remember(sessionIndex, session, entry) {
  if (session && session.id) sessionIndex.set(session.id, entry)
}

const SEED_POLL_ATTEMPTS = 30
const SEED_POLL_MS = 250

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

/**
 * 给刚建立/刚打开的会话投递一条开场消息。
 *
 * 为什么不直接用 `wakePm`：它走 `ctx.agents.get(dshSessionId)`，而**刚创建的会话还没有
 * 物化出 Agent**（实测 `wake:false / no-live-pm-agent`），于是开场消息永远发不出去 ——
 * 用户看到的就是一个空白会话。这里改成轮询等待：客户端建完会话会立刻 openSession，
 * Agent 随之物化，通常 1–3 次轮询（250ms 一次）就能拿到。
 * 结果写 `pm/seed` 事件（桌面版看不到 logger，只能靠库里的证据排查）。
 */
async function deliverPmSeed(ctx, db, dshSessionId, text) {
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: text }],
    source: { kind: 'project-workbench' },
  }
  const record = function (delivered, detail, attempt) {
    try {
      if (db && db.appendEvent) {
        db.appendEvent({
          kind: 'pm/seed',
          subjectType: 'session',
          subjectId: dshSessionId,
          payload: { delivered: delivered === true, detail: detail ? String(detail).slice(0, 200) : undefined, attempt: attempt },
        })
      }
    } catch (error) { /* 留痕失败不影响投递 */ }
  }
  for (let attempt = 1; attempt <= SEED_POLL_ATTEMPTS; attempt += 1) {
    let agent
    try { agent = ctx && ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(dshSessionId) : undefined } catch (error) { agent = undefined }
    if (agent) {
      try {
        if (typeof agent.followup === 'function') agent.followup(message)
        else if (typeof agent.send === 'function') agent.send(message, 'next-turn', true)
        else { record(false, 'no-followup-api', attempt); return false }
        record(true, 'followup', attempt)
        return true
      } catch (error) {
        record(false, String(error && error.message ? error.message : error), attempt)
        return false
      }
    }
    await sleep(SEED_POLL_MS)
  }
  record(false, 'no-live-agent-timeout', SEED_POLL_ATTEMPTS)
  return false
}

/**
 * PM 轮换收尾（ADR-0005 §2.6）：归档上一任的 DSH 会话 + 给新 PM 塞开场消息。
 *
 * 为什么必须抽成函数并被**两条路**调用：绑定可能由 `session/created` 钩子做，
 * 也可能由面板的 `POST /pm` 先做（客户端 rotatePm 的第 ③ 步，或用户手动点「进入 PM 对话」）。
 * 谁后跑谁的 `bindPmSession` 就会拿到空的 `archivedPrevious` —— 早先只挂在钩子上，
 * 于是实测出现过「DB 明明换了 PM，但旧会话没从侧边栏归档、新会话也没有开场消息」。
 * `archiveSession` 本身幂等（已归档再调直接 resolve），所以两条路都调是安全的。
 * @param {object} ctx Cordis 上下文
 * @param {object} bound bindPmSession 的返回值
 * @param {string} selfDshSessionId 本次绑定的会话 id（不归档自己）
 */
export function completePmRotation(ctx, db, bound, selfDshSessionId) {
  if (!bound) return
  const previous = Array.isArray(bound.archivedPrevious) ? bound.archivedPrevious : []
  const orphans = previous.filter(function (row) { return row.dshSessionId && row.dshSessionId !== selfDshSessionId })
  if (orphans.length > 0) {
    Promise.resolve().then(async function () {
      for (const row of orphans) {
        const result = await archiveDshSession(ctx, row.dshSessionId)
        // 归档失败过去只 warn（桌面版看不到），所以在项目库里留一条可见证据。
        try {
          db && db.appendEvent
            ? db.appendEvent({
                kind: 'pm/archive',
                subjectType: 'session',
                subjectId: row.id,
                payload: { dshSessionId: row.dshSessionId, archived: result.archived === true, reason: result.reason || undefined, message: result.message ? String(result.message).slice(0, 300) : undefined },
              })
            : undefined
        } catch (error) { /* 事件写失败不影响归档 */ }
        if (!result.archived) {
          warn(ctx, '旧 PM 会话未能从侧边栏归档（' + row.dshSessionId + '）：' + (result.reason || '-')
            + '；项目库里已让位，工具面不会再生效')
        }
      }
    }).catch(function (error) {
      warn(ctx, '归档旧 PM 会话时出错：' + String(error && error.message ? error.message : error))
    })
  }
  // 开场消息：交接是注入到 prompt 的，不跑一轮什么都不显示 —— 用户会以为「交接没带过来」。
  if (bound.handover) {
    // 开场消息只约束**这一轮**，并明确「下一轮起自行推进」——
    // 实测（2026-12-09 晚）：写成「等我的指令」会让新 PM 长期缩手缩脚，
    // 用户的原话是「新 pm 主观能动性下降了」。交接里的 §9 才是它的行动依据。
    const seed = [
      '【接手】你是本项目的新 PM，上一任已归档。交接已写入项目库（handoff/pm-handover v' + String(bound.handover.version || 1) + '），',
      '它就在本次 L2 的「PM 交接」段里。',
      '**这一轮只做一件事**：读交接，用三行复述 ① 在办什么 ② 谁在跑 ③ 卡在哪。本轮不要派会话、不要改动。',
      '从下一轮起按交接 §9 自行推进（§9 里写明需要用户拍板或 resume 条件未满足的条目除外），不要等我逐条批准。',
      '§1/§10 是长期约束，但「仅本次/本轮」类指令在交接里应已注明，不要把一次性要求当长期禁令。',
    ].join('')
    // 不 await：收尾不能拖慢绑定/建会话；结果由 pm/seed 事件留痕。
    deliverPmSeed(ctx, db, selfDshSessionId, seed).catch(function (error) {
      warn(ctx, '新 PM 开场消息投递失败：' + String(error && error.message ? error.message : error))
    })
  }
}

/** PM 会话创建：初始化项目 + 登记/切换 PM 行（幂等）+ 归档上一任（ADR-0005）。 */
function handlePmCreated(ctx, registry, bus, sessionIndex, session) {
  const rootInfo = resolveRoot(registry, cwdOf(session))
  if (!rootInfo) return
  let db
  try {
    project.initProject(registry, { workspaceId: rootInfo.workspaceId })
    db = registry.open(rootInfo.workspaceId)
  } catch (error) {
    warn(ctx, 'PM 会话初始化项目失败：' + String(error && error.message ? error.message : error))
    return
  }
  if (!db) return
  // ADR-0005 §2.8（P0）：**打开一条旧的 PM 会话不等于换 PM**。
  //
  // 实测事故（2026-12-09 15:00）：用户为了看原会话内容，把已归档的旧 PM 取消归档并打开，
  // 宿主发了 session/created → 这里把它重新 bind 成 active → 正在工作的 PM 被顶掉归档，
  // 而且归档带 stopActivity 把它树下的两个在飞会话一起杀了。
  //
  // 判据：这条会话**已经有行**（说明是重开，不是新建），且当前已有别的 active PM → 不动状态。
  // 换 PM 只允许两条显式路径：面板「交接换人」（写交接→建新会话）与 POST /pm。
  let existingRow
  try { existingRow = store.findSessionByDshId(db, session.id) } catch (error) { existingRow = undefined }
  let activePm
  try {
    activePm = db.db.prepare("SELECT * FROM sessions WHERE project_id = ? AND kind = 'pm' AND status = 'active' ORDER BY started_at DESC LIMIT 1").get(db.projectId)
  } catch (error) { activePm = undefined }
  if (existingRow && activePm && activePm.id !== existingRow.id) {
    try {
      db.appendEvent({
        kind: 'session/reopen-ignored',
        subjectType: 'session',
        subjectId: existingRow.id,
        actorSession: session.id,
        role: 'PM',
        payload: { reason: 'reopened-artifact-pm', activePm: activePm.dsh_session_id },
      })
    } catch (error) { /* 留痕失败不影响 */ }
    warn(ctx, '打开的是旧 PM 会话（' + session.id + '），当前 PM 是 ' + activePm.dsh_session_id + '；未切换，工具面保持关闭')
    return
  }
  let bound
  try {
    bound = project.bindPmSession(db, { dshSessionId: session.id })
  } catch (error) {
    warn(ctx, '登记 PM 会话失败：' + String(error && error.message ? error.message : error))
  }
  remember(sessionIndex, session, { root: rootInfo.root, db: db, kind: 'pm' })
  markSessionStartInjection(session.id, undefined)
  invalidateActorCache(session.id)
  emitChange(bus, db, rootInfo.root)
  // ADR-0005 §2.6：归档上一任 + 给新 PM 开场消息（与 POST /pm 共用同一份收尾逻辑）。
  // 注意顺序：markSessionStartInjection 必须先跑（同步），否则开场那一轮拿不到 L2 交接。
  completePmRotation(ctx, db, bound, session.id)
}

/** 任务会话创建：绑定 PM 预登记的 task 行（按 dshSessionId），准备首步注入。 */
function handleTaskCreated(ctx, registry, bus, sessionIndex, session) {
  const rootInfo = resolveRoot(registry, cwdOf(session))
  if (!rootInfo) return
  let db
  try { db = registry.open(rootInfo.workspaceId) } catch (error) { db = undefined }
  if (!db) return
  let row
  try { row = store.findSessionByDshId(db, session.id) } catch (error) { row = undefined }
  if (!row) {
    const header = session.header || {}
    // 任务会话自己拉起的子 agent 也继承 project-task preset，但没有项目登记行 —— 属预期，不告警。
    if (header.origin !== 'subagent' && !(typeof header.delegationDepth === 'number' && header.delegationDepth > 0)) {
      warn(ctx, '任务会话没有预登记行（可能不是由 session_spawn_task 启动）：' + session.id)
    }
    return
  }
  remember(sessionIndex, session, { root: rootInfo.root, db: db, kind: 'task', dbSessionId: row.id })
  markSessionStartInjection(session.id, row.sliceId)
  invalidateActorCache(session.id)
  emitChange(bus, db, rootInfo.root)
}

/** model/selection：把会话实际使用的 provider/model 同步到 sessions 行（无事件）。 */
function handleModelSelection(ctx, registry, bus, sessionIndex, session, event) {
  const data = event && event.data ? event.data : {}
  if (!data || typeof data.provider !== 'string' || typeof data.model !== 'string') return
  const known = indexOf(sessionIndex, session.id)
  if (!known) {
    const header = session.header || {}
    if (header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)) return
  }
  let db = known ? known.db : undefined
  let root = known ? known.root : undefined
  if (!db) {
    const rootInfo = resolveRoot(registry, cwdOf(session))
    if (!rootInfo) return
    root = rootInfo.root
    try { db = registry.open(rootInfo.workspaceId) } catch (error) { db = undefined }
    if (!db) return
    remember(sessionIndex, session, { root: root, db: db, kind: presetOf(ctx, session) === 'project-office' ? 'pm' : 'task' })
  }
  let row
  try { row = store.findSessionByDshId(db, session.id) } catch (error) { row = undefined }
  if (!row) return
  const patch = { id: row.id, provider: data.provider, model: data.model }
  if (typeof data.reasoningEffort === 'string') patch.reasoningEffort = data.reasoningEffort
  try {
    store.updateSession(db, patch)
    invalidateActorCache(session.id)
    emitChange(bus, db, root)
  } catch (error) {
    warn(ctx, '同步会话模型失败：' + String(error && error.message ? error.message : error))
  }
}

/** 会话释放：active 任务会话 → interrupted + 释放租约；PM 行保留 active。 */
function handleDisposed(ctx, registry, bus, sessionIndex, session, notifier) {
  const known = indexOf(sessionIndex, session.id)
  if (!known) {
    const header = session.header || {}
    if (header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)) return
  }
  let db = known ? known.db : undefined
  let root = known ? known.root : undefined
  if (!db) {
    const rootInfo = resolveRoot(registry, cwdOf(session))
    if (rootInfo) {
      root = rootInfo.root
      try { db = registry.open(rootInfo.workspaceId) } catch (error) { db = undefined }
    }
  }
  if (db) {
    let row
    try { row = store.findSessionByDshId(db, session.id) } catch (error) { row = undefined }
    // v6.3：task 之外也要结束 qa —— 验收会话原先不在任何兜底路径里，DSH 会话释放后
    // DB 行仍是 active，重启对账（见 orchestration.reconcileStaleSessions）同样只扫 task，
    // 于是 QA 行一旦创建就是终态 active，同切片再也拉不起验收（lumio 真库 P0-3）。
    // qa 不持租约，所以下面按 sliceId 释放租约那段对它天然不生效。
    if (row && (row.kind === 'task' || row.kind === 'qa') && row.status === 'active') {
      try {
        store.endSession(db, { id: row.id, status: 'interrupted' })
        try { syncUnifiedRunOnInterrupt(db, row, 'INTERRUPTED', '宿主释放了执行会话（未正常收工）') } catch (error) { /* Run 对账失败不阻断释放通知；重启对账仍会处理 */ }
        // 2026-12-09：平台释放一个仍在 active 的会话 = 它没走收工就没了。
        // 这里排队通知 PM（窗口内合并），否则 PM 只能等下次自己去查才发现少了一个人。
        try {
          if (notifier) notifier.queue(db, { sessionId: row.id, name: row.name, failureCode: 'INTERRUPTED', detail: '会话被平台释放，未正常收工（看 session_list 的 failureDetail）' })
        } catch (error) { /* 通知失败不影响会话清理 */ }
        if (row.sliceId) {
          try {
            // 缺陷 #18：释放该会话持有的全部通道租约（不只 code）。
            if (typeof leases.releaseLeasesOfSession === 'function') {
              leases.releaseLeasesOfSession(db, { sliceId: row.sliceId, sessionId: row.id })
            } else {
              const lease = leases.getLease(db, row.sliceId)
              if (lease && lease.sessionId === row.id) leases.releaseLease(db, { sliceId: row.sliceId, sessionId: row.id })
            }
          } catch (error) { /* 租约已被回收 */ }
        }
        emitChange(bus, db, root)
      } catch (error) {
        warn(ctx, '标记任务会话 interrupted 失败：' + String(error && error.message ? error.message : error))
      }
    }
  }
  sessionIndex.delete(session.id)
  forgetSessionInjection(session.id)
  invalidateActorCache(session.id)
}

/**
 * 重启/插件重载对账（v6.5）。
 *
 * 为什么从 apply() 里搬出来：apply() 是同步执行的，那一刻 workspaceRegistry 尚未就绪，
 * 于是 registry.listProjects() 返回 []，对账循环一次都不进 —— 它是**静默空转**，
 * 既不清会话也不报错。实测证据（lumio 真库）：库里 5 条 kind='qa' 的 active 会话，
 * 重启后原样还在；全部 4 条 interrupted 记录的 failureCode 都是 INTERRUPTED
 * （session/disposed 那条路径写的），**没有任何一条是 HOST_RESTART** ——
 * 也就是说这条对账从未在这台机器上成功跑过一次。
 *
 * 现在的做法：三个触发点，谁先就绪谁跑，且**幂等**（重复跑不会误伤，见 reconcileStaleSessions
 * 里的 live-agent 判定）：
 *   1. apply 时先跑一次 —— headless/CLI profile 没有 workspaceRegistry，靠这一条；
 *   2. workspaceRegistry 注入就绪后再跑一次 —— GUI profile 真正生效的就是这一条；
 *   3. 首次真正用到项目工具时补跑一次 —— 兜住「就绪回调比服务可用更早」的极端顺序。
 * 空转时不许安静：listProjects() 为空也要 warn 出来，否则下次还是没人知道它没跑。
 */
/**
 * 自愈：保证「当前 active PM」这条会话在 DSH 侧是**可见**的（不在归档集里）。
 *
 * 为什么需要（2026-12-09 15:10 实测事故）：轮换过程中 active PM 行可能指向一条已被归档的
 * 会话 —— 侧边栏看不到、面板「进入 PM 对话」也点不进去，用户的原话是「我一个能用 pm 都没」。
 * 归档集是 DSH 的持久状态，插件改不了历史，但能在启动/对账时把它纠正回来。
 * @returns {Promise<{ok:boolean, healed?:boolean, reason?:string, sessionId?:string}>}
 */
export async function ensurePmVisible(ctx, db) {
  let pm
  try {
    pm = store.listSessions(db, { kind: 'pm', status: 'active' })[0]
  } catch (error) { pm = undefined }
  if (!pm || !pm.dshSessionId) return { ok: false, reason: 'no-active-pm' }
  let ws
  try { ws = ctx && typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined } catch (error) { ws = undefined }
  if (!ws || typeof ws.unarchiveSession !== 'function') return { ok: false, reason: 'no-service', sessionId: pm.dshSessionId }
  let archived = []
  try { archived = Array.isArray(ws.archivedSessionIds) ? ws.archivedSessionIds : [] } catch (error) { archived = [] }
  if (!archived.includes(pm.dshSessionId)) return { ok: true, sessionId: pm.dshSessionId }
  try {
    await ws.unarchiveSession(pm.dshSessionId)
    try {
      db.appendEvent({
        kind: 'pm/unarchive-selfheal',
        subjectType: 'session',
        subjectId: pm.id,
        actorSession: pm.dshSessionId,
        payload: { reason: 'active-pm-was-archived', dshSessionId: pm.dshSessionId },
      })
    } catch (error) { /* 留痕失败不影响自愈 */ }
    return { ok: true, healed: true, sessionId: pm.dshSessionId }
  } catch (error) {
    return { ok: false, reason: 'unarchive-failed', message: String(error && error.message ? error.message : error), sessionId: pm.dshSessionId }
  }
}

export function reconcileOnReady(ctx, registry, deps, bus, options = {}) {
  const tag = options.tag || 'startup'
  let result = { projects: 0, checked: 0, interrupted: 0, leasesReleased: 0 }
  try {
    result = reconcileStaleSessions(ctx, registry, deps)
  } catch (error) {
    warn(ctx, '重启对账失败（' + tag + '）：' + String(error && error.message ? error.message : error))
    return result
  }
  if (result.projects === 0) {
    // 没有项目 = registry 还没就绪（或确实没有项目）。区别对待：前者要能被看见。
    warn(ctx, '重启对账空转（' + tag + '）：registry.listProjects() 返回 0 个项目，本次没有对账任何会话')
  }
  // 自愈：当前 PM 若被归档，把它放出来（否则用户「一个能用的 PM 都没有」）。
  try {
    const projects = registry.listProjects()
    for (const item of projects) {
      if (!item || !item.exists) continue
      let db
      try { db = registry.open(item.workspaceId !== undefined ? item.workspaceId : item.root) } catch (error) { db = undefined }
      if (!db) continue
      ensurePmVisible(ctx, db).catch(function () { /* 自愈失败不阻断对账 */ })
    }
  } catch (error) { /* 同上 */ }
  if (result.interrupted > 0) {
    let projects = []
    try { projects = registry.listProjects() } catch (error) { projects = [] }
    for (const item of projects) {
      if (!item || !item.exists) continue
      try {
        const db = registry.open(item.workspaceId !== undefined ? item.workspaceId : item.root)
        if (db) emitChange(bus, db, item.root)
      } catch (error) { /* 单个项目失败忽略 */ }
    }
    // 2026-12-09：对账把会话标成 interrupted 之后必须让 PM 知道，否则「重启后队友悄悄没了」
    // 仍然只能靠 PM 下次自己数人头。这里按项目聚合发一条，避免逐条唤醒。
    try {
      const byProject = new Map()
      for (const row of result.interruptedSessions || []) {
        const key = row.sliceId || row.sessionId
        byProject.set(key, row)
      }
      const items = Array.from(byProject.values()).map(function (row) {
        return { sessionId: row.sessionId, name: row.name, failureCode: row.failureCode, detail: '重启对账：DB 里 active 但进程内已无该会话' }
      })
      const text = formatDeathNotice(items)
      if (text) {
        let db = null
        try { db = projects.length > 0 ? registry.open(projects[0].workspaceId !== undefined ? projects[0].workspaceId : projects[0].root) : null } catch (error) { db = null }
        if (db) void notifyPm(ctx, deps, db, { text: text })
      }
    } catch (error) { /* 通知失败不影响对账结果 */ }
  }
  return result
}
/**
 * 注册全部会话钩子。重启对账只是**尝试**一次（真正生效见 reconcileOnReady）。
 * @returns {{projects:number, checked:number, interrupted:number, leasesReleased:number}}
 */
export function registerSessionHooks(ctx, registry, bus) {
  const deps = { ctx: ctx, registry: registry, bus: bus, store: store, leases: leases, project: project }
  const sessionIndex = new Map()
  // 失联通知器：窗口内合并，一次中断多个会话时只唤醒 PM 一次。
  const notifier = createDeathNotifier(ctx, deps)

  ctx.on('session/created', function (session) {
    try {
      if (!isProjectPreset(ctx, session)) return
      if (presetOf(ctx, session) === 'project-office') handlePmCreated(ctx, registry, bus, sessionIndex, session)
      else handleTaskCreated(ctx, registry, bus, sessionIndex, session)
    } catch (error) {
      warn(ctx, 'session/created 处理失败：' + String(error && error.message ? error.message : error))
    }
  })

  ctx.on('session/event', function (session, event) {
    try {
      if (!isProjectPreset(ctx, session)) return
      if (!event || typeof event.type !== 'string') return
      // 上下文压力观测（ADR-0005 §2.5）：只记内存，不写库。
      // assistant/message 带 usage（真实上下文 = 输入 + 缓存读写）；request/context 带模型窗口。
      // 面板的「交接换人」按钮就靠这两个数报警，见 snapshot.buildSnapshot 的 pmPressure。
      if (event.type === 'assistant/message') {
        noteUsage(session.id, event.data && event.data.usage)
        // 2026-12-10：同一份 usage 顺带喂给速率计量（RPM/TPM 滚动窗口）。
        // 面板要在 composer 上显示「几个会话在跑、各用什么模型、各自多快」，这是唯一的数据来源。
        recordMeterTurn(session.id, event.data && event.data.usage)
        recordUsageMetrics(registry, session, event)
        return
      }
      if (event.type === 'request/context') {
        noteContextWindow(session.id, event.data && event.data.contextWindow)
        return
      }
      // ADR-0004 §2.3：压缩后把 L1/L2 的注入标记置回「首步」。
      //
      // 为什么必须有这条：pendingFullInjection 是进程内状态，首步消费一次后就一直是 false，
      // 于是角色卡（## 开工/## 收工/## 红线）只在会话启动那一步注入过。lumio 真机会话
      // 978 轮里角色卡只出现过 5 次（全是会话重开），8 次 compaction 之后 0 次重注入 ——
      // 而压缩后正是模型最容易被「继续推进」的摘要叙事带着走、忘记角色边界的时刻。
      // 压缩摘要会 shadow 掉旧的 L1/L2 注入消息，这里重新标记，下一步 prompts.js 会再注入一份。
      if (event.type === 'compaction/end') {
        // sliceId 传 undefined：markSessionStartInjection 会保留原 lastSliceId，只把 pendingFull 置回 true。
        markSessionStartInjection(session.id, undefined)
        return
      }
      if (event.type !== 'model/selection') return
      handleModelSelection(ctx, registry, bus, sessionIndex, session, event)
    } catch (error) {
      warn(ctx, 'session/event 处理失败：' + String(error && error.message ? error.message : error))
    }
  })

  // 空白会话切换 preset：DSH 先落 agent-preset/selected 事件（投影随之推进），再 emit
  // 这个宿主事件，参数是 (session.id, 新 presetId) —— 注意不是 session 对象。
  //
  // 为什么必须有这条：session/created 那一刻读到的 preset 可能还是 header 口径（投影
  // 尚未建 cell），而切换发生在创建之后、第一个 turn 之前。只用 header 的结果是 actor
  // 缓存里留着按旧 preset 算出的身份/工具面，切换后仍然按旧口径跑（正缓存 TTL 5s、
  // 且缓存命中时不重算 preset）。把该会话的缓存整条作废，下一次 resolveActor 就会按
  // 新投影重新判定。身份仍以项目 sessions 表为准，所以这里不新建/结束 DB 行。
  ctx.on('agent-preset/selected', function (dshSessionId, agentPreset) {
    try {
      if (!dshSessionId) return
      // agentPreset 只是宿主给出的新值（用于日志/排障），身份不在这里算：
      // 缓存作废后由 resolveActor → presetOfSession 重新读投影。
      invalidateActorCache(dshSessionId)
      // 补一个真缺口：会话**创建时**若还不是 project-office（header 冻结在 standard），
      // session/created 钩子会跳过，于是这条会话永远拿不到 L1/L2 注入 ——
      // 实测旧 PM（session-b4b181cd，header=standard）跑了一整天，L1/L2 注入次数是 0，
      // 它只靠 persona + L0 工作，行为因此比「正规 PM」更放得开。
      // 这里只补**注入标记**，不改 PM 身份（谁当 PM 仍由显式路径决定，免得又出现抢班）。
      if (String(agentPreset || '') !== 'project-office') return
      let agent
      try { agent = ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(dshSessionId) : undefined } catch (error) { agent = undefined }
      const session = agent && agent.session
      const cwd = session && session.header ? session.header.cwd : undefined
      const rootInfo = cwd ? resolveRoot(registry, cwd) : undefined
      if (!rootInfo) return
      let db
      try { db = registry.open(rootInfo.workspaceId) } catch (error) { db = undefined }
      if (!db) return
      let row
      try { row = store.findSessionByDshId(db, dshSessionId) } catch (error) { row = undefined }
      if (!row || row.kind !== 'pm' || row.status !== 'active') return
      markSessionStartInjection(dshSessionId, undefined)
      remember(sessionIndex, session, { root: rootInfo.root, db: db, kind: 'pm' })
    } catch (error) {
      warn(ctx, 'agent-preset/selected 处理失败（' + String(agentPreset) + '）：' + String(error && error.message ? error.message : error))
    }
  })

  // waterfall：必须返回 next()（或决策），这里只观察 + 维护注入状态。
  ctx.on('agent/pre-step', async function (payload, next) {
    try {
      const agent = payload && payload.agent
      const session = agent && agent.session
      if (session && isProjectPreset(ctx, session)) {
        const actor = resolveActor(deps, agent)
        if (isProjectActor(actor)) {
          // 心跳（v7，平台缺陷 P0-2 / P2-10）：每一步都刷，粒度是「回合」。
          // 这一行是 PM 判断「它还活着吗」的唯一依据 —— 平台的 list_agents 只给回合级
          // running/inactive，不暴露 pid/心跳，2026-12-05 夜就因此重复派单 6 次。
          try { store.touchSession(actor.db, actor.session.id) } catch (error) { /* 心跳是观测，失败不阻断 */ }
          // 走到下一步 = 上一步发出的工具调用**全部返回了**（DSH 不会在一半工具还没回来时开下一步），
          // 所以「在飞」标记到这里就该失效。见下面 tools/pre-execute 的说明（task-e80713d9）。
          try { store.clearToolInFlight(actor.db, actor.session.id) } catch (error) { /* 观测，失败不阻断 */ }
          const wasPending = pendingFullInjection(session.id)
          noteStep(session.id, { step: payload.step, sliceId: actor.sliceId })
          // 本步的 L1/L2 已在 prompt 组装时注入（pendingFull=true）；落账后为下一步收紧。
          if (wasPending) consumeFullInjection(session.id, actor.sliceId)
        }
      }
    } catch (error) {
      warn(ctx, 'agent/pre-step 处理失败：' + String(error && error.message ? error.message : error))
    }
    return next()
  })

  // 平台缺陷 task-e80713d9：给「正在干活的长工具」留一个可判定的在飞信号。
  //
  // 现场：code 档 gate 是**一次** pwsh/bash 调用跑完 28–55 分钟，期间没有任何 step，
  // 于是唯一的心跳写入点 agent/pre-step 一次都不写；30 分钟阈值（< gate 上限 55min）
  // 直接把正在干活的会话判成 stale，session_spawn_task 的接替分支接着把它标
  // HEARTBEAT_TIMEOUT 并 releaseLeasesOfSession，唯一索引放行 —— 第二个会话被放进来
  // 抢同一棵工作树。
  //
  // 修法：工具开始前落一个在飞标记（本钩子），走到下一步时清掉（上面的 agent/pre-step）。
  // sessionLiveness 对「有在飞标记且未超豁免上限」的会话不判 stale —— 判的是「有没有活干」，
  // 而不是「多久没说话」。豁免有上限（DEFAULT_STALE_IN_FLIGHT_MS），真死在工具里的会话
  // 到点照样进 stale 被回收，所以不会出现「永不回收」。
  //
  // 这个钩子是纯观测：不返回决策、不阻断工具执行、写库失败也不报错（与心跳同一口径）。
  ctx.on('tools/pre-execute', function (exec, next) {
    try {
      const actor = resolveActor(deps, exec && exec.agent)
      if (isProjectActor(actor)) {
        store.markToolInFlight(actor.db, actor.session.id, exec && exec.name)
      }
    } catch (error) {
      // 观测失败不影响工具执行：宁可漏记一次在飞，也不让每个工具调用都因为记账失败而报错。
    }
    return next()
  })

  ctx.on('session/disposed', function (session) {
    try {
      if (!isProjectPreset(ctx, session)) return
      handleDisposed(ctx, registry, bus, sessionIndex, session, notifier)
    } catch (error) {
      warn(ctx, 'session/disposed 处理失败：' + String(error && error.message ? error.message : error))
    }
  })

  // 重启/插件重载对账：没有 live agent 的 active 任务会话标 interrupted。
  // 这里只是**第一次**尝试——此刻 registry 很可能还没就绪（见 reconcileOnReady 的说明）。
  // 真正的生效点在 index.js 的 workspaceRegistry 注入回调与首次工具调用。
  const reconcile = reconcileOnReady(ctx, registry, deps, bus, { tag: 'apply' })
  // 把对账能力交给调用方（index.js），供就绪回调/首用补跑。
  return Object.assign(reconcile, { reconcile: () => reconcileOnReady(ctx, registry, deps, bus, { tag: 'ready' }) })
}
