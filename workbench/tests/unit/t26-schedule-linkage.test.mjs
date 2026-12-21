// ADR-0016 T26 / C3 定向回归：IANA 时区与 DST 正反例、停机仅补最近与积压上限、高影响不补跑、
// 提交前重核编辑/暂停/撤销、自动回复不自动唤醒、显式联动 rootEventId/跳数/总预算与调用链。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { registerWakeHooks, resetWakeDispatcher, handleWakeSessionEvent } from '../../host/wake-adapters.js'
import { createChatRepositories } from '../../storage/chat-repositories.js'
import { nextZonedCronOccurrence, zonedWallTimeToUtc, isValidTimeZone, nextScheduleOccurrence } from '../../domain/schedule.js'
import { SCHEDULE_PAUSE_REASONS } from '../../application/chat-service.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const cap = () => ({ domain: 'payment', taskTypes: ['implement'], tools: ['*'] })

function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-t26-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 't26', root })
  const plane = controlPlaneFor(db)
  return { root, db, plane, cleanup() { resetWakeDispatcher(); try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}

function seed(plane, ids = ['b1', 'b2']) {
  for (const id of ids) {
    if (!plane.botRegistry.get(id)) plane.registerBot({ id, displayName: id === 'b1' ? '支付专家' : '测试专家', capabilities: [cap()] })
    plane.bindBotSession({ botId: id, dshSessionId: 'dsh-' + id })
  }
  return plane.chat.createChannel({ name: 'T26群', kind: 'group', members: ids.map((id) => ({ memberType: 'bot', memberId: id })) })
}

function safeRuntime(db, live = new Set()) {
  const inbox = new Map()
  const ctx = { agents: { get: (id) => live.has(id) ? { followup: (m) => { const a = inbox.get(id) || []; a.push(m); inbox.set(id, a) } } : undefined } }
  const hooks = registerWakeHooks(ctx, null, { mode: 'safe', timeoutScanIntervalMs: 600000 })
  return { ctx, inbox, hooks }
}

test('T26 DST 正反例：春季缺失墙钟跳过、秋季重复墙钟只触发一次，服务保留并真正使用 IANA 时区', () => {
  assert.equal(zonedWallTimeToUtc(2026, 3, 8, 2, 30, 'America/New_York').length, 0, '春季缺失时刻没有 UTC 对应')
  assert.deepEqual(zonedWallTimeToUtc(2026, 11, 1, 1, 30, 'America/New_York'), [Date.parse('2026-11-01T05:30:00Z'), Date.parse('2026-11-01T06:30:00Z')])
  assert.equal(nextZonedCronOccurrence('30 2 * * *', '2026-03-08T05:00:00Z', 'America/New_York'), '2026-03-09T06:30:00.000Z', '缺失的 3/8 02:30 被整个跳过')
  assert.equal(nextZonedCronOccurrence('30 1 * * *', '2026-11-01T04:00:00Z', 'America/New_York'), '2026-11-01T05:30:00.000Z', '重复墙钟只取第一次')
  assert.equal(nextZonedCronOccurrence('30 1 * * *', '2026-11-01T05:30:00Z', 'America/New_York'), '2026-11-02T06:30:00.000Z', '第一次过后不再触发第二次')
  assert.equal(isValidTimeZone('America/New_York'), true)
  assert.equal(isValidTimeZone('+08:00'), false, '固定偏移不是 IANA 时区')
  assert.equal(nextScheduleOccurrence('0 9 * * *', '2026-12-19T10:00:00Z', 'Asia/Shanghai'), '2026-12-20T01:00:00.000Z')

  const { db, plane, cleanup } = newDb()
  try {
    const ch = seed(plane, ['b1'])
    safeRuntime(db)
    const spring = plane.chat.createSchedule({ name: 'spring', botId: 'b1', prompt: 'spring tick', kind: 'cron', cron: '30 2 * * *', timezone: 'America/New_York', channelId: ch.id }, new Date('2026-03-08T05:00:00Z'))
    assert.equal(spring.timezone, 'America/New_York')
    assert.equal(spring.nextRunAt, '2026-03-09T06:30:00.000Z')
    assert.ok(spring.planVersion)
    assert.equal(plane.chat.tickSchedules({ now: '2026-03-08T07:30:00Z' }).fired, 0, '缺失的墙钟时刻不触发')
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 0)
    const sRes = plane.chat.tickSchedules({ now: '2026-03-09T06:30:00Z' })
    assert.equal(sRes.fired, 1)
    assert.equal(sRes.schedules[0].dueAt, '2026-03-09T06:30:00.000Z')
    assert.equal(sRes.schedules[0].timezone, 'America/New_York')
    plane.chat.cancelSchedule(spring.id)

    const fall = plane.chat.createSchedule({ name: 'fall', botId: 'b1', prompt: 'fall tick', kind: 'cron', cron: '30 1 * * *', timezone: 'America/New_York', channelId: ch.id }, new Date('2026-11-01T04:00:00Z'))
    assert.equal(fall.timezone, 'America/New_York')
    assert.equal(fall.nextRunAt, '2026-11-01T05:30:00.000Z')
    const f1 = plane.chat.tickSchedules({ now: '2026-11-01T05:30:00Z' })
    assert.equal(f1.fired, 1)
    assert.equal(f1.schedules[0].dueAt, '2026-11-01T05:30:00.000Z', '只触发第一次 01:30 EDT')
    const fallAfter = plane.chat.listSchedules().find((s) => s.id === fall.id)
    assert.equal(fallAfter.nextRunAt, '2026-11-02T06:30:00.000Z', '下一次是明天 01:30 EST，而不是今天第二次 01:30')
    const f2 = plane.chat.tickSchedules({ now: '2026-11-01T06:30:00Z' })
    assert.equal(f2.fired, 0, '回拨重复的第二个 01:30 不再触发')
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 2)

    // 编辑时区（IANA）立即按新时区重算；非法时区写入前拒绝。
    const edited = plane.chat.editSchedule(fall.id, { timezone: 'Asia/Shanghai', cron: '0 9 * * *' }, new Date('2026-11-01T06:30:00Z'))
    assert.equal(edited.timezone, 'Asia/Shanghai')
    assert.ok(edited.planVersion !== fall.planVersion)
    assert.equal(edited.nextRunAt, '2026-11-02T01:00:00.000Z', '上海 11/2 09:00 = 01:00Z')
    assert.throws(() => plane.chat.createSchedule({ name: 'bad-tz', botId: 'b1', prompt: 'x', kind: 'cron', cron: '0 9 * * *', timezone: 'Mars/Olympus' }), { code: 'INVALID' })
  } finally { cleanup() }
})

test('T26 停机跨多周期：只触发最近一轮，更早周期记 skipped_missed 不补发；超积压上限暂停且不投递', () => {
  const { db, plane, cleanup } = newDb()
  try {
    const ch = seed(plane, ['b1'])
    safeRuntime(db) // 无 live Agent：触发/消息/投递尝试分别记账，不把 fired 当成功
    const sched = plane.chat.createSchedule({ name: 'every5', botId: 'b1', prompt: '巡检', kind: 'cron', cron: '*/5 * * * *', timezone: 'UTC', channelId: ch.id }, new Date('2026-12-19T10:02:30Z'))
    assert.equal(sched.nextRunAt, '2026-12-19T10:05:00.000Z')
    // 停机到 10:31：错过的 10:05,10:10,10:15,10:20,10:25,10:30 中只触发最近 10:30。
    const res = plane.chat.tickSchedules({ now: '2026-12-19T10:31:00Z' })
    assert.equal(res.fired, 1)
    assert.equal(res.schedules[0].dueAt, '2026-12-19T10:30:00.000Z')
    assert.equal(res.schedules[0].occurrencesConsidered, 6)
    assert.equal(res.schedules[0].skippedMissed, 5)
    assert.equal(res.schedules[0].catchUp.latestOnly, true)
    assert.equal(res.schedules[0].nextRunAt, '2026-12-19T10:35:00.000Z')
    assert.equal(res.schedules[0].messageId !== null, true)
    assert.equal(res.schedules[0].triggerId.length > 0, true)
    assert.equal(res.schedules[0].deliveries.length, 1)
    assert.equal(res.schedules[0].deliveries[0].state, 'failed', '无 live Agent 是明确失败，不是成功')
    assert.equal(res.schedules[0].deliveries[0].stage, 'failed')
    assert.equal(res.schedules[0].wakeReport.delivered.length, 0)
    assert.equal(res.schedules[0].runId, null)
    assert.equal(res.schedules[0].taskResult, null)
    const runs = plane.chat.repository.scheduleRuns.list(sched.id)
    const firedRuns = runs.filter((r) => r.status === 'fired')
    assert.equal(firedRuns.length, 1)
    assert.equal(firedRuns[0].dueAt, '2026-12-19T10:30:00.000Z')
    assert.equal(runs.filter((r) => r.status === 'skipped_missed').length, 5)
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 1)
    assert.equal(createChatRepositories(db).wakePending.listAll().length, 1)
    assert.equal(plane.chat.tickSchedules({ now: '2026-12-19T10:31:00Z' }).fired, 0, '同一周期重叠扫描幂等')

    // 积压上限：每 5 分钟一次、上限 2 个错过周期；停机 16 分钟已观察到 3 个周期 → 暂停，不触发/不发消息/不投递。
    const capped = plane.chat.createSchedule({ name: 'capped', botId: 'b1', prompt: '不该补跑', kind: 'cron', cron: '*/5 * * * *', timezone: 'UTC', backlogLimit: 2, channelId: ch.id }, new Date('2026-12-19T10:02:30Z'))
    const cRes = plane.chat.tickSchedules({ now: '2026-12-19T10:21:00Z' })
    assert.equal(cRes.fired, 0)
    assert.equal(cRes.paused.some((p) => p.scheduleId === capped.id && p.reason === SCHEDULE_PAUSE_REASONS.BACKLOG_LIMIT), true)
    const cAfter = plane.chat.listSchedules().find((s) => s.id === capped.id)
    assert.equal(cAfter.status, 'paused')
    assert.equal(cAfter.pauseReason, 'backlog_limit_exceeded')
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 1, '上限命中不产生新消息')
    assert.equal(plane.chat.repository.wakePending.listAll().length, 1, '上限命中不产生新投递')
    assert.equal(plane.chat.repository.scheduleRuns.list(capped.id).every((r) => r.status === 'skipped_backlog'), true)
    assert.equal(plane.chat.repository.scheduleRuns.list(capped.id).some((r) => r.status === 'fired'), false)
    assert.equal(db.listEvents({ kinds: ['schedule/backlog-limit'] }).length, 1)
    assert.equal(plane.chat.tickSchedules({ now: '2026-12-19T10:22:00Z' }).fired, 0, '暂停后不再自动触发')
  } finally { cleanup() }
})

test('T26 高影响不自动补跑；低影响同一迟到窗口可补最近一轮', () => {
  const { db, plane, cleanup } = newDb()
  try {
    const ch = seed(plane, ['b1'])
    safeRuntime(db)
    const hi = plane.chat.createSchedule({ name: '发布值班', botId: 'b1', prompt: '执行生产发布', kind: 'cron', cron: '*/5 * * * *', timezone: 'UTC', channelId: ch.id }, new Date('2026-12-19T10:02:30Z'))
    assert.equal(hi.highImpact, true, '高影响可由显式文本/策略识别')
    const res = plane.chat.tickSchedules({ now: '2026-12-19T10:11:00Z' })
    assert.equal(res.fired, 0)
    assert.equal(res.paused.some((p) => p.scheduleId === hi.id && p.reason === SCHEDULE_PAUSE_REASONS.HIGH_IMPACT_MISSED), true)
    const after = plane.chat.listSchedules().find((s) => s.id === hi.id)
    assert.equal(after.status, 'paused')
    assert.equal(after.pauseReason, 'high_impact_missed')
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 0)
    assert.equal(plane.chat.repository.wakePending.listAll().length, 0)
    assert.equal(plane.chat.repository.scheduleRuns.list(hi.id).every((r) => r.status === 'skipped_high_impact'), true)
    assert.equal(db.listEvents({ kinds: ['schedule/catch-up-suppressed'] }).length, 1)
    // 高影响正常到点（未迟到）仍允许触发，不因“高影响”一律禁用。
    const onTime = plane.chat.createSchedule({ name: '按时发布', botId: 'b1', prompt: '发布检查', kind: 'once', runAt: '2026-12-19T10:15:00Z', timezone: 'UTC', channelId: ch.id })
    assert.equal(onTime.highImpact, true)
    const ok = plane.chat.tickSchedules({ now: '2026-12-19T10:15:00Z' })
    assert.equal(ok.fired, 1)
    assert.equal(ok.schedules[0].scheduleId, onTime.id)
    // 人工恢复高影响 cron：从恢复时刻重新算未来，不补暂停期间错过的轮次。
    const resumed = plane.chat.resumeSchedule(hi.id, new Date('2026-12-19T10:16:00Z'))
    assert.equal(resumed.status, 'active')
    assert.equal(resumed.pauseReason, undefined)
    assert.equal(resumed.nextRunAt, '2026-12-19T10:20:00.000Z')
  } finally { cleanup() }
})

test('T26 提交前重核：due 选取后并发暂停/编辑/撤销，旧快照均不提交；编辑后的新计划下轮才生效', () => {
  const { db, plane, cleanup } = newDb()
  try {
    const ch = seed(plane, ['b1'])
    safeRuntime(db)
    const at = new Date('2026-12-19T10:02:30Z')
    const mk = (name) => plane.chat.createSchedule({ name, botId: 'b1', prompt: '原计划-' + name, kind: 'cron', cron: '*/5 * * * *', timezone: 'UTC', channelId: ch.id }, at)
    const p = mk('race-pause'); const e = mk('race-edit'); const c = mk('race-cancel')
    const repos = plane.chat.repository
    const origDue = repos.schedules.due
    let raced = false
    repos.schedules.due = (now, limit) => {
      const rows = origDue(now, limit)
      if (!raced) {
        raced = true
        // 模拟 due 选取之后、事务提交之前发生的真实变更（同一时刻由其它入口写入）。
        plane.chat.pauseSchedule(p.id, 'manual')
        db.db.prepare('UPDATE bot_schedules SET prompt=? WHERE id=?').run('并发编辑后的新计划', e.id) // 不改 plan_version 的旧写入方
        plane.chat.cancelSchedule(c.id)
      }
      return rows
    }
    let first
    try { first = plane.chat.tickSchedules({ now: '2026-12-19T10:05:00Z' }) } finally { repos.schedules.due = origDue }
    assert.equal(first.fired, 0, '旧快照全部因状态/计划版本重核失败，不提交')
    assert.equal(first.schedules.length, 0)
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 0)
    assert.equal(repos.wakePending.listAll().length, 0)
    assert.equal(repos.outbox.listDispatchable().length, 0)
    assert.equal(repos.scheduleRuns.list(p.id).length + repos.scheduleRuns.list(e.id).length + repos.scheduleRuns.list(c.id).length, 0)
    // 下一轮：暂停/撤销仍不触发；被编辑的计划仍是 active 且 nextRunAt 未推进，按新计划内容触发一次且只触发一次。
    const second = plane.chat.tickSchedules({ now: '2026-12-19T10:05:00Z' })
    assert.equal(second.fired, 1)
    assert.equal(second.schedules[0].scheduleId, e.id)
    const msgs = plane.chat.listMessages({ channelId: ch.id })
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0].content, '并发编辑后的新计划')
    assert.equal(plane.chat.listSchedules().find((s) => s.id === p.id).status, 'paused')
    assert.equal(plane.chat.listSchedules().find((s) => s.id === c.id).status, 'cancelled')
    // 手动暂停后即便时钟到点也不投递（把刚触发过的周期日程也暂停，避免它 10:10 正常到点干扰断言）。
    plane.chat.pauseSchedule(e.id)
    const paused = plane.chat.createSchedule({ name: 'paused-manual', botId: 'b1', prompt: '不应触发', kind: 'once', runAt: '2026-12-19T10:10:00Z', timezone: 'UTC', channelId: ch.id })
    plane.chat.pauseSchedule(paused.id)
    const before = repos.wakePending.listAll().length
    assert.equal(plane.chat.tickSchedules({ now: '2026-12-19T10:10:00Z' }).fired, 0)
    assert.equal(repos.wakePending.listAll().length, before)
    // 关闭日程不撤销已经发生的外部事实：之前触发的消息/投递/Run 记录仍在。
    plane.chat.cancelSchedule(e.id)
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 1)
    assert.equal(repos.wakePending.listAll().length, 1)
    assert.equal(repos.scheduleRuns.list(e.id).filter((r) => r.status === 'fired').length, 1)
  } finally { cleanup() }
})

test('T26 自动回复不自动唤醒；Bot 显式提及必须带 rootEventId；两 Bot 互提及受跳数/总预算约束，达到上限暂停并展示调用链', () => {
  const { root, db, plane, cleanup } = newDb()
  try {
    resetWakeDispatcher()
    const ch = seed(plane, ['b1', 'b2'])
    const repos = createChatRepositories(db)
    // 1) 自动回复即使正文里有 @另一 Bot，也不产生新的投递或唤醒（commitFinalReply 的 mentions=[] 且不经过 postMessage）。
    const live = new Set(['dsh-b1'])
    const rt = safeRuntime(db, live)
    const T0 = Date.parse('2026-12-19T10:00:00Z')
    const posted = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '根问题 @支付专家', mentions: ['b1'] })
    assert.deepEqual(posted.wakeTargets, ['b1'])
    const outboundMsg = rt.inbox.get('dsh-b1')[0]
    assert.ok(outboundMsg)
    const emit = (event) => handleWakeSessionEvent(db, { id: 'dsh-b1' }, event, rt.ctx)
    emit({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    emit({ type: 'user/message', seq: 2, data: { id: outboundMsg.id, role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'project-workbench' } } })
    emit({ type: 'step/start', seq: 3, data: { turn: 1, step: 1 } })
    emit({ type: 'assistant/message', seq: 4, time: new Date(T0 + 400).toISOString(), surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'auto-final-1', role: 'assistant', content: [{ type: 'reasoning', text: 'AUTO-REPLY-REASONING-SECRET' }, { type: 'text', text: '最终自动回复：@测试专家 请继续' }] } } })
    emit({ type: 'step/end', seq: 5, data: { turn: 1, step: 1 } })
    emit({ type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } })
    const msgs = plane.chat.listMessages({ channelId: ch.id })
    assert.equal(msgs.length, 2)
    assert.equal(msgs[1].senderType, 'bot')
    assert.match(msgs[1].content, /@测试专家/)
    assert.deepEqual(msgs[1].mentions, [])
    assert.equal(repos.wakePending.listAll().length, 1, '自动回复不产生新投递')
    assert.equal(repos.wakePending.listAll().filter((d) => d.botId === 'b2').length, 0, '被 @ 的 b2 不被自动唤醒')
    assert.equal(repos.outbox.listDispatchable().filter((o) => o.state !== 'sent').length, 0, '没有新的待发/失败唤醒')
    assert.equal(rt.inbox.get('dsh-b2'), undefined)
    // 2) Bot 显式提及但无 rootEventId：不唤醒（不把普通 Bot 发言当自动联动）。
    const unlinked = plane.chat.postMessage({ channelId: ch.id, senderType: 'bot', senderId: 'b1', content: '@测试专家 看下', mentions: ['b2'] })
    assert.deepEqual(unlinked.wakeTargets, [])
    assert.equal(unlinked.wakeSuppressed.reason, 'linkage_required')
    assert.equal(repos.wakePending.listAll().length, 1)

    // 3) 显式联动：rootEventId + maxHops=2（Bot→Bot 跳数）+ maxBudget=3（唤醒目标总数）。先关掉安全投递干扰，只看预算账本。
    resetWakeDispatcher()
    const rootMsg = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@支付专家 牵头处理', mentions: ['b1'], linkage: { maxHops: 2, maxBudget: 3 } })
    assert.deepEqual(rootMsg.wakeTargets, ['b1'])
    const rootId = rootMsg.linkage.rootEventId
    assert.equal(rootId, rootMsg.message.id)
    assert.equal(rootMsg.linkage.hop, 0)
    assert.equal(rootMsg.linkage.usedBudget, 1)
    assert.equal(rootMsg.linkage.status, 'active')
    // 缺省携带的 hop 会被忽略，以账本 currentHop+1 为准；显式携带正确跳数同样工作。
    const hop1 = plane.chat.postMessage({ channelId: ch.id, senderType: 'bot', senderId: 'b1', content: '@测试专家 请核对', mentions: ['b2'], rootEventId: rootId, hop: 1 })
    assert.deepEqual(hop1.wakeTargets, ['b2'])
    assert.equal(hop1.linkage.hop, 1)
    assert.equal(hop1.linkage.usedBudget, 2)
    assert.equal(hop1.linkage.status, 'active')
    const hop2 = plane.chat.postMessage({ channelId: ch.id, senderType: 'bot', senderId: 'b2', content: '@支付专家 请确认', mentions: ['b1'], rootEventId: rootId, hop: 2 })
    assert.deepEqual(hop2.wakeTargets, ['b1'], '达到上限的这一步仍是一次已允许的唤醒（第 3 个预算、第 2 跳）')
    assert.equal(hop2.linkage.hop, 2)
    assert.equal(hop2.linkage.usedBudget, 3)
    assert.equal(hop2.linkage.status, 'paused')
    const chain = plane.chat.getWakeLinkage(rootId)
    assert.equal(chain.status, 'paused')
    assert.equal(chain.paused, true)
    assert.equal(chain.usedBudget, 3)
    assert.equal(chain.currentHop, 2)
    assert.deepEqual(chain.reasons.sort(), ['budget_exhausted', 'max_hops_exceeded'])
    assert.deepEqual(chain.steps.map((s) => [s.hop, s.fromId, s.toBotId, s.status]), [[0, 'panel', 'b1', 'woken'], [1, 'b1', 'b2', 'woken'], [2, 'b2', 'b1', 'woken']])
    assert.equal(plane.chat.repository.wakePending.listAll().length, 4, '根 1 + 显式联动 2 + 之前自动回复时的根 1；无额外投递')
    const pendingBefore = plane.chat.repository.wakePending.listAll().length
    const outboxBefore = plane.chat.repository.outbox.listDispatchable().length
    // 上限后继续互提及：消息本身保存为外部事实，但不再唤醒/不入队，账本追加 suppressed 步骤供展示调用链。
    const blocked = plane.chat.postMessage({ channelId: ch.id, senderType: 'bot', senderId: 'b1', content: '@测试专家 再来一轮', mentions: ['b2'], rootEventId: rootId })
    assert.deepEqual(blocked.wakeTargets, [])
    assert.equal(blocked.wakeSuppressed.reason, 'linkage_paused')
    assert.equal(plane.chat.repository.wakePending.listAll().length, pendingBefore)
    assert.equal(plane.chat.repository.outbox.listDispatchable().length, outboxBefore)
    const chain2 = plane.chat.getWakeLinkage(rootId)
    assert.equal(chain2.usedBudget, 3, '被抑制的尝试不消耗预算')
    assert.equal(chain2.steps.length, 4)
    assert.deepEqual([chain2.steps[3].status, chain2.steps[3].reason, chain2.steps[3].toBotId], ['suppressed', 'linkage_paused', 'b2'])
    const pausedEvents = db.listEvents({ kinds: ['channel/linkage-paused'] })
    assert.equal(pausedEvents.length, 1)
    assert.equal(pausedEvents[0].payload.rootEventId, rootId)
    assert.deepEqual(pausedEvents[0].payload.steps.slice(0, 3).map((s) => s.toBotId), ['b1', 'b2', 'b1'])
    assert.equal(db.listEvents({ kinds: ['channel/linkage-blocked'] }).length >= 1, true)
    assert.equal(plane.chat.listWakeLinkages('paused').some((l) => l.rootEventId === rootId), true)
    assert.equal(JSON.stringify(chain2).includes('再来一轮'), false, '调用链视图只含 ID/计数，不回显正文')
    assert.equal(root.length > 0, true)
  } finally { cleanup() }
})
