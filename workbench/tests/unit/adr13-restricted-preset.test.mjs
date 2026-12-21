// ADR-0013/T32：受限写 worker 的正式 preset 原生 root allowlist + 声明/执行双层回归。
// 这里不是真实 DSH；FakeDshToolHost 按安装版 0.3.0-rc.4 的语义区分 inherited / Agent-local，
// 并保留审计反例：只调用 tools.restrict({allow}) 时，Agent 自身注册的 cua_run_code 仍然可见。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { presetForRole } from '../../host/orchestration.js'
import { toolCatalog } from '../../host/tools/index.js'
import {
  RESTRICTED_PRESET, checkRestrictedFsPath, checkRestrictedToolDeclarations, registerRestrictedToolSurface, restrictedToolAllowlist,
} from '../../host/tools/restricted-surface.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const root = join(HERE, '..', '..')
const manifest = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

function presetBlock(id) {
  const marker = '- id: preset-' + id
  const start = manifest.indexOf(marker)
  assert.notEqual(start, -1, '预置声明缺失：' + id)
  const rest = manifest.slice(start)
  // 下一个顶层 patch 条目（顶格 - insert:）或文件末尾；中间缩进的 - id 都属本 blocks 插件列表。
  const end = rest.slice(marker.length).search(/\n-\s+(insert:|id:)/)
  return end < 0 ? rest : rest.slice(0, marker.length + end)
}
function pluginIds(block) {
  return [...block.matchAll(/^\s{10}- id: ([a-z0-9-]+)\n\s{12}name:/gm)].map((m) => m[1])
}
function nativeAllowlist(block) {
  const lines = block.split(/\r?\n/)
  const at = lines.findIndex((line) => line.trim() === '- id: tool-registry-native')
  assert.notEqual(at, -1, '受限预置缺少自己的 tool-registry-native')
  assert.match(lines[at + 1] || '', /^\s+name: '@deepseek-ai\/dsh-tool-registry-native'$/)
  const configAt = lines.findIndex((line, index) => index > at && line.trim() === 'config:')
  assert.ok(configAt > at)
  assert.equal(lines[configAt + 1]?.trim(), 'allow:')
  const allowIndent = (lines[configAt + 2]?.match(/^\s*/) || [''])[0].length
  const names = []
  for (let i = configAt + 2; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    const indent = (line.match(/^\s*/) || [''])[0].length
    if (indent < allowIndent) break
    const hit = /^\s+- ([a-z][a-z0-9_]*)$/.exec(line)
    assert.ok(hit, 'allow 仅允许精确工具名：' + line)
    names.push(hit[1])
  }
  return names.sort()
}

test('T32 受限写预置只声明受控插件，并由原生 root config.allow 精确限定名单', () => {
  const restricted = presetBlock('project-task-restricted')
  assert.match(restricted, /^\s{8}id: project-task-restricted$/m, '预置 id 必须与派单选择一致')
  const ids = new Set(pluginIds(restricted))
  for (const required of ['tool-registry-native', 'tool-fs', 'tool-fs-search', 'tool-todo']) assert.equal(ids.has(required), true, '缺少允许插件：' + required)
  for (const forbidden of ['tool-pwsh', 'tool-bash', 'tool-jobs', 'delegation', 'tool-web', 'tool-subagent', 'tool-subagent-control', 'tool-registry-ptc', 'present']) {
    assert.equal(ids.has(forbidden), false, '受限预置不得声明危险/无关插件：' + forbidden)
  }
  assert.match(restricted, /write: true/); assert.match(restricted, /edit: true/); assert.match(restricted, /applyPatch: false/)
  assert.equal(/terminal_|run_code|execute|background/i.test(restricted.split('plugins:')[1] || ''), false, '插件区不得夹带可执行/后台工具')
  const approved = nativeAllowlist(restricted)
  assert.deepEqual(approved, restrictedToolAllowlist().slice().sort(), 'YAML allow 必须与代码批准的 restrictedToolAllowlist 完全一致')
  assert(approved.includes('read') && approved.includes('write') && approved.includes('edit'))
  for (const forbidden of ['cua', 'cua_run_code', 'run_code', 'pwsh', 'bash', 'jobs', 'terminal_open', 'subagent', 'present', 'criteria_run', 'criteria_wait', 'session_spawn_task', 'session_spawn_qa', 'gate_submit', 'slice_verify', 'dispatch_work_item', 'scope_policy', 'import_inbox', 'artifact_add', 'task_update', 'slice_update', 'doc_freeze', 'doc_unfreeze', 'delivery_open', 'delivery_mark_merged']) {
    assert.equal(approved.includes(forbidden), false, '批准名单不应含：' + forbidden)
  }
})

test('T32 现有 project-task 保持原工具面，不被冒改为受限；两者是不同预置', () => {
  const legacy = presetBlock('project-task')
  assert.match(legacy, /^\s{8}id: project-task$/m)
  const legacyIds = new Set(pluginIds(legacy))
  assert.equal(legacyIds.has('tool-jobs'), true)
  assert.equal(legacyIds.has('delegation'), true)
  assert.equal(legacyIds.has('tool-fs'), true)
  assert.equal(legacyIds.has('tool-registry-native'), false, '普通 project-task 不应被改成受限 root')
  assert.equal(legacy.includes('project-task-restricted'), false)
  // 只有显式启用且已通过 runtime surface/guard 预检才可选受限预置；默认与只读角色绝不静默切换。
  assert.equal(presetForRole('实现'), 'project-task', '默认不静默切历史项目')
  assert.throws(() => presetForRole('实现', { restrictedWrite: true }), (error) => error && error.code === 'RESTRICTED_WRITE_UNAVAILABLE', '未经预检的调用仍拒绝')
  assert.throws(() => presetForRole('测试', { restrictedWrite: true }), (error) => error && error.code === 'RESTRICTED_WRITE_UNAVAILABLE')
  assert.throws(() => presetForRole('调研', { restrictedWrite: true, restrictedHostReady: true }), (error) => error && error.code === 'RESTRICTED_WRITE_UNAVAILABLE', '即使宿主就绪，只读调研也不能冒用受限写预置')
  assert.equal(presetForRole('实现', { restrictedWrite: true, restrictedHostReady: true }), 'project-task-restricted')
  assert.equal(presetForRole('测试', { restrictedWrite: true, restrictedHostReady: true }), 'project-task-restricted')
  const dispatch = readFileSync(join(root, 'host', 'unified-dispatch.js'), 'utf8')
  assert.match(dispatch, /const restrictedRequested = options\.restrictedWrite === true \|\| input\.restrictedWrite === true \|\| db\.getMeta\('execution\.restrictedWrite'\) === '1'/, '统一派单显式开关仍在')
  assert.match(dispatch, /if \(restrictedRequested\) \{/, '受限请求先过运行时预检，再进入容量/意图/宿主')
  assert.match(dispatch, /const surface = restrictedSurfaceStatus\(ctx\)/, '必须读取实际注册的限制层状态，不能信任调用方布尔值')
  assert.match(dispatch, /if \(!surface\.registered \|\| !surface\.guardInstalled\)/, 'guard 未安装或 surface 未注册即失败关闭')
  assert.match(dispatch, /RESTRICTED_ROLE_UNSUPPORTED/, 'QA/调研不得冒用受限 Worker')
  assert.match(readFileSync(join(root, 'host', 'orchestration.js'), 'utf8'), /presetForRole\(role, \{ restrictedWrite: restrictedRequested, restrictedHostReady: true \}\)/, '只有已完成实际 runtime 预检的 spawnTaskSession 才可传递 ready 给 preset 选择器')
})

test('T32 批准清单只含受控 FS 与窄项目工具；状态推进/导入/执行/委派/外网均不在模型面', () => {
  const catalog = new Map(toolCatalog({}, {}).map((entry) => [entry.name, entry]))
  for (const name of restrictedToolAllowlist().filter((n) => !['read', 'read_image', 'write', 'edit', 'glob', 'grep', 'todo_write'].includes(n))) {
    assert.ok(catalog.has(name), '白名单项目工具应真实存在：' + name)
    assert.equal(catalog.get(name).actors.includes('task'), true, '白名单项目工具须原本允许 task：' + name)
  }
  for (const name of ['read', 'read_image', 'write', 'edit', 'glob', 'grep', 'todo_write']) assert.equal(restrictedToolAllowlist().includes(name), true)
  for (const name of ['present', 'criteria_run', 'criteria_wait', 'session_spawn_task', 'session_spawn_qa', 'gate_submit', 'slice_verify', 'dispatch_work_item', 'scope_policy', 'import_inbox', 'artifact_add', 'task_update', 'slice_update', 'doc_freeze', 'doc_unfreeze', 'delivery_open', 'delivery_mark_merged']) {
    assert.equal(restrictedToolAllowlist().includes(name), false, '应拒绝不适合受限 Worker 的项目工具：' + name)
  }
  for (const name of ['cua_run_code', 'cua', 'run_code', 'pwsh', 'bash', 'jobs', 'terminal_open', 'terminal_send', 'subagent']) assert.equal(restrictedToolAllowlist().includes(name), false)
})

// ── faithful scope fake ─────────────────────────────────────────────────────────────────────────
// inherited: host/global registrations plus preset-scope tools. local: registrations in the Agent's
// own scope (CUA does this). `restrict({allow})` filters ONLY inherited; a native root wrapper with
// `allow` filters the final combined view returned by get/getAll (as installed host does).
const EXTRA_BASE = ['read', 'read_image', 'write', 'edit', 'glob', 'grep', 'todo_write', 'present', 'pwsh', 'bash', 'jobs', 'terminal_open', 'subagent']
function offeredNames() { return [...new Set([...EXTRA_BASE, ...toolCatalog({}, {}).map((entry) => entry.name)])] }

class FakeDshToolHost {
  constructor({ nativeAllow, initialLocal = ['cua_run_code'], restrictSupported = true } = {}) {
    this.inherited = new Map(offeredNames().map((name) => [name, { name }]))
    this.local = new Map(initialLocal.map((name) => [name, { name }]))
    this.restrictions = []
    this.allow = nativeAllow === undefined ? null : new Set(nativeAllow)
    this.restrictSupported = restrictSupported
    this.removed = false
  }
  addLocal(name) { this.local.set(name, { name }) }
  removeInherited(name) { this.inherited.delete(name) }
  inheritedVisible(name) { return this.restrictions.every((set) => set.has(name)) }
  all() {
    const merged = new Map()
    for (const [name, def] of this.inherited) if (this.inheritedVisible(name)) merged.set(name, def)
    for (const [name, def] of this.local) merged.set(name, def)
    let out = [...merged.values()]
    if (this.allow) out = out.filter((def) => this.allow.has(def.name))
    return out
  }
  get(name) { return this.all().find((def) => def.name === name) }
  names() { return this.all().map((def) => def.name).sort() }
  scopedTools() {
    const self = this
    return {
      getAll: () => self.all(),
      ...(this.restrictSupported ? {
        restrict(filter) {
          if (!filter || (!filter.allow && !filter.deny)) throw new Error('empty filter')
          if (filter.allow) for (const name of filter.allow) if (!self.inherited.has(name)) throw new Error('restrict allow unknown inherited tool ' + name)
          const set = new Set(filter.allow || self.inherited.keys())
          const entry = filter.allow ? set : new Set([...self.inherited.keys()].filter((name) => !(filter.deny || []).includes(name)))
          self.restrictions.push(entry)
          self.removed = false
          return () => { const i = self.restrictions.indexOf(entry); if (i >= 0) self.restrictions.splice(i, 1) }
        },
      } : {}),
    }
  }
}

function fakeContext(host, { restricted = RESTRICTED_PRESET } = {}) {
  const handlers = new Map(); const guards = []; let agentLive = true; const cancelled = []
  const makeAgent = (preset = restricted, id = 'dsh-restricted-test') => {
    const agent = {
      session: { id, header: { cwd: 'C:/project-root', agentPreset: preset } },
      ctx: { preset, tools: preset === restricted ? host.scopedTools() : { getAll: () => [...host.inherited.values()] } },
      // Real DSH Agent.cancel({kind:'disposed'}) is synchronous dispatch; the activation/registry
      // removal completes asynchronously. This default double removes synchronously so existing
      // tests can call dispose() without awaiting; dedicated unload tests override it.
      cancel(cause) { cancelled.push(cause); if (agent.session.id === id) agentLive = false },
    }
    return agent
  }
  const agent = makeAgent()
  const ctx = {
    tools: {
      getAll: (target) => target && target.ctx && target.ctx.tools ? target.ctx.tools.getAll() : host.all(),
      guard(fn) { guards.push(fn); return () => { const i = guards.indexOf(fn); if (i >= 0) guards.splice(i, 1) } },
    },
    get(name) {
      if (name === 'agentPresets') return { composedPreset: (scoped) => scoped && scoped.preset }
      return undefined
    },
    on(name, fn) { const list = handlers.get(name) || []; list.push(fn); handlers.set(name, list); return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1) } },
    agents: { list: () => agentLive ? [agent] : [] }, logger: { warn() {} },
  }
  return { ctx, agent, makeAgent, handlers, guards, cancelled, setLive: (value) => { agentLive = value } }
}

test('T32 审计反例回归：只靠 tools.restrict(allow)，Agent 自身注册的 cua_run_code 仍可见；pre-step 必须失败关闭', async () => {
  const host = new FakeDshToolHost({ initialLocal: ['cua_run_code'] })
  const h = fakeContext(host)
  const surface = registerRestrictedToolSurface(h.ctx, {})
  for (const fn of h.handlers.get('agent/created') || []) fn({ agent: h.agent })
  assert.equal(surface.attachedCount(), 1)
  assert.equal(host.restrictions.length, 1, 'restrict 已被调用，且只作用于 inherited')
  const visible = host.names()
  assert.ok(visible.includes('cua_run_code'), '真实语义：own-scope 的 cua_run_code 未被 restrict 隐藏')
  assert.ok(visible.includes('write') && visible.includes('project_status'))
  const audit = surface.inspectDeclared(h.agent)
  assert.equal(audit.ok, false)
  assert.deepEqual(audit.outside, ['cua_run_code'])
  let nextCalled = false
  await assert.rejects(surface.preStep({ agent: h.agent }, async () => { nextCalled = true; return { kind: 'enter', messages: [] } }),
    (error) => error && error.code === 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE' && /cua_run_code/.test(error.message))
  assert.equal(nextCalled, false, '发现多出工具时不得进入模型请求')
  assert.equal(surface.guard({ agent: h.agent, name: 'cua_run_code' }).info.code, 'RESTRICTED_TOOL_DENIED', 'guard 是不依赖可见性的执行兜底')
  const ordinary = h.makeAgent('project-task', 'dsh-normal')
  assert.equal(surface.inspectDeclared(ordinary).ok, true)
  assert.equal(surface.guard({ agent: ordinary, name: 'cua_run_code' }), undefined, '普通 Agent 不受这份 guard 影响')
  surface.dispose()
})

test('T32 正式修复：受限 preset 的原生 root allow 连同 Agent-local 一起过滤；运行中后到工具也进不了声明', async () => {
  const host = new FakeDshToolHost({ nativeAllow: restrictedToolAllowlist(), initialLocal: ['cua_run_code'] })
  const h = fakeContext(host)
  assert.deepEqual(host.names(), restrictedToolAllowlist().slice().sort(), '即使尚未装 guard，native allow 已过滤 own CUA')
  const surface = registerRestrictedToolSurface(h.ctx, {})
  for (const fn of h.handlers.get('agent/created') || []) fn({ agent: h.agent })
  assert.equal(surface.attachedCount(), 1)
  assert.deepEqual(host.names(), restrictedToolAllowlist().slice().sort())
  assert.equal(host.get('cua_run_code'), undefined, '非批准工具 lookup 也必须不存在')
  assert.deepEqual(surface.inspectDeclared(h.agent).outside, [])
  let entered = 0
  assert.deepEqual(await surface.preStep({ agent: h.agent }, async () => { entered += 1; return { kind: 'enter', messages: [] } }), { kind: 'enter', messages: [] })
  assert.equal(entered, 1)
  // 运行时能力变更：晚到的 Agent-local 注册即使绕过 agent/created，也被每次查询的 root allow 过滤。
  host.addLocal('late_agent_tool')
  assert.equal(host.names().includes('late_agent_tool'), false)
  assert.equal(host.get('late_agent_tool'), undefined)
  assert.deepEqual(surface.inspectDeclared(h.agent).outside, [])
  await surface.preStep({ agent: h.agent }, async () => ({ kind: 'enter', messages: [] }))
  // 执行权限是独立一层：不依赖模型是否被误导。
  for (const name of ['cua_run_code', 'late_agent_tool', 'pwsh', 'bash', 'run_code', 'terminal_open', 'session_spawn_task', 'present', 'task_update', 'artifact_add', 'delivery_open']) {
    assert.equal(surface.guard({ agent: h.agent, name }).info.code, 'RESTRICTED_TOOL_DENIED', 'guard 应拒绝 ' + name)
  }
  assert.equal(surface.guard({ agent: h.agent, name: 'session_task_report' }).info.code, 'RESTRICTED_SESSION_UNKNOWN', '会改项目状态的批准工具也必须先过活动任务/工作树守卫')
  assert.equal(surface.guard({ agent: h.agent, name: 'todo_write' }).info.code, 'RESTRICTED_SESSION_UNKNOWN', '会话写也要有活动任务，租约释放后不能继续写')
  assert.equal(surface.guard({ agent: h.agent, name: 'project_status' }), undefined, '纯只读项目查询不要求写租约，交给既有 actor 守门')
  assert.ok(['RESTRICTED_SESSION_UNKNOWN', 'RESTRICTED_WORKSPACE_UNKNOWN'].includes(surface.guard({ agent: h.agent, name: 'write', arguments: {} }).info.code), '被批准的 FS 工具仍须过活动任务/工作树/cwd/路径守卫')
  // 缺失批准工具也必须失败关闭（例如 preset root 被替换或 provider 没挂载）。
  host.removeInherited('task_list')
  assert.equal(surface.inspectDeclared(h.agent).ok, false)
  await assert.rejects(surface.preStep({ agent: h.agent }, async () => ({ kind: 'enter', messages: [] })),
    (error) => error && error.code === 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE' && /task_list/.test(error.message))
  surface.dispose()
  assert.equal(host.restrictions.length, 0, 'dispose 释放 inherited restriction')
})

test('T32 纯声明比较：任何额外工具或缺失批准工具均拒绝；顺序无关', () => {
  const names = restrictedToolAllowlist()
  assert.equal(checkRestrictedToolDeclarations(names).ok, true)
  assert.equal(checkRestrictedToolDeclarations(names.slice().reverse()).ok, true)
  const extra = checkRestrictedToolDeclarations([...names, 'cua_run_code'])
  assert.equal(extra.ok, false); assert.deepEqual(extra.outside, ['cua_run_code']); assert.deepEqual(extra.missing, [])
  const missing = checkRestrictedToolDeclarations(names.filter((name) => name !== 'edit'))
  assert.equal(missing.ok, false); assert.deepEqual(missing.missing, ['edit'])
})

test('T32 宿主不支持 inherited restrict 时 fail-closed：声明前与执行时均给不可用原因', async () => {
  const host = new FakeDshToolHost({ nativeAllow: restrictedToolAllowlist(), restrictSupported: false })
  const h = fakeContext(host)
  const surface = registerRestrictedToolSurface(h.ctx, {})
  for (const fn of h.handlers.get('agent/created') || []) fn({ agent: h.agent })
  assert.match(surface.failureOf(h.agent) || '', /restrict\/getAll|restrict/)
  await assert.rejects(surface.preStep({ agent: h.agent }, async () => ({ kind: 'enter', messages: [] })),
    (error) => error && error.code === 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE')
  assert.equal(surface.guard({ agent: h.agent, name: 'read' }).info.code, 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE')
  assert.equal(surface.attachedCount(), 0)
  surface.dispose()
})

test('T32 宿主缺少 ctx.tools.guard 或安装抛错：pre-step 在模型请求前失败关闭，不静默裸跑', async () => {
  for (const mode of ['missing', 'throws']) {
    const host = new FakeDshToolHost({ nativeAllow: restrictedToolAllowlist() })
    const h = fakeContext(host)
    if (mode === 'missing') h.ctx.tools.guard = undefined
    else h.ctx.tools.guard = () => { throw new Error('guard registry offline') }
    const surface = registerRestrictedToolSurface(h.ctx, {})
    for (const fn of h.handlers.get('agent/created') || []) fn({ agent: h.agent })
    assert.equal(surface.guardInstalled(), false, mode + ' 必须标记守卫不可用')
    assert.match(surface.failureOf(h.agent) || '', /guard/)
    let nextCalled = false
    await assert.rejects(surface.preStep({ agent: h.agent }, async () => { nextCalled = true; return { kind: 'enter', messages: [] } }),
      (error) => error && error.code === 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE' && /guard/.test(error.message))
    assert.equal(nextCalled, false)
    surface.dispose()
  }
})

test('T32/P1 插件卸载：先取消存活受限 Agent，并在宿主确认其退出前保持 mask/guard/pre-step fail-closed', async () => {
  const host = new FakeDshToolHost({ nativeAllow: restrictedToolAllowlist(), initialLocal: ['cua_run_code'] }); const h = fakeContext(host)
  const surface = registerRestrictedToolSurface(h.ctx, {})
  for (const fn of h.handlers.get('agent/created') || []) fn({ agent: h.agent })
  assert.equal(surface.attachedCount(), 1)
  let live = true
  h.agent.cancel = (cause) => { h.cancelled.push(cause); setTimeout(() => { live = false; h.setLive(false) }, 40) }
  const pending = surface.dispose()
  assert.equal(h.cancelled.length, 1); assert.equal(h.cancelled[0].kind, 'disposed', '卸载必须使用 disposed cause 取消存活受限 Agent')
  assert.equal(surface.guardInstalled(), false, 'closed 后状态立即不健康')
  assert.equal(host.restrictions.length, 1, 'Agent 未确认退出前不得撤 inherited restrict')
  assert.equal(h.guards.length, 1, 'Agent 未确认退出前不得撤执行 guard')
  assert.equal(surface.guard({ agent: h.agent, name: 'write', arguments: {} }).info.code, 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE')
  const settled = await pending
  assert.deepEqual(settled, { ok: true, cancelled: 1 })
  assert.equal(host.restrictions.length, 0); assert.equal(h.guards.length, 0, '确认退出后才拆除防线')
  assert.equal((h.handlers.get('agent/pre-step') || []).length, 0)
})

test('T32/P1 插件卸载 fail-closed：受限 Agent 在等待窗口内未退出时保留全部防线，不静默放开', async () => {
  const host = new FakeDshToolHost({ nativeAllow: restrictedToolAllowlist(), initialLocal: ['cua_run_code'] }); const h = fakeContext(host)
  const surface = registerRestrictedToolSurface(h.ctx, {})
  for (const fn of h.handlers.get('agent/created') || []) fn({ agent: h.agent })
  let live = true; h.agent.cancel = (cause) => { h.cancelled.push(cause) } // host never confirms exit
  const result = await surface.dispose({ timeoutMs: 60 })
  assert.equal(result.ok, false); assert.equal(result.reason, 'RESTRICTED_AGENTS_STILL_LIVE_ON_UNLOAD'); assert.deepEqual(result.remaining, ['dsh-restricted-test'])
  assert.equal(host.restrictions.length, 1, '超时也必须保留 restrict')
  assert.equal(h.guards.length, 1, '超时也必须保留 guard')
  assert.equal((h.handlers.get('agent/pre-step') || []).length, 1, '超时也必须保留 pre-step')
  assert.equal(surface.guardInstalled(), false)
  assert.equal(surface.guard({ agent: h.agent, name: 'write', arguments: {} }).info.code, 'RESTRICTED_TOOL_SURFACE_UNAVAILABLE')
  h.setLive(false); h.ctx.agents.list = () => [] // release the test double after assertions
})

test('T32/P1 卸载不得扫描/释放本实例没观察到的 active 行（另一 live DSH 进程可能仍持锁）', async () => {
  const host = new FakeDshToolHost({ nativeAllow: restrictedToolAllowlist() }); const h = fakeContext(host); h.setLive(false)
  const calls = []
  const deps = { registry: { listProjects: () => { calls.push('listProjects'); return [{ root: 'other-live-host-project', exists: true }] } }, store: { listSessions: () => { calls.push('listSessions'); return [{ id: 'foreign-session', status: 'active', context: { workspaceReleasePolicy: 'on-session-end' } }] }, getSession: () => { calls.push('getSession'); return null }, endSession: () => { calls.push('endSession') } } }
  const surface = registerRestrictedToolSurface(h.ctx, deps)
  const result = surface.dispose()
  assert.deepEqual(result, { ok: true, cancelled: 0 })
  assert.deepEqual(calls, [], '没有本进程观察证据时不得读/改其它进程的 active 行')
})

test('T32/P1 agent registry 不可查询时卸载窗口 fail-closed：不把未知当空', async () => {
  const host = new FakeDshToolHost({ nativeAllow: restrictedToolAllowlist() }); const h = fakeContext(host)
  const surface = registerRestrictedToolSurface(h.ctx, {})
  h.ctx.agents.list = () => { throw new Error('agent registry unavailable') }
  const result = await surface.dispose({ timeoutMs: 40 })
  assert.equal(result.ok, false); assert.equal(result.reason, 'RESTRICTED_AGENTS_STILL_LIVE_ON_UNLOAD'); assert.equal(result.agentListUnavailable, true)
  assert.equal(host.restrictions.length, 1, '无法确认退出时保留 restrict')
  assert.equal(h.guards.length, 1, '无法确认退出时保留 guard')
})

test('T32 受限 FS 路径守卫：只允许已确认 cwd 内且 grantedPaths 命中的写/编辑；拒绝 ..、绝对路径、越出工作树、.git 和符号链接逃逸', (t) => {
  const base = mkdtempSync(join(HERE, '.tmp-restricted-path-'))
  const worktree = join(base, 'worktree')
  const outside = join(base, 'outside')
  try {
    mkdirSync(join(worktree, 'src'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(worktree, 'src', 'existing.txt'), 'hello\n')
    writeFileSync(join(worktree, 'README.md'), '# r\n')
    writeFileSync(join(outside, 'secret.txt'), 'outside\n')
    const baseArgs = { cwd: worktree, workspaceRoot: worktree, grantedPaths: ['src/**'] }
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'write', args: { file_path: 'src/new.txt', content: 'x' } }).ok, true)
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'edit', args: { file_path: join(worktree, 'src', 'existing.txt') } }).ok, true, '工作树内绝对路径也应规范化为可授权相对路径')
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'read', args: { file_path: 'src/existing.txt' } }).ok, true)
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'glob', args: { pattern: '*.txt', path: '.' } }).ok, true)
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'grep', args: { pattern: 'x' } }).ok, true, '省略 path 的搜索只搜当前工作树')
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'write', args: { file_path: '../outside/evil.txt' } }).code, 'RESTRICTED_PATH_OUTSIDE')
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'edit', args: { file_path: join(outside, 'secret.txt') } }).code, 'RESTRICTED_PATH_OUTSIDE')
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'write', args: { file_path: 'README.md', content: 'x' } }).code, 'RESTRICTED_PATH_NOT_GRANTED')
    assert.equal(checkRestrictedFsPath({ ...baseArgs, grantedPaths: ['**'], tool: 'write', args: { file_path: '.git/config' } }).code, 'RESTRICTED_PATH_PROTECTED')
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'read', args: { file_path: '.' } }).code, 'RESTRICTED_PATH_NOT_FILE')
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'glob', args: { pattern: '*', path: '../outside' } }).code, 'RESTRICTED_PATH_OUTSIDE')
    assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'write', args: { file_path: 'src/\0bad' } }).code, 'RESTRICTED_PATH_INVALID')
    assert.equal(checkRestrictedFsPath({ ...baseArgs, cwd: outside, tool: 'write', args: { file_path: 'new.txt' } }).code, 'RESTRICTED_WORKSPACE_MISMATCH')
    let junction = false
    try { symlinkSync(outside, join(worktree, 'src', 'escape'), 'junction'); junction = true } catch { /* host may disallow symlinks; the lexical cases above already run */ }
    if (junction) {
      assert.equal(checkRestrictedFsPath({ ...baseArgs, tool: 'write', args: { file_path: 'src/escape/evil.txt' } }).code, 'RESTRICTED_PATH_OUTSIDE', 'junction 逃逸必须按真实路径拒绝')
      assert.equal(existsSync(join(outside, 'evil.txt')), false)
    } else t.diagnostic('junction creation not available; symlink escape case skipped')
  } finally { rmSync(base, { recursive: true, force: true }) }
})
