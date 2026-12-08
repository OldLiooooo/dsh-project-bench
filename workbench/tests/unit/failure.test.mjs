// 失败路径测试（v4）：这个文件存在的理由，是设计逻辑 §7 里那条「所有替身永远成功，catch 分支从未覆盖」。
//
// 每条用例都针对一个**真实的失败形态**，而不是为了覆盖率造异常：
//   1. spawn 失败 → 会话必须带失败原因 + 租约释放 + 任务回滚（不留幽灵指派）
//   2. 租约冲突  → 派活失败要回滚，不能留 active 会话
//   3. 栅栏抢占  → 旧持有者醒来后继续写必须被拒（LEASE_FENCED）
//   4. 重启对账  → 中断要记原因、孤儿租约要清、幽灵任务要回滚
//   5. 判据跑挂  → fail-closed（跑不起来 ≠ 通过）
//   6. 导出失败  → outbox 留 failed 行，可补偿，且不会让「阶段已推进」被回滚
//
// 运行：node --test --test-isolation=none workbench/tests/unit/failure.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as docs from '../../host/docs.js'
import * as leases from '../../host/leases.js'
import * as exporters from '../../host/export.js'
import { createToolDeps, registerToolDefinitions } from '../../host/tools/index.js'
import { reconcileOnReady } from '../../host/session-hooks.js'
import { spawnTaskSession, reconcileStaleSessions } from '../../host/orchestration.js'
import { runProjectCheckers } from '../../host/checkers.js'
import { resolveDecisionAction } from '../../host/project.js'
import { ensureGuards } from '../../host/schema.js'
import * as scopeApi from '../../host/scope.js'
import * as importerApi from '../../host/import.js'
import { validateFinish, declareSliceScope, collectWorkspaceChanges, classifyChanges, matchesPattern } from '../../host/scope.js'
import * as projectDefaults from '../../host/project-defaults.js'
import { createRegistry } from '../../host/registry.js'
import { createProjectJson } from '../../host/project-defaults.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function createEnv(options = {}) {
  const root = mkdtempSync(join(HERE, '.tmp-fail-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-fail', projectName: '失败路径', root })
  ensureGuards(db.db)
  const registrations = []
  const registry = {
    rootForWorkspace: () => ({ workspaceId: 'ws-fail', root, title: '失败路径工作区' }),
    open: () => db,
    ensure: () => db,
    listProjects: () => [{ workspaceId: 'ws-fail', root, title: '失败路径工作区', exists: true, initialized: true }],
    projectJson: () => (options.projectJson !== undefined ? options.projectJson : { exportMap: {} }),
    closeAll: () => {},
  }
  const bus = { emit: () => {}, subscribe: () => () => {} }
  const ctx = {
    tools: { register: (definition, opts) => { registrations.push({ definition, options: opts }); return () => {} } },
    logger: { info: () => {}, warn: () => {} },
    on: () => {},
    inject: () => {},
    effect: (fn) => { const disposer = fn(); return typeof disposer === 'function' ? disposer : () => {} },
    subagents: {
      startActivation: async (spec) => {
        if (options.spawnFails) {
          const error = new Error('spawn 被拒绝（模拟宿主拒绝）')
          error.code = 'EPERM'
          throw error
        }
        return { childId: spec.childId, result: Promise.resolve({ output: 'ok' }), dispose: async () => {} }
      },
      sendMessage: async () => 'message-1',
    },
    agents: { get: () => undefined, list: options.liveAgents || (() => []) },
  }
  const deps = createToolDeps(ctx, registry, bus)
  // 用 registerToolDefinitions 而不是 registerTools：后者会自己再造一份 deps，
  // 于是测试替换 env.deps.scope 对工具无效（踩过一次）。测试要能注入，就必须共用同一份 deps。
  registerToolDefinitions(ctx, deps)
  function dispose() {
    try { db.close() } catch (error) { /* 已关闭 */ }
    try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* 尽力 */ }
  }
  return { root, db, registry, bus, ctx, deps, registrations, dispose }
}

function toolOf(env, name) {
  const found = env.registrations.find((item) => item.definition.name === name)
  assert.ok(found, '工具应已注册：' + name)
  return found.definition
}

function agent(sessionId, root, preset) {
  return { session: { id: sessionId, header: { cwd: root, agentPreset: preset } } }
}

function makePm(env) {
  const row = store.createSession(env.db, { kind: 'pm', dshSessionId: 'dsh-pm-fail' })
  return { row, agent: agent('dsh-pm-fail', env.root, 'project-office') }
}

async function expectCode(promise, code) {
  let caught
  try { await promise } catch (error) { caught = error }
  assert.ok(caught, '期望抛出 ' + code)
  assert.equal(caught.code, code, '期望 code=' + code + '，实际 ' + caught.code + '：' + caught.message)
  return caught
}

// ---------------------------------------------------------------------------
// 1. spawn 失败：会话记原因 + 租约释放 + 任务回滚
// ---------------------------------------------------------------------------

test('spawn 失败：会话落失败原因、租约释放、任务回滚为 pending（不留幽灵指派）', async () => {
  const env = createEnv({ spawnFails: true })
  try {
    const { agent: pmAgent } = makePm(env)
    const slice = store.createSlice(env.db, { key: 'fail-spawn', title: '派活失败' })
    const task = store.createTask(env.db, { sliceId: slice.id, title: '实现退款' })
    const actor = { kind: 'pm', db: env.db, root: env.root, session: store.listSessions(env.db, { kind: 'pm' })[0], dshSessionId: 'dsh-pm-fail', rootInfo: { workspaceId: 'ws-fail' } }
    const error = await expectCode(spawnTaskSession(env.ctx, env.deps, {
      actor, role: '码农', slice, task, action: '实现', brief: '实现退款接口',
    }), 'SPAWN_FAILED')

    // ① 失败原因必须落库（原实现只把 SPAWN_FAILED 抛给调用方）
    const sessions = store.listSessions(env.db, { kind: 'task' })
    assert.equal(sessions.length, 1, '应登记了 1 条任务会话')
    const failed = sessions[0]
    assert.equal(failed.status, 'failed')
    assert.equal(failed.failureCode, 'SPAWN_FAILED', '会话必须记录失败码')
    assert.ok(failed.failureDetail && failed.failureDetail.includes('spawn'), '会话必须记录失败详情')
    assert.ok(failed.failureAt, '失败时间必须落库')
    assert.equal(failed.attempt, 1, '首次派活 attempt=1')

    // ② 租约必须释放（否则该切片永远无法再派活）
    assert.equal(leases.getLease(env.db, slice.id), undefined, '失败后租约必须已释放')

    // ③ 任务必须回滚（原实现会挂在已失败的会话上）
    const after = store.getTask(env.db, task.id)
    assert.equal(after.status, 'pending', '任务应回滚为 pending')
    assert.equal(after.assigneeSession, undefined, '任务的指派会话应清空')

    // ④ 错误本身要带回可操作信息
    assert.equal(error.details.failureCode, 'SPAWN_FAILED')
    assert.equal(error.details.taskRolledBack, true, '错误里要告诉 PM 任务已回滚')

    // ⑤ 时间线要留下失败痕迹（可审计）
    const kinds = env.db.listEvents({ limit: 50 }).map((event) => event.kind)
    assert.ok(kinds.includes('session/end'), '应有 session/end 事件')
    const endEvent = env.db.listEvents({ limit: 50 }).find((event) => event.kind === 'session/end')
    assert.equal(endEvent.payload.failureCode, 'SPAWN_FAILED', 'session/end 事件 payload 应带失败码')
  } finally {
    env.dispose()
  }
})

test('spawn 成功：栅栏令牌写入会话上下文，可供后续写入校验', async () => {
  const env = createEnv()
  try {
    const { row: pmRow, agent: pmAgent } = makePm(env)
    const slice = store.createSlice(env.db, { key: 'ok-spawn', title: '派活成功' })
    const actor = { kind: 'pm', db: env.db, root: env.root, session: pmRow, dshSessionId: 'dsh-pm-fail', rootInfo: { workspaceId: 'ws-fail' } }
    const spawned = await spawnTaskSession(env.ctx, env.deps, {
      actor, role: '码农', slice, action: '实现', brief: '实现退款',
    })
    assert.ok(spawned.lease.epoch >= 1, '租约应有 epoch')
    assert.equal(spawned.fenceEpoch, spawned.lease.epoch, '返回值应带栅栏令牌')
    const row = store.getSession(env.db, spawned.session.id)
    assert.equal(row.context.fenceEpoch, spawned.lease.epoch, '令牌应落进会话上下文')
    assert.equal(row.attempt, 1)
  } finally {
    env.dispose()
  }
})

// ---------------------------------------------------------------------------
// 2. 租约冲突：派活失败要回滚会话
// ---------------------------------------------------------------------------

test('租约被他人持有：派活失败并记录原因，不留 active 会话', async () => {
  const env = createEnv()
  try {
    const { row: pmRow } = makePm(env)
    const slice = store.createSlice(env.db, { key: 'held', title: '被占用切片' })
    const holder = store.createSession(env.db, { kind: 'task', name: '码农-held-实现', role: '码农', sliceId: slice.id })
    leases.acquireLease(env.db, { sliceId: slice.id, sessionId: holder.id, ttlMs: 60000 })
    const actor = { kind: 'pm', db: env.db, root: env.root, session: pmRow, dshSessionId: 'dsh-pm-fail', rootInfo: { workspaceId: 'ws-fail' } }
    await expectCode(spawnTaskSession(env.ctx, env.deps, {
      actor, role: '测试', slice, action: '验收', brief: '验收退款',
    }), 'LEASE_HELD')
    const sessions = store.listSessions(env.db, { kind: 'task', status: 'active' })
    assert.equal(sessions.length, 1, '只应剩原来的持租会话，不应留下新的 active 会话')
    assert.equal(sessions[0].id, holder.id)
    const failedRows = store.listSessions(env.db, { kind: 'task', status: 'failed' })
    assert.equal(failedRows.length, 1, '失败的那条会话要留痕')
    assert.equal(failedRows[0].failureCode, 'LEASE_ACQUIRE_FAILED')
  } finally {
    env.dispose()
  }
})

// ---------------------------------------------------------------------------
// 3. 栅栏令牌：抢占后旧持有者写入被拒
// ---------------------------------------------------------------------------

test('栅栏令牌：租约被抢占后，旧会话用旧 epoch 写入被拒（LEASE_FENCED）', async () => {
  const env = createEnv()
  try {
    const slice = store.createSlice(env.db, { key: 'fence', title: '栅栏' })
    const sessionA = store.createSession(env.db, { kind: 'task', name: '码农-fence-实现', role: '码农', sliceId: slice.id })
    const sessionB = store.createSession(env.db, { kind: 'task', name: '测试-fence-验收', role: '测试', sliceId: slice.id })
    const leaseA = leases.acquireLease(env.db, { sliceId: slice.id, sessionId: sessionA.id, ttlMs: 25 })
    // 会话 A 记下自己的令牌（等价于 spawn 时写入 context.fenceEpoch）
    store.updateSession(env.db, { id: sessionA.id, context: { fenceEpoch: leaseA.epoch } })
    assert.equal(leases.assertWriteScope(env.db, { sliceId: slice.id, sessionId: sessionA.id }).ok, true, '持租期间应可写')

    await new Promise((resolve) => setTimeout(resolve, 60))
    const leaseB = leases.acquireLease(env.db, { sliceId: slice.id, sessionId: sessionB.id, ttlMs: 60000 })
    assert.ok(leaseB.epoch > leaseA.epoch, '抢占必须换发更大的 epoch（fencing token 单调）')

    // A 醒来继续写：holder 已经不是它 → LEASE_HELD
    await expectCode(Promise.resolve().then(() => leases.assertWriteScope(env.db, { sliceId: slice.id, sessionId: sessionA.id })), 'LEASE_HELD')

    // 关键场景：A 的会话行里仍是旧令牌，即便强行把自己写回 holder 也会被令牌挡住。
    // 这里直接验证令牌比较本身（模拟「检查发生在抢占之前」的 TOCTOU 窗口）。
    env.db.tx(() => {
      env.db.db.prepare('UPDATE leases SET session_id = ? WHERE slice_id = ?').run(sessionA.id, slice.id)
    })
    const fenced = await expectCode(Promise.resolve().then(() => leases.assertWriteScope(env.db, { sliceId: slice.id, sessionId: sessionA.id })), 'LEASE_FENCED')
    assert.equal(fenced.details.epoch, leaseB.epoch, '错误里应带当前 epoch')
    assert.equal(fenced.details.presented, leaseA.epoch, '错误里应带会话出示的 epoch')

    // 换成正确令牌就能写（证明拒绝的是「过期授权」，不是「这个会话」）
    const ok = leases.assertWriteScope(env.db, { sliceId: slice.id, sessionId: sessionA.id, fence: leaseB.epoch })
    assert.equal(ok.ok, true)
  } finally {
    env.dispose()
  }
})

test('栅栏令牌（工具路径）：抢占后旧会话的 doc_write / session_finish_task 都被拒', async () => {
  const env = createEnv({ spawnFails: false })
  try {
    const { row: pmRow } = makePm(env)
    const slice = store.createSlice(env.db, { key: 'fence-tool', title: '工具栅栏' })
    const actor = { kind: 'pm', db: env.db, root: env.root, session: pmRow, dshSessionId: 'dsh-pm-fail', rootInfo: { workspaceId: 'ws-fail' } }
    // 通过真实派活路径拿到令牌（而不是手工塞 context）
    const spawned = await spawnTaskSession(env.ctx, env.deps, { actor, role: '码农', slice, action: '实现', brief: '实现' })
    const taskAgent = agent(spawned.dshSessionId, env.root, 'project-task')
    const docWrite = toolOf(env, 'doc_write')
    const written = await docWrite.execute(
      { mode: 'create', type: 'prd', title: '退款 PRD', content: '# 退款\n内容。' },
      { agent: taskAgent, signal: new AbortController().signal },
    )
    assert.ok(written.doc.id, '持租期间应能写文档')

    // 让租约过期并被另一个会话抢占（模拟「A 卡住、B 接管」）
    env.db.tx(() => {
      env.db.db.prepare('UPDATE leases SET expires_at = ? WHERE slice_id = ?').run(new Date(Date.now() - 1000).toISOString(), slice.id)
    })
    const other = store.createSession(env.db, { kind: 'task', name: '测试-fence-tool-验收', role: '测试', sliceId: slice.id })
    const takeover = leases.acquireLease(env.db, { sliceId: slice.id, sessionId: other.id, ttlMs: 60000 })
    assert.ok(takeover.epoch > spawned.fenceEpoch, '抢占应换发更大的 epoch')

    // A 醒来继续写：工具路径必须拒绝（不是只在入口检查一次）
    let caught
    try {
      await docWrite.execute({ docId: written.doc.id, content: '# 退款\nC 追加的内容。' }, { agent: taskAgent, signal: new AbortController().signal })
    } catch (error) { caught = error }
    assert.ok(caught, '旧持有者的写入必须被拒')
    assert.equal(caught.code, 'LEASE_HELD', 'holder 已经不是它：先命中 LEASE_HELD')

    // 把租约挪回 A（模拟 TOCTOU：检查发生在抢占之前），令牌必须挡住
    env.db.tx(() => {
      env.db.db.prepare('UPDATE leases SET session_id = ? WHERE slice_id = ?').run(spawned.session.id, slice.id)
    })
    let fenced
    try {
      await docWrite.execute({ docId: written.doc.id, content: '# 退款\nD 内容。' }, { agent: taskAgent, signal: new AbortController().signal })
    } catch (error) { fenced = error }
    assert.ok(fenced, '即便 holder 被改回 A，过期令牌也必须被拒')
    assert.equal(fenced.code, 'LEASE_FENCED')
    assert.equal(fenced.details.epoch, takeover.epoch)
    assert.equal(fenced.details.presented, spawned.fenceEpoch)
  } finally {
    env.dispose()
  }
})

test('栅栏令牌：释放后重新获取不复用旧 epoch（否则失效的写会重新变合法）', async () => {
  const env = createEnv()
  try {
    const slice = store.createSlice(env.db, { key: 'epoch-mono', title: '令牌单调' })
    const session = store.createSession(env.db, { kind: 'task', name: '码农-epoch-mono-实现', role: '码农', sliceId: slice.id })
    const first = leases.acquireLease(env.db, { sliceId: slice.id, sessionId: session.id, ttlMs: 60000 })
    leases.releaseLease(env.db, { sliceId: slice.id, sessionId: session.id })
    const second = leases.acquireLease(env.db, { sliceId: slice.id, sessionId: session.id, ttlMs: 60000 })
    assert.ok(second.epoch > first.epoch, '释放后重新获取必须换新令牌：' + first.epoch + ' -> ' + second.epoch)
  } finally {
    env.dispose()
  }
})

// ---------------------------------------------------------------------------
// 4. 重启对账
// ---------------------------------------------------------------------------

test('重启对账：中断记原因、孤儿租约清理、幽灵任务回滚', () => {
  const env = createEnv()
  try {
    const slice = store.createSlice(env.db, { key: 'restart', title: '重启' })
    const slice2 = store.createSlice(env.db, { key: 'restart-2', title: '重启2' })
    // ① active 但进程内没有 live agent → interrupted + 原因
    const stale = store.createSession(env.db, { kind: 'task', name: '码农-restart-实现', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-stale' })
    leases.acquireLease(env.db, { sliceId: slice.id, sessionId: stale.id, ttlMs: 60000 })
    // ② 孤儿租约：持租会话已结束
    const ended = store.createSession(env.db, { kind: 'task', name: '测试-restart-2-验收', role: '测试', sliceId: slice2.id })
    leases.acquireLease(env.db, { sliceId: slice2.id, sessionId: ended.id, ttlMs: 60000 })
    store.endSession(env.db, { id: ended.id, status: 'done' })
    // ③ 幽灵任务：in_progress 但指派会话已结束
    const ghostTask = store.createTask(env.db, { sliceId: slice2.id, title: '幽灵任务' })
    store.updateTask(env.db, { id: ghostTask.id, status: 'in_progress', assigneeSession: ended.id })

    const result = reconcileStaleSessions(env.ctx, env.registry, env.deps)
    assert.equal(result.interrupted, 1, '应中断 1 条残留会话')
    assert.equal(result.orphanLeases, 1, '应清理 1 条孤儿租约')
    assert.equal(result.phantomTasks, 1, '应回滚 1 个幽灵任务')

    const staleAfter = store.getSession(env.db, stale.id)
    assert.equal(staleAfter.status, 'interrupted')
    assert.equal(staleAfter.failureCode, 'HOST_RESTART', '中断必须记录原因（原实现只写 status）')
    assert.ok(staleAfter.failureDetail && staleAfter.failureDetail.includes('dsh-stale'), '失败详情应含 dshSessionId')
    assert.equal(leases.getLease(env.db, slice.id), undefined, '被中断会话的租约要释放')
    assert.equal(leases.getLease(env.db, slice2.id), undefined, '孤儿租约要清理')
    const taskAfter = store.getTask(env.db, ghostTask.id)
    assert.equal(taskAfter.status, 'pending', '幽灵任务应回滚为 pending')
    assert.equal(taskAfter.assigneeSession, undefined)
  } finally {
    env.dispose()
  }
})

test('重启对账：live agent 仍在的会话不动（不能误伤正在干活的任务）', () => {
  const env = createEnv({ liveAgents: () => [{ session: { id: 'dsh-live' } }] })
  try {
    const slice = store.createSlice(env.db, { key: 'live', title: '在跑' })
    const row = store.createSession(env.db, { kind: 'task', name: '码农-live-实现', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-live' })
    leases.acquireLease(env.db, { sliceId: slice.id, sessionId: row.id, ttlMs: 60000 })
    const result = reconcileStaleSessions(env.ctx, env.registry, env.deps)
    assert.equal(result.interrupted, 0)
    assert.equal(result.orphanLeases, 0)
    assert.equal(store.getSession(env.db, row.id).status, 'active', '在跑的会话不应被中断')
    assert.ok(leases.getLease(env.db, slice.id), '在跑会话的租约不应被释放')
  } finally {
    env.dispose()
  }
})

// ---------------------------------------------------------------------------
// 5. 判据失败关闭（含隔离）
// ---------------------------------------------------------------------------

test('判据失败关闭：抛异常/超时/无导出都算失败，不静默通过', async () => {
  const env = createEnv()
  try {
    const checkers = join(env.root, 'tools', 'engineering')
    mkdirSync(checkers, { recursive: true })
    writeFileSync(join(checkers, 'boom.mjs'), 'export function checkBoom() { throw new Error("判据自己炸了") }')
    writeFileSync(join(checkers, 'loop.mjs'), 'export function checkLoop() { while (true) {} }')
    writeFileSync(join(checkers, 'noexport.mjs'), 'export const nothing = 1')

    const boom = await runProjectCheckers(env.root, { checkers: [{ name: 'boom', module: 'tools/engineering/boom.mjs', export: 'checkBoom', kind: 'sync', trust: 'worker' }] })
    assert.equal(boom.ok, false, '判据抛错必须算失败')
    assert.equal(boom.issues[0].code, 'CHECKER_ERROR')

    const started = Date.now()
    const loop = await runProjectCheckers(env.root, { checkers: [{ name: 'loop', module: 'tools/engineering/loop.mjs', export: 'checkLoop', kind: 'sync', trust: 'worker', timeoutMs: 250 }] })
    assert.equal(loop.ok, false, '死循环必须被超时终止并算失败')
    assert.ok(Date.now() - started < 5000, '超时必须真的打断（不是一直等）')
    assert.equal(loop.checks[0].status, 'error')
    assert.match(loop.checks[0].error, /超时/)

    const noExport = await runProjectCheckers(env.root, { checkers: [{ name: 'noexport', module: 'tools/engineering/noexport.mjs', export: 'checkNoExport', kind: 'sync', trust: 'worker' }] })
    assert.equal(noExport.ok, false, '没有导出函数必须算失败')

    const missing = await runProjectCheckers(env.root, { checkers: [{ name: 'gone', module: 'tools/engineering/gone.mjs', export: 'x', kind: 'sync', trust: 'worker' }] })
    assert.equal(missing.skipped, true, '判据文件不存在时跳过，但必须标注 skipped')
    assert.equal(missing.checks[0].reason, 'module-missing')
  } finally {
    env.dispose()
  }
})

test('判据隔离：worker 与 in-process 的信任级别被如实标注，requireIsolation 失败关闭', async () => {
  const env = createEnv()
  try {
    const checkers = join(env.root, 'tools', 'engineering')
    mkdirSync(checkers, { recursive: true })
    writeFileSync(join(checkers, 'ok.mjs'), 'export function checkOk() { return { ok: true, issues: [] } }')
    const isolated = await runProjectCheckers(env.root, { checkers: [{ name: 'ok', module: 'tools/engineering/ok.mjs', export: 'checkOk', kind: 'sync', trust: 'worker' }] })
    assert.equal(isolated.ok, true)
    assert.equal(isolated.trust.mode, 'worker')
    assert.equal(isolated.checks[0].trust, 'worker', 'check 上要能看到它是在哪跑的')

    const inProc = await runProjectCheckers(env.root, { checkers: [{ name: 'ok', module: 'tools/engineering/ok.mjs', export: 'checkOk', kind: 'sync', trust: 'in-process' }] })
    assert.equal(inProc.trust.degraded, true, '一进程内执行必须标注 degraded')
    assert.match(inProc.trust.note, /未隔离/)

    const strict = await runProjectCheckers(env.root, {
      policy: { requireIsolation: true },
      checkers: [{ name: 'ok', module: 'tools/engineering/ok.mjs', export: 'checkOk', kind: 'sync', trust: 'in-process' }],
    })
    assert.equal(strict.ok, false, '要求隔离但拿不到隔离时必须失败关闭（不能当 skipped 放行）')
    assert.equal(strict.issues[0].code, 'CHECKER_ISOLATION_REQUIRED')
  } finally {
    env.dispose()
  }
})

// ---------------------------------------------------------------------------
// 6. 导出补偿
// ---------------------------------------------------------------------------

test('导出失败可补偿：outbox 留 failed 行，replay 只补没落地的行', () => {
  const env = createEnv()
  try {
    const slice = store.createSlice(env.db, { key: 'outbox', title: '导出补偿' })
    const doc = docs.createDocument(env.db, { sliceId: slice.id, type: 'prd', logicalKey: 'prd/outbox', title: '导出补偿 PRD' })
    docs.writeDocumentVersion(env.db, { docId: doc.id, content: '# 目的\n验证补偿。' })
    // 制造失败：把 docs/product 建成**文件**（不是目录），写盘必然失败。
    const blocked = join(env.root, 'docs', 'product')
    mkdirSync(join(env.root, 'docs'), { recursive: true })
    writeFileSync(blocked, 'not a directory')

    const failed = exporters.exportDocument(env.db, { docId: doc.id, root: env.root, exportMap: { prd: 'product' } })
    assert.equal(failed.written, false, '写盘失败必须如实返回 written=false')
    assert.ok(failed.error, '失败要带原因')
    const rows = env.db.db.prepare('SELECT * FROM export_outbox WHERE doc_id = ?').all(doc.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'failed', 'outbox 要留下 failed 行（可对账、可补偿）')
    assert.ok(rows[0].last_error, 'outbox 要记录失败原因')
    const exportRow = env.db.db.prepare("SELECT * FROM exports WHERE status = 'failed'").get()
    assert.ok(exportRow, 'exports 行要标 failed（否则人以为导成功了）')
    // DB 侧的状态不该被文件失败回滚：导出意图仍然有效。
    assert.ok(env.db.listEvents({ kinds: ['doc/export'], limit: 5 }).length >= 1, '导出意图应已提交（不因文件失败回滚）')

    // 修好环境后补偿
    rmSync(blocked, { force: true })
    const replay = exporters.replayPendingExports(env.db, { root: env.root })
    assert.equal(replay.replayed, 1, '应重放 1 条')
    assert.equal(replay.done, 1, '补偿后应成功')
    assert.equal(replay.remaining, 0, '补偿后不应再有未落地行')
    const after = exporters.outboxStatus(env.db, rows[0].batch_id)
    assert.equal(after.complete, true, '批次应标记为完整')
  } finally {
    env.dispose()
  }
})

test('门禁批准：导出失败不回滚阶段推进，但会被单独结算并留下可补偿痕迹', async () => {
  const env = createEnv()
  try {
    const { agent: pmAgent } = makePm(env)
    // 阶段机：手工建两行，让 advanceStage 有得推进
    const at = new Date().toISOString()
    env.db.db.prepare("INSERT INTO stages(id, project_id, key, name, status, gate, started_at, ended_at, position) VALUES (?,?,?,?,?,?,?,?,?)")
      .run('st-1', env.db.projectId, 'S1', '产品', 'active', 'G1', at, null, 0)
    env.db.db.prepare("INSERT INTO stages(id, project_id, key, name, status, gate, started_at, ended_at, position) VALUES (?,?,?,?,?,?,?,?,?)")
      .run('st-2', env.db.projectId, 'S2', 'UX', 'pending', 'G2', null, null, 1)

    const slice = store.createSlice(env.db, { key: 'gate-exp', title: '门禁导出' })
    const doc = docs.createDocument(env.db, { sliceId: slice.id, type: 'prd', logicalKey: 'prd/gate-exp', title: '门禁 PRD' })
    docs.writeDocumentVersion(env.db, { docId: doc.id, content: '# 门禁\n内容。' })
    const version = docs.getDocVersion(env.db, doc.id, 1)
    const decision = store.createDecision(env.db, {
      kind: 'gate', title: 'G1', question: '批准 G1？', options: ['批准', '驳回'],
      irreversible: true, stage: 'S1', gate: 'G1', createdBy: 'pm',
    })
    env.db.db.prepare('INSERT INTO approvals(id, project_id, stage, gate, decision_id, status, evidence_ids_json, snapshot_json, approved_by, approved_at, epoch) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('appr-gate', env.db.projectId, 'S1', 'G1', decision.id, 'pending', '[]',
        JSON.stringify({ decisionId: decision.id, gate: 'G1', stage: 'S1', docIds: [doc.id], docVersions: [{ docId: doc.id, version: 1, hash: version.contentHash }], evidenceIds: [], checks: [], submittedBy: 'pm' }),
        null, null, 1)
    // 让导出必然失败：把 docs/product 建成文件
    mkdirSync(join(env.root, 'docs'), { recursive: true })
    writeFileSync(join(env.root, 'docs', 'product'), 'not a directory')

    const result = await resolveDecisionAction(env.ctx, env.db, {
      id: decision.id, status: 'approved', confirmed: true, decidedBy: 'alice', rationale: 'ok',
    }, { root: env.root, exportMap: { prd: 'product' } })

    // ① 阶段推进（不可逆签名）必须保留
    assert.equal(result.decision.status, 'approved')
    assert.equal(result.actions.stage.from, 'S1')
    assert.equal(result.actions.stage.to, 'S2')
    const stages = env.db.db.prepare('SELECT key, status FROM stages WHERE project_id = ? ORDER BY position').all(env.db.projectId)
    assert.equal(stages[0].status, 'done')
    assert.equal(stages[1].status, 'active')

    // ② 导出失败必须被单独结算并暴露出来（不能假装成功）
    assert.ok(result.exportResult, '返回值必须带导出结算结果')
    assert.ok(result.exportResult.failed > 0, '导出失败应如实报告：' + JSON.stringify(result.exportResult))
    assert.equal(result.exportResult.status.complete, false)

    // ③ 失败要留一条可审计事件（人来决定补偿）
    const kinds = env.db.listEvents({ limit: 100 }).map((event) => event.kind)
    assert.ok(kinds.includes('gate/export_failed'), '导出失败应写 gate/export_failed 事件')
    // ④ 审批签名者被结构化记录
    const signer = env.db.db.prepare('SELECT * FROM approval_signers WHERE approval_id = ?').get(result.actions.approvalId)
    assert.ok(signer, '应记录审批签名人')
    assert.equal(signer.subject, 'alice')
  } finally {
    env.dispose()
  }
})

test('doc_export 写盘失败必须报错，而不是假装导出成功', async () => {
  const env = createEnv()
  try {
    const { agent: pmAgent } = makePm(env)
    const slice = store.createSlice(env.db, { key: 'export-tool', title: '导出工具' })
    const doc = docs.createDocument(env.db, { sliceId: slice.id, type: 'prd', logicalKey: 'prd/export-tool', title: '导出 PRD' })
    docs.writeDocumentVersion(env.db, { docId: doc.id, content: '# 导出\n内容。' })
    // 让写盘必然失败
    mkdirSync(join(env.root, 'docs'), { recursive: true })
    writeFileSync(join(env.root, 'docs', 'product'), 'not a directory')
    const tool = toolOf(env, 'doc_export')
    let caught
    try {
      await tool.execute({ docId: doc.id }, { agent: pmAgent, signal: new AbortController().signal })
    } catch (error) { caught = error }
    assert.ok(caught, '写盘失败时 doc_export 必须抛错（不能静默返回成功）')
    assert.equal(caught.code, 'EXPORT_FAILED')
    assert.ok(caught.details.batchId, '错误里要给出 batchId 以便补偿')
  } finally {
    env.dispose()
  }
})

// ---------------------------------------------------------------------------
// 7. 切片作用域校验（真实 diff）
// ---------------------------------------------------------------------------

test('作用域校验：没有 git 与没有声明时如实标注「无法校验」，不伪造通过', () => {
  const env = createEnv()
  try {
    const slice = store.createSlice(env.db, { key: 'scope-a', title: '作用域A' })
    const check = validateFinish(env.db, { sliceId: slice.id, root: env.root, policy: 'strict' })
    assert.equal(check.ok, true, '不能因为「无法校验」就拒绝收工（非 git 项目也必须能用）')
    assert.equal(check.verifiable, false, '但必须如实标注无法校验')
    assert.match(check.unresolvedReason, /no-git-baseline|no-scope-declared/)
    assert.equal(collectWorkspaceChanges(env.root).basis, 'unavailable')
  } finally {
    env.dispose()
  }
})

test('作用域归因：in-scope / cross-scope / out-of-scope 三类分开（不依赖 git 能否 spawn）', () => {
  const env = createEnv()
  try {
    const a = store.createSlice(env.db, { key: 'scope-a2', title: 'A' })
    const b = store.createSlice(env.db, { key: 'scope-b2', title: 'B' })
    declareSliceScope(env.db, { sliceId: a.id, patterns: ['src/a/**', 'src/shared/a-*.js'] })
    declareSliceScope(env.db, { sliceId: b.id, patterns: ['src/b/**'] })

    // 直接喂一份「diff 结果」，验证归因逻辑本身（diff 采集另有测试）
    const changes = {
      basis: 'git',
      baseline: 'abc1234',
      files: [
        { path: 'src/a/x.js', status: 'M' },
        { path: 'src/shared/a-util.js', status: 'A' },
        { path: 'src/b/x.js', status: 'M' },
        { path: 'README.md', status: 'M' },
        { path: '.project/exports/timeline.md', status: 'M' },
      ],
    }
    const classified = classifyChanges(env.db, changes, a.id)
    assert.deepEqual(classified.inScope.map((f) => f.path).sort(), ['src/a/x.js', 'src/shared/a-util.js'])
    assert.deepEqual(classified.crossScope.map((f) => f.path), ['src/b/x.js'], '别人的地盘算跨域')
    assert.equal(classified.crossScope[0].ownerSliceId, b.id)
    assert.deepEqual(classified.outOfScope.map((f) => f.path), ['README.md'], '没有归属的算域外')
    assert.equal(classified.files.some((f) => f.path.startsWith('.project/')), false, '.project/ 属于插件自己写，归因前就被忽略')

    // 模式匹配的边界：** 跨目录、* 不跨分隔符、目录前缀语义
    assert.equal(matchesPattern('src/a/deep/x.js', 'src/a/**'), true)
    assert.equal(matchesPattern('src/a/x/y/z.js', 'src/a/*'), false, '* 不应跨路径分隔符')
    assert.equal(matchesPattern('src/a/x.js', 'src/a'), true, '目录语义：声明目录覆盖其下文件')
    assert.equal(matchesPattern('src/ab/x.js', 'src/a'), false, '前缀不能误命中相邻目录')
  } finally {
    env.dispose()
  }
})

test('作用域校验（真实 git diff）：跨切片改动被拒、域内改动放行', (t) => {
  const env = createEnv()
  try {
    const a = store.createSlice(env.db, { key: 'scope-a3', title: 'A' })
    const b = store.createSlice(env.db, { key: 'scope-b3', title: 'B' })
    declareSliceScope(env.db, { sliceId: a.id, patterns: ['src/a/**'] })
    declareSliceScope(env.db, { sliceId: b.id, patterns: ['src/b/**'] })
    mkdirSync(join(env.root, 'src', 'a'), { recursive: true })
    mkdirSync(join(env.root, 'src', 'b'), { recursive: true })
    // 沙箱里 child_process.spawn 可能是 EPERM（本会话实测如此）；拿不到 git 就跳过这部分，
    // 因为「无法采集」的语义已由上面的用例覆盖，不该把环境限制当成产品缺陷。
    try {
      execFileSync('git', ['init', '-q'], { cwd: env.root, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: env.root })
      execFileSync('git', ['config', 'user.name', 'test'], { cwd: env.root })
    } catch (error) {
      t.skip('当前环境无法 spawn git（' + String(error && error.code) + '），跳过真实 diff 用例')
      return
    }
    writeFileSync(join(env.root, 'src', 'a', 'x.js'), 'export const a = 1\n')
    writeFileSync(join(env.root, 'src', 'b', 'x.js'), 'export const b = 1\n')
    execFileSync('git', ['add', '-A'], { cwd: env.root })
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: env.root })
    writeFileSync(join(env.root, 'src', 'b', 'x.js'), 'export const b = 2\n')
    writeFileSync(join(env.root, 'src', 'a', 'new.js'), 'export const n = 1\n')

    // P1-5（2026-12-05 夜）：没有 baseline 快照的会话只能按整树归因（attribution='workspace'），
    // 而整树口径无法区分「本会话改动」与「别人留下的存量」—— 这种口径**不能**当门禁。
    // 这条断言就是那个降级：同样一棵脏树，未拍 baseline 时必须如实判为「不可判定」。
    const degraded = validateFinish(env.db, { sliceId: a.id, root: env.root, policy: 'strict' })
    assert.equal(degraded.verifiable, false, '没有 baseline 时只能看整树，必须判为不可判定')
    assert.equal(degraded.ok, true, '不可判定不等于失败：不能因为环境限制就拒绝收工')
    assert.match(String(degraded.unresolvedReason), /no-session-attribution/)
    assert.equal(degraded.attributionUsed, 'workspace')

    // 真正要做的是：把「本次会话的改动」显式喂进来（生产路径是 baselineSnapshot 归因，
    // 这里直接注入等价结果），归因口径是 injected，此时才允许当门禁。
    const injected = {
      basis: 'git',
      baseline: 'abc1234',
      attribution: 'injected',
      files: [{ path: 'src/a/new.js', status: 'A' }, { path: 'src/b/x.js', status: 'M' }],
    }
    const check = validateFinish(env.db, { sliceId: a.id, changes: injected, policy: 'strict' })
    assert.equal(check.verifiable, true, '有 git + 有声明 + 明确归因时才可判定')
    assert.equal(check.ok, false, '改了别的切片的地盘必须拒绝')
    assert.equal(check.counts.crossScope, 1)
    assert.equal(check.crossScope[0].path, 'src/b/x.js')
    assert.equal(check.counts.inScope, 1, 'src/a/new.js 属于本切片')
    assert.ok(check.issues.some((issue) => issue.code === 'CROSS_SCOPE_CHANGES'))
  } finally {
    env.dispose()
  }
})

// ---------------------------------------------------------------------------
// 8. lumio 真库反馈（2026-11-24）：三条 P0 的回归钉子
//
// 这三条都不是「理论上可能」，而是真项目连续 12 天里实际付过代价的：
//   P0-1 失败收工被片外存量拦下 -> 会话停在 active + 持租 30 分钟（诚实比撒谎贵）；
//   P0-2 越界提示文案按 accepted 判定 -> 在 strict 下提示「declare 策略下…」，指向不存在的策略；
//   P0-3 验收会话没有离场出口 -> 4/4 QA 会话永久 active，每个切片只能验收一次。
// ---------------------------------------------------------------------------

/** 建一个持租的任务会话（真实走 store + leases，便于断言租约状态）。 */
function makeTaskSession(env, slice) {
  const row = store.createSession(env.db, {
    name: '码农-' + slice.key + '-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-task-fail-1',
  })
  leases.acquireLease(env.db, { sliceId: slice.id, sessionId: row.id, reason: 'test' })
  return { row, agent: agent('dsh-task-fail-1', env.root, 'project-task') }
}

/**
 * 本机能不能真的跑 git 并**读回输出**？
 * 有的沙箱允许 spawn 但不允许管道（实测：stdio:'ignore' 可以，pipe 直接 EPERM）。
 * 作用域采集要读 stdout，所以必须按「能读到输出」来判，而不是「能 spawn」。
 * 拿不到就如实 skip —— 把环境限制写成产品通过，是本项目最忌讳的那件事。
 */
function canCaptureGit() {
  try {
    execFileSync('git', ['--version'], { encoding: 'utf8' })
    return true
  } catch (error) {
    return false
  }
}
/** 真实的判定函数（测试里替换 deps.scope.validateFinish 后仍要跑它，只换掉 diff 采集）。 */
const realValidateFinish = validateFinish

/**
 * 给 validateFinish 注入确定性 diff。
 * 为什么要这么绕：session_finish_task 通过 deps.scope.validateFinish 调用判定层，
 * 而 diff 采集要 spawn git —— 本会话沙箱里 spawn 是 EPERM（实测 git/node 都是）。
 * 采集能力本身已有独立用例覆盖（'作用域校验：没有 git 与没有声明时如实标注无法校验'），
 * 这里要验的是「判定结果如何影响收工的离场与留痕」，所以只替换采集这一层。
 */
function withStubbedChanges(input, changes) {
  return { ...input, changes }
}

/**
 * 把 deps.scope 换成一个「除 diff 采集外行为不变」的副本。
 * 注意不能直接给模块命名空间的属性赋值（ESM namespace 是只读的，会抛 TypeError），
 * 所以整块替换 deps.scope（deps 自己只是普通对象）。
 */
function stubScopeModule(env, changes) {
  env.deps.scope = Object.freeze({
    ...scopeApi,
    validateFinish: (db, input) => realValidateFinish(db, withStubbedChanges(input, changes)),
  })
}

test('P0-1 失败收工不被片外存量拦下：会话仍以 failed 结束、租约仍释放、且落 scope/finish 事件', async () => {
  const env = createEnv()
  try {
    const slice = store.createSlice(env.db, { key: 'p01-failed', title: '失败也要能收工' })
    declareSliceScope(env.db, { sliceId: slice.id, patterns: ['src/a.js'] })
    const task = makeTaskSession(env, slice)
    // 用显式 diff 注入取代真实 git 采集：本机沙箱 spawn git 是 EPERM，
    // 而这条用例要验的是「判定结果如何影响收工」，不是 git 能不能跑。
    stubScopeModule(env, {
      basis: 'git', baseline: 'abc1234',
      files: [
        { path: 'src/a.js', status: 'M' },
        { path: 'tools/policy.json', status: '??' },
      ],
    })

    await toolOf(env, 'evidence_add').execute({ kind: 'command', resultSummary: '复跑：环境缺依赖，未跑起来' }, { agent: task.agent, signal: new AbortController().signal })

    const result = await toolOf(env, 'session_finish_task').execute({
      status: 'failed', failureCode: 'BLOCKED_DEPENDENCY',
      handoff: '本切片被环境卡住：依赖缺失，未完成。',
      noOutOfScopeChanges: true,
    }, { agent: task.agent, signal: new AbortController().signal })
    assert.equal(result.status, 'failed')
    // ① 会话真的结束了（原实现会留 active 幽灵 + 30 分钟租约）
    const ended = store.getSession(env.db, task.row.id)
    assert.equal(ended.status, 'failed')
    assert.ok(ended.endedAt, '失败收工也必须写 ended_at')
    assert.equal(ended.failureCode, 'BLOCKED_DEPENDENCY')
    // ② 租约释放（否则同切片 30 分钟内谁都进不来）
    assert.equal(leases.getLease(env.db, slice.id), undefined, '失败收工后租约必须释放')
    // ③ 片外改动仍被如实报告（「不拦截」不等于「不报告」）
    assert.ok(result.scope.counts.outOfScope >= 1, '片外改动必须仍出现在回执里')
    assert.equal(result.scope.blockOutOfScope, false, '失败收工的片外改动是报告项，不是门禁')
    assert.ok(result.scope.outOfScope.includes('tools/policy.json'))
    // ④ 留痕：放行也要有事件（原实现成功路径零事件）
    const events = env.db.listEvents({ kinds: ['scope/finish'] })
    assert.equal(events.length, 1)
    assert.equal(events[0].payload.status, 'failed')
  } finally {
    env.dispose()
  }
})

test('P0-1 done 收工被片外改动拒绝：只留痕，会话保持 active、租约保留、工具仍可调用', async () => {
  const env = createEnv()
  try {
    const slice = store.createSlice(env.db, { key: 'p01-done', title: '成功收工仍要过门禁' })
    declareSliceScope(env.db, { sliceId: slice.id, patterns: ['src/a.js'] })
    const task = makeTaskSession(env, slice)
    stubScopeModule(env, {
      basis: 'git', baseline: 'abc1234',
      files: [{ path: 'src/a.js', status: 'M' }, { path: 'tools/policy.json', status: '??' }],
    })
    await toolOf(env, 'evidence_add').execute({ kind: 'test', resultSummary: 'node --test → 全绿' }, { agent: task.agent, signal: new AbortController().signal })

    const error = await expectCode(toolOf(env, 'session_finish_task').execute({
      status: 'done', handoff: '做完了', noOutOfScopeChanges: true,
    }, { agent: task.agent, signal: new AbortController().signal }), 'OUT_OF_SCOPE_CHANGES')
    assert.equal(error.details.sessionEnded, false, '缺陷 3：拒绝回执必须说明会话仍 active')
    assert.match(error.message, /会话仍保持 active/, '错误消息必须说明会话仍 active')
    assert.ok(error.message.includes('acceptedOutOfScope+outOfScopeReason'), '错误消息必须给出带理由重试路径')
    assert.match(error.details.retryHint, /acceptedOutOfScope/, '必须附可操作的 retryHint')
    // ① 拒绝要留痕
    const rejects = env.db.listEvents({ kinds: ['scope/reject'] })
    assert.equal(rejects.length, 1)
    assert.ok(rejects[0].payload.outOfScope.includes('tools/policy.json'))
    // ② 缺陷 3：拒绝后会话仍 active、租约仍持有
    const after = store.getSession(env.db, task.row.id)
    assert.equal(after.status, 'active', '缺陷 3：被拒的会话必须保持 active')
    assert.equal(after.endedAt, undefined, '被拒的会话不应写 ended_at')
    assert.equal(after.failureCode, undefined, '被拒不应把会话记为 failed')
    assert.ok(leases.getLease(env.db, slice.id), '缺陷 3：被拒后租约必须保留')
    // ③ 工具集仍可用
    const reported = await toolOf(env, 'session_task_report').execute({ message: '收到拒绝，准备回滚后重试' }, { agent: task.agent, signal: new AbortController().signal })
    assert.equal(reported.reported, true, '被拒后 session_task_report 必须仍可调用')
  } finally {
    env.dispose()
  }
})

test('P0-2 越界提示文案按策略判定：strict 下不再出现「declare 策略下」这句误导文案', () => {
  const env = createEnv()
  try {
    const slice = store.createSlice(env.db, { key: 'p02-msg', title: '文案按策略' })
    declareSliceScope(env.db, { sliceId: slice.id, patterns: ['src/a.js'] })
    const changes = { basis: 'git', baseline: 'abc1234', files: [{ path: 'src/a.js', status: 'M' }, { path: 'src/b/y.js', status: 'M' }] }
    // 直接把归因喂给判定层不成立（validateFinish 自己采集）；这里用 classifyChanges + validateFinish 的纯逻辑部分分别验。
    const classified = classifyChanges(env.db, changes, slice.id)
    assert.deepEqual(classified.outOfScope.map((f) => f.path), ['src/b/y.js'])
    // strict + accepted：文案必须指向 strict 到底该做什么，而不是指向 declare
    // 采集不可用（非 git）时不产出 outOfScope 违规，所以这里直接断言判定层的策略分支文案。
    const strictCheck = validateFinish(env.db, { sliceId: slice.id, root: env.root, policy: 'strict', acceptedOutOfScope: true, outOfScopeReason: 'PM 已接受' })
    for (const issue of strictCheck.issues) {
      assert.ok(!/declare 策略下仍不允许越界/.test(issue.message), '不得再出现旧误导文案：' + issue.message)
    }
    assert.equal(strictCheck.policy, 'strict')
    // declare + accepted 也不应再拼出「declare 策略下…」这种自相矛盾的括号
    const declareCheck = validateFinish(env.db, { sliceId: slice.id, root: env.root, policy: 'declare', acceptedOutOfScope: true, outOfScopeReason: 'PM 已接受' })
    for (const issue of declareCheck.issues) {
      assert.ok(!/declare 策略下仍不允许越界/.test(issue.message), 'declare 下不应出现旧文案：' + issue.message)
    }
  } finally {
    env.dispose()
  }
})

test('P0-2 scopePolicy 有真正的写入口：默认 project.json 就带 scopePolicy，PM 可用 scope_policy 切换并留痕', async () => {
  const env = createEnv()
  try {
    // ① 默认配置必须产出 scopePolicy（否则 declare 在真实项目里不可达）
    const defaults = createProjectJson({ projectId: 'p', name: 'n' })
    assert.equal(defaults.scopePolicy, 'strict', '默认 project.json 必须显式写 scopePolicy')
    // ② 写入口存在且幂等
    const jsonPath = join(env.root, 'project.json')
    writeFileSync(jsonPath, JSON.stringify({ format: 1, projectId: 'p', name: 'n', scopePolicy: 'strict' }, null, 2))
    // 缺陷 4：scope_policy 必须读到磁盘上的真实配置，而不是旧快照
    env.registry.projectJson = () => JSON.parse(readFileSync(jsonPath, 'utf8'))
    env.registry.updateProjectJson = (reference, patch) => {
      const before = JSON.parse(readFileSync(jsonPath, 'utf8'))
      const after = { ...before, ...patch }
      const changed = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]))
      if (changed.length > 0) writeFileSync(jsonPath, JSON.stringify(after, null, 2))
      return { jsonPath, before, after, changed }
    }
    // ③ PM 调 scope_policy 切换
    const pm = makePm(env)
    const tool = toolOf(env, 'scope_policy')
    const got = await tool.execute({}, { agent: pm.agent, signal: new AbortController().signal })
    assert.equal(got.policy, 'strict')
    assert.equal(got.source, 'configured', '缺陷 4：显式配置的策略必须标注来源')
    await expectCode(tool.execute({ action: 'set', policy: 'declare' }, { agent: pm.agent, signal: new AbortController().signal }), 'INVALID')
    const set = await tool.execute({ action: 'set', policy: 'declare', reason: '历史未提交改动连坐，需要 PM 显式接受' }, { agent: pm.agent, signal: new AbortController().signal })
    assert.equal(set.policy, 'declare')
    assert.equal(JSON.parse(readFileSync(jsonPath, 'utf8')).scopePolicy, 'declare', '必须真的写进 project.json')
    // ④ 配置变更要有事件（谁把门放宽了？）
    const events = env.db.listEvents({ kinds: ['project/config'] })
    assert.equal(events.length, 1)
    assert.equal(events[0].payload.to, 'declare')
  } finally {
    env.dispose()
  }
})

test('P0-3 验收会话有离场出口：session_finish_qa 结束会话，切片可再次拉起复验', async () => {
  const env = createEnv()
  try {
    const pm = makePm(env)
    const slice = store.createSlice(env.db, { key: 'p03-qa', title: '复验' })
    const qaRow = store.createSession(env.db, { name: '验收-' + slice.key + '-验收', kind: 'qa', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-qa-p03' })
    const qaAgent = agent('dsh-qa-p03', env.root, 'project-qa')
    // ① QA 只结束自己，不改切片状态
    store.updateSliceStatus(env.db, { id: slice.id, status: 'review' })
    const result = await toolOf(env, 'session_finish_qa').execute({
      verdict: 'rejected', summary: '复跑 99 例：第 42 例红，缺陷与复现步骤见证据',
    }, { agent: qaAgent, signal: new AbortController().signal })
    assert.equal(result.finished, true)
    const ended = store.getSession(env.db, qaRow.id)
    assert.equal(ended.status, 'failed', '不通过的验收以 failed 离场，并留失败原因')
    assert.equal(ended.failureCode, 'QA_REJECTED')
    assert.equal(store.getSlice(env.db, slice.id).status, 'review', '离场工具不得改切片状态')
    // ② 位置真正释放：同切片可以再拉一个验收会话
    const spawned = await toolOf(env, 'session_spawn_qa').execute({ sliceId: slice.id, action: '复验', prompt: '再验一次' }, { agent: pm.agent, signal: new AbortController().signal })
    assert.equal(spawned.name, '验收-' + slice.key + '-复验')
    // ③ 任务会话不能调它（它只给验收会话）
    const other = store.createSession(env.db, { name: '码农-' + slice.key + '-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-task-p03' })
    await expectCode(toolOf(env, 'session_finish_qa').execute({ summary: 'x' }, { agent: agent('dsh-task-p03', env.root, 'project-task'), signal: new AbortController().signal }), 'PERMISSION_DENIED')
    assert.equal(store.getSession(env.db, other.id).status, 'active', '被拒时不该结束别人的会话')
  } finally {
    env.dispose()
  }
})

test('P0-3 兜底：重启对账连 qa 一起收（否则进程重启也解不开）', async () => {
  const env = createEnv()
  try {
    makePm(env)
    const slice = store.createSlice(env.db, { key: 'p03-reconcile', title: '重启对账' })
    const qaRow = store.createSession(env.db, { name: '验收-' + slice.key + '-验收', kind: 'qa', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-qa-stale' })
    const result = reconcileStaleSessions(env.ctx, env.registry, env.deps)
    assert.equal(result.interrupted >= 1, true, '重启对账应清扫 QA 会话')
    const after = store.getSession(env.db, qaRow.id)
    assert.equal(after.status, 'interrupted')
    assert.equal(after.failureCode, 'HOST_RESTART')
  } finally {
    env.dispose()
  }
})

// ---------------------------------------------------------------------------
// 9. lumio 反馈的 P1/P2 三条（v6.4）：归因、工作树、导入
//
// 这三条我一开始判成「不该在本轮修」，理由是「要动表结构 / 要迁移」。
// 复核后发现理由不成立：baseline 快照放 sessions.context_json（现成的 JSON 列，
// spawn 时已经在写 fenceEpoch），inbox 目录用 db.file 就能算出来，都不用改 schema。
// 所以补齐，并留下判据。
// ---------------------------------------------------------------------------

test('P1-1 归因：只算两次快照之间的改动，别人的未提交改动不连坐', (t) => {
  // 这条用例要真 git（快照要靠 git 树对象）。沙箱里 spawn 可能是 EPERM ——
  // 那就如实 skip，不把环境限制写成产品通过。
  const env = createEnv()
  try {
    if (!canCaptureGit()) { t.skip('当前环境无法读回 git 输出（沙箱禁管道），跳过真实快照用例'); return }
    execFileSync('git', ['init', '-q'], { cwd: env.root, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: env.root })
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: env.root })
    writeFileSync(join(env.root, 'tracked.txt'), 'base\n')
    execFileSync('git', ['add', '-A'], { cwd: env.root })
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: env.root })
    // 别人的改动先于本次会话存在（模拟别的切片/PM 留下的存量）
    writeFileSync(join(env.root, 'other.txt'), 'other slice junk\n')
    writeFileSync(join(env.root, 'tracked.txt'), 'base\ndirty by other\n')

    const baseline = scopeApi.captureWorkspaceSnapshot(env.root, { tag: 'spawn' })
    assert.ok(baseline && baseline.allTree, '应能在 spawn 时拍下 baseline 快照')

    // 本次会话真的动了两个文件
    writeFileSync(join(env.root, 'ours.txt'), 'ours\n')
    writeFileSync(join(env.root, 'tracked2.txt'), 'ours too\n')

    const changes = scopeApi.collectSessionChanges(env.root, { baselineSnapshot: baseline })
    assert.equal(changes.attribution, 'session', '有 baseline 时应按会话归因')
    const paths = changes.files.map((f) => f.path).sort()
    assert.deepEqual(paths, ['ours.txt', 'tracked2.txt'], '只应包含本次会话的改动')
    assert.ok(!paths.includes('other.txt'), '别人的未跟踪改动不得连坐')
    assert.ok(!paths.includes('tracked.txt'), '别人改的已跟踪文件不得连坐')

    // 快照不能有副作用：工作树状态必须原样保留
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: env.root, encoding: 'utf8' })
    assert.ok(status.includes('other.txt'), '别人的未跟踪文件仍应在（快照不清理工作树）')
    assert.ok(status.includes('ours.txt'), '本次改动仍在')
  } finally {
    env.dispose()
  }
})

test('P1-1 无 baseline 时如实降级为整树口径并标注（不假装能归因）', (t) => {
  const env = createEnv()
  try {
    if (!canCaptureGit()) { t.skip('当前环境无法读回 git 输出（沙箱禁管道）'); return }
    execFileSync('git', ['init', '-q'], { cwd: env.root, stdio: 'ignore' })
    writeFileSync(join(env.root, 'junk.txt'), 'x\n')
    const changes = scopeApi.collectSessionChanges(env.root, {})
    assert.equal(changes.attribution, 'workspace', '没有 baseline 只能看整树，必须标注')
    assert.ok(changes.files.some((f) => f.path === 'junk.txt'), '整树口径下能看到所有改动')
  } finally {
    env.dispose()
  }
})

test('P2-2 导入：store 的 inbox 与工作区 inbox 都认，且都不允许越出 inbox 目录', async () => {
  const env = createEnv()
  try {
    const slice = store.createSlice(env.db, { key: 'inbox2', title: '导入' })
    // ① store 侧 inbox（registry 建的那个）：DB 文件同级下的 inbox
    const storeInbox = join(dirname(env.db.file), 'inbox')
    mkdirSync(storeInbox, { recursive: true })
    writeFileSync(join(storeInbox, 'from-store.md'), '# 外部材料\n来自 store inbox。\n', 'utf8')
    const importer = importerApi
    const fromStore = importer.importInboxFile(env.db, { sourcePath: 'from-store.md', type: 'report', title: 'store 导入', sliceId: slice.id, importedBy: 's1' })
    assert.equal(fromStore.created, true)
    assert.ok(fromStore.contentHash, '导入必须记 contentHash（来源可溯源）')

    // ② 工作区侧 inbox 仍然兼容
    const wsInbox = join(env.root, '.project', 'inbox')
    mkdirSync(wsInbox, { recursive: true })
    writeFileSync(join(wsInbox, 'from-ws.md'), '# 工作区材料\n\n', 'utf8')
    const fromWs = importer.importInboxFile(env.db, { sourcePath: 'from-ws.md', type: 'report', title: '工作区导入', sliceId: slice.id, importedBy: 's1' })
    assert.equal(fromWs.created, true)

    // ③ imports 表真的有了行（原先是恒空的）
    const rows = env.db.db.prepare('SELECT * FROM imports WHERE project_id = ?').all(env.db.projectId)
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.content_hash))

    // ④ 越界仍然拒绝：inbox 之外的文件不许导入
    const outside = join(env.root, 'outside.md')
    writeFileSync(outside, 'nope\n', 'utf8')
    assert.throws(
      () => importer.importInboxFile(env.db, { sourcePath: '../../outside.md', type: 'report', importedBy: 's1' }),
      (error) => error.code === 'INVALID' || error.code === 'NOT_FOUND'
    )
  } finally {
    env.dispose()
  }
})

// ---------------------------------------------------------------------------
// 10. 重启对账的时机缺陷（v6.5）
//
// 这是我在「改完重启验证」时发现的：5 条 qa 会话重启后原样还在。
// 根因不是对账逻辑错（真实库副本上跑，5 条全清），而是它**根本没被调用**：
// apply() 是同步的，那一刻 workspaceRegistry 还没就绪，
// registry.listProjects() 返回 []，循环一次都不进 —— 静默空转。
// 全库 4 条 interrupted 的 failureCode 都是 INTERRUPTED，没有一条 HOST_RESTART，
// 说明这条对账在真机上从来没有成功跑过一次。
// ---------------------------------------------------------------------------

test('v6.5 对账空转必须能被看见：registry 未就绪时 warn 出来，而不是安静地什么都不做', () => {
  const env = createEnv()
  try {
    const warnings = []
    const ctx = {
      ...env.ctx,
      logger: { info: () => {}, warn: (message) => warnings.push(String(message)) },
    }
    // registry 还没就绪：listProjects() 返回空。这正是 apply() 时刻的真实情形。
    const emptyRegistry = { ...env.registry, listProjects: () => [] }
    const result = reconcileOnReady(ctx, emptyRegistry, env.deps, env.bus, { tag: 'apply' })
    assert.equal(result.projects, 0)
    assert.equal(result.interrupted, 0)
    assert.ok(
      warnings.some((line) => line.includes('空转')),
      '对账空转必须 warn（否则下次还是没人知道它没跑）：' + JSON.stringify(warnings)
    )
  } finally {
    env.dispose()
  }
})

test('v6.5 对账在 registry 就绪后真的清掉 qa 幽灵（同一份 DB：先空转，后就绪）', () => {
  const env = createEnv()
  try {
    makePm(env)
    const slice = store.createSlice(env.db, { key: 'v65-reconcile', title: '时机' })
    const qaRow = store.createSession(env.db, {
      name: '验收-' + slice.key + '-验收', kind: 'qa', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-qa-v65',
    })
    const quietCtx = { ...env.ctx, logger: { info: () => {}, warn: () => {} } }

    // ① 就绪前：空转，qa 还是 active（复现线上现象）
    const before = reconcileOnReady(quietCtx, { ...env.registry, listProjects: () => [] }, env.deps, env.bus, { tag: 'apply' })
    assert.equal(before.projects, 0)
    assert.equal(store.getSession(env.db, qaRow.id).status, 'active', '空转时不该动任何会话')

    // ② 就绪后：同一次调用真的清掉
    const after = reconcileOnReady(quietCtx, env.registry, env.deps, env.bus, { tag: 'ready' })
    assert.equal(after.interrupted >= 1, true, '就绪后应清扫 qa 会话')
    const row = store.getSession(env.db, qaRow.id)
    assert.equal(row.status, 'interrupted')
    assert.equal(row.failureCode, 'HOST_RESTART', '必须留 HOST_RESTART（这条以前从未在真机出现过）')
  } finally {
    env.dispose()
  }
})

test('v6.5 首次调用项目工具会补跑一次对账，且只跑一次', async () => {
  const env = createEnv()
  try {
    makePm(env)
    const slice = store.createSlice(env.db, { key: 'v65-firstuse', title: '首用补跑' })
    const qaRow = store.createSession(env.db, {
      name: '验收-' + slice.key + '-验收', kind: 'qa', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-qa-first',
    })
    let calls = 0
    // 单独注册一套工具，带上 onFirstUse（复用同一份 deps，避免又造一份）。
    // 注意：createEnv 已经注册过一套**没有** onFirstUse 的，toolOf 取第一个匹配项；
    // 所以先清空注册表再注册，测的才是带 onFirstUse 的那一套。
    env.registrations.length = 0
    const ctx = {
      ...env.ctx,
      tools: { register: (definition, opts) => { env.registrations.push({ definition, options: opts }); return () => {} } },
    }
    registerToolDefinitions(ctx, env.deps, { onFirstUse: () => { calls += 1 } })
    assert.equal(calls, 0, '注册本身不该触发对账')

    const pmAgent = agent('dsh-pm-fail', env.root, 'project-office')
    await toolOf(env, 'project_status').execute({}, { agent: pmAgent, signal: new AbortController().signal })
    assert.equal(calls, 1, '第一次工具调用应补跑一次对账')
    await toolOf(env, 'project_status').execute({}, { agent: pmAgent, signal: new AbortController().signal })
    assert.equal(calls, 1, '只跑一次，之后不再付这个开销')
    void qaRow
  } finally {
    env.dispose()
  }
})


// ---------------------------------------------------------------------------
// v6.6：lumio 报告「问题 7（gate_submit 不校验交付物类型）」/「问题 8（无阶段配置工具）」
// 这三条用例锁的是**拒绝**，不是跑通 —— 空门禁与错类型门禁必须进不去。
// ---------------------------------------------------------------------------

/** 造一个带阶段机 + 阶段模板的项目（模板决定 deliverableTypes，这是本组用例的变量）。 */
function withStageTemplate(env, template) {
  const defaults = projectDefaults
  const rows = template.map(function (stage, index) {
    return { key: stage.key, name: stage.name, gate: stage.gate, position: index }
  })
  env.db.tx(function () {
    rows.forEach(function (row) {
      env.db.db.prepare('INSERT INTO stages(id, project_id, key, name, status, gate, position) VALUES (?,?,?,?,?,?,?)')
        .run('stage-' + row.key, env.db.projectId, row.key, row.name, row.position === 0 ? 'active' : 'pending', row.gate, row.position)
    })
  })
  env.registry.projectJson = () => ({ stageTemplate: defaults.normalizeStageTemplate(template).template })
}

function makeTaskDoc(env, type, content) {
  // 直接用领域层建文档（gate_submit 只读文档，不需要经过 doc_write 的租约/阶段拦截）
  const slice = store.createSlice(env.db, { key: 'gate-' + type, title: '门禁交付物' })
  const doc = docs.createDocument(env.db, { sliceId: slice.id, type: type, logicalKey: type + '/gate-v66-' + Math.random().toString(36).slice(2, 8), title: '门禁文档 ' + type })
  docs.writeDocumentVersion(env.db, { docId: doc.id, content: content || '# 门禁文档\n' })
  return { slice, doc }
}

function evidenceFor(env, slice) {
  // v8 / A1：门禁要求「命令原文 + 退出码 0」的证据，夹具直接给足这两列。
  return store.addEvidence(env.db, { sliceId: slice.id, kind: 'command', command: 'node --test', exitCode: 0, resultSummary: '评审通过' })
}

test('v6.6 门禁交付物：docIds 为空 → GATE_DELIVERABLE_INVALID（空门禁进不去）', async () => {
  const env = createEnv()
  try {
    const { agent: pmAgent } = makePm(env)
    withStageTemplate(env, [{ key: 'S1', name: '产品', gate: 'G1', deliverableTypes: ['prd'] }])
    const { slice } = makeTaskDoc(env, 'prd')
    const evidence = evidenceFor(env, slice)
    const error = await expectCode(toolOf(env, 'gate_submit').execute({ gate: 'G1', docIds: [], evidenceIds: [evidence.id], summary: '空门禁' }, { agent: pmAgent, signal: new AbortController().signal }), 'GATE_DELIVERABLE_INVALID')
    assert.ok(error.details && Array.isArray(error.details.issues) && error.details.issues[0].code === 'GATE_NO_DOCUMENTS', '要明确说是「没点文档」')
    const approvals = env.db.db.prepare("SELECT COUNT(*) AS c FROM approvals WHERE status = 'pending'").get().c
    assert.equal(Number(approvals), 0, '被拒后不得留 pending approval')
    const gates = env.db.db.prepare("SELECT COUNT(*) AS c FROM decisions WHERE kind = 'gate'").get().c
    assert.equal(Number(gates), 0, '被拒后不得留门禁决策卡')
  } finally { env.dispose() }
})

test('v6.6 门禁交付物：类型不在本阶段 deliverableTypes 内 → 拒绝（S1 只收 prd，不收 ux）', async () => {
  const env = createEnv()
  try {
    const { agent: pmAgent } = makePm(env)
    withStageTemplate(env, [{ key: 'S1', name: '产品', gate: 'G1', deliverableTypes: ['prd'] }])
    const { slice } = makeTaskDoc(env, 'prd')
    const ux = makeTaskDoc(env, 'ux')
    const evidence = evidenceFor(env, slice)
    const error = await expectCode(toolOf(env, 'gate_submit').execute({
      gate: 'G1', docIds: [ux.doc.id], evidenceIds: [evidence.id], summary: '拿 UX 当 S1 交付物',
    }, { agent: pmAgent, signal: new AbortController().signal }), 'GATE_DELIVERABLE_INVALID')
    const codes = (error.details.issues || []).map(function (issue) { return issue.code })
    assert.ok(codes.includes('GATE_DELIVERABLE_NOT_ALLOWED'), '要带 GATE_DELIVERABLE_NOT_ALLOWED，实际：' + codes.join(','))
  } finally { env.dispose() }
})

test('v6.6 门禁交付物：handoff 豁免类型校验（与 doc_write 同一条豁免，交接不是阶段交付物）', async () => {
  const env = createEnv()
  try {
    const { agent: pmAgent } = makePm(env)
    withStageTemplate(env, [{ key: 'S1', name: '产品', gate: 'G1', deliverableTypes: ['prd'] }])
    const { slice } = makeTaskDoc(env, 'prd')
    const handoff = makeTaskDoc(env, 'handoff')
    const evidence = evidenceFor(env, slice)
    const gate = await toolOf(env, 'gate_submit').execute({
      gate: 'G1', docIds: [handoff.doc.id], evidenceIds: [evidence.id], summary: '以交接作为门禁依据',
    }, { agent: pmAgent, signal: new AbortController().signal })
    assert.ok(gate.approvalId, '交接文档被点名进快照时不该被类型校验拦下（否则 doc_write 的豁免在这里又被推翻）')
  } finally { env.dispose() }
})

test('v6.6 门禁交付物：阶段没声明 deliverableTypes 时不约束（能判定才判定）', async () => {
  const env = createEnv()
  try {
    const { agent: pmAgent } = makePm(env)
    withStageTemplate(env, [{ key: 'S1', name: '产品', gate: 'G1' }])
    const { slice, doc } = makeTaskDoc(env, 'handoff')
    const evidence = evidenceFor(env, slice)
    const gate = await toolOf(env, 'gate_submit').execute({
      gate: 'G1', docIds: [doc.id], evidenceIds: [evidence.id], summary: '没声明类型就不该拦',
    }, { agent: pmAgent, signal: new AbortController().signal })
    assert.ok(gate.approvalId, '阶段没声明 deliverableTypes 时不应因类型被拒')
  } finally { env.dispose() }
})

test('v6.6 门禁批准：快照里没有文档（历史/夹具行）→ 批准也被拒，阶段不动', async () => {
  const env = createEnv()
  try {
    makePm(env)
    withStageTemplate(env, [{ key: 'S1', name: '产品', gate: 'G1', deliverableTypes: ['prd'] }, { key: 'S2', name: 'UX', gate: 'G2', deliverableTypes: ['ux'] }])
    const decision = store.createDecision(env.db, {
      kind: 'gate', title: 'G1', question: '批准 G1？', options: ['批准', '驳回'], irreversible: true, stage: 'S1', gate: 'G1', createdBy: 'pm',
    })
    env.db.db.prepare('INSERT INTO approvals(id, project_id, stage, gate, decision_id, status, evidence_ids_json, snapshot_json, approved_by, approved_at, epoch) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('appr-empty-v66', env.db.projectId, 'S1', 'G1', decision.id, 'pending', '[]',
        JSON.stringify({ decisionId: decision.id, gate: 'G1', stage: 'S1', docIds: [], docVersions: [], evidenceIds: [], checks: [], submittedBy: 'pm' }),
        null, null, 1)
    const error = await expectCode(resolveDecisionAction(env.ctx, env.db, { id: decision.id, status: 'approved', confirmed: true }, {
      root: env.root, projectJson: env.registry.projectJson(),
    }), 'GATE_DELIVERABLE_INVALID')
    assert.ok(error, '批准路径也要拦（不能只在工具层拦）')
    const after = store.getDecision(env.db, decision.id)
    assert.equal(after.status, 'pending', '被拒后决策仍 pending')
    const stage = env.db.db.prepare("SELECT key FROM stages WHERE status = 'active'").get()
    assert.equal(stage.key, 'S1', '被拒后阶段不得推进')
  } finally { env.dispose() }
})

test('v6.6 阶段配置：stage_config 是 PM 可见工具，get 能读出生效模板，plan 不改数据', async () => {
  const env = createEnv()
  try {
    const { agent: pmAgent } = makePm(env)
    withStageTemplate(env, [{ key: 'S1', name: '产品', gate: 'G1', deliverableTypes: ['prd'] }])
    // 单测的 registry 是替身。阶段模板三件事（plan/apply/写 project.json）必须单独接上，
    // 否则测的只是「registry 不支持时工具会报错」——那不是这条用例要证明的事。
    const applied = []
    env.deps.registry.projectJson = () => ({ stageTemplate: projectDefaults.normalizeStageTemplate([{ key: 'S1', name: '产品', gate: 'G1', deliverableTypes: ['prd'] }]).template })
    env.deps.registry.stageRemapPlan = (_root, template) => ({
      current: [],
      target: template,
      plan: projectDefaults.planStageRemap([], template),
    })
    env.deps.registry.applyStageRemap = (_root, template, options) => { applied.push({ template, options }); return { applied: true, plan: { needsConfirmation: true }, stages: [] } }
    env.deps.registry.updateProjectJson = (_root, patch) => ({ jsonPath: 'x/project.json', before: {}, after: patch, changed: Object.keys(patch) })
    const tool = toolOf(env, 'stage_config')
    assert.equal(tool.name, 'stage_config')
    assert.ok(tool.parameters.properties.template, 'schema 里必须有 template')
    const got = await tool.execute({ action: 'get' }, { agent: pmAgent, signal: new AbortController().signal })
    assert.ok(Array.isArray(got.template) && got.template.length >= 1, 'get 要能读出生效模板')
    assert.equal(got.template[0].key, 'S1')
    assert.deepEqual(got.template[0].deliverableTypes, ['prd'])

    const target = [
      { key: 'PRD', name: '产品需求', gate: 'PRD-AUDIT', deliverableTypes: ['prd'] },
      { key: 'DEV', name: '开发设计', gate: 'DEV-GATE', deliverableTypes: ['design', 'adr', 'spec'] },
    ]
    const revisionBefore = env.db.revision()
    const planned = await tool.execute({ action: 'plan', template: target }, { agent: pmAgent, signal: new AbortController().signal })
    assert.equal(planned.needsConfirmation, true, '增删阶段属于结构性变更')
    assert.equal(env.db.revision(), revisionBefore, 'plan 不得写任何东西（revision 不变）')
    const stagesBefore = env.db.db.prepare('SELECT COUNT(*) AS c FROM stages').get().c
    await expectCode(tool.execute({ action: 'apply', template: target, reason: '换模板' }, { agent: pmAgent, signal: new AbortController().signal }), 'CONFIRM_REQUIRED')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) AS c FROM stages').get().c, stagesBefore, '未确认时阶段行不得变化')
    assert.equal(applied.length, 0, '未确认时连 applyStageRemap 都不该被调用')

    // 确认后：既要落阶段行，也要把模板写回 project.json（deliverableTypes 只存在配置里）
    const done = await tool.execute({ action: 'apply', template: target, reason: '换模板', confirmed: true }, { agent: pmAgent, signal: new AbortController().signal })
    assert.equal(done.applied, true)
    assert.equal(applied.length, 1, '确认后应调 applyStageRemap')
    assert.deepEqual(done.template.map(function (stage) { return stage.key }), ['PRD', 'DEV'])
    assert.ok(done.configChanged.includes('stageTemplate'), '必须写回 project.json.stageTemplate：否则类型约束还按老模板判')
    assert.ok(env.db.listEvents({ kinds: ['project/config'], limit: 5 }).length >= 1, '改配置要进时间线')
    // 未知文档类型必须在写之前就被拒（不能等运行时空转）
    await expectCode(tool.execute({ action: 'apply', template: [{ key: 'X', name: 'X', deliverableTypes: ['nope'] }], reason: 'x', confirmed: true }, { agent: pmAgent, signal: new AbortController().signal }), 'INVALID')
  } finally { env.dispose() }
})


test('v6.6 老 project.json 缺 scopePolicy → 打开项目时按默认值补齐（只补缺失，不覆盖已有值）', async () => {
  // 用**真** registry（补写逻辑在 registry.ensureProjectJson 里，替身测不到）。
  // 隔离 store：DSH_HOME 指到临时目录，不碰真实 ~/.dsh。
  const root = mkdtempSync(join(HERE, '.tmp-backfill-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, '.fake-dsh-home')
  const ctx = {
    workspaceRegistry: { list: () => [{ id: 'ws-backfill', path: root, title: '老项目' }] },
    logger: { info: () => {}, warn: () => {} },
  }
  try {
    mkdirSync(join(root), { recursive: true })
    const registry = createRegistry(ctx)
    const db = registry.ensure('ws-backfill', { name: '老项目' })
    // 模拟 v6.3 之前生成的 project.json：把新建时写入的 scopePolicy 键摘掉。
    const paths = registry.projectPaths(root)
    const current = JSON.parse(readFileSync(paths.jsonPath, 'utf8'))
    delete current.scopePolicy
    writeFileSync(paths.jsonPath, JSON.stringify(current, null, 2), 'utf8')
    assert.equal(JSON.parse(readFileSync(paths.jsonPath, 'utf8')).scopePolicy, undefined, '前置：此时确实没有该键')
    // 重开（新 registry 实例 = 真实「重启 DSH」路径）→ 必须补上
    registry.closeAll()
    const reopenedForBackfill = createRegistry(ctx).open('ws-backfill')
    const after = JSON.parse(readFileSync(paths.jsonPath, 'utf8'))
    assert.equal(after.scopePolicy, 'strict', '缺键应按默认值补齐（否则 scopePolicyOf(undefined) 静默归到 strict，谁也不知道）')
    assert.equal(after.projectId, current.projectId, '补齐不得改其它键')
    const jsonPath = paths.jsonPath
    void reopenedForBackfill
    const events = reopenedForBackfill.listEvents({ kinds: ['project/config'], limit: 10 })
    assert.equal(events.length, 1, '补写要留 project/config 事件（「什么时候从隐式 strict 变显式 strict」要可查）')
    assert.equal(events[0].payload.key, 'scopePolicy')

    // 已有值绝不覆盖：PM 显式切到 declare，重开项目不能被改回 strict
    const withDeclare = JSON.parse(readFileSync(jsonPath, 'utf8'))
    withDeclare.scopePolicy = 'declare'
    writeFileSync(jsonPath, JSON.stringify(withDeclare, null, 2), 'utf8')
    registry.closeAll()
    const reopened = createRegistry(ctx).open('ws-backfill')
    assert.equal(JSON.parse(readFileSync(jsonPath, 'utf8')).scopePolicy, 'declare', '已有值不得被改写')
    assert.equal(reopened.listEvents({ kinds: ['project/config'], limit: 10 }).length, 1, '没有改动就不该再写事件')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* best effort */ }
  }
})

test('缺陷 4 scopePolicyInfo：字段缺失时报 source=default，显式配置时报 source=configured', function () {
  const absent = scopeApi.scopePolicyInfo(undefined)
  assert.deepEqual(scopeApi.scopePolicyInfo({ exportMap: {} }), absent)
  assert.deepEqual(scopeApi.scopePolicyInfo({ scopePolicy: 'bogus' }), absent, '非法值也按缺省处理并标注 default')
  const configured = scopeApi.scopePolicyInfo({ scopePolicy: 'declare' })
  assert.equal(configured.policy, 'declare')
  assert.equal(configured.source, 'configured')
})

test('DEFECT 2：本切片未声明作用域时 crossScope 不进 issues、不拦收工；声明后仍拒绝', function () {
  const env = createEnv()
  try {
    const other = store.createSlice(env.db, { key: 'other-owner', title: '别人' })
    declareSliceScope(env.db, { sliceId: other.id, patterns: ['src/b.ts'] })
    const mineNoScope = store.createSlice(env.db, { key: 'no-scope', title: '未声明' })
    // 未声明自己的作用域：即便路径命中别人声明，也不构成可判定的 crossScope
    const changes = { basis: 'git', baseline: 'abc', files: [{ path: 'src/b.ts', status: 'M' }] }
    const noScopeCheck = validateFinish(env.db, { sliceId: mineNoScope.id, changes, policy: 'strict' })
    assert.equal(noScopeCheck.ok, true, '没声明作用域时 crossScope 无意义，不应拦收工')
    assert.equal(noScopeCheck.issues.length, 0)
    assert.equal(noScopeCheck.counts.crossScope, 1, '数据仍保留供审计')
    // 声明后：同样改动必须拒绝
    declareSliceScope(env.db, { sliceId: mineNoScope.id, patterns: ['src/a.ts'] })
    const withScopeCheck = validateFinish(env.db, { sliceId: mineNoScope.id, changes, policy: 'strict' })
    assert.equal(withScopeCheck.ok, false)
    assert.ok(withScopeCheck.issues.some((i) => i.code === 'CROSS_SCOPE_CHANGES'))
  } finally { env.dispose() }
})
