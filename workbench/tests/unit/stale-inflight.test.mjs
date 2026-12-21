// 平台缺陷 task-e80713d9：工作台 stale 阈值 30min < code 档 gate 28–55min。
//
// 现场（2026-12-09）：code 档 gate 是**一次** pwsh/bash 调用跑完 28–55 分钟，期间没有任何
// step，于是唯一的心跳写入点 agent/pre-step（session-hooks.js）一次都不写。旧的 30 分钟阈值
// 把正在干活的会话判成 stale，session_spawn_task 的接替分支（orchestration.js:443-470）
// 接着把它标 HEARTBEAT_TIMEOUT 并 releaseLeasesOfSession —— 唯一索引随之放行，
// 第二个会话被放进来抢同一棵工作树。
//
// 这个文件钉三件事：①长任务不判 stale（在飞豁免）②真死会话仍能回收（豁免有上限）
// ③阈值可配置。其中 6/7 两个用例走的是**真实派单入口**（session_spawn_task），
// 不是绕过入口直接调 sessionLiveness —— 旁路用例会让修好的缺陷看起来又坏了。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as leases from '../../host/leases.js'
import { createToolDeps, registerTools } from '../../host/tools/index.js'
import { registerSessionHooks } from '../../host/session-hooks.js'
import { executeUnifiedDispatch } from '../../host/unified-dispatch.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { resetLeases } from '../../workspaces/lease.js'
import { createDispatchGitRepo } from '../fixtures/dispatch-git-sandbox.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENV_KEYS = ['DSH_WORKBENCH_STALE_SESSION_MS', 'DSH_WORKBENCH_STALE_IN_FLIGHT_MS']
const MIN = 60 * 1000

/** 保存/清空会影响阈值的环境变量：用例不该受跑测试的机器上环境变量影响。 */
function withCleanEnv(fn) {
  return function () {
    const saved = {}
    for (const key of ENV_KEYS) { saved[key] = process.env[key]; delete process.env[key] }
    try { return fn() } finally {
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  }
}

function env() {
  // ADR-0013：真实入口的正向必须以可核实的 Git 主树为源；写 Run 只落派生方向树。
  const repo = createDispatchGitRepo('wb-inflight-')
  const root = repo.root
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-inflight', projectName: '在飞', root })
  const registrations = []
  const activations = []
  const services = {}
  const listeners = {}
  const ctx = {
    services,
    get: (name) => services[name],
    tools: { register: (definition, options) => { registrations.push({ definition, options }); return () => {} } },
    logger: { info: () => {}, warn: () => {} },
    on: (name, handler) => { (listeners[name] = listeners[name] || []).push(handler); return () => {} },
    inject: () => {},
    effect: (fn) => fn(),
    // 只读目录不可用（返回 undefined）= 「投递能不能判断不知道」：
    // 这样接替与否完全由心跳/在飞口径决定，正是本缺陷所在的那条分支。
    subagents: {
      startActivation: async (spec) => { activations.push(spec); return { childId: spec.childId, result: Promise.resolve({ output: 'ok' }), dispose: async () => {} } },
      sendMessage: async () => 'message-1',
    },
    agents: { get: () => undefined, list: () => [] },
  }
  const registry = {
    rootForWorkspace: () => ({ workspaceId: 'ws-inflight', root, title: '工作区' }),
    open: () => db,
    ensure: () => db,
    listProjects: () => [{ workspaceId: 'ws-inflight', root, title: '工作区', exists: true, initialized: true }],
    projectJson: () => ({ exportMap: {} }),
    closeAll: () => {},
  }
  const bus = { emit: () => {}, subscribe: () => () => {} }
  const deps = createToolDeps(ctx, registry, bus)
  registerTools(ctx, registry, bus)
  return {
    root, db, registry, bus, ctx, deps, registrations, activations, listeners,
    callTool: async function (name, args, agent) {
      const found = registrations.find((item) => item.definition.name === name)
      assert.ok(found, '工具应已注册：' + name)
      return found.definition.execute(args, { agent, signal: new AbortController().signal })
    },
    dispose() {
      resetLeases()
      try { db.close() } catch (error) { /* closed */ }
      repo.cleanup()
    },
  }
}

function agentFor(sessionId, cwd, preset) {
  return { session: { id: sessionId, header: { cwd, agentPreset: preset } } }
}

function seedProject(fx) {
  const slice = store.createSlice(fx.db, { key: 'stale-fix', title: '在飞豁免', type: 'workitem' })
  const pmRow = store.createSession(fx.db, { kind: 'pm', dshSessionId: 'dsh-pm-stale', provider: 'deepseek', model: 'deepseek-v4' })
  const taskRow = store.createSession(fx.db, {
    name: '码农-' + slice.key + '-跑gate', kind: 'task', role: '码农', sliceId: slice.id,
    dshSessionId: 'dsh-task-stale', provider: 'deepseek', model: 'deepseek-v4',
  })
  leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: taskRow.id, reason: 'test' })
  return {
    slice,
    pm: { row: pmRow, agent: agentFor('dsh-pm-stale', fx.root, 'project-office') },
    task: { row: taskRow, agent: agentFor('dsh-task-stale', fx.root, 'project-task') },
  }
}

/** 把心跳时间推到 minutesAgo 分钟前（模拟「这段时间没有任何 step」）。 */
function rewindHeartbeat(fx, sessionId, minutesAgo) {
  fx.db.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
    .run(new Date(Date.now() - minutesAgo * MIN).toISOString(), sessionId)
}

// ---------------------------------------------------------------------------
// 1. 阈值本身的取值约束
// ---------------------------------------------------------------------------

test('默认阈值必须覆盖 code 档 gate 实测上限（28–55 分钟），且不是在飞豁免的替代品', withCleanEnv(function () {
  const GATE_UPPER_MS = 55 * MIN
  assert.ok(
    store.DEFAULT_STALE_SESSION_MS > GATE_UPPER_MS,
    '默认 stale 阈值必须 > gate 上限 55 分钟，否则长 gate 期间必然误判：'
      + store.DEFAULT_STALE_SESSION_MS / MIN + ' 分钟',
  )
  assert.equal(store.DEFAULT_STALE_SESSION_MS, 90 * MIN, '默认值为 90 分钟（55min + 余量）')
  assert.ok(
    store.DEFAULT_STALE_IN_FLIGHT_MS > store.DEFAULT_STALE_SESSION_MS,
    '在飞豁免上限必须大于 stale 基线，否则豁免在基线之后立刻失效、等于没修',
  )
}))

// ---------------------------------------------------------------------------
// 2. 长任务不判 stale（在飞豁免）—— 变异检验的靶子
// ---------------------------------------------------------------------------

test('长任务期间不判 stale：超过新阈值但工具还在跑 → alive，且能说出原因（旧行为必红）', withCleanEnv(function () {
  const fx = env()
  try {
    const { task } = seedProject(fx)

    // (a) 阈值的直接效果：40 分钟无心跳、没有在飞工具 —— 旧行为（30 分钟）下这是 stale，
    //     现在不该再因为「跑完一条 gate 的时长」被判死。
    rewindHeartbeat(fx, task.row.id, 40)
    const byThreshold = store.sessionLiveness(store.getSession(fx.db, task.row.id))
    assert.equal(byThreshold.state, 'alive', '40 分钟无心跳不得再判 stale：' + JSON.stringify(byThreshold))
    assert.equal(
      store.sessionLiveness(store.getSession(fx.db, task.row.id), { staleMs: 30 * MIN }).state,
      'stale',
      '拿旧阈值 30 分钟算就是 stale —— 这正是修之前的误判',
    )

    // (b) 在飞豁免（本缺陷的主修法）：心跳已超过新阈值 90 分钟，但工具还没返回 ——
    //     只可能是「在干活」，不能判死。旧行为（30 分钟、无比信号）在这里必红。
    rewindHeartbeat(fx, task.row.id, 100)
    store.markToolInFlight(fx.db, task.row.id, 'pwsh', new Date(Date.now() - 95 * MIN).toISOString())
    const inFlight = store.sessionLiveness(store.getSession(fx.db, task.row.id))
    assert.equal(inFlight.state, 'alive', '在飞工具期间不得判 stale：' + JSON.stringify(inFlight))
    assert.equal(inFlight.reason, 'tool-in-flight', '要能说出「为什么判活着」，而不是靠阈值放过')
    assert.equal(inFlight.inFlight && inFlight.inFlight.tool, 'pwsh', '在飞标记要带工具名，便于排障')
    assert.ok(inFlight.ageMs > store.DEFAULT_STALE_SESSION_MS, '前提：心跳确实已超过基线阈值')
  } finally { fx.dispose() }
}))

// ---------------------------------------------------------------------------
// 3. 真死会话仍可回收（豁免有上限）
// ---------------------------------------------------------------------------

test('真死会话仍能回收：在飞标记超过豁免上限 / 根本没有在飞且超阈值 → stale', withCleanEnv(function () {
  const fx = env()
  try {
    const { task } = seedProject(fx)
    // (a) 死在工具里：在飞标记一直没被清（agent/pre-step 永远不会再来），但已超过豁免上限
    rewindHeartbeat(fx, task.row.id, 200)
    store.markToolInFlight(fx.db, task.row.id, 'bash', new Date(Date.now() - (store.DEFAULT_STALE_IN_FLIGHT_MS + 5 * MIN)).toISOString())
    const deadInTool = store.sessionLiveness(store.getSession(fx.db, task.row.id))
    assert.equal(deadInTool.state, 'stale', '在飞标记不能变成「永不回收」：' + JSON.stringify(deadInTool))

    // (b) 没有在飞标记，只是很久没动静：照旧回收
    store.clearToolInFlight(fx.db, task.row.id)
    rewindHeartbeat(fx, task.row.id, 200)
    assert.equal(store.sessionLiveness(store.getSession(fx.db, task.row.id)).state, 'stale', '真死会话必须还能被判定失联')

    // (c) 在飞标记格式坏掉（人手改了库/老数据）→ 不能因此永远活着，按无在飞处理
    fx.db.db.prepare('UPDATE sessions SET context_json = ? WHERE id = ?').run('{"inFlightTool":"garbage"}', task.row.id)
    assert.equal(store.sessionLiveness(store.getSession(fx.db, task.row.id)).state, 'stale', '坏标记不得当成有效在飞')
  } finally { fx.dispose() }
}))

// ---------------------------------------------------------------------------
// 4. 阈值可配置
// ---------------------------------------------------------------------------

test('阈值可配置：环境变量与 options 都能改口径，显式负值仍原样生效', withCleanEnv(function () {
  const fx = env()
  try {
    const { task } = seedProject(fx)
    rewindHeartbeat(fx, task.row.id, 40)
    const row = () => store.getSession(fx.db, task.row.id)

    // 默认（90min）：40 分钟算活着
    assert.equal(store.sessionLiveness(row()).state, 'alive')

    // 环境变量收紧到 10 分钟：同一个会话立刻变成 stale（部署侧可调，不必改代码）
    process.env.DSH_WORKBENCH_STALE_SESSION_MS = String(10 * MIN)
    assert.equal(store.resolveStaleSessionMs(), 10 * MIN, '环境变量应生效')
    assert.equal(store.sessionLiveness(row()).state, 'stale', '阈值收紧后同一会话应判 stale')

    // 环境变量配成 0/负数 → 忽略（否则一次误配置会把全站会话判死）
    process.env.DSH_WORKBENCH_STALE_SESSION_MS = '0'
    assert.equal(store.resolveStaleSessionMs(), store.DEFAULT_STALE_SESSION_MS, '0 是误配置，必须被忽略')
    delete process.env.DSH_WORKBENCH_STALE_SESSION_MS

    // 调用方显式传值优先级最高；负数/0 原样生效（测试用它们模拟「很久没动」）
    assert.equal(store.sessionLiveness(row(), { staleMs: 200 * MIN }).state, 'alive')
    assert.equal(store.sessionLiveness(row(), { staleMs: -1 }).state, 'stale')
  } finally { fx.dispose() }
}))

// ---------------------------------------------------------------------------
// 5. 写侧闭环：标记不污染 context 的其它字段
// ---------------------------------------------------------------------------

test('在飞标记只动自己那个键：json_set/json_remove 不覆盖 context 里的其它字段', withCleanEnv(function () {
  const fx = env()
  try {
    const { task } = seedProject(fx)
    // PM 轮换/交接也会写这一列 —— 读改写会互相覆盖，所以必须原子改写
    fx.db.db.prepare('UPDATE sessions SET context_json = ? WHERE id = ?')
      .run(JSON.stringify({ handover: '别丢', fenceEpoch: 7 }), task.row.id)

    assert.ok(store.markToolInFlight(fx.db, task.row.id, 'pwsh'), 'markToolInFlight 应返回时间戳')
    let context = store.getSession(fx.db, task.row.id).context
    assert.equal(context.handover, '别丢', '不得覆盖其它 context 字段')
    assert.equal(context.fenceEpoch, 7, '不得覆盖栅栏令牌')
    assert.equal(context[store.IN_FLIGHT_TOOL_KEY].tool, 'pwsh')
    assert.ok(Date.parse(context[store.IN_FLIGHT_TOOL_KEY].startedAt), 'startedAt 必须可解析')

    assert.equal(store.clearToolInFlight(fx.db, task.row.id), true)
    context = store.getSession(fx.db, task.row.id).context
    assert.equal(context[store.IN_FLIGHT_TOOL_KEY], undefined, '清除后不得残留标记')
    assert.equal(context.handover, '别丢', '清除也不得影响其它字段')

    // 不存在的会话：静默失败（观测语义，不抛）
    assert.equal(store.markToolInFlight(fx.db, 'session-not-exist', 'pwsh'), undefined)
    assert.equal(store.markToolInFlight(fx.db, undefined, 'pwsh'), undefined)
  } finally { fx.dispose() }
}))

// ---------------------------------------------------------------------------
// 6/7. 真实入口：session_spawn_task 的接替分支（orchestration.js:443-470）
// ---------------------------------------------------------------------------

test('真实入口：正在跑长 gate 的会话不会被接替（旧行为会 HEARTBEAT_TIMEOUT 并放出第二个会话）', withCleanEnv(async function () {
  const fx = env()
  try {
    const { slice, pm, task } = seedProject(fx)
    // 真实现场：40 分钟无心跳（> 旧阈值）+ 正在跑 gate
    rewindHeartbeat(fx, task.row.id, 40)
    store.markToolInFlight(fx.db, task.row.id, 'pwsh', new Date(Date.now() - 38 * MIN).toISOString())

    await assert.rejects(
      fx.callTool('session_spawn_task', {
        role: '码农', sliceKey: slice.key, action: '再派一个', prompt: '重复派单',
      }, pm.agent),
      (error) => {
        assert.equal(error && error.code, 'DUPLICATE_ACTIVE_SESSION',
          '活着的长任务会话应继续占住 (切片,角色)，让 PM 看到明确冲突而不是悄悄并发出第二个会话；实际：'
            + String(error && error.code) + ' / ' + String(error && error.message))
        return true
      },
    )

    const after = store.getSession(fx.db, task.row.id)
    assert.equal(after.status, 'active', '旧会话不得被标成终态')
    assert.notEqual(after.failureCode, 'HEARTBEAT_TIMEOUT', '不得被判定失联')
    assert.equal(leases.getLease(fx.db, slice.id).sessionId, task.row.id, '租约不得被释放/转走')
    assert.equal(fx.activations.length, 0, '不得真的拉起第二个会话')
  } finally { fx.dispose() }
}))

// ---------------------------------------------------------------------------
// 8. 写侧真的接上了钩子（否则「在飞豁免」是永不触发的死代码）
// ---------------------------------------------------------------------------

test('写侧闭环：tools/pre-execute 落标记、agent/pre-step 清除（钩子真接上，不是死代码）', withCleanEnv(async function () {
  const fx = env()
  try {
    // 先注册钩子再建会话：registerSessionHooks 会先跑一次「重启对账」，把没有 live agent 的
    // active 任务会话标 interrupted（那是它该干的事）。先建后注册的话，这里测到的会是
    // 「对账把会话收了」，而不是「钩子写没写标记」—— 那样的绿灯不证明被测代码被执行。
    registerSessionHooks(fx.ctx, fx.registry, fx.bus)
    const preExecute = fx.listeners['tools/pre-execute'] || []
    const preStep = fx.listeners['agent/pre-step'] || []
    assert.equal(preExecute.length, 4, 'tools/pre-execute 监听器数量（registerTools 3：可见性 + PM 边界 + git 命令；在飞 1）')
    assert.ok(fx.registry && typeof fx.registry.rootForWorkspace === 'function', '前提：钩子需要 registry 才能解析出项目会话')
    assert.ok(preStep.length > 0, 'agent/pre-step 必须注册：没注册就永远清不掉')

    const { task } = seedProject(fx)
    assert.equal(store.getSession(fx.db, task.row.id).status, 'active', '前提：会话此刻是 active')

    // 工具开始（模拟 long gate：一次 pwsh 跑完整条 verify）
    await preExecute[preExecute.length - 1](
      { name: 'pwsh', agent: task.agent, arguments: { command: 'pnpm verify --tier=code' } },
      async () => undefined,
    )
    const marked = store.getSession(fx.db, task.row.id).context[store.IN_FLIGHT_TOOL_KEY]
    assert.ok(marked, 'pre-execute 之后必须有在飞标记（否则整个在飞豁免是死代码）')
    assert.equal(marked.tool, 'pwsh', '标记要带工具名')

    // 这个标记就是 sessionLiveness 的豁免依据：心跳推到阈值之外也不判 stale
    rewindHeartbeat(fx, task.row.id, 100)
    store.markToolInFlight(fx.db, task.row.id, 'pwsh', new Date(Date.now() - 95 * MIN).toISOString())
    assert.equal(store.sessionLiveness(store.getSession(fx.db, task.row.id)).state, 'alive', '钩子写的标记应被存活判据采信')

    // 走到下一步 = 上一步的工具都返回了 → 标记清除 + 心跳刷新
    await preStep[preStep.length - 1]({ agent: task.agent, step: 2 }, async () => undefined)
    const after = store.getSession(fx.db, task.row.id)
    assert.equal(after.context[store.IN_FLIGHT_TOOL_KEY], undefined, 'pre-step 之后标记必须清除')
    assert.ok(after.lastSeenAt, 'pre-step 同时要刷心跳（否则长会话照旧被误判）')
    assert.ok(Date.now() - Date.parse(after.lastSeenAt) < 60 * 1000, '心跳必须被刷新到现在')
  } finally { fx.dispose() }
}))

test('真实入口：真死会话仍被接替（标 interrupted + HEARTBEAT_TIMEOUT + 租约转给新会话）', withCleanEnv(async function () {
  const fx = env()
  try {
    const { slice, pm, task } = seedProject(fx)
    // 真死：2 小时没动静，没有在飞工具
    rewindHeartbeat(fx, task.row.id, 120)

    // ADR-0013：旧任务工具直接派写 Run 且无 confirmed 工作树 → 默认拒绝，旧死会话/业务租约此时不被改动。
    await assert.rejects(fx.callTool('session_spawn_task', {
      role: '码农', sliceKey: slice.key, action: '重做', prompt: '重新实现',
    }, pm.agent), (error) => error.code === 'WORKSPACE_UNCONFIRMED' && error.details.preHostStart === true)
    assert.equal(fx.activations.length, 0, '未确认写边界时零宿主启动')
    assert.equal(store.getSession(fx.db, task.row.id).status, 'active')
    assert.equal(leases.getLease(fx.db, slice.id).sessionId, task.row.id)

    // 合法正向走统一入口：为同切片/角色完成独立方向树准入，再启动新写者；失联接替语义仍必须工作。
    const plane = controlPlaneFor(fx.db)
    plane.registerBot({ id: 'stale-coder', displayName: '接替码农', capabilities: [{ domain: 'general', taskTypes: ['implement'], tools: ['*'], maxRisk: 'strict' }] })
    const actor = { kind: 'pm', db: fx.db, root: fx.root, cwd: fx.root, dshSessionId: pm.row.dshSessionId, rootInfo: { root: fx.root }, session: pm.row, botId: 'pm:proj-inflight' }
    const result = await executeUnifiedDispatch({ ctx: fx.ctx, deps: fx.deps, actor, parentAgent: pm.agent, input: {
      source: 'pm-tool', requestKey: 'stale-real-respawn', mode: 'auto', sliceKey: slice.key, role: '码农', taskType: 'implement', kind: 'implementation', risk: 'quick', action: '重做', brief: '重新实现',
    } })
    assert.ok(result.session && result.session.id, '应建出新会话')
    assert.equal(result.session.kind, 'task')
    assert.ok(result.spawned && result.spawned.superseded, '返回值要说明接替了谁')
    assert.equal(fx.activations.length, 1, '仅在合法确认绑定后才启动新写者')
    const spec = fx.activations[0]
    assert.ok(spec.cwd && spec.cwd.toLowerCase() !== fx.root.toLowerCase(), '新写者使用独立方向树而不是 PM 根')
    const admitted = result.request.result.workspace
    assert.equal(admitted.canonicalRoot.toLowerCase(), spec.cwd.toLowerCase(), '实际 cwd 与持久绑定一致')

    const old = store.getSession(fx.db, task.row.id)
    assert.equal(old.status, 'interrupted', '真死会话必须能被回收（不能因为豁免变成永不回收）')
    assert.equal(old.failureCode, 'HEARTBEAT_TIMEOUT')
    assert.match(String(old.failureDetail), /没有心跳/, '失败原因要能事后复盘')
    assert.equal(leases.getLease(fx.db, slice.id).sessionId, result.session.id, '租约应转给新会话')
    assert.equal(leases.getLease(fx.db, slice.id).epoch, 2, '新持有者拿到新一代业务栅栏令牌')
  } finally { fx.dispose() }
}))
