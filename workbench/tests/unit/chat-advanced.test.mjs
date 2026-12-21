// ADR-0010 §8：线程、已读回执、Bot 回复自动回流、IM 适配器契约。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { handleControlPost } from '../../host/control-http.js'
import { registerWakeHooks, resetWakeDispatcher, extractAssistantText, flushOutbox } from '../../host/wake-adapters.js'
import { createIMBridge, validateIMAdapter } from '../../integrations/im-bridge.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-chatadv-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'chat-adv', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}
function cap(domain = 'payment') { return { domain, taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' } }

test('线程：回复归到根消息，listThread 返回根+回复，非法根拒绝', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    const ch = plane.chat.createChannel({ name: '线程群', kind: 'group', createdBy: 'panel' })
    const root = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '根问题' }).message
    const reply1 = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '回复1', replyTo: root.id }).message
    assert.equal(reply1.replyTo, root.id)
    const reply2 = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '回复2', replyTo: reply1.id }).message
    assert.equal(reply2.replyTo, root.id, '回复某条回复应归到线程根')
    const thread = plane.chat.listThread({ channelId: ch.id, rootMessageId: root.id })
    assert.equal(thread.root.id, root.id)
    assert.deepEqual(thread.replies.map((m) => m.content), ['回复1', '回复2'])
    assert.throws(() => plane.chat.listThread({ channelId: ch.id, rootMessageId: 'nope' }), { code: 'NOT_FOUND' })
    assert.throws(() => plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: 'x', replyTo: 'nope' }), { code: 'NOT_FOUND' })
  } finally { cleanup() }
})

test('已读回执：markRead/listReads/unreadCount 与 HTTP action', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    const ch = plane.chat.createChannel({ name: '已读群', kind: 'group', createdBy: 'panel' })
    plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: 'm1' })
    assert.equal(plane.chat.unreadCount({ channelId: ch.id, memberType: 'human', memberId: 'panel' }), 0, '自己发的消息不算未读')
    plane.chat.postMessage({ channelId: ch.id, senderType: 'bug', senderId: 'b1', content: 'x' }) // 即使 senderType 非标准也计入
    // 机器人消息不计未读（human panel 视角应看到 1 条未读）
    const unreadBefore = plane.chat.unreadCount({ channelId: ch.id, memberType: 'human', memberId: 'panel' })
    assert.equal(unreadBefore, 1)
    const read = plane.chat.markRead({ channelId: ch.id, memberType: 'human', memberId: 'panel' })
    assert.ok(read.lastReadAt)
    assert.equal(plane.chat.unreadCount({ channelId: ch.id, memberType: 'human', memberId: 'panel' }), 0)
    const reads = plane.chat.listReads(ch.id)
    assert.equal(reads.length, 1)
    assert.equal(reads[0].memberId, 'panel')

    const send = (status, payload) => { send.last = { status, payload } }
    const sendErr = (e) => { send.last = { status: e.status || 400, payload: e } }
    await handleControlPost(db, { action: 'mark-read', channelId: ch.id, memberType: 'human', memberId: 'panel' }, send, sendErr)
    assert.equal(send.last.status, 200)
    await handleControlPost(db, { action: 'list-reads', channelId: ch.id }, send, sendErr)
    assert.equal(send.last.payload.reads.length, 1)
    await handleControlPost(db, { action: 'list-thread', channelId: ch.id, rootMessageId: reads[0].lastReadMessageId || plane.chat.listMessages({ channelId: ch.id })[0].id }, send, sendErr)
    assert.equal(send.last.status, 200)
  } finally { cleanup() }
})

test('Bot 回复回流：默认 off 不回写不消费；显式 safe + 真实 turn/end 只写回唯一最终可见正文', () => {
  const { root, db, cleanup } = newDb()
  try {
    resetWakeDispatcher()
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'b1', displayName: '支付专家', capabilities: [cap()] })
    plane.bindBotSession({ botId: 'b1', dshSessionId: 'dsh-reply-1' })
    const ch = plane.chat.createChannel({ name: '回流群', kind: 'group', members: [{ memberType: 'bot', memberId: 'b1' }] })

    const makeHost = () => {
      const delivered = []
      const handlers = {}
      const ctx = {
        agents: { get: (id) => (id === 'dsh-reply-1' ? { followup: (msg) => delivered.push(msg) } : undefined) },
        on: (event, handler) => { handlers[event] = handler },
        effect: () => {},
        logger: { warn: () => {} },
      }
      const registry = { rootForWorkspace: () => ({ root, workspaceId: 'wp' }), open: () => db }
      return { delivered, handlers, ctx, registry }
    }
    // 默认注册（不传 mode）= off：保留人工频道消息，不自动投递/回写/消费。
    const off = makeHost()
    registerWakeHooks(off.ctx, off.registry)
    const posted = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '@支付专家 看下退款', mentions: ['b1'] })
    assert.deepEqual(posted.wakeTargets, ['b1'], '提及目标仍被计算用于展示/审计')
    assert.equal(off.delivered.length, 0, '默认 off 不调用宿主 Agent')
    assert.equal(off.handlers['session/event'], undefined, '默认 off 不注册自动回写监听')
    assert.equal(posted.wakeReport.skipped, true)
    assert.equal(posted.wakeReport.reason, 'auto-disabled')
    const pendingOff = db.db.prepare("SELECT * FROM bot_wake_pending WHERE dsh_session_id='dsh-reply-1' AND consumed_at IS NULL").get()
    assert.equal(pendingOff.state, 'queued')
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 1)

    // 显式开启安全模式后才允许投递；旧默认不会恢复。
    resetWakeDispatcher()
    const on = makeHost()
    registerWakeHooks(on.ctx, on.registry, { mode: 'safe' })
    assert.equal(typeof on.handlers['session/event'], 'function')
    const flushed = flushOutbox(db)
    assert.equal(flushed.some((e) => e.result && e.result.attempted.includes('b1')), true, JSON.stringify(flushed))
    assert.equal(on.delivered.length, 1)
    const outbound = on.delivered[0]
    const pendingRow = db.db.prepare("SELECT * FROM bot_wake_pending WHERE dsh_session_id='dsh-reply-1' AND consumed_at IS NULL").get()
    assert.equal(pendingRow.state, 'in_flight')
    assert.equal(pendingRow.stage, 'submitted', '调用返回只是尝试过，尚非已回复')
    const emit = (event) => on.handlers['session/event']({ id: 'dsh-reply-1', header: { cwd: root } }, event)
    emit({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    emit({ type: 'user/message', seq: 2, surfaceOp: 'append', data: outbound })
    emit({ type: 'step/start', seq: 3, data: { turn: 1, step: 1 } })
    emit({
      type: 'assistant/message', seq: 4, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'asst-adv-1', role: 'assistant', content: [{ type: 'reasoning', text: 'ADV-REASONING-SECRET' }, { type: 'text', text: '已查看退款流程，结论：正常' }] } },
    })
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 1, 'turn/end 成功前不回写也不消费')
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM bot_wake_pending WHERE consumed_at IS NULL").get().n, 1)
    emit({ type: 'step/end', seq: 5, data: { turn: 1, step: 1 } })
    emit({ type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } })
    const msgs = plane.chat.listMessages({ channelId: ch.id })
    assert.equal(msgs.length, 2)
    const botMsg = msgs[1]
    assert.equal(botMsg.senderType, 'bot')
    assert.equal(botMsg.senderId, 'b1')
    assert.equal(botMsg.content, '已查看退款流程，结论：正常')
    assert.equal(botMsg.replyTo, posted.message.id)
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM bot_wake_pending WHERE consumed_at IS NULL").get().n, 0)
    assert.equal(db.db.prepare('SELECT state FROM bot_wake_pending').get().state, 'consumed')
    assert.ok(db.listEvents({ kinds: ['channel/bot-reply'] }).length >= 1)
    assert.equal(JSON.stringify(db.listEvents({ limit: 500 })).includes('ADV-REASONING-SECRET'), false)

    // 没有 pending 时再次 assistant/message（即使形状正确）不重复写回。
    emit({ type: 'assistant/message', seq: 7, surfaceOp: 'append', data: { turn: 2, step: 1, message: { id: 'asst-extra', role: 'assistant', content: [{ type: 'text', text: '额外输出' }] } } })
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 2)

    // 文本提取只接受真实形状：未证明可见的裸 data.text / 旧兼容形状不再作为最终答复。
    const real = { type: 'assistant/message', seq: 8, surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'm-real', role: 'assistant', content: [{ type: 'text', text: '真实可见文本' }] } } }
    assert.equal(extractAssistantText(real), '真实可见文本')
    assert.equal(extractAssistantText({ data: { text: 'a' } }), '', '裸 data.text 兼容回退被拒绝')
    assert.equal(extractAssistantText({ data: { content: [{ type: 'text', text: 'b' }] } }), '', '无 type/seq/message 的旧形状被拒绝')
    assert.equal(extractAssistantText({ type: 'assistant/message', seq: 9, surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'm-r', role: 'assistant', content: [{ type: 'reasoning', text: 'SECRET-ONLY' }] } } }), '', 'reasoning 绝不作为文本返回')
    assert.equal(extractAssistantText({ data: {} }), '')
  } finally {
    resetWakeDispatcher()
    cleanup()
  }
})

test('IM 适配器契约：假适配器 inbound 入频道（绑定 Bot 成员可唤醒）、outbound 格式化发送', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'b1', displayName: '支付专家', capabilities: [cap()] })
    const invalid = validateIMAdapter({ name: 'x' })
    assert.equal(invalid.ok, false)

    const sent = []
    const adapter = {
      name: 'fakeim',
      parseInbound: async (payload) => ({
        externalChannelId: payload.chatId || 'ext-1', channelName: '外部群',
        senderId: payload.user, senderName: '张三', content: payload.text, mentions: payload.mentions || [],
      }),
      formatOutbound: (message) => ({ to: 'ext-1', text: message.content, sender: message.senderId }),
      sendOutbound: async (payload) => { sent.push(payload) },
    }
    assert.equal(validateIMAdapter(adapter).ok, true)
    const bridge = createIMBridge({
      adapter, chatService: plane.chat, members: [{ memberType: 'bot', memberId: 'b1' }],
    })
    assert.equal(bridge.adapter, 'fakeim')
    const res = await bridge.ingest({ chatId: 'ext-1', user: 'u1', text: '@支付专家 看下', mentions: ['b1'] })
    assert.equal(res.channel.purpose, 'im:fakeim:ext-1')
    assert.equal(res.message.senderType, 'human')
    assert.equal(res.message.senderId, 'im:fakeim:u1')
    assert.deepEqual(res.wakeTargets, ['b1'])
    assert.equal(plane.chat.listMembers(res.channel.id).some((m) => m.memberId === 'im:fakeim:u1'), true)
    // 同一外部频道再次入站不重复建频道
    const res2 = await bridge.ingest({ chatId: 'ext-1', user: 'u2', text: '第二条' })
    assert.equal(res2.channel.id, res.channel.id)
    const out = await bridge.sendOutbound(res.message)
    assert.equal(out.sent, true)
    assert.equal(sent.length, 1)
    assert.match(sent[0].text, /看下/)
  } finally { cleanup() }
})
