// ADR-0017/T27：共享容量真正参与统一派单。显式配置账本时，启动前预留推理池；饱和时零派单意图/零宿主启动；
// 会话收工后结算 attempt 并释放槽，排队请求才可启动。未配置账本的普通路径由其余回归覆盖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as leases from '../../host/leases.js'
import * as projectApi from '../../host/project.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { executeUnifiedDispatch, dispatchPayloadHash } from '../../host/unified-dispatch.js'
import { spawnTaskSession } from '../../host/orchestration.js'
import { registerRestrictedToolSurface, restrictedSurfaceStatus } from '../../host/tools/restricted-surface.js'
import { getWorkspaceBinding } from '../../application/workspace-admission.js'
import { createDispatchGitRepo } from '../fixtures/dispatch-git-sandbox.mjs'
import { createCapacityService } from '../../application/capacity-service.js'
import { resetLeases } from '../../workspaces/lease.js'
import { capacityRequestIdFor, registerCapacityServiceForDb, resetCapacityBridgeForTests } from '../../host/capacity-bridge.js'
import { sessionSpawnTask, sessionSpawnQa, sessionSendTask } from '../../host/tools/pm-tools.js'
import { resetWakeDispatcher } from '../../host/wake-adapters.js'
import { addIntent, cancelIntent, getIntent } from '../../application/intent-service.js'

function setup() {
  const repo = createDispatchGitRepo('wb-adr17-dispatch-')
  const db = new ProjectDb(join(repo.base, 'project', 'project.db'), { projectId: 'p-cap-dispatch', projectName: 'cap', root: join(repo.base, 'project') })
  const pm = projectApi.bindPmSession(db, { dshSessionId: 'dsh-pm-cap' })
  const plane = controlPlaneFor(db)
  const starts = []
  const ctx = { logger: { warn() {}, info() {} }, subagents: { startActivation: async (spec) => { starts.push(spec); return { id: spec.childId, status: 'running', cwd: spec.cwd } } } }
  const deps = { ctx, store, leases, project: projectApi, registry: { open: () => db, rootForWorkspace: () => ({ root: repo.root, workspaceId: 'ws' }) } }
  const actor = { kind: 'pm', db, root: repo.root, cwd: repo.root, dshSessionId: pm.dshSessionId, rootInfo: { root: repo.root }, session: pm, botId: 'pm:' + db.projectId }
  plane.registerBot({ id: 'coder-a', displayName: 'A', capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] })
  plane.registerBot({ id: 'coder-b', displayName: 'B', capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] })
  const unit = plane.createUnit({ title: '容量方向' })
  const wi1 = plane.createWorkItem({ deliveryUnitId: unit.id, title: '任务一' })
  const wi2 = plane.createWorkItem({ deliveryUnitId: unit.id, title: '任务二' })
  const capacity = createCapacityService({ dbPath: join(repo.base, 'control', 'capacity.db'), clock: () => Date.parse('2026-12-20T10:00:00Z') })
  capacity.configurePool({ poolId: 'inference', kind: 'concurrency', capacity: 1 })
  const run = (workItemId, requestKey, extra = {}) => executeUnifiedDispatch({ ctx, deps, actor, parentAgent: { session: { id: pm.dshSessionId } }, capacityService: capacity, input: { source: 'pm-tool', requestKey, mode: 'auto', workItemId, risk: 'quick', action: '实现', brief: 'b', ...extra } })
  return { repo, db, plane, starts, capacity, wi1, wi2, run, actor, ctx, deps, cleanup() { try { capacity.close() } catch { /* */ } resetCapacityBridgeForTests(db); resetLeases(); try { db.close() } catch { /* */ } repo.cleanup() } }
}

test('T27 统一派单接共享容量：第二请求饱和零意图/零启动；首个收工结算后排队请求才可启动', async () => {
  resetWakeDispatcher()
  const env = setup()
  try {
    const first = await env.run(env.wi1.id, 'cap-order-1')
    assert.equal(env.starts.length, 1)
    assert.equal(first.request.result.capacity.requestId, capacityRequestIdFor(env.db, 'cap-order-1'))
    assert.ok(first.request.result.capacity.attemptId)
    assert.equal(env.capacity.poolReport('inference').usage.used, 1)

    let err
    try { await env.run(env.wi2.id, 'cap-order-2') } catch (error) { err = error }
    assert.ok(err, '池满时第二派单必须被容量门拒绝/排队')
    assert.equal(err.code, 'CAPACITY_WAIT_REQUIRED', String(err.message) + ' ' + JSON.stringify(err.details || {}))
    assert.equal(env.starts.length, 1, '不得启动第二个宿主会话')
    assert.equal(env.db.db.prepare("SELECT COUNT(*) n FROM bot_dispatch_requests WHERE request_key='cap-order-2'").get().n, 0, '排队前不得写第二派单意图')
    const queuedId = capacityRequestIdFor(env.db, 'cap-order-2')
    assert.equal(env.capacity.requestDetail(queuedId).state, 'queued')
    assert.equal(env.capacity.requestDetail(queuedId).waitReason, 'pool_saturated')
    // 第二工作项也没有被容量拒绝前的步骤留下 Assignment/Run 占用。
    assert.equal(env.plane.repos.assignments.listRuns().filter((r) => r.workItemId === env.wi2.id).length, 0)

    // 首个会话正常收工：run-lifecycle 事务提交后应结算 attempt 并释放共享槽（未知实际用量保持 unknown 计账）。
    store.endSession(env.db, { id: first.session.id, status: 'done' })
    const done1 = env.capacity.requestDetail(capacityRequestIdFor(env.db, 'cap-order-1'))
    assert.equal(done1.state, 'completed')
    assert.equal(done1.attempts.length, 1)
    assert.equal(done1.attempts[0].state, 'settled')
    assert.equal(done1.usage.unknownAttempts, 1, '未接入供应商真实用量时必须记 unknown，不能伪造成 0')
    assert.equal(env.capacity.poolReport('inference').usage.used <= 1, true)
    assert.equal(done1.usage.unknownAttempts, 1)

    const second = await env.run(env.wi2.id, 'cap-order-2')
    assert.equal(env.starts.length, 2, '前一占用结算释放后，同键排队请求才可启动')
    assert.equal(second.request.result.capacity.requestId, queuedId)
    assert.equal(env.capacity.requestDetail(queuedId).ownerEpoch, second.request.result.capacity.ownerEpoch)
    assert.equal(env.capacity.poolReport('inference').usage.used, 1, '第二请求真正持有唯一并发槽')
    assert.equal(env.capacity.requestDetail(queuedId).attempts.filter((a) => a.state === 'in_flight').length, 1)
    store.endSession(env.db, { id: second.session.id, status: 'done' })
    assert.equal(env.capacity.requestDetail(queuedId).state, 'completed')
  } finally { env.cleanup() }
})

test('T32 受限写显式开关在真实探针发现 cua_run_code 后 fail-closed：零宿主启动，默认仍 project-task', async () => {
  resetWakeDispatcher()
  const env = setup()
  try {
    await assert.rejects(env.run(env.wi1.id, 'restricted-opt-in-1', { restrictedWrite: true }), (error) => error && error.code === 'RESTRICTED_WRITE_UNAVAILABLE')
    assert.equal(env.starts.length, 0, '不得以 project-task-restricted 名义启动仍含 cua_run_code 的会话')
    const plain = await env.run(env.wi2.id, 'restricted-default-2')
    assert.equal(env.starts.length, 1)
    assert.equal(env.starts[0].agentPreset, 'project-task', '未启用项目不静默改变工具面')
    store.endSession(env.db, { id: plain.session.id, status: 'done' })
  } finally { env.cleanup() }
})

test('T32/R14 项目 execution.restrictedWrite=1 在 legacy 与直接 spawn 路径也不静默退回普通 Worker：零会话/租约/启动', async () => {
  resetWakeDispatcher()
  const env = setup()
  try {
    env.db.setMeta('execution.restrictedWrite', '1')
    const count = (table) => env.db.db.prepare('SELECT COUNT(*) n FROM ' + table).get().n
    const before = { sessions: count('sessions'), leases: count('leases'), starts: env.starts.length }
    await assert.rejects(env.run(env.wi1.id, 'restricted-meta-unified-1'), (error) => error && error.code === 'RESTRICTED_WRITE_UNAVAILABLE')
    assert.throws(() => env.plane.dispatchTask({ workItemId: env.wi1.id, deliveryUnitId: 'du-any', action: '实现' }),
      (error) => error && error.code === 'RESTRICTED_WRITE_UNAVAILABLE' && error.details.reason === 'RESTRICTED_TOOL_SURFACE_NOT_CONFIRMED')
    await assert.rejects(spawnTaskSession({}, {}, { actor: env.actor, role: '码农', slice: { id: 's-any', key: 'any' }, action: '实现', brief: 'x', restrictedWrite: true }),
      (error) => error && error.code === 'RESTRICTED_WRITE_UNAVAILABLE' && error.details && error.details.preHostStart === true)
    assert.equal(env.starts.length, before.starts, '任何受限请求都不得触发 startActivation')
    assert.equal(count('sessions'), before.sessions, '前置拒绝不得先落一条失败 session')
    assert.equal(count('leases'), before.leases, '前置拒绝不得先占切片租约')
    assert.equal(env.db.db.prepare("SELECT COUNT(*) n FROM bot_dispatch_requests").get().n, 0, '前置拒绝不得写派单意图')
  } finally { env.cleanup() }
})

test('T32/R15 候选：正式限制层与 guard 已注册时，受限项目 meta=1 经 executeUnifiedDispatch 启动受限 preset；收工自动释放 workspace（离线 fake host）', async () => {
  resetWakeDispatcher()
  const env = setup(); let surface
  try {
    // Arm only the runtime-attested pieces the real plugin installs. The fake startActivation still
    // records the exact spec; this does not claim real DSH host acceptance.
    env.ctx.tools = { guard(fn) { return () => { /* removed */ } } }
    env.ctx.on = () => () => {}
    env.ctx.agents = { list: () => [] }
    surface = registerRestrictedToolSurface(env.ctx, env.deps)
    assert.equal(restrictedSurfaceStatus(env.ctx).guardInstalled, true)
    env.db.setMeta('execution.restrictedWrite', '1')
    const res = await env.run(env.wi1.id, 'restricted-formal-ready-1')
    assert.equal(env.starts.length, 1)
    assert.equal(env.starts[0].agentPreset, 'project-task-restricted', '受限项目 meta=1 必须由统一派单选正式受限 preset，而不是普通 project-task')
    assert.ok(env.starts[0].cwd && env.starts[0].cwd.includes('worktree'), '必须把准入 worktree 的实际 cwd 传给 startActivation')
    const sessionRow = store.getSession(env.db, res.session.id)
    assert.equal(sessionRow.status, 'active')
    assert.equal(sessionRow.context.workspaceReleasePolicy, 'on-session-end')
    assert.ok(sessionRow.context.workspaceId)
    const binding = getWorkspaceBinding(env.db, sessionRow.context.workspaceId)
    assert.equal(binding.status, 'confirmed')
    assert.equal(res.request.status, 'succeeded')
    assert.ok(res.run && res.run.id)
    const ended = store.endSession(env.db, { id: res.session.id, status: 'done' })
    assert.equal(ended.workspaceSettlement?.ok, true)
    assert.equal(ended.workspaceSettlement?.status, 'released')
    assert.equal(getWorkspaceBinding(env.db, sessionRow.context.workspaceId).status, 'released', '正式收工后 workspace 绑定必须 released，而非停在 confirmed')
  } finally { try { surface?.dispose() } catch { /* */ } env.cleanup() }
})

test('T32/R14 候选：宿主 guard 未安装时统一派单受限请求仍在容量/意图/工作树/宿主前失败，不退回普通 preset', async () => {
  resetWakeDispatcher()
  const env = setup(); let surface
  try {
    env.ctx.tools = {} // guard API unavailable
    env.ctx.on = () => () => {}
    env.ctx.agents = { list: () => [] }
    surface = registerRestrictedToolSurface(env.ctx, env.deps)
    assert.equal(restrictedSurfaceStatus(env.ctx).guardInstalled, false)
    env.db.setMeta('execution.restrictedWrite', '1')
    await assert.rejects(env.run(env.wi1.id, 'restricted-formal-unavailable-1'), (error) => error && error.code === 'RESTRICTED_WRITE_UNAVAILABLE' && error.details?.reason === 'RESTRICTED_TOOL_SURFACE_NOT_CONFIRMED' && error.details?.surfaceReason === 'RESTRICTED_GUARD_UNAVAILABLE')
    assert.equal(env.starts.length, 0, '能力不可用不得调用任何宿主 startActivation')
    assert.equal(env.db.db.prepare("SELECT COUNT(*) n FROM bot_dispatch_requests").get().n, 0, '不得写派单意图')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM workspace_bindings').get().n, 0, '不得先申请工作树或租约')
  } finally { try { surface?.dispose() } catch { /* */ } env.cleanup() }
})

test('T27 容量账本启用时旧 PM 工具 session_spawn_task/session_spawn_qa/session_send_task 失败关闭：零会话/租约/宿主副作用', async () => {
  resetWakeDispatcher()
  const env = setup()
  try {
    registerCapacityServiceForDb(env.db, env.capacity)
    const count = (table) => env.db.db.prepare('SELECT COUNT(*) n FROM ' + table).get().n
    const before = { sessions: count('sessions'), leases: count('leases'), starts: env.starts.length }
    const check = (path) => (error) => error && error.code === 'LEGACY_PATH_UNSUPPORTED_WITH_CAPACITY' && error.details?.path === path && error.details?.reason === 'CAPACITY_REQUIRES_UNIFIED_DISPATCH'
    await assert.rejects(sessionSpawnTask.execute({ role: '码农', action: '实现', prompt: 'hi' }, {}, env.actor, env.deps, env.ctx), check('legacy-session_spawn_task'))
    await assert.rejects(sessionSpawnQa.execute({ action: '验收', prompt: 'hi' }, {}, env.actor, env.deps, env.ctx), check('legacy-session_spawn_qa'))
    await assert.rejects(sessionSendTask.execute({ message: '继续' }, {}, env.actor, env.deps, env.ctx), check('session_send_task'))
    assert.equal(env.starts.length, before.starts, '不得触发 startActivation')
    assert.equal(count('sessions'), before.sessions, '不得先建 session')
    assert.equal(count('leases'), before.leases, '不得先占租约')
  } finally { resetCapacityBridgeForTests(env.db); env.cleanup() }
})

test('T27 旧非 unified dispatchTask 在容量账本启用时失败关闭：不绕过预留/结算，零 Run/Assignment/Lease 副作用', () => {
  const root = mkdtempSync(join(tmpdir(), 'adr17-legacy-cap-'))
  let svc, db
  try {
    svc = createCapacityService({ dbPath: join(root, 'control', 'capacity.db') })
    svc.configurePool({ poolId: 'inference', kind: 'concurrency', capacity: 1 })
    db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'p-legacy-cap', projectName: 'legacy-cap', root })
    const plane = controlPlaneFor(db, { capacityService: svc })
    const before = { runs: db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, asg: db.db.prepare('SELECT COUNT(*) n FROM assignments').get().n }
    assert.throws(() => plane.dispatchTask({ workItemId: 'wi-x', deliveryUnitId: 'du-x', action: '实现' }), (error) => error && error.code === 'LEGACY_PATH_UNSUPPORTED_WITH_CAPACITY' && error.details.reason === 'CAPACITY_REQUIRES_UNIFIED_DISPATCH')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, before.runs)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, before.asg)
    assert.equal(svc.report().queued.length, 0, '拒绝发生在任何容量预留/排队之前，不留下无主请求')
    assert.equal(svc.report().pools[0].usage.used, 0)
    assert.equal(db.getMeta('scheduler.mode') !== 'unified', true)
  } finally {
    resetCapacityBridgeForTests(db); resetLeases()
    try { svc.close() } catch { /* */ }
    try { db.close() } catch { /* */ }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* */ }
  }
})

test('T14/T17 派单绑定 intent revision：自动 v1 覆盖完整派单事实；显式绑定须匹配；取消/过期 revision 写前拒绝零宿主启动', async () => {
  resetWakeDispatcher()
  const env = setup()
  try {
    const richInput = {
      brief: 'T14-FULL-INTENT-BRIEF-SECRET', acceptance: 'unit tests 通过',
      grantedPaths: ['src/**'], dependencies: [{ intentId: 'i-1', revision: 1 }],
      exitCriteria: [{ id: 'AC1', text: '测试通过' }], constraints: { noForcePush: true },
      criteriaRevision: 'crit-v1', targetRef: 'refs/heads/wanted-by-caller',
    }
    const auto = await env.run(env.wi1.id, 'intent-auto-1', richInput)
    const bound = auto.request.result.intent
    assert.ok(bound && bound.intentId && bound.revision === 1)
    assert.equal(bound.criteriaRevision, 'crit-v1')
    assert.match(bound.requestDigest, /^[0-9a-f]{64}$/)
    const intentDoc = getIntent(env.db, bound.intentId)
    const rev = intentDoc.revisions[0]
    assert.equal(rev.botId, auto.chosen.botId)
    assert.equal(intentDoc.workItemId, env.wi1.id)
    assert.equal(rev.directionId, env.wi1.id)
    assert.equal(rev.targetRef, 'refs/heads/wanted-by-caller', '调用方显式 targetRef 必须原样绑定进意图')
    assert.notEqual(rev.targetRef, auto.chosen.botId, '不能把 chosenBot 冒充 ref')
    assert.equal(rev.targetRef, rev.scope.boundRequest.targetRef)
    assert.equal(rev.criteriaRevision, 'crit-v1')
    assert.match(rev.scope.criteriaDigest, /^[0-9a-f]{64}$/)
    assert.equal(rev.scope.requestDigest, bound.requestDigest)
    assert.equal(rev.scope.boundRequest.acceptance, 'unit tests 通过')
    assert.deepEqual(rev.scope.boundRequest.grantedPaths, ['src/**'])
    assert.deepEqual(rev.scope.boundRequest.exitCriteria, [{ id: 'AC1', text: '测试通过' }])
    assert.deepEqual(rev.scope.boundRequest.constraints, { noForcePush: true })
    assert.deepEqual(rev.scope.boundRequest.dependencies, [{ intentId: 'i-1', revision: 1 }], '派单依赖约束保留在绑定快照；不是 intent 图的有效锁版依赖')
    assert.equal(rev.scope.boundRequest.brief.redacted, true)
    assert.equal(rev.scope.boundRequest.brief.digest.length, 64)
    assert.equal(JSON.stringify(intentDoc).includes('T14-FULL-INTENT-BRIEF-SECRET'), false, 'intent 不落 brief 原文')
    store.endSession(env.db, { id: auto.session.id, status: 'done' }) // 归还容量槽，后续只验证意图门

    const manual = addIntent(env.db, { projectId: 'p-cap-dispatch', workItemId: env.wi2.id, requestedAction: '执行第二项', botId: 'coder-b', dshSessionId: 'dsh-pm-cap', source: 'test-explicit' })
    const cancelled = cancelIntent(env.db, { intentId: manual.intentId, expectedRevision: manual.currentRevision, reason: '测试取消' })
    const before = env.starts.length
    // 旧 revision 不能静默复用。
    await assert.rejects(env.run(env.wi2.id, 'intent-stale-1', { intentId: manual.intentId, intentRevision: manual.currentRevision }).then(() => { throw new Error('unexpected-success') }), (error) => error && (error.code === 'INTENT_REVISION_CONFLICT' || error.code === 'INTENT_CANCELLED'))
    assert.equal(env.starts.length, before, '过期/取消意图不得启动宿主')
    assert.equal(env.db.db.prepare("SELECT COUNT(*) n FROM bot_dispatch_requests WHERE request_key='intent-stale-1'").get().n, 0, '拒绝前不得写派单请求')
    // 绑定当前取消版本亦必须拒绝。
    await assert.rejects(env.run(env.wi2.id, 'intent-cancelled-1', { intentId: manual.intentId, intentRevision: cancelled.currentRevision }).then(() => { throw new Error('unexpected-success') }), (error) => error && error.code === 'INTENT_CANCELLED')
    assert.equal(env.starts.length, before)
    assert.equal(getIntent(env.db, manual.intentId).status, 'cancelled')
    assert.equal(getIntent(env.db, manual.intentId).currentRevision, 2)
    // 显式绑定必须两面齐全，不能给 intentId 却悄悄回退自动建新意图。
    await assert.rejects(env.run(env.wi2.id, 'intent-missing-rev', { intentId: manual.intentId }).then(() => { throw new Error('unexpected-success') }), (error) => error && error.code === 'INVALID')
    assert.equal(env.starts.length, before)
  } finally { env.cleanup() }
})

function matchedIntentFor(env, sourceRevision, workItemId, acceptance) {
  const scope = JSON.parse(JSON.stringify(sourceRevision.scope))
  scope.boundRequest.workItemId = workItemId
  if (acceptance !== undefined) scope.boundRequest.acceptance = acceptance
  scope.requestDigest = dispatchPayloadHash(scope.boundRequest)
  scope.criteriaDigest = dispatchPayloadHash({
    acceptance: scope.boundRequest.acceptance ?? null,
    exitCriteria: scope.boundRequest.exitCriteria ?? [],
    constraints: scope.boundRequest.constraints ?? null,
  })
  return addIntent(env.db, {
    projectId: 'p-cap-dispatch', workItemId, directionId: workItemId,
    requestedAction: sourceRevision.requestedAction, targetRef: sourceRevision.targetRef,
    criteriaRevision: sourceRevision.criteriaRevision, scope,
    botId: sourceRevision.botId, dshSessionId: sourceRevision.dshSessionId,
    appointmentGeneration: sourceRevision.appointmentGeneration, source: 'test-explicit',
  })
}

test('T14 显式绑定：内容完全匹配允许复用意图；未给 criteriaRevision 时自动绑定非空内容摘要', async () => {
  resetWakeDispatcher()
  const env = setup()
  try {
    const richInput = {
      brief: 'T14-EXPLICIT-MATCH-BRIEF', acceptance: '全部单元测试通过', grantedPaths: ['src/**'],
      dependencies: [{ intentId: 'i-1', revision: 1 }], exitCriteria: [{ id: 'AC1', text: 'unit test 通过' }],
      constraints: { noForcePush: true }, targetRef: 'refs/heads/wanted-by-caller',
    }
    const auto = await env.run(env.wi1.id, 't14-auto-seed', richInput)
    const source = getIntent(env.db, auto.request.result.intent.intentId).revisions[0]
    const expectedCriteriaDigest = dispatchPayloadHash({ acceptance: '全部单元测试通过', exitCriteria: [{ id: 'AC1', text: 'unit test 通过' }], constraints: { noForcePush: true } })
    assert.equal(source.scope.criteriaDigest, expectedCriteriaDigest)
    assert.equal(source.criteriaRevision, 'sha256:' + expectedCriteriaDigest, '未提供标准版本时不得留 null，必须绑定实际验收/退出条件/约束摘要')
    store.endSession(env.db, { id: auto.session.id, status: 'done' })

    const matched = matchedIntentFor(env, source, env.wi2.id)
    const explicit = await env.run(env.wi2.id, 't14-explicit-match', { ...richInput, intentId: matched.intentId, intentRevision: 1 })
    assert.equal(explicit.request.result.intent.intentId, matched.intentId)
    assert.equal(explicit.request.result.intent.revision, 1)
    assert.equal(explicit.request.result.intent.requestDigest, getIntent(env.db, matched.intentId).revisions[0].scope.requestDigest)
    assert.equal(env.starts.length, 2)
    assert.equal(Number(env.db.db.prepare("SELECT COUNT(*) n FROM bot_dispatch_requests WHERE request_key='t14-explicit-match' AND result_json LIKE ?").get('%' + matched.intentId + '%').n), 1, '显式匹配走原意图，不新建第二个 intent')
    store.endSession(env.db, { id: explicit.session.id, status: 'done' })
  } finally { env.cleanup() }
})

test('T14 显式绑定：同工作项/动作/revision，仅验收标准被换也拒绝 INTENT_SCOPE_MISMATCH，零宿主零请求', async () => {
  resetWakeDispatcher()
  const env = setup()
  try {
    const richInput = {
      brief: 'T14-EXPLICIT-DRIFT-BRIEF', acceptance: '原验收标准', grantedPaths: ['src/**'],
      dependencies: [{ intentId: 'i-1', revision: 1 }], exitCriteria: [{ id: 'AC1', text: '测试通过' }],
      constraints: { noForcePush: true }, criteriaRevision: 'crit-v1', targetRef: 'refs/heads/wanted-by-caller',
    }
    const auto = await env.run(env.wi1.id, 't14-drift-seed', richInput)
    const source = getIntent(env.db, auto.request.result.intent.intentId).revisions[0]
    store.endSession(env.db, { id: auto.session.id, status: 'done' })

    const drifted = matchedIntentFor(env, source, env.wi2.id, '被替换过的验收标准')
    const beforeStarts = env.starts.length
    let mismatch
    try { await env.run(env.wi2.id, 't14-explicit-drift', { ...richInput, intentId: drifted.intentId, intentRevision: 1 }) } catch (error) { mismatch = error }
    assert.equal(mismatch && mismatch.code, 'INTENT_SCOPE_MISMATCH', String(mismatch && mismatch.message))
    for (const field of ['scope.boundRequest', 'scope.requestDigest', 'scope.criteriaDigest']) assert.equal(mismatch.details.mismatchedFields.includes(field), true, '应指出不一致字段 ' + field)
    assert.equal(env.starts.length, beforeStarts, '同工作项同动作也不能借用另一份验收标准的意图启动')
    assert.equal(env.db.db.prepare("SELECT COUNT(*) n FROM bot_dispatch_requests WHERE request_key='t14-explicit-drift'").get().n, 0)
    assert.equal(getIntent(env.db, drifted.intentId).currentRevision, 1, '拒绝不得改意图账本')
  } finally { env.cleanup() }
})
