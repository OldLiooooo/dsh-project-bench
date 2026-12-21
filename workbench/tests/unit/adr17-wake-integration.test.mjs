// ADR-0017/T27：频道唤醒真正触达 followup 前申请共享推理槽；满时保持 queued、不调用宿主；明确失败后归还并允许下一会话。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { registerWakeHooks, resetWakeDispatcher, pumpWakeQueue } from '../../host/wake-adapters.js'
import { failDelivery } from '../../host/wake-control.js'
import { createChatRepositories } from '../../storage/chat-repositories.js'
import { createCapacityService } from '../../application/capacity-service.js'
import { deliveryIdFor } from '../../application/wake-correlation.js'
import { capacityRequestIdFor, resetCapacityBridgeForTests, readWakeCapacity } from '../../host/capacity-bridge.js'

test('T27 唤醒接共享容量：槽满第二 Bot 不 followup，保持 queued；第一尝试明确失败后结算释放并泵出第二 Bot', () => {
  const root = mkdtempSync(join(tmpdir(), 'adr17-wake-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'wake-cap', root })
  const plane = controlPlaneFor(db)
  const inbox = new Map()
  let now = Date.parse('2026-12-20T00:00:00.000Z')
  const ctx = {
    agents: { get: (id) => ({ followup: (m) => { const a = inbox.get(id) || []; a.push(m); inbox.set(id, a) } }) },
    on: () => {}, effect: () => {}, logger: { warn: () => {} },
  }
  let capacity
  let hooks
  try {
    capacity = createCapacityService({ dbPath: join(root, 'control', 'capacity.db'), clock: () => now })
    capacity.configurePool({ poolId: 'inference', kind: 'concurrency', capacity: 1 })
    // 显式注入容量服务；仍只在显式 safe 下投递。
    hooks = registerWakeHooks(ctx, null, { mode: 'safe', capacityService: capacity, now: () => now, timeoutScanIntervalMs: 600000 })
    const capDef = { domain: 'payment', taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' }
    for (const id of ['b1', 'b2']) { plane.registerBot({ id, displayName: id, capabilities: [capDef] }); plane.bindBotSession({ botId: id, dshSessionId: 'dsh-' + id }) }
    const ch = plane.chat.createChannel({ name: '容量唤醒', kind: 'group', members: [{ memberType: 'bot', memberId: 'b1' }, { memberType: 'bot', memberId: 'b2' }] })
    const posted = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@b1 @b2 请处理', mentions: ['b1', 'b2'] })
    const repos = createChatRepositories(db)
    const d1 = repos.wakePending.get(deliveryIdFor('wp', ch.id, posted.message.id, 'b1'))
    const d2 = repos.wakePending.get(deliveryIdFor('wp', ch.id, posted.message.id, 'b2'))
    assert.equal(inbox.get('dsh-b1').length, 1, '第一目标获得共享槽并 followup')
    assert.equal((inbox.get('dsh-b2') || []).length, 0, '槽满时不得触达第二目标宿主')
    assert.equal(d1.state, 'in_flight')
    assert.equal(d2.state, 'queued', '容量不足必须保持可重试排队，不把投递标失败/已发')
    assert.equal(d2.attemptId, undefined, '没有领取 attempt，也没有开始模型消耗')
    const r1 = posted.wakeReport.report.find((r) => r.botId === 'b1')
    const r2 = posted.wakeReport.report.find((r) => r.botId === 'b2')
    assert.equal(r1.reason, null)
    assert.equal(r2.attempted, false)
    assert.equal(r2.reason, 'capacity_wait')
    assert.equal(capacity.poolReport('inference').usage.used, 1)
    const firstCap = readWakeCapacity(db, d1.attemptId)
    assert.equal(firstCap.requestId, capacityRequestIdFor(db, 'wake:' + d1.id + ':1'))
    assert.equal(capacity.requestDetail(firstCap.requestId).attempts[0].state, 'in_flight')

    // 宿主同步失败路径（模型未接受调用）：可重试失败并归还槽；队列中第二目标随后可以真正 followup。
    failDelivery(db, d1.id, d1.attemptId, 'host-call-failed', { retryable: true })
    assert.equal(capacity.requestDetail(firstCap.requestId).state, 'released')
    assert.equal(capacity.requestDetail(firstCap.requestId).usage.unknownAttempts, 1, '缺少已知零用量回执时保留 unknown，不伪造0')
    // 释放时协调器可把排队的 d2 容量请求自动提升为 reserved（尚未 followup）；槽可以已为其保留，但宿主还未被调用。
    assert.equal(capacity.poolReport('inference').usage.used <= 1, true)
    const d2CapId = capacityRequestIdFor(db, 'wake:' + d2.id + ':1')
    assert.equal(capacity.requestDetail(d2CapId).state, 'reserved')
    assert.equal((inbox.get('dsh-b2') || []).length, 0, '仅容量预留在泵前还不等于触达宿主')
    const pumped = pumpWakeQueue(db, ctx, 'b2', 'dsh-b2', { capacityService: capacity })
    assert.equal(pumped.attempted, true, JSON.stringify(pumped))
    assert.equal(inbox.get('dsh-b2').length, 1, '释放后排队目标获得槽才 followup')
    assert.equal(capacity.poolReport('inference').usage.used, 1)
    const d2b = repos.wakePending.get(d2.id)
    assert.equal(d2b.state, 'in_flight')
    assert.ok(readWakeCapacity(db, d2b.attemptId))

    // 同步抛错路径：未触达宿主，明确按已知 0 消耗结算并归还，而不是永久占槽。
    const ctxThrow = { ...ctx, agents: { get: () => ({ followup: () => { throw new Error('host rejected') } }) } }
    const ch2 = plane.chat.createChannel({ name: '同步拒绝', kind: 'group', members: [{ memberType: 'bot', memberId: 'b1' }] })
    // 先把 b2 当前在途尝试按失败结算，腾出槽；随后换成会同步抛错的宿主上下文。
    failDelivery(db, d2b.id, d2b.attemptId, 'test-failed', { retryable: false })
    assert.equal(capacity.poolReport('inference').usage.used, 0)
    resetWakeDispatcher()
    hooks = registerWakeHooks(ctxThrow, null, { mode: 'safe', capacityService: capacity, now: () => now, timeoutScanIntervalMs: 600000 })
    // 新 runtime 覆盖在 active runtime；清掉刚成功投递的那个 pending，便于 b1 新消息独立排队。
    const ch3 = plane.chat.createChannel({ name: '同步拒绝二', kind: 'group', members: [{ memberType: 'bot', memberId: 'b1' }] })
    const fourth = plane.chat.postMessage({ channelId: ch3.id, senderType: 'human', senderId: 'panel', content: '@b1 再触发', mentions: ['b1'] })
    assert.equal(fourth.wakeReport.report[0].attempted, true)
    assert.equal(fourth.wakeReport.report[0].reason, 'host rejected')
    assert.equal(capacity.poolReport('inference').usage.used, 0, '同步抛错未调用模型，必须归还槽')
  } finally {
    try { if (hooks) hooks.dispose() } catch { /* */ }
    resetWakeDispatcher(); resetCapacityBridgeForTests(db)
    try { capacity.close() } catch { /* */ }
    try { db.close() } catch { /* */ }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* */ }
  }
})
