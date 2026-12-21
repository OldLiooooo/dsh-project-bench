// Bot 统一迭代 I2：指定/自动共用执行链、意图幂等、真实宿主 ID 回填、并发/重启恢复（2026-12-20）。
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
import { executeUnifiedDispatch, reconcileUnifiedDispatch, getDispatchRequest, schedulerMode, setSchedulerMode, initializeSchedulerMode } from '../../host/unified-dispatch.js'
import { createPmTools } from '../../host/tools/pm-tools.js'
import { reconcileStaleSessions, resetActorCache } from '../../host/orchestration.js'
import { createDispatchGitRepo } from '../fixtures/dispatch-git-sandbox.mjs'
import * as lease from '../../workspaces/lease.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function setup(projectId = 'p-i2') {
  // ADR-0013：主树是系统临时目录里的干净 Git 仓库；写派单默认派生自己的分支/树，不写主树、不写本仓库。
  const repo = createDispatchGitRepo('wb-i2-')
  const root = repo.root
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId, projectName: projectId, root })
  const pm = projectApi.bindPmSession(db, { dshSessionId: 'dsh-pm-' + projectId })
  const plane = controlPlaneFor(db)
  const starts = []
  let nextStart = null
  const ctx = {
    logger: { warn: () => {}, info: () => {} },
    subagents: {
      startActivation: async (spec) => {
        starts.push(spec)
        if (nextStart) { const gate = nextStart; nextStart = null; await new Promise((resolve) => { gate.resolve = resolve }); return { id: spec.childId, status: 'running' } }
        return { id: spec.childId, status: 'running' }
      },
    },
  }
  const deps = { ctx, store, leases, project: projectApi, registry: { open: () => db, rootForWorkspace: () => ({ root, workspaceId: 'ws' }) } }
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
  function cleanup() { lease.resetLeases(); try { db.close() } catch { /* */ } repo.cleanup() }
  return { root, db, plane, pm, starts, ctx, deps, actor, parentAgent, addBot, work, cleanup, armGate() { const gate = {}; nextStart = gate; return gate } }
}

function run(env, input) {
  return executeUnifiedDispatch({ ctx: env.ctx, deps: env.deps, actor: env.actor, parentAgent: env.parentAgent, input })
}

test('I2 direct 点名 B 与自动首选 A 冲突：B 只由 B 执行；不合格零启动；auto 才选 A', async () => {
  const env = setup('p-direct')
  try {
    env.addBot('a-bot', '小林')
    env.addBot('b-bot', '小周')
    assert.equal(env.plane.snapshot().bots.filter((b) => b.projectMember && !b.id.startsWith('pm:')).length, 2)
    const wAuto = env.work('登录页')
    const auto = await run(env, { source: 'pm-tool', requestKey: 'req-auto', mode: 'auto', workItemId: wAuto.item.id, risk: 'quick', action: '实现登录页', brief: '实现并测试' })
    assert.equal(auto.chosen.botId, 'a-bot', '自动按确定性排序首选 A')
    assert.equal(auto.assignment.ownerBotId, 'a-bot')
    assert.equal(auto.run.dshSessionId, env.starts[0].childId, 'Run 绑定的是宿主实际创建返回的 DSH ID')
    assert.equal(auto.session.context.botId, 'a-bot')
    assert.equal(auto.session.context.botRole, 'run')
    assert.equal(store.getSession(env.db, auto.session.id).status, 'active')
    assert.equal(env.plane.repos.workItems.get(wAuto.item.id).status, 'in_progress')
    assert.equal(getDispatchRequest(env.db, 'req-auto').status, 'succeeded')
    assert.equal(env.starts.length, 1)

    const replay = await run(env, { source: 'pm-tool', requestKey: 'req-auto', mode: 'auto', workItemId: wAuto.item.id, risk: 'quick', action: '实现登录页', brief: '实现并测试' })
    assert.equal(replay.replayed, true)
    assert.equal(replay.created, false)
    assert.equal(replay.assignment.id, auto.assignment.id)
    assert.equal(replay.run.id, auto.run.id)
    assert.equal(env.starts.length, 1, '同键同内容不重复启动宿主')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 1)
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, 1)

    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'req-auto', mode: 'direct', targetBotId: 'b-bot', workItemId: wAuto.item.id, risk: 'quick', action: '实现登录页', brief: '实现并测试' }),
      (error) => error.code === 'REQUEST_CONTENT_CHANGED' && error.details.requestKey === 'req-auto' && /不同的派单内容/.test(error.message))
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'req-auto-second', mode: 'auto', workItemId: wAuto.item.id, risk: 'quick', action: '重试' }),
      (error) => error.code === 'CONFLICT' && error.details.code === 'WORK_ITEM_ALREADY_ASSIGNED')
    assert.equal(env.starts.length, 1)

    const wDirect = env.work('支付页')
    const direct = await run(env, { source: 'pm-tool', requestKey: 'req-direct', mode: 'direct', targetBotId: 'b-bot', workItemId: wDirect.item.id, risk: 'quick', action: '实现支付页', brief: '只由小周做' })
    assert.equal(direct.mode, 'direct')
    assert.equal(direct.chosen.botId, 'b-bot', '自动排序靠前的 A 不会被偷偷换回来')
    assert.equal(direct.assignment.ownerBotId, 'b-bot')
    assert.equal(direct.session.context.botId, 'b-bot')
    assert.equal(env.starts.length, 2)
    assert.equal(env.starts[1].childId, direct.run.dshSessionId)
    assert.ok(env.starts[1].prompt[0].text.includes('你只对 PM'), '仍用隔离执行会话，不是 Bot 主会话')

    env.addBot('c-bot', '快修', { maxRisk: 'quick' })
    const wBad = env.work('严格任务')
    const rowsBefore = env.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'req-bad', mode: 'direct', targetBotId: 'c-bot', workItemId: wBad.item.id, risk: 'standard', action: '实现', brief: 'x' }),
      (error) => error.code === 'TARGET_NOT_ELIGIBLE' && error.details.reason === 'CAPABILITY_OR_RISK' && error.details.alternatives.includes('a-bot'))
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'req-ghost', mode: 'direct', targetBotId: 'ghost', workItemId: wBad.item.id, risk: 'quick' }),
      (error) => error.code === 'NOT_FOUND' && error.details.reason === 'TARGET_NOT_MEMBER')
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'req-conflict', mode: 'auto', targetBotId: 'b-bot', workItemId: wBad.item.id, risk: 'quick' }), { code: 'INVALID' })
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n, rowsBefore, '不合格点名连意图都不落库')
    assert.equal(env.starts.length, 2, '不合格/被拒请求零宿主启动')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM assignments WHERE work_item_id=?').get(wBad.item.id).n, 0)
    assert.equal(env.plane.repos.workItems.get(wBad.item.id).status, 'pending')
  } finally { env.cleanup() }
})

test('I2 双击/重复回调并发：服务端只允许一次有效宿主启动；同一 Bot 可并行不同工作项且主会话不动', async () => {
  const env = setup('p-parallel')
  try {
    env.addBot('a-bot', '小林')
    const main = env.plane.bindBotSession({ botId: 'a-bot', dshSessionId: 'dsh-main-a' })
    const w1 = env.work('并行一')
    const w2 = env.work('并行二')
    const gate = env.armGate()
    const input1 = { source: 'pm-tool', requestKey: 'double-click-1', mode: 'direct', targetBotId: 'a-bot', workItemId: w1.item.id, risk: 'quick', action: '并行一实现', brief: 'b1' }
    const p1 = run(env, input1)
    await Promise.resolve()
    assert.equal(env.starts.length, 1, '第一次请求已到宿主启动门')
    const p2 = run(env, input1)
    // I6：宿主还没确认，第二次提交必须明确“启动确认中”，不能提前返回 succeeded / Run running。
    await assert.rejects(p2, (error) => error.code === 'DISPATCH_START_PENDING' && error.details.status === 'starting_host')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0, '未确认前不能有 Assignment 成功记录')
    gate.resolve()
    const first = await p1
    assert.equal(env.starts.length, 1, '双击只调用一次宿主 startActivation')
    assert.equal(first.assignment.id, 'asg-' + first.request.id)
    const afterConfirm = await run(env, input1)
    assert.equal(afterConfirm.replayed, true, '宿主确认完成后同键重放同一 Run')
    assert.equal(afterConfirm.assignment.id, first.assignment.id)
    assert.equal(afterConfirm.run.id, first.run.id)
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM assignments WHERE work_item_id=?').get(w1.item.id).n, 1)
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM control_runs WHERE idempotency_key=?').get('dispatch:double-click-1').n, 1)
    assert.equal(env.db.db.prepare("SELECT COUNT(*) n FROM sessions WHERE run_key=?").get(first.request.result.runId && 'unified:' + first.request.id).n, 1)

    // I8：默认单方向模式下，同一 Bot 不能在已有工作时再接另一方向。
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'parallel-item-2', mode: 'direct', targetBotId: 'a-bot', workItemId: w2.item.id, risk: 'quick', action: '并行二实现', brief: 'b2' }),
      (error) => error.code === 'PARALLEL_WORK_DISABLED' && error.details.reason === 'PARALLEL_SAME_BOT_DISABLED')
    assert.equal(env.starts.length, 1, '未由 PM 启用并行前不启动第二个方向')
    // 由 PM 显式决定启用多方向并行后，同一 Bot 的另一个工作项：正常再启动一个独立 Run；主会话不参与、不被占用。
    env.db.setMeta('execution.parallelSameBot', 'true')
    const secondJob = await run(env, { source: 'pm-tool', requestKey: 'parallel-item-2', mode: 'direct', targetBotId: 'a-bot', workItemId: w2.item.id, risk: 'quick', action: '并行二实现', brief: 'b2' })
    assert.notEqual(secondJob.session.id, first.session.id)
    assert.notEqual(secondJob.run.id, first.run.id)
    assert.equal(env.starts.length, 2)
    assert.equal(env.plane.repos.assignments.getRun(secondJob.run.id).status, 'running')
    assert.equal(env.plane.repos.assignments.getRun(first.run.id).status, 'running')
    assert.equal(store.getSession(env.db, main.id).status, 'active')
    const activeRuns = store.listSessions(env.db, { kind: 'task', status: 'active' }).filter((row) => row.context.botRole === 'run')
    assert.equal(activeRuns.length, 2, '两个执行会话都属于 Run，不占 Bot 主会话')
    assert.ok(activeRuns.every((row) => row.context.botId === 'a-bot'))
    assert.equal(env.plane.snapshot().botSessions.find((row) => row.botId === 'a-bot').sessionId || env.plane.snapshot().botSessions.find((row) => row.botId === 'a-bot').dshSessionId, 'dsh-main-a')
  } finally { env.cleanup() }
})

test('I2 确认启动失败：释放本次租约/会话，不展示执行中；重复键重放失败；重启先对账不盲启', async () => {
  const env = setup('p-recovery')
  try {
    env.addBot('a-bot', '小林')
    const w = env.work('失败重试')
    const original = env.ctx.subagents.startActivation
    env.ctx.subagents.startActivation = async (spec) => { env.starts.push(spec); throw new Error('host down') }
    const input = { source: 'pm-tool', requestKey: 'fail-key', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '失败启动', brief: 'x' }
    await assert.rejects(run(env, input), (error) => error.code === 'SPAWN_FAILED' && /host down/.test(error.message))
    assert.equal(env.starts.length, 1)
    assert.equal(getDispatchRequest(env.db, 'fail-key').status, 'failed')
    assert.equal(getDispatchRequest(env.db, 'fail-key').errorCode, 'SPAWN_FAILED')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0)
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, 0)
    const failedRows = store.listSessions(env.db, { kind: 'task' }).filter((row) => row.context.runKey)
    assert.equal(failedRows.length, 1)
    assert.equal(failedRows[0].status, 'failed', '已确认启动失败的执行会话不得仍显示 active')
    assert.equal(leases.listLeases(env.db).length, 0, '失败释放本次租约')
    await assert.rejects(run(env, input), (error) => error.code === 'SPAWN_FAILED' && error.details.replayed === true)
    assert.equal(env.starts.length, 1, '同键重试不再次调用宿主')
    assert.equal(env.plane.repos.workItems.get(w.item.id).status, 'pending')

    // 新请求键可在失败后重试成功（历史失败保留）。
    env.ctx.subagents.startActivation = original
    const retry = await run(env, { ...input, requestKey: 'retry-key' })
    assert.equal(retry.request.status, 'succeeded')
    assert.equal(env.starts.length, 2)
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests WHERE status=\'failed\'').get().n, 1)

    // 审计 P0-3：意图 starting_host + 本地预建 active 会话，但宿主从未确认。重启对账不得凭本地行返回成功。
    const wr = env.work('崩溃恢复')
    const requestId = 'dr-recover-fixed'
    const requestKey = 'recover-key'
    const slice = store.createSlice(env.db, { key: 'recover-slice', title: '恢复切片' })
    store.updateSliceStatus(env.db, { id: slice.id, status: 'in_progress' })
    env.db.db.prepare("INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,target_bot_id,work_item_id,delivery_unit_id,status,chosen_bot_id,result_json,created_at,updated_at) VALUES (?,?,?,?, 'direct','a-bot',?,?,'starting_host','a-bot',?,?,?)")
      .run(requestId, env.db.projectId, requestKey, 'hash-recover', wr.item.id, wr.unitId, JSON.stringify({ taskType: 'implement', risk: 'quick', kind: 'implementation', role: '码农' }), new Date().toISOString(), new Date().toISOString())
    const recoveredSession = store.createSession(env.db, {
      name: '码农-recover-slice-崩溃恢复', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-recovered-real',
      runKey: 'unified:' + requestId, context: { botId: 'a-bot', botRole: 'run', runKey: 'unified:' + requestId },
    })
    const startsBefore = env.starts.length
    const reconciled = reconcileUnifiedDispatch(env.db, requestKey)
    assert.equal(reconciled.unknown, true, '本地 active 会话不能冒充宿主确认')
    assert.equal(reconciled.error.code, 'HOST_START_UNKNOWN')
    assert.equal(getDispatchRequest(env.db, requestKey).status, 'unknown')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM assignments WHERE work_item_id=?').get(wr.item.id).n, 0, '未确认意图不得生成 Assignment')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM control_runs WHERE id=?').get('run-' + requestId).n, 0, '未确认意图不得生成 Run')
    assert.equal(env.plane.repos.workItems.get(wr.item.id).status, 'pending', '工作项保持 pending，但由 unknown 意图继续预占')
    assert.equal(env.starts.length, startsBefore, '重启对账绝不重新调用宿主启动')
    await assert.rejects(run(env, { source: 'pm-tool', requestKey: 'another-key', mode: 'direct', targetBotId: 'a-bot', workItemId: wr.item.id, risk: 'quick' }),
      (error) => error.code === 'CONFLICT' && error.details.code === 'WORK_ITEM_ALREADY_ASSIGNED' && error.details.inFlightStatus === 'unknown')
    assert.equal(env.starts.length, startsBefore, 'unknown 占用期间不另启第二次')
    const again = reconcileUnifiedDispatch(env.db, requestKey)
    assert.equal(again.unknown, true)
    assert.equal(again.request.status, 'unknown')

    // 显式模拟“宿主的 startActivation 已返回但回填前崩溃”：先落 host_confirmed 证据，重开对账可补绑定，不重新启动。
    const wr2 = env.work('已确认回填')
    const rid2 = 'dr-confirmed-fixed'
    env.db.db.prepare("INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,target_bot_id,work_item_id,delivery_unit_id,status,chosen_bot_id,result_json,created_at,updated_at,host_confirmed_at) VALUES (?,?,?,?, 'direct','a-bot',?,?,'host_confirmed','a-bot',?,?,?,?)")
      .run(rid2, env.db.projectId, 'confirmed-key', 'hash-confirmed', wr2.item.id, wr2.unitId, JSON.stringify({ taskType: 'implement', risk: 'quick', kind: 'implementation', role: '码农' }), new Date().toISOString(), new Date().toISOString(), new Date().toISOString())
    const confirmedSession = store.createSession(env.db, {
      name: '码农-recover-slice-回填', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-confirmed-real',
      runKey: 'unified:' + rid2, context: { botId: 'a-bot', botRole: 'run', runKey: 'unified:' + rid2 },
    })
    const recovered = reconcileUnifiedDispatch(env.db, 'confirmed-key')
    assert.equal(recovered.reconciled, true)
    assert.equal(recovered.recovered, true)
    assert.equal(recovered.assignment.id, 'asg-' + rid2)
    assert.equal(recovered.run.id, 'run-' + rid2)
    assert.equal(recovered.run.dshSessionId, 'dsh-confirmed-real')
    assert.equal(recovered.session.id, confirmedSession.id)
    assert.equal(getDispatchRequest(env.db, 'confirmed-key').status, 'succeeded')
    assert.equal(env.starts.length, startsBefore, '有宿主确认证据的重启恢复也只补绑定')
  } finally { env.cleanup() }
})

test('I2 旧工具转换：session_spawn_task 持久映射到 WorkItem；点名 B 只归 B；QA 自动排除实现者并走 project-qa', async () => {
  const env = setup('p-legacy-tools')
  try {
    initializeSchedulerMode(env.db)
    env.addBot('a-bot', '小林')
    env.addBot('b-bot', '小周')
    const slice = store.createSlice(env.db, { key: 'refund', title: '退款', acceptance: { criteria: ['资金守恒'] } })
    store.updateSliceStatus(env.db, { id: slice.id, status: 'in_progress' })
    const task = store.createTask(env.db, { sliceId: slice.id, title: '实现退款', acceptance: { criteria: ['资金守恒'] } })
    const tools = Object.fromEntries(createPmTools(env.ctx, env.deps).map((tool) => [tool.name, tool]))
    const exec = { agent: env.parentAgent, signal: new AbortController().signal }
    assert.equal(typeof tools.dispatch_work_item, 'object')
    const out = await tools.session_spawn_task.execute({
      role: '码农', sliceId: slice.id, taskId: task.id, action: '实现退款', prompt: '实现退款并自测', mode: 'direct', targetBotId: 'b-bot', risk: 'quick', requestKey: 'legacy-direct-b',
    }, exec, env.actor, env.deps, env.ctx)
    assert.equal(out.assignedBotId, 'b-bot', '旧工具的新参数被转换后由统一服务强制')
    assert.equal(out.mode, 'direct')
    assert.equal(out.name.startsWith('码农-refund-'), true)
    assert.ok(out.assignmentId && out.runId && out.dshSessionId, '统一工具结果缺链路：' + JSON.stringify(out))
    const map = JSON.parse(env.db.getMeta('migration.idmap'))
    const taskMap = map.find((row) => row.oldType === 'task' && row.oldId === task.id && row.newType === 'work-item')
    assert.ok(taskMap, '旧任务→工作项映射已持久化')
    const item = env.plane.repos.workItems.get(taskMap.newId)
    assert.equal(item.deliveryUnitId, 'du-' + slice.id)
    assert.equal(env.plane.repos.assignments.getAssignment(out.assignmentId).ownerBotId, 'b-bot')
    const replay = await tools.session_spawn_task.execute({
      role: '码农', sliceId: slice.id, taskId: task.id, action: '实现退款', prompt: '实现退款并自测', mode: 'direct', targetBotId: 'b-bot', risk: 'quick', requestKey: 'legacy-direct-b',
    }, exec, env.actor, env.deps, env.ctx)
    assert.equal(replay.replayed, true)
    assert.equal(env.starts.length, 1, '旧工具转换后仍只启动一次')

    // b 实现了退款；直接点名实现者做验收必须明确失败、零启动；自动验收排除实现者并走独立 preset。
    const rowsBefore = env.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n
    await assert.rejects(tools.session_spawn_qa.execute({
      sliceId: slice.id, action: '退款验收', prompt: '独立验收资金守恒', mode: 'direct', targetBotId: 'b-bot', risk: 'quick', requestKey: 'qa-self',
    }, exec, env.actor, env.deps, env.ctx), (error) => error.code === 'INDEPENDENCE_CONFLICT' && error.details.targetBotId === 'b-bot')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n, rowsBefore)
    assert.equal(env.starts.length, 1, '实现者被点名验收时零启动')
    const qa = await tools.session_spawn_qa.execute({
      sliceId: slice.id, action: '退款验收', prompt: '独立验收资金守恒', mode: 'auto', risk: 'quick', requestKey: 'qa-auto',
    }, exec, env.actor, env.deps, env.ctx)
    assert.equal(qa.assignedBotId, 'a-bot', '自动验收排除刚承担实现的 B，选择独立的 A')
    assert.equal(qa.session.kind, 'qa')
    assert.equal(env.starts.length, 2)
    assert.equal(env.starts[1].agentPreset, 'project-qa', '仍走独立 QA preset，不降级成普通任务会话')
    const qaAssignment = env.plane.repos.assignments.getAssignment(qa.assignmentId)
    assert.equal(qaAssignment.kind, 'qa')
    assert.equal(qaAssignment.ownerBotId, 'a-bot')
    assert.equal(store.getSession(env.db, qa.session.id).context.botRole, 'run')
    await assert.rejects(async () => setSchedulerMode(env.db, { mode: 'legacy', confirmed: true }), (error) => error.code === 'CONFLICT' && error.details.code === 'UNIFIED_HISTORY_EXISTS')
  } finally { env.cleanup() }
})

test('I2 重启对账：已启动 Run 的执行会话失联 → Run/Assignment failed、工作项释放，可新键重试', async () => {
  const env = setup('p-restart-run')
  try {
    env.addBot('a-bot', '小林')
    const w = env.work('重启中的执行')
    const first = await run(env, { source: 'pm-tool', requestKey: 'before-restart', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '重启前执行', brief: 'x' })
    assert.equal(first.run.status, 'running')
    assert.equal(env.plane.repos.assignments.getAssignment(first.assignment.id).status, 'active')
    assert.equal(env.plane.repos.workItems.get(w.item.id).status, 'in_progress')
    // 真实宿主重启后活动 Agent 列表为空；对账只读库并标记中断，不调用 startActivation。
    resetActorCache()
    const registry = { listProjects: () => [{ workspaceId: 'ws', root: env.root, exists: true }], open: () => env.db, rootForWorkspace: () => ({ root: env.root, workspaceId: 'ws' }) }
    const summary = reconcileStaleSessions(env.ctx, registry, env.deps)
    assert.equal(summary.interrupted, 1)
    assert.equal(summary.runsInterrupted, 1)
    assert.equal(store.getSession(env.db, first.session.id).status, 'interrupted')
    assert.equal(store.getSession(env.db, first.session.id).failureCode, 'HOST_RESTART')
    const failedRun = env.plane.repos.assignments.getRun(first.run.id)
    assert.equal(failedRun.status, 'failed', 'control_runs 必须同步失败，不能继续显示 running')
    assert.equal(failedRun.failureCode, 'HOST_RESTART')
    const failedAssignment = env.plane.repos.assignments.getAssignment(first.assignment.id)
    assert.equal(failedAssignment.status, 'failed')
    assert.equal(failedAssignment.ownerBotId, 'a-bot', '失败历史归属仍可追溯')
    assert.equal(env.plane.repos.workItems.get(w.item.id).status, 'pending', '失联后释放工作项占用')
    assert.equal(leases.listLeases(env.db).length, 0)
    assert.equal(env.db.listEvents({ kinds: ['dispatch/run-interrupted'] }).length, 1)
    assert.equal(env.starts.length, 1, '对账不重新启动宿主')
    // 原请求键仍重放已确认的启动事实/同一 Run，不会重复启动；新请求键可作为重试重新派单。
    const replay = await run(env, { source: 'pm-tool', requestKey: 'before-restart', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '重启前执行', brief: 'x' })
    assert.equal(replay.run.id, first.run.id)
    assert.equal(replay.replayed, true)
    assert.equal(env.starts.length, 1)
    const retry = await run(env, { source: 'pm-tool', requestKey: 'after-restart', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '重启后重试', brief: 'y' })
    assert.notEqual(retry.run.id, first.run.id)
    assert.equal(retry.run.status, 'running')
    assert.equal(env.starts.length, 2)
    // 再次对账是幂等的：已 failed 的旧 Run 不重复计数/改写。
    const again = reconcileStaleSessions(env.ctx, registry, env.deps)
    assert.equal(again.interrupted, 1, '只中断第二次的新执行')
    assert.equal(env.plane.repos.assignments.getRun(first.run.id).status, 'failed')
    assert.equal(env.plane.repos.assignments.getRun(retry.run.id).status, 'failed')
    // 兼容旧版本遗留：sessions 上一次重启已 interrupted，但 Run/Assignment 仍 active。对账必须补同步而不是视而不见。
    const rawRun = env.db.db.prepare('SELECT * FROM control_runs WHERE id=?').get(first.run.id)
    const rd = JSON.parse(rawRun.data_json); rd.status = 'running'; delete rd.endedAt; delete rd.failureCode
    env.db.db.prepare("UPDATE control_runs SET status='running', ended_at=NULL, data_json=? WHERE id=?").run(JSON.stringify(rd), first.run.id)
    const rawAsg = env.db.db.prepare('SELECT * FROM assignments WHERE id=?').get(first.assignment.id)
    const ad = JSON.parse(rawAsg.data_json); ad.status = 'active'; delete ad.endedAt; delete ad.failureCode
    env.db.db.prepare("UPDATE assignments SET status='active', data_json=? WHERE id=?").run(JSON.stringify(ad), first.assignment.id)
    const rawWork = env.db.db.prepare('SELECT * FROM work_items WHERE id=?').get(w.item.id)
    const wd = JSON.parse(rawWork.data_json); wd.status = 'in_progress'
    env.db.db.prepare("UPDATE work_items SET status='in_progress', data_json=? WHERE id=?").run(JSON.stringify(wd), w.item.id)
    const repaired = reconcileStaleSessions(env.ctx, registry, env.deps)
    assert.equal(repaired.runsInterrupted, 1, '已中断会话对应的 active Run 也要补同步')
    assert.equal(env.plane.repos.assignments.getRun(first.run.id).status, 'failed')
    assert.equal(env.plane.repos.assignments.getAssignment(first.assignment.id).status, 'failed')
    assert.equal(env.plane.repos.workItems.get(w.item.id).status, 'pending')
  } finally { env.cleanup() }
})

test('I2 调度模式：新项目默认 unified，旧项目默认 legacy，切回旧路径需显式确认且未决意图存在时阻断', () => {
  const a = setup('p-mode-new')
  const b = new ProjectDb(join(a.root, 'legacy', 'project.db'), { projectId: 'p-mode-old', projectName: 'old', root: join(a.root, 'legacy') })
  try {
    assert.equal(schedulerMode(a.db), 'legacy', '直接构造的旧库不会静默改模式')
    assert.equal(initializeSchedulerMode(a.db), 'unified')
    assert.equal(setSchedulerMode(a.db, { mode: 'legacy', confirmed: true }).changed, true)
    assert.equal(schedulerMode(a.db), 'legacy')
    assert.equal(schedulerMode(b), 'legacy')
    assert.throws(() => setSchedulerMode(a.db, { mode: 'bogus' }), { code: 'INVALID' })
    assert.equal(setSchedulerMode(a.db, { mode: 'unified', expectedMode: 'legacy' }).changed, true)
    assert.throws(() => setSchedulerMode(a.db, { mode: 'legacy' }), { code: 'MISSING_PREREQUISITE' })
    const row = { id: 'dr-pending-mode', projectId: 'p-mode-new', requestKey: 'pending' }
    a.db.db.prepare("INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,work_item_id,delivery_unit_id,status,created_at,updated_at) VALUES (?,?,?,?, 'auto',?,?,'starting_host',?,?)")
      .run(row.id, a.db.projectId, row.requestKey, 'h', 'wi-x', 'du-x', new Date().toISOString(), new Date().toISOString())
    assert.throws(() => setSchedulerMode(a.db, { mode: 'legacy', confirmed: true }), { code: 'CONFLICT' })
    assert.equal(schedulerMode(a.db), 'unified')
    assert.ok(a.db.listEvents({ kinds: ['scheduler/mode-changed'] }).length >= 2)
  } finally { a.cleanup(); try { b.close() } catch { /* */ } }
})
