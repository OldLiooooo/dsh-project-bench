// ADR-0016 / C1 回归：默认安全关闭、真实 DSH 事件形状的最终性、归属、冻结、去重、事务提交与多目标发件箱。
// 只使用临时 SQLite 与模拟宿主；不接触真实 .dsh、频道或模型。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { registerWakeHooks, resetWakeDispatcher, flushOutbox, dispatchWake, sweepWakeTimeouts } from '../../host/wake-adapters.js'
import { createChatRepositories } from '../../storage/chat-repositories.js'
import { commitFinalReply } from '../../host/wake-control.js'
import { deliveryIdFor, UNRECOGNIZED_ASSISTANT_EVENT } from '../../application/wake-correlation.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const T0 = Date.parse('2026-12-20T00:00:00.000Z')
const cap = () => ({ domain: 'payment', taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' })
const NAMES = { b1: '支付专家', b2: '测试专家', b3: '值班专家' }
const SESSION = { b1: 'dsh-main-1', b2: 'dsh-main-2', b3: 'dsh-main-3' }

function boot(root, options = {}) {
  if (!root) root = mkdtempSync(join(HERE, '.tmp-adr16-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'adr16', root })
  const plane = controlPlaneFor(db)
  const state = options.state || { now: options.now ?? T0, live: new Set(options.live || []) }
  const inbox = new Map()
  const handlers = {}
  const disposers = []
  const ctx = {
    agents: {
      get: (id) => state.live.has(id)
        ? { followup: (m) => { const a = inbox.get(id) || []; a.push(m); inbox.set(id, a) } }
        : undefined,
    },
    on: (ev, h) => { (handlers[ev] ||= []).push(h) },
    effect: (factory) => { const d = factory(); if (typeof d === 'function') disposers.push(d) },
    logger: { warn: () => {} },
  }
  const registry = {
    rootForWorkspace: (cwd) => cwd === root ? { root, workspaceId: 'wp' } : undefined,
    open: () => db,
    listProjects: () => options.listProjects ? [{ exists: true, root, workspaceId: 'wp' }] : [],
  }
  if (options.beforeHooks) options.beforeHooks(db, plane)
  // 权限层显式注入：只有具名操作者 alice/bob 可查看/处置核对项；未注入授权器时必须默认拒绝（见 adr16-wake-admin）。
  const reviewAuthorizer = options.reviewAuthorizer || (({ operator }) => operator === 'alice' || operator === 'bob')
  const hookOptions = { reviewAuthorizer, ...(options.hookOptions || {}), now: () => state.now, timeoutScanIntervalMs: 600000 }
  const hooks = registerWakeHooks(ctx, registry, hookOptions)
  const emit = (sessionId, event) => { for (const fn of handlers['session/event'] || []) fn({ id: sessionId, header: { cwd: root } }, event) }
  const dispose = () => { for (const d of disposers.splice(0)) { try { d() } catch { /* */ } } resetWakeDispatcher(); try { db.close() } catch { /* */ } }
  const cleanup = () => { dispose(); try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } }
  return { root, db, plane, ctx, registry, state, inbox, handlers, hooks, emit, dispose, cleanup }
}

function seed(plane, ids = ['b1', 'b2', 'b3']) {
  for (const id of ids) {
    if (!plane.botRegistry.get(id)) plane.registerBot({ id, displayName: NAMES[id], capabilities: [cap()] })
    plane.bindBotSession({ botId: id, dshSessionId: SESSION[id] })
  }
}
function channelFor(plane, name, botIds = ['b1']) {
  return plane.chat.createChannel({ name, kind: 'group', members: botIds.map((id) => ({ memberType: 'bot', memberId: id })) })
}
function dumpAll(db) {
  const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
  const out = []
  for (const name of tables) {
    try { out.push(JSON.stringify(db.db.prepare(`SELECT * FROM "${name}"`).all())) } catch { /* FTS 影子表等忽略 */ }
  }
  return out.join('\n')
}

// ---- 真实 DSH 事件形状构造器（见 dsh-agent-loop / dsh-session）----
const ts = (seq, turn) => ({ type: 'turn/start', seq, data: { turn } })
const te = (seq, turn, kind = 'completed') => ({ type: 'turn/end', seq, data: { turn, ...(kind === null ? {} : { reason: { kind: kind === 'unknown' ? 'mystery' : kind } }) } })
const ss = (seq, turn, step) => ({ type: 'step/start', seq, data: { turn, step } })
const se = (seq, turn, step) => ({ type: 'step/end', seq, data: { turn, step } })
const am = (seq, turn, step, content, extra = {}) => ({
  type: 'assistant/message', seq, time: new Date(T0 + seq * 10).toISOString(), surfaceOp: 'append',
  data: { turn, step, message: { id: extra.messageId || `asst-${turn}-${step}-${seq}`, role: 'assistant', content }, ...(extra.interrupted ? { interrupted: true } : {}), stream: { opaque: 'STREAM-SHOULD-NEVER-BE-STORED' } },
})
const outbound = (db, sessionId = 'dsh-main-1') => {
  const r = db.db.prepare("SELECT outbound_message_id FROM bot_wake_attempts WHERE project_id='wp' AND dsh_session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(sessionId)
  return r && r.outbound_message_id
}
const incoming = (seq, id, sourceKind = 'project-workbench', extra = {}) => ({
  type: 'user/message', seq, surfaceOp: 'append',
  data: { id, role: 'user', content: [{ type: 'text', text: 'INPUT-TEXT-NOT-STORED' }], source: { kind: sourceKind, ...(extra.form ? { form: extra.form } : {}) }, ...(extra.data || {}) },
})
const splice = (seq, target, inserted) => ({ type: 'agent/inbox/spliced', seq, data: { target, start: 0, inserted } })

test('C0 默认 off：不投递/不回写/不消费/不补发；旧在途转待核对，未发项留队；人工 postMessage 仍可用', () => {
  const root = mkdtempSync(join(HERE, '.tmp-adr16-'))
  let legacy = null
  const h = boot(root, {
    listProjects: true,
    hookOptions: {}, // 生产默认注册：没有 mode → off
    beforeHooks(db, plane) {
      plane.registerBot({ id: 'b1', displayName: NAMES.b1, capabilities: [cap()] })
      plane.bindBotSession({ botId: 'b1', dshSessionId: 'dsh-main-1' })
      const ch = channelFor(plane, '默认关闭群', ['b1'])
      const qa = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '历史遗留 A' })
      const qb = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '历史遗留 B' })
      // 模拟旧版本留下的在途/排队行（没有 attemptId / 证据）。
      const at = new Date(T0 - 1000).toISOString()
      const ins = db.db.prepare('INSERT INTO bot_wake_pending(id,project_id,dsh_session_id,bot_id,channel_id,source_message_id,created_at,state,delivered_at) VALUES (?,?,?,?,?,?,?,?,?)')
      ins.run('legacy-a', 'wp', 'dsh-main-1', 'b1', ch.id, qa.message.id, at, 'in_flight', at)
      ins.run('legacy-b', 'wp', 'dsh-main-1', 'b1', ch.id, qb.message.id, at, 'queued', null)
      legacy = { ch, qa, qb }
    },
  })
  try {
    assert.deepEqual(h.hooks.mode, 'off')
    assert.equal(h.handlers['session/event'], undefined, 'off 不注册任何自动回写监听器')
    assert.equal(h.inbox.size, 0, '启动扫描不得调用宿主 Agent')
    const repos = createChatRepositories(h.db)
    const a = repos.wakePending.get('legacy-a')
    const b = repos.wakePending.get('legacy-b')
    assert.equal(a.state, 'review', '旧在途项切换后转待核对')
    assert.equal(a.stage, 'needs_review')
    assert.ok(repos.wakeFreezes.active('dsh-main-1'), '旧在途项触发会话级冻结')
    assert.equal(repos.wakeReviews.getByDelivery('legacy-a').status, 'open')
    assert.equal(a.consumedAt, undefined)
    assert.equal(a.replyMessageId, undefined)
    assert.equal(b.state, 'queued')
    assert.equal(b.stage, 'queued', 'B 留队，不自动放行')
    assert.equal(b.consumedAt, undefined)

    // 新消息仍可人工发送；只入账消息与队列，不触达宿主。
    const fresh = h.plane.chat.postMessage({ channelId: legacy.ch.id, senderType: 'human', senderId: 'panel', content: '@支付专家 人工提问', mentions: ['b1'] })
    assert.deepEqual(fresh.wakeTargets, ['b1'])
    assert.equal(fresh.wakeReport.skipped, true)
    assert.equal(fresh.wakeReport.reason, 'auto-disabled')
    assert.deepEqual(fresh.wakeReport.delivered, [])
    assert.equal(h.inbox.size, 0)
    const pending = repos.wakePending.listBySource(legacy.ch.id, fresh.message.id)
    assert.equal(pending.length, 1)
    assert.equal(pending[0].state, 'queued')
    assert.equal(h.plane.chat.listMessages({ channelId: legacy.ch.id }).length, 3)
    // 人工直接以 Bot 身份发频道消息不受影响。
    const manual = h.plane.chat.postMessage({ channelId: legacy.ch.id, senderType: 'bot', senderId: 'b1', content: '人工回复：已收到' })
    assert.equal(manual.message.senderType, 'bot')
    assert.equal(h.plane.chat.listMessages({ channelId: legacy.ch.id }).length, 4)

    // 手工调 dispatcher / flushOutbox 也不得恢复旧行为。
    assert.equal(dispatchWake(h.db, { channelId: legacy.ch.id, messageId: fresh.message.id, targets: ['b1'] }).skipped, 'auto-disabled')
    const flushed = flushOutbox(h.db)
    assert.ok(flushed.length >= 1)
    assert.equal(flushed.every((r) => r.skipped === true && r.reason === 'auto-disabled'), true)
    assert.equal(h.inbox.size, 0)
    assert.equal(repos.outbox.listPending().length >= 1, true, '发件箱保持 pending 不丢不标 sent')
    assert.equal(repos.outbox.listDispatchable().some((o) => o.state === 'sent'), false)

    // 日程默认同样不触发、不补发。
    const sched = h.plane.chat.createSchedule({ name: '巡检', botId: 'b1', prompt: '检查构建', kind: 'once', runAt: '2026-12-19T00:00:00Z', channelId: legacy.ch.id })
    const tick = h.plane.chat.tickSchedules({ now: '2026-12-20T00:00:00Z' })
    assert.equal(tick.fired, 0)
    assert.equal(tick.automation, 'disabled')
    assert.equal(h.plane.chat.listSchedules().find((s) => s.id === sched.id).status, 'active')
    assert.equal(h.inbox.size, 0)
    assert.equal(repos.outbox.listDispatchable().some((o) => o.state === 'sent'), false)

    // 重启后仍默认关闭，B 进入宿主 0 次。
    h.dispose()
    const h2 = boot(root, { listProjects: true, hookOptions: {} })
    try {
      assert.equal(h2.inbox.size, 0)
      const r2 = createChatRepositories(h2.db)
      assert.equal(r2.wakePending.get('legacy-b').state, 'queued')
      assert.equal(r2.wakePending.get('legacy-a').state, 'review')
      assert.ok(r2.wakeFreezes.active('dsh-main-1'))
      const ev = h2.db.listEvents({ kinds: ['channel/wake-delivery'] })
      assert.equal(ev.every((e) => e.payload.attempted === false), true)
    } finally { h2.dispose() }
  } finally { try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } }
})

test('C1-F 真实多步：成功 turn/end 前零回写零消费，结束后只 1 条最终可见正文；reasoning/tool 内容零落地；重复事件幂等', () => {
  const h = boot(null, { hookOptions: { mode: 'safe', inFlightTimeoutMs: 10 * 60 * 1000 }, live: ['dsh-main-1'] })
  try {
    seed(h.plane, ['b1'])
    const chA = channelFor(h.plane, '频道A', ['b1'])
    const chB = channelFor(h.plane, '频道B', ['b1'])
    const qa = h.plane.chat.postMessage({ channelId: chA.id, senderType: 'human', senderId: 'panel', content: '问题 A', mentions: ['b1'] })
    assert.equal(h.inbox.get('dsh-main-1').length, 1, 'A 投递一次')
    const msgA = h.inbox.get('dsh-main-1')[0]
    const dm = h.plane.chat.repository
    const dA = dm.wakePending.get(deliveryIdFor('wp', chA.id, qa.message.id, 'b1'))
    assert.equal(dA.state, 'in_flight')
    assert.equal(dA.stage, 'submitted', '调用返回只代表已尝试，未收到耐久回执')
    assert.equal(dA.attemptId.length > 0, true)
    assert.equal(dA.outboundMessageId, msgA.id, '调用前持久化出站 message.id')
    assert.equal(dA.bindingGeneration, 1)
    assert.equal(dA.botId, 'b1')
    assert.equal(dA.dshSessionId, 'dsh-main-1')
    assert.equal(JSON.stringify(h.plane.chat.repository.wakeAttempts.get(dA.attemptId).outboundMessageId), JSON.stringify(msgA.id))
    const boxA = h.plane.chat.repository.outbox.getByDedupe('message:' + qa.message.id)
    assert.notEqual(boxA.state, 'sent', '仅尝试过不得标 sent')

    // B 已排队：A 的中间步绝不释放 B。
    const qb = h.plane.chat.postMessage({ channelId: chB.id, senderType: 'human', senderId: 'panel', content: '问题 B', mentions: ['b1'] })
    assert.equal(h.inbox.get('dsh-main-1').length, 1)
    const dB = dm.wakePending.get(deliveryIdFor('wp', chB.id, qb.message.id, 'b1'))
    assert.equal(dB.state, 'queued')
    assert.equal(qb.wakeReport.report[0].reason, 'queued')

    // 真实形状：turn/start -> user/message(带出站 message.id) -> 多步 assistant/message。
    h.emit('dsh-main-1', ts(1, 1))
    h.emit('dsh-main-1', incoming(2, msgA.id))
    assert.equal(dm.wakePending.get(dA.id).stage, 'in_turn', '耐久输入回执把投递与 turn 绑定')
    assert.equal(dm.wakeAttempts.get(dA.attemptId).state, 'in_turn')
    assert.equal(dm.wakeAttempts.get(dA.attemptId).turn, 1)

    // 第 1 步：reasoning + text 混合的进度步。
    h.emit('dsh-main-1', ss(3, 1, 1))
    h.emit('dsh-main-1', am(4, 1, 1, [
      { type: 'reasoning', text: 'REASONING-SECRET-A-STEP1' },
      { type: 'text', text: '中间进度：正在查看退款流程' },
    ]))
    assert.equal(h.plane.chat.listMessages({ channelId: chA.id }).length, 1, '成功结束前不回帖')
    assert.equal(dm.wakePending.get(dA.id).state, 'in_flight')
    assert.equal(dm.wakePending.get(dA.id).consumedAt, undefined)
    assert.equal(h.inbox.get('dsh-main-1').length, 1, '成功结束前 B 不进入宿主')
    h.emit('dsh-main-1', se(5, 1, 1))

    // 第 2 步：带工具调用的中间步整步不入选；工具参数绝不入库。
    h.emit('dsh-main-1', ss(6, 1, 2))
    h.emit('dsh-main-1', am(7, 1, 2, [
      { type: 'reasoning', text: 'REASONING-SECRET-A-STEP2' },
      { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"TOOL-ARG-SECRET-A"}' },
      { type: 'text', text: '中间进度：工具调用中' },
      { type: 'unknown-block', data: 'UNKNOWN-BLOCK-SECRET-A' },
    ]))
    h.emit('dsh-main-1', se(8, 1, 2))
    assert.equal(h.plane.chat.listMessages({ channelId: chA.id }).length, 1)
    assert.equal(h.inbox.get('dsh-main-1').length, 1)

    // 第 3 步（最终步）：reasoning + 唯一可见最终正文；turn/end 之前仍不提交。
    h.emit('dsh-main-1', ss(9, 1, 3))
    const finalEvent = am(10, 1, 3, [
      { type: 'reasoning', text: 'REASONING-SECRET-FINAL-A' },
      { type: 'text', text: '最终答复：退款正常' },
    ], { messageId: 'asst-final-A' })
    h.emit('dsh-main-1', finalEvent)
    h.emit('dsh-main-1', se(11, 1, 3))
    assert.equal(h.plane.chat.listMessages({ channelId: chA.id }).length, 1, 'assistant/message 只是候选，不提交')
    assert.equal(dm.wakePending.get(dA.id).state, 'in_flight')
    assert.equal(h.inbox.get('dsh-main-1').length, 1, '没有 turn/end 前不泵 B')

    // 成功结束：唯一最终答复写回，原投递消费一次，之后才泵 B。
    const endEvent = te(12, 1, 'completed')
    h.emit('dsh-main-1', endEvent)
    const msgsA = h.plane.chat.listMessages({ channelId: chA.id })
    assert.equal(msgsA.length, 2, '只新增 1 条最终答复')
    assert.equal(msgsA[1].senderType, 'bot')
    assert.equal(msgsA[1].senderId, 'b1')
    assert.equal(msgsA[1].content, '最终答复：退款正常')
    assert.equal(msgsA[1].replyTo, qa.message.id)
    const done = dm.wakePending.get(dA.id)
    assert.equal(done.state, 'consumed')
    assert.equal(done.stage, 'replied')
    assert.ok(done.consumedAt)
    assert.equal(done.replyMessageId, msgsA[1].id)
    assert.equal(dm.wakeAttempts.get(dA.attemptId).state, 'succeeded')
    assert.equal(dm.wakeCommits.getByDelivery(dA.id).replyMessageId, msgsA[1].id)
    assert.equal(dm.outbox.get(boxA.id).state, 'sent')
    assert.equal(h.inbox.get('dsh-main-1').length, 2, 'A 归位后才允许 B 入场')
    assert.match(h.inbox.get('dsh-main-1')[1].content[0].text, /问题 B/)
    assert.equal(dm.wakePending.get(dB.id).state, 'in_flight')
    assert.equal(h.plane.chat.repository.messages.list(chB.id).length, 1)

    // 非可见内容绝不进入插件存储/事件/隔离区/诊断。
    const dump = dumpAll(h.db)
    for (const secret of ['REASONING-SECRET', 'TOOL-ARG-SECRET', 'UNKNOWN-BLOCK-SECRET', 'STREAM-SHOULD-NEVER-BE-STORED']) {
      assert.equal(dump.includes(secret), false, '插件落库不应包含非可见内容：' + secret)
    }
    const rows = dm.wakeCandidates.listForTurn('dsh-main-1', 1)
    assert.deepEqual(rows.map((r) => [r.step, r.eligible, r.eligible ? r.visibleText : '']), [
      [1, true, '中间进度：正在查看退款流程'],
      [2, false, ''],
      [3, true, '最终答复：退款正常'],
    ])
    assert.equal(rows[1].hasToolCall, true)
    assert.equal(rows[1].hasUnknownBlock, true)
    assert.equal(rows[0].hasReasoning, true)

    // 重复事件：相同 seq/type/message.id 完全幂等；结束后再来任何 assistant/message 也不产生第二条。
    h.emit('dsh-main-1', finalEvent)
    h.emit('dsh-main-1', endEvent)
    h.emit('dsh-main-1', am(13, 1, 4, [{ type: 'text', text: '迟到的额外输出' }], { messageId: 'asst-late' }))
    h.emit('dsh-main-1', te(14, 1, 'completed'))
    assert.equal(h.plane.chat.listMessages({ channelId: chA.id }).length, 2)
    assert.equal(dm.wakeCandidates.listForTurn('dsh-main-1', 1).length, 3)
    assert.equal(Number(h.db.db.prepare('SELECT COUNT(*) n FROM bot_wake_commits').get().n), 1)
    assert.equal(h.inbox.get('dsh-main-1').length, 2, '重复结束不重复泵 B')
    const seenAssistantEvents = dm.wakeEvents.listForTurn('dsh-main-1', 1).filter((e) => e.event_type === 'assistant/message')
    assert.deepEqual(seenAssistantEvents.map((e) => e.event_seq), [4, 7, 10, 13], '重复 seq 只留一条；结束后迟到事件只记元数据且不产生候选/提交')
    // 重复 assistant/message（带一个重复 messageId 的新 seq）也不能在同一 turn 形成第二个最终候选。
    h.emit('dsh-main-1', { ...am(15, 1, 3, [{ type: 'text', text: '重复最终候选' }], { messageId: 'asst-final-A' }) })
    assert.equal(dm.wakeCommits.getByDelivery(dA.id).replyMessageId, msgsA[1].id)

    // 同一投递再次提交（幂等提交入口）：返回 duplicate，不产生第二条消息。
    const again = commitFinalReply(h.db, { deliveryId: dA.id, attemptId: dA.attemptId, text: '重复提交的最终正文' })
    assert.equal(again.committed, false)
    assert.equal(again.duplicate, true)
    assert.equal(h.plane.chat.listMessages({ channelId: chA.id }).length, 2)
  } finally { h.cleanup() }
})

test('C1-F 失败关闭：活动 turn 中后续 assistant/message 无法解析或不认识，旧候选不得成为最终答复', () => {
  const malformed = [
    ['content 非数组', { type: 'assistant/message', seq: 11, surfaceOp: 'append', data: { turn: 1, step: 2, message: { id: 'bad-shape', role: 'assistant', content: 'BROKEN-ASSISTANT-SECRET' } } }, 'BROKEN-ASSISTANT-SECRET'],
    ['缺失 turn 与 seq', { type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'bad-no-seq', role: 'assistant', content: [{ type: 'text', text: 'BAD-NO-SEQ-SECRET' }] } } }, 'BAD-NO-SEQ-SECRET'],
    ['未知 assistant/progress', { type: 'assistant/progress', seq: 11, data: { turn: 1, step: 2, detail: 'UNKNOWN-ASSISTANT-SECRET' } }, 'UNKNOWN-ASSISTANT-SECRET'],
  ]
  for (const [name, badEvent, secret] of malformed) {
    const h = boot(null, { hookOptions: { mode: 'safe', inFlightTimeoutMs: 10 * 60 * 1000 }, live: ['dsh-main-1'] })
    try {
      seed(h.plane, ['b1'])
      const ch = channelFor(h.plane, '失效关闭群', ['b1'])
      const posted = h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '请回答', mentions: ['b1'] })
      const msg = h.inbox.get('dsh-main-1')[0]
      const dm = h.plane.chat.repository
      const did = deliveryIdFor('wp', ch.id, posted.message.id, 'b1')
      h.emit('dsh-main-1', ts(1, 1))
      h.emit('dsh-main-1', incoming(2, msg.id))
      h.emit('dsh-main-1', ss(3, 1, 1))
      h.emit('dsh-main-1', am(4, 1, 1, [{ type: 'text', text: '旧候选：不得被当作最终答复' }], { messageId: 'old-visible' }))
      h.emit('dsh-main-1', se(5, 1, 1))
      assert.equal(dm.wakeCandidates.listForTurn('dsh-main-1', 1)[0].eligible, true, name + ' 前置旧候选须原本可提交')

      h.emit('dsh-main-1', badEvent)
      assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1, name + ' 不能提前回写')
      // 形状损坏的事件即使缺 seq/turn 也要按当前活动 turn 留标记；未知 assistant 类型只落归一化标签，不落原载荷。
      const marked = dm.wakeEvents.listForTurn('dsh-main-1', 1).filter((e) => e.outcome === UNRECOGNIZED_ASSISTANT_EVENT)
      assert.equal(marked.length, 1, name + ' 应记录整轮失效标记')
      if (badEvent.type !== 'assistant/message') assert.equal(marked[0].event_type, 'assistant/unknown')
      const afterBad = dm.wakeCandidates.listForTurn('dsh-main-1', 1)
      assert.equal(afterBad.every((c) => c.eligible === false && c.visibleText === ''), true, name + ' 应清空旧候选正文与资格')

      h.emit('dsh-main-1', te(12, 1, 'completed'))
      const d = dm.wakePending.get(did)
      assert.equal(d.state, 'review', name + ' 成功结束也必须待核对')
      assert.equal(d.consumedAt, undefined, name + ' 不得消费')
      assert.equal(d.replyMessageId, undefined, name + ' 不得产生回复')
      assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1, name + ' 不得回写频道')
      assert.equal(dm.wakeCommits.getByDelivery(did), undefined, name + ' 不得记自动提交')
      assert.equal(dm.wakeReviews.getByDelivery(did).reason, UNRECOGNIZED_ASSISTANT_EVENT)
      assert.equal(dm.wakeFreezes.active('dsh-main-1').reason, UNRECOGNIZED_ASSISTANT_EVENT)
      const rv = h.plane.chat.getWakeReview(dm.wakeReviews.getByDelivery(did).id, { operator: 'alice' })
      assert.equal(rv.finalReply.available, false, name + ' 旧候选不可再当作最终答复')
      assert.equal(rv.finalReply.reason, UNRECOGNIZED_ASSISTANT_EVENT)
      assert.equal(rv.canConfirmOriginal, false, name + ' 人工也不能确认旧候选')
      assert.throws(() => h.plane.chat.resolveWakeReview({ deliveryId: did, action: 'confirm_original', operator: 'alice', reason: '尝试用旧候选确认' }), { code: 'NOT_FINAL_REPLY' })
      const dump = dumpAll(h.db)
      assert.equal(dump.includes('旧候选：不得被当作最终答复'), false, name + ' 清除后不应仍能从当前表读到旧候选正文')
      assert.equal(dump.includes(secret), false, name + ' 未知/损坏载荷不得入库')
      assert.notEqual(dm.outbox.getByDedupe('message:' + posted.message.id).state, 'sent')
    } finally { h.cleanup() }
  }
})

test('C1-F 失败关闭：先出现未知 assistant 事件时，后续合法更高 step 也不能恢复自动提交资格', () => {
  const h = boot(null, { hookOptions: { mode: 'safe' }, live: ['dsh-main-1'] })
  try {
    seed(h.plane, ['b1'])
    const ch = channelFor(h.plane, '未知事件后续群', ['b1'])
    const posted = h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '请回答', mentions: ['b1'] })
    const msg = h.inbox.get('dsh-main-1')[0]
    const dm = h.plane.chat.repository
    const did = deliveryIdFor('wp', ch.id, posted.message.id, 'b1')
    h.emit('dsh-main-1', ts(1, 1))
    h.emit('dsh-main-1', incoming(2, msg.id))
    h.emit('dsh-main-1', ss(3, 1, 1))
    // 先有未知助手事件，之后才出现形状完全正确的更高 step：标记必须持续约束整轮。
    h.emit('dsh-main-1', { type: 'assistant/checkpoint', seq: 4, data: { turn: 1, step: 1, text: 'UNKNOWN-FIRST-SECRET' } })
    h.emit('dsh-main-1', am(5, 1, 1, [{ type: 'text', text: '后续合法形文本' }], { messageId: 'later-valid' }))
    h.emit('dsh-main-1', ss(6, 1, 2))
    h.emit('dsh-main-1', am(7, 1, 2, [{ type: 'text', text: '更高 step 也无效' }], { messageId: 'later-valid-2' }))
    h.emit('dsh-main-1', se(8, 1, 2))
    assert.equal(dm.wakeCandidates.listForTurn('dsh-main-1', 1).length, 0, '标记后不再暂存可提交候选')
    h.emit('dsh-main-1', te(9, 1, 'completed'))
    assert.equal(dm.wakePending.get(did).state, 'review')
    assert.equal(dm.wakeCommits.getByDelivery(did), undefined)
    assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1)
    const rv = h.plane.chat.getWakeReview(dm.wakeReviews.getByDelivery(did).id, { operator: 'alice' })
    assert.equal(rv.finalReply.available, false)
    assert.equal(rv.finalReply.reason, UNRECOGNIZED_ASSISTANT_EVENT)
    assert.throws(() => h.plane.chat.resolveWakeReview({ deliveryId: did, action: 'confirm_original', operator: 'alice', reason: '尝试确认后续合法候选' }), { code: 'NOT_FINAL_REPLY' })
    assert.equal(dumpAll(h.db).includes('UNKNOWN-FIRST-SECRET'), false)
    assert.equal(dumpAll(h.db).includes('后续合法形文本'), false)
  } finally { h.cleanup() }
})

test('C1-F 失败/中断/未知/缺失结束：不消费、不回写、不标 sent', () => {
  for (const [kind, expected] of [['aborted', 'failed'], ['error', 'failed'], ['max-tokens', 'failed'], ['blocked', 'failed'], ['unknown', 'review'], [null, 'review'], ['missing', 'in_flight']]) {
    const h = boot(null, { hookOptions: { mode: 'safe' }, live: ['dsh-main-1'] })
    try {
      seed(h.plane, ['b1'])
      const ch = channelFor(h.plane, '失败群-' + kind, ['b1'])
      const posted = h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '请回答', mentions: ['b1'] })
      const msg = h.inbox.get('dsh-main-1')[0]
      const dm = h.plane.chat.repository
      const did = deliveryIdFor('wp', ch.id, posted.message.id, 'b1')
      h.emit('dsh-main-1', ts(1, 1))
      h.emit('dsh-main-1', incoming(2, msg.id))
      h.emit('dsh-main-1', ss(3, 1, 1))
      h.emit('dsh-main-1', am(4, 1, 1, [{ type: 'reasoning', text: 'FAIL-REASONING-SECRET' }, { type: 'text', text: '这段文字不得被回写' }]))
      h.emit('dsh-main-1', se(5, 1, 1))
      if (kind !== 'missing') h.emit('dsh-main-1', te(6, 1, kind))
      const d = dm.wakePending.get(did)
      assert.equal(d.consumedAt, undefined, kind + ' 不得消费')
      assert.equal(d.replyMessageId, undefined)
      assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1, kind + ' 不得回写频道')
      assert.equal(dm.wakeCommits.getByDelivery(did), undefined)
      const box = dm.outbox.getByDedupe('message:' + posted.message.id)
      if (kind === 'missing') {
        // 没有 turn/end：宿主已把消息收进 turn，但尚未结束；发件箱的 sent 只表示“目标均已耐久接收”，绝不表示已回复。
        assert.equal(dm.outboxTargets.listForOutbox(box.id)[0].state, 'in_turn')
        assert.equal(box.sentAt !== undefined, true)
        assert.equal(box.state === 'replied', false)
      } else {
        assert.equal(box.state === 'sent', false, kind + ' 发件箱不得标 sent')
      }
      assert.equal(d.state, expected, String(kind) + ' → ' + expected)
      if (expected === 'failed') {
        assert.equal(dm.wakeAttempts.get(d.attemptId).state, 'failed')
        assert.match(d.error, /turn_/)
      }
      if (expected === 'review') {
        assert.equal(dm.wakeReviews.getByDelivery(did).status, 'open')
        assert.ok(dm.wakeFreezes.active('dsh-main-1'))
        // 待核对只能放弃/归为非频道；失败或未知结束的文本不能被人工升级成最终回复。
        assert.throws(() => h.plane.chat.resolveWakeReview({ deliveryId: did, action: 'confirm_original', operator: 'alice', reason: '尝试确认' }), { code: 'NOT_FINAL_REPLY' })
        assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1)
      }
      assert.equal(dumpAll(h.db).includes('FAIL-REASONING-SECRET'), false)
    } finally { h.cleanup() }
  }
})

test('C1-A 归属：多输入待核对、中间步不可人工变最终、已知私聊/主动输出不进频道或隔离区、通知/子代理回执混入需核对', () => {
  // 1) 纯直接对话与主动输出：没有在途投递，什么都不落。
  {
    const h = boot(null, { hookOptions: { mode: 'safe' }, live: ['dsh-main-1'] })
    try {
      seed(h.plane, ['b1'])
      h.emit('dsh-main-1', ts(1, 1))
      h.emit('dsh-main-1', incoming(2, 'direct-private-1', 'user'))
      h.emit('dsh-main-1', ss(3, 1, 1))
      h.emit('dsh-main-1', am(4, 1, 1, [{ type: 'text', text: 'PRIVATE-DIRECT-ANSWER' }]))
      h.emit('dsh-main-1', se(5, 1, 1))
      h.emit('dsh-main-1', te(6, 1, 'completed'))
      h.emit('dsh-main-1', am(7, 2, 1, [{ type: 'text', text: 'PROACTIVE-UNSOLICITED-OUTPUT' }]))
      const dm = h.plane.chat.repository
      assert.equal(dm.wakeInputs.listForTurn('dsh-main-1', 1).length, 0)
      assert.equal(dm.wakeCandidates.listForTurn('dsh-main-1', 1).length, 0)
      assert.equal(Number(h.db.db.prepare('SELECT COUNT(*) n FROM bot_messages').get().n), 0)
      const dump = dumpAll(h.db)
      assert.equal(dump.includes('PRIVATE-DIRECT-ANSWER'), false)
      assert.equal(dump.includes('PROACTIVE-UNSOLICITED-OUTPUT'), false)
      assert.equal(dump.includes('INPUT-TEXT-NOT-STORED'), false)
    } finally { h.cleanup() }
  }
  // 2) 在途投递 + 中途混入直接对话：转待核对，但私聊产生的候选正文立刻清除，不可人工确认到频道。
  {
    const h = boot(null, { hookOptions: { mode: 'safe' }, live: ['dsh-main-1'] })
    try {
      seed(h.plane, ['b1'])
      const ch = channelFor(h.plane, '私聊混入群', ['b1'])
      const posted = h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '频道问题 A', mentions: ['b1'] })
      const msg = h.inbox.get('dsh-main-1')[0]
      const dm = h.plane.chat.repository
      const did = deliveryIdFor('wp', ch.id, posted.message.id, 'b1')
      h.emit('dsh-main-1', ts(1, 1))
      h.emit('dsh-main-1', incoming(2, msg.id))
      h.emit('dsh-main-1', ss(3, 1, 1))
      h.emit('dsh-main-1', am(4, 1, 1, [{ type: 'text', text: '候选进度正文-应被清除' }]))
      h.emit('dsh-main-1', se(5, 1, 1))
      h.emit('dsh-main-1', incoming(6, 'direct-private-mixed', 'user'))
      h.emit('dsh-main-1', ss(7, 1, 2))
      h.emit('dsh-main-1', am(8, 1, 2, [{ type: 'reasoning', text: 'PRIVATE-REASONING' }, { type: 'text', text: 'PRIVATE-DIRECT-FINAL' }]))
      h.emit('dsh-main-1', se(9, 1, 2))
      h.emit('dsh-main-1', te(10, 1, 'completed'))
      assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1, '私聊回答不得写入频道')
      const d = dm.wakePending.get(did)
      assert.equal(d.state, 'review')
      const review = dm.wakeReviews.getByDelivery(did)
      assert.equal(review.reason, 'direct_chat_mixed')
      assert.ok(dm.wakeFreezes.active('dsh-main-1'))
      const all = dm.wakeCandidates.listForTurn('dsh-main-1', 1)
      assert.equal(all.every((c) => c.visibleText === '' && c.eligible === false), true, '频道隔离区不保留私聊轮的可见候选')
      const dump = dumpAll(h.db)
      for (const secret of ['PRIVATE-DIRECT-FINAL', 'PRIVATE-REASONING', '候选进度正文-应被清除']) assert.equal(dump.includes(secret), false)
      assert.throws(() => h.plane.chat.resolveWakeReview({ reviewId: review.id, action: 'confirm_original', operator: 'alice', reason: '尝试确认' }), { code: 'NOT_FINAL_REPLY' })
      const closed = h.plane.chat.resolveWakeReview({ reviewId: review.id, action: 'non_channel', operator: 'alice', reason: '确认是私聊输出' })
      assert.equal(closed.ok, true)
      assert.equal(dm.wakePending.get(did).state, 'closed')
      assert.equal(dm.wakePending.get(did).stage, 'non_channel')
      assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1)
      assert.ok(dm.wakeFreezes.active('dsh-main-1'), '人工标记非频道输出后仍需显式恢复')
    } finally { h.cleanup() }
  }
  // 3) 子代理回执/通知混入：无法自动归属，进入待核对且不存通知正文；人工核对后可选原消息确认唯一最终可见答复。
  {
    const h = boot(null, { hookOptions: { mode: 'safe' }, live: ['dsh-main-1'] })
    try {
      seed(h.plane, ['b1'])
      const ch = channelFor(h.plane, '通知混入群', ['b1'])
      const posted = h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '频道问题 A', mentions: ['b1'] })
      const msg = h.inbox.get('dsh-main-1')[0]
      const dm = h.plane.chat.repository
      const did = deliveryIdFor('wp', ch.id, posted.message.id, 'b1')
      h.emit('dsh-main-1', ts(1, 1))
      h.emit('dsh-main-1', incoming(2, msg.id))
      h.emit('dsh-main-1', incoming(3, 'subagent-notice-1', 'subagent-settled', { form: 'notice' }))
      h.emit('dsh-main-1', ss(4, 1, 1))
      h.emit('dsh-main-1', am(5, 1, 1, [{ type: 'tool-call', id: 'call-x', name: 'subagent', arguments: 'SECRET-TOOL-ARGS' }]))
      h.emit('dsh-main-1', se(6, 1, 1))
      h.emit('dsh-main-1', ss(7, 1, 2))
      h.emit('dsh-main-1', am(8, 1, 2, [{ type: 'text', text: '唯一可见最终正文' }]))
      h.emit('dsh-main-1', se(9, 1, 2))
      // 未结束前：不自动回写，也没有可人工确认项（尚未成功结束）。
      assert.equal(dm.wakePending.get(did).state, 'in_flight')
      assert.equal(dm.wakeReviews.getByDelivery(did), undefined)
      assert.throws(() => h.plane.chat.resolveWakeReview({ deliveryId: did, action: 'confirm_original', operator: 'alice', reason: '未结束不能确认' }), { code: 'NOT_FOUND' })
      // 成功结束：但输入集合含子代理通知，无法自动归属 → 待核对并冻结。
      h.emit('dsh-main-1', te(10, 1, 'completed'))
      const d = dm.wakePending.get(did)
      assert.equal(d.state, 'review')
      assert.equal(d.replyMessageId, undefined)
      assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1)
      const review = dm.wakeReviews.getByDelivery(did)
      assert.equal(review.status, 'open')
      assert.equal(dumpAll(h.db).includes('SECRET-TOOL-ARGS'), false)
      assert.equal(dumpAll(h.db).includes('INPUT-TEXT-NOT-STORED'), false)
      // 待核对记录只对有权限操作者可见，且必须带操作者与理由。
      assert.throws(() => h.plane.chat.listWakeReviews({}), { code: 'PERMISSION_DENIED' })
      const list = h.plane.chat.listWakeReviews({ operator: 'alice' })
      assert.equal(list.reviews.length, 1)
      const rv = h.plane.chat.getWakeReview(review.id, { operator: 'alice' })
      assert.equal(rv.inputs.some((i) => i.isOurs === false && i.sourceKind === 'subagent-settled'), true)
      assert.equal(rv.finalReply.available, true)
      assert.equal(rv.finalReply.text, '唯一可见最终正文')
      assert.equal(rv.canConfirmOriginal, true)
      assert.throws(() => h.plane.chat.resolveWakeReview({ reviewId: review.id, action: 'confirm_original', operator: 'alice', reason: ' ' }), { code: 'INVALID' })
      assert.throws(() => h.plane.chat.resolveWakeReview({ reviewId: review.id, action: 'confirm_original', reason: 'x' }), { code: 'PERMISSION_DENIED' })
      const resolved = h.plane.chat.resolveWakeReview({ reviewId: review.id, action: 'confirm_original', operator: 'alice', reason: '核对来源后确认是给 A 的最终答复' })
      assert.equal(resolved.ok, true)
      assert.equal(resolved.message.content, '唯一可见最终正文')
      assert.equal(resolved.message.replyTo, posted.message.id)
      const msgs = h.plane.chat.listMessages({ channelId: ch.id })
      assert.equal(msgs.length, 2)
      assert.equal(msgs[1].content, '唯一可见最终正文')
      const commit = dm.wakeCommits.getByDelivery(did)
      assert.equal(commit.operator, 'alice')
      assert.equal(commit.reason, '核对来源后确认是给 A 的最终答复')
      assert.equal(dm.wakeReviews.get(review.id).operator, 'alice')
      assert.equal(dm.wakeReviews.get(review.id).resolution, 'confirmed_original')
      assert.ok(dm.wakeReviews.get(review.id).resolvedAt)
      // 重复处置/重复确认不会产生第二条消息。
      assert.throws(() => h.plane.chat.resolveWakeReview({ reviewId: review.id, action: 'confirm_original', operator: 'alice', reason: '再次确认' }), { code: 'CONFLICT' })
      assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 2)
    } finally { h.cleanup() }
  }
})

test('T24 超时冻结：无新消息也冻结；跨重启有效；B 进入宿主 0 次；其他主会话照常；人工确认原消息后仍需显式恢复且只放行一次', () => {
  const h = boot(null, { hookOptions: { mode: 'safe', inFlightTimeoutMs: 60000 }, live: ['dsh-main-1', 'dsh-main-2'] })
  let h2 = null
  try {
    seed(h.plane, ['b1', 'b2'])
    const chA = channelFor(h.plane, '频道A', ['b1'])
    const chB = channelFor(h.plane, '频道B', ['b1'])
    const chOther = channelFor(h.plane, '独立会话', ['b2'])
    const qa = h.plane.chat.postMessage({ channelId: chA.id, senderType: 'human', senderId: 'panel', content: 'A 的问题', mentions: ['b1'] })
    const msgA = h.inbox.get('dsh-main-1')[0]
    const dm = h.plane.chat.repository
    const didA = deliveryIdFor('wp', chA.id, qa.message.id, 'b1')
    h.emit('dsh-main-1', ts(1, 1))
    h.emit('dsh-main-1', incoming(2, msgA.id))
    h.emit('dsh-main-1', ss(3, 1, 1))
    h.emit('dsh-main-1', am(4, 1, 1, [{ type: 'reasoning', text: 'TIMEOUT-REASONING-SECRET' }, { type: 'text', text: '中间进度（不应成为最终）' }]))
    h.emit('dsh-main-1', se(5, 1, 1))
    h.emit('dsh-main-1', ss(6, 1, 2))
    const finalEv = am(7, 1, 2, [{ type: 'text', text: 'A 的最终答复' }])
    h.emit('dsh-main-1', finalEv)
    h.emit('dsh-main-1', se(8, 1, 2))
    // 默认超时内尚未结束；B 到达但只能排队。
    const qb = h.plane.chat.postMessage({ channelId: chB.id, senderType: 'human', senderId: 'panel', content: 'B 的问题', mentions: ['b1'] })
    const dB0 = dm.wakePending.get(deliveryIdFor('wp', chB.id, qb.message.id, 'b1'))
    assert.equal(dB0.state, 'queued')
    assert.equal(h.inbox.get('dsh-main-1').length, 1)
    // 可控时钟推进超过阈值，无任何新消息，仅主动扫描。
    h.state.now = T0 + 61000
    const swept = sweepWakeTimeouts(h.db, h.ctx)
    assert.deepEqual(swept.quarantined, [didA])
    const dA = dm.wakePending.get(didA)
    assert.equal(dA.state, 'review')
    assert.equal(dA.stage, 'needs_review')
    assert.equal(dA.consumedAt, undefined)
    assert.equal(dA.replyMessageId, undefined)
    const freeze = dm.wakeFreezes.active('dsh-main-1')
    assert.ok(freeze, '无新消息也持久冻结')
    assert.equal(freeze.reason, 'timeout')
    assert.equal(freeze.deliveryId, didA)
    assert.equal(dm.wakeReviews.getByDelivery(didA).reason, 'timeout')
    assert.equal(dm.wakeAttempts.get(dA.attemptId).state, 'unknown')
    assert.equal(dm.outbox.getByDedupe('message:' + qa.message.id).state, 'review', '超时不得把发件箱标 sent')
    assert.equal(h.plane.chat.listMessages({ channelId: chA.id }).length, 1)
    // 推进时钟后再 flush/pump：B 依然被冻结挡住，绝不调用宿主。
    const flushed = flushOutbox(h.db)
    assert.equal(flushed.some((e) => e.result && e.result.attempted.length > 0), false)
    assert.equal(h.inbox.get('dsh-main-1').length, 1)
    assert.equal(dm.wakePending.get(dB0.id).state, 'queued')
    // 迟到事件：只留证据，不自动回写、不消费。
    h.emit('dsh-main-1', te(9, 1, 'completed'))
    assert.equal(h.plane.chat.listMessages({ channelId: chA.id }).length, 1)
    assert.equal(dm.wakePending.get(didA).state, 'review')
    assert.equal(dm.wakeCommits.getByDelivery(didA), undefined)
    assert.equal(h.inbox.get('dsh-main-1').length, 1)

    // 进程重启：冻结仍在，B 仍为 queued，进入宿主 0 次；启动扫描不盲重发。
    h.dispose()
    h2 = boot(h.root, { state: h.state, listProjects: true, hookOptions: { mode: 'safe', inFlightTimeoutMs: 60000 } })
    assert.equal(h2.inbox.size, 0)
    const dm2 = h2.plane.chat.repository
    assert.ok(dm2.wakeFreezes.active('dsh-main-1'))
    assert.equal(dm2.wakeFreezes.active('dsh-main-1').status, 'active')
    assert.equal(dm2.wakePending.get(didA).state, 'review')
    assert.equal(dm2.wakePending.get(dB0.id).state, 'queued')
    assert.equal(dm2.wakeAttempts.listForDelivery(didA).length, 1, '未知投递不重发新尝试')
    assert.equal(dm2.wakeAttempts.listForDelivery(dB0.id).length, 0)
    // 其他独立主会话照常运行，不受本会话冻结影响。
    h2.plane.chat.postMessage({ channelId: chOther.id, senderType: 'human', senderId: 'panel', content: '给 b2 的问题', mentions: ['b2'] })
    assert.equal(h2.inbox.get('dsh-main-2').length, 1)
    assert.equal(h2.inbox.get('dsh-main-1'), undefined)
    assert.equal(dm2.wakePending.listForSession('dsh-main-2')[0].state, 'in_flight')
    // 核对页：仅有权操作者，可看到最终可见候选与来源、原因、时间、受影响队列；非可见内容不在。
    assert.throws(() => h2.plane.chat.listWakeReviews({}), { code: 'PERMISSION_DENIED' })
    const listed = h2.plane.chat.listWakeReviews({ operator: 'alice' })
    assert.equal(listed.reviews.length, 1)
    const rv = listed.reviews[0]
    assert.equal(rv.reason, 'timeout')
    assert.ok(rv.createdAt)
    assert.equal(rv.candidates.length, 2)
    assert.equal(rv.candidates[0].eligibleAsFinal, false)
    assert.equal(rv.candidates[1].eligibleAsFinal, true)
    assert.equal(rv.finalReply.available, true)
    assert.equal(rv.finalReply.text, 'A 的最终答复')
    assert.equal(rv.canConfirmOriginal, true)
    assert.equal(JSON.stringify(rv).includes('TIMEOUT-REASONING-SECRET'), false)
    assert.throws(() => h2.plane.chat.resumeWakeSession({ operator: 'alice', reason: '想直接恢复', dshSessionId: 'dsh-main-1' }), { code: 'OPEN_WAKE_REVIEWS' })
    // 核对确认原消息：用成功结束的唯一最终可见答复提交一次；但仍冻结，不自动泵 B。
    const confirmed = h2.plane.chat.resolveWakeReview({ reviewId: rv.id, action: 'confirm_original', operator: 'alice', reason: '已核对：迟到的最终答复确实是给 A 的' })
    assert.equal(confirmed.ok, true)
    assert.equal(confirmed.message.content, 'A 的最终答复')
    assert.equal(confirmed.message.replyTo, qa.message.id)
    assert.equal(dm2.wakePending.get(didA).state, 'consumed')
    assert.equal(dm2.wakeCommits.getByDelivery(didA).operator, 'alice')
    assert.equal(h2.plane.chat.listMessages({ channelId: chA.id }).length, 2)
    assert.ok(dm2.wakeFreezes.active('dsh-main-1'), '确认后仍冻结，等待显式恢复')
    assert.equal(h2.inbox.get('dsh-main-1'), undefined, '人工确认后仍不泵 B')
    // 再次确认/重复事件不再产生第二条。
    assert.throws(() => h2.plane.chat.resolveWakeReview({ reviewId: rv.id, action: 'confirm_original', operator: 'alice', reason: '重复' }), { code: 'CONFLICT' })
    h2.emit('dsh-main-1', finalEv)
    assert.equal(h2.plane.chat.listMessages({ channelId: chA.id }).length, 2)
    // 显式恢复：缺操作者/理由拒绝；通过后只恢复一次，B 才进入宿主 1 次。
    assert.throws(() => h2.plane.chat.resumeWakeSession({ reason: '无操作者', dshSessionId: 'dsh-main-1' }), { code: 'PERMISSION_DENIED' })
    assert.throws(() => h2.plane.chat.resumeWakeSession({ operator: 'alice', reason: '', dshSessionId: 'dsh-main-1' }), { code: 'INVALID' })
    const resumed = h2.plane.chat.resumeWakeSession({ operator: 'alice', reason: '旧轮已结束且已隔离，绑定有效', dshSessionId: 'dsh-main-1' })
    assert.equal(resumed.resumed, true)
    assert.equal(resumed.evidence, 'ended', '可靠结束证据：旧轮已 ended')
    assert.equal(resumed.freezeId.length > 0, true)
    assert.equal(dm2.wakeFreezes.active('dsh-main-1'), undefined)
    const didB = deliveryIdFor('wp', chB.id, qb.message.id, 'b1')
    assert.equal(dm2.wakePending.get(didB).state, 'in_flight')
    assert.equal(h2.inbox.get('dsh-main-1').length, 1, '恢复后只放行一次 B')
    assert.match(h2.inbox.get('dsh-main-1')[0].content[0].text, /B 的问题/)
    assert.equal(dm2.wakeAttempts.latestForDelivery(didA).state, 'succeeded')
    assert.equal(dm2.wakeAttempts.listForDelivery(didA).length, 1)
    assert.equal(dm2.wakeAttempts.listForDelivery(didB).length, 1)
    assert.equal(dm2.wakeCommits.getByDelivery(didA).replyMessageId, dm2.wakePending.get(didA).replyMessageId)
    assert.equal(h2.plane.chat.listMessages({ channelId: chA.id }).length, 2)
    assert.throws(() => h2.plane.chat.resumeWakeSession({ operator: 'alice', reason: '重复恢复', dshSessionId: 'dsh-main-1' }), { code: 'NOT_FROZEN' })
    assert.equal(h2.inbox.get('dsh-main-1').length, 1)
    assert.equal(h2.db.db.prepare("SELECT COUNT(*) n FROM events WHERE kind='channel/wake-session-resumed'").get().n, 1)
  } finally { if (h2) h2.cleanup(); h.dispose() }
})

test('T24 人工不能把中间步/工具步变成最终回复；非频道/放弃可清队列但不写频道', () => {
  const h = boot(null, { hookOptions: { mode: 'safe', inFlightTimeoutMs: 60000 }, live: ['dsh-main-1'] })
  try {
    seed(h.plane, ['b1'])
    const ch = channelFor(h.plane, '待核对群', ['b1'])
    const posted = h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '原始问题', mentions: ['b1'] })
    const msg = h.inbox.get('dsh-main-1')[0]
    const dm = h.plane.chat.repository
    const did = deliveryIdFor('wp', ch.id, posted.message.id, 'b1')
    h.emit('dsh-main-1', ts(1, 1))
    h.emit('dsh-main-1', incoming(2, msg.id))
    h.state.now = T0 + 61000
    assert.equal(sweepWakeTimeouts(h.db, h.ctx).quarantined.length, 1)
    // 迟到的轮次最终停在工具步：即便 turn/end completed，也只有中间步骤。
    h.emit('dsh-main-1', ss(3, 1, 1))
    h.emit('dsh-main-1', am(4, 1, 1, [{ type: 'text', text: '中间进度文字' }]))
    h.emit('dsh-main-1', se(5, 1, 1))
    h.emit('dsh-main-1', ss(6, 1, 2))
    h.emit('dsh-main-1', am(7, 1, 2, [{ type: 'text', text: '工具调用中' }, { type: 'tool-call', id: 'c-tool', name: 'bash', arguments: 'SECRET-ARGS' }]))
    h.emit('dsh-main-1', se(8, 1, 2))
    h.emit('dsh-main-1', te(9, 1, 'completed'))
    const review = dm.wakeReviews.getByDelivery(did)
    const rv = h.plane.chat.getWakeReview(review.id, { operator: 'alice' })
    assert.equal(rv.finalReply.available, false)
    assert.equal(rv.canConfirmOriginal, false)
    assert.ok(['tool_call_step', 'ambiguous_final_step', 'empty_text'].includes(rv.finalReply.reason))
    assert.throws(() => h.plane.chat.resolveWakeReview({ reviewId: review.id, action: 'confirm_original', operator: 'alice', reason: '试图把中间步当最终' }), { code: 'NOT_FINAL_REPLY' })
    assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1)
    assert.equal(dm.wakeCommits.getByDelivery(did), undefined)
    assert.equal(dumpAll(h.db).includes('SECRET-ARGS'), false)
    const abandoned = h.plane.chat.resolveWakeReview({ reviewId: review.id, action: 'abandon', operator: 'alice', reason: '旧轮无最终答复，放弃自动回流' })
    assert.equal(abandoned.ok, true)
    assert.equal(dm.wakePending.get(did).state, 'closed')
    assert.equal(dm.wakePending.get(did).stage, 'abandoned')
    assert.equal(dm.wakePending.get(did).consumedAt, undefined, '放弃不是已回复')
    assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1)
  } finally { h.cleanup() }
})

test('T25 事务与重放：提交原子性（事务中断无半条）、已准备未提交转核对、重复确认/重放幂等', () => {
  const h = boot(null, { hookOptions: { mode: 'safe' }, live: ['dsh-main-1'] })
  try {
    seed(h.plane, ['b1'])
    const ch = channelFor(h.plane, '事务群', ['b1'])
    const posted = h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '原始问题', mentions: ['b1'] })
    const msg = h.inbox.get('dsh-main-1')[0]
    const dm = h.plane.chat.repository
    const did = deliveryIdFor('wp', ch.id, posted.message.id, 'b1')
    h.emit('dsh-main-1', ts(1, 1))
    h.emit('dsh-main-1', incoming(2, msg.id))
    h.emit('dsh-main-1', ss(3, 1, 1))
    h.emit('dsh-main-1', am(4, 1, 1, [{ type: 'text', text: '事务最终正文' }]))
    h.emit('dsh-main-1', se(5, 1, 1))
    // 在提交事务写 message/post 时注入故障：消息、条件消费、回执、事件必须整体回滚。
    const origAppend = h.db.appendEvent.bind(h.db)
    let failOnce = true
    h.db.appendEvent = (input) => {
      if (failOnce && input && input.kind === 'message/post') { failOnce = false; throw new Error('injected-commit-failure') }
      return origAppend(input)
    }
    h.emit('dsh-main-1', te(6, 1, 'completed'))
    h.db.appendEvent = origAppend
    assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1, '事务中断不产生半条消息')
    assert.equal(dm.wakeCommits.getByDelivery(did), undefined)
    const d = dm.wakePending.get(did)
    assert.equal(d.state, 'review')
    assert.equal(d.consumedAt, undefined)
    assert.equal(d.replyMessageId, undefined)
    assert.equal(dm.wakeReviews.getByDelivery(did).reason, 'commit_blocked:COMMIT_FAILED')
    assert.ok(dm.wakeFreezes.active('dsh-main-1'), '提交不明先冻结')
    assert.equal(dm.outbox.getByDedupe('message:' + posted.message.id).state, 'review')
    // 相同结束事件重放：去重，不重复尝试自动提交。
    h.emit('dsh-main-1', te(6, 1, 'completed'))
    assert.equal(dm.wakePending.get(did).state, 'review')
    // 人工核对事务补偿：一次提交，带操作者/理由。
    const review = dm.wakeReviews.getByDelivery(did)
    const fixed = h.plane.chat.resolveWakeReview({ reviewId: review.id, action: 'confirm_original', operator: 'bob', reason: '宿主已成功结束，本地提交失败，人工核对补偿' })
    assert.equal(fixed.ok, true)
    assert.equal(fixed.message.content, '事务最终正文')
    assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 2)
    assert.equal(dm.wakePending.get(did).state, 'consumed')
    assert.equal(dm.wakeCommits.getByDelivery(did).operator, 'bob')
    assert.equal(dm.outbox.getByDedupe('message:' + posted.message.id).state, 'sent')
    assert.equal(Number(h.db.db.prepare("SELECT COUNT(*) n FROM events WHERE kind='message/post' AND json_extract(payload_json,'$.senderType')='bot'").get().n), 1)
  } finally { h.cleanup() }
})

test('T25 归档/换绑：提交前重验频道、成员、原消息、绑定代次；旧回执不改变新绑定', () => {
  // 归档
  {
    const h = boot(null, { hookOptions: { mode: 'safe' }, live: ['dsh-main-1'] })
    try {
      seed(h.plane, ['b1'])
      const ch = channelFor(h.plane, '将归档群', ['b1'])
      h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '原始问题', mentions: ['b1'] })
      const msg = h.inbox.get('dsh-main-1')[0]
      const dm = h.plane.chat.repository
      h.emit('dsh-main-1', ts(1, 1))
      h.emit('dsh-main-1', incoming(2, msg.id))
      h.emit('dsh-main-1', ss(3, 1, 1))
      h.emit('dsh-main-1', am(4, 1, 1, [{ type: 'text', text: '不应写入已归档频道的正文' }]))
      h.emit('dsh-main-1', se(5, 1, 1))
      const row = dm.channels.get(ch.id)
      dm.channels.save({ ...row, status: 'archived', updatedAt: new Date(T0 + 5000).toISOString() })
      h.emit('dsh-main-1', te(6, 1, 'completed'))
      assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1)
      const d = dm.wakePending.listBySource(ch.id, h.plane.chat.listMessages({ channelId: ch.id })[0].id)[0]
      assert.equal(d.state, 'review')
      assert.match(dm.wakeReviews.list('open').map((r) => r.reason).join(','), /CHANNEL_ARCHIVED/)
      assert.ok(dm.wakeFreezes.active('dsh-main-1'))
      assert.equal(dumpAll(h.db).includes('不应写入已归档频道的正文'), false, '归档后未提交的正文不留频道隔离区')
    } finally { h.cleanup() }
  }
  // 换绑：旧尝试的回执不能写频道；新绑定保留。
  {
    const h = boot(null, { hookOptions: { mode: 'safe' }, live: ['dsh-main-1', 'dsh-new-1'] })
    try {
      seed(h.plane, ['b1'])
      const ch = channelFor(h.plane, '换绑群', ['b1'])
      const posted = h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '旧会话问题', mentions: ['b1'] })
      const msg = h.inbox.get('dsh-main-1')[0]
      const dm = h.plane.chat.repository
      const did = deliveryIdFor('wp', ch.id, posted.message.id, 'b1')
      h.emit('dsh-main-1', ts(1, 1))
      h.emit('dsh-main-1', incoming(2, msg.id))
      h.emit('dsh-main-1', ss(3, 1, 1))
      h.emit('dsh-main-1', am(4, 1, 1, [{ type: 'text', text: '旧会话迟到答复' }]))
      h.emit('dsh-main-1', se(5, 1, 1))
      h.plane.bindBotSession({ botId: 'b1', dshSessionId: 'dsh-new-1', rebuildExisting: true, expectedDshSessionId: 'dsh-main-1' })
      h.emit('dsh-main-1', te(6, 1, 'completed'))
      assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1)
      const d = dm.wakePending.get(did)
      assert.equal(d.state, 'review')
      assert.equal(d.consumedAt, undefined)
      assert.match(dm.wakeReviews.getByDelivery(did).reason, /BINDING_STALE/)
      assert.ok(dm.wakeFreezes.active('dsh-main-1'))
      const binding = h.db.db.prepare("SELECT * FROM bot_main_bindings WHERE project_id='wp' AND bot_id='b1' AND status='active'").get()
      assert.equal(binding.dsh_session_id, 'dsh-new-1')
      assert.equal(binding.generation, 2)
      const review = dm.wakeReviews.getByDelivery(did)
      const rv = h.plane.chat.getWakeReview(review.id, { operator: 'alice' })
      assert.equal(rv.bindingValid, false)
      assert.equal(rv.finalReply.available, true, '唯一最终可见文本可查看')
      assert.equal(rv.canConfirmOriginal, false, '但旧回执不得写入新绑定')
      assert.throws(() => h.plane.chat.resolveWakeReview({ reviewId: review.id, action: 'confirm_original', operator: 'alice', reason: '尝试用旧回执' }), { code: 'BINDING_STALE' })
      assert.equal(h.plane.chat.listMessages({ channelId: ch.id }).length, 1)
      // 新会话照常可接收新消息，旧冻结不错误影响新的物理会话。
      h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '新会话问题', mentions: ['b1'] })
      assert.equal((h.inbox.get('dsh-new-1') || []).length, 1)
      assert.ok(dm.wakeFreezes.active('dsh-main-1'))
    } finally { h.cleanup() }
  }
})

test('T25 多目标发件箱：三目标两在线一离线；父发件箱不误标 sent；只重试明确失败且仍有效的目标；每个目标独立状态与回执', () => {
  const h = boot(null, { hookOptions: { mode: 'safe' }, live: ['dsh-main-1', 'dsh-main-2'] })
  try {
    seed(h.plane, ['b1', 'b2', 'b3'])
    const ch = channelFor(h.plane, '三目标群', ['b1', 'b2', 'b3'])
    const posted = h.plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '三位一起看下', mentions: ['b1', 'b2', 'b3'] })
    assert.deepEqual(posted.wakeTargets, ['b1', 'b2', 'b3'])
    const dm = h.plane.chat.repository
    const box = dm.outbox.getByDedupe('message:' + posted.message.id)
    const ids = Object.fromEntries(['b1', 'b2', 'b3'].map((b) => [b, deliveryIdFor('wp', ch.id, posted.message.id, b)]))
    assert.equal(new Set(Object.values(ids)).size, 3, '每个接收者独立 deliveryId')
    assert.equal(h.inbox.get('dsh-main-1').length, 1)
    assert.equal(h.inbox.get('dsh-main-2').length, 1)
    assert.equal((h.inbox.get('dsh-main-3') || []).length, 0)
    const getD = (b) => dm.wakePending.get(ids[b])
    assert.equal(getD('b1').state, 'in_flight')
    assert.equal(getD('b1').stage, 'submitted')
    assert.equal(getD('b2').stage, 'submitted')
    assert.equal(getD('b3').state, 'failed')
    assert.equal(getD('b3').error, 'no-live-agent')
    assert.equal(getD('b3').retryable, true)
    assert.equal(getD('b3').consumedAt, undefined)
    let targets = dm.outboxTargets.listForOutbox(box.id)
    assert.deepEqual(targets.map((t) => [t.botId, t.state]), [['b1', 'submitted'], ['b2', 'submitted'], ['b3', 'failed']])
    assert.equal(dm.outbox.get(box.id).state, 'partial', '两目标仅尝试过、一目标失败：不是 sent')
    assert.equal(dm.outbox.get(box.id).sentAt, undefined)
    const evs = h.db.listEvents({ kinds: ['channel/wake-delivery'] })
    assert.equal(evs.length, 3)
    assert.equal(evs.every((e) => e.payload.delivered === false), true, '没有耐久收件证据前 delivered=false')
    assert.equal(evs.filter((e) => e.payload.attempted === true).length, 2)

    // 耐久 inbox splice：b1/b2 的尝试获宿主接收证据（仍不是已回复）。
    const out1 = h.inbox.get('dsh-main-1')[0].id
    const out2 = h.inbox.get('dsh-main-2')[0].id
    h.emit('dsh-main-1', splice(1, 'next-turn', [{ id: out1, role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'project-workbench' } }]))
    h.emit('dsh-main-2', splice(1, 'next-turn', [{ id: out2, role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'project-workbench' } }]))
    assert.equal(getD('b1').stage, 'host_received')
    assert.equal(getD('b2').stage, 'host_received')
    assert.equal(dm.wakeAttempts.get(getD('b1').attemptId).state, 'host_received')
    assert.ok(dm.wakeAttempts.get(getD('b1').attemptId).hostReceivedAt)
    assert.equal(getD('b1').state, 'in_flight', '宿主已收 ≠ 已回复')
    targets = dm.outboxTargets.listForOutbox(box.id)
    assert.deepEqual(targets.map((t) => [t.botId, t.state]), [['b1', 'host_received'], ['b2', 'host_received'], ['b3', 'failed']])
    assert.equal(dm.outbox.get(box.id).state, 'partial', '两成功一失败：父发件箱是部分完成，不是 sent')

    // 离线目标恢复上线：只重试 b3；已收到/在途的 b1、b2 不重复调用。
    h.state.live.add('dsh-main-3')
    const flushed = flushOutbox(h.db)
    assert.equal(flushed.length, 1)
    assert.deepEqual(flushed[0].result.attempted, ['b3'])
    assert.equal(h.inbox.get('dsh-main-1').length, 1)
    assert.equal(h.inbox.get('dsh-main-2').length, 1)
    assert.equal(h.inbox.get('dsh-main-3').length, 1)
    assert.equal(dm.wakeAttempts.listForDelivery(ids.b1).length, 1)
    assert.equal(dm.wakeAttempts.listForDelivery(ids.b2).length, 1)
    const attempts3 = dm.wakeAttempts.listForDelivery(ids.b3)
    assert.equal(attempts3.length, 1, '首次离线未调用宿主、不产生尝试；重试调用才产生独立 attemptId')
    assert.equal(attempts3[0].state, 'submitted')
    assert.equal(attempts3[0].attemptNo, 1)
    assert.equal(attempts3[0].outboundMessageId, h.inbox.get('dsh-main-3')[0].id, '调用前持久化 outbound message.id 与实际调用一致')
    assert.equal(attempts3[0].bindingGeneration, 1)
    assert.equal(getD('b3').state, 'in_flight')
    assert.equal(getD('b3').attemptId, attempts3[0].id)
    assert.equal(getD('b2').attemptId, dm.wakeAttempts.listForDelivery(ids.b2)[0].id, '成功目标保持原尝试')
    targets = dm.outboxTargets.listForOutbox(box.id)
    assert.deepEqual(targets.map((t) => [t.botId, t.state, t.attempts]), [['b1', 'host_received', 1], ['b2', 'host_received', 1], ['b3', 'submitted', 2]])
    assert.equal(dm.outbox.get(box.id).state, 'partial')
    assert.equal(dm.outbox.get(box.id).sentAt, undefined)

    // b3 收到耐久回执后，三个目标都有宿主接收证据，父发件箱才 sent。
    const out3 = h.inbox.get('dsh-main-3')[0].id
    h.emit('dsh-main-3', splice(1, 'next-turn', [{ id: out3, role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'project-workbench' } }]))
    targets = dm.outboxTargets.listForOutbox(box.id)
    assert.deepEqual(targets.map((t) => t.state), ['host_received', 'host_received', 'host_received'])
    assert.equal(dm.outbox.get(box.id).state, 'sent')
    assert.ok(dm.outbox.get(box.id).sentAt)
    // 再 flush 不会重试任何目标。
    const out4 = h.inbox.get('dsh-main-3')[0].id
    const again = flushOutbox(h.db)
    assert.equal(again.length, 0)
    assert.equal(h.inbox.get('dsh-main-3')[0].id, out4)
    assert.equal(dm.wakeAttempts.listForDelivery(ids.b3).length, 1)
  } finally { h.cleanup() }
})
