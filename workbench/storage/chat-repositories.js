// workbench/storage/chat-repositories.js
// ADR-0010 §3 + ADR-0016：Bot 频道 / 成员 / 消息 / 日程 / 投递（delivery/attempt/事件/候选/冻结/核对/提交）/ 发件箱仓储。
// 安全边界：候选表只接受已确认可见的 type:'text' 正文；这里不存 reasoning / tool 原始内容。

import { newId, nowIso, jsonText, parseJson } from '../host/util.js'
import { fail } from '../host/db.js'
import { BOT_WAKE_DELIVERY_DDL } from './wake-schema.js'
import { schedulePlanVersion } from '../domain/schedule.js'

function requireDb(db) {
  if (!db || !db.db || !db.projectId) throw fail('INVALID', 'chat 仓储需要已初始化的 ProjectDb')
  return db
}

const ensured = new WeakSet()
const PENDING_COLUMNS = [
  ['stage', 'TEXT'], ['attempt_id', 'TEXT'], ['attempt_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['outbound_message_id', 'TEXT'], ['binding_id', 'TEXT'], ['binding_generation', 'INTEGER'],
  ['session_row_id', 'TEXT'], ['review_reason', 'TEXT'], ['reply_message_id', 'TEXT'],
  ['updated_at', 'TEXT'], ['retryable', 'INTEGER NOT NULL DEFAULT 0'],
]
// T26：额外元数据通过 ensureChatSchema 幂等补列，避免修改 host/schema.js 的 DDL。
const MESSAGE_COLUMNS = [['linkage_json', 'TEXT']]
const SCHEDULE_COLUMNS = [
  ['plan_version', 'TEXT'], ['high_impact', 'INTEGER NOT NULL DEFAULT 0'],
  ['backlog_limit', 'INTEGER'], ['pause_reason', 'TEXT'],
]
// 显式联动的总预算/跳数账本（ADR-0016 §5）。只存不透明 ID、计数与调用链步骤，不存消息正文。
const LINKAGE_DDL = [
  `CREATE TABLE IF NOT EXISTS bot_wake_linkages (
    project_id TEXT NOT NULL,
    root_event_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    reasons_json TEXT NOT NULL DEFAULT '[]',
    max_hops INTEGER NOT NULL,
    max_budget INTEGER NOT NULL,
    current_hop INTEGER NOT NULL DEFAULT 0,
    used_budget INTEGER NOT NULL DEFAULT 0,
    steps_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    paused_at TEXT,
    PRIMARY KEY(project_id, root_event_id)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_wake_linkages_status ON bot_wake_linkages(project_id, status, updated_at DESC)`,
]

/** 幂等补齐：新表已在 host/schema.js 的 DDL 中；旧库的 bot_wake_pending 追加兼容列并按旧 state 回填 stage。 */
export function ensureChatSchema(db) {
  const raw = db && db.db ? db.db : db
  if (!raw || ensured.has(raw)) return
  raw.exec(BOT_WAKE_DELIVERY_DDL.join(';\n') + ';')
  const cols = new Set(raw.prepare('PRAGMA table_info(bot_wake_pending)').all().map((r) => String(r.name)))
  for (const [name, def] of PENDING_COLUMNS) {
    if (!cols.has(name)) raw.exec(`ALTER TABLE bot_wake_pending ADD COLUMN ${name} ${def}`)
  }
  raw.exec(`UPDATE bot_wake_pending SET stage = CASE state
      WHEN 'in_flight' THEN 'legacy_inflight' WHEN 'consumed' THEN 'replied'
      WHEN 'failed' THEN 'failed' WHEN 'review' THEN 'needs_review' ELSE 'queued' END
    WHERE stage IS NULL OR stage = ''`)
  raw.exec('UPDATE bot_wake_pending SET updated_at = COALESCE(updated_at, created_at) WHERE updated_at IS NULL')
  // T26：消息保留显式联动元数据；日程保留计划版本、影响级别、积压上限与暂停原因。
  const messageCols = new Set(raw.prepare('PRAGMA table_info(bot_messages)').all().map((r) => String(r.name)))
  for (const [name, def] of MESSAGE_COLUMNS) {
    if (!messageCols.has(name)) raw.exec(`ALTER TABLE bot_messages ADD COLUMN ${name} ${def}`)
  }
  const scheduleCols = new Set(raw.prepare('PRAGMA table_info(bot_schedules)').all().map((r) => String(r.name)))
  for (const [name, def] of SCHEDULE_COLUMNS) {
    if (!scheduleCols.has(name)) raw.exec(`ALTER TABLE bot_schedules ADD COLUMN ${name} ${def}`)
  }
  raw.exec('UPDATE bot_schedules SET backlog_limit = 100 WHERE backlog_limit IS NULL')
  raw.exec(LINKAGE_DDL.join(';\n') + ';')
  ensured.add(raw)
}

function attemptRow(r) {
  if (!r) return undefined
  return {
    id: r.id, projectId: r.project_id, deliveryId: r.delivery_id, attemptNo: Number(r.attempt_no),
    state: r.state, outboundMessageId: r.outbound_message_id, dshSessionId: r.dsh_session_id,
    botId: r.bot_id, channelId: r.channel_id, sourceMessageId: r.source_message_id,
    bindingId: r.binding_id || undefined, bindingGeneration: r.binding_generation === null || r.binding_generation === undefined ? undefined : Number(r.binding_generation),
    sessionRowId: r.session_row_id || undefined, turn: r.turn === null || r.turn === undefined ? undefined : Number(r.turn),
    step: r.step === null || r.step === undefined ? undefined : Number(r.step), error: r.error || undefined,
    createdAt: r.created_at, submittedAt: r.submitted_at || undefined, hostReceivedAt: r.host_received_at || undefined,
    claimedAt: r.claimed_at || undefined, endedAt: r.ended_at || undefined, updatedAt: r.updated_at,
  }
}

export function createChatRepositories(db) {
  requireDb(db)
  ensureChatSchema(db)
  const raw = db.db
  const pid = db.projectId

  const channels = {
    get(id) {
      const r = raw.prepare('SELECT * FROM bot_channels WHERE id=? AND project_id=?').get(id, pid)
      if (!r) return undefined
      return {
        id: r.id, projectId: r.project_id, kind: r.kind, name: r.name, purpose: r.purpose,
        status: r.status, createdBy: r.created_by || undefined, createdAt: r.created_at, updatedAt: r.updated_at,
      }
    },
    save(channel) {
      const at = channel.updatedAt || nowIso()
      raw.prepare(
        `INSERT INTO bot_channels(id,project_id,kind,name,purpose,status,created_by,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, purpose=excluded.purpose,
           status=excluded.status, updated_at=excluded.updated_at`
      ).run(channel.id, pid, channel.kind || 'group', channel.name, channel.purpose || '', channel.status || 'active',
        channel.createdBy || null, channel.createdAt || at, at)
      return channel
    },
    list() {
      return raw.prepare('SELECT id FROM bot_channels WHERE project_id=? ORDER BY updated_at DESC, created_at DESC').all(pid)
        .map((r) => channels.get(r.id))
    },
  }

  const members = {
    add(member) {
      raw.prepare(
        `INSERT INTO bot_channel_members(channel_id,project_id,member_type,member_id,role,joined_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(channel_id,member_type,member_id) DO UPDATE SET role=excluded.role`
      ).run(member.channelId, pid, member.memberType, member.memberId, member.role || 'member', member.joinedAt || nowIso())
      return { ...member, role: member.role || 'member' }
    },
    list(channelId) {
      return raw.prepare('SELECT * FROM bot_channel_members WHERE project_id=? AND channel_id=? ORDER BY joined_at ASC')
        .all(pid, channelId)
        .map((r) => ({ channelId: r.channel_id, projectId: r.project_id, memberType: r.member_type, memberId: r.member_id, role: r.role, joinedAt: r.joined_at }))
    },
    isMember(channelId, memberType, memberId) {
      return Boolean(raw.prepare('SELECT 1 FROM bot_channel_members WHERE project_id=? AND channel_id=? AND member_type=? AND member_id=?')
        .get(pid, channelId, memberType, memberId))
    },
  }

  const messages = {
    save(message) {
      raw.prepare(
        `INSERT INTO bot_messages(id,project_id,channel_id,sender_type,sender_id,content,mentions_json,reply_to,created_at,linkage_json)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).run(message.id, pid, message.channelId, message.senderType, message.senderId, message.content,
        jsonText(message.mentions || []), message.replyTo || null, message.createdAt || nowIso(),
        message.linkage && typeof message.linkage === 'object' ? jsonText(message.linkage) : null)
      return message
    },
    get(id) {
      const r = raw.prepare('SELECT * FROM bot_messages WHERE id=? AND project_id=?').get(id, pid)
      return r ? rowToMessage(r) : undefined
    },
    list(channelId, options = {}) {
      const limit = Math.max(1, Math.min(Number(options.limit) || 100, 200))
      const rows = options.before
        ? raw.prepare('SELECT * FROM bot_messages WHERE project_id=? AND channel_id=? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(pid, channelId, options.before, limit)
        : raw.prepare('SELECT * FROM bot_messages WHERE project_id=? AND channel_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(pid, channelId, limit)
      return rows.map(rowToMessage).reverse()
    },
    listThread(channelId, rootId) {
      const rows = raw.prepare(
        'SELECT * FROM bot_messages WHERE project_id=? AND channel_id=? AND (id=? OR reply_to=?) ORDER BY created_at ASC, rowid ASC'
      ).all(pid, channelId, rootId, rootId)
      return rows.map(rowToMessage)
    },
  }

  const wakePending = {
    /** 幂等入队（id 为确定性 deliveryId）；默认 queued，不触达宿主。 */
    add(item) {
      const id = item.id || newId('wp')
      const at = item.createdAt || nowIso()
      const info = raw.prepare(
        `INSERT OR IGNORE INTO bot_wake_pending(id,project_id,dsh_session_id,bot_id,channel_id,source_message_id,created_at,consumed_at,state,delivered_at,error,
           stage,attempt_id,attempt_count,outbound_message_id,binding_id,binding_generation,session_row_id,review_reason,reply_message_id,updated_at,retryable)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(id, pid, item.dshSessionId, item.botId, item.channelId, item.sourceMessageId, at, null,
        item.state || 'queued', item.deliveredAt || null, item.error || null,
        item.stage || (item.state === 'in_flight' ? 'submitted' : item.state === 'consumed' ? 'replied' : item.state === 'failed' ? 'failed' : 'queued'),
        item.attemptId || null, Number(item.attemptCount) || 0, item.outboundMessageId || null,
        item.bindingId || null, item.bindingGeneration === undefined ? null : item.bindingGeneration,
        item.sessionRowId || null, item.reviewReason || null, item.replyMessageId || null, at, item.retryable ? 1 : 0)
      return { ...item, id, created: Number(info.changes || 0) > 0 }
    },
    get(id) {
      const r = raw.prepare('SELECT * FROM bot_wake_pending WHERE project_id=? AND id=?').get(pid, id)
      return r ? rowToPending(r) : undefined
    },
    listAll() {
      return raw.prepare('SELECT * FROM bot_wake_pending WHERE project_id=? ORDER BY created_at ASC, rowid ASC').all(pid).map(rowToPending)
    },
    listBySource(channelId, sourceMessageId) {
      return raw.prepare('SELECT * FROM bot_wake_pending WHERE project_id=? AND channel_id=? AND source_message_id=? ORDER BY created_at ASC, rowid ASC').all(pid, channelId, sourceMessageId).map(rowToPending)
    },
    listForSession(dshSessionId) {
      return raw.prepare('SELECT * FROM bot_wake_pending WHERE project_id=? AND dsh_session_id=? ORDER BY created_at ASC, rowid ASC').all(pid, dshSessionId).map(rowToPending)
    },
    /** 旧语义：该会话当前唯一等待回复的投递。 */
    inFlight(dshSessionId) {
      const r = raw.prepare(
        "SELECT * FROM bot_wake_pending WHERE project_id=? AND dsh_session_id=? AND state='in_flight' AND consumed_at IS NULL ORDER BY created_at ASC, rowid ASC LIMIT 1"
      ).get(pid, dshSessionId)
      return r ? rowToPending(r) : undefined
    },
    listActive(dshSessionId) {
      return raw.prepare(
        "SELECT * FROM bot_wake_pending WHERE project_id=? AND dsh_session_id=? AND state='in_flight' AND consumed_at IS NULL ORDER BY created_at ASC, rowid ASC"
      ).all(pid, dshSessionId).map(rowToPending)
    },
    nextQueued(dshSessionId) {
      const r = raw.prepare(
        "SELECT * FROM bot_wake_pending WHERE project_id=? AND dsh_session_id=? AND state='queued' AND stage='queued' AND consumed_at IS NULL ORDER BY created_at ASC, rowid ASC LIMIT 1"
      ).get(pid, dshSessionId)
      return r ? rowToPending(r) : undefined
    },
    /** 条件领取一次尝试：只允许 queued，或明确失败且标记可重试的投递。 */
    claimAttempt(id, data) {
      const at = data.at || nowIso()
      const info = raw.prepare(
        `UPDATE bot_wake_pending SET state='in_flight', stage='attempting', attempt_id=?, attempt_count=attempt_count+1,
           outbound_message_id=?, binding_id=?, binding_generation=?, session_row_id=?, dsh_session_id=?, delivered_at=COALESCE(delivered_at, ?),
           error=NULL, retryable=0, updated_at=?
         WHERE id=? AND project_id=? AND consumed_at IS NULL AND reply_message_id IS NULL
           AND (state='queued' OR (state='failed' AND retryable=1))`
      ).run(data.attemptId, data.outboundMessageId, data.bindingId || null,
        data.bindingGeneration === undefined ? null : data.bindingGeneration, data.sessionRowId || null,
        data.dshSessionId, at, at, id, pid)
      return Number(info.changes || 0) > 0
    },
    markSubmitted(id, attemptId, at = nowIso()) {
      raw.prepare("UPDATE bot_wake_pending SET stage='submitted', updated_at=? WHERE id=? AND project_id=? AND attempt_id=? AND stage='attempting'").run(at, id, pid, attemptId)
      return { id }
    },
    markHostReceived(id, attemptId, at = nowIso()) {
      raw.prepare("UPDATE bot_wake_pending SET stage='host_received', updated_at=? WHERE id=? AND project_id=? AND attempt_id=? AND state='in_flight' AND stage IN ('attempting','submitted')").run(at, id, pid, attemptId)
      return { id }
    },
    markInTurn(id, attemptId, at = nowIso()) {
      raw.prepare("UPDATE bot_wake_pending SET state='in_flight', stage='in_turn', updated_at=? WHERE id=? AND project_id=? AND attempt_id=? AND consumed_at IS NULL AND reply_message_id IS NULL AND state IN ('in_flight','failed')").run(at, id, pid, attemptId)
      return { id }
    },
    markReview(id, reason, at = nowIso()) {
      const info = raw.prepare(
        `UPDATE bot_wake_pending SET state='review', stage='needs_review', review_reason=?, error=?, updated_at=?
         WHERE id=? AND project_id=? AND consumed_at IS NULL AND reply_message_id IS NULL AND state IN ('queued','in_flight','failed')`
      ).run(String(reason || 'unresolved').slice(0, 120), String(reason || 'unresolved').slice(0, 300), at, id, pid)
      return { id, changed: Number(info.changes || 0) > 0 }
    },
    /** 事务内条件消费：只有未消费、未回写且处于 in_flight/review 的投递能被提交。 */
    markReplyCommitted(id, replyMessageId, at = nowIso()) {
      const info = raw.prepare(
        `UPDATE bot_wake_pending SET state='consumed', stage='replied', reply_message_id=?, consumed_at=?, error=NULL, updated_at=?
         WHERE id=? AND project_id=? AND consumed_at IS NULL AND reply_message_id IS NULL AND state IN ('in_flight','review')`
      ).run(replyMessageId, at, at, id, pid)
      return Number(info.changes || 0) > 0
    },
    markFailed(id, reason, options = {}) {
      const at = options.at || nowIso()
      const info = raw.prepare(
        `UPDATE bot_wake_pending SET state='failed', stage='failed', consumed_at=NULL, error=?, retryable=?, updated_at=?
         WHERE id=? AND project_id=? AND consumed_at IS NULL AND reply_message_id IS NULL AND state IN ('queued','in_flight')`
      ).run(String(reason || '').slice(0, 300), options.retryable === true ? 1 : 0, at, id, pid)
      return { id, reason, changed: Number(info.changes || 0) > 0 }
    },
    /** 人工处置为非频道输出/放弃：终态关闭，不消费为已回复、不写频道。 */
    markClosed(id, stage, reason, at = nowIso()) {
      const info = raw.prepare(
        `UPDATE bot_wake_pending SET state='closed', stage=?, error=?, retryable=0, updated_at=?
         WHERE id=? AND project_id=? AND consumed_at IS NULL AND reply_message_id IS NULL AND state IN ('queued','in_flight','review','failed')`
      ).run(stage, String(reason || '').slice(0, 300), at, id, pid)
      return { id, changed: Number(info.changes || 0) > 0 }
    },
    markLegacyCancelled(id, reason, at = nowIso()) { return wakePending.markClosed(id, 'abandoned', reason, at) },
    /** 兼容旧读法：最新一条未消费（queued/in_flight/review）的记录。 */
    latestForSession(dshSessionId) {
      const r = raw.prepare(
        "SELECT * FROM bot_wake_pending WHERE project_id=? AND dsh_session_id=? AND consumed_at IS NULL AND state IN ('queued','in_flight','review') ORDER BY created_at DESC, rowid DESC LIMIT 1"
      ).get(pid, dshSessionId)
      return r ? rowToPending(r) : undefined
    },
    listUnconsumed(dshSessionId) {
      return raw.prepare(
        "SELECT * FROM bot_wake_pending WHERE project_id=? AND dsh_session_id=? AND consumed_at IS NULL AND state IN ('queued','in_flight','review') ORDER BY created_at DESC"
      ).all(pid, dshSessionId).map(rowToPending)
    },
  }

  const wakeAttempts = {
    create(input) {
      raw.prepare(
        `INSERT INTO bot_wake_attempts(id,project_id,delivery_id,attempt_no,state,outbound_message_id,dsh_session_id,bot_id,channel_id,source_message_id,
           binding_id,binding_generation,session_row_id,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(input.id, pid, input.deliveryId, input.attemptNo, input.state || 'prepared', input.outboundMessageId,
        input.dshSessionId, input.botId, input.channelId, input.sourceMessageId, input.bindingId || null,
        input.bindingGeneration === undefined ? null : input.bindingGeneration, input.sessionRowId || null,
        input.createdAt || nowIso(), input.updatedAt || input.createdAt || nowIso())
      return wakeAttempts.get(input.id)
    },
    get(id) {
      return attemptRow(raw.prepare('SELECT * FROM bot_wake_attempts WHERE project_id=? AND id=?').get(pid, id))
    },
    latestForDelivery(deliveryId) {
      return attemptRow(raw.prepare('SELECT * FROM bot_wake_attempts WHERE project_id=? AND delivery_id=? ORDER BY attempt_no DESC LIMIT 1').get(pid, deliveryId))
    },
    listForDelivery(deliveryId) {
      return raw.prepare('SELECT * FROM bot_wake_attempts WHERE project_id=? AND delivery_id=? ORDER BY attempt_no ASC').all(pid, deliveryId).map(attemptRow)
    },
    byOutboundId(dshSessionId, outboundMessageId) {
      return attemptRow(raw.prepare('SELECT * FROM bot_wake_attempts WHERE project_id=? AND dsh_session_id=? AND outbound_message_id=? ORDER BY attempt_no DESC LIMIT 1').get(pid, dshSessionId, outboundMessageId))
    },
    listForTurn(dshSessionId, turn) {
      return raw.prepare("SELECT * FROM bot_wake_attempts WHERE project_id=? AND dsh_session_id=? AND turn=? AND state IN ('in_turn','host_received','submitted','unknown','timeout') ORDER BY attempt_no ASC").all(pid, dshSessionId, turn).map(attemptRow)
    },
    listByState(states) {
      const list = Array.isArray(states) ? states : [states]
      if (list.length === 0) return []
      return raw.prepare('SELECT * FROM bot_wake_attempts WHERE project_id=? AND state IN (' + list.map(() => '?').join(',') + ') ORDER BY created_at ASC').all(pid, ...list).map(attemptRow)
    },
    update(id, fields = {}) {
      const map = { state: 'state', turn: 'turn', step: 'step', error: 'error', submittedAt: 'submitted_at', hostReceivedAt: 'host_received_at', claimedAt: 'claimed_at', endedAt: 'ended_at', updatedAt: 'updated_at' }
      const sets = []; const params = []
      for (const [k, col] of Object.entries(map)) { if (fields[k] !== undefined) { sets.push(col + '=?'); params.push(fields[k]) } }
      sets.push('updated_at=?'); params.push(fields.updatedAt || nowIso())
      params.push(id, pid)
      raw.prepare('UPDATE bot_wake_attempts SET ' + sets.join(', ') + ' WHERE id=? AND project_id=?').run(...params)
      return wakeAttempts.get(id)
    },
  }

  const wakeEvents = {
    /** 入站事件去重：返回 created=false 即重复事件，不再产生任何副作用。 */
    insertOnce(input) {
      const id = input.id || newId('wie')
      const info = raw.prepare(
        `INSERT OR IGNORE INTO bot_wake_inbound_events(id,project_id,dsh_session_id,event_type,event_seq,turn,step,message_id,dedupe_key,outcome,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ).run(id, pid, input.dshSessionId, input.eventType, input.eventSeq ?? null, input.turn ?? null, input.step ?? null,
        input.messageId || null, input.dedupeKey, input.outcome || null, input.at || nowIso())
      return { id, created: Number(info.changes || 0) > 0 }
    },
    setOutcome(id, outcome) {
      raw.prepare('UPDATE bot_wake_inbound_events SET outcome=? WHERE project_id=? AND id=?').run(String(outcome || '').slice(0, 120), pid, id)
    },
    listForTurn(dshSessionId, turn) {
      return raw.prepare('SELECT * FROM bot_wake_inbound_events WHERE project_id=? AND dsh_session_id=? AND turn=? ORDER BY event_seq ASC').all(pid, dshSessionId, turn)
    },
    /** 安全标记：某 turn 是否留有指定的异常结果。只用元数据，不保存未知事件正文。 */
    hasOutcome(dshSessionId, turn, outcome) {
      return Boolean(raw.prepare('SELECT 1 AS found FROM bot_wake_inbound_events WHERE project_id=? AND dsh_session_id=? AND turn=? AND outcome=? LIMIT 1').get(pid, dshSessionId, turn, outcome))
    },
  }

  const wakeTurns = {
    get(dshSessionId, turn) {
      const r = raw.prepare('SELECT * FROM bot_wake_turns WHERE project_id=? AND dsh_session_id=? AND turn=?').get(pid, dshSessionId, turn)
      return r ? { projectId: r.project_id, dshSessionId: r.dsh_session_id, turn: Number(r.turn), status: r.status, endReason: r.end_reason || null, startedSeq: r.started_seq, endedSeq: r.ended_seq, competing: Boolean(r.competing), startedAt: r.started_at, endedAt: r.ended_at || undefined, updatedAt: r.updated_at } : undefined
    },
    openTurn(dshSessionId) {
      const r = raw.prepare("SELECT * FROM bot_wake_turns WHERE project_id=? AND dsh_session_id=? AND status='open' ORDER BY started_seq DESC, started_at DESC LIMIT 1").get(pid, dshSessionId)
      if (!r) return undefined
      return { projectId: r.project_id, dshSessionId: r.dsh_session_id, turn: Number(r.turn), status: r.status, endReason: r.end_reason || null, startedSeq: r.started_seq, endedSeq: r.ended_seq, competing: Boolean(r.competing), startedAt: r.started_at, endedAt: r.ended_at || undefined, updatedAt: r.updated_at }
    },
    ensureOpen(dshSessionId, turn, seq, at = nowIso()) {
      const existing = wakeTurns.get(dshSessionId, turn)
      if (!existing) {
        raw.prepare("INSERT INTO bot_wake_turns(project_id,dsh_session_id,turn,status,started_seq,started_at,updated_at) VALUES (?,?,?,'open',?,?,?)").run(pid, dshSessionId, turn, seq ?? null, at, at)
      } else if (existing.status === 'open' && existing.startedSeq === null && seq !== undefined) {
        raw.prepare('UPDATE bot_wake_turns SET started_seq=?, updated_at=? WHERE project_id=? AND dsh_session_id=? AND turn=?').run(seq, at, pid, dshSessionId, turn)
      }
      return wakeTurns.get(dshSessionId, turn)
    },
    end(dshSessionId, turn, seq, reason, status = 'ended', at = nowIso()) {
      const existing = wakeTurns.get(dshSessionId, turn)
      if (existing && existing.status !== 'open') return { conflict: true, turn: existing }
      if (!existing) {
        raw.prepare('INSERT INTO bot_wake_turns(project_id,dsh_session_id,turn,status,end_reason,ended_seq,started_at,ended_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(pid, dshSessionId, turn, status, reason ?? null, seq ?? null, at, at, at)
      } else {
        raw.prepare('UPDATE bot_wake_turns SET status=?, end_reason=?, ended_seq=?, ended_at=?, updated_at=? WHERE project_id=? AND dsh_session_id=? AND turn=?').run(status, reason ?? null, seq ?? null, at, at, pid, dshSessionId, turn)
      }
      return { turn: wakeTurns.get(dshSessionId, turn) }
    },
    markCompeting(dshSessionId, turn, at = nowIso()) {
      raw.prepare('UPDATE bot_wake_turns SET competing=1, updated_at=? WHERE project_id=? AND dsh_session_id=? AND turn=?').run(at, pid, dshSessionId, turn)
    },
    listOpen(dshSessionId) {
      return raw.prepare("SELECT * FROM bot_wake_turns WHERE project_id=? AND dsh_session_id=? AND status='open'").all(pid, dshSessionId)
    },
  }

  const wakeInputs = {
    add(input) {
      const id = input.id || newId('wii')
      const info = raw.prepare(
        `INSERT OR IGNORE INTO bot_wake_turn_inputs(id,project_id,dsh_session_id,turn,seq,message_id,source_kind,source_form,is_ours,delivery_id,dedupe_key,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(id, pid, input.dshSessionId, input.turn, input.seq ?? null, input.messageId || null, input.sourceKind || null,
        input.sourceForm || null, input.isOurs ? 1 : 0, input.deliveryId || null, input.dedupeKey, input.at || nowIso())
      return { id, created: Number(info.changes || 0) > 0 }
    },
    listForTurn(dshSessionId, turn) {
      return raw.prepare('SELECT * FROM bot_wake_turn_inputs WHERE project_id=? AND dsh_session_id=? AND turn=? ORDER BY seq ASC, rowid ASC').all(pid, dshSessionId, turn).map(inputRow)
    },
  }

  const wakeCandidates = {
    add(input) {
      const id = input.id || newId('wca')
      const info = raw.prepare(
        `INSERT OR IGNORE INTO bot_wake_candidates(id,project_id,dsh_session_id,turn,step,event_seq,message_id,delivery_id,visible_text,eligible,ineligible_reason,
           has_tool_call,has_unknown_block,has_reasoning,interrupted,dedupe_key,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(id, pid, input.dshSessionId, input.turn, input.step, input.eventSeq, input.messageId || null, input.deliveryId || null,
        String(input.visibleText || ''), input.eligible ? 1 : 0, input.ineligibleReason || null,
        input.hasToolCall ? 1 : 0, input.hasUnknownBlock ? 1 : 0, input.hasReasoning ? 1 : 0, input.interrupted ? 1 : 0,
        input.dedupeKey, input.at || nowIso())
      return { id, created: Number(info.changes || 0) > 0 }
    },
    listForTurn(dshSessionId, turn) {
      return raw.prepare('SELECT * FROM bot_wake_candidates WHERE project_id=? AND dsh_session_id=? AND turn=? ORDER BY step ASC, event_seq ASC').all(pid, dshSessionId, turn).map(candidateRow)
    },
    listForDelivery(deliveryId) {
      return raw.prepare('SELECT * FROM bot_wake_candidates WHERE project_id=? AND delivery_id=? ORDER BY turn ASC, step ASC, event_seq ASC').all(pid, deliveryId).map(candidateRow)
    },
    /** 已知私聊/直接对话混入该 turn：立刻清空已暂存的频道候选正文，只留不可回写的元数据。 */
    purgeVisibleForTurn(dshSessionId, turn, reason = 'direct_chat_mixed') {
      const info = raw.prepare("UPDATE bot_wake_candidates SET visible_text='', eligible=0, ineligible_reason=? WHERE project_id=? AND dsh_session_id=? AND turn=? AND (visible_text<>'' OR eligible<>0)").run(reason, pid, dshSessionId, turn)
      return { purged: Number(info.changes || 0) }
    },
    /** 目标频道已归档/原消息失效：清空该投递暂存的频道可见候选，不再允许人工确认写入。 */
    purgeVisibleForDelivery(deliveryId, reason = 'channel_archived') {
      const info = raw.prepare("UPDATE bot_wake_candidates SET visible_text='', eligible=0, ineligible_reason=? WHERE project_id=? AND delivery_id=? AND (visible_text<>'' OR eligible<>0)").run(reason, pid, deliveryId)
      return { purged: Number(info.changes || 0) }
    },
  }

  const wakeFreezes = {
    active(dshSessionId) {
      const r = raw.prepare("SELECT * FROM bot_wake_freezes WHERE project_id=? AND dsh_session_id=? AND status='active'").get(pid, dshSessionId)
      return r ? freezeRow(r) : undefined
    },
    get(id) {
      const r = raw.prepare('SELECT * FROM bot_wake_freezes WHERE project_id=? AND id=?').get(pid, id)
      return r ? freezeRow(r) : undefined
    },
    list(status) {
      const rows = status
        ? raw.prepare('SELECT * FROM bot_wake_freezes WHERE project_id=? AND status=? ORDER BY created_at ASC').all(pid, status)
        : raw.prepare('SELECT * FROM bot_wake_freezes WHERE project_id=? ORDER BY created_at ASC').all(pid)
      return rows.map(freezeRow)
    },
    /** 幂等冻结：同一物理会话同时只有一条 active 冻结；不因换代生成第二条。 */
    freeze(input) {
      const existing = wakeFreezes.active(input.dshSessionId)
      if (existing) return existing
      const id = input.id || newId('wfr')
      const at = input.at || nowIso()
      raw.prepare(
        `INSERT OR IGNORE INTO bot_wake_freezes(id,project_id,dsh_session_id,bot_id,binding_generation,session_row_id,delivery_id,reason,status,details_json,created_at)
         VALUES (?,?,?,?,?,?,?,?,'active',?,?)`
      ).run(id, pid, input.dshSessionId, input.botId || null, input.bindingGeneration === undefined ? null : input.bindingGeneration,
        input.sessionRowId || null, input.deliveryId || null, input.reason, jsonText(input.details || {}), at)
      return wakeFreezes.active(input.dshSessionId)
    },
    release(id, input = {}) {
      const at = input.at || nowIso()
      const info = raw.prepare("UPDATE bot_wake_freezes SET status='released', released_at=?, released_by=?, release_reason=? WHERE id=? AND project_id=? AND status='active'").run(at, input.operator || 'unknown', String(input.reason || '').slice(0, 500), id, pid)
      return { id, changed: Number(info.changes || 0) > 0, freeze: wakeFreezes.get(id) }
    },
  }

  const wakeReviews = {
    create(input) {
      const id = input.id || newId('wrv')
      const at = input.at || nowIso()
      raw.prepare(
        `INSERT OR IGNORE INTO bot_wake_reviews(id,project_id,delivery_id,attempt_id,dsh_session_id,bot_id,channel_id,source_message_id,reason,status,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,'open',?)`
      ).run(id, pid, input.deliveryId, input.attemptId || null, input.dshSessionId || null, input.botId || null,
        input.channelId || null, input.sourceMessageId || null, input.reason, at)
      return wakeReviews.getByDelivery(input.deliveryId)
    },
    get(id) {
      const r = raw.prepare('SELECT * FROM bot_wake_reviews WHERE project_id=? AND id=?').get(pid, id)
      return r ? reviewRow(r) : undefined
    },
    getByDelivery(deliveryId) {
      const r = raw.prepare('SELECT * FROM bot_wake_reviews WHERE project_id=? AND delivery_id=?').get(pid, deliveryId)
      return r ? reviewRow(r) : undefined
    },
    list(status) {
      const rows = status
        ? raw.prepare('SELECT * FROM bot_wake_reviews WHERE project_id=? AND status=? ORDER BY created_at ASC').all(pid, status)
        : raw.prepare('SELECT * FROM bot_wake_reviews WHERE project_id=? ORDER BY created_at ASC').all(pid)
      return rows.map(reviewRow)
    },
    listOpenForSession(dshSessionId) {
      return raw.prepare("SELECT * FROM bot_wake_reviews WHERE project_id=? AND dsh_session_id=? AND status='open' ORDER BY created_at ASC").all(pid, dshSessionId).map(reviewRow)
    },
    resolve(id, input) {
      const at = input.at || nowIso()
      const info = raw.prepare("UPDATE bot_wake_reviews SET status='resolved', resolution=?, operator=?, resolution_reason=?, resolved_at=? WHERE id=? AND project_id=? AND status='open'").run(input.resolution, input.operator, String(input.reason || '').slice(0, 500), at, id, pid)
      return { id, changed: Number(info.changes || 0) > 0, review: wakeReviews.get(id) }
    },
  }

  const wakeCommits = {
    create(input) {
      const id = input.id || newId('wcm')
      raw.prepare(
        `INSERT INTO bot_wake_commits(id,project_id,delivery_id,attempt_id,review_id,channel_id,source_message_id,reply_message_id,turn,step,inbound_message_id,event_seq,operator,reason,committed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(id, pid, input.deliveryId, input.attemptId || null, input.reviewId || null, input.channelId, input.sourceMessageId,
        input.replyMessageId, input.turn ?? null, input.step ?? null, input.inboundMessageId || null, input.eventSeq ?? null,
        input.operator || null, input.reason || null, input.at || nowIso())
      return wakeCommits.getByDelivery(input.deliveryId)
    },
    getByDelivery(deliveryId) {
      const r = raw.prepare('SELECT * FROM bot_wake_commits WHERE project_id=? AND delivery_id=?').get(pid, deliveryId)
      return r ? { id: r.id, deliveryId: r.delivery_id, attemptId: r.attempt_id || undefined, reviewId: r.review_id || undefined, channelId: r.channel_id, sourceMessageId: r.source_message_id, replyMessageId: r.reply_message_id, turn: r.turn ?? undefined, step: r.step ?? undefined, inboundMessageId: r.inbound_message_id || undefined, eventSeq: r.event_seq ?? undefined, operator: r.operator || undefined, reason: r.reason || undefined, committedAt: r.committed_at } : undefined
    },
    getByReply(replyMessageId) {
      const r = raw.prepare('SELECT * FROM bot_wake_commits WHERE project_id=? AND reply_message_id=?').get(pid, replyMessageId)
      return r ? { id: r.id, deliveryId: r.delivery_id, replyMessageId: r.reply_message_id } : undefined
    },
  }

  const outbox = {
    add(item) {
      const id = item.id || newId('obx')
      const info = raw.prepare(
        `INSERT OR IGNORE INTO bot_outbox(id,project_id,dedupe_key,kind,payload_json,state,attempts,created_at)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run(id, pid, item.dedupeKey, item.kind, jsonText(item.payload || {}), item.state || 'pending', 0, item.createdAt || nowIso())
      return { id, created: Number(info.changes || 0) > 0, dedupeKey: item.dedupeKey }
    },
    listPending(limit = 20) {
      return raw.prepare(
        "SELECT * FROM bot_outbox WHERE project_id=? AND state='pending' ORDER BY created_at ASC, rowid ASC LIMIT ?"
      ).all(pid, Math.max(1, Math.min(Number(limit) || 20, 100))).map(outboxRow)
    },
    listDispatchable(limit = 20) {
      return raw.prepare(
        "SELECT * FROM bot_outbox WHERE project_id=? AND state IN ('pending','partial','failed','review') ORDER BY created_at ASC, rowid ASC LIMIT ?"
      ).all(pid, Math.max(1, Math.min(Number(limit) || 20, 100))).map(outboxRow)
    },
    markSent(id, at = nowIso()) {
      raw.prepare("UPDATE bot_outbox SET state='sent', sent_at=?, attempts=attempts+1 WHERE id=? AND project_id=?").run(at, id, pid)
      return { id, sentAt: at }
    },
    markFailed(id, error) {
      raw.prepare("UPDATE bot_outbox SET state='failed', last_error=?, attempts=attempts+1 WHERE id=? AND project_id=?").run(String(error || '').slice(0, 300), id, pid)
      return { id, error }
    },
    setState(id, input = {}) {
      const at = input.at || nowIso()
      const sets = ['state=?']; const params = [input.state]
      if (input.state === 'sent') { sets.push('sent_at=COALESCE(sent_at, ?)'); params.push(at) }
      if (input.error !== undefined) { sets.push('last_error=?'); params.push(input.error === null ? null : String(input.error).slice(0, 300)) }
      if (input.incrementAttempts) sets.push('attempts=attempts+?')
      params.push(id, pid)
      raw.prepare('UPDATE bot_outbox SET ' + sets.join(', ') + ' WHERE id=? AND project_id=?').run(...(input.incrementAttempts ? [...params.slice(0, params.length - 2), Number(input.incrementAttempts), id, pid] : params))
      return outbox.get(id)
    },
    get(id) {
      const r = raw.prepare('SELECT * FROM bot_outbox WHERE project_id=? AND id=?').get(pid, id)
      return r ? outboxRow(r) : undefined
    },
    getByDedupe(dedupeKey) {
      const r = raw.prepare('SELECT * FROM bot_outbox WHERE project_id=? AND dedupe_key=?').get(pid, dedupeKey)
      return r ? outboxRow(r) : undefined
    },
  }

  const outboxTargets = {
    add(input) {
      const at = input.at || nowIso()
      raw.prepare(
        `INSERT OR IGNORE INTO bot_wake_outbox_targets(outbox_id,project_id,bot_id,delivery_id,channel_id,source_message_id,state,attempts,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      ).run(input.outboxId, pid, input.botId, input.deliveryId, input.channelId, input.sourceMessageId, input.state || 'queued', 0, at)
      return outboxTargets.get(input.outboxId, input.botId)
    },
    ensure(input) { return outboxTargets.add(input) },
    get(outboxId, botId) {
      const r = raw.prepare('SELECT * FROM bot_wake_outbox_targets WHERE project_id=? AND outbox_id=? AND bot_id=?').get(pid, outboxId, botId)
      return r ? targetRow(r) : undefined
    },
    listForOutbox(outboxId) {
      return raw.prepare('SELECT * FROM bot_wake_outbox_targets WHERE project_id=? AND outbox_id=? ORDER BY rowid ASC').all(pid, outboxId).map(targetRow)
    },
    listAll() {
      return raw.prepare('SELECT * FROM bot_wake_outbox_targets WHERE project_id=? ORDER BY rowid ASC').all(pid).map(targetRow)
    },
    setState(outboxId, botId, input = {}) {
      const at = input.at || nowIso()
      const sets = ['state=?', 'updated_at=?']; const params = [input.state, at]
      if (input.error !== undefined) { sets.push('last_error=?'); params.push(input.error === null ? null : String(input.error).slice(0, 300)) }
      if (input.incrementAttempts) { sets.push('attempts=attempts+?'); params.push(Number(input.incrementAttempts)) }
      params.push(outboxId, botId, pid)
      raw.prepare('UPDATE bot_wake_outbox_targets SET ' + sets.join(', ') + ' WHERE outbox_id=? AND bot_id=? AND project_id=?').run(...params)
      return outboxTargets.get(outboxId, botId)
    },
  }

  const reads = {
    mark(input) {
      const at = input.at || nowIso()
      raw.prepare(
        `INSERT INTO bot_channel_reads(channel_id,project_id,member_type,member_id,last_read_at,last_read_message_id)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(channel_id,member_type,member_id) DO UPDATE SET last_read_at=excluded.last_read_at, last_read_message_id=excluded.last_read_message_id`
      ).run(input.channelId, pid, input.memberType, input.memberId, at, input.messageId || null)
      return { channelId: input.channelId, memberType: input.memberType, memberId: input.memberId, lastReadAt: at, lastReadMessageId: input.messageId || undefined }
    },
    get(channelId, memberType, memberId) {
      const r = raw.prepare('SELECT * FROM bot_channel_reads WHERE project_id=? AND channel_id=? AND member_type=? AND member_id=?').get(pid, channelId, memberType, memberId)
      return r ? rowToRead(r) : undefined
    },
    list(channelId) {
      return raw.prepare('SELECT * FROM bot_channel_reads WHERE project_id=? AND channel_id=? ORDER BY last_read_at DESC').all(pid, channelId).map(rowToRead)
    },
  }

  const schedules = {
    get(id) {
      const r = raw.prepare('SELECT * FROM bot_schedules WHERE id=? AND project_id=?').get(id, pid)
      return r ? rowToSchedule(r) : undefined
    },
    save(schedule) {
      const at = schedule.updatedAt || nowIso()
      const planVersion = schedulePlanVersion(schedule)
      schedule.planVersion = planVersion
      raw.prepare(
        `INSERT INTO bot_schedules(id,project_id,name,channel_id,bot_id,prompt,kind,cron_expr,run_at,timezone,status,next_run_at,last_run_at,created_by,created_at,updated_at,plan_version,high_impact,backlog_limit,pause_reason)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, channel_id=excluded.channel_id, bot_id=excluded.bot_id,
           prompt=excluded.prompt, kind=excluded.kind, cron_expr=excluded.cron_expr, run_at=excluded.run_at,
           timezone=excluded.timezone, status=excluded.status, next_run_at=excluded.next_run_at,
           last_run_at=excluded.last_run_at, updated_at=excluded.updated_at, plan_version=excluded.plan_version,
           high_impact=excluded.high_impact, backlog_limit=excluded.backlog_limit, pause_reason=excluded.pause_reason`
      ).run(schedule.id, pid, schedule.name, schedule.channelId || null, schedule.botId, schedule.prompt,
        schedule.kind || 'once', schedule.cron || null, schedule.runAt || null, schedule.timezone || 'UTC',
        schedule.status || 'active', schedule.nextRunAt || null, schedule.lastRunAt || null,
        schedule.createdBy || null, schedule.createdAt || at, at, planVersion, schedule.highImpact === true ? 1 : 0,
        Number.isFinite(Number(schedule.backlogLimit)) ? Number(schedule.backlogLimit) : 100, schedule.pauseReason || null)
      return schedule
    },
    list() {
      return raw.prepare('SELECT * FROM bot_schedules WHERE project_id=? ORDER BY updated_at DESC, created_at DESC').all(pid).map(rowToSchedule)
    },
    due(now, limit = 20) {
      const rows = raw.prepare(
        "SELECT * FROM bot_schedules WHERE project_id=? AND status='active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT ?"
      ).all(pid, String(now), Math.max(1, Math.min(Number(limit) || 20, 100)))
      return rows.map(rowToSchedule)
    },
  }

  const scheduleRuns = {
    insertOnce(run) {
      const id = run.id || newId('srun')
      const info = raw.prepare(
        `INSERT OR IGNORE INTO bot_schedule_runs(id,project_id,schedule_id,due_at,fired_at,message_id,status)
         VALUES (?,?,?,?,?,?,?)`
      ).run(id, pid, run.scheduleId, run.dueAt, run.firedAt || nowIso(), run.messageId || null, run.status || 'fired')
      return { id, created: Number(info.changes || 0) > 0 }
    },
    setMessage(runId, messageId) {
      raw.prepare('UPDATE bot_schedule_runs SET message_id=? WHERE id=? AND project_id=?').run(messageId || null, runId, pid)
      return { id: runId, messageId }
    },
    list(scheduleId) {
      return raw.prepare('SELECT * FROM bot_schedule_runs WHERE project_id=? AND schedule_id=? ORDER BY due_at DESC').all(pid, scheduleId)
        .map((r) => ({ id: r.id, projectId: r.project_id, scheduleId: r.schedule_id, dueAt: r.due_at, firedAt: r.fired_at, messageId: r.message_id || undefined, status: r.status }))
    },
  }

  const wakeLinkages = {
    get(rootEventId) {
      const r = raw.prepare('SELECT * FROM bot_wake_linkages WHERE project_id=? AND root_event_id=?').get(pid, String(rootEventId))
      return r ? linkageRow(r) : undefined
    },
    list(status) {
      const rows = status
        ? raw.prepare('SELECT * FROM bot_wake_linkages WHERE project_id=? AND status=? ORDER BY updated_at DESC').all(pid, String(status))
        : raw.prepare('SELECT * FROM bot_wake_linkages WHERE project_id=? ORDER BY updated_at DESC').all(pid)
      return rows.map(linkageRow)
    },
    save(link) {
      raw.prepare(
        `INSERT INTO bot_wake_linkages(project_id,root_event_id,status,reasons_json,max_hops,max_budget,current_hop,used_budget,steps_json,created_at,updated_at,paused_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(project_id,root_event_id) DO UPDATE SET status=excluded.status, reasons_json=excluded.reasons_json,
           max_hops=excluded.max_hops, max_budget=excluded.max_budget, current_hop=excluded.current_hop,
           used_budget=excluded.used_budget, steps_json=excluded.steps_json, updated_at=excluded.updated_at,
           paused_at=excluded.paused_at`
      ).run(pid, link.rootEventId, link.status || 'active', jsonText(link.reasons || []), Number(link.maxHops),
        Number(link.maxBudget), Number(link.currentHop || 0), Number(link.usedBudget || 0), jsonText(link.steps || []),
        link.createdAt || nowIso(), link.updatedAt || nowIso(), link.pausedAt || null)
      return wakeLinkages.get(link.rootEventId)
    },
  }

  return {
    channels, members, messages, wakePending, wakeAttempts, wakeEvents, wakeTurns, wakeInputs,
    wakeCandidates, wakeFreezes, wakeReviews, wakeCommits, outbox, outboxTargets, reads, schedules, scheduleRuns, wakeLinkages,
  }
}

function rowToPending(r) {
  return {
    id: r.id, projectId: r.project_id, dshSessionId: r.dsh_session_id, botId: r.bot_id,
    channelId: r.channel_id, sourceMessageId: r.source_message_id, createdAt: r.created_at,
    consumedAt: r.consumed_at || undefined, state: r.state || 'queued', stage: r.stage || 'queued',
    deliveredAt: r.delivered_at || undefined, error: r.error || undefined,
    attemptId: r.attempt_id || undefined, attemptCount: Number(r.attempt_count || 0),
    outboundMessageId: r.outbound_message_id || undefined, bindingId: r.binding_id || undefined,
    bindingGeneration: r.binding_generation === null || r.binding_generation === undefined ? undefined : Number(r.binding_generation),
    sessionRowId: r.session_row_id || undefined, reviewReason: r.review_reason || undefined,
    replyMessageId: r.reply_message_id || undefined, updatedAt: r.updated_at || r.created_at,
    retryable: Boolean(r.retryable),
  }
}

function inputRow(r) {
  return { id: r.id, dshSessionId: r.dsh_session_id, turn: Number(r.turn), seq: r.seq, messageId: r.message_id || undefined, sourceKind: r.source_kind || undefined, sourceForm: r.source_form || undefined, isOurs: Boolean(r.is_ours), deliveryId: r.delivery_id || undefined, dedupeKey: r.dedupe_key, createdAt: r.created_at }
}

function candidateRow(r) {
  return { id: r.id, dshSessionId: r.dsh_session_id, turn: Number(r.turn), step: Number(r.step), eventSeq: Number(r.event_seq), messageId: r.message_id || undefined, deliveryId: r.delivery_id || undefined, visibleText: r.visible_text || '', eligible: Boolean(r.eligible), ineligibleReason: r.ineligible_reason || undefined, hasToolCall: Boolean(r.has_tool_call), hasUnknownBlock: Boolean(r.has_unknown_block), hasReasoning: Boolean(r.has_reasoning), interrupted: Boolean(r.interrupted), dedupeKey: r.dedupe_key, createdAt: r.created_at }
}

function freezeRow(r) {
  return { id: r.id, projectId: r.project_id, dshSessionId: r.dsh_session_id, botId: r.bot_id || undefined, bindingGeneration: r.binding_generation ?? undefined, sessionRowId: r.session_row_id || undefined, deliveryId: r.delivery_id || undefined, reason: r.reason, status: r.status, details: parseJson(r.details_json, {}), createdAt: r.created_at, releasedAt: r.released_at || undefined, releasedBy: r.released_by || undefined, releaseReason: r.release_reason || undefined }
}

function reviewRow(r) {
  return { id: r.id, projectId: r.project_id, deliveryId: r.delivery_id, attemptId: r.attempt_id || undefined, dshSessionId: r.dsh_session_id || undefined, botId: r.bot_id || undefined, channelId: r.channel_id || undefined, sourceMessageId: r.source_message_id || undefined, reason: r.reason, status: r.status, resolution: r.resolution || undefined, operator: r.operator || undefined, resolutionReason: r.resolution_reason || undefined, resolvedAt: r.resolved_at || undefined, createdAt: r.created_at }
}

function outboxRow(r) {
  return { id: r.id, projectId: r.project_id, dedupeKey: r.dedupe_key, kind: r.kind, payload: parseJson(r.payload_json, {}), state: r.state, attempts: Number(r.attempts || 0), createdAt: r.created_at, sentAt: r.sent_at || undefined, lastError: r.last_error || undefined }
}

function targetRow(r) {
  return { outboxId: r.outbox_id, projectId: r.project_id, botId: r.bot_id, deliveryId: r.delivery_id, channelId: r.channel_id, sourceMessageId: r.source_message_id, state: r.state, attempts: Number(r.attempts || 0), lastError: r.last_error || undefined, updatedAt: r.updated_at }
}

function rowToRead(r) {
  return {
    channelId: r.channel_id, projectId: r.project_id, memberType: r.member_type, memberId: r.member_id,
    lastReadAt: r.last_read_at, lastReadMessageId: r.last_read_message_id || undefined,
  }
}

function rowToMessage(r) {
  const linkage = r.linkage_json ? parseJson(r.linkage_json, null) : null
  return {
    id: r.id, projectId: r.project_id, channelId: r.channel_id,
    senderType: r.sender_type, senderId: r.sender_id, content: r.content,
    mentions: parseJson(r.mentions_json, []), replyTo: r.reply_to || undefined, createdAt: r.created_at,
    ...(linkage && typeof linkage === 'object' ? { linkage } : {}),
  }
}

function rowToSchedule(r) {
  const schedule = {
    id: r.id, projectId: r.project_id, name: r.name, channelId: r.channel_id || undefined,
    botId: r.bot_id, prompt: r.prompt, kind: r.kind, cron: r.cron_expr || undefined,
    runAt: r.run_at || undefined, timezone: r.timezone || 'UTC', status: r.status,
    nextRunAt: r.next_run_at || undefined, lastRunAt: r.last_run_at || undefined,
    highImpact: Boolean(r.high_impact), backlogLimit: Number.isFinite(Number(r.backlog_limit)) ? Number(r.backlog_limit) : 100,
    pauseReason: r.pause_reason || undefined,
    createdBy: r.created_by || undefined, createdAt: r.created_at, updatedAt: r.updated_at,
  }
  // 始终由计划字段重算版本：旧写入方/直接 SQL 留下的 plan_version 列不能盖过真实计划内容。
  schedule.planVersion = schedulePlanVersion(schedule)
  return schedule
}

function linkageRow(r) {
  return {
    projectId: r.project_id, rootEventId: r.root_event_id, status: r.status,
    reasons: parseJson(r.reasons_json, []), maxHops: Number(r.max_hops), maxBudget: Number(r.max_budget),
    currentHop: Number(r.current_hop), usedBudget: Number(r.used_budget), steps: parseJson(r.steps_json, []),
    createdAt: r.created_at, updatedAt: r.updated_at, pausedAt: r.paused_at || undefined,
  }
}
