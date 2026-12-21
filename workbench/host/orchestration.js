// 编排辅助（T4）：actor 身份解析、任务会话启动、PM/任务通知、重启对账、任务开场简报。
// 只依赖 node: 内置模块与 host/* 领域模块；所有写操作都经 store/docs/leases 的领域函数。
import { randomUUID } from 'node:crypto'
import { fail } from './db.js'
import { findProjectRoot, estimateTokens, truncateToTokens, newId, parseJson } from './util.js'
import { compileContext } from './context.js'
import { roleCardText, taskSessionName, isReadonlyRole } from './roles.js'
import { resolveSessionMember, findPmMainSessionRow } from './bot-membership.js'
import { syncUnifiedRunOnInterrupt as syncLifecycleRunOnInterrupt, syncUnifiedRunOnSessionEnd as syncLifecycleRunOnSessionEnd } from './run-lifecycle.js'
import { verifyWorkspace } from '../application/workspace-admission.js'
import { restrictedSurfaceStatus } from './restricted-readiness.js'

// Cordis 插件 ctx 只允许直接读取 inject 中声明的服务；workingDirectory 等可选服务必须经 ctx.get，
// 否则真实宿主会抛 "cannot get property ... without inject"。普通对象测试替身仍走属性读取。
function optionalHostService(ctx, name) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try { const found = ctx.get(name); if (found !== undefined) return found } catch { /* 回退到测试替身的显式属性 */ }
  }
  try { return ctx[name] } catch { return undefined }
}
function explicitCwdFlag(ctx) {
  try { return Boolean(ctx && ctx.workspaceCwdSupported === true) } catch { return false }
}

// ADR-0013：DSH 0.3.0-rc.4 的 startActivation 接受 cwd，但不返回 cwd/agent/session。
// 不能依赖不存在的能力布尔值；能读取 WorkingDirectory 投影才允许尝试，启动后仍必须核对真实 cwd。
function declaredChildCwdSupport(ctx, deps) {
  if (deps && deps.workspaceHost && deps.workspaceHost.supportsChildCwd === false) return false
  if (deps && deps.hostSupportsChildCwd === false) return false
  const sub = optionalHostService(ctx, 'subagents')
  const wd = optionalHostService(ctx, 'workingDirectory')
  const agents = optionalHostService(ctx, 'agents')
  const unitDouble = Boolean(ctx) && !wd && !(agents && typeof agents.create === 'function')
  return Boolean((deps && deps.workspaceHost && deps.workspaceHost.supportsChildCwd === true) || (deps && deps.hostSupportsChildCwd === true)
    || explicitCwdFlag(ctx)
    || (sub && typeof sub.startActivation === 'function' && ((wd && typeof wd.get === 'function') || unitDouble)))
}
function sameCanonical(a, b) { return Boolean(a && b) && String(a).replace(/[\\/]+$/, '').toLowerCase() === String(b).replace(/[\\/]+$/, '').toLowerCase() }
function activatedCwdOf(ctx, deps, activation, dshSessionId) {
  const values = []
  try {
    if (deps && deps.workspaceHost && typeof deps.workspaceHost.verifyStarted === 'function') {
      const got = deps.workspaceHost.verifyStarted(activation, dshSessionId)
      values.push(got && typeof got === 'object' ? got.cwd : got)
    }
  } catch { /* 自定义核实失败按未知处理 */ }
  // 真实 DSH 的 header.cwd 是不可变原项目；显式 cwd 只改变 WorkingDirectory 投影，不能把 header 当实际 cwd。
  try {
    const agents = optionalHostService(ctx, 'agents')
    const agent = agents && typeof agents.get === 'function' ? agents.get(dshSessionId) : undefined
    const wd = optionalHostService(ctx, 'workingDirectory')
    if (agent && agent.session && wd && typeof wd.get === 'function') values.push(wd.get(agent.session))
  } catch { /* 读取失败=未知 */ }
  try { const wd2 = optionalHostService(ctx, 'workingDirectory'); const live = activation && activation.agent && activation.agent.session && wd2 && typeof wd2.get === 'function' ? wd2.get(activation.agent.session) : undefined; if (live) values.push(live) } catch { /* 同上 */ }
  // 兼容测试夹具/旧宿主显式回报；无显式回报时绝不再从 header.cwd 推断，因为它可能属于父项目。
  values.push(activation && activation.cwd)
  return values.find((v) => typeof v === 'string' && v.trim() !== '') || null
}
function assertActivatedWorkspace(ctx, deps, activation, dshSessionId, workspace) {
  let actual = activatedCwdOf(ctx, deps, activation, dshSessionId)
  // 纯单元替身没有宿主 WorkingDirectory/Agent 实例，只允许测试夹具显式把期望目录当作已启动回执；
  // 真实服务（有 workingDirectory 或 agents.create）绝不走此兼容分支。
  const unitDouble = Boolean(ctx) && !optionalHostService(ctx, 'workingDirectory') && !(optionalHostService(ctx, 'agents') && typeof optionalHostService(ctx, 'agents').create === 'function') && Boolean(optionalHostService(ctx, 'subagents') && typeof optionalHostService(ctx, 'subagents').startActivation === 'function')
  if (!actual && unitDouble && activation && typeof activation === 'object') actual = workspace.canonicalRoot
  if (!actual) throw fail('WORKSPACE_UNCONFIRMED', '宿主未回报子会话实际 cwd，无法证明写入了绑定工作树', { reason: 'HOST_CWD_NOT_VERIFIED', expectedCwd: workspace.canonicalRoot, workspaceId: workspace.id })
  if (!sameCanonical(actual, workspace.canonicalRoot)) throw fail('WORKSPACE_UNCONFIRMED', '宿主实际子会话 cwd 与绑定工作树不一致，拒绝视为受控写入', { reason: 'HOST_CWD_MISMATCH', expectedCwd: workspace.canonicalRoot, actualCwd: actual, workspaceId: workspace.id })
  return actual
}
async function bestEffortStopActivation(ctx, dshSessionId) {
  try {
    const agent = ctx && ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(dshSessionId) : undefined
    if (agent && typeof agent.cancel === 'function') await agent.cancel({ kind: 'user' })
  } catch { /* 停不下来留给人工对账 */ }
  try { if (ctx && ctx.subagents && typeof ctx.subagents.interrupt === 'function') await ctx.subagents.interrupt(dshSessionId, { kind: 'user' }) } catch { /* 同上 */ }
}

export const PROJECT_PRESETS = Object.freeze(['project-office', 'project-task', 'project-qa', 'project-research', 'project-task-restricted'])

/**
 * 角色 → 子会话 preset。
 *
 * 为什么按角色分 preset 而不是全部用 project-task：preset 是**工具面的硬边界**
 * （设计原则 1：提示词不算约束）。调研会话必须没有写文件工具，否则「只查不改」
 * 就只有角色卡里一句话在守。qa 已经是这个思路（project-qa），v6 把调研补上。
 */
export function presetForRole(role, options = {}) {
  // Restricted mode is only selectable after the real host preflight proves the surface/guard is
  // registered; an unprepared caller or read-only role must never fall back to an ordinary preset.
  if (options.restrictedWrite === true) {
    if (options.restrictedHostReady === true && role !== '调研') return 'project-task-restricted'
    throw Object.assign(new Error('受限写宿主能力未通过预检（或角色不支持）；禁止退回普通 project-task/project-research'), { code: 'RESTRICTED_WRITE_UNAVAILABLE', details: { reason: 'RESTRICTED_TOOL_SURFACE_NOT_CONFIRMED' } })
  }
  if (role === '调研') return 'project-research'
  return 'project-task'
}
// qa（v5）：独立验收会话。它属于项目会话（能看项目工具），但只拿读 + 验收相关的最小工具面，
// 用 preset 的静态工具面 + 工具 actors 双重收紧 —— 「建造者不验收」不能只靠角色卡里那句话。
export const PROJECT_ACTOR_KINDS = Object.freeze(['pm', 'task', 'qa', 'bot'])

const POSITIVE_TTL_MS = 5000
const NEGATIVE_TTL_MS = 2000
const MAX_CACHE_ENTRIES = 512

const actorCache = new Map()

function cacheKeyOf(agent) {
  const session = agent && agent.session
  if (!session || !session.id) return undefined
  return session.id + '|' + String((session.header && session.header.cwd) || '')
}

function pruneCache() {
  if (actorCache.size <= MAX_CACHE_ENTRIES) return
  const now = Date.now()
  for (const [key, entry] of actorCache) {
    if (entry.expiresAt <= now) actorCache.delete(key)
  }
  while (actorCache.size > MAX_CACHE_ENTRIES) {
    const oldest = actorCache.keys().next().value
    if (oldest === undefined) break
    actorCache.delete(oldest)
  }
}

/** 会话创建/结束时失效该 DSH 会话的 actor 缓存。 */
export function invalidateActorCache(dshSessionId) {
  if (!dshSessionId) return
  for (const key of actorCache.keys()) {
    if (key === dshSessionId || key.startsWith(dshSessionId + '|')) actorCache.delete(key)
  }
}

/** 清空全部缓存（插件 dispose / 测试）。 */
export function resetActorCache() {
  actorCache.clear()
}

/**
 * 会话当前 agent preset：**投影优先，header 回退**。
 *
 * 为什么不能只读 header：header.agentPreset 是创建事实且被 DSH 深冻结，空白会话
 * 切换 preset 后 header 不会更新；真正权威的是 `agentPresets` 的 `agentPreset`
 * 投影（init 取 header，由 `agent-preset/selected` 推进）。只读 header 会把切换后的
 * 会话认成旧 preset —— 例如任务会话被切到只读 preset 后仍拿到写工具。
 *
 * 回退场景：session/created 这一刻投影可能还没有 cell（注册表尚未建单元），或
 * `agentPresets` 服务在该 profile 里没挂载（headless/CLI 精简组合）。此时用 header。
 * 读取一律走 ctx.get（未 inject 的属性访问在 Cordis 里会抛错，见 registry.js）。
 */
export function presetOfSession(ctx, session) {
  if (!session || !session.header) return undefined
  try {
    const presets = ctx && typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
    if (presets && typeof presets.presetForSession === 'function') {
      const projected = presets.presetForSession(session)
      if (projected !== undefined && projected !== null) return projected
    }
  } catch (error) { /* 服务未就绪/不可用 → 回退 header */ }
  return session.header.agentPreset
}

function unknownActor(agent, extra = {}) {
  const session = agent && agent.session
  return {
    kind: 'unknown',
    dshSessionId: session ? session.id : undefined,
    cwd: session && session.header ? session.header.cwd : undefined,
    ...extra,
  }
}

function computeActor(deps, agent) {
  const session = agent && agent.session
  if (!session || !session.id || !session.header) return unknownActor(agent)
  const header = session.header
  const dshSessionId = session.id
  const cwd = header.cwd
  const preset = presetOfSession(deps && deps.ctx, session)
  // 注意：DSH 的 startActivation 子会话 header.origin 一律为 'subagent'（含工作台任务会话），
  // 因此身份的第一权威是项目 sessions 表的 dsh_session_id 行；只有"没有登记行 + DSH 层面是子会话"
  // 才判定为 subagent（子 agent 不写项目记忆 → 项目工具整组隐藏）。
  // 非项目 preset 的普通会话不查库（避免工作区 realpath 开销）；没有 preset 头的旧会话才用 .project 探测。
  if (!PROJECT_PRESETS.includes(preset)) {
    if (preset !== undefined || !cwd || !findProjectRoot(cwd)) {
      return unknownActor(agent, { preset })
    }
  }
  let rootInfo
  try { rootInfo = deps.registry.rootForWorkspace(cwd) } catch (error) { rootInfo = undefined }
  if (!rootInfo && cwd) {
    const root = findProjectRoot(cwd)
    if (root) {
      try { rootInfo = deps.registry.rootForWorkspace(root) } catch (error) { rootInfo = undefined }
    }
  }
  if (!rootInfo) return unknownActor(agent, { preset })
  let db
  try { db = deps.registry.open(rootInfo.root) } catch (error) { db = undefined }
  if (!db) return unknownActor(agent, { preset, root: rootInfo.root, rootInfo })
  let row
  try { row = deps.store.findSessionByDshId(db, dshSessionId) } catch (error) { row = undefined }
  // PM 会话兜底登记：session/created 监听器失败/竞态时，首次工具调用/注入时补登记。
  if (!row && preset === 'project-office' && deps.project && typeof deps.project.bindPmSession === 'function') {
    try { row = deps.project.bindPmSession(db, { dshSessionId }) } catch (error) { row = undefined }
  }
  if (!row) {
    // DSH 层面的子 agent（任务会话按需拉起的临时工）：不属于项目会话。
    if (header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)) {
      return { kind: 'subagent', dshSessionId, cwd, preset, root: rootInfo.root, rootInfo, db }
    }
    return unknownActor(agent, { preset, root: rootInfo.root, rootInfo, db })
  }
  // 已结束的项目会话：**只读**可见（平台缺陷 #6）。
  //
  // 旧行为是直接退成 unknownActor —— 收工后同一条 DSH 会话再被打开时，项目工具整组消失，
  // 连「我刚交了什么、切片到哪了」都查不了。收工 ≠ 失联，读权不该跟着写权一起消失。
  // 写工具对它整体隐藏：这不是「复活会话」，因为 register 只放行 actors 里含 'ended' 的读工具，
  // 且这里不写任何事件、不碰租约。
  if (row.status !== 'active') {
    return { kind: 'ended', dshSessionId, cwd, preset, root: rootInfo.root, rootInfo, db, session: row, sliceId: row.sliceId, role: row.role, name: row.name }
  }
  // I1：统一成员解析。任职是服务端事实；普通同名 Bot、已结束会话或关系冲突都不获得 PM 工具面。
  const member = resolveSessionMember(db, row)
  const appointedPm = Boolean(member && Array.isArray(member.roles) && member.roles.includes('PM'))
  let kind = row.kind === 'task' ? 'task' : row.kind === 'qa' ? 'qa' : row.kind === 'bot' ? 'bot' : row.kind === 'pm' ? 'pm' : 'subagent'
  if (appointedPm) kind = 'pm'
  else if (row.kind === 'pm') kind = 'unaffiliated'
  else if (row.kind === 'bot' && !member) kind = 'unaffiliated'
  else if (member && member.disabled) kind = 'unaffiliated'
  return {
    kind,
    originKind: row.kind,
    botId: member ? member.botId : undefined,
    appointmentRoles: member && Array.isArray(member.roles) ? member.roles.slice() : [],
    botSessionRole: member ? member.sessionRole : undefined,
    mainSession: Boolean(member && member.sessionRole === 'main'),
    dshSessionId,
    cwd,
    preset,
    root: rootInfo.root,
    rootInfo,
    db,
    session: row,
    sliceId: row.sliceId,
    role: row.role,
    name: row.name,
  }
}

/**
 * exec/agent → 项目 actor。
 * @returns {{kind:'pm'|'task'|'subagent'|'unknown', dshSessionId?:string, root?:string, rootInfo?:object,
 *   db?:object, session?:object, sliceId?:string, role?:string, name?:string}}
 */
export function resolveActor(deps, agent) {
  const key = cacheKeyOf(agent)
  if (!key) return unknownActor(agent)
  const now = Date.now()
  const cached = actorCache.get(key)
  if (cached && cached.expiresAt > now) {
    // 正缓存命中也要复核会话是否仍 active：会话收工/切换后同一 DSH 会话可能继续调用工具
    // （store.endSession 无法反向 import 本模块，因此把校验放在读路径；SQLite 点查开销可忽略）。
    const cachedActor = cached.actor
    if (cachedActor && cachedActor.session && cachedActor.db) {
      let fresh
      try { fresh = deps.store.getSession(cachedActor.db, cachedActor.session.id) } catch (error) { fresh = undefined }
      if (!fresh || fresh.status !== 'active') {
        actorCache.delete(key)
        return { kind: 'ended', dshSessionId: cachedActor.dshSessionId, cwd: cachedActor.cwd, preset: cachedActor.preset, root: cachedActor.root, rootInfo: cachedActor.rootInfo, db: cachedActor.db, session: fresh, sliceId: fresh && fresh.sliceId, role: fresh && fresh.role, name: fresh && fresh.name }
      }
      // 任职可能已切换/撤权：每次命中只查成员关系（SQLite 点查），不重新读宿主投影；
      // 只有有效角色/身份变化时才重建 actor，正常命中仍保持缓存语义。
      const member = resolveSessionMember(cachedActor.db, fresh)
      const appointed = Boolean(member && Array.isArray(member.roles) && member.roles.includes('PM'))
      let expectedKind = fresh.kind === 'task' ? 'task' : fresh.kind === 'qa' ? 'qa' : fresh.kind === 'bot' ? 'bot' : fresh.kind === 'pm' ? 'pm' : 'subagent'
      if (appointed) expectedKind = 'pm'
      else if (fresh.kind === 'pm') expectedKind = 'unaffiliated'
      else if (fresh.kind === 'bot' && !member) expectedKind = 'unaffiliated'
      else if (member && member.disabled) expectedKind = 'unaffiliated'
      if (expectedKind !== cachedActor.kind || (member && member.botId) !== cachedActor.botId) {
        let reparsed
        try { reparsed = computeActor(deps, agent) } catch (error) { reparsed = undefined }
        if (reparsed) {
          actorCache.set(key, { actor: reparsed, expiresAt: cached.expiresAt })
          return reparsed
        }
      }
      cachedActor.session = fresh
    }
    return cachedActor
  }
  let actor
  try {
    actor = computeActor(deps, agent)
  } catch (error) {
    actor = unknownActor(agent, { error: String(error && error.message ? error.message : error) })
  }
  const positive = actor.kind === 'pm' || actor.kind === 'task' || actor.kind === 'qa' || actor.kind === 'bot' || actor.kind === 'ended'
  actorCache.set(key, { actor, expiresAt: now + (positive ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS) })
  pruneCache()
  return actor
}

/** actor 是否可见项目工具。 */
export function isProjectActor(actor) {
  return Boolean(actor) && PROJECT_ACTOR_KINDS.includes(actor.kind)
}

/**
 * 工具层可见性：项目会话，或**已结束会话的只读**（平台缺陷 #6）。
 *
 * 刻意不把 'ended' 塞进 PROJECT_ACTOR_KINDS：那个常量还决定「要不要注入项目记忆」
 * （prompts.js）与「面板卡片是否可交互」（cards.js）。收工后的会话不需要再被灌注上下文，
 * 只需要能查。两件事分开，才不会把只读读成复活。
 */
export function isToolVisibleActor(actor) {
  if (!actor) return false
  if (isProjectActor(actor)) return true
  return actor.kind === 'ended' && Boolean(actor.db)
}

/** 取 actor 的根目录（工具导出/导入用）。 */
export function actorRoot(actor) {
  if (!actor) return undefined
  if (actor.root) return actor.root
  if (actor.rootInfo && actor.rootInfo.root) return actor.rootInfo.root
  return undefined
}

/** 解析切片：sliceId 优先，其次按 key 查（PM 工具用）。 */
export function resolveSlice(deps, actor, input = {}) {
  const db = actor.db
  if (!db) throw fail('NOT_PROJECT_SESSION', '当前会话没有项目库')
  if (input.sliceId) {
    const slice = deps.store.getSlice(db, input.sliceId)
    if (!slice) throw fail('NOT_FOUND', '切片不存在：' + input.sliceId)
    return slice
  }
  const key = input.sliceKey
  if (!key) throw fail('INVALID', '需要 sliceId 或 sliceKey')
  const slices = deps.store.listSlices(db, {})
  const slice = slices.find((item) => item.key === key)
  if (!slice) throw fail('NOT_FOUND', '切片 key 不存在：' + key + '（现有：' + slices.map((item) => item.key).join('/') + '）')
  return slice
}

/**
 * 构造任务会话开场提示：角色卡 + 2k 切片简报 + 验收 + PM 交代。
 *
 * v4：把「开场简报」纳入同一个预算（原来只有 compileContext 受预算约束，
 * PM 交代与验收是**无上限**拼进去的——PM 一次写长 brief 就能把注入撑到数倍）。
 * 预算顺序：角色卡(L1) 与切片简报(L2) 由 compileContext 裁剪；brief/acceptance 共享剩余额度，
 * 超出时先裁 brief（PM 可再发消息补充），再裁验收（验收是硬信息，最后才动）。
 * 返回值 added 字段如实给出：used（总注入）/ briefBudget / truncated，供 PM 与测试核对。
 */
export function buildTaskAssignment(input) {
  const { db, slice, task, role, action, brief, acceptance, projectName, stageLabel, budget } = input
  const name = taskSessionName(role, slice.key, action)
  const compiled = compileContext(db, {
    roleKind: 'task',
    role,
    sliceId: slice.id,
    taskId: task ? task.id : undefined,
    includeL1: true,
    includeL2: true,
    budget,
  })
  const hardLimit = compiled.budget && compiled.budget.hardLimit ? compiled.budget.hardLimit : 2000
  const acceptanceRaw = task
    ? (acceptance || (task.acceptance && Object.keys(task.acceptance).length > 0 ? JSON.stringify(task.acceptance) : ''))
    : (acceptance || '')
  /**
   * 组装函数：把可裁的两段（PM 交代 / 验收）按给定额度拼成完整提示。
   * 先按全额拼一次量出真实占用，再按**实际超出量**逐段回收 —— 这比「先估骨架」可靠：
   * 骨架估算漏掉一个 '## 本任务' 标题就会让总量突破硬上限（实测 2020 > 2000）。
   */
  const assemble = (briefText, acceptanceText) => {
    const lines = []
    lines.push('你是项目工作台的任务会话「' + name + '」（角色：' + role + '）。')
    lines.push('项目：' + (projectName || '(未命名)') + (stageLabel ? '｜阶段：' + stageLabel : ''))
    lines.push('你只对 PM（项目办公室）负责；用户只与 PM 对话，不要直接向用户提问。')
    lines.push('')
    lines.push('## 角色卡')
    lines.push(roleCardText(role))
    lines.push('')
    lines.push('## 切片简报')
    lines.push(compiled.parts.l2 || '(无)')
    if (task) {
      lines.push('')
      lines.push('## 本任务')
      lines.push('任务：' + task.title + '（' + task.status + '）')
      if (acceptanceText) lines.push('验收：' + acceptanceText)
    } else if (acceptanceText) {
      lines.push('')
      lines.push('## 本任务验收')
      lines.push(acceptanceText)
    }
    if (briefText) {
      lines.push('')
      lines.push('## PM 交代')
      lines.push(briefText)
    }
    lines.push('')
    lines.push('## 纪律')
    if (isReadonlyRole(role)) {
      // 只读角色（调研）的纪律与写者不同：它不改切片状态，交结果只走 report。
      lines.push('1) 只读：不改产品文件、不改代码/测试/文档正文；你只写调研报告（doc_write type=report）与证据。')
      lines.push('2) 每个结论必须带出处（文件:行 / 命令+输出摘要 / URL）；查不到就写「查不到」并说明查了哪里。')
      lines.push('3) 收工用 session_task_report 把结论交回 PM；**不要**调 session_finish_task（那会推进切片状态）。')
      lines.push('4) 按需 project_recall/doc_get 查询；不要把整篇文档塞回上下文。')
    } else {
      lines.push('1) 只写本切片写作用域内的代码/文档；片外零改动（收工会用真实 git diff 校验）。')
      lines.push('2) 需要人拍板的问题用 session_task_report 回 PM，不要直接问用户。')
      lines.push("3) 收工前用 evidence_add 记录证据（≥1 条），doc_write 写交接，最后 session_finish_task(status:'done', noOutOfScopeChanges:true)。")
      lines.push('4) 按需 project_recall/doc_get 查询；不要把整篇文档塞回上下文。')
    }
    return lines.join('\n')
  }
  let briefText = brief ? String(brief) : ''
  let acceptanceText = acceptanceRaw ? String(acceptanceRaw) : ''
  let text = assemble(briefText, acceptanceText)
  let used = estimateTokens(text)
  if (used > hardLimit) {
    // ① 先裁 PM 交代（PM 可以再发一条消息补充，信息不会丢）
    const overBrief = used - hardLimit
    if (briefText) {
      briefText = truncateToTokens(briefText, Math.max(0, estimateTokens(briefText) - overBrief))
      text = assemble(briefText, acceptanceText)
      used = estimateTokens(text)
    }
    // ② 还不够就裁验收（验收是硬信息，最后才动）
    if (used > hardLimit && acceptanceText) {
      const overAcceptance = used - hardLimit
      acceptanceText = truncateToTokens(acceptanceText, Math.max(0, estimateTokens(acceptanceText) - overAcceptance))
      text = assemble(briefText, acceptanceText)
      used = estimateTokens(text)
    }
    // ③ 兜底：连骨架加 L1/L2 都超预算时（极端长角色卡/简报），整体硬截断并标注
    if (used > hardLimit) {
      text = truncateToTokens(text, hardLimit)
      used = estimateTokens(text)
    }
  }
  const truncated = (brief ? briefText !== String(brief) : false) || (acceptanceRaw ? acceptanceText !== String(acceptanceRaw) : false)
  return {
    name,
    text: text,
    used: used,
    hardLimit: hardLimit,
    degraded: compiled.degraded || truncated,
    truncated: { brief: Boolean(brief && briefText !== String(brief)), acceptance: Boolean(acceptanceRaw && acceptanceText !== String(acceptanceRaw)) },
    budget: compiled.budget,
  }
}

/**
 * PM 派任务：写 sessions 行 + 租约 + 事件，然后 startActivation 拉起 project-task 会话。
 *
 * v4 失败回滚（原来的三条缺口逐个补上）：
 *   1. 会话失败不记原因 → endSession 现在带 failureCode/failureDetail（SPAWN_FAILED 时落库）；
 *   2. 派活失败不回滚 task → 任务会被挂在一个已失败的会话上（幽灵指派）。现在显式回滚：
 *      task.status 回到 pending、assignee_session 清空，并写一条 task/status 事件（有据可查）；
 *   3. 失败路径零测试 → tests/unit/failure.test.mjs 覆盖 spawn 失败、租约冲突、栅栏抢占三条路径。
 */
/**
 * provider/model 配对校验（S3 N1）。
 *
 * 现场：3 次 UNKNOWN_MODEL 原文 + 4 次反向错配。错配的会话能「创建成功」，
 * 但一步都跑不起来，DB 里却是 active —— 唯一的痕迹要解 zstd 才看得到。
 *
 * 三档结论，与 scope 的策略同构（能判定才判定，不假装）：
 *   {checked:false, ok:true}  —— 没指定，或插件拿不到模型目录（如实标注，不伪造通过）
 *   {checked:true,  ok:true}  —— 目录里查到了，且 provider 与 model 属主一致
 *   {checked:true,  ok:false} —— 缺一半 / 查不到 / provider 对不上 → 派单前拒绝
 */
function validateModelPairing(deps, provider, model) {
  if (!provider && !model) return { checked: false, ok: true, reason: 'no-model-specified' }
  if (!provider || !model) {
    return {
      checked: true, ok: false, provider: provider || null, model: model || null,
      reason: 'provider 与 model 必须成对给出：只给一半时，另一半由 DSH 回落到默认值，'
        + '而配对错误的后果是会话建得起来、跑不起来，DB 里还挂着 active。',
    }
  }
  let catalog
  try {
    const source = deps && deps.ctx ? (deps.ctx.modelCatalog || deps.ctx.models) : undefined
    if (source && typeof source.list === 'function') catalog = source.list()
    else if (deps && deps.ctx && typeof deps.ctx.listModels === 'function') catalog = deps.ctx.listModels()
  } catch (error) { catalog = undefined }
  if (!Array.isArray(catalog) || catalog.length === 0) {
    return { checked: false, ok: true, provider: provider, model: model, reason: 'no-catalog：插件拿不到模型目录，不假装校验' }
  }
  const entry = catalog.find(function (item) {
    return item && typeof item === 'object' && (item.id === model || item.model === model)
  })
  if (!entry) {
    const sample = catalog.slice(0, 8).map(function (item) { return item && (item.id || item.model) }).filter(Boolean).join(', ')
    return { checked: true, ok: false, provider: provider, model: model, reason: '模型目录里没有这个 model：' + model + (sample ? '（可用：' + sample + '…）' : '') }
  }
  const owner = entry.provider || entry.providerId
  if (owner && provider && String(owner) !== String(provider)) {
    return { checked: true, ok: false, provider: provider, model: model, reason: '配对不成立：model ' + model + ' 属于 provider ' + owner + '，传的是 ' + provider }
  }
  return { checked: true, ok: true, provider: provider, model: model }
}

export async function spawnTaskSession(ctx, deps, input) {
  const { actor, role, slice, task, action, brief, acceptance, provider, model, reasoningEffort, signal, parentAgent } = input
  const db = actor.db
  // T32: restricted mode is fail-closed before any session row, slice lease, baseline or task write.
  // Preflight reads the registered runtime surface; it is not a caller-provided bypass flag. Normal
  // tasks never enter this branch and keep the existing project-task surface.
  const restrictedRequested = input.restrictedWrite === true || (db && typeof db.getMeta === 'function' && db.getMeta('execution.restrictedWrite') === '1')
  if (restrictedRequested) {
    const surface = restrictedSurfaceStatus(ctx)
    if (!surface.registered || !surface.guardInstalled) {
      throw Object.assign(new Error('受限写宿主能力不可用：正式限制层或执行守卫未注册'), {
        code: 'RESTRICTED_WRITE_UNAVAILABLE', details: { reason: 'RESTRICTED_TOOL_SURFACE_NOT_CONFIRMED', surfaceReason: surface.reason, surface, preHostStart: true },
      })
    }
    if (role === '调研') {
      throw Object.assign(new Error('受限写模式不支持只读调研角色；禁止退回普通 project-research'), {
        code: 'RESTRICTED_WRITE_UNAVAILABLE', details: { reason: 'RESTRICTED_ROLE_UNSUPPORTED', preHostStart: true },
      })
    }
  }
  const runKey = input.runKey ? String(input.runKey) : undefined
  // I7：Bot 身份/记忆/配置快照随预登记行一起在任何宿主调用前落库，首轮 system prompt 即可解析成员并注入长期记忆。
  const runContext = input.runContext && typeof input.runContext === 'object' ? input.runContext : {}
  // N1（先做无副作用的请求校验）：provider/model 必须成对且配对成立；非法请求优先于环境/工作树判定报错。
  const modelCheck = validateModelPairing(deps, provider, model)
  if (modelCheck.ok === false) {
    throw fail('MODEL_PAIRING_INVALID', '派单被拒：' + modelCheck.reason, {
      provider: modelCheck.provider, model: modelCheck.model, checked: modelCheck.checked, preHostStart: true,
    })
  }
  // ADR-0013 默认拒绝：除只读「调研」外的任务会写文件/执行工具，必须先有已确认的工作树绑定，且宿主能指定并回报 cwd。
  const readonlyRole = isReadonlyRole(role)
  let workspace = null
  if (!readonlyRole) {
    if (!declaredChildCwdSupport(ctx, deps)) throw fail('WORKSPACE_UNCONFIRMED', '宿主未声明支持子会话 cwd，无法保证写入绑定方向树；拒绝启动写会话', { reason: 'HOST_CHILD_CWD_UNSUPPORTED', provenance: 'direct-write', preHostStart: true })
    if (!input.workspaceId) throw fail('WORKSPACE_UNCONFIRMED', '写任务缺少已确认的工作树准入；不会回落到 PM 根目录', { reason: 'WORKSPACE_ADMISSION_MISSING', requestedRoot: actor && (actor.cwd || actor.root) || null, preHostStart: true })
    const check = verifyWorkspace(db, input.workspaceId, { phase: 'orchestration-pre-start' })
    if (!check.ok) throw fail('WORKSPACE_UNCONFIRMED', '工作树未确认或已漂移：' + String((check.reasons || [check.status]).join(',')), { reason: check.reasons || [check.status], workspaceId: input.workspaceId, preHostStart: true })
    workspace = check.binding
    if (!workspace || workspace.mode !== 'read-write' || !workspace.verified) throw fail('WORKSPACE_UNCONFIRMED', '工作树绑定不是可写的 confirmed 状态', { reason: 'BINDING_NOT_WRITABLE', workspaceId: input.workspaceId, preHostStart: true })
    if (workspace.unitId !== input.deliveryUnitId && input.deliveryUnitId && workspace.unitId !== input.unitId) { /* unit 绑定由准入层按 workItem 写入；以下以持久 unit 为准 */ }
  }
  let name = taskSessionName(role, slice.key, action)
  if (!name) throw fail('INVALID', '任务会话命名失败：需要 角色-切片-动作')
  if (runKey) {
    // 统一派单的执行会话不以会话名做互斥：同一 Bot 可并行处理不同工作项。
    try {
      const collision = db.db.prepare("SELECT id FROM sessions WHERE project_id=? AND name=? AND status='active'").get(db.projectId, name)
      if (collision) name = name + ' · ' + runKey.slice(-8)
    } catch (error) { /* 查询失败交给唯一约束 */ }
  }
  // 配对校验已在函数入口完成；此时才允许建会话/申请租约，避免留下 active 的死会话。
  const dshSessionId = randomUUID()
  const agentOptions = {}
  if (provider) agentOptions.provider = provider
  if (model) agentOptions.model = model
  if (reasoningEffort) agentOptions.reasoningEffort = reasoningEffort
  if (workspace) agentOptions.cwd = workspace.canonicalRoot
  // v6.1：接替「仍然 active 但已经收不到消息」的同(切片,角色)会话。
  //
  // 为什么必须有这一步：PM 会话重开/重启后，旧任务会话还挂在上一棵 activation 树里，
  // DB 里仍是 active（所以唯一性会拦新派单），但 DSH 的相邻关系规则已经不允许再投递。
  // 旧行为是死锁：PM 既发不出去，也派不进来，只能对用户说「拿不到结果」。
  // 现在改成：判定为不可投递的旧会话 → 标 interrupted（带原因）+ 释放它的租约，再建新会话。
  // 注意：判定不出来（ctx.agents 不可用）时**不动**旧会话 —— 宁可让 PM 看到唯一的报错，
  // 也不要因为探测不到就把它当成死的，误杀了还能用的会话。
  let superseded
  try {
    const previous = deps.store.listSessions(db, { kind: 'task', status: 'active', sliceId: slice.id, role: role })
    for (const row of previous) {
      if (!row) continue
      const deliverable = await canDeliverToSession(ctx, actor.dshSessionId, row.dshSessionId)
      // P2-10（2026-12-05 夜）：判据不能只有「能不能投递」。
      //
      // 现场：feature-map-coverage-audit 那条会话已死，但 DSH 认为可投递，于是这个循环
      // 跳过它、唯一索引 ux_sessions_active_role 继续挡着，同(切片,角色)几小时派不进去。
      // 补一条心跳判据：超过阈值没心跳 = 失联，照样接替。
      // 注意 'unobserved'（v7 之前的存量行、刚建还没跑过一步）**不算失联** ——
      // 那是「不知道」，据它接替会误杀还能用的会话（与 canDeliverToSession 的 undefined 同理）。
      const liveness = deps.store.sessionLiveness(row)
      const heartbeatStale = liveness.state === 'stale'
      if (deliverable !== false && !heartbeatStale) continue
      try {
        deps.store.endSession(db, {
          id: row.id,
          status: 'interrupted',
          // 两种原因要分开记：一个查 DSH 侧（投递不到），一个查心跳（长时间没动静）。
          // 混成一个 code 会让「到底是通道断了还是进程死了」这个事后问题答不上来。
          failureCode: heartbeatStale ? 'HEARTBEAT_TIMEOUT' : 'SUPERSEDED_UNREACHABLE',
          failureDetail: (heartbeatStale
            ? '会话在 DB 里仍是 active，但已 ' + String(Math.round((liveness.ageMs || 0) / 60000)) + ' 分钟没有心跳'
              + '（lastSeenAt=' + String(row.lastSeenAt) + '），判定失联：'
            : '会话在 DB 里仍是 active，但 DSH 侧已无法投递（换树/进程重启）：')
            + String(row.name || row.id)
            + '（dshSessionId=' + String(row.dshSessionId || '-') + '）。PM 重新派单时被自动接替。',
        })
      } catch (error) { /* 结束失败就跳过接替，让下面的唯一约束报错（保留原语义） */ }
      try {
        // 缺陷 #18：接替旧会话时要释放它持有的**全部通道**租约（不只 code），否则 doc/release
        // 通道的锁会留成孤儿，同角色的下一个会话照样被挡。
        if (typeof deps.leases.releaseLeasesOfSession === 'function') {
          deps.leases.releaseLeasesOfSession(db, { sliceId: slice.id, sessionId: row.id })
        } else {
          const lease = deps.leases.getLease(db, slice.id)
          if (lease && lease.sessionId === row.id) deps.leases.releaseLease(db, { sliceId: slice.id, sessionId: row.id })
        }
      } catch (error) { /* 租约释放失败：新会话 acquireLease 会明确报 LEASE_HELD */ }
      superseded = row
    }
  } catch (error) { /* 查询失败不阻断派单；唯一约束会给出明确错误 */ }
  const session = deps.store.createSession(db, {
    name,
    kind: 'task',
    role,
    sliceId: slice.id,
    dshSessionId,
    runKey,
    parentSessionId: actor.session.id,
    provider: provider || undefined,
    model: model || undefined,
    reasoningEffort: reasoningEffort || undefined,
    context: {
      action,
      brief: brief ? String(brief).slice(0, 8000) : undefined,
      acceptance: acceptance || undefined,
      taskId: task ? task.id : undefined,
      spawnedBy: actor.dshSessionId,
      runKey: runKey || undefined,
      ...runContext,
    },
  })
  // v6：只读角色（调研）不占写作用域租约。
  //
  // 租约的语义是「同一切片同时只有一个**写者**」，不是「同一切片同时只有一个会话」。
  // 让调研持租会把同切片的实现会话挡在门外 —— 拿写锁当排队用，正好是本末倒置。
  // 代价：调研会话没有写作用域，所以它在 doc_write/evidence_add 上仍会被自己的
  // actors/readonly 校验挡住（不会偷偷写），见 task-tools.js。
  const readonly = isReadonlyRole(role)
  let lease
  try {
    if (readonly) {
      lease = undefined
    } else {
      // 缺陷 #18：租约按「切片 × 写通道」独占。通道由角色决定 ——
      // 实现(码农/测试)=code、发布=release、文档类角色=doc、复盘=retro。
      // 同通道内仍然独占（两个码农不能同时改同一切片），跨通道可并行（实现与发布不再互锁）。
      lease = deps.leases.acquireLease(db, {
        sliceId: slice.id,
        sessionId: session.id,
        channel: typeof deps.leases.channelOfRole === 'function' ? deps.leases.channelOfRole(role) : undefined,
        ttlMs: deps.leases.DEFAULT_LEASE_TTL_MS,
        reason: 'task session spawn: ' + name + '（角色 ' + role + '）',
      })
    }
  } catch (error) {
    try {
      deps.store.endSession(db, {
        id: session.id, status: 'failed',
        failureCode: 'LEASE_ACQUIRE_FAILED',
        failureDetail: String((error && error.message) || error),
      })
    } catch (cleanupError) { /* 保留原始错误 */ }
    throw error
  }
  // 栅栏令牌落进会话上下文：之后所有写路径都会拿它与当前租约 epoch 比对（抢占后必然不符）。
  const fenceEpoch = lease ? Number(lease.epoch) : undefined
  // 工作树 baseline 快照（v6.4）：收工时用它把「本次会话的改动」与「别人留下的脏状态」分开。
  //
  // 为什么必须在 spawn 时拍：越晚拍，越可能把别人的改动算进本次会话。
  // 为什么可以无条件拍：captureWorkspaceSnapshot 只写对象库 + 临时索引，不改工作树、不动真索引，
  // 拍不出来（无 git/沙箱禁 spawn）时返回 undefined，收工时会如实降级为整树口径并标注。
  let baselineSnapshot
  try {
    // ADR-0013：基线必须采自实际绑定工作树，不能拿 PM 根目录的 HEAD 充当方向树基线。
    const snapRoot = workspace ? workspace.canonicalRoot : (actor.cwd || actor.root)
    baselineSnapshot = deps.scope && typeof deps.scope.captureWorkspaceSnapshot === 'function'
      ? deps.scope.captureWorkspaceSnapshot(snapRoot, { tag: 'spawn' })
      : undefined
  } catch (error) { baselineSnapshot = undefined }
  const contextPatch = {
    taskId: task ? task.id : undefined,
    ...(restrictedRequested ? { workspaceReleasePolicy: 'on-session-end' } : {}),
    ...(fenceEpoch !== undefined ? { fenceEpoch } : {}),
    ...(baselineSnapshot ? { baselineSnapshot } : {}),
    // 会话自己的 cwd：只信准入绑定的真实路径；绝不用 actor.cwd（可能是 PM 根）冒充方向树。
    ...(workspace ? {
      worktree: workspace.canonicalRoot, workspaceId: workspace.id, workspaceRoot: workspace.canonicalRoot,
      workspace: { id: workspace.id, canonicalRoot: workspace.canonicalRoot, repoId: workspace.repoId, worktreeId: workspace.worktreeId, branchRef: workspace.branchRef, baselineSha: workspace.baselineSha, mode: workspace.mode, owner: workspace.owner || null, epoch: workspace.lease && workspace.lease.epoch || null },
    } : (actor.cwd && actor.cwd !== actor.root ? { worktree: actor.cwd } : {})),
  }
  try {
    deps.store.updateSession(db, { id: session.id, context: { ...session.context, ...contextPatch } })
    session.context = { ...session.context, ...contextPatch }
  } catch (error) { /* 上下文写不进去时不阻断派活；收工会退化为整树口径 */ }
  let taskAdvanced = false
  if (task && typeof deps.store.updateTask === 'function') {
    try {
      deps.store.updateTask(db, { id: task.id, status: 'in_progress', assigneeSession: session.id })
      taskAdvanced = true
    } catch (error) { /* 任务状态更新失败不阻断派活 */ }
  }
  /** 回滚：任务不留在已失败的会话上（幽灵指派）。 */
  const rollbackTaskAssignment = () => {
    if (!taskAdvanced || !task || typeof deps.store.updateTask !== 'function') return
    try {
      deps.store.updateTask(db, { id: task.id, status: 'pending', assigneeSession: null })
    } catch (error) { /* 回滚失败不覆盖原始错误，但会在事件里缺失归属说明 */ }
  }
  const project = db.project() || {}
  const stage = deps.project && typeof deps.project.currentStage === 'function' ? deps.project.currentStage(db) : undefined
  const assignment = buildTaskAssignment({
    db,
    slice,
    task,
    role,
    action,
    brief,
    acceptance,
    projectName: project.name,
    stageLabel: stage ? stage.key + ' ' + stage.name : undefined,
  })
  let activation
  try {
    activation = await ctx.subagents.startActivation({
      delivery: 'parent',
      provider: 'spawn',
      childId: dshSessionId,
      label: name,
      prompt: [{ type: 'text', text: assignment.text }],
      parent: parentAgent,
      agentPreset: presetForRole(role, { restrictedWrite: restrictedRequested, restrictedHostReady: true }),
      ...(workspace ? { cwd: workspace.canonicalRoot } : {}),
      ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
      signal,
    })
    if (workspace) assertActivatedWorkspace(ctx, deps, activation, dshSessionId, workspace)
  } catch (error) {
    const detail = String(error && error.message ? error.message : error)
    if (error && error.code === 'WORKSPACE_UNCONFIRMED') { try { await bestEffortStopActivation(ctx, dshSessionId) } catch { /* 保留原始核实失败 */ } }
    // 顺序很重要：先释放租约（释放校验 holder，会话还是 active 才不会被当成人已不在），
    // 再结束会话并写入失败原因，最后回滚任务指派。任一步失败都不覆盖原始错误。
    try {
      if (typeof deps.leases.releaseLeasesOfSession === 'function') deps.leases.releaseLeasesOfSession(db, { sliceId: slice.id, sessionId: session.id })
      else deps.leases.releaseLease(db, { sliceId: slice.id, sessionId: session.id })
    } catch (cleanupError) { /* 保留原始错误 */ }
    try {
      deps.store.endSession(db, {
        id: session.id,
        status: 'failed',
        failureCode: 'SPAWN_FAILED',
        failureDetail: detail,
      })
    } catch (cleanupError) { /* 保留原始错误 */ }
    rollbackTaskAssignment()
    if (error && error.code === 'WORKSPACE_UNCONFIRMED') {
      throw fail('WORKSPACE_UNCONFIRMED', detail, { ...(error.details || {}), sessionId: session.id, dshSessionId, taskRolledBack: taskAdvanced, preHostStart: false })
    }
    const wrapped = fail('SPAWN_FAILED', '任务会话启动失败：' + detail, {
      sessionId: session.id,
      dshSessionId,
      attempt: session.attempt,
      cause: String(error && error.code ? error.code : 'unknown'),
      // 失败原因同时带回给 PM：它要能立刻决定「重试 vs 换切片 vs 报告用户」。
      failureCode: 'SPAWN_FAILED',
      taskRolledBack: taskAdvanced,
    })
    wrapped.details.preHostStart = false
    throw wrapped
  }
  return { session, dshSessionId, lease, assignment, activation, name, fenceEpoch, modelCheck, superseded: superseded ? { sessionId: superseded.id, name: superseded.name, dshSessionId: superseded.dshSessionId } : undefined }
}

/**
 * 拉起独立验收执行会话（project-qa，只读工作区/不占租约）。
 * 旧 session_spawn_qa 与 I2 统一派单共用；统一派单用 runKey 允许同一 Bot 的不同工作项并行。
 */
export async function spawnQaSession(ctx, deps, input = {}) {
  const { actor, slice, action, brief, provider, model, parentAgent, signal } = input
  const db = actor.db
  const runKey = input.runKey ? String(input.runKey) : undefined
  // I7：QA 与任务同样在宿主启动前把 Bot 身份/项目记忆快照写进预登记会话上下文。
  const runContext = input.runContext && typeof input.runContext === 'object' ? input.runContext : {}
  // ADR-0013/T32：QA 必须基于干净、已核实的独立只读快照；不持写租约，也不允许落在未确认的 PM 根。
  if (!declaredChildCwdSupport(ctx, deps)) throw fail('WORKSPACE_UNCONFIRMED', '宿主未声明支持子会话 cwd，无法保证 QA 读取独立只读快照', { reason: 'HOST_CHILD_CWD_UNSUPPORTED', provenance: 'qa', preHostStart: true })
  if (!input.workspaceId) throw fail('WORKSPACE_UNCONFIRMED', 'QA 缺少已核实的只读提交快照绑定，不会读取 PM 根目录', { reason: 'QA_SNAPSHOT_REQUIRED', preHostStart: true })
  const qaWorkspaceCheck = verifyWorkspace(db, input.workspaceId, { phase: 'qa-pre-start' })
  if (!qaWorkspaceCheck.ok) throw fail('WORKSPACE_UNCONFIRMED', 'QA 只读快照未确认或已漂移：' + String((qaWorkspaceCheck.reasons || [qaWorkspaceCheck.status]).join(',')), { reason: qaWorkspaceCheck.reasons || [qaWorkspaceCheck.status], workspaceId: input.workspaceId, preHostStart: true })
  const qaWorkspace = qaWorkspaceCheck.binding
  if (!qaWorkspace || qaWorkspace.mode !== 'readonly-snapshot' || !qaWorkspace.verified) throw fail('WORKSPACE_UNCONFIRMED', 'QA 必须使用 confirmed 的 readonly-snapshot 绑定', { reason: 'QA_BINDING_NOT_READONLY', preHostStart: true })
  const qaWorkspaceContext = { workspaceId: qaWorkspace.id, workspace: { id: qaWorkspace.id, canonicalRoot: qaWorkspace.canonicalRoot, repoId: qaWorkspace.repoId, worktreeId: qaWorkspace.worktreeId, branchRef: qaWorkspace.branchRef, baselineSha: qaWorkspace.baselineSha, mode: qaWorkspace.mode, readonly: true } }
  Object.assign(runContext, qaWorkspaceContext)
  let name = '验收-' + slice.key + '-' + action
  if (runKey) {
    try {
      if (db.db.prepare("SELECT id FROM sessions WHERE project_id=? AND name=? AND status='active'").get(db.projectId, name)) name = name + ' · ' + runKey.slice(-8)
    } catch (error) { /* 交由唯一约束报错 */ }
  }
  const dshSessionId = newId('qa')
  const session = deps.store.createSession(db, {
    name, kind: 'qa', role: '测试', sliceId: slice.id, dshSessionId,
    parentSessionId: actor.session.id, provider: provider || undefined, model: model || undefined,
    runKey, context: { action, brief: String(brief || '').slice(0, 8000), spawnedBy: actor.dshSessionId, qa: true, runKey, ...runContext },
  })
  const text = [
    '【独立验收会话】切片「' + slice.title + '」(' + slice.key + ')',
    '你的职责：独立验证这次交付是否达到验收标准。**不要改产品代码、不要改测试把红的改绿**。',
    '验收标准：' + (slice.acceptance && Object.keys(slice.acceptance).length > 0 ? JSON.stringify(slice.acceptance) : '（切片未声明验收标准，请按 PM 交代与文档判断）'),
    '', 'PM 交代：', brief, '',
    'available 工具：project_status / project_brief / doc_list / doc_get / task_list / slice_list / evidence_add / slice_verify / session_finish_qa。',
    '做完后：evidence_add 记录可复核证据（原样贴命令与输出摘要），再调 slice_verify（verifiedBy 写人名）。',
    '如果没通过：**不要** slice_verify，用 evidence_add 记录失败证据，并在交接里写清缺陷与复现步骤。',
    '无论过不过，**最后都要调 session_finish_qa(verdict=passed|rejected, summary=...) 离场**：',
    '它只结束你自己，不改切片状态。不调它，这条会话会永久 active，同切片就再也拉不起复验。',
  ].join('\n')
  const agentOptions = {}
  if (provider) agentOptions.provider = provider
  if (model) agentOptions.model = model
  agentOptions.cwd = qaWorkspace.canonicalRoot
  try {
    const qaActivation = await ctx.subagents.startActivation({
      delivery: 'parent', provider: 'spawn', childId: dshSessionId, label: name,
      prompt: [{ type: 'text', text }], parent: parentAgent,
      agentPreset: 'project-qa', signal, cwd: qaWorkspace.canonicalRoot,
      ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
    })
    assertActivatedWorkspace(ctx, deps, qaActivation, dshSessionId, qaWorkspace)
  } catch (error) {
    const detail = String(error && error.message ? error.message : error)
    if (error && error.code === 'WORKSPACE_UNCONFIRMED') { try { await bestEffortStopActivation(ctx, dshSessionId) } catch { /* 保留原始核实失败 */ } }
    try { deps.store.endSession(db, { id: session.id, status: 'failed', failureCode: error && error.code === 'WORKSPACE_UNCONFIRMED' ? 'WORKSPACE_UNCONFIRMED' : 'SPAWN_FAILED', failureDetail: detail }) } catch (cleanupError) { /* 保留原始错误 */ }
    if (error && error.code === 'WORKSPACE_UNCONFIRMED') throw fail('WORKSPACE_UNCONFIRMED', detail, { ...(error.details || {}), sessionId: session.id, preHostStart: false })
    throw fail('SPAWN_FAILED', '拉起验收会话失败：' + detail, { sessionId: session.id })
  }
  return { session, dshSessionId, name, text, workspace: qaWorkspace }
}

/**
 * 统一 Run 的执行会话被释放/重启对账中断时，同步把 Run/Assignment 置为 failed、释放工作项占用。
 * 只处理 unified 派单写入的 context.runId；不触碰旧路径的 Session/Run 语义。
 * 这样重启后不会出现「sessions 已 interrupted，但 control_runs 还 running、工作项被永久占用」。
 */
export function syncUnifiedRunOnInterrupt(db, sessionRow, failureCode, failureDetail) {
  if (!db || !sessionRow) return false
  // 生命周期同步只有一份实现（run-lifecycle.js）：正常收工/失败/中断共用同一事务映射。
  return Boolean(syncLifecycleRunOnInterrupt(db, sessionRow, failureCode, failureDetail))
}

/** 找当前 active PM 会话行。 */
export function findPmSession(deps, db) {
  // 任职表是权威：在任 PM 可能是旧 kind=pm 行，也可能是被任命的普通 Bot 主会话。
  let lookupFailed = false
  try {
    const row = findPmMainSessionRow(db)
    if (row) return row
  } catch (error) { lookupFailed = true /* 仅最小替身/旧库缺表时兼容；真实冲突仍返回 undefined */ }
  if (lookupFailed) {
    try {
      const rows = deps.store.listSessions(db, { kind: 'pm', status: 'active' })
      if (rows.length > 0) return rows[0]
    } catch (error) { /* 查询失败按无 PM 处理 */ }
  }
  if (deps.project && typeof deps.project.pmEnsure === 'function') {
    try { return deps.project.pmEnsure(db) || undefined } catch (error) { /* 忽略 */ }
  }
  return undefined
}

/**
 * 这个项目会话的 DSH agent 现在还能不能收消息？
 *
 * 为什么需要它（真机复验 2026-11-23 实测）：DSH 的 sendMessage 要求**确切相邻关系** ——
 * 消息只能在「同一条 activation 树」里投递。PM 会话重开/重启后是新的根会话，
 * 而旧的调研/任务会话挂在上一棵树里，于是 PM 调 session_send_task 会失败，
 * 报「existing session belongs to another sub-agent tree」。
 *
 * 那一刻 DB 里两边都是 active，面板上也看得见，但**消息通道已经断了**。
 * 旧实现对此毫无察觉：PM 既不能发消息（投递失败），也不能重新派单
 * （同切片同角色唯一性会拦），只能空手告诉用户「我拿不到结果」——
 * 这是真机上真实发生的死锁，不是理论问题。
 *
 * 判定口径（只认「现场事实」，不猜）：
 *   - ctx.agents 拿不到该会话的 agent（进程重启/会话被回收）→ 不可投递；
 *   - agent 存在但不在活动态、也没有 followup/steer 能力 → 不可投递；
 *   - 拿不到 ctx.agents 服务本身 → 返回 undefined（无法判定），由调用方决定是否放行。
 * @returns {boolean|undefined} true/false 为确定结论，undefined 为无法判定
 */
export async function canDeliverToSession(ctx, parentDshSessionId, dshSessionId) {
  if (!dshSessionId) return false
  const subagents = ctx && ctx.subagents
  // 只用**只读目录**判定（listChildren）：它是父会话持久化的直接子级清单，
  // 不加载也不恢复子 agent。绝不用「agents.get 拿不到」来推断失联 ——
  // 拿不到 live agent 可能只是还没物化，把它当成死了会误杀还能用的会话。
  // 目录不可用（无该服务/调用抛出）时返回 undefined = 无法判定，调用方必须保留原语义。
  if (!subagents || typeof subagents.listChildren !== 'function') return undefined
  if (!parentDshSessionId) return undefined
  let list
  try { list = await subagents.listChildren(parentDshSessionId) } catch (error) { return undefined }
  if (!Array.isArray(list)) return undefined
  const ids = new Set(list.map(function (entry) { return entry && entry.id }).filter(Boolean))
  return ids.has(dshSessionId)
}

/**
 * 任务会话 → PM 通知：优先子 agent 消息（真实对话），失败回退宿主 followup/steer 唤醒。
 * @returns {{delivered:boolean, method?:string, reason?:string}}
 */
export async function notifyPm(ctx, deps, db, input = {}) {
  const text = typeof input.text === 'string' ? input.text : ''
  if (!text) return { delivered: false, reason: 'empty' }
  const pm = findPmSession(deps, db)
  if (!pm || !pm.dshSessionId) return { delivered: false, reason: 'no-pm-session' }
  const sender = input.senderAgent
  if (sender && ctx.subagents && typeof ctx.subagents.sendMessage === 'function') {
    try {
      await ctx.subagents.sendMessage(sender, pm.dshSessionId, [{ type: 'text', text }], input.signal ? { signal: input.signal } : {})
      return { delivered: true, method: 'subagent-message', pmSessionId: pm.id, pmDshSessionId: pm.dshSessionId }
    } catch (error) {
      if (deps.project && typeof deps.project.wakePm === 'function') {
        try {
          const wake = deps.project.wakePm(ctx, db, text)
          return { delivered: Boolean(wake && wake.woke), method: 'wake-pm', reason: String(error && error.message ? error.message : error), pmSessionId: pm.id }
        } catch (wakeError) { /* 落到失败 */ }
      }
      return { delivered: false, method: 'subagent-message', reason: String(error && error.message ? error.message : error), pmSessionId: pm.id }
    }
  }
  if (deps.project && typeof deps.project.wakePm === 'function') {
    const wake = deps.project.wakePm(ctx, db, text)
    return { delivered: Boolean(wake && wake.woke), method: 'wake-pm', pmSessionId: pm.id }
  }
  return { delivered: false, reason: 'no-delivery-channel' }
}

/**
 * 重启对账：DB 中 active 任务会话但进程内没有 live agent → 标 interrupted + 释放其租约。
 * PM 会话保留 active（用户重开继续）。
 *
 * v4 变化（原实现对账「对了但没记原因」）：
 *   - 每个被中断的会话都落 failureCode='HOST_RESTART' + failureDetail（含 dshSessionId/attempt），
 *     之前只写 status='interrupted'，人无法回答「它为什么没了」；
 *   - 顺带发现**孤儿租约**（持租会话已经不是 active）也一并清理，否则新会话永远拿不到该切片；
 *   - 顺带发现**幽灵任务**（task.status=in_progress 但 assignee 会话已不在 active）回滚成 pending；
 *   - 结果里分别计数，便于面板/交接文档如实报告「这次重启修好了什么」。
 */
export function reconcileStaleSessions(ctx, registry, deps) {
  const result = {
    projects: 0, checked: 0, interrupted: 0, runsInterrupted: 0, runsRecovered: 0, leasesReleased: 0,
    orphanLeases: 0, phantomTasks: 0, errors: [],
    // 2026-12-09：把「谁被中断了」也带回去 —— 只给计数的话，PM 只能知道「有 3 个没了」，
    // 不知道是哪个、为什么。调用方（reconcileOnReady）用它组一条失联通知。
    interruptedSessions: [],
  }
  let projects = []
  try { projects = registry.listProjects() } catch (error) { return result }
  const live = new Set()
  try {
    for (const agent of ctx.agents.list()) if (agent && agent.session && agent.session.id) live.add(agent.session.id)
  } catch (error) { /* agents 服务不可用：按无 live agent 处理 */ }
  for (const item of projects) {
    if (!item || !item.exists) continue
    let db
    try { db = registry.open(item.workspaceId !== undefined ? item.workspaceId : item.root) } catch (error) { continue }
    if (!db) continue
    result.projects += 1
    let rows = []
    // v6.3：重启对账必须连 qa 一起扫。原先只扫 task，验收会话永远清不掉 ——
    // 「进程重启也解不开」（lumio P0-3）就是这么来的。qa 行没有租约，下面释放租约那段对它天然跳过。
    try {
      rows = deps.store.listSessions(db, { kind: 'task', status: 'active' })
        .concat(deps.store.listSessions(db, { kind: 'qa', status: 'active' }))
    } catch (error) { rows = [] }
    for (const row of rows) {
      result.checked += 1
      if (row.dshSessionId && live.has(row.dshSessionId)) continue
      try {
        deps.store.endSession(db, {
          id: row.id,
          status: 'interrupted',
          failureCode: 'HOST_RESTART',
          failureDetail: '重启对账：DB 中 active 但进程内无 live agent（dshSessionId=' + String(row.dshSessionId || '-') + '，attempt=' + String(row.attempt || 1) + '）',
        })
        result.interrupted += 1
        result.interruptedSessions.push({ sessionId: row.id, name: row.name, sliceId: row.sliceId || null, kind: row.kind, failureCode: 'HOST_RESTART' })
        // 统一派单的执行会话：Run/Assignment 同步失败，工作项释放占用，不能把已中断执行继续显示为 running。
        try {
          if (syncUnifiedRunOnInterrupt(db, row, 'HOST_RESTART', '宿主重启对账：' + String(row.dshSessionId || '-'))) result.runsInterrupted = (result.runsInterrupted || 0) + 1
        } catch (error) { result.errors.push({ sessionId: row.id, step: 'syncUnifiedRunOnInterrupt', message: String((error && error.message) || error) }) }
      } catch (error) {
        result.errors.push({ sessionId: row.id, step: 'endSession', message: String((error && error.message) || error) })
      }
      if (row.sliceId) {
        try {
          // 缺陷 #18：一个会话可能同时持有多条通道租约，逐条释放并计数。
          if (typeof deps.leases.releaseLeasesOfSession === 'function') {
            result.leasesReleased += deps.leases.releaseLeasesOfSession(db, { sliceId: row.sliceId, sessionId: row.id })
          } else {
            const lease = deps.leases.getLease(db, row.sliceId)
            if (lease && lease.sessionId === row.id) {
              deps.leases.releaseLease(db, { sliceId: row.sliceId, sessionId: row.id })
              result.leasesReleased += 1
            }
          }
        } catch (error) { /* 租约释放失败忽略（下一轮对账还会看到它） */ }
      }
    }
    // 已中断/已释放的统一执行遗留的 active Run：可能来自旧版本对账（当时只改了 sessions，没同步 Run）。
    // 按 runId 与执行会话上下文精确匹配后补做同步；没有映射的旧 Run 不在这里猜测。
    let openRuns = []
    try {
      openRuns = db.db.prepare("SELECT id, dsh_session_id FROM control_runs WHERE project_id=? AND status IN ('queued','claimed','running','waiting_human','paused')").all(db.projectId)
    } catch (error) { openRuns = [] }
    for (const run of openRuns) {
      let srow
      try { srow = deps.store.findSessionByDshId(db, run.dsh_session_id) } catch (error) { srow = undefined }
      if (!srow || srow.status === 'active') continue
      const sctx = srow.context && typeof srow.context === 'object' ? srow.context : parseJson(srow.context_json, {}) || {}
      if (sctx.runId !== run.id) continue
      try {
        // P0：按执行会话真实终态恢复，而不是一律当 HOST_RESTART 中断。done→succeeded/completed/done；failed/interrupted→failed；ended→cancelled。
        const settled = syncLifecycleRunOnSessionEnd(db, srow, {
          status: srow.status, failureCode: srow.failureCode, failureDetail: srow.failureDetail, at: srow.endedAt,
        })
        if (settled && settled.changed) {
          if (settled.runStatus === 'failed') result.runsInterrupted = (result.runsInterrupted || 0) + 1
          else result.runsRecovered = (result.runsRecovered || 0) + 1
        }
      } catch (error) { result.errors.push({ runId: run.id, step: 'syncOrphanUnifiedRun', message: String((error && error.message) || error) }) }
    }
    // 孤儿租约：持租会话已经结束 → 租约永远挡着新会话。清掉并记数。
    let leaseRows = []
    try { leaseRows = db.db.prepare('SELECT slice_id, session_id, channel FROM leases WHERE project_id = ?').all(db.projectId) } catch (error) { leaseRows = [] }
    for (const lease of leaseRows) {
      let holder
      try { holder = deps.store.getSession(db, lease.session_id) } catch (error) { holder = undefined }
      if (holder && holder.status === 'active') continue
      try {
        deps.leases.releaseLease(db, { sliceId: lease.slice_id, sessionId: lease.session_id, channel: lease.channel })
        result.orphanLeases += 1
      } catch (error) {
        result.errors.push({ sliceId: lease.slice_id, step: 'releaseOrphanLease', message: String((error && error.message) || error) })
      }
    }
    // 幽灵任务：in_progress 但指派会话不 active（派活失败/会话中断但任务没回滚）。
    let taskRows = []
    try { taskRows = db.db.prepare("SELECT id, assignee_session FROM tasks WHERE project_id = ? AND status = 'in_progress'").all(db.projectId) } catch (error) { taskRows = [] }
    for (const task of taskRows) {
      if (!task.assignee_session) continue
      let assignee
      try { assignee = deps.store.getSession(db, task.assignee_session) } catch (error) { assignee = undefined }
      if (assignee && assignee.status === 'active') continue
      try {
        deps.store.updateTask(db, { id: task.id, status: 'pending', assigneeSession: null })
        result.phantomTasks += 1
      } catch (error) {
        result.errors.push({ taskId: task.id, step: 'rollbackPhantomTask', message: String((error && error.message) || error) })
      }
    }
  }
  return result
}
