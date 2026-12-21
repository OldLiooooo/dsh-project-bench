// Bot 统一架构可靠性迭代（I5–I8）回归：收工事务、原子预占/独立验收、宿主确认、首轮身份、全局模板与 PM 并行策略。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as leases from '../../host/leases.js'
import * as projectApi from '../../host/project.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { resolveActor, resetActorCache, reconcileStaleSessions } from '../../host/orchestration.js'
import { resolveSessionMember } from '../../host/bot-membership.js'
import { executeUnifiedDispatch, workPolicy, setWorkPolicy, getDispatchRequest, reconcileUnifiedDispatch, schedulerMode, dispatchPayloadHash, recheckUnifiedDispatch, resolveUnknownDispatch, listDispatchExceptions, registerUnifiedHostProbe, setSchedulerMode } from '../../host/unified-dispatch.js'
import { registerBotMemoryPrompt } from '../../host/bot-memory-prompt.js'
import { createMemoryStore } from '../../memory/store.js'
import { createSharedTools } from '../../host/tools/shared-tools.js'
import { createPmTools } from '../../host/tools/pm-tools.js'
import { handleControlPost } from '../../host/control-http.js'
import { createDispatchGitRepo } from '../fixtures/dispatch-git-sandbox.mjs'
import * as workspaceLease from '../../workspaces/lease.js'
import { normalizeDispatchPayload } from '../../host/unified-dispatch.js'
import { captureAuthority } from '../../application/intent-service.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function makeEnv(projectId = 'p-rel') {
  // ADR-0013：干净的临时 Git 主树；写派单只派生独立方向树，不写主树、不写仓库测试目录。
  const repo = createDispatchGitRepo('wb-rel-')
  const root = repo.root
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId, projectName: projectId, root })
  db.setMeta('scheduler.mode', 'unified')
  const pm = projectApi.bindPmSession(db, { dshSessionId: 'dsh-pm-' + projectId })
  const plane = controlPlaneFor(db)
  const starts = []
  const gates = []
  let inspectAtStart = null
  const ctx = {
    logger: { warn: () => {}, info: () => {} },
    subagents: {
      startActivation: async (spec) => {
        if (inspectAtStart) inspectAtStart(spec)
        starts.push(spec)
        const gate = gates.shift()
        if (gate) { await new Promise((resolve) => { gate.resolve = resolve }); if (gate.fail) throw gate.fail }
        return { id: spec.childId, status: 'running' }
      },
    },
  }
  const registry = { open: () => db, rootForWorkspace: () => ({ root, workspaceId: 'ws' }), listProjects: () => [{ workspaceId: 'ws', root, exists: true }] }
  const deps = { ctx, registry, store, leases, project: projectApi }
  const actor = {
    kind: 'pm', db, root, cwd: root, dshSessionId: pm.dshSessionId, rootInfo: { root, workspaceId: 'ws' }, session: pm,
    botId: 'pm:' + projectId, mainSession: true, appointmentRoles: ['PM'],
  }
  const parentAgent = { session: { id: pm.dshSessionId }, status: 'idle' }
  function addBot(id, displayName, overrides = {}) {
    return plane.registerBot({
      id, displayName,
      capabilities: overrides.capabilities || [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: overrides.maxRisk || 'strict' }],
    })
  }
  function work(title, type = 'implement') {
    const unit = plane.createUnit({ title: title + ' 单元' }).id
    return { unitId: unit, item: plane.createWorkItem({ deliveryUnitId: unit, title, type }) }
  }
  return {
    root, db, plane, pm, starts, ctx, registry, deps, actor, parentAgent, addBot, work,
    armGate(opts = {}) { const gate = { ...opts }; gates.push(gate); return gate },
    inspect(fn) { inspectAtStart = fn },
    cleanup() { workspaceLease.resetLeases(); try { db.close() } catch { /* */ } repo.cleanup() },
  }
}
function run(env, input) { return executeUnifiedDispatch({ ctx: env.ctx, deps: env.deps, actor: env.actor, parentAgent: env.parentAgent, input }) }
function state(env, ids) {
  return {
    run: env.plane.repos.assignments.getRun(ids.runId),
    assignment: env.plane.repos.assignments.getAssignment(ids.assignmentId),
    workItem: env.plane.repos.workItems.get(ids.workItemId),
  }
}

test('I5 P0-1 正常收工：Session done → Run succeeded / Assignment completed / WorkItem done，重启对账不再改判', async () => {
  const env = makeEnv('p-i5-ok')
  try {
    env.addBot('a-bot', '小林')
    const w = env.work('正常完成')
    const done = await run(env, { source: 'pm-tool', requestKey: 'finish-ok', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '正常实现', brief: 'x' })
    const ids = { runId: done.run.id, assignmentId: done.assignment.id, workItemId: w.item.id }
    assert.equal(state(env, ids).run.status, 'running')
    const ended = store.endSession(env.db, { id: done.session.id, status: 'done' })
    assert.equal(ended.status, 'done')
    let s = state(env, ids)
    assert.equal(s.run.status, 'succeeded', '正常完成必须是 succeeded，不能只结束 Session')
    assert.equal(s.assignment.status, 'completed')
    assert.equal(s.workItem.status, 'done')
    assert.equal(env.db.listEvents({ kinds: ['dispatch/run-succeeded'] }).length, 1)
    // 模拟真实重启：没有 live agent，对账不应把已 done 的任务判成失败。
    resetActorCache()
    const summary = reconcileStaleSessions(env.ctx, env.registry, env.deps)
    assert.equal(summary.interrupted, 0)
    assert.equal(summary.runsInterrupted || 0, 0)
    s = state(env, ids)
    assert.equal(store.getSession(env.db, done.session.id).status, 'done')
    assert.equal(s.run.status, 'succeeded')
    assert.equal(s.assignment.status, 'completed')
    assert.equal(s.workItem.status, 'done')
    // 同键重放成功结果不重发；已完成的负责人不再占用 Bot 的下一个方向。
    const replay = await run(env, { source: 'pm-tool', requestKey: 'finish-ok', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '正常实现', brief: 'x' })
    assert.equal(replay.replayed, true)
    assert.equal(replay.run.status, 'succeeded')
    const w2 = env.work('下一项')
    const next = await run(env, { source: 'pm-tool', requestKey: 'finish-next', mode: 'direct', targetBotId: 'a-bot', workItemId: w2.item.id, risk: 'quick', action: '下一项实现', brief: 'y' })
    assert.equal(next.chosen.botId, 'a-bot')
  } finally { env.cleanup() }
})

test('I5 QA 正常离场走真实 session_finish_qa 工具：通过 succeeded/completed/done；拒签 failed/failed/pending', async () => {
  const env = makeEnv('p-i5-qa')
  try {
    env.addBot('dev-bot', '实现者')
    env.addBot('qa-bot', '验收者')
    const w = env.work('QA 收工')
    const impl = await run(env, { source: 'pm-tool', requestKey: 'impl', mode: 'direct', targetBotId: 'dev-bot', workItemId: w.item.id, risk: 'quick', action: '实现', brief: 'x' })
    store.endSession(env.db, { id: impl.session.id, status: 'done' })
    const qaWork = env.plane.createWorkItem({ deliveryUnitId: w.unitId, title: '独立验收', type: 'qa' })
    const qa = await run(env, { source: 'pm-tool', requestKey: 'qa-pass', mode: 'direct', targetBotId: 'qa-bot', workItemId: qaWork.id, risk: 'quick', kind: 'qa', qaPreset: true, role: '测试', action: '验收', brief: 'y' })
    assert.equal(qa.session.kind, 'qa')
    const qaActor = resolveActor(env.deps, { session: { id: qa.run.dshSessionId, header: { cwd: env.root, agentPreset: 'project-qa', origin: 'subagent' } } })
    assert.equal(qaActor.kind, 'qa')
    assert.equal(qaActor.botId, 'qa-bot')
    const tools = Object.fromEntries(createSharedTools(env.ctx, env.deps).map((tool) => [tool.name, tool]))
    const passed = await tools.session_finish_qa.execute({ verdict: 'passed', summary: '证据齐全，通过' }, {}, qaActor, env.deps)
    assert.equal(passed.finished, true)
    let s = state(env, { runId: qa.run.id, assignmentId: qa.assignment.id, workItemId: qaWork.id })
    assert.equal(store.getSession(env.db, qa.session.id).status, 'done')
    assert.equal(s.run.status, 'succeeded')
    assert.equal(s.assignment.status, 'completed')
    assert.equal(s.workItem.status, 'done')
    assert.equal(env.db.listEvents({ kinds: ['dispatch/run-succeeded'] }).length, 2, '实现和 QA 两次正常收工各一条')
    resetActorCache()
    const summary = reconcileStaleSessions(env.ctx, env.registry, env.deps)
    assert.equal(summary.interrupted, 0)
    assert.equal(summary.runsInterrupted || 0, 0)
    s = state(env, { runId: qa.run.id, assignmentId: qa.assignment.id, workItemId: qaWork.id })
    assert.equal(s.run.status, 'succeeded', '重启后仍保持 succeeded')
    assert.equal(s.assignment.status, 'completed')
    assert.equal(s.workItem.status, 'done')

    // QA 拒签是失败收工：Run/Assignment failed、工作项回到 pending，可重新派单。
    const w2 = env.work('QA 拒签')
    const impl2 = await run(env, { source: 'pm-tool', requestKey: 'impl2', mode: 'direct', targetBotId: 'dev-bot', workItemId: w2.item.id, risk: 'quick', action: '实现2', brief: 'x' })
    store.endSession(env.db, { id: impl2.session.id, status: 'done' })
    const qaWork2 = env.plane.createWorkItem({ deliveryUnitId: w2.unitId, title: '独立验收2', type: 'qa' })
    const qa2 = await run(env, { source: 'pm-tool', requestKey: 'qa-reject', mode: 'direct', targetBotId: 'qa-bot', workItemId: qaWork2.id, risk: 'quick', kind: 'qa', qaPreset: true, role: '测试', action: '验收2', brief: 'y' })
    resetActorCache()
    const qaActor2 = resolveActor(env.deps, { session: { id: qa2.run.dshSessionId, header: { cwd: env.root, agentPreset: 'project-qa', origin: 'subagent' } } })
    const rejected = await tools.session_finish_qa.execute({ verdict: 'rejected', summary: '发现缺陷，退回' }, {}, qaActor2, env.deps)
    assert.equal(rejected.verdict, 'rejected')
    s = state(env, { runId: qa2.run.id, assignmentId: qa2.assignment.id, workItemId: qaWork2.id })
    assert.equal(store.getSession(env.db, qa2.session.id).status, 'failed')
    assert.equal(s.run.status, 'failed')
    assert.equal(s.run.failureCode, 'QA_REJECTED')
    assert.equal(s.assignment.status, 'failed')
    assert.equal(s.workItem.status, 'pending')
  } finally { env.cleanup() }
})

test('I5 失败/取消收工：Run/Assignment/WorkItem 同步，不残留活动负责人；旧路径无 runId 不受影响', async () => {
  const env = makeEnv('p-i5-fail')
  try {
    env.addBot('a-bot', '小林')
    const w = env.work('失败收工')
    const failed = await run(env, { source: 'pm-tool', requestKey: 'failed', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '失败实现', brief: 'x' })
    store.endSession(env.db, { id: failed.session.id, status: 'failed', failureCode: 'TASK_REPORTED_FAILED', failureDetail: '失败详情' })
    let s = state(env, { runId: failed.run.id, assignmentId: failed.assignment.id, workItemId: w.item.id })
    assert.equal(s.run.status, 'failed')
    assert.equal(s.run.failureCode, 'TASK_REPORTED_FAILED')
    assert.equal(s.assignment.status, 'failed')
    assert.equal(s.workItem.status, 'pending')
    // 失败后同一 Bot 可以接新工作项（不再被旧的 active 占用）。
    const w2 = env.work('取消收工')
    const cancelled = await run(env, { source: 'pm-tool', requestKey: 'cancelled', mode: 'direct', targetBotId: 'a-bot', workItemId: w2.item.id, risk: 'quick', action: '取消实现', brief: 'y' })
    store.endSession(env.db, { id: cancelled.session.id, status: 'ended' })
    s = state(env, { runId: cancelled.run.id, assignmentId: cancelled.assignment.id, workItemId: w2.item.id })
    assert.equal(s.run.status, 'cancelled')
    assert.equal(s.assignment.status, 'cancelled')
    assert.equal(s.workItem.status, 'pending')
    // 旧式会话没有 context.runId：正常收工只结束自己。
    const legacy = store.createSession(env.db, { kind: 'bot', name: '旧会话-无run', role: 'bot-main', dshSessionId: 'dsh-old-no-run', context: { botId: 'a-bot', botRole: 'main' } })
    assert.equal(store.endSession(env.db, { id: legacy.id, status: 'done' }).status, 'done')
  } finally { env.cleanup() }
})

test('I6 P0-2 启动前原子预占：同工作项第二请求（实现/QA）一律拒绝；同一 Bot 同单位实现+QA 互相独立阻断', async () => {
  const env = makeEnv('p-i6-atomic')
  try {
    env.addBot('a-bot', '小林')
    env.addBot('b-bot', '小周')
    // 1) 实现任务：第一请求暂停在宿主启动门，第二请求不同键不能通过写租约碰运气。
    const w1 = env.work('实现预占')
    const g1 = env.armGate()
    const p1 = run(env, { source: 'pm-tool', requestKey: 'impl-first', mode: 'direct', targetBotId: 'a-bot', workItemId: w1.item.id, risk: 'quick', action: '实现', brief: 'x' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(env.starts.length, 1)
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'impl-second', mode: 'direct', targetBotId: 'b-bot', workItemId: w1.item.id, risk: 'quick', action: '实现', brief: 'x' }),
      (error) => error.code === 'CONFLICT' && error.details.code === 'WORK_ITEM_ALREADY_ASSIGNED' && error.details.inFlightStatus === 'starting_host')
    assert.equal(env.starts.length, 1, '第二请求零宿主启动')
    assert.equal(env.db.db.prepare("SELECT COUNT(*) n FROM bot_dispatch_requests WHERE work_item_id=?").get(w1.item.id).n, 1)
    g1.resolve(); await p1

    // 2) QA 工作项：没有写租约也不能重复启动。
    const wq = env.plane.createWorkItem({ deliveryUnitId: w1.unitId, title: '独立验收', type: 'qa' })
    const g2 = env.armGate()
    const q1 = run(env, { source: 'pm-tool', requestKey: 'qa-first', mode: 'direct', targetBotId: 'b-bot', workItemId: wq.id, risk: 'quick', kind: 'qa', qaPreset: true, role: '测试', action: '验收', brief: 'y' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(env.starts.length, 2)
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'qa-second', mode: 'auto', workItemId: wq.id, risk: 'quick', kind: 'qa', qaPreset: true, role: '测试', action: '验收', brief: 'y' }),
      (error) => error.code === 'CONFLICT' && error.details.code === 'WORK_ITEM_ALREADY_ASSIGNED' && error.details.inFlightStatus === 'starting_host')
    assert.equal(env.starts.length, 2, '同一 QA 工作项只启动一个验收')
    g2.resolve(); await q1

    // 3) 同一交付单元同一 Bot 同时接实现和 QA：未确认的意图也算占用角色关系。
    env.db.setMeta('execution.parallelSameBot', 'true')
    const u3 = env.plane.createUnit({ title: '独立性冲突单元' }).id
    const wi = env.plane.createWorkItem({ deliveryUnitId: u3, title: '实现', type: 'implement' })
    const wqa = env.plane.createWorkItem({ deliveryUnitId: u3, title: '验收', type: 'qa' })
    const g3 = env.armGate()
    const impl = run(env, { source: 'pm-tool', requestKey: 'same-bot-impl', mode: 'direct', targetBotId: 'a-bot', workItemId: wi.id, risk: 'quick', action: '实现', brief: 'z' })
    await new Promise((r) => setTimeout(r, 20))
    const before = env.starts.length
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'same-bot-qa', mode: 'direct', targetBotId: 'a-bot', workItemId: wqa.id, risk: 'quick', kind: 'qa', qaPreset: true, role: '测试', action: '验收', brief: 'z' }),
      (error) => error.code === 'INDEPENDENCE_CONFLICT' && error.details.targetBotId === 'a-bot' && error.details.inFlight === true)
    assert.equal(env.starts.length, before, '自建自验在启动前被拒，零宿主启动')
    assert.equal(env.db.db.prepare("SELECT COUNT(*) n FROM bot_dispatch_requests WHERE work_item_id=?").get(wqa.id).n, 0)
    g3.resolve(); await impl
    // 反向：先有未确认 QA，再点名同一 Bot 做实现也必须拒绝。
    const u4 = env.plane.createUnit({ title: '反向独立性单元' }).id
    const wi4 = env.plane.createWorkItem({ deliveryUnitId: u4, title: '实现反向', type: 'implement' })
    const wqa4 = env.plane.createWorkItem({ deliveryUnitId: u4, title: '验收反向', type: 'qa' })
    const g4 = env.armGate()
    const qaFirst = run(env, { source: 'pm-tool', requestKey: 'reverse-qa', mode: 'direct', targetBotId: 'b-bot', workItemId: wqa4.id, risk: 'quick', kind: 'qa', qaPreset: true, role: '测试', action: '验收', brief: 'z' })
    await new Promise((r) => setTimeout(r, 20))
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'reverse-impl', mode: 'direct', targetBotId: 'b-bot', workItemId: wi4.id, risk: 'quick', action: '实现', brief: 'z' }),
      (error) => error.code === 'INDEPENDENCE_CONFLICT' && error.details.inFlight === true)
    g4.resolve(); await qaFirst
  } finally { env.cleanup() }
})

test('I6 P0-3 宿主确认门：启动中重复请求明确 pending；启动失败释放；无确认证据的遗留预占为 unknown 不伪成功', async () => {
  const env = makeEnv('p-i6-confirm')
  try {
    env.addBot('a-bot', '小林')
    const w = env.work('确认前不能成功')
    const gate = env.armGate()
    const p1 = run(env, { source: 'pm-tool', requestKey: 'confirm-key', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '实现', brief: 'x' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(env.starts.length, 1)
    const during = getDispatchRequest(env.db, 'confirm-key')
    assert.equal(during.status, 'starting_host')
    assert.equal(during.hostConfirmedAt, undefined)
    // 重复提交同键：必须 pending 错误，不能返回 succeeded/running。
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'confirm-key', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '实现', brief: 'x' }),
      (error) => error.code === 'DISPATCH_START_PENDING' && error.details.status === 'starting_host')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, 0, '宿主未确认前没有 Run')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0, '宿主未确认前没有 Assignment')
    assert.equal(env.plane.repos.workItems.get(w.item.id).status, 'pending', '预占不是 in_progress')
    gate.fail = new Error('host boom')
    gate.resolve()
    await assert.rejects(p1, (error) => error.code === 'SPAWN_FAILED' && /host boom/.test(error.message))
    assert.equal(getDispatchRequest(env.db, 'confirm-key').status, 'failed')
    assert.equal(env.plane.repos.workItems.get(w.item.id).status, 'pending')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, 0)
    assert.equal(leases.listLeases(env.db).length, 0)
    // 同键重放已确认失败，不重发；新键可恢复重试。
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'confirm-key', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '实现', brief: 'x' }),
      (error) => error.code === 'SPAWN_FAILED' && error.details.replayed === true)
    assert.equal(env.starts.length, 1)
    const retry = await run(env, { source: 'pm-tool', requestKey: 'confirm-retry', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '实现', brief: 'x' })
    assert.equal(retry.request.status, 'succeeded')
    assert.ok(retry.request.hostConfirmedAt, '只有宿主 startActivation 返回后才有 hostConfirmedAt')
    assert.equal(env.starts.length, 2)

    // 崩溃遗留：只有 starting_host 意图 + 本地预建 active 会话，没有宿主确认证据。
    const w2 = env.work('崩溃遗留')
    const rid = 'dr-crash-unknown'
    const slice = store.createSlice(env.db, { key: 'crash-slice', title: '崩溃切片' })
    store.updateSliceStatus(env.db, { id: slice.id, status: 'in_progress' })
    // 与真实派单相同的规范化实存请求摘要（覆盖授权来源、角色、约束等全部提交字段）。
    const crashHash = dispatchPayloadHash(normalizeDispatchPayload({
      source: 'pm-tool', mode: 'direct', targetBotId: 'a-bot', workItemId: w2.item.id, deliveryUnitId: w2.unitId, risk: 'quick', action: '实现', brief: 'x',
      projectId: env.db.projectId, taskType: 'implement', kind: 'implementation', role: '码农', authority: captureAuthority(env.db, env.actor),
    }))
    env.db.db.prepare("INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,target_bot_id,work_item_id,delivery_unit_id,status,chosen_bot_id,result_json,created_at,updated_at) VALUES (?,?,?,?, 'direct','a-bot',?,?,'starting_host','a-bot',?,?,?)")
      .run(rid, env.db.projectId, 'crash-key', crashHash, w2.item.id, w2.unitId, JSON.stringify({ taskType: 'implement', risk: 'quick', kind: 'implementation', role: '码农', payloadVersion: 2 }), new Date().toISOString(), new Date().toISOString())
    const prebuilt = store.createSession(env.db, { name: '码农-crash-slice-遗留', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-prebuilt-not-confirmed', runKey: 'unified:' + rid, context: { botId: 'a-bot', botRole: 'run', runKey: 'unified:' + rid } })
    assert.equal(prebuilt.status, 'active')
    const r = reconcileUnifiedDispatch(env.db, 'crash-key')
    assert.equal(r.unknown, true)
    assert.equal(r.error.code, 'HOST_START_UNKNOWN')
    assert.equal(getDispatchRequest(env.db, 'crash-key').status, 'unknown')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM assignments WHERE work_item_id=?').get(w2.item.id).n, 0, '无确认证据不得生成 Assignment')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM control_runs WHERE id=?').get('run-' + rid).n, 0)
    assert.equal(env.plane.repos.workItems.get(w2.item.id).status, 'pending')
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'crash-key', mode: 'direct', targetBotId: 'a-bot', workItemId: w2.item.id, risk: 'quick', action: '实现', brief: 'x' }),
      (error) => error.code === 'HOST_START_UNKNOWN' && error.details.status === 'unknown' && error.details.reservationHeld === true)
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'crash-other', mode: 'direct', targetBotId: 'b-bot', workItemId: w2.item.id, risk: 'quick', action: '实现', brief: 'x' }),
      (error) => error.code === 'CONFLICT' && error.details.inFlightStatus === 'unknown')
    assert.equal(env.starts.length, 2, 'unknown 期间不再调用宿主')
    // 只有 host_confirmed 证据（宿主明确返回后崩溃）才允许补绑定。
    const w3 = env.work('确认后崩溃')
    const rid3 = 'dr-crash-confirmed'
    env.db.db.prepare("INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,target_bot_id,work_item_id,delivery_unit_id,status,chosen_bot_id,result_json,created_at,updated_at,host_confirmed_at) VALUES (?,?,?,?, 'direct','a-bot',?,?,'host_confirmed','a-bot',?,?,?,?)")
      .run(rid3, env.db.projectId, 'confirmed-crash-key', 'h2', w3.item.id, w3.unitId, JSON.stringify({ taskType: 'implement', risk: 'quick', kind: 'implementation', role: '码农' }), new Date().toISOString(), new Date().toISOString(), new Date().toISOString())
    const confirmedSession = store.createSession(env.db, { name: '码农-crash-slice-已确认', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-confirmed', runKey: 'unified:' + rid3, context: { botId: 'a-bot', botRole: 'run', runKey: 'unified:' + rid3 } })
    const rec = reconcileUnifiedDispatch(env.db, 'confirmed-crash-key')
    assert.equal(rec.recovered, true)
    assert.equal(rec.run.dshSessionId, 'dsh-confirmed')
    assert.equal(rec.session.id, confirmedSession.id)
    assert.equal(getDispatchRequest(env.db, 'confirmed-crash-key').status, 'succeeded')
  } finally { env.cleanup() }
})

test('I7 身份/记忆前置：任务与 QA 在 startActivation 当下即可解析 botId，并注入长期记忆；配置快照已冻结', async () => {
  const env = makeEnv('p-i7')
  try {
    env.addBot('mem-bot', '有记忆成员')
    env.plane.updateBot({ botId: 'mem-bot', profile: { displayName: '有记忆成员', status: 'active', rolePrompt: 'ROLE-SNAP', modelPlan: { provider: 'deepseek', model: 'deepseek-chat' }, capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] } })
    const mem = createMemoryStore(env.db)
    mem.write({ botId: 'mem-bot', path: 'soul', content: 'SOUL-MEMORY-FIRST-TURN', summary: 'soul', actorKind: 'human', actorId: 'human' })
    let promptDef
    const memoryCtx = { ...env.ctx, systemPrompt: { context(def) { promptDef = def } }, on() {} }
    registerBotMemoryPrompt(memoryCtx, env.registry, { emit() {} }, store)
    assert.ok(promptDef && typeof promptDef.text === 'function')
    let atStart
    env.inspect((spec) => {
      const row = store.findSessionByDshId(env.db, spec.childId)
      const member = resolveSessionMember(env.db, row)
      const actor = resolveActor(env.deps, { session: { id: spec.childId, header: { cwd: env.root, agentPreset: spec.agentPreset, origin: 'subagent' } } })
      const rendered = promptDef.text({ agent: { session: { id: spec.childId, header: { cwd: env.root, agentPreset: spec.agentPreset, origin: 'subagent' } } } })
      atStart = { row, member, actor, rendered }
    })
    const w = env.work('首轮记忆任务')
    const impl = await run(env, { source: 'pm-tool', requestKey: 'mem-impl', mode: 'direct', targetBotId: 'mem-bot', workItemId: w.item.id, risk: 'quick', action: '实现', brief: '做工作' })
    assert.equal(atStart.row.context.botId, 'mem-bot', '宿主启动调用时预登记会话已有 botId')
    assert.equal(atStart.row.context.botRole, 'run')
    assert.equal(atStart.member.botId, 'mem-bot')
    assert.equal(atStart.member.sessionRole, 'run')
    assert.equal(atStart.actor.kind, 'task')
    assert.equal(atStart.actor.botId, 'mem-bot')
    assert.ok(atStart.rendered.includes('SOUL-MEMORY-FIRST-TURN'), '首轮 prompt 注入该 Bot 长期记忆: ' + atStart.rendered.slice(0, 160))
    assert.equal(atStart.row.context.configVersion, 2)
    assert.equal(atStart.row.context.model, 'deepseek-chat')
    assert.equal(atStart.row.context.configSnapshot.rolePrompt, 'ROLE-SNAP')
    assert.ok(atStart.row.context.configSnapshot && atStart.row.context.configSnapshot.configVersion === 2)
    store.endSession(env.db, { id: impl.session.id, status: 'done' })
    // QA 同样在启动当下即可解析身份与记忆。
    atStart = undefined
    const qaUnit = env.plane.createUnit({ title: 'QA 记忆独立单元' }).id
    const qaWork = env.plane.createWorkItem({ deliveryUnitId: qaUnit, title: '首轮记忆验收', type: 'qa' })
    await run(env, { source: 'pm-tool', requestKey: 'mem-qa', mode: 'direct', targetBotId: 'mem-bot', workItemId: qaWork.id, risk: 'quick', kind: 'qa', qaPreset: true, role: '测试', action: '验收', brief: '验收' })
    assert.equal(atStart.row.kind, 'qa')
    assert.equal(atStart.row.context.botId, 'mem-bot')
    assert.equal(atStart.actor.kind, 'qa')
    assert.equal(atStart.actor.botId, 'mem-bot')
    assert.ok(atStart.rendered.includes('SOUL-MEMORY-FIRST-TURN'), 'QA 首轮也注入长期记忆')
  } finally { env.cleanup() }
})

test('I8 全局模板可加入项目并复用；PM 决定同一 Bot 多方向并行开关，独立性仍不可绕过', async () => {
  const env = makeEnv('p-i8')
  const home = mkdtempSync(join(HERE, '.tmp-rel-home-'))
  try {
    // 用独立 profile 存储注册全局模板；项目内尚未加入。
    const planeWithHome = controlPlaneFor(env.db, { dshHome: home })
    // 已存在 plane 时 controlPlaneFor 返回缓存实例，直接写全局模板文件并注册到同一 Registry 来模拟 DSH 全局模板可见。
    const profileStore = await import('../../bots/profile-store.js')
    profileStore.upsertGlobalBotProfile({ id: 'global-bot', displayName: '全局模板成员', status: 'active', capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] }, { dshHome: home })
    env.plane.botRegistry.register({ id: 'global-bot', displayName: '全局模板成员', status: 'active', capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] })
    const w0 = env.work('模板加入前')
    assert.equal(env.plane.snapshot().bots.find((b) => b.id === 'global-bot').projectMember, false)
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'before-join', mode: 'direct', targetBotId: 'global-bot', workItemId: w0.item.id, risk: 'quick', action: '实现', brief: 'x' }),
      (error) => error.code === 'NOT_FOUND' && error.details.reason === 'TARGET_NOT_MEMBER')
    const joined = env.plane.adoptGlobalBot('global-bot')
    assert.equal(joined.joined, true)
    assert.equal(joined.bot.source, 'global-template')
    assert.equal(joined.alreadyMember, false)
    assert.equal(env.plane.adoptGlobalBot('global-bot').alreadyMember, true, '一键加入幂等')
    assert.equal(env.plane.snapshot().appointments.some((a) => a.status === 'active' && a.botId === 'global-bot'), false, '加入模板不等于授 PM')
    const w1 = env.work('模板加入后')
    const first = await run(env, { source: 'pm-tool', requestKey: 'after-join', mode: 'direct', targetBotId: 'global-bot', workItemId: w1.item.id, risk: 'quick', action: '实现', brief: 'x' })
    assert.equal(first.chosen.botId, 'global-bot')
    // 默认未启用多方向并行：同一 Bot 不同工作项被 PM 策略拦住，零宿主启动。
    const w2 = env.work('第二方向')
    const before = env.starts.length
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'second-direction', mode: 'direct', targetBotId: 'global-bot', workItemId: w2.item.id, risk: 'quick', action: '第二方向', brief: 'y' }),
      (error) => error.code === 'PARALLEL_WORK_DISABLED' && error.details.reason === 'PARALLEL_SAME_BOT_DISABLED' && error.details.policyEnabled === false)
    assert.equal(env.starts.length, before)
    assert.equal(env.db.db.prepare("SELECT COUNT(*) n FROM bot_dispatch_requests WHERE work_item_id=?").get(w2.item.id).n, 0)
    // PM 用工具显式开启：记录审计；随后同一 Bot 可并行不同方向，不限插件。
    const tools = Object.fromEntries(createPmTools(env.ctx, env.deps).map((tool) => [tool.name, tool]))
    const opened = await tools.configure_work_policy.execute({ parallelSameBot: true, reason: '同时推进两个独立方向' }, {}, env.actor, env.deps)
    assert.equal(opened.changed, true)
    assert.equal(opened.policy.parallelSameBot, true)
    assert.equal(env.plane.snapshot().workPolicy.parallelSameBot, true)
    assert.equal(env.db.listEvents({ kinds: ['team/work-policy-changed'] })[0].payload.changedBy, 'pm:' + 'p-i8')
    const second = await run(env, { source: 'pm-tool', requestKey: 'second-direction', mode: 'direct', targetBotId: 'global-bot', workItemId: w2.item.id, risk: 'quick', action: '第二方向', brief: 'y' })
    assert.equal(second.chosen.botId, 'global-bot')
    assert.notEqual(second.session.id, first.session.id)
    // 即使开启并行，同一工作项仍然唯一、同单位实现+QA 仍然独立阻断。
    const w3 = env.work('第三个方向')
    const g = env.armGate()
    const p3 = run(env, { source: 'pm-tool', requestKey: 'third-direction', mode: 'direct', targetBotId: 'global-bot', workItemId: w3.item.id, risk: 'quick', action: '第三方向', brief: 'z' })
    await new Promise((r) => setTimeout(r, 20))
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'third-duplicate', mode: 'direct', targetBotId: 'global-bot', workItemId: w3.item.id, risk: 'quick', action: '第三方向', brief: 'z' }),
      (error) => error.code === 'CONFLICT' && error.details.code === 'WORK_ITEM_ALREADY_ASSIGNED')
    g.resolve(); await p3
    const qaWork = env.plane.createWorkItem({ deliveryUnitId: w1.unitId, title: '模板成员验收', type: 'qa' })
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'self-qa', mode: 'direct', targetBotId: 'global-bot', workItemId: qaWork.id, risk: 'quick', kind: 'qa', qaPreset: true, role: '测试', action: '自验', brief: 'z' }),
      (error) => error.code === 'INDEPENDENCE_CONFLICT')
    // PM 关闭后只影响新派单，已运行的不被打断。
    const closed = await tools.configure_work_policy.execute({ parallelSameBot: false, reason: '恢复单方向' }, {}, env.actor, env.deps)
    assert.equal(closed.policy.parallelSameBot, false)
    assert.equal(env.plane.repos.assignments.getRun(first.run.id).status, 'running')
    const w4 = env.work('关闭后的新方向')
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'after-close', mode: 'direct', targetBotId: 'global-bot', workItemId: w4.item.id, risk: 'quick', action: '新方向', brief: 'z' }),
      (error) => error.code === 'PARALLEL_WORK_DISABLED')
    // HTTP 也能由 PM 显式开关，并写同一审计。
    const responders = { sendJson: (status, payload) => { responders.last = { status, payload } }, sendError: (error) => { responders.last = { status: error.status || 400, payload: error } } }
    await handleControlPost(env.db, { action: 'set-work-policy', parallelSameBot: true, reason: 'HTTP PM 决定' }, responders.sendJson, responders.sendError)
    assert.equal(responders.last.status, 200, JSON.stringify(responders.last.payload))
    assert.equal(workPolicy(env.db).parallelSameBot, true)
    assert.equal(env.plane.snapshot().scheduler.parallelSameBot, true)
  } finally { env.cleanup(); try { rmSync(home, { recursive: true, force: true }) } catch { /* */ } }
})

test('I8 跨项目隔离：同一全局 Bot 模板分别加入两个项目，同请求键/同 Bot 并行互不冲突、策略独立', async () => {
  const a = makeEnv('p-iso-a')
  const b = makeEnv('p-iso-b')
  try {
    for (const env of [a, b]) {
      env.plane.botRegistry.register({ id: 'shared-bot', displayName: '共享成员', status: 'active', capabilities: [{ domain: 'general', taskTypes: ['implement'], tools: ['*'], maxRisk: 'strict' }] })
      assert.equal(env.plane.adoptGlobalBot('shared-bot').joined, true)
      assert.equal(env.plane.adoptGlobalBot('shared-bot').alreadyMember, true, '同一项目重复加入幂等')
      env.plane.updateBot({ botId: 'shared-bot', profile: { displayName: '共享成员', status: 'active', rolePrompt: 'PERSONA-' + env.db.projectId } })
    }
    setWorkPolicy(a.db, { parallelSameBot: true })
    assert.equal(workPolicy(a.db).parallelSameBot, true)
    assert.equal(workPolicy(b.db).parallelSameBot, false, '并行策略项目隔离')
    const wa = a.work('A 项目任务'); const wb = b.work('B 项目任务')
    const ra = await run(a, { source: 'pm-tool', requestKey: 'same-key', mode: 'direct', targetBotId: 'shared-bot', workItemId: wa.item.id, risk: 'quick', action: 'A 方向', brief: 'A' })
    const rb = await run(b, { source: 'pm-tool', requestKey: 'same-key', mode: 'direct', targetBotId: 'shared-bot', workItemId: wb.item.id, risk: 'quick', action: 'B 方向', brief: 'B' })
    assert.equal(a.db.db.prepare("SELECT project_id FROM bot_dispatch_requests WHERE request_key='same-key'").get().project_id, 'p-iso-a')
    assert.equal(b.db.db.prepare("SELECT project_id FROM bot_dispatch_requests WHERE request_key='same-key'").get().project_id, 'p-iso-b')
    assert.notEqual(ra.run.dshSessionId, rb.run.dshSessionId)
    assert.equal(a.starts.length, 1); assert.equal(b.starts.length, 1)
    assert.equal(store.getSession(a.db, ra.session.id).context.configSnapshot.rolePrompt, 'PERSONA-p-iso-a')
    assert.equal(store.getSession(b.db, rb.session.id).context.configSnapshot.rolePrompt, 'PERSONA-p-iso-b')
    // A 项目失败收工不影响 B 项目运行；A 的并行策略不放松 B 的单方向限制。
    store.endSession(a.db, { id: ra.session.id, status: 'failed', failureCode: 'TASK_REPORTED_FAILED' })
    assert.equal(a.plane.repos.assignments.getRun(ra.run.id).status, 'failed')
    assert.equal(b.plane.repos.assignments.getRun(rb.run.id).status, 'running')
    const wb2 = b.work('B 第二方向')
    await assert.rejects(run(b, { source: 'pm-tool', requestKey: 'b-second', mode: 'direct', targetBotId: 'shared-bot', workItemId: wb2.item.id, risk: 'quick', action: 'B2', brief: 'B2' }), { code: 'PARALLEL_WORK_DISABLED' })
    assert.equal(schedulerMode(a.db), 'unified')
  } finally { a.cleanup(); b.cleanup() }
})

test('P0 提前收工：宿主确认前 session 已 done，绑定后 Run/Assignment/WorkItem 仍按真实终态同步，重启不改判', async () => {
  const env = makeEnv('p-early-finish')
  try {
    env.addBot('fast-bot', '手快验收')
    const w = env.work('提前收工')
    env.inspect((spec) => {
      // 模拟 QA/任务在 startActivation 返回前就调用收工：此时还没有 Run/Assignment。
      const row = store.findSessionByDshId(env.db, spec.childId)
      assert.ok(row)
      store.endSession(env.db, { id: row.id, status: 'done' })
    })
    const result = await run(env, { source: 'pm-tool', requestKey: 'early-done', mode: 'direct', targetBotId: 'fast-bot', workItemId: w.item.id, risk: 'quick', action: '快速完成', brief: 'x' })
    assert.equal(result.request.status, 'succeeded')
    assert.equal(result.session.status, 'done')
    assert.equal(result.run.status, 'succeeded', '提前 done 的会话绑定后 Run 必须 succeeded，不能 running')
    assert.equal(result.assignment.status, 'completed')
    assert.equal(env.plane.repos.workItems.get(w.item.id).status, 'done')
    assert.equal(env.db.listEvents({ kinds: ['dispatch/run-succeeded'] }).length, 1)
    resetActorCache()
    const summary = reconcileStaleSessions(env.ctx, env.registry, env.deps)
    assert.equal(summary.interrupted, 0)
    assert.equal(summary.runsInterrupted || 0, 0)
    assert.equal(env.plane.repos.assignments.getRun(result.run.id).status, 'succeeded')
    assert.equal(env.plane.repos.assignments.getAssignment(result.assignment.id).status, 'completed')
    assert.equal(env.plane.repos.workItems.get(w.item.id).status, 'done')
  } finally { env.cleanup() }
})

test('P0 旧版本遗留：session done 但 Run 仍 running 的孤儿记录，重启对账按真实终态恢复 succeeded 而非 HOST_RESTART', async () => {
  const env = makeEnv('p-legacy-done')
  try {
    env.addBot('a-bot', '小林')
    const w = env.work('旧版本已完成')
    const done = await run(env, { source: 'pm-tool', requestKey: 'legacy-done', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '旧记录', brief: 'x' })
    store.endSession(env.db, { id: done.session.id, status: 'done' })
    // 回退 Run/Assignment/WorkItem 到旧版本错误状态：running / active / in_progress，session 保持 done。
    const rawRun = env.db.db.prepare('SELECT * FROM control_runs WHERE id=?').get(done.run.id)
    const rd = JSON.parse(rawRun.data_json); rd.status = 'running'; delete rd.endedAt; delete rd.failureCode
    env.db.db.prepare("UPDATE control_runs SET status='running', ended_at=NULL, data_json=? WHERE id=?").run(JSON.stringify(rd), done.run.id)
    const rawAsg = env.db.db.prepare('SELECT * FROM assignments WHERE id=?').get(done.assignment.id)
    const ad = JSON.parse(rawAsg.data_json); ad.status = 'active'; delete ad.endedAt; delete ad.failureCode
    env.db.db.prepare("UPDATE assignments SET status='active', data_json=? WHERE id=?").run(JSON.stringify(ad), done.assignment.id)
    const rawWork = env.db.db.prepare('SELECT * FROM work_items WHERE id=?').get(w.item.id)
    const wd = JSON.parse(rawWork.data_json); wd.status = 'in_progress'
    env.db.db.prepare("UPDATE work_items SET status='in_progress', data_json=? WHERE id=?").run(JSON.stringify(wd), w.item.id)
    resetActorCache()
    const summary = reconcileStaleSessions(env.ctx, env.registry, env.deps)
    assert.equal(summary.interrupted, 0)
    assert.equal(summary.runsInterrupted || 0, 0, '已完成会话不能计入中断')
    assert.equal(summary.runsRecovered, 1)
    assert.equal(env.plane.repos.assignments.getRun(done.run.id).status, 'succeeded')
    assert.equal(env.plane.repos.assignments.getAssignment(done.assignment.id).status, 'completed')
    assert.equal(env.plane.repos.workItems.get(w.item.id).status, 'done')
  } finally { env.cleanup() }
})

test('P1 unknown 人工恢复：异常任务可查原因/会话/核对；确认未启动释放占用并可重新派单；确认已启动恢复关联', async () => {
  const env = makeEnv('p-unknown-manual')
  try {
    env.addBot('a-bot', '小林')
    env.addBot('b-bot', '小周')
    // 构造两个 unknown 遗留：一个预建会话 active，一个预建会话已提前 done。
    const makeUnknown = (work, key, rid, sessionStatus) => {
      const slice = store.createSlice(env.db, { key: 'manual-' + rid, title: '人工恢复-' + rid })
      store.updateSliceStatus(env.db, { id: slice.id, status: 'in_progress' })
      const request = {
        mode: 'direct', targetBotId: 'a-bot', workItemId: work.item.id, deliveryUnitId: work.unitId,
        taskType: 'implement', risk: 'quick', kind: 'implementation', role: '码农', action: '人工恢复', brief: 'x',
      }
      const hash = dispatchPayloadHash(request)
      env.db.db.prepare("INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,target_bot_id,work_item_id,delivery_unit_id,status,chosen_bot_id,result_json,created_at,updated_at) VALUES (?,?,?,?, 'direct','a-bot',?,?,'starting_host','a-bot',?,?,?)")
        .run(rid, env.db.projectId, key, hash, work.item.id, work.unitId, JSON.stringify({ taskType: 'implement', risk: 'quick', kind: 'implementation', role: '码农' }), new Date().toISOString(), new Date().toISOString())
      const session = store.createSession(env.db, { name: '码农-manual-' + rid + '-人工恢复', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-' + rid, runKey: 'unified:' + rid, context: { botId: 'a-bot', botRole: 'run', runKey: 'unified:' + rid } })
      if (sessionStatus === 'done') store.endSession(env.db, { id: session.id, status: 'done' })
      const reconciled = reconcileUnifiedDispatch(env.db, key)
      assert.equal(reconciled.unknown, true)
      return { slice, session, key, rid }
    }
    const w1 = env.work('待人工释放'); const u1 = makeUnknown(w1, 'manual-release', 'dr-manual-release', 'active')
    const w2 = env.work('待人工恢复'); const u2 = makeUnknown(w2, 'manual-recover', 'dr-manual-recover', 'active')
    const w3 = env.work('提前完成后恢复'); const u3 = makeUnknown(w3, 'manual-early-done', 'dr-manual-early-done', 'done')

    // 1) 异常任务列表 + 只读重新核对宿主（注入测试 probe；真实探针在 index.js）。
    const exceptions = listDispatchExceptions(env.db)
    assert.equal(exceptions.length, 3)
    const ex1 = exceptions.find((item) => item.requestKey === 'manual-release')
    assert.ok(ex1.occupancyReason.includes('未知'))
    assert.equal(ex1.session.id, u1.session.id)
    assert.equal(ex1.session.dshSessionId, 'dsh-dr-manual-release')
    let probeArgs
    registerUnifiedHostProbe(async (db, request, session) => { probeArgs = { requestKey: request.requestKey, sessionId: session && session.id }; return { state: 'not-live', found: false, live: false, dshSessionId: session && session.dshSessionId, note: '未发现 live Agent' } })
    try {
      const checked = await recheckUnifiedDispatch(env.db, 'manual-release')
      assert.equal(probeArgs.requestKey, 'manual-release')
      assert.equal(checked.probe.state, 'not-live')
      assert.equal(checked.request.status, 'unknown', '核对本身不改状态')
      assert.equal(checked.session.id, u1.session.id)
      assert.equal(env.db.listEvents({ kinds: ['dispatch/recheck'] }).length, 1)
    } finally { registerUnifiedHostProbe(null) }

    // 2) 确认未启动：释放占用，预建会话 ended，工作项 pending，可重新派单。
    const released = resolveUnknownDispatch(env.db, { requestKey: 'manual-release', decision: 'not_started', by: 'tester' })
    assert.equal(released.released, true)
    assert.equal(released.request.status, 'failed')
    assert.equal(released.request.errorCode, 'RELEASED_NOT_STARTED')
    assert.equal(store.getSession(env.db, u1.session.id).status, 'ended')
    assert.equal(env.plane.repos.workItems.get(w1.item.id).status, 'pending')
    assert.equal(env.db.listEvents({ kinds: ['dispatch/occupancy-released'] }).length, 1)
    assert.equal(listDispatchExceptions(env.db).some((item) => item.requestKey === 'manual-release'), false)
    const retry = await run(env, { source: 'pm-tool', requestKey: 'manual-release-retry', mode: 'direct', targetBotId: 'b-bot', workItemId: w1.item.id, risk: 'quick', action: '重新派单', brief: 'x' })
    assert.equal(retry.request.status, 'succeeded')
    assert.equal(retry.run.status, 'running')

    // 3) 确认已启动：恢复绑定，Run/Assignment 生成，占用释放为正常 in_progress。
    const recovered = resolveUnknownDispatch(env.db, { requestKey: 'manual-recover', decision: 'started', by: 'tester' })
    assert.equal(recovered.recoveredManually, true)
    assert.equal(recovered.request.status, 'succeeded')
    assert.equal(recovered.run.status, 'running')
    assert.equal(recovered.assignment.ownerBotId, 'a-bot')
    assert.equal(env.plane.repos.workItems.get(w2.item.id).status, 'in_progress')
    assert.equal(env.db.listEvents({ kinds: ['dispatch/manual-recovered'] }).length, 1)
    // 4) 提前 done 的 unknown 人工确认已启动：绑定后直接 succeeded/completed/done。
    const early = resolveUnknownDispatch(env.db, { requestKey: 'manual-early-done', decision: 'started' })
    assert.equal(early.run.status, 'succeeded')
    assert.equal(early.assignment.status, 'completed')
    assert.equal(env.plane.repos.workItems.get(w3.item.id).status, 'done')
  } finally { registerUnifiedHostProbe(null); env.cleanup() }
})

test('P1 调度模式切换：unknown 与 host_confirmed 都必须阻止切回 legacy；schedulerAudit 计入这些状态', async () => {
  const env = makeEnv('p-mode-inflight')
  try {
    env.addBot('a-bot', '小林')
    const w = env.work('未决状态阻断')
    const insert = (id, key, status) => env.db.db.prepare("INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,target_bot_id,work_item_id,delivery_unit_id,status,chosen_bot_id,result_json,created_at,updated_at) VALUES (?,?,?,?, 'direct','a-bot',?,?,?, 'a-bot','{}',?,?)")
      .run(id, env.db.projectId, key, 'h-' + id, w.item.id, w.unitId, status, new Date().toISOString(), new Date().toISOString())
    insert('dr-unknown-mode', 'unknown-mode', 'unknown')
    await assert.rejects(async () => setSchedulerMode(env.db, { mode: 'legacy', confirmed: true }), (error) => error.code === 'CONFLICT' && error.details.pending === 1 && error.details.byStatus.unknown === 1)
    assert.equal(schedulerMode(env.db), 'unified')
    env.db.db.prepare("DELETE FROM bot_dispatch_requests WHERE id='dr-unknown-mode'").run()
    insert('dr-confirmed-mode', 'confirmed-mode', 'host_confirmed')
    await assert.rejects(async () => setSchedulerMode(env.db, { mode: 'legacy', confirmed: true }), (error) => error.code === 'CONFLICT' && error.details.pending === 1 && error.details.byStatus.host_confirmed === 1)
    assert.equal(schedulerMode(env.db), 'unified')
    const audit = (await import('../../host/unified-dispatch.js')).schedulerAudit(env.db)
    assert.equal(audit.requests.host_confirmed, 1)
    assert.equal(audit.requests.total, 1)
    env.db.db.prepare("DELETE FROM bot_dispatch_requests WHERE id='dr-confirmed-mode'").run()
    // 没有未决意图且没有成功统一派单记录时，显式确认仍可回退。
    const back = setSchedulerMode(env.db, { mode: 'legacy', confirmed: true })
    assert.equal(back.changed, true)
    assert.equal(schedulerMode(env.db), 'legacy')
  } finally { env.cleanup() }
})
