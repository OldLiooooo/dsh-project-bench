// T32 restricted-worker tool surface, guards, and declaration checks.
//
// The capability boundary is assembled by the restricted preset itself: DSH's supported
// `@deepseek-ai/dsh-tool-registry-native` child with an explicit `config.allow` becomes the
// nearest root for that preset's Agents. Its get()/getAll() filter every registration reachable
// from that root, including tools registered directly in the Agent scope (installed DSH
// 0.3.0-rc.4; used by the shipped `chat` preset to exclude CUA).
//
// What `agent.ctx.tools.restrict({allow})` alone does NOT do: it only filters inherited tools.
// CUA mounts its program tool in each Agent's own scope, so restrict() cannot hide it. We keep
// restrict() only as an inherited-tool belt, plus:
//   * agent/pre-step — fail closed before any model request if actual declared tools differ from
//     the approved list (catches missing/replaced preset roots or late Agent-local registrations);
//   * ctx.tools.guard(exec => ...) — monotonic execution backstop, plus actual WorkingDirectory,
//     workspace binding, lease and grantedPaths checks for every allowed filesystem call.
//
// This is an in-process application boundary, NOT an OS sandbox. It must still be proven against
// a real isolated DSH host before restricted dispatch is enabled.
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { presetOfSession, resolveActor } from '../orchestration.js'
import { getWorkspaceBinding, verifyWorkspace } from '../../application/workspace-admission.js'
import { checkGrantedPaths } from '../../workspaces/path-policy.js'
import { publishRestrictedSurface, unpublishRestrictedSurface, restrictedSurfaceStatus } from '../restricted-readiness.js'
import { syncUnifiedRunOnInterrupt } from '../run-lifecycle.js'

export const RESTRICTED_PRESET = 'project-task-restricted'
/** Read-only diagnostic of the last plugin-unload cleanup (for probes/tests; contains no secrets). */
export let lastRestrictedDisposeDiagnostic = null

// The workbench plugin instance on the real host context registers the surface once. Dispatch
// preflight reads restrictedSurfaceStatus(ctx) (not a caller-supplied boolean) so an unavailable
// or partially installed host cannot silently start a normal worker in restricted mode.
export { restrictedSurfaceStatus }

/** Built-ins a restricted worker may use at all. Everything else is denied.
 * `present` is omitted: it is not needed to change files or report through the workbench. */
export const RESTRICTED_BASE_TOOL_ALLOWLIST = Object.freeze([
  'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'todo_write',
])

/** Project tools a restricted worker may call. Deliberately much narrower than task-visible tools.
 * Excluded because they execute host processes, import files, advance delivery state, or mutate
 * arbitrary work/task metadata outside the controlled worker's remit:
 * criteria_run/criteria_wait, artifact_add, delivery_open/delivery_mark_merged, doc_freeze/doc_unfreeze,
 * import_inbox, slice_update, task_update.
 * Kept: read-only project context, declared evidence/report tools, scoped handoff doc writes, and the
 * guarded task closure tool (which still enforces real diff scope, evidence and lease fencing). */
export const RESTRICTED_PROJECT_TOOL_ALLOWLIST = Object.freeze([
  'criteria_list', 'doc_get', 'doc_list', 'doc_write', 'evidence_add', 'project_brief', 'project_recall',
  'project_status', 'session_finish_task', 'session_list', 'session_task_report', 'slice_list', 'task_list',
])

export const RESTRICTED_FS_PATH_TOOLS = Object.freeze(['read', 'read_image', 'write', 'edit', 'glob', 'grep'])
const FS_PATH_ARG = Object.freeze({ read: 'file_path', read_image: 'file_path', write: 'file_path', edit: 'file_path', glob: 'path', grep: 'path' })
const MUTATING_FS_TOOLS = new Set(['write', 'edit'])
const SEARCH_TOOLS = new Set(['glob', 'grep'])
// Project tools that persist something or notify another session. They still need the same
// active-task + confirmed-workspace + valid-cwd precondition as FS writes, so releasing the
// workspace lease or drifting cwd shuts down the whole state-changing surface, not just write/edit.
const RESTRICTED_PROJECT_MUTATING_TOOLS = Object.freeze(['doc_write', 'evidence_add', 'session_task_report', 'session_finish_task'])
const RESTRICTED_WORKSPACE_GATED_TOOLS = new Set([...RESTRICTED_FS_PATH_TOOLS, 'todo_write', ...RESTRICTED_PROJECT_MUTATING_TOOLS])

function deny(reason, code = 'RESTRICTED_TOOL_DENIED') {
  return { reason: '受限写会话拒绝：' + reason, info: { name: 'RestrictedToolError', code } }
}

function service(ctx, name) {
  try { return ctx && typeof ctx.get === 'function' ? ctx.get(name) : ctx && ctx[name] } catch { return undefined }
}

function sameCanonical(a, b) {
  if (!a || !b) return false
  const norm = (v) => String(v).replace(/[\\/]+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/** Synchronously resolve an existing path, or the deepest existing ancestor plus the still-missing suffix. */
function canonicalProspective(target) {
  let current = resolve(String(target))
  const suffix = []
  while (!existsSync(current)) {
    try {
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (stat && stat.isSymbolicLink()) return null // broken/repointing symlink: refuse rather than guess
    } catch { return null }
    const parent = dirname(current)
    if (parent === current) break
    suffix.unshift(basename(current))
    current = parent
  }
  try { return resolve(realpathSync(current), ...suffix) } catch { return null }
}

/**
 * Path check for one inherited FS tool call. Pure with respect to project state (only reads filesystem
 * metadata to canonicalize paths). Any uncertainty is a denial.
 */
export function checkRestrictedFsPath({ tool, args, cwd, workspaceRoot, grantedPaths }) {
  if (!RESTRICTED_FS_PATH_TOOLS.includes(tool)) return { ok: true, nonFs: true }
  if (typeof cwd !== 'string' || !cwd.trim()) return { ok: false, code: 'RESTRICTED_CWD_UNKNOWN', reason: '无法确认当前会话实际 cwd' }
  const cwdReal = canonicalProspective(cwd)
  const rootReal = canonicalProspective(workspaceRoot)
  if (!cwdReal || !rootReal || !sameCanonical(cwdReal, rootReal)) return { ok: false, code: 'RESTRICTED_WORKSPACE_MISMATCH', reason: '实际 cwd 与已确认工作树不一致' }
  const argName = FS_PATH_ARG[tool]
  const raw = args && typeof args === 'object' ? args[argName] : undefined
  const omittedSearchPath = SEARCH_TOOLS.has(tool) && (raw === undefined || raw === null)
  if (!omittedSearchPath && (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0'))) {
    return { ok: false, code: 'RESTRICTED_PATH_INVALID', reason: '文件路径参数缺失或非法' }
  }
  const candidate = omittedSearchPath ? cwdReal : (isAbsolute(raw) ? resolve(raw) : resolve(cwdReal, raw))
  const targetReal = canonicalProspective(candidate)
  if (!targetReal) return { ok: false, code: 'RESTRICTED_PATH_UNRESOLVED', reason: '无法安全解析目标路径（符号链接或路径异常）' }
  const relRaw = relative(rootReal, targetReal)
  const relPosix = relRaw.replace(/\\/g, '/')
  const inside = relPosix === '' || (relPosix !== '..' && !relPosix.startsWith('../') && !isAbsolute(relPosix))
  if (!inside) return { ok: false, code: 'RESTRICTED_PATH_OUTSIDE', reason: '路径越出已确认工作树：' + String(raw) }
  if (relPosix === '' && !SEARCH_TOOLS.has(tool)) return { ok: false, code: 'RESTRICTED_PATH_NOT_FILE', reason: '需要工作树内的文件路径，不能直接指向工作树根目录' }
  if (MUTATING_FS_TOOLS.has(tool)) {
    if (!relPosix || relPosix === '.git' || relPosix.startsWith('.git/')) return { ok: false, code: 'RESTRICTED_PATH_PROTECTED', reason: '不得写 Git 元数据或工作树根目录' }
    const grant = checkGrantedPaths([relPosix], Array.isArray(grantedPaths) ? grantedPaths : [])
    if (!grant.allowed) return { ok: false, code: 'RESTRICTED_PATH_NOT_GRANTED', reason: '文件不在 grantedPaths 内：' + relPosix }
  }
  return { ok: true, relativePath: relPosix || '.', absolutePath: targetReal }
}

/** Projected preset first (blank-chat preset switches can change it), session/header only as a fallback. */
export function isRestrictedAgent(ctx, agent) {
  if (!agent || !agent.session) return false
  let projected
  try { const presets = service(ctx, 'agentPresets'); if (presets && typeof presets.composedPreset === 'function' && agent.ctx) projected = presets.composedPreset(agent.ctx) } catch { projected = undefined }
  if (projected !== undefined && projected !== null) return projected === RESTRICTED_PRESET
  try { return presetOfSession(ctx, agent.session) === RESTRICTED_PRESET } catch { return agent.session.header && agent.session.header.agentPreset === RESTRICTED_PRESET }
}

export function restrictedToolAllowlist() {
  return Object.freeze([...new Set([...RESTRICTED_BASE_TOOL_ALLOWLIST, ...RESTRICTED_PROJECT_TOOL_ALLOWLIST])])
}

/**
 * Compare actual model-declared tool names with the approved list. Pure and strict: any extra
 * tool (including an Agent-local CUA registration) or any missing approved tool fails closed.
 */
export function checkRestrictedToolDeclarations(names) {
  const actual = [...new Set((Array.isArray(names) ? names : []).map((name) => String(name || '')).filter(Boolean))].sort()
  const expected = restrictedToolAllowlist().slice().sort()
  const outside = actual.filter((name) => !expected.includes(name))
  const missing = expected.filter((name) => !actual.includes(name))
  if (outside.length > 0 || missing.length > 0) {
    return {
      ok: false, code: 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE', actual, expected, outside, missing,
      reason: '受限工具声明与批准清单不一致' + (outside.length ? '；多出：' + outside.join(',') : '') + (missing.length ? '；缺少：' + missing.join(',') : ''),
    }
  }
  return { ok: true, actual, expected, outside: [], missing: [] }
}

function surfaceUnavailable(reason, details) {
  const error = new Error('受限工具面不可用：' + reason)
  error.code = 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE'
  error.details = details
  return error
}

/**
 * Install per-agent masks and the root monotonic guard. Safe to call in unit doubles: when the host
 * has no tools.guard/restrict the hooks simply do not create a usable restricted surface (guard
 * denies any restricted-preset call as unavailable rather than allowing it).
 */
export function registerRestrictedToolSurface(ctx, deps) {
  const allowed = new Set(restrictedToolAllowlist())
  const masks = new Map()
  const failures = new Map()
  // Sessions this plugin instance actually observed guarding (in this process). Used only for
  // unload fallback reconciliation when another Cordis effect removed the local Agent before us.
  // Never populated from a disk scan: an active row may belong to a different live DSH host.
  const observedSessions = new Map()
  let closed = false

  const attach = (agent) => {
    if (closed || !isRestrictedAgent(ctx, agent) || masks.has(agent)) return
    try {
      const scoped = agent.ctx && agent.ctx.tools
      if (!scoped || typeof scoped.restrict !== 'function' || typeof scoped.getAll !== 'function') throw new Error('宿主未提供 agent.ctx.tools.restrict/getAll')
      const inherited = scoped.getAll(agent)
      if (!Array.isArray(inherited)) throw new Error('tools.getAll 未返回数组')
      const known = new Set(inherited.map((definition) => definition && definition.name).filter(Boolean))
      const allow = [...allowed].filter((name) => known.has(name))
      const missing = ['read', 'write', 'edit'].filter((name) => !allow.includes(name))
      if (missing.length > 0) throw new Error('基础文件工具未继承：' + missing.join(','))
      // allow-list only names that are inherited now. An allow-list mask persists: host-injected tools
      // such as cua_run_code that arrive later are outside this allow set and stay hidden.
      const dispose = scoped.restrict({ allow })
      masks.set(agent, typeof dispose === 'function' ? dispose : () => {})
      failures.delete(agent)
    } catch (error) {
      masks.delete(agent)
      failures.set(agent, String(error && error.message ? error.message : error))
    }
  }

  const visibleNames = (agent) => {
    let defs
    try { defs = ctx.tools && typeof ctx.tools.getAll === 'function' ? ctx.tools.getAll(agent) : agent.ctx.tools.getAll(agent) } catch (error) { throw surfaceUnavailable('无法读取实际工具声明：' + String(error && error.message || error)) }
    if (!Array.isArray(defs)) throw surfaceUnavailable('工具声明列表不可读')
    return defs.map((definition) => definition && (definition.name || definition.definition && definition.definition.name)).filter(Boolean)
  }
  const declaredAudit = (agent) => checkRestrictedToolDeclarations(visibleNames(agent))

  const guard = (exec) => {
    const agent = exec && exec.agent
    if (!agent || !isRestrictedAgent(ctx, agent)) return undefined
    // tools/change（或首次调用）时重试建立 mask；宿主工具根/预置刚挂载时 agent/created 可能尚早。
    if (!closed && !masks.has(agent) && !failures.has(agent)) attach(agent)
    if (closed || failures.has(agent)) return deny('受限工具面未建立：' + (failures.get(agent) || 'plugin unloaded'), 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE')
    if (!masks.has(agent)) return deny('受限工具面尚未建立', 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE')
    if (guardFailure) return deny('受限执行守卫未安装：' + guardFailure, 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE')
    const name = String(exec.name || '')
    if (!allowed.has(name)) return deny('工具 ' + name + ' 不在受限允许清单内', 'RESTRICTED_TOOL_DENIED')
    if (!RESTRICTED_WORKSPACE_GATED_TOOLS.has(name)) return undefined
    let actor
    try { actor = resolveActor(deps, agent) } catch (error) { actor = undefined }
    if (!actor || actor.kind !== 'task' || !actor.db || !actor.session) return deny('受限文件工具只能在已登记的活动任务会话中使用', 'RESTRICTED_SESSION_UNKNOWN')
    try { observedSessions.set(actor.session.id, { db: actor.db, reference: actor.db.root || actor.root, sessionId: actor.session.id, sliceId: actor.session.sliceId || actor.sliceId || null }) } catch { /* */ }
    const context = actor.session.context || {}
    const workspaceId = context.workspaceId || (context.workspace && context.workspace.id)
    if (!workspaceId) return deny('会话没有已确认的工作树绑定', 'RESTRICTED_WORKSPACE_UNKNOWN')
    const db = actor.db
    const binding = getWorkspaceBinding(db, workspaceId)
    if (!binding || binding.mode !== 'read-write') return deny('工作树绑定缺失或不是可写模式', 'RESTRICTED_WORKSPACE_UNKNOWN')
    if (binding.status !== 'confirmed') return deny('工作树绑定不是 confirmed：' + binding.status, 'RESTRICTED_WORKSPACE_UNCONFIRMED')
    let actualCwd
    try { const wd = service(ctx, 'workingDirectory'); actualCwd = wd && typeof wd.get === 'function' ? wd.get(agent.session) : undefined } catch { actualCwd = undefined }
    if (typeof actualCwd !== 'string' || !actualCwd.trim()) return deny('无法读取宿主 WorkingDirectory 实际 cwd', 'RESTRICTED_CWD_UNKNOWN')
    if (!sameCanonical(actualCwd, binding.canonicalRoot)) return deny('实际 cwd 与持久工作树绑定不一致', 'RESTRICTED_WORKSPACE_MISMATCH')
    let verified
    try { verified = verifyWorkspace(db, workspaceId, { phase: 'restricted-tool-preflight' }) } catch (error) { return deny('工作树/租约复核异常：' + String(error && error.message || error), 'RESTRICTED_WORKSPACE_UNVERIFIED') }
    if (!verified || !verified.ok || !verified.binding) return deny('工作树/租约复核未通过：' + String(verified && (verified.reasons || verified.status) || 'unknown'), 'RESTRICTED_WORKSPACE_UNVERIFIED')
    if (!RESTRICTED_FS_PATH_TOOLS.includes(name)) return undefined
    const pathCheck = checkRestrictedFsPath({
      tool: name, args: exec.arguments, cwd: actualCwd, workspaceRoot: verified.binding.canonicalRoot, grantedPaths: verified.binding.grantedPaths,
    })
    return pathCheck.ok ? undefined : deny(pathCheck.reason, pathCheck.code)
  }

  let disposeGuard = null
  let guardFailure = null
  if (!ctx.tools || typeof ctx.tools.guard !== 'function') {
    guardFailure = '宿主未提供 ctx.tools.guard；无法保证路径/租约与执行期约束'
  } else {
    try {
      disposeGuard = ctx.tools.guard(guard)
      if (typeof disposeGuard !== 'function') guardFailure = 'ctx.tools.guard 未返回 disposer'
    } catch (error) {
      guardFailure = String(error && error.message || error)
      disposeGuard = null
    }
  }
  const detach = (agent) => {
    const dispose = masks.get(agent)
    masks.delete(agent); failures.delete(agent)
    if (typeof dispose === 'function') { try { dispose() } catch { /* agent context may already be torn down */ } }
  }
  const onCreated = (payload) => { attach(payload && payload.agent) }
  const onDisposed = (payload) => { detach(payload && payload.agent) }
  const retryAll = () => {
    try { for (const agent of (ctx.agents && typeof ctx.agents.list === 'function' ? ctx.agents.list() || [] : [])) if (isRestrictedAgent(ctx, agent)) attach(agent) } catch { /* guard will fail closed on next call */ }
  }
  // Official agent/pre-step waterfall runs after ToolStep.capture and before any model request.
  // Reject with an explicit error so a mis-composed or unexpectedly widened tool surface cannot
  // reach the provider. This is the declaration-side half; tools.guard is the execution-side half.
  const onPreStep = async (payload, next) => {
    const agent = payload && payload.agent
    if (!agent || !isRestrictedAgent(ctx, agent)) return next()
    if (closed) throw surfaceUnavailable('插件已卸载')
    if (guardFailure) throw surfaceUnavailable(guardFailure)
    if (!masks.has(agent) && !failures.has(agent)) attach(agent)
    if (failures.has(agent) || !masks.has(agent)) throw surfaceUnavailable(failures.get(agent) || '插件未建立受限工具面')
    const audit = declaredAudit(agent)
    if (!audit.ok) throw surfaceUnavailable(audit.reason, audit)
    return next()
  }
  const listeners = []
  if (typeof ctx.on === 'function') {
    listeners.push(ctx.on('agent/created', onCreated, { global: true }))
    listeners.push(ctx.on('agent/disposed', onDisposed, { global: true }))
    listeners.push(ctx.on('tools/change', retryAll, { global: true }))
    listeners.push(ctx.on('agent/pre-step', onPreStep, { global: true }))
  }
  retryAll()

  const api = {
    dispose(options = {}) {
      if (closed) return
      // P1 (independent review): unloading the plugin must not leave a live restricted Agent
      // behind after mask/guard/pre-step are removed. First mark closed (the installed guard then
      // fails closed), cancel every still-live restricted Agent, and only remove our layers after
      // the host reports them gone. If they do not leave within the bounded wait, keep the guard,
      // masks and listeners installed as a tombstone instead of silently widening the surface.
      closed = true
      const readLiveRestricted = () => {
        if (!ctx.agents || typeof ctx.agents.list !== 'function') return null
        try { return (ctx.agents.list() || []).filter((agent) => isRestrictedAgent(ctx, agent)) } catch { return null }
      }
      const live = readLiveRestricted(); const liveList = live || []; const initialLiveCount = liveList.length
      // Only agents seen by THIS plugin instance in THIS process may be reconciled by the unload
      // fallback. Never scan all active opt-in DB rows: another live DSH process may own them.
      const affected = []; const seen = new Set()
      for (const agent of liveList) {
        try { const actor = resolveActor(deps, agent); if (actor && actor.kind === 'task' && actor.db && actor.session && actor.session.id && !seen.has(actor.session.id)) { seen.add(actor.session.id); affected.push({ db: actor.db, reference: actor.db.root || actor.root, sessionId: actor.session.id, sliceId: actor.session.sliceId || actor.sliceId || null }) } } catch { /* fake hosts / no workbench actor */ }
      }
      for (const item of observedSessions.values()) { if (!seen.has(item.sessionId)) { seen.add(item.sessionId); affected.push(item) } }
      const fallbackErrors = []
      const fallbackSettle = () => {
        const settled = []
        for (const item of affected) {
          let db = item.db; let reopened = false
          try {
            // Only for a session this instance actually observed: if Cordis closed the registry
            // before our async wait finished, reopen the same project DB just for this settlement.
            if (deps.registry && typeof deps.registry.open === 'function' && item.reference !== undefined) {
              try { const fresh = deps.registry.open(item.reference); if (fresh) { db = fresh; reopened = fresh !== item.db } } catch { /* use captured db */ }
            }
            const current = deps.store && typeof deps.store.getSession === 'function' ? deps.store.getSession(db, item.sessionId) : null
            if (!current || current.status !== 'active') continue
            deps.store.endSession(db, { id: current.id, status: 'interrupted', failureCode: 'PLUGIN_UNLOAD', failureDetail: '工作台插件卸载：受限 Agent 已被 disposed cause 取消且本进程 Agent registry 已确认退出' })
            try { syncUnifiedRunOnInterrupt(db, current, 'PLUGIN_UNLOAD', '工作台插件卸载，受限 Agent 已停止') } catch { /* session settlement already succeeded */ }
            try { if (item.sliceId && deps.leases && typeof deps.leases.releaseLeasesOfSession === 'function') deps.leases.releaseLeasesOfSession(db, { sliceId: item.sliceId, sessionId: item.sessionId }) } catch { /* lease fence remains if release failed */ }
            settled.push(item.sessionId)
          } catch (error) { fallbackErrors.push(String(error && error.message || error).slice(0, 300)) }
          finally { if (reopened) { try { db.close() } catch { /* already closed */ } } }
        }
        return settled
      }
      for (const agent of liveList) { try { if (typeof agent.cancel === 'function') agent.cancel({ kind: 'disposed' }) } catch { /* still tracked below */ } }
      const finalize = () => {
        const fallbackSettled = fallbackSettle()
        lastRestrictedDisposeDiagnostic = { at: new Date().toISOString(), initialLiveCount, affected: affected.map((entry) => entry.sessionId), fallbackSettled, fallbackErrors }
        for (const dispose of masks.values()) { try { dispose() } catch { /* already disposed */ } }
        masks.clear(); failures.clear()
        if (typeof disposeGuard === 'function') { try { disposeGuard() } catch { /* already disposed */ } }
        disposeGuard = null
        for (const dispose of listeners) { try { if (typeof dispose === 'function') dispose() } catch { /* already disposed */ } }
        unpublishRestrictedSurface(ctx, api)
        return { ok: true, cancelled: initialLiveCount, ...(fallbackSettled.length > 0 ? { fallbackSettled } : {}) }
      }
      const afterCancel = readLiveRestricted()
      if (afterCancel && afterCancel.length === 0) return finalize()
      const timeoutMs = Math.max(0, Number(options.timeoutMs) || 5000)
      return (async () => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25))
          const now = readLiveRestricted()
          if (now && now.length === 0) return finalize()
        }
        const now = readLiveRestricted()
        const remaining = (now || []).map((agent) => agent && agent.session && agent.session.id).filter(Boolean)
        return { ok: false, reason: 'RESTRICTED_AGENTS_STILL_LIVE_ON_UNLOAD', remaining, ...(now === null ? { agentListUnavailable: true } : {}) }
      })()
    },
    guard,
    preStep: onPreStep,
    inspectDeclared: (agent) => isRestrictedAgent(ctx, agent) ? declaredAudit(agent) : { ok: true, restricted: false },
    allowedNames: () => [...allowed],
    attachedCount: () => masks.size,
    failureOf: (agent) => failures.get(agent) || guardFailure || undefined,
    guardInstalled: () => !guardFailure && typeof disposeGuard === 'function' && !closed,
  }
  publishRestrictedSurface(ctx, api)
  return api
}
