// ADR-0010 §8 + ADR-0016 C0：唤醒适配器与日程定时器（默认安全关闭；显式 safe 才受限自动化）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { registerWakeHooks, resetWakeDispatcher, hasWakeDispatcher } from '../../host/wake-adapters.js'
import { registerControlHooks } from '../../host/control-hooks.js'
import { createChatRepositories } from '../../storage/chat-repositories.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-wake-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'wake', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}
const cap = (domain = 'payment') => ({ domain, taskTypes: ['implement'], tools: ['*'] })
function hostCtx({ root, db, live = {}, handlers = {} }) {
  return {
    agents: { get: (id) => (Object.prototype.hasOwnProperty.call(live, id) ? (live[id] ? { followup: (msg) => live[id].push(msg) } : undefined) : undefined) },
    on: (event, handler) => { (handlers[event] ||= []).push(handler) },
    effect: (factory) => { const d = factory(); if (typeof d === 'function') handlers.disposers?.push(d) },
    logger: { warn: () => {} },
  }
}

test('C0 唤醒默认 off：@Bot 只计算目标并入队，绝不调用宿主/挂监听；即使有 live Agent 也不投递', () => {
  const { db, cleanup } = newDb()
  try {
    resetWakeDispatcher()
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'b1', displayName: '支付专家', capabilities: [cap()] })
    plane.bindBotSession({ botId: 'b1', dshSessionId: 'dsh-wake-1' })
    const ch = plane.chat.createChannel({ name: '支付值班', kind: 'group', members: [{ memberType: 'bot', memberId: 'b1' }] })
    const delivered = []
    const handlers = {}
    const fakeCtx = hostCtx({ root: null, db, live: { 'dsh-wake-1': delivered }, handlers })
    registerWakeHooks(fakeCtx, null) // 生产默认：无 mode → off
    assert.equal(hasWakeDispatcher(), true)
    assert.equal(handlers['session/event'], undefined, 'off 不注册自动回写监听器')

    const res = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@支付专家 看下退款', mentions: ['b1'] })
    assert.deepEqual(res.wakeTargets, ['b1'], '目标计算仍可用（展示/审计），但不投递')
    assert.equal(res.wakeReport.skipped, true)
    assert.equal(res.wakeReport.reason, 'auto-disabled')
    assert.deepEqual(res.wakeReport.delivered, [])
    assert.equal(delivered.length, 0)
    const repos = createChatRepositories(db)
    assert.equal(repos.outbox.listDispatchable()[0].state, 'pending', '发件箱留队，不标 sent')
    assert.equal(repos.wakePending.listAll()[0].state, 'queued')
    assert.equal(repos.wakePending.listAll()[0].stage, 'queued')
    assert.equal(repos.wakePending.listAll()[0].consumedAt, undefined)

    // 再加一条仍不投递、不释放。
    const resQueued = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@支付专家 再看下', mentions: ['b1'] })
    assert.equal(resQueued.wakeReport.skipped, true)
    assert.equal(resQueued.wakeReport.reason, 'auto-disabled')
    assert.equal(delivered.length, 0)
    assert.equal(repos.wakePending.listAll().length, 2)
    assert.equal(repos.wakePending.listAll().every((d) => d.state === 'queued'), true)
    assert.equal(db.listEvents({ kinds: ['channel/wake-delivery'] }).length, 0, '未尝试不伪造投递回执事件')
  } finally {
    resetWakeDispatcher()
    cleanup()
  }
})

test('显式 safe 成功对照：投递到 live Bot 主会话仅记已尝试；离线/无主会话各自失败原因', () => {
  const { root, db, cleanup } = newDb()
  try {
    resetWakeDispatcher()
    const plane = controlPlaneFor(db)
    for (const [id, name] of [['b1', '支付专家'], ['b3', '无活会话'], ['b2', '无主会话']]) {
      plane.registerBot({ id, displayName: name, capabilities: [cap(id === 'b3' ? 'qa' : 'payment')] })
    }
    plane.bindBotSession({ botId: 'b1', dshSessionId: 'dsh-wake-1' })
    plane.bindBotSession({ botId: 'b3', dshSessionId: 'dsh-wake-3' })
    // 注意 b2 没有绑定主会话，即使有同名 live Agent 也不能投递。
    const ch = plane.chat.createChannel({
      name: '支付值班', kind: 'group',
      members: ['b1', 'b3', 'b2'].map((id) => ({ memberType: 'bot', memberId: id })),
    })
    const delivered = []
    const handlers = {}
    const handlersWithDisposers = Object.assign(handlers, { disposers: [] })
    const fakeCtx = hostCtx({ root, db, live: { 'dsh-wake-1': delivered, 'dsh-wake-2': [] }, handlers: handlersWithDisposers })
    const fakeRegistry = { rootForWorkspace: (cwd) => cwd === root ? { root, workspaceId: 'wp' } : undefined, open: () => db }
    registerWakeHooks(fakeCtx, fakeRegistry, { mode: 'safe' })
    assert.equal(typeof handlers['session/event']?.[0], 'function')

    // b1 在线：调用 followup 一次；返回值只代表已尝试，尚无耐久接收证据。
    const res = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@支付专家 看下退款', mentions: ['b1'] })
    assert.deepEqual(res.wakeTargets, ['b1'])
    assert.deepEqual(res.wakeReport.attempted, ['b1'])
    assert.deepEqual(res.wakeReport.delivered, [])
    assert.equal(res.wakeReport.report[0].delivered, false)
    assert.equal(res.wakeReport.report[0].stage, 'submitted')
    assert.equal(delivered.length, 1)
    assert.match(delivered[0].content[0].text, /支付值班/)
    assert.match(delivered[0].content[0].text, /看下退款/)
    assert.equal(delivered[0].source.kind, 'project-workbench')
    const repos = createChatRepositories(db)
    let d1 = repos.wakePending.listBySource(ch.id, res.message.id)[0]
    assert.equal(d1.state, 'in_flight')
    assert.equal(d1.stage, 'submitted')
    assert.equal(d1.outboundMessageId, delivered[0].id)
    assert.equal(repos.outbox.getByDedupe('message:' + res.message.id).state, 'attempted', '仅尝试过不标 sent')

    // 同一主会话串行：上一条未归位时新消息排队。
    const resQueued = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@支付专家 再看下', mentions: ['b1'] })
    assert.equal(resQueued.wakeReport.report[0].delivered, false)
    assert.equal(resQueued.wakeReport.report[0].reason, 'queued')
    assert.equal(delivered.length, 1)
    assert.equal(repos.outbox.getByDedupe('message:' + resQueued.message.id).state, 'pending')

    // 耐久 inbox splice 才是宿主接收证据：状态变为 host_received，但仍未“已回复”。
    handlers['session/event'][0](
      { id: 'dsh-wake-1', header: { cwd: root } },
      { type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', start: 0, inserted: [delivered[0]] } },
    )
    d1 = repos.wakePending.get(d1.id)
    assert.equal(d1.stage, 'host_received')
    assert.equal(d1.state, 'in_flight')
    assert.equal(d1.consumedAt, undefined)
    assert.equal(repos.outbox.getByDedupe('message:' + res.message.id).state, 'sent', '目标已获耐久接收 → 父发件箱 sent 仅表示接收')
    assert.equal(repos.outbox.getByDedupe('message:' + res.message.id).state === 'replied', false)

    // b3 有绑定但无 live Agent：明确失败、可重试、不计 delivered。
    const res3 = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@无活会话 hi', mentions: ['b3'] })
    assert.equal(res3.wakeTargets.length, 1)
    assert.equal(res3.wakeReport.report[0].delivered, false)
    assert.equal(res3.wakeReport.report[0].reason, 'no-live-agent')
    const d3 = repos.wakePending.listBySource(ch.id, res3.message.id)[0]
    assert.equal(d3.state, 'failed')
    assert.equal(d3.retryable, true)
    assert.equal(repos.outbox.getByDedupe('message:' + res3.message.id).state, 'failed')

    // b2 没有主会话绑定：no-main-session，哪怕有 live Agent 也不调用。
    const res2 = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@无主会话 hi', mentions: ['b2'] })
    assert.equal(res2.wakeReport.report[0].delivered, false)
    assert.equal(res2.wakeReport.report[0].reason, 'no-main-session')
    assert.equal(repos.outbox.getByDedupe('message:' + res2.message.id).state, 'failed')
    assert.equal(repos.wakePending.listBySource(ch.id, res2.message.id)[0].state, 'failed')

    const ev = db.listEvents({ kinds: ['channel/wake-delivery'] })
    assert.ok(ev.length >= 3)
    assert.equal(ev.every((e) => e.payload.delivered === false), true, '没有回复前任何投递事件都不得写 delivered=true')
    assert.equal(ev.filter((e) => e.payload.attempted === true).length >= 1, true)
    for (const d of handlersWithDisposers.disposers) { try { d() } catch { /* */ } }
  } finally {
    resetWakeDispatcher()
    cleanup()
  }
})

test('日程定时器默认不触发；显式 safe 才扫描到期日程，幂等且 disposer 清理定时器', () => {
  const { root, db, cleanup } = newDb()
  try {
    resetWakeDispatcher()
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'b1', capabilities: [cap()] })
    plane.bindBotSession({ botId: 'b1', dshSessionId: 'dsh-sched-1' })
    const ch = plane.chat.createChannel({ name: '定时群', members: [{ memberType: 'bot', memberId: 'b1' }] })
    const schedule = plane.chat.createSchedule({ name: '巡检', botId: 'b1', prompt: '检查构建', kind: 'once', runAt: '2026-12-19T00:00:00Z', channelId: ch.id })
    const disposers = []
    const fakeCtx = {
      logger: { warn: () => {} },
      effect: (factory) => { const dispose = factory(); if (typeof dispose === 'function') disposers.push(dispose) },
    }
    const fakeRegistry = { listProjects: () => [{ exists: true, root, workspaceId: 'wp' }], open: () => db }
    const hooks = registerControlHooks(fakeCtx, fakeRegistry, { intervalMs: 30000, scheduleIntervalMs: 1000 })
    assert.equal(typeof hooks.tickSchedulesAll, 'function')
    // 默认 off（没有显式开启唤醒安全运行态）：扫描不得触发日程。
    const off = hooks.tickSchedulesAll('test')
    assert.equal(off.fired, 0)
    assert.equal(plane.chat.listSchedules()[0].status, 'active')
    assert.equal(createChatRepositories(db).messages.list(ch.id).length, 0)
    assert.equal(createChatRepositories(db).outbox.listDispatchable().length, 0)

    // 显式 safe：受限自动化只做安全投递尝试；未获宿主回执前不宣称成功/已回复。
    registerWakeHooks({ agents: { get: () => undefined }, effect: () => {} }, null, { mode: 'safe' })
    const res = hooks.tickSchedulesAll('test')
    assert.equal(res.fired, 1)
    assert.equal(plane.chat.listSchedules().find((s) => s.id === schedule.id).status, 'completed')
    const msgs = createChatRepositories(db).messages.list(ch.id)
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0].senderType, 'system')
    const d = createChatRepositories(db).wakePending.listBySource(ch.id, msgs[0].id)[0]
    assert.equal(d.state, 'failed', '无 live Agent：明确失败，不伪造成功')
    assert.equal(d.error, 'no-live-agent')
    const schedBox = createChatRepositories(db).outbox.getByDedupe('schedule:' + schedule.id + ':2026-12-19T00:00:00.000Z')
    assert.equal(schedBox.state, 'failed', '日程触发/排队/失败不等于已回复')
    assert.equal(createChatRepositories(db).outbox.listDispatchable().some((o) => o.state === 'sent'), false)
    // 再次触发幂等
    assert.equal(hooks.tickSchedulesAll('test').fired, 0)
    for (const dispose of disposers) { try { dispose() } catch { /* */ } }
  } finally {
    resetWakeDispatcher()
    cleanup()
  }
})
