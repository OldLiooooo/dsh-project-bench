// ADR-0010 v1：频道 / 群聊 / 消息 / 唤醒目标 / 日程 回归测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { handleControlPost } from '../../host/control-http.js'
import { isValidCron, nextCronOccurrence } from '../../domain/schedule.js'
import { resolveWakeTargets } from '../../application/chat-service.js'
import { registerWakeHooks, resetWakeDispatcher } from '../../host/wake-adapters.js'
import { createChatRepositories } from '../../storage/chat-repositories.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-chat-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'chat', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}
function responders() {
  return {
    sendJson: (status, payload) => { responders.last = { status, payload } },
    sendError: (error) => { responders.last = { status: error.status || 400, payload: error } },
  }
}
function bots(plane) {
  plane.registerBot({ id: 'b1', displayName: '支付专家', capabilities: [{ domain: 'payment', taskTypes: ['implement'], tools: ['*'] }] })
  plane.registerBot({ id: 'b2', displayName: '测试专家', capabilities: [{ domain: 'qa', taskTypes: ['qa'], tools: ['*'] }] })
}

test('cron 解析与下次触发（UTC）', () => {
  assert.equal(isValidCron('*/5 * * * *'), true)
  assert.equal(isValidCron('0 9 * * 1-5'), true)
  assert.equal(isValidCron('bad'), false)
  assert.equal(isValidCron('61 * * * *'), false)
  assert.equal(nextCronOccurrence('*/5 * * * *', '2026-12-19T10:02:30Z'), '2026-12-19T10:05:00.000Z')
  // 2026-12-18 周五 10:00 UTC → 下一个工作日 9:00 是周一 2026-12-21
  assert.equal(nextCronOccurrence('0 9 * * 1-5', '2026-12-18T10:00:00Z'), '2026-12-21T09:00:00.000Z')
  // 周日 0 与 7 等价
  assert.equal(nextCronOccurrence('0 9 * * 0', '2026-12-19T00:00:00Z'), '2026-12-20T09:00:00.000Z')
})

test('频道/成员/消息/唤醒：@提及才唤醒群聊 Bot，非成员不能发言，direct 唤醒对端 Bot', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    bots(plane)
    const ch = plane.chat.createChannel({
      name: '支付需求群', kind: 'group', createdBy: 'panel',
      members: [{ memberType: 'bot', memberId: 'b1' }, { memberType: 'bot', memberId: 'b2' }],
    })
    const list = plane.chat.listChannels()
    assert.equal(list.length, 1)
    assert.equal(list[0].memberCount, 3)

    const silent = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '大家好' })
    assert.deepEqual(silent.wakeTargets, [], '未 @ 不群发唤醒')
    const mentioned = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@支付专家 看下退款', mentions: ['b1'] })
    assert.deepEqual(mentioned.wakeTargets, ['b1'])
    const byName = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@支付专家 再看下', mentions: ['支付专家'] })
    assert.deepEqual(byName.wakeTargets, ['b1'], '按显示名 @ 也能唤醒')

    const msgs = plane.chat.listMessages({ channelId: ch.id })
    assert.equal(msgs.length, 3)
    assert.equal(msgs[0].content, '大家好')
    assert.equal(msgs[2].content, '@支付专家 再看下')

    // 非成员 Bot 不能发言
    assert.throws(() => plane.chat.postMessage({ channelId: ch.id, senderType: 'bot', senderId: 'b-other', content: 'hi' }), { code: 'PERMISSION_DENIED' })
    // Bot 成员可以发言；提及自己不会唤醒自己
    const reply = plane.chat.postMessage({ channelId: ch.id, senderType: 'bot', senderId: 'b1', content: '收到', mentions: ['b1'] })
    assert.deepEqual(reply.wakeTargets, [])

    const wakeEvents = db.listEvents({ kinds: ['channel/wake'] })
    assert.ok(wakeEvents.length >= 2)

    // direct 频道：human 发言唤醒唯一 Bot
    const dm = plane.chat.createChannel({ name: '与支付专家', kind: 'direct', members: [{ memberType: 'bot', memberId: 'b1' }] })
    const dmMsg = plane.chat.postMessage({ channelId: dm.id, senderType: 'human', senderId: 'panel', content: '在吗' })
    assert.deepEqual(dmMsg.wakeTargets, ['b1'])

    // 纯函数边界：归档频道不唤醒；system 不唤醒
    assert.deepEqual(resolveWakeTargets({ channel: { ...ch, status: 'archived' }, members: [], message: { senderType: 'human', senderId: 'x', mentions: ['b1'] } }), [])
    assert.deepEqual(resolveWakeTargets({ channel: ch, members: [{ memberType: 'bot', memberId: 'b1' }], message: { senderType: 'system', senderId: 'schedule:x', mentions: ['b1'] } }), [])
  } finally { cleanup() }
})

test('日程：once/cron 触发、幂等、投递消息、暂停/恢复/取消', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    bots(plane)
    const ch = plane.chat.createChannel({ name: '值班群', kind: 'group', createdBy: 'panel', members: [{ memberType: 'bot', memberId: 'b1' }] })

    // once（runAt 在过去）
    const once = plane.chat.createSchedule({ name: '今日巡检', botId: 'b1', prompt: '检查昨晚构建', kind: 'once', runAt: '2026-12-19T00:00:00Z', channelId: ch.id })
    assert.equal(once.nextRunAt, '2026-12-19T00:00:00.000Z')
    // 默认安全关闭（C0）：不触发日程、不发频道消息、不写唤醒/发件箱，日程保持 active 留待显式开启。
    resetWakeDispatcher()
    const offTick = plane.chat.tickSchedules({ now: '2026-12-19T10:00:00Z' })
    assert.equal(offTick.fired, 0)
    assert.equal(offTick.automation, 'disabled')
    assert.equal(plane.chat.listSchedules().find((s) => s.id === once.id).status, 'active')
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 0)
    assert.equal(db.listEvents({ kinds: ['channel/wake'] }).length, 0)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM bot_schedule_runs').get().n, 0)
    // 显式开启受限安全模式后才触发一次；日程触发只是排入目标投递，不等于已回复。
    const delivered = []
    plane.bindBotSession({ botId: 'b1', dshSessionId: 'dsh-sched-1' })
    registerWakeHooks({ agents: { get: (id) => (id === 'dsh-sched-1' ? { followup: (msg) => delivered.push(msg) } : undefined) }, effect: () => {} }, null, { mode: 'safe' })
    const t1 = plane.chat.tickSchedules({ now: '2026-12-19T10:00:00Z' })
    assert.equal(t1.fired, 1)
    assert.equal(delivered.length, 1)
    const onceAfter = plane.chat.listSchedules().find((s) => s.id === once.id)
    assert.equal(onceAfter.status, 'completed')
    assert.equal(onceAfter.nextRunAt, undefined)
    const msgs = plane.chat.listMessages({ channelId: ch.id })
    assert.equal(msgs.length, 1)
    const repos = createChatRepositories(db)
    const schedDelivery = repos.wakePending.listBySource(ch.id, msgs[0].id)[0]
    assert.equal(schedDelivery.botId, 'b1')
    assert.equal(schedDelivery.state, 'in_flight')
    assert.equal(schedDelivery.stage, 'submitted', 'tick fired 只记触发；宿主调用返回尚非已收到/已回复')
    assert.equal(schedDelivery.consumedAt, undefined)
    const scheduleBox = repos.outbox.getByDedupe('schedule:' + once.id + ':2026-12-19T00:00:00.000Z')
    assert.equal(scheduleBox.state, 'attempted', '已尝试调用宿主但无耐久回执：不得标 sent')
    assert.equal(repos.outbox.listDispatchable().some((o) => o.state === 'sent'), false)
    assert.equal(msgs[0].senderType, 'system')
    assert.equal(msgs[0].content, '检查昨晚构建')
    assert.deepEqual(msgs[0].mentions, ['b1'])
    const wake = db.listEvents({ kinds: ['channel/wake'] })
    assert.equal(wake.length, 1, '日程触发应记录唤醒事件')
    const t1again = plane.chat.tickSchedules({ now: '2026-12-19T10:00:00Z' })
    assert.equal(t1again.fired, 0, '同一日程已被标记 completed，不应重复触发')

    // cron：*/5 每 5 分钟
    const cron = plane.chat.createSchedule({ name: '周期巡检', botId: 'b1', prompt: '巡检', kind: 'cron', cron: '*/5 * * * *', channelId: ch.id }, new Date('2026-12-19T10:02:30Z'))
    assert.equal(cron.nextRunAt, '2026-12-19T10:05:00.000Z')
    const t2 = plane.chat.tickSchedules({ now: '2026-12-19T10:05:00Z' })
    assert.equal(t2.fired, 1)
    const cronAfter = plane.chat.listSchedules().find((s) => s.id === cron.id)
    assert.equal(cronAfter.status, 'active')
    assert.equal(cronAfter.nextRunAt, '2026-12-19T10:10:00.000Z')
    assert.equal(cronAfter.lastRunAt, '2026-12-19T10:05:00.000Z')
    assert.equal(plane.chat.tickSchedules({ now: '2026-12-19T10:05:00Z' }).fired, 0, 'nextRunAt 已前进，不重复触发')

    // 暂停 → 不触发；恢复 → 重新计算；取消 → 终态
    plane.chat.pauseSchedule(cron.id)
    assert.equal(plane.chat.tickSchedules({ now: '2026-12-19T10:30:00Z' }).fired, 0)
    const resumed = plane.chat.resumeSchedule(cron.id, new Date('2026-12-19T10:31:00Z'))
    assert.equal(resumed.status, 'active')
    assert.equal(resumed.nextRunAt, '2026-12-19T10:35:00.000Z')
    const cancelled = plane.chat.cancelSchedule(cron.id)
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(plane.chat.tickSchedules({ now: '2026-12-19T11:00:00Z' }).fired, 0)

    // 非法输入
    assert.throws(() => plane.chat.createSchedule({ name: 'bad', botId: 'b1', prompt: 'x', kind: 'cron', cron: 'bad' }), { code: 'INVALID' })
    assert.throws(() => plane.chat.createSchedule({ name: 'bad', botId: 'b1', prompt: 'x', kind: 'once' }), { code: 'INVALID' })
    assert.throws(() => plane.chat.createSchedule({ name: 'bad', botId: 'unknown', prompt: 'x', kind: 'once', runAt: '2026-12-20T00:00:00Z' }), { code: 'NOT_FOUND' })
  } finally { resetWakeDispatcher(); cleanup() }
})

test('HTTP /control 与快照：频道、消息、日程 action 可调用且快照包含 channels/schedules', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    bots(plane)
    const { sendJson, sendError } = responders()
    await handleControlPost(db, { action: 'create-channel', name: '接口群', kind: 'group' }, sendJson, sendError)
    assert.equal(responders.last.status, 200)
    const chId = responders.last.payload.channel.id
    await handleControlPost(db, { action: 'add-channel-member', channelId: chId, memberType: 'bot', memberId: 'b1' }, sendJson, sendError)
    assert.equal(responders.last.status, 200)
    await handleControlPost(db, { action: 'post-message', channelId: chId, content: '你好 @b1', mentions: ['b1'] }, sendJson, sendError)
    assert.equal(responders.last.status, 200)
    assert.deepEqual(responders.last.payload.wakeTargets, ['b1'])
    await handleControlPost(db, { action: 'list-messages', channelId: chId }, sendJson, sendError)
    assert.equal(responders.last.payload.messages.length, 1)
    await handleControlPost(db, { action: 'create-schedule', name: '接口日程', botId: 'b1', prompt: 'p', kind: 'once', runAt: '2026-12-19T00:00:00Z', channelId: chId }, sendJson, sendError)
    assert.equal(responders.last.status, 200)
    // 默认 off：HTTP tick 也不得触发。
    resetWakeDispatcher()
    await handleControlPost(db, { action: 'tick-schedules', now: '2026-12-19T10:00:00Z' }, sendJson, sendError)
    assert.equal(responders.last.status, 200)
    assert.equal(responders.last.payload.fired, 0)
    assert.equal(responders.last.payload.automation, 'disabled')
    let snap = plane.snapshot()
    assert.equal(snap.schedules[0].status, 'active')
    // 显式 safe 才触发；没有 live Agent 时投递明确失败，但日程触发事实单独记账。
    registerWakeHooks({ agents: { get: () => undefined }, effect: () => {} }, null, { mode: 'safe' })
    await handleControlPost(db, { action: 'tick-schedules', now: '2026-12-19T10:00:00Z' }, sendJson, sendError)
    assert.equal(responders.last.status, 200)
    assert.equal(responders.last.payload.fired, 1)
    snap = plane.snapshot()
    assert.equal(snap.channels.length, 1)
    assert.equal(snap.schedules.length, 1)
    assert.equal(snap.schedules[0].status, 'completed')
    assert.equal(createChatRepositories(db).outbox.listDispatchable().some((o) => o.state === 'sent'), false)
  } finally { resetWakeDispatcher(); cleanup() }
})
