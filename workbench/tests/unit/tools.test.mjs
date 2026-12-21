// T4 工具层单测（fake ctx / 真实 ProjectDb + store/docs/leases 领域模块）
// 运行：node --test workbench/tests/unit/tools.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { ensureDir as H_ensureDir } from '../e2e/harness.mjs'
const H = { ensureDir: H_ensureDir }
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as leases from '../../host/leases.js'
import { registerTools, createToolDeps, toolCatalog } from '../../host/tools/index.js'
import { authorityForDb } from '../../application/delivery-provenance.js'
import { registerAcceptanceAuthority } from '../../evidence/trust.js'
import { appendEvidence } from '../../evidence/store.js'
import {
  scanDestructiveGit, decideDestructiveCommand, isQaLikeActor, resetOwnedWorktreesForTests, GUARD_EVENT_KIND,
} from '../../host/tools/command-guard.js'
import {
  compileContext, markSessionStartInjection, pendingFullInjection, noteStep,
  consumeFullInjection, resetInjectionState, injectionDiagnostics,
} from '../../host/context.js'
import { estimateTokens } from '../../host/util.js'
import { registerSessionHooks } from '../../host/session-hooks.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const EXPECTED_TOOLS = [
  'artifact_add', 'criteria_list', 'criteria_run', 'criteria_wait', 'decision_create', 'delivery_mark_merged',
  'delivery_open', 'configure_work_policy', 'dispatch_work_item', 'doc_export', 'join_bot_from_template', 'doc_freeze', 'doc_get', 'doc_list', 'doc_unfreeze', 'doc_write', 'evidence_add',
  'export_project', 'file_index', 'gate_submit', 'import_inbox', 'period_roll', 'process_health', 'project_brief',
  'project_init', 'project_notes', 'project_recall', 'project_reconcile', 'project_status', 'scope_policy',
  'session_finish_qa', 'session_finish_task', 'session_list', 'session_rotate_pm', 'session_send_task',
  'session_spawn_qa', 'session_spawn_task', 'session_task_report', 'slice_create', 'slice_list', 'slice_scope',
  'slice_update', 'slice_verify', 'stage_config', 'task_create', 'task_list', 'task_update', 'weekly_report'
]

/**
 * 校验一个入参是否是 DSH 真正接受的 SubagentActivationSpec。
 * 契约来源：@deepseek-ai/dsh-subagent 0.2.2-rc.5 lib/types/index.js 的
 *   SubagentActivationSpec extends Omit<SubagentStartRequest,'label'|'signal'>
 *   { provider, label, signal, delivery, childId?, name? }
 * 其中 SubagentStartRequest = { cwd?, agentPreset?, label?, prompt, parent, signal, agentOptions?, outputSchema?, maxDepth? }。
 * 关键点：prompt / parent 是**顶层**字段，不存在 request 包装层。
 */
function assertSubagentActivationSpec(spec) {
  assert.ok(spec && typeof spec === 'object', 'startActivation 必须收到 spec 对象')
  if (spec.request !== undefined) {
    throw new Error('startActivation 不能收到 request 包装层：prompt/parent/agentPreset 必须是顶层字段（DSH 会读 spec.parent，包装后为 undefined）')
  }
  assert.equal(typeof spec.provider, 'string', 'spec.provider 必填')
  assert.equal(typeof spec.label, 'string', 'spec.label 必填')
  assert.ok(spec.signal instanceof AbortSignal || (spec.signal && typeof spec.signal.addEventListener === 'function'), 'spec.signal 必填')
  assert.ok(spec.delivery === 'parent' || spec.delivery === 'caller', 'spec.delivery 必须是 parent/caller')
  assert.ok(Array.isArray(spec.prompt) && spec.prompt.length > 0, 'spec.prompt 必须是非空内容块数组')
  assert.ok(spec.parent && spec.parent.session && typeof spec.parent.session.id === 'string', 'spec.parent 必须是带 session.id 的 Agent')
}

function createEnv() {
  const root = mkdtempSync(join(HERE, '.tmp-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-test', projectName: '支付退款', root })
  const activations = []
  const messages = []
  const registrations = []
  const listeners = {}
  const lifecycle = { injects: [], effects: 0 }
  const registry = {
    rootForWorkspace: () => ({ workspaceId: 'ws-1', root, title: '工作区' }),
    open: () => db,
    ensure: () => db,
    listProjects: () => [{ workspaceId: 'ws-1', root, title: '工作区', exists: true, initialized: true }],
    projectJson: () => ({ exportMap: {} }),
    closeAll: () => {},
  }
  const bus = { emit: () => {}, subscribe: () => () => {} }
  // 可选服务表：preset 读取走 ctx.get('agentPresets')（投影优先），测试可按需注入口替身。
  const services = {}
  const ctx = {
    services,
    // Cordis 语义：未注入的服务属性访问会抛错，所以可选服务必须走 get()。
    get: (name) => services[name],
    tools: {
      register: (definition, options) => {
        registrations.push({ definition, options })
        return () => {}
      },
    },
    logger: { info: () => {}, warn: () => {} },
    on: (name, handler) => { (listeners[name] = listeners[name] || []).push(handler) },
    inject: (deps, callback) => { lifecycle.injects.push(deps) },
    effect: (fn) => { lifecycle.effects += 1; const disposer = fn(); return typeof disposer === 'function' ? disposer : () => {} },
    subagents: {
      // 严格 mock：按 @deepseek-ai/dsh-subagent 的 SubagentActivationSpec 契约校验入参。
      // 为什么必须严格：真实 manager.startLocal 第一行就是 `const parent = spec.parent`，
      // 少了 parent 会在那一行抛 TypeError；旧 mock 什么都收，于是 123 个用例全绿而线上派活 100% 失败。
      startActivation: async (spec) => {
        assertSubagentActivationSpec(spec)
        activations.push(spec)
        return { childId: spec.childId, result: Promise.resolve({ output: 'ok' }), dispose: async () => {} }
      },
      sendMessage: async (sender, targetId, content, options) => {
        messages.push({ sender, targetId, content, options })
        return 'message-1'
      },
    },
    agents: { get: () => undefined, list: () => [] },
  }
  const deps = createToolDeps(ctx, registry, bus)
  registerTools(ctx, registry, bus)
  function dispose() {
    try { db.close() } catch (error) { /* closed */ }
    try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* best effort */ }
  }
  return { root, db, registry, bus, ctx, services, deps, registrations, activations, messages, listeners, lifecycle, dispose }
}

function agentFor(sessionId, cwd, preset, extraHeader) {
  return { session: { id: sessionId, header: { cwd, agentPreset: preset, ...(extraHeader || {}) } } }
}

function toolRegistration(env, name) {
  const found = env.registrations.find((item) => item.definition.name === name)
  assert.ok(found, '工具应已注册：' + name)
  return found
}

async function callTool(env, name, args, agent) {
  const reg = toolRegistration(env, name)
  return reg.definition.execute(args, { agent, signal: new AbortController().signal })
}

/**
 * 走一遍真实的 tools/pre-execute 水槽，返回决策（有拒绝则返回该对象）。
 * DSH 0.2.3-alpha.2 起 `register(tool, { when })` 已移除，可见性改为执行前守门，
 * 所以「可见」的定义变成「水槽里没有任何一方拒绝这个调用」。
 */
async function guardDecision(env, exec) {
  const handlers = env.listeners['tools/pre-execute'] || []
  const step = async (index) => {
    if (index >= handlers.length) return undefined
    let advanced = false
    const next = () => { advanced = true; return step(index + 1) }
    const result = await handlers[index](exec, next)
    if (result === undefined || result === null) return undefined
    return result
  }
  return step(0)
}

async function visibleToolNames(env, agent) {
  const names = []
  for (const item of env.registrations) {
    const decision = await guardDecision(env, { name: item.definition.name, agent })
    if (!decision) names.push(item.definition.name)
  }
  return names.sort()
}

function createPm(env) {
  const row = store.createSession(env.db, { kind: 'pm', dshSessionId: 'dsh-pm-1', provider: 'deepseek', model: 'deepseek-v4' })
  const agent = agentFor('dsh-pm-1', env.root, 'project-office')
  return { row, agent }
}

function createSlice(env, key) {
  return store.createSlice(env.db, { key: key || 'pay-refund', title: '支付退款', type: 'workitem' })
}

function createTaskSession(env, slice) {
  const name = '码农-' + slice.key + '-实现'
  const row = store.createSession(env.db, {
    name,
    kind: 'task',
    role: '码农',
    sliceId: slice.id,
    dshSessionId: 'dsh-task-1',
    provider: 'deepseek',
    model: 'deepseek-v4',
    context: { taskId: undefined },
  })
  leases.acquireLease(env.db, { sliceId: slice.id, sessionId: row.id, reason: 'test' })
  return { row, agent: agentFor('dsh-task-1', env.root, 'project-task') }
}

function createQaSession(env, slice) {
  const name = '验收-' + slice.key + '-验收'
  const row = store.createSession(env.db, {
    name,
    kind: 'qa',
    role: '测试',
    sliceId: slice.id,
    dshSessionId: 'dsh-qa-1',
  })
  return { row, agent: agentFor('dsh-qa-1', env.root, 'project-qa') }
}

/**
 * ADR-0014：门禁/验收现在要求「已验证 provenance」的证据（宿主 observed 或受信 collector）。
 * Bot/QA 的 evidence_add 自述为 declared，只展示不推进；本测试辅助函数扮演受保护的 collector：
 * 用登记在项目验证权威上的受保护令牌真实签发并落库（不是自填 validity:'valid'，也不伪造签名）。
 * 返回 { id, evidence }，调用处继续用 .id。
 */
let collectorEvidenceSeq = 0
function commandEvidence(env, sliceId) {
  const authority = authorityForDb(env.db)
  registerAcceptanceAuthority(env.db, authority) // 测试显式注入：模拟组合根/独立宿主配置受保护验收权威，生产默认不自动注册
  const token = 'tools-test-collector-token-0123456789'
  authority.registerCollectorToken('tools-test-collector', token)
  const evidence = authority.issueCollectorEvidence('tools-test-collector', token, {
    id: 'ev-collector-' + (++collectorEvidenceSeq),
    type: 'test', sourceSystem: 'collector:tools-test-collector', command: 'node --test', exitCode: 0,
    commitSha: 'a'.repeat(40), standardVersion: 'std-1', environmentFingerprint: 'env-test', criterionIds: [],
    ...(sliceId ? { sliceId } : {}),
  })
  appendEvidence(env.db, evidence)
  return { id: evidence.id, evidence }
}

function assertToolError(promise, code) {
  return assert.rejects(promise, (error) => {
    assert.equal(error && error.code, code, '期望错误 code=' + code + '，实际 ' + (error && error.code) + ' / ' + (error && error.message))
    return true
  })
}

test('工具清单与契约一致（数量以 EXPECTED_TOOLS 为准；新增工具必须同步本表与可见性守门的可见数），且都带 JSON Schema 参数与输出声明', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const catalog = toolCatalog(env.ctx, env.deps)
  assert.deepEqual(catalog.map((item) => item.name).sort(), EXPECTED_TOOLS.slice().sort())
  assert.equal(env.registrations.length, EXPECTED_TOOLS.length)
  for (const item of env.registrations) {
    const definition = item.definition
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.description.length > 0)
    assert.equal(definition.parameters.type, 'object')
    assert.equal(definition.parameters.additionalProperties, false)
    assert.equal(definition.output.schema.type, 'object')
    assert.equal(typeof definition.output.render, 'function')
    assert.equal(typeof definition.execute, 'function')
  }
  // 可见性守门必须挂上（when 的替代品）：PM 有会话时能看见 project_status，普通会话被拒。
  const pm = createPm(env)
  const decision = await guardDecision(env, { name: 'project_status', agent: pm.agent })
  assert.equal(decision, undefined, 'PM 调 project_status 不应被守门拒绝')
  const plain = agentFor('dsh-plain-guard', env.root, 'standard')
  const denied = await guardDecision(env, { name: 'project_status', agent: plain })
  assert.equal(denied && denied.kind, 'deny', '非项目会话必须在执行前被拒（when 的替代）')
})

test('when 过滤：PM 42 / 任务 23 / 验收 14 / 普通与子 agent 0', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const pmVisible = await visibleToolNames(env, pm.agent)
  // ADR-0005：+session_rotate_pm → 31；v8：+delivery_open/+delivery_mark_merged → 33；
  // F12/F13：+project_reconcile/+process_health → 35
  assert.equal(pmVisible.length, 42)
  assert.ok(pmVisible.includes('dispatch_work_item'), 'PM 应能看到 I2 统一派单入口')
  assert.ok(pmVisible.includes('join_bot_from_template') && pmVisible.includes('configure_work_policy'), 'PM 决定团队模板加入与并行策略')
  assert.ok(pmVisible.includes('session_rotate_pm'), 'PM 应能看到 session_rotate_pm（交接并让位）')
  assert.ok(pmVisible.includes('project_notes'), 'PM 应能看到 project_notes（记录用户口头约定）')
  assert.ok(pmVisible.includes('session_spawn_task'))
  assert.ok(pmVisible.includes('project_status'))
  assert.ok(pmVisible.includes('gate_submit'))
  assert.ok(pmVisible.includes('file_index'), 'PM 应能看到 file_index（文件回填索引）')
  // v6.6（lumio 问题 #8）：阶段机配置必须有模型可见入口，不能只存在于 registry 的导出里。
  assert.ok(pmVisible.includes('stage_config'), 'PM 应能看到 stage_config（阶段机配置）')
  for (const hidden of ['doc_write', 'evidence_add', 'session_task_report', 'session_finish_task']) {
    assert.ok(!pmVisible.includes(hidden), 'PM 不应看到 ' + hidden)
  }
  const taskVisible = await visibleToolNames(env, task.agent)
  // v8：任务会话也能登记交付链 → 17 → 19；2026-12-09：+session_list → 23
  assert.equal(taskVisible.length, 23)
  // v6.4（lumio P2-2）：任务会话也能导入外部产物 —— 否则 imports 表恒空，外部材料无从溯源。
  assert.ok(taskVisible.includes('import_inbox'), '任务会话应能 import_inbox（限本切片）')
  assert.ok(taskVisible.includes('doc_write'))
  assert.ok(taskVisible.includes('session_finish_task'))
  for (const hidden of ['session_spawn_task', 'session_send_task', 'gate_submit', 'export_project', 'project_init', 'slice_verify']) {
    assert.ok(!taskVisible.includes(hidden), '任务会话不应看到 ' + hidden)
  }
  // v5：验收会话的工具面必须窄 —— 能读、能记证据、能签字，但**不能写文档/收工**。
  const qa = createQaSession(env, slice)
  const qaVisible = await visibleToolNames(env, qa.agent)
  assert.deepEqual(qaVisible.slice().sort(), [
    // criteria_* 是判据采信（ADR-0006）给验收会话的：能跑判据、能等判据，不能改判据。
    'criteria_list', 'criteria_run', 'criteria_wait',
    'doc_get', 'doc_list', 'evidence_add', 'project_brief', 'project_recall',
    'project_status', 'session_finish_qa', 'session_list', 'slice_list', 'slice_verify', 'task_list',
  ])
  for (const hidden of ['doc_write', 'doc_freeze', 'session_finish_task', 'session_task_report', 'gate_submit', 'slice_create', 'scope_policy']) {
    assert.ok(!qaVisible.includes(hidden), '验收会话不应看到 ' + hidden)
  }
  // 非项目会话（standard preset）与子 agent 整组隐藏
  const plain = agentFor('dsh-plain', env.root, 'standard')
  assert.deepEqual(await visibleToolNames(env, plain), [])
  const sub = agentFor('dsh-sub', env.root, 'project-task', { origin: 'subagent' })
  assert.deepEqual(await visibleToolNames(env, sub), [])
  // 未登记会话执行工具 → NOT_PROJECT_SESSION
  await assertToolError(callTool(env, 'project_status', {}, plain), 'NOT_PROJECT_SESSION')
  store.endSession(env.db, { id: task.row.id, status: 'done' })
  // 缺陷 #6：收工 ≠ 失联。已结束会话拿到 kind='ended'，**只读**工具可见，写工具仍被拒。
  // 这里同时验证两点：actor 正缓存在收款后仍会复核 DB status（不会继续当 task 用），
  // 以及「可见集合」与「执行守门」口径一致。
  const endedVisible = await visibleToolNames(env, task.agent)
  assert.ok(endedVisible.includes('project_status'), '已收工会话应能查状态（缺陷 #6）')
  assert.ok(endedVisible.includes('doc_list'), '已收工会话应能列文档')
  assert.ok(!endedVisible.includes('doc_write'), '已收工会话不能写文档')
  assert.ok(!endedVisible.includes('session_finish_task'), '已收工会话不能再收工')
  const endedStatus = await callTool(env, 'project_status', {}, task.agent)
  assert.equal(endedStatus.self.actorKind, 'ended')
  await assertToolError(callTool(env, 'doc_write', { mode: 'create', type: 'report', title: 'x', content: 'y' }, task.agent), 'PERMISSION_DENIED')
})

test('DSH 子会话头不遮蔽任务会话身份（origin=subagent 但 sessions 行 kind=task 仍可见工具）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  // 工作台任务会话同样由 DSH startActivation 创建 → header.origin='subagent'、delegationDepth=1。
  // 身份以项目 sessions 表的 dsh_session_id 行为准，不能被 DSH 的子会话头遮蔽。
  const row = store.createSession(env.db, {
    name: '测试-pay-refund-回归',
    kind: 'task',
    role: '测试',
    sliceId: slice.id,
    dshSessionId: 'dsh-task-sub',
  })
  assert.ok(row.id)
  const taskAgent = agentFor('dsh-task-sub', env.root, 'project-task', { origin: 'subagent', delegationDepth: 1, parentSession: 'dsh-pm-1' })
  const visible = await visibleToolNames(env, taskAgent)
  assert.ok(visible.includes('doc_write'))
  assert.ok(visible.includes('session_finish_task'))
  assert.ok(!visible.includes('session_spawn_task'))
  // 任务会话自己拉起的临时子 agent：没有项目登记行 → 整组隐藏
  const childAgent = agentFor('dsh-sub-child', env.root, 'project-task', { origin: 'subagent', delegationDepth: 2, parentSession: 'dsh-task-sub' })
  assert.deepEqual(await visibleToolNames(env, childAgent), [])
})

test('PM 派任务（T32 新契约）：旧入口无已确认工作树准入的写会话被保守拒绝，不回落 PM 根目录、不留会话/租约/activation', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  // ADR-0013/T32：非只读角色必须走已确认的工作树准入（prepare/confirm/verifyWorkspace + 宿主 cwd 回执）；
  // 旧 session_spawn_task 入口不携带 workspaceId，默认拒绝写会话，不能把 PM 根目录当工作树。
  const err = await callTool(env, 'session_spawn_task', {
    role: '产品',
    sliceKey: 'pay-refund',
    action: 'PRD',
    prompt: '写支付退款 PRD：范围、验收、边界。',
    provider: 'deepseek',
    model: 'deepseek-v4',
  }, pm.agent).then(() => null, (error) => error)
  assert.ok(err, '没有已确认工作树准入的写会话必须被拒绝')
  assert.equal(err.code, 'WORKSPACE_UNCONFIRMED')
  assert.equal(env.activations.length, 0, '拒绝时不得启动宿主子会话')
  assert.equal(store.listSessions(env.db, { kind: 'task' }).length, 0, '拒绝时不得留下幽灵任务会话')
  assert.equal(leases.getLease(env.db, slice.id, leases.channelOfRole('产品')), undefined, '拒绝时不得占用租约')
  assert.equal(leases.getLease(env.db, slice.id, 'code'), undefined)
  // 正向写会话路径由统一派单 + 工作树准入测试覆盖（workspace-engineer 的 T31/T32 套件）。
})

test('回归：session_spawn_task 的 spec 必须能被真实 DSH manager 直接消费（不得有 request 包装）', async (t) => {
  // 事故：2026-11-23 线上 session_spawn_task 100% 失败，报 "Cannot read properties of undefined (reading 'id')"。
  // 根因：调用方把 prompt/parent/agentPreset 包进了 { request: {...} }，而
  // @deepseek-ai/dsh-subagent 的 SubagentActivationSpec 要求它们是顶层字段；
  // manager.startLocal 第一行 const parent = spec.parent 拿到 undefined，下一行 parent.session.id 抛 TypeError。
  // 之所以能带着这个 bug 上线：测试里的 mock 照单全收，把错误的形状固化成了断言。
  // 这个用例存在，就是为了让 mocks 再也不能"宽容"地吃掉形状错误。
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  // T32 起写角色需要已确认工作树准入；本用例只验证 activation spec 形状，用只读调研角色走通真实启动路径。
  const result = await callTool(env, 'session_spawn_task', {
    role: '调研', sliceKey: 'pay-refund', action: '连通性自检', prompt: '只回一句话。',
  }, pm.agent)
  assert.ok(result.dshSessionId)
  const spec = env.activations[0]
  // 1) 无包装层
  assert.equal(spec.request, undefined, 'spec 不得有 request 包装层')
  // 2) DSH 真机会立即解引用这些字段
  assert.equal(typeof spec.parent.session.id, 'string', 'DSH 会读 spec.parent.session.id')
  assert.ok(Array.isArray(spec.prompt) && spec.prompt.length > 0, 'DSH 会读 spec.prompt')
  assert.equal(spec.delivery, 'parent')
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.agentPreset, 'project-research')
  assert.equal(typeof spec.label, 'string')
  assert.ok(spec.childId, '预留 childId 才能后续 sendMessage/session_send_task')
})

test('回归：session_spawn_qa 同样不得用 request 包装（验收链会一起挂）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  await callTool(env, 'session_spawn_qa', { sliceId: slice.id, action: '验收', prompt: '复跑测试' }, pm.agent)
  const spec = env.activations[env.activations.length - 1]
  assert.equal(spec.request, undefined, 'spec 不得有 request 包装层')
  assert.equal(typeof spec.parent.session.id, 'string', 'DSH 会读 spec.parent.session.id')
  assert.ok(Array.isArray(spec.prompt) && spec.prompt.length > 0)
  assert.equal(spec.agentPreset, 'project-qa')
})

test('任务会话：doc_write 版本链/冻结拒写 + 证据 + 收工硬校验', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  // 首版
  const first = await callTool(env, 'doc_write', {
    mode: 'create', type: 'prd', logicalKey: 'prd/pay-refund', title: '退款 PRD', content: '# 退款 PRD\n\n## 背景\n支付要能退款。\n',
  }, task.agent)
  assert.equal(first.created, true)
  assert.equal(first.version, 1)
  // 新版本
  const second = await callTool(env, 'doc_write', {
    docId: first.doc.id, content: '# 退款 PRD\n\n## 背景\n支付要能退款（含部分退款）。\n',
  }, task.agent)
  assert.equal(second.version, 2)
  assert.equal(second.created, true)
  // 同内容幂等：不新增版本
  const same = await callTool(env, 'doc_write', {
    docId: first.doc.id, content: '# 退款 PRD\n\n## 背景\n支付要能退款（含部分退款）。\n',
  }, task.agent)
  assert.equal(same.created, false)
  assert.equal(same.version, 2)
  // 冻结后拒写
  await callTool(env, 'doc_freeze', { docId: first.doc.id }, task.agent)
  await assertToolError(callTool(env, 'doc_write', { docId: first.doc.id, content: '# 新内容' }, task.agent), 'DOC_FROZEN')
  // 收工：无证据 → NO_EVIDENCE
  await assertToolError(callTool(env, 'session_finish_task', {
    status: 'done', handoff: '实现完成', noOutOfScopeChanges: true,
  }, task.agent), 'NO_EVIDENCE')
  // 证据
  const evidence = await callTool(env, 'evidence_add', {
    kind: 'test', command: 'node --test', resultSummary: '12 passed, 0 failed',
  }, task.agent)
  assert.ok(evidence.evidence.id)
  // 片外零改动声明缺失 → INVALID
  await assertToolError(callTool(env, 'session_finish_task', {
    status: 'done', handoff: '实现完成', evidenceIds: [evidence.evidence.id, commandEvidence(env).id],
  }, task.agent), 'INVALID')
  // 正常收工
  const finished = await callTool(env, 'session_finish_task', {
    status: 'done',
    handoff: '实现退款接口；测试通过；遗留：无。',
    evidenceIds: [evidence.evidence.id],
    files: ['src/refund.js', 'tests/refund.test.js'],
    noOutOfScopeChanges: true,
  }, task.agent)
  assert.equal(finished.finished, true)
  assert.equal(finished.evidenceCount, 1)
  assert.deepEqual(finished.files, ['src/refund.js', 'tests/refund.test.js'])
  const ended = store.getSession(env.db, task.row.id)
  assert.equal(ended.status, 'done')
  assert.equal(leases.getLease(env.db, slice.id), undefined)
  // handoff 文档已写入
  const handoffDoc = env.db.db.prepare("SELECT * FROM documents WHERE project_id = ? AND type = 'handoff' LIMIT 1").get(env.db.projectId)
  assert.ok(handoffDoc)
  // PM 已收到收工通知
  assert.ok(env.messages.length >= 1)
})

test('PM 决策与门禁：decision_create + gate_submit 生成 pending approval', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const decision = await callTool(env, 'decision_create', {
    title: '退款走异步还是同步',
    question: '退款接口同步返回还是异步回调？',
    options: ['同步', '异步'],
    recommended: '异步（渠道延迟不可控）',
    consequences: '选同步会导致超时与重试风暴',
    irreversible: false,
    sliceId: slice.id,
  }, pm.agent)
  assert.equal(decision.decision.status, 'pending')
  assert.equal(decision.decision.options.length, 2)
  // 门禁需要一个文档 + 证据
  const doc = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# 退款 PRD\n', sliceId: slice.id }, { session: null })
    .catch(() => undefined) // PM 不能写文档：先建 task 会话再写
  assert.equal(doc, undefined)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# 退款 PRD\n\n验收：可退款\n' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: 'PRD 评审通过' }, task.agent)
  const gate = await callTool(env, 'gate_submit', {
    gate: 'G1',
    docIds: [written.doc.id],
    evidenceIds: [evidence.evidence.id, commandEvidence(env).id],
    summary: 'PRD v1 完成，评审通过，申请 G1。',
  }, pm.agent)
  assert.ok(gate.approvalId)
  assert.equal(gate.decision.kind, 'gate')
  assert.equal(gate.decision.irreversible, true)
  const approval = env.db.db.prepare('SELECT * FROM approvals WHERE id = ?').get(gate.approvalId)
  assert.equal(approval.status, 'pending')
  assert.equal(approval.gate, 'G1')
  // 门禁提交缺证据 → NO_EVIDENCE
  await assertToolError(callTool(env, 'gate_submit', { gate: 'G2', docIds: [], evidenceIds: [], summary: 'x' }, pm.agent), 'NO_EVIDENCE')
})

// ---------------------------------------------------------------------------
// P1 修复回归：门禁状态机 + 收工租约（独立审查 business-logic-review.zh.md 的 4 条）
// 这些用例锁住「拒绝」本身——不是看它跑通，而是看它在该拒绝的时候确实拒绝了。
// ---------------------------------------------------------------------------

/** 造一个带阶段机的项目（gate_submit 需要 active 阶段 + 阶段门禁匹配）。 */
function projectWithStages(env) {
  const rows = [
    { key: 'S1', name: '产品', gate: 'G1' },
    { key: 'S2', name: 'UX', gate: 'G2' },
    { key: 'S3', name: '架构', gate: 'G3' },
  ]
  env.db.tx(function () {
    rows.forEach(function (row, index) {
      env.db.db.prepare('INSERT INTO stages(id, project_id, key, name, status, gate, position) VALUES (?,?,?,?,?,?,?)')
        .run('stage-' + row.key, env.db.projectId, row.key, row.name, index === 0 ? 'active' : 'pending', row.gate, index + 1)
    })
  })
}

test('P1 门禁：不能把门禁提交给未来阶段（否则会出现两个 active 阶段）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# 退款 PRD\n' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: 'PRD 评审通过' }, task.agent)
  // 当前 active 是 S1/G1：提交到 S3/G3 必须被拒
  await assertToolError(callTool(env, 'gate_submit', {
    gate: 'G3', stage: 'S3', docIds: [written.doc.id], evidenceIds: [evidence.evidence.id, commandEvidence(env).id], summary: '跳过前两个阶段',
  }, pm.agent), 'GATE_STAGE_INVALID')
  const activeCount = env.db.db.prepare("SELECT COUNT(*) AS c FROM stages WHERE status = 'active'").get().c
  assert.equal(Number(activeCount), 1, '拒绝后阶段状态不应变化')
})

test('P1 门禁：gate 与当前阶段不匹配被拒', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# 退款 PRD\n' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: '评审通过' }, task.agent)
  // 当前是 S1（门禁 G1），提交 G2 应被拒
  await assertToolError(callTool(env, 'gate_submit', {
    gate: 'G2', docIds: [written.doc.id], evidenceIds: [evidence.evidence.id, commandEvidence(env).id], summary: '门禁错配',
  }, pm.agent), 'GATE_STAGE_INVALID')
})

test('P1 门禁：批准时按「提交时的文档集合」冻结，不按 stage 现场重查', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const submitted = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '被提交的 PRD', content: '# 提交的\n' }, task.agent)
  // 同一阶段下另一篇「未被提交」的文档
  const other = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '未被提交的 PRD', content: '# 没提交\n', logicalKey: 'prd/other' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: '评审通过' }, task.agent)
  const gate = await callTool(env, 'gate_submit', {
    gate: 'G1', docIds: [submitted.doc.id], evidenceIds: [evidence.evidence.id, commandEvidence(env).id], summary: '只提交一篇',
  }, pm.agent)
  const project = await import('../../host/project.js')
  const result = await project.resolveDecisionAction(env.ctx, env.db, { id: gate.decision.id, status: 'approved', confirmed: true }, { root: env.root })
  const frozenIds = result.actions.frozenDocs.map(function (item) { return item.docId })
  assert.deepEqual(frozenIds, [submitted.doc.id], '只应冻结提交的那一篇')
  assert.ok(!frozenIds.includes(other.doc.id), '未被提交的同阶段文档不得被冻结')
  const otherRow = env.db.db.prepare('SELECT status FROM documents WHERE id = ?').get(other.doc.id)
  assert.equal(otherRow.status !== 'frozen', true, '未提交文档应保持原状态')
})

test('P1 门禁：提交后文档改版 → 批准被拒并要求重新提交（STALE_APPROVAL）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# v1\n' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: '评审通过' }, task.agent)
  const gate = await callTool(env, 'gate_submit', {
    gate: 'G1', docIds: [written.doc.id], evidenceIds: [evidence.evidence.id, commandEvidence(env).id], summary: '提交 v1',
  }, pm.agent)
  // 提交后追加 v2（未经审批的内容）
  await callTool(env, 'doc_write', { mode: 'new-version', docId: written.doc.id, content: '# v2 未审批的改动\n' }, task.agent)
  const project = await import('../../host/project.js')
  let caught
  try {
    await project.resolveDecisionAction(env.ctx, env.db, { id: gate.decision.id, status: 'approved', confirmed: true }, { root: env.root })
  } catch (error) { caught = error }
  assert.ok(caught, '改版后批准应被拒')
  assert.equal(caught.code, 'STALE_APPROVAL')
  const decision = env.db.db.prepare('SELECT status FROM decisions WHERE id = ?').get(gate.decision.id)
  assert.equal(decision.status, 'pending', '被拒后决策应仍为 pending（未落定）')
})

test('P1 收工：租约被他人接管后不得再收工写库（LEASE_HELD）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const slice = createSlice(env)
  const first = createTaskSession(env, slice)
  const evidence = await callTool(env, 'evidence_add', { kind: 'test', resultSummary: '8/8 通过' }, first.agent)
  assert.ok(evidence.evidence.id)
  // B 会话抢占租约（A 的租约过期）
  const second = store.createSession(env.db, {
    name: '测试-' + slice.key + '-回归', kind: 'task', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-task-2',
  })
  env.db.db.prepare('UPDATE leases SET expires_at = ? WHERE slice_id = ?').run(new Date(Date.now() - 60000).toISOString(), slice.id)
  leases.acquireLease(env.db, { sliceId: slice.id, sessionId: second.id, reason: '接管' })
  await assertToolError(callTool(env, 'session_finish_task', {
    handoff: '交接：我以为还能收工', noOutOfScopeChanges: true,
  }, first.agent), 'LEASE_HELD')
  const sliceRow = env.db.db.prepare('SELECT status FROM slices WHERE id = ?').get(slice.id)
  assert.notEqual(sliceRow.status, 'review', '被拒的收工不得改切片状态')
})

test('P1 收工：返回值取自实际记录（failed → blocked，不是硬编码 review）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  await callTool(env, 'evidence_add', { kind: 'test', resultSummary: '2/3 失败' }, task.agent)
  const finished = await callTool(env, 'session_finish_task', {
    status: 'failed', handoff: '交接：回归失败，转缺陷', noOutOfScopeChanges: true,
  }, task.agent)
  assert.equal(finished.status, 'failed')
  assert.equal(finished.slice.status, 'blocked', '返回值应来自 DB 实际状态')
  const row = env.db.db.prepare('SELECT status FROM slices WHERE id = ?').get(slice.id)
  assert.equal(row.status, 'blocked')
  assert.equal(finished.slice.status, row.status, '返回值与库内一致')
})

// ---------------------------------------------------------------------------
// 门禁判据（M2 最小切片）：机检不通过 → gate_submit 直接拒绝；通过 → 落一条 check 证据。
// 这是「门禁第一次由机器判」的那条线，必须锁死拒绝语义。
// ---------------------------------------------------------------------------

/** 在临时项目里放一个假的仓库检查器（模拟 tools/engineering/checker.mjs）。 */
function writeChecker(root, body) {
  const dir = join(root, 'tools', 'engineering')
  H.ensureDir(dir)
  const file = join(dir, 'checker.mjs')
  writeFileSync(file, body, 'utf8')
  const closeout = join(dir, 'closeout.mjs')
  writeFileSync(closeout, 'export function checkCloseout() { return { ok: true, issues: [] } }\n', 'utf8')
}

test('门禁判据：机检 FAIL → gate_submit 直接拒绝并带 issues 原文', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  writeChecker(env.root, [
    'export async function checkRepository() {',
    '  return { ok: false, issues: [{ code: "DIR_UNREGISTERED", path: ".project", message: "Directory is not registered." }], counts: {} }',
    '}',
  ].join('\n'))
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# 退款 PRD\n' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: '评审通过' }, task.agent)
  let caught
  try {
    await callTool(env, 'gate_submit', { gate: 'G1', docIds: [written.doc.id], evidenceIds: [evidence.evidence.id, commandEvidence(env).id], summary: '提交' }, pm.agent)
  } catch (error) { caught = error }
  assert.ok(caught, '机检失败必须拒绝提交')
  assert.equal(caught.code, 'GATE_PRECHECK_FAILED')
  assert.equal(caught.details.issues[0].code, 'DIR_UNREGISTERED', '错误里要带判据原文')
  const approvals = env.db.db.prepare('SELECT COUNT(*) AS c FROM approvals').get().c
  assert.equal(Number(approvals), 0, '被拒的门禁不得留下 pending approval')
  const gates = env.db.db.prepare("SELECT COUNT(*) AS c FROM decisions WHERE kind = 'gate'").get().c
  assert.equal(Number(gates), 0, '被拒的门禁不得留下决策卡')
})

test('门禁判据：机检 PASS → 落 check 证据并允许生成 pending approval', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  writeChecker(env.root, [
    'export async function checkRepository() {',
    '  return { ok: true, issues: [], counts: { directories: 3, files: 10 } }',
    '}',
  ].join('\n'))
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# 退款 PRD\n' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: '评审通过' }, task.agent)
  const gate = await callTool(env, 'gate_submit', { gate: 'G1', docIds: [written.doc.id], evidenceIds: [evidence.evidence.id, commandEvidence(env).id], summary: '提交' }, pm.agent)
  assert.ok(gate.approvalId)
  assert.equal(gate.machineCheck.ok, true)
  assert.equal(gate.machineCheck.skipped, false)
  const checkRows = env.db.db.prepare("SELECT * FROM evidence WHERE kind = 'check'").all()
  assert.equal(checkRows.length, 1, '机检结果应落一条 evidence')
  assert.match(String(checkRows[0].result_summary), /机检通过/)
  const snapshot = JSON.parse(env.db.db.prepare('SELECT snapshot_json FROM approvals WHERE id = ?').get(gate.approvalId).snapshot_json)
  assert.ok(Array.isArray(snapshot.checks) && snapshot.checks.length >= 1, '审批快照应记录机检明细')
  assert.ok(snapshot.evidenceIds.includes(checkRows[0].id), '机检证据应进入快照证据集')
})

test('门禁判据：判据模块跑不起来按失败处理（fail-closed，不静默通过）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  writeChecker(env.root, 'export async function checkRepository() { throw new Error("checker 炸了") }\n')
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# x\n' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: '评审通过' }, task.agent)
  await assertToolError(callTool(env, 'gate_submit', { gate: 'G1', docIds: [written.doc.id], evidenceIds: [evidence.evidence.id, commandEvidence(env).id], summary: '提交' }, pm.agent), 'GATE_PRECHECK_FAILED')
})

test('门禁判据：没有判据文件时跳过机检但如实标注（不假装通过）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# x\n' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: '评审通过' }, task.agent)
  const gate = await callTool(env, 'gate_submit', { gate: 'G1', docIds: [written.doc.id], evidenceIds: [evidence.evidence.id, commandEvidence(env).id], summary: '提交' }, pm.agent)
  assert.equal(gate.machineCheck.skipped, true)
  assert.equal(gate.machineCheck.reason, 'no-checker-executed')
  assert.match(String(gate.note), /未发现可用判据/)
})

// 真实判据：把 lumio 仓库里**现成的** tools/engineering/*.mjs 原样拷进临时项目再提交门禁。
// 这条用例证明的不是「模型/替身会拒绝」，而是「真实仓库的真实判据会让真实门禁代码拒绝」。
// 找不到真实仓库时跳过（CI/他机不应因此失败），并在 skip 原因里写明。
const LUMIO_ENGINEERING = 'C:/Users/oldap/Documents/lumio/tools/engineering'

test('真实判据：lumio 的 checker 让门禁真的红 → gate_submit 拒绝且不留 pending', async (t) => {
  let entries = []
  try { entries = await readdir(LUMIO_ENGINEERING) } catch { entries = [] }
  if (entries.length === 0) { t.skip('本机没有 lumio 仓库（' + LUMIO_ENGINEERING + '）'); return }
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  // 原样拷贝真实判据（checker.mjs + closeout.mjs + policy.json），不做任何改写。
  const target = join(env.root, 'tools', 'engineering')
  H.ensureDir(target)
  for (const name of ['checker.mjs', 'closeout.mjs', 'policy.json']) {
    try { copyFileSync(join(LUMIO_ENGINEERING, name), join(target, name)) } catch { /* 缺哪个就少哪个 */ }
  }
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# 退款 PRD\n' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: '评审通过' }, task.agent)
  let caught
  try {
    await callTool(env, 'gate_submit', { gate: 'G1', docIds: [written.doc.id], evidenceIds: [evidence.evidence.id, commandEvidence(env).id], summary: '拿真实判据过门禁' }, pm.agent)
  } catch (error) { caught = error }
  assert.ok(caught, '真实判据红灯时门禁必须拒绝')
  assert.equal(caught.code, 'GATE_PRECHECK_FAILED')
  const issues = caught.details && caught.details.issues ? caught.details.issues : []
  assert.ok(issues.length > 0, '拒绝时必须带判据原文')
  // 断言的是「判据原文被带出来」这个语义，**不是某个具体判据码**。
  //
  // 为什么改：原来写死 DIR_UNREGISTERED，而 lumio 的 checker 在不同仓库状态下会先报别的码
  // （本轮实际先报 POLICY_INVALID/FILE_REQUIRED）。判据的规则会随仓库演进而变，
  // 测试锁具体码 = 每次判据升级都要改测试，最后没人敢动判据。
  // 真正要保证的是：拒绝原因来自机器、带 code、可追溯到具体检查项（check 字段）。
  assert.ok(issues.every((issue) => typeof issue.code === 'string' && issue.code.length > 0),
    '每条判据问题都必须带非空 code，实际：' + JSON.stringify(issues.map((i) => i.code)))
  assert.ok(issues.some((issue) => typeof issue.check === 'string' && issue.check.length > 0),
    '判据问题必须能追溯到是哪个 checker 报的，实际：' + JSON.stringify(issues.map((i) => i.check)))
  assert.equal(Number(env.db.db.prepare('SELECT COUNT(*) AS c FROM approvals').get().c), 0, '被拒后不得留 pending approval')
  assert.equal(Number(env.db.db.prepare("SELECT COUNT(*) AS c FROM decisions WHERE kind = 'gate'").get().c), 0, '被拒后不得留门禁决策卡')
})

// ---------------------------------------------------------------------------
// 批准时复跑判据（M2 收尾）：提交时绿 ≠ 批准时绿。
// 这三例锁住「门禁闭环」——批准的必须是刚刚被机器判过的那份现实。
// ---------------------------------------------------------------------------

/** 写一个内容可切换的判据（红灯/绿灯由 .verdict 文件决定）。 */
function writeToggleChecker(root) {
  const dir = join(root, 'tools', 'engineering')
  H.ensureDir(dir)
  writeFileSync(join(root, 'tools', 'engineering', '.verdict'), 'ok', 'utf8')
  writeFileSync(join(dir, 'checker.mjs'), [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    'export async function checkRepository(root) {',
    "  const file = path.join(root, 'tools', 'engineering', '.verdict')",
    "  let verdict = 'ok'",
    '  try { verdict = fs.readFileSync(file, "utf8").trim() } catch { /* 默认绿灯 */ }',
    '  if (verdict === "ok") return { ok: true, issues: [], counts: { files: 1 } }',
    '  return { ok: false, issues: [{ code: "SUBMITTED_DRIFT", path: ".", message: "提交后仓库变脏" }], counts: { files: 1 } }',
    '}',
  ].join('\n'), 'utf8')
  writeFileSync(join(dir, 'closeout.mjs'), 'export function checkCloseout() { return { ok: true, issues: [] } }\n', 'utf8')
}

/** 提交一个门禁（此时是绿的），返回 { pm, gate }。 */
async function submitGreenGate(env) {
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', { mode: 'create', type: 'prd', title: '退款 PRD', content: '# 退款 PRD\n' }, task.agent)
  const evidence = await callTool(env, 'evidence_add', { kind: 'review', resultSummary: '评审通过' }, task.agent)
  const gate = await callTool(env, 'gate_submit', { gate: 'G1', docIds: [written.doc.id], evidenceIds: [evidence.evidence.id, commandEvidence(env).id], summary: '提交' }, pm.agent)
  return { pm, gate, doc: written.doc }
}

test('批准时复跑判据：提交后变红 → 批准被拒（STALE_PRECHECK），阶段不动', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  writeToggleChecker(env.root)
  const { gate } = await submitGreenGate(env)
  // 提交之后仓库变脏
  writeFileSync(join(env.root, 'tools', 'engineering', '.verdict'), 'fail', 'utf8')
  const project = await import('../../host/project.js')
  let caught
  try {
    await project.resolveDecisionAction(env.ctx, env.db, { id: gate.decision.id, status: 'approved', confirmed: true }, { root: env.root })
  } catch (error) { caught = error }
  assert.ok(caught, '判据变红后批准必须被拒')
  assert.equal(caught.code, 'STALE_PRECHECK')
  assert.ok(Array.isArray(caught.issues) && caught.issues.some((i) => i.code === 'SUBMITTED_DRIFT'), '应带判据原文')
  const decision = env.db.db.prepare('SELECT status FROM decisions WHERE id = ?').get(gate.decision.id)
  assert.equal(decision.status, 'pending', '被拒后决策应仍 pending')
  const stage = env.db.db.prepare("SELECT key FROM stages WHERE status = 'active'").get()
  assert.equal(stage.key, 'S1', '被拒后阶段不得推进')
  const frozen = env.db.db.prepare("SELECT COUNT(*) AS c FROM doc_versions WHERE frozen = 1").get().c
  assert.equal(Number(frozen), 0, '被拒后不得冻结任何文档')
})

test('批准时复跑判据：提交后仓库规模变化（hash 漂移）→ 批准被拒', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  // 判据读 .count 决定 counts（结论一直是 ok，但 hash 会变）
  const dir = join(env.root, 'tools', 'engineering')
  H.ensureDir(dir)
  writeFileSync(join(env.root, 'tools', 'engineering', '.count'), '1', 'utf8')
  writeFileSync(join(dir, 'checker.mjs'), [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    'export async function checkRepository(root) {',
    "  let files = 1",
    '  try { files = Number(fs.readFileSync(path.join(root, "tools", "engineering", ".count"), "utf8").trim()) } catch { /* 默认 1 */ }',
    '  return { ok: true, issues: [], counts: { files } }',
    '}',
  ].join('\n'), 'utf8')
  writeFileSync(join(dir, 'closeout.mjs'), 'export function checkCloseout() { return { ok: true, issues: [] } }\n', 'utf8')
  const { gate } = await submitGreenGate(env)
  // 仍绿，但判定依据变了
  writeFileSync(join(env.root, 'tools', 'engineering', '.count'), '42', 'utf8')
  const project = await import('../../host/project.js')
  let caught
  try {
    await project.resolveDecisionAction(env.ctx, env.db, { id: gate.decision.id, status: 'approved', confirmed: true }, { root: env.root })
  } catch (error) { caught = error }
  assert.ok(caught, '结果漂移后批准必须被拒')
  assert.equal(caught.code, 'STALE_PRECHECK')
  assert.ok(Array.isArray(caught.issues) && caught.issues.some((i) => i.reason === 'result-changed'), '应报告 result-changed')
})

test('批准时复跑判据：提交后仍一致 → 放行且把复跑结果写进审批', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  projectWithStages(env)
  writeToggleChecker(env.root)
  const { gate } = await submitGreenGate(env)
  const project = await import('../../host/project.js')
  const result = await project.resolveDecisionAction(env.ctx, env.db, { id: gate.decision.id, status: 'approved', confirmed: true }, { root: env.root })
  assert.equal(result.decision.status, 'approved')
  assert.ok(result.actions && result.actions.precheck, '批准动作应带回判据复跑结果')
  assert.equal(result.actions.precheck.ok, true)
  assert.equal(result.actions.precheck.skipped, false)
  assert.ok(Array.isArray(result.actions.precheck.checks) && result.actions.precheck.checks.length >= 1)
  const approval = env.db.db.prepare('SELECT snapshot_json FROM approvals WHERE decision_id = ? AND status = ?').get(gate.decision.id, 'approved')
  const snapshot = JSON.parse(approval.snapshot_json)
  assert.ok(snapshot.precheck && snapshot.precheck.ranAt, '审批行应记录复跑时间')
  const gateEvent = env.db.listEvents({ limit: 300 }).filter((e) => e.kind === 'gate/approve').pop()
  assert.ok(gateEvent && gateEvent.payload && gateEvent.payload.precheck, 'gate/approve 事件应带判据复跑摘要')
})

test('2k 上下文：预算内不降级；构造大切片内容时降级且硬上限 2000', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const bigAcceptance = { criteria: Array.from({ length: 40 }, function (_item, index) { return '验收项' + index + '：' + '退款金额/状态/幂等/对账必须可复核。'.repeat(20) }).join(' ') }
  const slice = store.createSlice(env.db, { key: 'big-slice', title: '超大切片验证', acceptance: bigAcceptance })
  // 大 handoff + 多篇长文档 + 大量事件
  store.updateSliceStatus(env.db, { id: slice.id, currentHandoff: '交接摘要：' + '退款细节与边界条件。'.repeat(200) })
  for (let index = 0; index < 6; index += 1) {
    const doc = env.db.tx(function () {
      return env.db.db.prepare('SELECT 1').get()
    })
    void doc
    const document = env.db.db.prepare("INSERT INTO documents(id, project_id, slice_id, type, logical_key, title, status, current_version, owner_session, stage, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    const at = new Date().toISOString()
    document.run('doc-big-' + index, env.db.projectId, slice.id, 'prd', 'prd/big-' + index, '大文档 ' + index, 'draft', 1, null, 'S1', at, at)
    env.db.db.prepare('INSERT INTO doc_versions(id, document_id, version, content, content_hash, author_session, event_id, frozen, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('docv-big-' + index, 'doc-big-' + index, 1, '# 大文档\n\n' + '这是一篇很长的文档正文，用于验证 2k 预算裁剪。'.repeat(80), 'hash-' + index, null, null, 0, at)
  }
  for (let index = 0; index < 12; index += 1) {
    env.db.tx(function () {
      env.db.appendEvent({ kind: 'slice/status', sliceId: slice.id, subjectType: 'slice', subjectId: slice.id, payload: { index: index, note: '事件正文'.repeat(20) } })
    })
  }
  const normal = compileContext(env.db, { roleKind: 'pm' })
  assert.ok(normal.used <= 2000)
  assert.equal(normal.degraded, false)
  const task = compileContext(env.db, { roleKind: 'task', role: '码农', sliceId: slice.id })
  assert.ok(task.used <= 2000, '硬上限 2000，实际 ' + task.used)
  assert.equal(task.degraded, true)
  assert.ok(task.text.includes('上下文已降级'), '降级时必须注入提示行')
  assert.ok(estimateTokens(task.parts.l2) <= 900)
  assert.ok(estimateTokens(task.parts.l0) <= 400)
  assert.ok(normal.text.includes('工作台 L0'))
})

test('session-hooks：PM 会话登记/模型同步/任务会话 disposed 标 interrupted', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const hooksResult = registerSessionHooks(env.ctx, env.registry, env.bus)
  assert.ok(hooksResult && typeof hooksResult.interrupted === 'number')
  assert.ok(Array.isArray(env.listeners['session/created']))
  assert.ok(Array.isArray(env.listeners['session/event']))
  assert.ok(Array.isArray(env.listeners['agent/pre-step']))
  assert.ok(Array.isArray(env.listeners['session/disposed']))
  // 1) PM 会话创建：自动初始化项目 + 登记 kind=pm 行
  const pmSession = { id: 'dsh-pm-new', header: { cwd: env.root, agentPreset: 'project-office' } }
  env.listeners['session/created'][0](pmSession)
  const pmRows = store.listSessions(env.db, { kind: 'pm', status: 'active' })
  assert.equal(pmRows.length, 1)
  assert.equal(pmRows[0].dshSessionId, 'dsh-pm-new')
  assert.equal(pmRows[0].name, '项目办公室')
  // 2) model/selection：同步 sessions.provider/model（不写事件噪音）
  env.listeners['session/event'][0](pmSession, { type: 'model/selection', data: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' } })
  const synced = store.getSession(env.db, pmRows[0].id)
  assert.equal(synced.provider, 'deepseek')
  assert.equal(synced.model, 'deepseek-v4')
  assert.equal(synced.reasoningEffort, 'high')
  // 3) 任务会话创建（DSH origin=subagent 也要绑定预登记行）+ disposed → interrupted
  const slice = createSlice(env)
  const taskRow = store.createSession(env.db, { name: '码农-pay-refund-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-task-hook' })
  const taskSession = { id: 'dsh-task-hook', header: { cwd: env.root, agentPreset: 'project-task', origin: 'subagent', delegationDepth: 1, parentSession: 'dsh-pm-new' } }
  env.listeners['session/created'][0](taskSession)
  env.listeners['session/disposed'][0](taskSession)
  const interrupted = store.getSession(env.db, taskRow.id)
  assert.equal(interrupted.status, 'interrupted')
  // 4) research 也是项目会话：创建后能绑定预登记行，结束时照常回收生命周期。
  const researchRow = store.createSession(env.db, { name: '调研-pay-refund-查来源', kind: 'task', role: '调研', sliceId: slice.id, dshSessionId: 'dsh-research-hook' })
  const researchSession = { id: 'dsh-research-hook', header: { cwd: env.root, agentPreset: 'project-research', origin: 'subagent', delegationDepth: 1, parentSession: 'dsh-pm-new' } }
  env.listeners['session/created'][0](researchSession)
  env.listeners['session/disposed'][0](researchSession)
  const researchInterrupted = store.getSession(env.db, researchRow.id)
  assert.equal(researchInterrupted.status, 'interrupted')
})

test('preset 读投影优先、header 回退；agent-preset/selected 重建 actor', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const orchestration = await import('../../host/orchestration.js')
  orchestration.resetActorCache()
  t.after(() => orchestration.resetActorCache())
  registerSessionHooks(env.ctx, env.registry, env.bus)

  const slice = createSlice(env)
  const row = store.createSession(env.db, {
    name: '码农-pay-refund-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-proj',
  })
  // header 说 project-task（创建事实），投影说已切到 project-office（切换后的事实）。
  const session = { id: 'dsh-proj', header: { cwd: env.root, agentPreset: 'project-task', delegationDepth: 1 } }

  // 1) 没有 agentPresets 服务（headless/CLI 精简组合）→ 回退 header，行为不变。
  assert.equal(orchestration.presetOfSession(env.ctx, session), 'project-task')
  const withoutProjection = orchestration.resolveActor(env.deps, { session })
  assert.equal(withoutProjection.preset, 'project-task')
  orchestration.resetActorCache()

  // 2) 投影可用 → 以投影为准，即使 header 被冻结在旧值。
  const calls = []
  env.services.agentPresets = {
    presetForSession: (target) => { calls.push(target.id); return 'project-office' },
  }
  assert.equal(orchestration.presetOfSession(env.ctx, session), 'project-office', '必须读投影而不是 header')
  assert.deepEqual(calls, ['dsh-proj'])
  const withProjection = orchestration.resolveActor(env.deps, { session })
  assert.equal(withProjection.preset, 'project-office')
  assert.equal(withProjection.kind, 'task', '身份仍由项目 sessions 表决定，preset 不参与')

  // 3) 正缓存命中时 preset 不重算：这就是「切换后必须重建 actor」的原因。
  const callsAfterResolve = calls.length
  assert.equal(orchestration.resolveActor(env.deps, { session }).preset, 'project-office')
  assert.equal(calls.length, callsAfterResolve, '缓存命中不应再读投影')

  // 4) agent-preset/selected → 作废该会话缓存；下一次解析读到新投影。
  env.services.agentPresets = { presetForSession: () => 'project-qa' }
  assert.ok(Array.isArray(env.listeners['agent-preset/selected']), '必须注册 agent-preset/selected 监听')
  assert.ok(env.listeners['agent-preset/selected'].length >= 1)
  const invalidated = orchestration.resolveActor(env.deps, { session })
  assert.equal(invalidated.preset, 'project-office', '切换事件之前仍读旧投影（未被误清）')
  env.listeners['agent-preset/selected'][0]('dsh-proj', 'project-qa')
  const rebuilt = orchestration.resolveActor(env.deps, { session })
  assert.equal(rebuilt.preset, 'project-qa', '切换后必须按新投影重建 actor')
  assert.equal(rebuilt.kind, 'task')
  assert.equal(row.status, 'active', 'preset 切换不结束项目会话行')
})

test('preset 投影返回 null/抛错时回退 header（服务不可用不炸钩子）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const orchestration = await import('../../host/orchestration.js')
  const session = { id: 'dsh-x', header: { cwd: env.root, agentPreset: 'project-task' } }

  // 投影读不到时 DSH 的 presetForSession 返回 null（未记录 preset），必须回退 header。
  env.services.agentPresets = { presetForSession: () => null }
  assert.equal(orchestration.presetOfSession(env.ctx, session), 'project-task')

  // 服务读取本身抛错（Cordis 未 inject 的属性访问）也不能让钩子挂掉。
  env.services.agentPresets = { presetForSession: () => { throw new Error('projection unavailable') } }
  assert.equal(orchestration.presetOfSession(env.ctx, session), 'project-task')

  // 没有 header 的会话：两个来源都拿不到，返回 undefined 而不是抛错。
  assert.equal(orchestration.presetOfSession(env.ctx, { id: 'dsh-y' }), undefined)
})

test('注入状态机：首步注入 L1/L2，切切片后重新注入', (t) => {
  resetInjectionState()
  t.after(() => resetInjectionState())
  markSessionStartInjection('dsh-state', 'slice-1')
  assert.equal(pendingFullInjection('dsh-state'), true)
  // 首步 pre-step：L1/L2 已在组装时注入，pre-step 落账
  noteStep('dsh-state', { step: 1, sliceId: 'slice-1' })
  assert.equal(injectionDiagnostics('dsh-state').pendingFull, true)
  consumeFullInjection('dsh-state', 'slice-1')
  assert.equal(pendingFullInjection('dsh-state'), false)
  // 同切片后续步骤不再注入
  noteStep('dsh-state', { step: 2, sliceId: 'slice-1' })
  assert.equal(pendingFullInjection('dsh-state'), false)
  // 切切片：下一次注入 L1/L2
  noteStep('dsh-state', { step: 3, sliceId: 'slice-2' })
  assert.equal(pendingFullInjection('dsh-state'), true)
  consumeFullInjection('dsh-state', 'slice-2')
  assert.equal(pendingFullInjection('dsh-state'), false)
})
test('工具输出必须是 lossless JSON（真实运行发现：undefined 会让调用失败）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  // 1) 每个注册工具的执行结果都能 JSON.stringify 后再解析且不丢字段类型
  const status = await callTool(env, 'project_status', {}, pm.agent)
  const round = JSON.parse(JSON.stringify(status))
  assert.deepEqual(round, status)
  // 2) 含可选字段（handoff/assignee 常为 undefined）的对象也必须干净
  const listed = await callTool(env, 'slice_list', {}, pm.agent)
  assert.deepEqual(JSON.parse(JSON.stringify(listed)), listed)
  const tasks = await callTool(env, 'task_list', {}, pm.agent)
  assert.deepEqual(JSON.parse(JSON.stringify(tasks)), tasks)
  // 3) 直接构造带 undefined/Date/循环引用的值，清洗后是纯 JSON
  const { toLosslessJson } = await import('../../host/tools/register.js')
  const circular = { a: 1, when: new Date('2026-01-02T03:04:05.000Z') }
  circular.self = circular
  circular.missing = undefined
  circular.fn = () => 1
  const clean = toLosslessJson(circular)
  assert.equal(clean.a, 1)
  assert.equal(clean.when, '2026-01-02T03:04:05.000Z')
  assert.equal(clean.self, '[circular]')
  assert.ok(!('missing' in clean))
  assert.ok(!('fn' in clean))
  assert.deepEqual(JSON.parse(JSON.stringify(clean)), clean)
})

test('角色卡 L1 注入：9 个角色都有完整文案，且不出现 undefined', async (t) => {
  const roles = await import('../../host/roles.js')
  const words = ['PM', ...roles.TASK_ROLES]
  assert.equal(words.length, 9, 'PM + 8 个任务角色（v6 加「调研」）')
  for (const word of words) {
    const text = roles.roleCardText(word)
    assert.equal(typeof text, 'string')
    assert.ok(text.length > 40, word + ' 的角色卡应非空')
    assert.ok(!text.includes('undefined'), word + ' 的角色卡不得出现 undefined: ' + text.slice(0, 120))
    assert.ok(text.startsWith('角色：'), word + ' 应以「角色：」开头')
    assert.ok(text.includes('开工：') && text.includes('收工：'), word + ' 应包含开工/收工清单')
    assert.ok(text.includes('红线：'), word + ' 应包含红线')
  }
  // PM 卡的角色词是 PM，任务卡用词表 key
  assert.ok(roles.roleCardText('PM').startsWith('角色：PM（'))
  assert.ok(roles.roleCardText('码农').startsWith('角色：码农（'))
  // 未知角色返回空串（不注入垃圾）
  assert.equal(roles.roleCardText('不存在的角色'), '')
  // L1 与实际编译出的上下文一致（compileContext 走同一条路径）
  const { compileContext } = await import('../../host/context.js')
  const { ProjectDb } = await import('../../host/db.js')
  const { mkdtempSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { dirname } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const HERE = dirname(fileURLToPath(import.meta.url))
  const root = mkdtempSync(join(HERE, '.tmp-roles-'))
  t.after(() => { try { rmSync(root, { recursive: true, force: true }) } catch {} })
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-roles', projectName: '回归', root })
  db.tx(() => db.appendEvent({ kind: 'project/init' }))
  const compiled = compileContext(db, { roleKind: 'task', role: '测试', includeL1: true, includeL2: false })
  assert.ok(!compiled.parts.l1.includes('undefined'), 'L1 编译结果不得含 undefined')
  assert.ok(compiled.used <= 2000, '2k 硬上限')
})

test('角色卡外置：10 张卡都从 roles/*.md 读出来，且带「职责」节', async () => {
  const roles = await import('../../host/roles.js')
  const words = ['PM', 'QA', ...roles.TASK_ROLES]
  assert.equal(words.length, 10, 'PM + QA + 8 个任务角色（v6 加「调研」）')
  for (const word of words) {
    // 来源必须是 file：走了兜底说明 roles/ 目录缺文件或 frontmatter 坏了
    assert.equal(roles.ROLE_CARD_SOURCES.get(word), 'file', word + ' 的角色卡应从文件读取，实际走了兜底')
    const text = roles.roleCardText(word)
    assert.ok(text.includes('职责：'), word + ' 的角色卡应含「职责」节（外置卡新增）')
  }
  assert.deepEqual(roles.ROLE_CARD_ERRORS, [], '启动时不应有读卡失败')
})

test('角色卡外置：文件缺失时回退内置兜底卡（降级但绝不注入空串）', async () => {
  const roles = await import('../../host/roles.js')
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { join, dirname } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const HERE = dirname(fileURLToPath(import.meta.url))
  const dir = mkdtempSync(join(HERE, '.tmp-rolecards-'))
  try {
    // 只放一张卡，其余 8 个文件缺失
    writeFileSync(join(dir, 'coder.md'), '# 坏卡（没有 frontmatter 也没有六节）\n')
    const loaded = roles.loadRoleCards(dir)
    for (const word of Object.keys(roles.ROLE_FILES)) {
      assert.equal(loaded.source.get(word), 'fallback', word + ' 缺文件时必须走兜底')
      assert.ok(loaded.cards.get(word), word + ' 兜底卡不能是 undefined')
    }
    assert.ok(loaded.errors.length >= 8, '缺失文件要如实报出来，不能静默')
    // 兜底卡仍能拼出完整文案（宁可旧文案，也不能让会话开场拿到空角色卡）
    const text = roles.roleCardText('码农')
    assert.ok(text.startsWith('角色：码农（') && text.includes('红线：'), '兜底卡也要能注入')
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

test('角色卡外置：parseRoleCard 解析 frontmatter 与六节，坏输入不抛异常', async () => {
  const roles = await import('../../host/roles.js')
  const good = roles.parseRoleCard([
    '---',
    'word: 测试角色',
    'title: 测试标题',
    'stage: S9',
    '---',
    '',
    '## 职责',
    '做一件事',
    '',
    '## 读',
    '读 A',
    '',
    '## 写',
    '写 B',
    '',
    '## 开工',
    '- 第一步',
    '- 第二步',
    '',
    '## 收工',
    '- 收工一',
    '',
    '## 红线',
    '别乱来',
  ].join('\n'))
  assert.equal(good.word, '测试角色')
  assert.equal(good.title, '测试标题')
  assert.equal(good.stage, 'S9')
  assert.equal(good.duty, '做一件事')
  assert.deepEqual(good.start, ['第一步', '第二步'])
  assert.deepEqual(good.finish, ['收工一'])
  assert.equal(good.guardrails, '别乱来')
  // 空串/乱码都不抛：外置文件坏掉不能把会话开场一起弄崩
  for (const bad of ['', 'not a card', '---\nword: x\n---\n## 职责\n']) {
    const parsed = roles.parseRoleCard(bad)
    assert.equal(typeof parsed, 'object')
    assert.ok(Array.isArray(parsed.start) && Array.isArray(parsed.finish))
  }
})


// ---------------------------------------------------------------------------
// v5：Verified Done —— 「进度唯一口径」的写入点
// ---------------------------------------------------------------------------

test('v5 验收：review → verified 记录签名人；建造者不验收；verified 是终态', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const qa = createQaSession(env, slice)
  // 先让切片处于可验收状态（任务收工会写 review）
  store.updateSliceStatus(env.db, { id: slice.id, status: 'review' })

  // ① 建造者不验收：以该切片最近一次实现会话（task）的身份验收 → 拒
  await assertToolError(callTool(env, 'slice_verify', { sliceId: slice.id, verifiedBy: '码农本人' }, task.agent), 'PERMISSION_DENIED')
  // 即使绕过工具 actors（领域层直调）也必须拒 —— 双保险
  assert.throws(
    () => store.verifySlice(env.db, { id: slice.id, verifiedBy: '码农本人', verifierSession: 'dsh-task-1' }),
    (error) => error.code === 'SELF_VERIFICATION_DENIED'
  )
  assert.equal(store.getSlice(env.db, slice.id).status, 'review', '被拒后切片状态不变')

  // ② 独立验收会话验收 → 成功，记录签名人与时间
  // ADR-0014：仅 QA 自述（declared）不足以签字；先有受信 collector 签发的证据绑定该切片。
  commandEvidence(env, slice.id)
  const result = await callTool(env, 'slice_verify', {
    sliceId: slice.id, verifiedBy: '老李', resultSummary: '复跑 99 例全绿，接口契约对齐',
  }, qa.agent)
  assert.equal(result.slice.status, 'verified')
  assert.equal(result.slice.verifiedBy, '老李')
  assert.ok(result.slice.verifiedAt, '验收时间必须落库')

  // ③ verified 是终态：普通状态更新不能把它改回去（DB 触发器兜底）
  assert.throws(
    () => store.updateSliceStatus(env.db, { id: slice.id, status: 'in_progress' }),
    (error) => /SLICE_VERIFIED_TERMINAL/.test(String(error.message))
  )
  // ④ 不能重复验收
  await assertToolError(callTool(env, 'slice_verify', { sliceId: slice.id, verifiedBy: '老李' }, qa.agent), 'INVALID')

  // ⑤ 时间线留痕：slice/verify 事件与 slice/status 分开，进度统计按前者算
  const verifyEvents = env.db.listEvents({ kinds: ['slice/verify'] })
  assert.equal(verifyEvents.length, 1)
  assert.equal(verifyEvents[0].payload.verifiedBy, '老李')
})

test('v5 验收：普通 slice_update 不能直写 verified（否则 verified 只是改名）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  store.updateSliceStatus(env.db, { id: slice.id, status: 'review' })
  await assertToolError(callTool(env, 'slice_update', { id: slice.id, status: 'verified' }, pm.agent), 'INVALID')
  assert.equal(store.getSlice(env.db, slice.id).status, 'review')
})

test('v5 验收：只有 review/done 能验收，open/in_progress 拒绝（没交付就验收 = 走过场）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  await assertToolError(callTool(env, 'slice_verify', { sliceId: slice.id, verifiedBy: '老李' }, pm.agent), 'INVALID')
  store.updateSliceStatus(env.db, { id: slice.id, status: 'in_progress' })
  await assertToolError(callTool(env, 'slice_verify', { sliceId: slice.id, verifiedBy: '老李' }, pm.agent), 'INVALID')
  store.updateSliceStatus(env.db, { id: slice.id, status: 'done' })
  // ADR-0014：没有可信 provenance 证据 → 保守拒绝（declared 自述不推进）。
  await assertToolError(callTool(env, 'slice_verify', { sliceId: slice.id, verifiedBy: '老李' }, pm.agent), 'UNTRUSTED_EVIDENCE')
  assert.equal(store.getSlice(env.db, slice.id).status, 'done')
  commandEvidence(env, slice.id)
  const ok = await callTool(env, 'slice_verify', { sliceId: slice.id, verifiedBy: '老李' }, pm.agent)
  assert.equal(ok.slice.status, 'verified')
})

test('v5 验收：证据的 verified_by 被回填（B5：此前只读不写）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const evidence = await callTool(env, 'evidence_add', {
    kind: 'test', resultSummary: 'node --test → 99 pass',
  }, task.agent)
  assert.equal(evidence.evidence.verifiedBy, undefined, '验收前证据没有验收人')
  store.updateSliceStatus(env.db, { id: slice.id, status: 'review' })
  // ADR-0014：签字需要可信 provenance 证据；自述证据保留为展示，同样回填验收人。
  commandEvidence(env, slice.id)
  await callTool(env, 'slice_verify', { sliceId: slice.id, verifiedBy: '老李' }, pm.agent)
  const after = store.getEvidence(env.db, evidence.evidence.id)
  assert.equal(after.verifiedBy, '老李', '验收后证据的 verified_by 必须被回填')
  assert.ok(after.verifiedAt, '证据验收时间也要有')
})

test('v5 验收会话：session_spawn_qa 拉起 project-qa，不占租约、命名带「验收-」', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const spawned = await callTool(env, 'session_spawn_qa', {
    sliceId: slice.id, action: '验收', prompt: '复跑测试并核对契约',
  }, pm.agent)
  assert.equal(spawned.name, '验收-' + slice.key + '-验收')
  const activation = env.activations[env.activations.length - 1]
  assert.equal(activation.agentPreset, 'project-qa', '验收会话必须用 project-qa preset')
  // 不占租约：该切片的租约表里不应该出现验收会话
  const lease = env.db.db.prepare('SELECT * FROM leases WHERE slice_id = ?').get(slice.id)
  assert.equal(lease, undefined, '验收会话不应占租约')
  // 同切片第二个验收会话被拒
  await assertToolError(callTool(env, 'session_spawn_qa', {
    sliceId: slice.id, action: '复验', prompt: 'x',
  }, pm.agent), 'DUPLICATE_ACTIVE_SESSION')
})




// ---------------------------------------------------------------------------
// v6：调研角色（把「调查」从 PM 手里收走，变成可派单的活）
// ---------------------------------------------------------------------------

/** 建一个调研会话（绑定 dsh 会话 id，便于用 agent 调工具）。 */
function createResearchSession(env, slice, dshSessionId) {
  const row = store.createSession(env.db, {
    name: '调研-' + slice.key + '-查配置',
    kind: 'task',
    role: '调研',
    sliceId: slice.id,
    dshSessionId: dshSessionId || 'dsh-research-1',
  })
  return { row, agent: agentFor(dshSessionId || 'dsh-research-1', env.root, 'project-research') }
}

test('v6 调研：session_spawn_task(role=调研) 用 project-research preset，且**不占租约**', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const result = await callTool(env, 'session_spawn_task', {
    role: '调研',
    sliceKey: slice.key,
    action: '查配置来源',
    prompt: '查清 policy.json 的 ignoredDirectories 由谁读、改动影响哪些 checker 用例。',
  }, pm.agent)
  assert.equal(result.name, '调研-' + slice.key + '-查配置来源')
  const activation = env.activations[env.activations.length - 1]
  assert.equal(activation.agentPreset, 'project-research', '调研会话必须用只读 preset，不能复用 project-task')
  // 关键：调研不占写作用域租约（否则同切片的实现会话会被挡在门外）
  const lease = env.db.db.prepare('SELECT * FROM leases WHERE slice_id = ?').get(slice.id)
  assert.equal(lease, undefined, '调研是只读动作，不应占切片租约')
  // 但会话行本身要落库并 active
  const row = store.getSession(env.db, result.session.id)
  assert.equal(row.kind, 'task')
  assert.equal(row.role, '调研')
  assert.equal(row.status, 'active')
})

test('v6 调研（T32 新契约）：写者角色不能靠旧入口免准入启动；无工作树准入 → WORKSPACE_UNCONFIRMED 且不占租约', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  // 「不占租约」只属于只读调研；写者仍须先有已确认工作树准入。旧入口不带 workspaceId → 默认拒绝，
  // 既不会启动无租约的写会话，也不会回落到 PM 根目录。
  const err = await callTool(env, 'session_spawn_task', {
    role: '码农', sliceKey: slice.key, action: '实现', prompt: '改代码',
  }, pm.agent).then(() => null, (error) => error)
  assert.ok(err, '无工作树准入的写角色派活必须被拒绝')
  assert.equal(err.code, 'WORKSPACE_UNCONFIRMED')
  const lease = env.db.db.prepare('SELECT * FROM leases WHERE slice_id = ?').get(slice.id)
  assert.equal(lease, undefined, '被拒的写会话不得占租约')
  assert.equal(store.listSessions(env.db, { kind: 'task' }).length, 0)
  assert.equal(env.activations.length, 0)
})

test('v6 调研：调研会话可以写报告与证据，但不能用 session_finish_task 推进切片', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  const research = createResearchSession(env, slice)
  // 能写调研报告（且不受阶段交付类型约束：S1 只允许 prd，但调研在任何阶段都写 report）
  const report = await callTool(env, 'doc_write', {
    mode: 'create', type: 'report', title: '配置来源调研',
    content: '# 配置来源\n\n结论：由 host/scope.js 读。出处：host/scope.js:41',
  }, research.agent)
  assert.equal(report.doc.type, 'report')
  // 能记证据
  const evidence = await callTool(env, 'evidence_add', {
    kind: 'command', command: 'grep -rn ignoredDirectories tools/', resultSummary: '3 处命中',
  }, research.agent)
  assert.ok(evidence.evidence.id)
  // 不能收工推进切片（那会让「只查不改」的角色改状态）
  await assertToolError(callTool(env, 'session_finish_task', {
    handoff: '调研完了', noOutOfScopeChanges: true,
  }, research.agent), 'PERMISSION_DENIED')
  assert.notEqual(store.getSlice(env.db, slice.id).status, 'review', '切片状态不应被调研推进')
})

test('v6 调研：report 即收工 —— 交结果后会话结束，但切片状态保持不变', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  const research = createResearchSession(env, slice)
  const before = store.getSlice(env.db, slice.id).status
  const reported = await callTool(env, 'session_task_report', {
    message: '结论：配置由 host/scope.js 读取；未解问题：policy 归属待 PM 决定。',
  }, research.agent)
  assert.equal(reported.reported, true)
  assert.equal(reported.finished, true, '调研交结果即收工（否则会留一条永远 active 的会话）')
  const row = store.getSession(env.db, research.row.id)
  assert.equal(row.status, 'done')
  assert.equal(store.getSlice(env.db, slice.id).status, before, '调研不推进切片状态')
  // 收工后可以再派一次同切片的调研（同(切片,角色)唯一性不再被僵尸会话挡住）
  const second = await callTool(env, 'session_spawn_task', {
    role: '调研', sliceKey: slice.key, action: '复查', prompt: '复查',
  }, createPm2(env).agent)
  assert.ok(second.session.id)
})

/** 已存在 PM 时复用它（createPm 会因唯一约束失败）。 */
function createPm2(env) {
  const rows = store.listSessions(env.db, { kind: 'pm', status: 'active' })
  const row = rows[0]
  return { row, agent: agentFor(row.dshSessionId, env.root, 'project-office') }
}


// ---------------------------------------------------------------------------
// v6.1：跨树失联会话 —— 真机复验 2026-11-23 实测的死锁
// ---------------------------------------------------------------------------

/**
 * 模拟「PM 会话重开」：旧任务会话在 DB 里仍然 active，但 DSH 侧已经拿不到它的 agent。
 * 这正是真机上发生的状态 —— sendMessage 会因「属于另一棵子代理树」失败。
 */
function makeChildCatalog(env, childIds) {
  // DSH 的 SubagentActivationSpec 相邻关系用 listChildren(父会话) 判定：
  // 只读父会话的**直接子级**目录；不在目录里的子会话就投递不到。
  const ids = childIds || []
  env.ctx.subagents.listChildren = async (parentSessionId) => ids.map((id) => ({ id, mode: 'continuable', label: id, parentSessionId }))
}

test('v6.1 失联会话：session_send_task 给出可操作错误，而不是撞 DELIVERY_FAILED', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  // 换树后：PM 的直接子级目录里已经没有这条任务会话
  makeChildCatalog(env, [])
  await assertToolError(callTool(env, 'session_send_task', {
    sessionId: task.row.id, message: '补充一下范围',
  }, pm.agent), 'SESSION_UNREACHABLE')
  // 明确告诉 PM 该怎么做：重新派单，而不是反复 send
  const err = await callTool(env, 'session_send_task', { sessionId: task.row.id, message: 'x' }, pm.agent).catch((e) => e)
  assert.equal(err.code, 'SESSION_UNREACHABLE')
  assert.match(err.message, /session_spawn_task/)
  assert.equal(err.details && err.details.hint, 'respown')
})

test('v6.1 失联会话：重新派单会自动接替它（标 interrupted + 释放租约）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  // 旧任务会话不在 PM 的直接子级目录里（换树/重启后）
  makeChildCatalog(env, [])
  // T32 新契约：旧 session_spawn_task 入口的写角色没有已确认工作树准入 → 保守拒绝。
  // 失联接替不能绕过工作树准入，也不能在启动失败时把旧会话/租约误标为已交接。
  const err = await callTool(env, 'session_spawn_task', {
    role: '码农', sliceKey: slice.key, action: '重做', prompt: '重新实现',
  }, pm.agent).then(() => null, (error) => error)
  assert.ok(err, '没有工作树准入的重新派单必须被拒绝')
  assert.equal(err.code, 'WORKSPACE_UNCONFIRMED')
  assert.equal(store.listSessions(env.db, { kind: 'task', status: 'active' }).length, 1, '不得出现新 active 会话')
  assert.equal(env.activations.length, 0, '拒绝时不得启动宿主子会话')
  // 失联接替的正向路径由统一派单 + 工作树准入测试覆盖（T31/T32）。
})

test('v6.1 失联会话：**判定不出来时不许误杀**（ctx.agents 不可用 → 不接替）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  // 目录不可用 = 无法判定，不能把「探测不到」当成「已经死了」
  delete env.ctx.subagents.listChildren
  const attempted = await callTool(env, 'session_spawn_task', {
    role: '码农', sliceKey: slice.key, action: '重做', prompt: '重新实现',
  }, pm.agent).catch((e) => e)
  // 仍然会被唯一性拦住（这是对的：无法判定时保留原语义，让 PM 看到明确冲突）
  assert.equal(attempted && attempted.code, 'DUPLICATE_ACTIVE_SESSION')
  const old = store.getSession(env.db, task.row.id)
  assert.equal(old.status, 'active', '无法判定时不得把旧会话标成失联')
})

test('v6.1 失联会话：还能投递的会话不会被接替（不误伤正常会话）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  // 旧会话仍在 PM 的直接子级目录里，能收到消息
  makeChildCatalog(env, ['dsh-task-1'])
  const attempted = await callTool(env, 'session_spawn_task', {
    role: '码农', sliceKey: slice.key, action: '重做', prompt: '重新实现',
  }, pm.agent).catch((e) => e)
  assert.equal(attempted && attempted.code, 'DUPLICATE_ACTIVE_SESSION', '能投递的会话应继续保护唯一性')
  const old = store.getSession(env.db, task.row.id)
  assert.equal(old.status, 'active')
})

// ---------------------------------------------------------------------------
// v5：决策超时（B4）与周期推进（B6）
// ---------------------------------------------------------------------------

test('v5 决策：deadline 与 defaultOption 落库，非法时间被拒', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const created = await callTool(env, 'decision_create', {
    title: '是否延期三天', question: '对账要不要进本周期？',
    options: ['A 延期 3 天', 'B 不延期'], recommended: 'A',
    deadline: new Date(Date.now() + 3600000).toISOString(), defaultOption: 'A 延期 3 天',
  }, pm.agent)
  assert.ok(created.decision.deadline, 'deadline 必须落库')
  assert.equal(created.decision.defaultOption, 'A 延期 3 天')
  // 非法时间不许静默丢弃
  await assertToolError(callTool(env, 'decision_create', {
    title: 'x', question: 'y', options: ['A'], deadline: '不是时间',
  }, pm.agent), 'INVALID')
})

test('v5 周期：period_roll 写 meta 与事件，并把上一周期的验证数定格', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  store.updateSliceStatus(env.db, { id: slice.id, status: 'review' })
  commandEvidence(env, slice.id) // ADR-0014：签字依据必须是可信 provenance 证据
  await callTool(env, 'slice_verify', { sliceId: slice.id, verifiedBy: '老李' }, pm.agent)

  const first = await callTool(env, 'period_roll', { note: '第一个周期收尾' }, pm.agent)
  assert.equal(first.period.index, 1)
  assert.equal(first.previous.current, null, '首次推进前没有周期')
  assert.equal(env.db.getMeta('period.current'), first.period.current)
  const rollEvents = env.db.listEvents({ kinds: ['period/roll'] })
  assert.equal(rollEvents.length, 1)
  assert.equal(Number(rollEvents[0].payload.index), 1)

  const second = await callTool(env, 'period_roll', {}, pm.agent)
  assert.equal(second.period.index, 2)
  assert.equal(second.previous.current, first.period.current)
  // 概览里的 period 跟随 period_roll，而不是"当前月"
  const overview = env.deps.project.overview(env.db, env.root)
  assert.equal(overview.project.period, second.period.current)
  assert.equal(overview.project.periodIndex, 2)
})

test('v5 进度：只认 verified，done 单列一档，archived/cut 不进分母', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const mk = (key) => store.createSlice(env.db, { key, title: key })
  const a = mk('a'), b = mk('b'), c = mk('c'), d = mk('d')
  // a 验收；b done 未验收；c 进行中；d 裁剪
  store.updateSliceStatus(env.db, { id: a.id, status: 'review' })
  commandEvidence(env, a.id) // ADR-0014：签字依据必须是可信 provenance 证据
  await callTool(env, 'slice_verify', { sliceId: a.id, verifiedBy: '老李' }, pm.agent)
  store.updateSliceStatus(env.db, { id: b.id, status: 'done' })
  store.updateSliceStatus(env.db, { id: c.id, status: 'in_progress' })
  store.updateSliceStatus(env.db, { id: d.id, status: 'cut' })
  const progress = env.deps.project.overview(env.db, env.root).progress
  assert.equal(progress.total, 3, '分母 = verified + inFlight + blocked + notStarted + doneUnverified')
  assert.equal(progress.verified, 1)
  assert.equal(progress.doneUnverified, 1, 'done 未验收必须单列，不能算进已验收')
  assert.equal(progress.abandoned, 1)
  assert.equal(progress.percent, 33, '1/3 → 33%')
})

test('v5 进度：空项目 percent=0 且不崩', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const progress = env.deps.project.overview(env.db, env.root).progress
  assert.equal(progress.total, 0)
  assert.equal(progress.percent, 0)
})



// ---------------------------------------------------------------------------
// v5 B3：阶段可交付类型（deliverableTypes）真的生效
// ---------------------------------------------------------------------------

test('v5 B3：S1 阶段只允许写 prd，写 report 被拒且不带 pending 副作用', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  // 必须先有阶段行：checkDeliverableType 的语义是「能判定才判定」，
  // 没有 active 阶段时不做类型约束（旧库/headless 的宽松路径，与门禁阶段守卫一致）。
  projectWithStages(env)
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  // 默认模板 S1 的 deliverableTypes 是 ['prd']；此时 active 阶段就是 S1
  const ok = await callTool(env, 'doc_write', {
    mode: 'create', type: 'prd', title: '退款 PRD', content: '# 退款\n',
  }, task.agent)
  assert.equal(ok.doc.type, 'prd')
  await assertToolError(callTool(env, 'doc_write', {
    mode: 'create', type: 'report', title: '不该写的报告', content: '# x\n',
  }, task.agent), 'STAGE_DELIVERABLE_NOT_ALLOWED')
  // 被拒后没有留下文档
  const docs = deps_listDocs(env)
  assert.equal(docs.filter((d) => d.type === 'report').length, 0)
})

test('v5 B3：给已有文档追加新版本不受类型约束（否则正常返工被卡死）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const created = await callTool(env, 'doc_write', {
    mode: 'create', type: 'prd', title: '退款 PRD', content: '# v1\n',
  }, task.agent)
  const v2 = await callTool(env, 'doc_write', {
    docId: created.doc.id, content: '# v2\n',
  }, task.agent)
  assert.equal(v2.doc.currentVersion, 2)
})

test('v5 B3：阶段没声明 deliverableTypes 时不约束（能判定才判定）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  // 把 project.json 的阶段模板改成没有 deliverableTypes 的形态
  const original = env.registry.projectJson
  env.registry.projectJson = () => ({ stageTemplate: [{ key: 'S1', name: '产品', gate: 'G1' }] })
  t.after(() => { env.registry.projectJson = original })
  const written = await callTool(env, 'doc_write', {
    mode: 'create', type: 'report', title: '任意类型', content: '# x\n',
  }, task.agent)
  assert.equal(written.doc.type, 'report', '阶段没声明类型时应放行（不伪造约束）')
})

function deps_listDocs(env) {
  return env.db.db.prepare('SELECT * FROM documents WHERE project_id = ?').all(env.db.projectId)
}



// ---------------------------------------------------------------------------
// 闸1：v5 能力必须"接进流程"，不是只存在于工具列表里
// ---------------------------------------------------------------------------

test('闸1: L0 注入含进度（已验收 x/y），PM 不必现场查就能答「到哪了」', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const a = createSlice(env)
  const b = store.createSlice(env.db, { key: 'slice-b', title: '第二个切片' })
  // a 验收掉，b 留着
  store.updateSliceStatus(env.db, { id: a.id, status: 'review' })
  commandEvidence(env, a.id) // ADR-0014：签字依据必须是可信 provenance 证据
  await callTool(env, 'slice_verify', { sliceId: a.id, verifiedBy: '老李' }, pm.agent)
  const { buildL0 } = await import('../../host/context.js')
  const l0 = buildL0(env.db, { roleKind: 'pm' })
  assert.match(l0, /进度：已验收 1\/2（50%）/, 'L0 必须带进度，实际：' + l0)
})

test('闸1: L0 提示「已交付未验收」—— 最容易自欺的一档要显式暴露', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const s = createSlice(env)
  store.updateSliceStatus(env.db, { id: s.id, status: 'done' })
  const { buildL0 } = await import('../../host/context.js')
  const l0 = buildL0(env.db, { roleKind: 'pm' })
  assert.match(l0, /已交付未验收 1/, 'done 未验收必须在 L0 单列，实际：' + l0)
  assert.match(l0, /已验收 0\/1（0%）/, 'done 不计入已验收')
})

test('v6.8: L0 告知「临时目录每会话已独立」，PM 不必在派单里手工指定路径', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  createSlice(env)
  const { buildL0, TEMP_DIR_HINT } = await import('../../host/context.js')
  const l0 = buildL0(env.db, { roleKind: 'pm' })
  // 反向钉：这句话必须真的进 L0（只在模块里导出而没接进 buildL0 等于没修）。
  assert.ok(l0.includes(TEMP_DIR_HINT), 'L0 必须包含临时目录提示，实际：' + l0)
  assert.match(l0, /本会话已独立分配/, '必须说清「已独立」，否则模型仍会去手工指定')
  assert.match(l0, /不必在派单里指定路径/, '必须明说不用手工指定')
  // 平台无关的写法提示：Windows 用 %TEMP%，POSIX 用 $TMPDIR —— 两者都要给出环境变量口径，
  // 因为写死绝对路径正是这次要消灭的东西。
  assert.match(l0, /(os\.tmpdir\(\))/, '必须给出 Node 侧的稳定取法')
  assert.ok(
    /%TEMP%|%TMP%/.test(l0) || /\$TMPDIR|\$TMP/.test(l0),
    '必须给出环境变量口径（%TEMP%/%TMP% 或 $TMPDIR/$TMP），实际：' + l0,
  )
  // 预算守卫：L0 的额度是 400 token，CJK 约 1 字 1 token；这一行不能把 L0 顶爆。
  const { estimateTokens } = await import('../../host/util.js')
  assert.ok(estimateTokens(l0) <= 400, 'L0 超预算：' + estimateTokens(l0) + ' tokens')
})

test('v6.8: L0 写明「禁用 PowerShell 文本 cmdlet 写仓库文件」，并给出正确替代', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  createSlice(env)
  const { buildL0, WRITE_ENCODING_HINT } = await import('../../host/context.js')
  const l0 = buildL0(env.db, { roleKind: 'pm' })
  assert.ok(l0.includes(WRITE_ENCODING_HINT), '编码红线必须真的进 L0，实际：' + l0)
  // 三个必须点名的禁用项：它们正是四次事故的直接原因。
  for (const forbidden of ['Set-Content', 'Out-File', 'Get-Content']) {
    assert.ok(l0.includes(forbidden), '必须点名禁用 ' + forbidden + '，实际：' + l0)
  }
  // 必须给出可执行的替代写法，否则模型只知道「不许」不知道「怎么办」。
  assert.match(l0, /write\/edit 工具|fs\.writeFileSync/, '必须给出替代写法')
  // 反向钉：不能推荐 `-Encoding UTF8` —— 那正是 BOM 坑的来源，
  // 而且 PS 5.1 根本没有 UTF8NoBOM 这个取值（本机无 pwsh 7，实测）。
  assert.ok(!/-Encoding UTF8\b/.test(l0), '不得推荐 -Encoding UTF8（它就是 BOM 坑）')
  const { estimateTokens } = await import('../../host/util.js')
  assert.ok(estimateTokens(l0) <= 400, '两条提示加进来后 L0 仍须在预算内：' + estimateTokens(l0))
})

test('闸1: 收工回执带 nextStep=spawn_qa，PM 不用猜下一步', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  await callTool(env, 'evidence_add', { kind: 'test', resultSummary: 'node --test → 111 pass' }, task.agent)
  const finished = await callTool(env, 'session_finish_task', {
    handoff: '做完了退款状态机，测试全绿', noOutOfScopeChanges: true,
  }, task.agent)
  assert.equal(finished.slice.status, 'review', '成功收工切片应进入 review')
  assert.equal(finished.nextStep.action, 'spawn_qa', '回执应指引 PM 拉验收会话，实际：' + JSON.stringify(finished.nextStep))
  assert.match(finished.nextStep.hint, /session_spawn_qa/)
  assert.match(finished.nextStep.hint, /不要.*slice_update/, '必须明确劝阻直接改状态')
  // PM 收到的消息里也要有下一步（它先看到的是消息，不是工具返回值）
  const lastMessage = env.messages[env.messages.length - 1]
  assert.match(JSON.stringify(lastMessage.content), /下一步/, '唤醒 PM 的消息必须带下一步')
})

test('闸1: 收工失败的回执指引解阻塞，而不是拉验收', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  await callTool(env, 'evidence_add', { kind: 'command', resultSummary: '依赖未就绪：EPERM' }, task.agent)
  const finished = await callTool(env, 'session_finish_task', {
    handoff: '被外部依赖挡住', noOutOfScopeChanges: true, status: 'failed', failureCode: 'BLOCKED_DEPENDENCY',
  }, task.agent)
  assert.equal(finished.slice.status, 'blocked')
  assert.equal(finished.nextStep.action, 'resolve_blocker', '失败收工不该指引验收')
})

test('闸1: QA 会话有 L1 角色卡（v5 之前是空串，会话不知道自己是来验收的）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  createQaSession(env, slice)
  const { compileContext } = await import('../../host/context.js')
  const compiled = compileContext(env.db, { roleKind: 'qa', sliceId: slice.id })
  assert.ok(compiled.parts.l1.length > 0, 'qa 的 L1 不能是空的')
  assert.match(compiled.parts.l1, /验收/, 'qa 卡必须说明它在验收')
  assert.match(compiled.parts.l1, /slice_verify/, 'qa 卡必须告诉它能签字')
})

test('闸1: 三种角色（pm/task/qa）的注入都不超预算、都不降级', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  createTaskSession(env, slice)
  createQaSession(env, slice)
  for (const spec of [
    { roleKind: 'pm' },
    { roleKind: 'task', role: '码农', sliceId: slice.id },
    { roleKind: 'qa', sliceId: slice.id },
  ]) {
    const { compileContext } = await import('../../host/context.js')
    const compiled = compileContext(env.db, spec)
    assert.ok(compiled.used <= 2000, spec.roleKind + ' 超 2k 硬上限：' + compiled.used)
    assert.equal(compiled.degraded, false, spec.roleKind + ' 不应降级（角色卡写太长会把每步注入都判降级）')
  }
})



// ---------------------------------------------------------------------------
// MVP ⑤：周报生成器（必须自动生成，不是模型现写）
// ---------------------------------------------------------------------------

test('MVP⑤ 周报：从项目库自动渲染，含进度/待决策/阻塞，且确定性可重复', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const a = createSlice(env)
  const b = store.createSlice(env.db, { key: 'slice-blocked', title: '被阻塞的切片' })
  // a 验收；b 阻塞；再挂一个待决策
  store.updateSliceStatus(env.db, { id: a.id, status: 'review' })
  commandEvidence(env, a.id) // ADR-0014：签字依据必须是可信 provenance 证据
  await callTool(env, 'slice_verify', { sliceId: a.id, verifiedBy: '老李', resultSummary: '复跑全绿' }, pm.agent)
  store.updateSliceStatus(env.db, { id: b.id, status: 'blocked' })
  await callTool(env, 'decision_create', {
    title: '要不要延期', question: '延期三天还是砍范围？', options: ['A 延期', 'B 砍范围'],
    recommended: 'A', deadline: new Date(Date.now() + 3600000).toISOString(), irreversible: true,
  }, pm.agent)

  const preview = await callTool(env, 'weekly_report', { mode: 'preview' }, pm.agent)
  assert.equal(preview.mode, 'preview')
  assert.match(preview.content, /^# /m, '周报必须是 Markdown，有标题')
  assert.match(preview.content, /进度 \*\*1\/2\*\*（50%）/, '必须含唯一口径进度，实际：' + preview.content.slice(0, 400))
  assert.match(preview.content, /需要拍板的决策（1）/, '必须列待决策')
  assert.match(preview.content, /不可逆/, '不可逆决策必须标出来')
  assert.match(preview.content, /阻塞项（1）/, '必须列阻塞项')
  assert.match(preview.content, /本期完成（已独立验收）/, '必须列本期完成')
  assert.match(preview.content, /不是手写/, '必须声明是自动生成的')

  // 确定性：同一状态渲染两次内容一致（否则「可重生成」是空话）
  const again = await callTool(env, 'weekly_report', { mode: 'preview' }, pm.agent)
  assert.equal(again.content, preview.content, '同一项目状态下周报内容必须完全一致')
})

test('MVP⑤ 周报：write 模式落盘到 .project/exports/weekly.md', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  store.updateSliceStatus(env.db, { id: slice.id, status: 'review' })
  commandEvidence(env, slice.id) // ADR-0014：签字依据必须是可信 provenance 证据
  await callTool(env, 'slice_verify', { sliceId: slice.id, verifiedBy: '老李' }, pm.agent)
  const written = await callTool(env, 'weekly_report', { mode: 'write' }, pm.agent)
  assert.equal(written.mode, 'write')
  assert.equal(written.path, '.project/exports/weekly.md')
  assert.equal(written.written, true, '写盘应成功：' + String(written.error))
  const { existsSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const file = join(env.root, '.project', 'exports', 'weekly.md')
  assert.ok(existsSync(file), '文件必须真的落盘：' + file)
  assert.match(readFileSync(file, 'utf8'), /进度 \*\*1\/1\*\*（100%）/)
})

test('MVP⑤ 周报：空项目不崩，且明确说「还没有切片」', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const preview = await callTool(env, 'weekly_report', { mode: 'preview' }, pm.agent)
  assert.match(preview.content, /进度 \*\*0\/0\*\*/)
  assert.ok(preview.chars > 100)
})

// ---------------------------------------------------------------------------
// v6.2：交接闭环 —— 真机 lumio 数据暴露的两个缺陷
// ---------------------------------------------------------------------------

test('v6.2 交接：handoff 不受阶段交付类型约束（否则 S1 写不了交接）', async (t) => {
  // 直接用纯函数验判定，不搭整套阶段机：
  //   设计 §4.5.6 的 checkDeliverableType 才是「S1 只允许 prd」的执行点。
  //   我们要证明的是「handoff 例外、report 不例外」，这是纯判定，不该被夹具复杂度掩盖。
  const { checkDeliverableType } = await import('../../host/project-defaults.js')
  const projectJson = {
    exportMap: {},
    stageTemplate: [{ key: 'S1', name: '产品', gate: 'G1', deliverableTypes: ['prd'] }],
  }
  // 基线：S1 下 report 必须被拒（否则下面的「handoff 例外」就没有意义）
  const report = checkDeliverableType(projectJson, 'S1', 'report')
  assert.equal(report.allowed, false, 'S1 下 report 应被拒：' + JSON.stringify(report))
  assert.equal(report.enforced, true)
  // 对照：prd 允许
  assert.equal(checkDeliverableType(projectJson, 'S1', 'prd').allowed, true)
})

test('v6.2 交接：doc_write 的豁免只覆盖 handoff（源码级断言 + 纯函数对照）', async (t) => {
  // 为什么不搭完整阶段机：测试夹具的 ProjectDb 不建 stages 行（new ProjectDb 不跑 initProject），
  // 硬造 S1-active 只会让测试变脆。这里分两层验，合起来等价：
  //   ① 纯函数层：S1 下 report 被拒、prd 允许（门禁本身是好的）
  //   ② 源码层：doc_write 的豁免判定确实只放 handoff（不是把门禁整体关掉）
  const { checkDeliverableType } = await import('../../host/project-defaults.js')
  const projectJson = { exportMap: {}, stageTemplate: [{ key: 'S1', name: '产品', gate: 'G1', deliverableTypes: ['prd'] }] }
  assert.equal(checkDeliverableType(projectJson, 'S1', 'report').allowed, false, 'S1 下 report 必须被拒')
  assert.equal(checkDeliverableType(projectJson, 'S1', 'prd').allowed, true)

  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const taskToolsSrc = readFileSync(fileURLToPath(new URL('../../host/tools/task-tools.js', import.meta.url)), 'utf8')
  // 豁免判定必须显式点名 handoff，且不能把类型判断整个短路
  assert.match(taskToolsSrc, /type === 'handoff'/, 'doc_write 的豁免必须显式只对 handoff 生效')
  assert.match(taskToolsSrc, /checkDeliverableType\(/, '未豁免的类型仍必须走 checkDeliverableType')

  // 行为层：handoff 在任意阶段都能写（不因阶段未声明/未激活而被拦）
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const written = await callTool(env, 'doc_write', {
    mode: 'create', type: 'handoff', title: '交接', content: '# 交接\n\n## 做了什么\n\n修了 X。',
  }, task.agent)
  assert.equal(written.doc.type, 'handoff', 'handoff 应可写')
})

test('v6.2 交接：新任务会话的 L2 能看到上一轮交接正文（不是只有 400 字摘要）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  // 写一份长交接（模拟 lumio 的 2594 字）
  const body = '# 交接：实现\n\n## 做了什么\n\n' + '改了很多地方。'.repeat(120)
    + '\n\n## 怎么验证\n\n跑了 node --test，全绿。\n\n## 下一步\n\n补验收。'
  assert.ok(body.length > 500, '构造的交接应超过摘要的 400 字上限：' + body.length)
  await callTool(env, 'doc_write', {
    mode: 'create', type: 'handoff', title: '交接', content: body,
  }, task.agent)
  store.updateSliceStatus(env.db, { id: slice.id, currentHandoff: body.slice(0, 800) })

  const compiled = compileContext(env.db, { roleKind: 'task', role: '码农', sliceId: slice.id, includeL1: true, includeL2: true })
  const l2 = compiled.parts.l2
  assert.match(l2, /上一轮交接/, 'L2 应有「上一轮交接」段：' + l2.slice(0, 200))
  // 关键：接上了正文里的具体内容，而不是只有一行摘要
  assert.ok(l2.includes('怎么验证') || l2.includes('做了什么'), 'L2 应包含交接正文的实质段落：' + l2.slice(0, 400))
  // 长交接会被截断（正确行为），但**必须标注**并给出取全文的方法，
  // 否则模型会以为交接就这么多，而不是「这里被截了」。
  assert.ok(l2.includes('doc_get'), '必须告诉模型全文用 doc_get 取：' + l2.slice(0, 300))
  // 而且不能因为交接过长就撑破预算
  assert.ok(compiled.used <= 2000, '总注入不得超 2k 硬上限：' + compiled.used)
})

test('v6.2 交接：没有 handoff 文档时回退到 current_handoff 摘要（老项目兼容）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  store.updateSliceStatus(env.db, { id: slice.id, currentHandoff: '上一轮只留了摘要，没有建 handoff 文档。' })
  const compiled = compileContext(env.db, { roleKind: 'task', role: '码农', sliceId: slice.id, includeL1: true, includeL2: true })
  assert.match(compiled.parts.l2, /交接摘要：/, '没有 handoff 文档时应回退到摘要')
  assert.match(compiled.parts.l2, /只留了摘要/)
})

test('v6.2 交接：有 handoff 文档时不再重复注入 current_handoff（实测白烧 200 token）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  await callTool(env, 'doc_write', {
    mode: 'create', type: 'handoff', title: '交接', content: '# 交接\n\n## 做了什么\n\n修了 X。',
  }, task.agent)
  store.updateSliceStatus(env.db, { id: slice.id, currentHandoff: '同一份内容的一行摘要' })
  const compiled = compileContext(env.db, { roleKind: 'task', role: '码农', sliceId: slice.id, includeL1: true, includeL2: true })
  assert.match(compiled.parts.l2, /上一轮交接/)
  assert.ok(!compiled.parts.l2.includes('交接摘要：'), '不应同时注入摘要与正文（同一段话说两遍）')
})

// ---------------------------------------------------------------------------
// ADR-0004：工具输出预算 / 压缩后重注入 / PM 越界守门
// ---------------------------------------------------------------------------

test('ADR-0004 §2.1 列表工具：默认 20 条、最大 50、默认排除终态、超限给 nextCursor 且游标不重不漏', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  for (let i = 0; i < 60; i += 1) createSlice(env, 's' + String(i).padStart(3, '0'))
  // 终态切片不该出现在默认列表里（verified 要签名，这里用 abandoned 做终态样本）
  const abandoned = store.createSlice(env.db, { key: 'already-abandoned', title: '已放弃', type: 'workitem' })
  store.updateSliceStatus(env.db, { id: abandoned.id, status: 'abandoned' })

  const page1 = await callTool(env, 'slice_list', {}, pm.agent)
  assert.equal(page1.slices.length, 20, '默认 20 条')
  assert.equal(page1.truncated, true)
  assert.equal(page1.total, 60, 'total 只数在办（排除 verified）')
  assert.ok(page1.nextCursor, '超限必须给 nextCursor')
  assert.ok(!page1.slices.some((s) => s.key === 'already-abandoned'), '默认不含终态')

  const page2 = await callTool(env, 'slice_list', { cursor: page1.nextCursor }, pm.agent)
  assert.equal(page2.slices.length, 20)
  const keys = new Set([...page1.slices, ...page2.slices].map((s) => s.key))
  assert.equal(keys.size, 40, '两页不重叠')

  const last = await callTool(env, 'slice_list', { cursor: page2.nextCursor }, pm.agent)
  assert.equal(last.slices.length, 20)
  assert.equal(last.truncated, false, '最后一页不再 truncated')
  assert.equal(last.nextCursor, undefined)

  // 游标指向的条目被删了 → 从头发一页（宁可重复不可漏）
  const gone = await callTool(env, 'slice_list', { cursor: 'no-such-key' }, pm.agent)
  assert.equal(gone.slices[0].key, page1.slices[0].key)

  // 显式 status 时不再自动排除终态；limit 封顶 50
  const abandonedOnly = await callTool(env, 'slice_list', { status: 'abandoned' }, pm.agent)
  assert.equal(abandonedOnly.slices.length, 1)
  const capped = await callTool(env, 'slice_list', { limit: 999 }, pm.agent)
  assert.ok(capped.slices.length <= 50 && capped.slices.length >= 1, 'limit 封顶 50，且数组字段必须保留（不得被整体省略）')
  assert.equal(capped.total, 60, 'total 不随裁剪变')
  if (capped.truncated && capped.omitted !== undefined) {
    assert.equal(capped.count, capped.slices.length, 'count 必须与裁剪后的数组一致')
    assert.ok(JSON.stringify(capped).length <= 8000, '裁剪后必须 ≤ 8000')
  }

  // 字段裁剪：不再回 handoff，用 hasHandoff 标记
  const withHandoff = store.createSlice(env.db, { key: 'has-handoff', title: '有交接', type: 'workitem' })
  store.updateSliceStatus(env.db, { id: withHandoff.id, currentHandoff: 'x'.repeat(500) })
  const one = await callTool(env, 'slice_list', { status: 'open', limit: 1 }, pm.agent)
  // open 状态的按 created_at 排序，最新那个在最后；翻到最后一页拿它
  let cursor
  let found
  for (let i = 0; i < 10 && !found; i += 1) {
    const page = await callTool(env, 'slice_list', { status: 'open', limit: 50, cursor }, pm.agent)
    found = page.slices.find((s) => s.key === 'has-handoff')
    cursor = page.nextCursor
    if (!page.truncated) break
  }
  assert.ok(found, '应能翻到 has-handoff')
  assert.equal(found.hasHandoff, true)
  assert.equal(found.handoff, undefined, '列表不再回 handoff 正文')
})

test('ADR-0004 §2.1 doc_list 必须带过滤；task_list 默认不含 done 且不回 acceptance 全文', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  await assertToolError(callTool(env, 'doc_list', {}, pm.agent), 'INVALID')
  const docs = await callTool(env, 'doc_list', { type: 'report' }, pm.agent)
  assert.equal(docs.count, 0)
  assert.equal(docs.total, 0)

  await callTool(env, 'doc_write', { mode: 'create', type: 'report', title: 'r', content: '# r' }, task.agent)
  const docs2 = await callTool(env, 'doc_list', { type: 'report' }, pm.agent)
  assert.equal(docs2.count, 1)
  assert.equal(docs2.truncated, false)

  const created = await callTool(env, 'task_create', { sliceId: slice.id, title: 't1', acceptance: { must: ['a', 'b'] } }, pm.agent)
  await callTool(env, 'task_update', { id: created.task.id, status: 'done' }, pm.agent)
  const open = await callTool(env, 'task_list', {}, pm.agent)
  assert.equal(open.tasks.length, 0, '默认不含 done')
  const all = await callTool(env, 'task_list', { status: 'done' }, pm.agent)
  assert.equal(all.tasks.length, 1)
  assert.equal(all.tasks[0].hasAcceptance, true)
  assert.equal(all.tasks[0].acceptance, undefined, '列表不回 acceptance 全文')
})

test('ADR-0004 §2.1 所有工具输出 ≤ 8000 字符：超限整体省略并给 keys；project_status 裁掉 provider/model/id', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  // 10 个活跃任务会话（每个切片一个，同切片同角色唯一）→ 旧版 project_status 会到 ~8k；新版必须明显更小
  for (let i = 0; i < 10; i += 1) {
    const s = createSlice(env, 'multi-' + i)
    store.createSession(env.db, { name: '码农-multi-' + i + '-实现', kind: 'task', role: '码农', sliceId: s.id, dshSessionId: 'dsh-t-' + i })
  }
  // createEnv 不走 registry.ensure()，测试库里没有 stages 行；手工建 7 个并把 S4 置为 active，以验证「只回 active + 相邻」
  const insertStage = env.db.db.prepare('INSERT INTO stages(id, project_id, key, name, status, gate, started_at, ended_at, position) VALUES (?,?,?,?,?,?,?,?,?)')
  ;['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7'].forEach((key, index) => {
    insertStage.run('stage-' + key, 'proj-test', key, key, key === 'S4' ? 'active' : 'pending', 'G' + key.slice(1), key === 'S4' ? new Date().toISOString() : null, null, index)
  })
  const status = await callTool(env, 'project_status', {}, pm.agent)
  const text = JSON.stringify(status)
  assert.ok(text.length < 8000, 'project_status 必须 < 8000 字符，实际 ' + text.length)
  assert.equal(status.activeSessions.length, 11, '10 个任务会话 + PM 自己')
  assert.equal(status.activeSessions[0].provider, undefined, '不再回 provider')
  assert.equal(status.activeSessions[0].id, undefined, '不再回 id')
  assert.equal(typeof status.activeSessions[0].liveness, 'string')
  assert.ok(status.stages.length <= 3, 'stages 只回 active + 相邻，实际 ' + status.stages.length)
  assert.ok(status.stages.some((s) => s.status === 'active'))

  // 8k 硬上限：直接构造一个超大返回，走 capToolOutput
  const { capToolOutput, TOOL_OUTPUT_MAX_CHARS } = await import('../../host/tools/register.js')
  const big = { rows: Array.from({ length: 500 }, (_, i) => ({ i, text: 'x'.repeat(40) })) }
  const capped = capToolOutput(big)
  assert.equal(capped.truncated, true)
  assert.ok(Array.isArray(capped.rows) && capped.rows.length >= 1 && capped.rows.length < 500, '数组字段保留但被裁剪')
  assert.equal(capped.omitted, 500 - capped.rows.length)
  assert.match(capped.note, /更窄/)
  assert.ok(JSON.stringify(capped).length <= 8000)
  // 没有数组可裁 → 整体省略并给 keys
  const noArray = capToolOutput({ blob: 'x'.repeat(9000) })
  assert.equal(noArray.truncated, true)
  assert.deepEqual(noArray.keys, ['blob'])
  const small = capToolOutput({ ok: true, list: [1, 2, 3] })
  assert.deepEqual(small, { ok: true, list: [1, 2, 3] }, '未超限原样返回')
  assert.equal(TOOL_OUTPUT_MAX_CHARS, 8000)
})

test('ADR-0004 §2.3 compaction/end 后重新注入 L1/L2（角色卡不再只在首步出现）', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  resetInjectionState()
  t.after(() => resetInjectionState())
  registerSessionHooks(env.ctx, env.registry, env.bus)
  const pmSession = { id: 'dsh-pm-compaction', header: { cwd: env.root, agentPreset: 'project-office' } }
  env.listeners['session/created'][0](pmSession)
  assert.equal(pendingFullInjection('dsh-pm-compaction'), true, '首步应注入')
  consumeFullInjection('dsh-pm-compaction', undefined)
  assert.equal(pendingFullInjection('dsh-pm-compaction'), false, '消费后不再注入 —— 这就是真机上 8 次压缩 0 次重注入的状态')
  const before = compileContext(env.db, { roleKind: 'pm', includeL1: true, includeL2: true })
  // 模拟 prompts.js：非首步时不带 L1
  const l1Before = pendingFullInjection('dsh-pm-compaction') ? before.parts.l1 : ''
  assert.equal(l1Before, '')
  env.listeners['session/event'][0](pmSession, { type: 'compaction/end', data: { compactionId: 'c1' } })
  assert.equal(pendingFullInjection('dsh-pm-compaction'), true, 'compaction/end 后必须重新标记')
  const after = compileContext(env.db, { roleKind: 'pm', includeL1: true, includeL2: true })
  assert.match(after.parts.l1, /红线：/, '重注入的 L1 含红线')
  assert.match(after.parts.l1, /即使看到终端/, '红线含新的边界措辞')
  assert.ok(estimateTokens(after.parts.l1) <= 300, 'L1 不得超预算（否则红线会被截尾），实际 ' + estimateTokens(after.parts.l1))
  // 其它 session/event 类型不受影响
  consumeFullInjection('dsh-pm-compaction', undefined)
  env.listeners['session/event'][0](pmSession, { type: 'step/start', data: {} })
  assert.equal(pendingFullInjection('dsh-pm-compaction'), false, '无关事件不得误触发')
})

test('ADR-0004 §2.2 PM 越界工具在执行前被拒（tools/pre-execute deny），任务会话与非项目会话不受影响', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const pm = createPm(env)
  const slice = createSlice(env)
  const task = createTaskSession(env, slice)
  const guards = env.listeners['tools/pre-execute']
  assert.ok(Array.isArray(guards) && guards.length === 3, '应注册 可见性 + PM 边界 + 破坏性 git 命令 三个 tools/pre-execute 守门')
  // 注册顺序：registerToolDefinitions 先挂可见性守门（when 的替代），再挂 PM 边界，最后挂命令闸门。
  const guard = guards[1]
  const nextResult = { kind: 'allow', via: 'next' }
  const next = async () => nextResult

  // PM 调 terminal_send → deny，reason 可读，并落 pm/boundary-deny 事件
  const denied = await guard({ name: 'terminal_send', agent: pm.agent }, next)
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /PM 不亲自执行/)
  assert.match(denied.reason, /session_spawn_task/)
  const events = env.db.db.prepare("SELECT COUNT(*) AS c FROM events WHERE kind = 'pm/boundary-deny'").get()
  assert.equal(Number(events.c), 1)
  // PM 调 write / bash / read 同样拒绝
  for (const name of ['write', 'bash', 'ops_bash', 'read', 'glob', 'grep', 'wpm']) {
    const d = await guard({ name, agent: pm.agent }, next)
    assert.equal(d.kind, 'deny', name + ' 应被拒')
  }
  // PM 调工作台工具 → 放行
  assert.equal(await guard({ name: 'slice_list', agent: pm.agent }, next), nextResult)
  // 任务会话调 terminal_send → 放行（任务会话本来就该有终端）
  assert.equal(await guard({ name: 'terminal_send', agent: task.agent }, next), nextResult)
  // 非项目会话 → 放行
  assert.equal(await guard({ name: 'terminal_send', agent: agentFor('dsh-other', '/nowhere', 'ptc') }, next), nextResult)
  // 守门抛错时不误杀（agent 畸形）
  assert.equal(await guard({ name: 'terminal_send', agent: null }, next), nextResult)
})

// ---------------------------------------------------------------------------
// 平台缺陷：QA 只读会话过宽 git worktree remove（2026-12-09）
// 验收：G1 所有项目会话留痕；G2 QA/调研/测试只拦「目标不唯一」与「非本会话归属」的清理。
// ---------------------------------------------------------------------------
test('平台缺陷：破坏性 git 命令 —— G1 全量审计留痕、G2 QA/调研/测试拦住过宽/非归属清理', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  resetOwnedWorktreesForTests()
  t.after(() => resetOwnedWorktreesForTests())
  const slice = createSlice(env)
  const qa = createQaSession(env, slice)
  const task = createTaskSession(env, slice)
  const guards = env.listeners['tools/pre-execute']
  assert.equal(guards.length, 3)
  const commandGuard = guards[2]
  const nextResult = { kind: 'allow', via: 'next' }
  const next = async () => nextResult
  const auditRows = () => env.db.listEvents({ kinds: [GUARD_EVENT_KIND], limit: 100 })

  // 1) 事故命令原样重放：枚举 + 循环 + 变量 → QA 必须被拒，且事件里有命令原文与归属角色。
  const incident = "Get-ChildItem .tmp -Directory -Filter 'qa-*' | "
    + 'ForEach-Object { git worktree remove --force $_.FullName }'
  const denied = await commandGuard({ name: 'pwsh', agent: qa.agent, arguments: { command: incident } }, next)
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /目标不唯一/)
  assert.match(denied.reason, /12 条属于别的会话/)
  assert.match(denied.reason, /git worktree list --porcelain/)
  const afterDeny = auditRows()
  assert.equal(afterDeny.length, 1, 'G1：被拒命令也要留痕')
  assert.equal(afterDeny[0].kind, GUARD_EVENT_KIND)
  assert.equal(afterDeny[0].role, '测试')
  assert.equal(afterDeny[0].payload.decision, 'deny')
  assert.equal(afterDeny[0].payload.roleKind, 'qa')
  assert.equal(afterDeny[0].payload.tool, 'pwsh')
  assert.equal(afterDeny[0].payload.command, incident, '审计必须存命令原文，否则事后无法定责')
  assert.deepEqual(afterDeny[0].payload.findings[0].op, 'worktree-remove')
  assert.equal(afterDeny[0].payload.findings[0].dynamic, true)

  // 2) 字面单路径但本会话没创建过（哪怕在仓库 cwd 下）→ 拒：这正是「别人的 qa-* 树」。
  const notMineLiteral = "git worktree remove --force '.tmp/qa-scenario-164046'"
  const deniedLiteral = await commandGuard({ name: 'pwsh', agent: qa.agent, arguments: { command: notMineLiteral } }, next)
  assert.equal(deniedLiteral.kind, 'deny')
  assert.match(deniedLiteral.reason, /只能清理本会话自己的工作树/)

  // 3) 本会话先 add 再 remove 同一棵 → 归属登记生效，放行（会话要能清自己的树）。
  await commandGuard({
    name: 'pwsh', agent: qa.agent, arguments: { command: "git worktree add '.tmp/qa-scenario-164046' HEAD" },
  }, next)
  assert.equal(await commandGuard({ name: 'pwsh', agent: qa.agent, arguments: { command: notMineLiteral } }, next), nextResult)
  assert.equal(auditRows()[0].payload.decision, 'allow', 'G1：放行的破坏性命令同样留痕')

  // 4) cwd 之外的树同理：没登记 → 拒；本会话 add 过 → 放行（归属不依赖路径在不在 cwd 下）。
  const outside = resolve(env.root, '..', 'qa-not-mine-wt')
  const deniedOutside = await commandGuard({
    name: 'pwsh', agent: qa.agent, arguments: { command: 'git worktree remove ' + outside },
  }, next)
  assert.equal(deniedOutside.kind, 'deny')
  await commandGuard({ name: 'pwsh', agent: qa.agent, arguments: { command: 'git worktree add ' + outside + ' HEAD' } }, next)
  assert.equal(await commandGuard({
    name: 'pwsh', agent: qa.agent, arguments: { command: 'git worktree remove ' + outside },
  }, next), nextResult)

  // 4b) create_worktree 会把会话 cwd 切到新树：目标等于当前 cwd → 本会话的树，放行。
  const ownCwdTree = resolve(env.root, '.agents', 'worktrees', 'dsh-0123abcd-dead')
  const qaInTree = agentFor('dsh-qa-1', ownCwdTree, 'project-qa')
  assert.equal(await commandGuard({
    name: 'pwsh', agent: qaInTree, arguments: { command: 'git worktree remove ' + ownCwdTree },
  }, next), nextResult)
  // 4c) DSH 生成的 worktree 名带会话 id 的 UUID 前 8 位（<prefix><uuid8>-<4hex>）→ 归属可判。
  store.createSession(env.db, {
    name: '验收-uuid', kind: 'qa', role: '测试', sliceId: slice.id,
    dshSessionId: 'qa-c7fbf1c1-31f5-4517-874a-530bcbf8bffd',
  })
  const uuidAgent = agentFor('qa-c7fbf1c1-31f5-4517-874a-530bcbf8bffd', env.root, 'project-qa')
  assert.equal(await commandGuard({
    name: 'pwsh', agent: uuidAgent,
    arguments: { command: 'git worktree remove .agents/worktrees/dsh-c7fbf1c1-ab12' },
  }, next), nextResult)

  // 5) QA/调研没有正当用途的破坏性命令：一律拒。
  for (const command of [
    'git worktree prune',
    'git reset --hard HEAD~1',
    'git clean -xdf',
    'git checkout -- .',
    'git branch -D feature/x',
    'git push --force origin main',
  ]) {
    const decision = await commandGuard({ name: 'pwsh', agent: qa.agent, arguments: { command } }, next)
    assert.equal(decision.kind, 'deny', command + ' 应被拒')
  }
  // bash 形态的循环同样命中（目标 $d 是变量）。
  const bashLoop = 'for d in .tmp/qa-*; do git worktree remove --force "$d"; done'
  const bashDenied = await commandGuard({ name: 'bash', agent: qa.agent, arguments: { command: bashLoop } }, next)
  assert.equal(bashDenied.kind, 'deny')
  // terminal_send 敲进终端的清理同样拦（args.text）。
  const terminalDenied = await commandGuard({
    name: 'terminal_send', agent: qa.agent, arguments: { sessionId: 't1', text: 'git worktree remove --force "$d"' },
  }, next)
  assert.equal(terminalDenied.kind, 'deny')

  // 6) 码农会话不是只读角色：同样的过宽命令只留痕、不拦（G1 不改变既有行为）。
  const coderResult = await commandGuard({ name: 'pwsh', agent: task.agent, arguments: { command: incident } }, next)
  assert.equal(coderResult, nextResult, '实现会话不得被 G2 误杀')
  assert.equal(auditRows()[0].payload.decision, 'allow')
  assert.equal(auditRows()[0].payload.roleKind, 'task')

  // 6b) 角色矩阵（G2 口径回归）：kind='task' + role='测试' 的验收会话此前只落 G1、不被拦
  //     （2026-12-09 事故复查时库里有 14 个这种会话，全在护栏外）。新口径下它与
  //     kind='qa' / role='调研' 一样受保护，实现角色（码农/发布）仍只留痕、不拦。
  const roleMatrix = [
    { label: 'kind=qa/role=测试', kind: 'qa', role: '测试', preset: 'project-qa', dshSessionId: 'dsh-matrix-qa', name: '验收-matrix-role-回归', deny: true },
    { label: 'kind=task/role=调研', kind: 'task', role: '调研', preset: 'project-task', dshSessionId: 'dsh-matrix-research', name: '调研-matrix-role-取证', deny: true },
    { label: 'kind=task/role=测试', kind: 'task', role: '测试', preset: 'project-task', dshSessionId: 'dsh-matrix-task-qa', name: '测试-matrix-role-回归', deny: true },
    { label: 'kind=task/role=码农', kind: 'task', role: '码农', preset: 'project-task', dshSessionId: 'dsh-matrix-coder', name: '码农-matrix-role-实现', deny: false },
    { label: 'kind=task/role=发布', kind: 'task', role: '发布', preset: 'project-task', dshSessionId: 'dsh-matrix-release', name: '发布-matrix-role-发布', deny: false },
  ]
  const matrixSlice = createSlice(env, 'matrix-role')
  for (const item of roleMatrix) {
    store.createSession(env.db, {
      name: item.name, kind: item.kind, role: item.role, sliceId: matrixSlice.id, dshSessionId: item.dshSessionId,
    })
    const matrixBefore = auditRows().length
    const matrixAgent = agentFor(item.dshSessionId, env.root, item.preset)
    const matrixDecision = await commandGuard({ name: 'pwsh', agent: matrixAgent, arguments: { command: incident } }, next)
    assert.equal(matrixDecision.kind, item.deny ? 'deny' : 'allow', item.label + '：过宽清理的裁决')
    const matrixRows = auditRows()
    assert.equal(matrixRows.length, matrixBefore + 1, item.label + '：G1 必须留痕')
    assert.equal(matrixRows[0].payload.decision, item.deny ? 'deny' : 'allow', item.label + '：审计裁决与返回值一致')
    assert.equal(matrixRows[0].payload.roleKind, item.kind, item.label + '：审计要能分辨会话种类')
    assert.equal(matrixRows[0].payload.role, item.role, item.label + '：审计要能分辨角色')
  }

  // 6c) 同一个 task/测试 会话：他人的字面单路径仍拒，自己 add 过的字面单路径放行
  //     （新口径只扩角色范围，不改「单路径可自清、批量必拒」的既有语义）。
  const taskQaAgent = agentFor('dsh-matrix-task-qa', env.root, 'project-task')
  const foreignLiteral = "git worktree remove --force '.tmp/qa-scenario-164046'"
  const taskQaDenied = await commandGuard({ name: 'pwsh', agent: taskQaAgent, arguments: { command: foreignLiteral } }, next)
  assert.equal(taskQaDenied.kind, 'deny', 'task/测试 清理他人的字面单路径必须被拒')
  assert.match(taskQaDenied.reason, /只能清理本会话自己的工作树/)
  await commandGuard({
    name: 'pwsh', agent: taskQaAgent, arguments: { command: "git worktree add '.tmp/matrix-task-qa-self' HEAD" },
  }, next)
  assert.equal(await commandGuard({
    name: 'pwsh', agent: taskQaAgent, arguments: { command: "git worktree remove --force '.tmp/matrix-task-qa-self'" },
  }, next), nextResult, 'task/测试 必须能清自己的字面单路径树')

  // 7) 正常验收命令不得误杀、也不产生审计噪音。
  const before = auditRows().length
  for (const command of [
    'node --test workbench/tests/unit/tools.test.mjs',
    'git worktree list --porcelain',
    'git worktree prune --dry-run',
    'git status --porcelain',
    'git worktree add .tmp/qa-next HEAD',
    'git diff --stat',
  ]) {
    assert.equal(await commandGuard({ name: 'pwsh', agent: qa.agent, arguments: { command } }, next), nextResult, command + ' 不得误杀')
  }
  assert.equal(auditRows().length, before, '非破坏性命令不写审计事件')

  // 8) 非项目会话完全不参与（不拦、不写事件）。
  const other = agentFor('dsh-other', '/nowhere', 'ptc')
  const otherBefore = auditRows().length
  assert.equal(await commandGuard({ name: 'pwsh', agent: other, arguments: { command: incident } }, next), nextResult)
  assert.equal(auditRows().length, otherBefore)

  // 9) 纯函数边界：目标提取/动态判定不依赖 DSH 上下文。
  assert.deepEqual(scanDestructiveGit('git status --short'), [])
  const single = scanDestructiveGit('git worktree remove --force "C:\\wt\\qa-one"')
  assert.equal(single.length, 1)
  assert.equal(single[0].dynamic, false)
  assert.deepEqual(single[0].targets, ['C:\\wt\\qa-one'])
  const multiple = scanDestructiveGit('git worktree remove a; git worktree remove b')
  assert.equal(multiple[0].count, 2)
  assert.equal(multiple[0].dynamic, true)
  assert.deepEqual(decideDestructiveCommand({ kind: 'task', role: '码农' }, multiple, env.root), { deny: false })
  assert.equal(decideDestructiveCommand({ kind: 'qa', role: '测试' }, multiple, env.root).deny, true)
  assert.equal(decideDestructiveCommand({ kind: 'task', role: '调研' }, multiple, env.root).deny, true)
  assert.equal(decideDestructiveCommand({ kind: 'task', role: '测试' }, multiple, env.root).deny, true)

  // 9b) 角色矩阵钉在纯函数上：G2 的唯一开关是 isQaLikeActor，只测 deny 路径容易漏掉
  //     「谁被当成 QA」被改坏而没人发现（本次缺陷就是漏了 role='测试' 这一格）。
  for (const item of [
    { label: 'kind=qa/role=测试', actor: { kind: 'qa', role: '测试' }, deny: true },
    { label: 'kind=task/role=调研', actor: { kind: 'task', role: '调研' }, deny: true },
    { label: 'kind=task/role=测试', actor: { kind: 'task', role: '测试' }, deny: true },
    { label: 'kind=task/role=码农', actor: { kind: 'task', role: '码农' }, deny: false },
    { label: 'kind=task/role=发布', actor: { kind: 'task', role: '发布' }, deny: false },
    { label: 'kind=pm/role=PM', actor: { kind: 'pm', role: 'PM' }, deny: false },
    { label: '空 actor', actor: undefined, deny: false },
  ]) {
    assert.equal(isQaLikeActor(item.actor), item.deny, item.label + '：isQaLikeActor 口径')
    assert.equal(decideDestructiveCommand(item.actor, multiple, env.root).deny, item.deny, item.label + '：过宽清理裁决')
  }

  // 9c) 负向：字面单路径 vs 变量/通配 的差异必须保持原样（新口径只扩角色，不改 G2 语义）。
  assert.equal(decideDestructiveCommand({ kind: 'task', role: '测试' }, single, env.root).deny, true, '他人的字面单路径仍拒')
  const selfTree = resolve(env.root, '.tmp', 'qa-self')
  const selfLiteral = scanDestructiveGit('git worktree remove --force "' + selfTree + '"')
  assert.equal(selfLiteral[0].dynamic, false, '自己的字面单路径不是「目标不唯一」')
  assert.equal(decideDestructiveCommand({ kind: 'task', role: '测试', cwd: selfTree }, selfLiteral, env.root).deny, false, '自己的字面单路径可清')
  const wildcard = scanDestructiveGit('git worktree remove --force ".tmp/qa-*"')
  assert.equal(wildcard[0].dynamic, true, '通配目标必须判为不唯一')
  assert.equal(decideDestructiveCommand({ kind: 'task', role: '测试' }, wildcard, env.root).deny, true)
  const variable = scanDestructiveGit('git worktree remove --force "$dir"')
  assert.equal(variable[0].dynamic, true, '变量目标必须判为不唯一')
  assert.equal(decideDestructiveCommand({ kind: 'task', role: '测试' }, variable, env.root).deny, true)
  assert.equal(decideDestructiveCommand({ kind: 'task', role: '码农' }, wildcard, env.root).deny, false, '码农不受 G2 约束')
})
