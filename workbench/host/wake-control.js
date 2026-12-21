// workbench/host/wake-control.js
// ADR-0016 / T02·T24·T25：唤醒自动化运行态、隔离区/人工核对用例、事务内唯一提交、发件箱聚合。
// 安全契约：默认 off（不投递、不回写、不消费、不补发）；只有显式 safe 运行态才进入安全自动化。
// 人工核对只能使用“成功 turn/end + 唯一最终步可见正文”，绝不把中间步、reasoning、tool 内容变成最终回复。

import { newId, nowIso, parseJson } from './util.js'
import { finalizeWakeCapacity } from './capacity-bridge.js'
import { fail } from './db.js'
import { createChatRepositories } from '../storage/chat-repositories.js'
import { getActiveBindingForBot, findBotMainSessionRow } from './bot-membership.js'
import { WAKE_MODES, evaluateFinalReply, deliveryIdFor, hasDirectUserInput, UNRECOGNIZED_ASSISTANT_EVENT } from '../application/wake-correlation.js'

const runtimesByDb = new WeakMap()
let activeRuntime = null

export function setActiveWakeRuntime(runtime) { activeRuntime = runtime || null }
export function setWakeRuntimeForDb(db, runtime) { if (db) runtimesByDb.set(db, runtime) }
export function runtimeOf(db) { return (db && runtimesByDb.get(db)) || activeRuntime }
export function clearWakeRuntimes() { activeRuntime = null }
export function isWakeAutomationEnabled(db) { const rt = runtimeOf(db); return Boolean(rt && rt.mode === WAKE_MODES.SAFE) }
export function currentWakeRuntime() { return activeRuntime }

/** 只认显式安全配置；旧行为没有恢复开关。 */
export function resolveWakeMode(options = {}) {
  const explicit = options.mode || options.wakeMode || options.automation || options.autoDelivery
  if (explicit === 'off' || explicit === false || explicit === 'disabled') return WAKE_MODES.OFF
  if (explicit === 'safe' || explicit === 'safe-automation' || explicit === true) return WAKE_MODES.SAFE
  if (process.env.DSH_WORKBENCH_WAKE_MODE === 'safe') return WAKE_MODES.SAFE
  return WAKE_MODES.OFF
}

/**
 * 权限门：唤醒投递/核对/恢复的 operator 必须由注入的 reviewAuthorizer 明确放行（仅接受严格 true）。
 * 没有授权器（或授权器抛错、返回非 true）一律默认拒绝；绝不再把“非空字符串”当作有权限。
 */
function checkReviewer(db, operator, context = {}) {
  const rt = runtimeOf(db)
  const authorize = rt && rt.options && typeof rt.options.reviewAuthorizer === 'function' ? rt.options.reviewAuthorizer : null
  if (!authorize) throw fail('PERMISSION_DENIED', '未配置唤醒核对授权器（reviewAuthorizer），默认拒绝访问')
  const name = String(operator === undefined || operator === null ? '' : operator).trim()
  if (!name) throw fail('PERMISSION_DENIED', '唤醒核对入口需要明确的有权操作者（operator）')
  let allowed = false
  try {
    allowed = authorize({
      operator: name, db, projectId: db.projectId,
      action: context.action || 'wake.review', target: context.target === undefined ? null : context.target,
      request: context.request,
    }) === true
  } catch { allowed = false }
  if (!allowed) throw fail('PERMISSION_DENIED', '操作者无权执行该唤醒核对操作：' + name)
  return name
}

// ---- 脱敏：核对页/管理 API 只暴露允许留存的可见候选、已知来源标签与不透明引用 ----
const SOURCE_KINDS = new Set(['user', 'project-workbench', 'runtime-context', 'subagent-settled', 'system', 'schedule', 'agent', 'plugin', 'tool', 'command', 'file', 'memory'])
const SOURCE_FORMS = new Set(['notice', 'message', 'followup', 'task', 'reply', 'direct', 'event'])
/** 未知来源类型只记 unknown，不把宿主原始字符串写进存储或响应。 */
export function sanitizeSourceKind(value) {
  const s = value === undefined || value === null ? '' : String(value).trim().toLowerCase()
  if (!s) return null
  return SOURCE_KINDS.has(s) ? s : 'unknown'
}
export function sanitizeSourceForm(value) {
  const s = value === undefined || value === null ? '' : String(value).trim().toLowerCase()
  if (!s) return null
  return SOURCE_FORMS.has(s) ? s : 'unknown'
}
function safeToken(value, max = 240) {
  if (value === undefined || value === null) return null
  return String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) || null
}
function safeId(value, max = 200) {
  const s = value === undefined || value === null ? '' : String(value)
  return s.length > 0 && s.length <= max ? s : (s ? s.slice(0, max) : null)
}
function curatedAttempt(attempt) {
  if (!attempt) return null
  return {
    id: safeId(attempt.id), attemptNo: attempt.attemptNo ?? null, state: attempt.state || null,
    turn: attempt.turn ?? null, step: attempt.step ?? null, outboundMessageId: safeId(attempt.outboundMessageId),
    bindingGeneration: attempt.bindingGeneration ?? null, error: safeToken(attempt.error, 200) || null,
    createdAt: attempt.createdAt || null, submittedAt: attempt.submittedAt || null,
    hostReceivedAt: attempt.hostReceivedAt || null, claimedAt: attempt.claimedAt || null, endedAt: attempt.endedAt || null,
  }
}
function curatedFreeze(freeze) {
  if (!freeze) return null
  return {
    id: safeId(freeze.id), status: freeze.status || null, reason: safeToken(freeze.reason, 120) || null,
    dshSessionId: safeId(freeze.dshSessionId), botId: safeId(freeze.botId), deliveryId: safeId(freeze.deliveryId),
    bindingGeneration: freeze.bindingGeneration ?? null, createdAt: freeze.createdAt || null,
    ...(freeze.releasedAt ? { releasedAt: freeze.releasedAt, releasedBy: safeToken(freeze.releasedBy, 120), releaseReason: safeToken(freeze.releaseReason, 300) } : {}),
  }
}
function reviewSummary(review) {
  if (!review) return null
  return {
    id: safeId(review.id), status: review.status || null, reason: safeToken(review.reason, 120) || null,
    resolution: review.resolution || null, operator: safeToken(review.operator, 120), resolutionReason: safeToken(review.resolutionReason, 300),
    createdAt: review.createdAt || null, resolvedAt: review.resolvedAt || null,
  }
}
function queueForSession(r, dshSessionId) {
  if (!dshSessionId) return []
  return r.wakePending.listForSession(dshSessionId)
    .filter((d) => !d.consumedAt && ['queued', 'in_flight', 'review', 'failed'].includes(d.state))
    .map((d, index) => ({
      position: index + 1, deliveryId: safeId(d.id), botId: safeId(d.botId), channelId: safeId(d.channelId),
      sourceMessageId: safeId(d.sourceMessageId), state: d.state, stage: d.stage,
      retryable: d.retryable === true, error: safeToken(d.error, 200) || null,
      createdAt: d.createdAt || null, updatedAt: d.updatedAt || null,
    }))
}
function outboxInfoForDelivery(r, deliveryId) {
  const target = r.outboxTargets.listAll().find((t) => t.deliveryId === deliveryId)
  if (!target) return null
  return {
    outboxId: safeId(target.outboxId), botId: safeId(target.botId), state: target.state,
    attempts: target.attempts, lastError: safeToken(target.lastError, 200) || null, updatedAt: target.updatedAt || null,
  }
}

/** 把投递阶段映射到对应发件箱目标并重算发件箱聚合状态；只有所有目标均获宿主耐久确认或已回复才算 sent。 */
export function syncTargetsForDelivery(db, deliveryId, repos = null, at = nowIso()) {
  const r = repos || createChatRepositories(db)
  const delivery = r.wakePending.get(deliveryId)
  const touchedOutboxes = new Set()
  for (const target of r.outboxTargets.listAll()) {
    if (target.deliveryId !== deliveryId) continue
    let state = target.state
    if (delivery) {
      if (delivery.state === 'consumed') state = 'replied'
      else if (delivery.state === 'review') state = 'needs_review'
      else if (delivery.state === 'closed') state = delivery.stage || 'abandoned'
      else if (delivery.state === 'failed') state = 'failed'
      else state = delivery.stage || delivery.state || 'queued'
    }
    const nextState = state === 'replied' || state === 'consumed' ? 'replied' : state
    if (nextState !== target.state || (delivery && nextState === 'failed' && delivery.error !== target.lastError)) {
      const increment = (nextState === 'submitted' && target.state !== 'submitted') || (nextState === 'failed' && target.state !== 'failed') ? 1 : 0
      r.outboxTargets.setState(target.outboxId, target.botId, { state: nextState, error: nextState === 'failed' ? (delivery.error || 'failed') : null, at, incrementAttempts: increment })
    }
    touchedOutboxes.add(target.outboxId)
  }
  for (const outboxId of touchedOutboxes) recomputeOutbox(db, outboxId, r, at)
  return [...touchedOutboxes]
}

export function recomputeOutbox(db, outboxId, repos = null, at = nowIso()) {
  const r = repos || createChatRepositories(db)
  const box = r.outbox.get(outboxId)
  if (!box) return undefined
  let targets = r.outboxTargets.listForOutbox(outboxId)
  if (targets.length === 0) return { outbox: box, targets, state: box.state }
  // 先按投递真实阶段刷新目标状态。
  const refreshed = []
  for (const t of targets) {
    const d = r.wakePending.get(t.deliveryId)
    let state = t.state
    if (d) {
      if (d.state === 'consumed') state = 'replied'
      else if (d.state === 'review') state = 'needs_review'
      else if (d.state === 'closed') state = d.stage || 'abandoned'
      else if (d.state === 'failed') state = 'failed'
      else state = d.stage || d.state || 'queued'
    }
    if (state !== t.state) {
      const increment = (state === 'submitted' && t.state !== 'submitted') || (state === 'failed' && t.state !== 'failed') ? 1 : 0
      r.outboxTargets.setState(outboxId, t.botId, { state, error: state === 'failed' ? (d && d.error) || t.lastError || 'failed' : null, at, incrementAttempts: increment })
    }
    refreshed.push({ ...t, state, attempts: t.attempts + (state !== t.state && ((state === 'submitted' && t.state !== 'submitted') || (state === 'failed' && t.state !== 'failed')) ? 1 : 0) })
  }
  targets = refreshed
  const states = targets.map((t) => t.state)
  const received = new Set(['host_received', 'in_turn', 'replied'])
  const terminal = new Set(['failed', 'abandoned', 'non_channel', 'dismissed', 'closed'])
  let state
  if (states.every((s) => received.has(s))) state = 'sent'
  else if (states.some((s) => received.has(s))) state = 'partial'
  else if (states.some((s) => s === 'needs_review')) state = 'review'
  else if (states.every((s) => ['submitted', 'prepared', 'attempting'].includes(s))) state = 'attempted'
  else if (states.every((s) => terminal.has(s))) state = states.some((s) => s === 'failed') ? 'failed' : 'closed'
  else if (states.every((s) => s === 'queued')) state = 'pending'
  else state = 'partial'
  const error = state === 'sent' || state === 'pending' || state === 'closed'
    ? null
    : (targets.find((t) => t.state === 'failed' || t.state === 'needs_review')?.lastError || null)
  if (box.state !== state || (error || null) !== (box.lastError || null)) {
    r.outbox.setState(outboxId, { state, error, at })
  }
  return { outbox: r.outbox.get(outboxId), targets, state }
}

export function ensureOutboxTargets(db, box, repos = null, at = nowIso()) {
  const r = repos || createChatRepositories(db)
  let targets = r.outboxTargets.listForOutbox(box.id)
  if (targets.length > 0) return targets
  const payload = box.payload || {}
  const botIds = Array.isArray(payload.targets) ? payload.targets : []
  const created = []
  for (const botId of botIds) {
    let existing = r.wakePending.listBySource(payload.channelId, payload.messageId).find((d) => d.botId === botId)
    if (!existing) {
      // 兼容历史发件箱：为每个接收者补独立 deliveryId；不发送，只记录为排队。
      const deliveryId = deliveryIdFor(db.projectId, payload.channelId, payload.messageId, botId)
      let row
      try { row = findBotMainSessionRow(db, botId) } catch { row = undefined }
      const dshSessionId = row && (row.dshSessionId || row.dsh_session_id) || ''
      r.wakePending.add({ id: deliveryId, dshSessionId, botId, channelId: payload.channelId, sourceMessageId: payload.messageId, createdAt: box.createdAt || at })
      existing = r.wakePending.get(deliveryId)
    }
    if (existing) {
      r.outboxTargets.add({ outboxId: box.id, botId, deliveryId: existing.id, channelId: payload.channelId, sourceMessageId: payload.messageId, at })
      created.push(r.outboxTargets.get(box.id, botId))
    }
  }
  return created
}

/** 未决超时 / 提交不明 / 归属不清：持久隔离待核对 + 按物理会话冻结（不靠换代绕开）。 */
export function quarantineDelivery(db, deliveryId, reason, details = {}, options = {}) {
  const r = createChatRepositories(db)
  const at = options.at || nowIso()
  let out = null
  db.tx(() => {
    const delivery = r.wakePending.get(deliveryId)
    if (!delivery) return
    if (delivery.consumedAt || delivery.replyMessageId || delivery.state === 'closed') return
    const existingReview = r.wakeReviews.getByDelivery(deliveryId)
    const attempt = (delivery.attemptId && r.wakeAttempts.get(delivery.attemptId)) || r.wakeAttempts.latestForDelivery(deliveryId)
    if (!existingReview) {
      r.wakePending.markReview(deliveryId, reason, at)
      if (attempt && !['failed', 'succeeded', 'abandoned'].includes(attempt.state)) {
        r.wakeAttempts.update(attempt.id, { state: 'unknown', endedAt: at, updatedAt: at, error: String(reason).slice(0, 120) })
      }
    }
    const review = r.wakeReviews.create({
      deliveryId, attemptId: attempt ? attempt.id : delivery.attemptId, dshSessionId: delivery.dshSessionId,
      botId: delivery.botId, channelId: delivery.channelId, sourceMessageId: delivery.sourceMessageId, reason, at,
    })
    const freeze = r.wakeFreezes.freeze({
      dshSessionId: delivery.dshSessionId, botId: delivery.botId,
      bindingGeneration: delivery.bindingGeneration ?? (attempt && attempt.bindingGeneration),
      sessionRowId: delivery.sessionRowId ?? (attempt && attempt.sessionRowId),
      deliveryId, reason, details, at,
    })
    if (!existingReview) {
      db.appendEvent({
        kind: 'channel/wake-review-opened', subjectType: 'bot_channel', subjectId: delivery.channelId,
        payload: { deliveryId, attemptId: attempt ? attempt.id : null, dshSessionId: delivery.dshSessionId, botId: delivery.botId, reason, freezeId: freeze ? freeze.id : null, details },
      })
    }
    out = { review, freeze, delivery: r.wakePending.get(deliveryId) }
  })
  if (out) syncTargetsForDelivery(db, deliveryId, r, at)
  return out
}

export function failDelivery(db, deliveryId, attemptId, reason, options = {}) {
  const r = createChatRepositories(db)
  const at = options.at || nowIso()
  let changed = false
  let capacityAttemptId = null
  db.tx(() => {
    const delivery = r.wakePending.get(deliveryId)
    if (!delivery || delivery.consumedAt || delivery.replyMessageId || delivery.state === 'closed') return
    const res = r.wakePending.markFailed(deliveryId, reason, { retryable: options.retryable === true, at })
    changed = res.changed
    if (!changed) return
    const attempt = attemptId ? r.wakeAttempts.get(attemptId) : r.wakeAttempts.latestForDelivery(deliveryId)
    if (attempt) { r.wakeAttempts.update(attempt.id, { state: 'failed', endedAt: at, updatedAt: at, error: String(reason || '').slice(0, 300) }); capacityAttemptId = attempt.id }
    db.appendEvent({
      kind: 'channel/wake-delivery', subjectType: 'bot_channel', subjectId: delivery.channelId,
      payload: { messageId: delivery.sourceMessageId, deliveryId, attemptId: attemptId || null, botId: delivery.botId, delivered: false, attempted: Boolean(attemptId), reason: String(reason || 'failed').slice(0, 200), retryable: options.retryable === true },
    })
  })
  if (changed) {
    syncTargetsForDelivery(db, deliveryId, r, at)
    // 明确失败才结算归还；注意 quarantineDelivery 是另一条路径，未知/待核对保留占用，不调用这里。
    if (capacityAttemptId) { try { finalizeWakeCapacity(db, capacityAttemptId, 'failed', { release: true }) } catch { /* 容量结算失败保留占用，不掩盖投递失败 */ } }
  }
  return changed
}

/** 事务内唯一提交：重验项目/频道/原消息/成员/绑定代次/冻结，保存消息 + 条件消费 + 回执 + 审计同事务。 */
export function commitFinalReply(db, input = {}) {
  const r = createChatRepositories(db)
  const at = input.at || nowIso()
  const manual = input.manual === true
  let result = null
  db.tx(() => {
    const delivery = r.wakePending.get(input.deliveryId)
    if (!delivery) throw fail('NOT_FOUND', '投递不存在：' + String(input.deliveryId))
    const existing = r.wakeCommits.getByDelivery(delivery.id)
    if (existing) { result = { committed: false, duplicate: true, replyMessageId: existing.replyMessageId, deliveryId: delivery.id }; return }
    if (delivery.consumedAt || delivery.replyMessageId || delivery.state === 'consumed') {
      result = { committed: false, duplicate: true, replyMessageId: delivery.replyMessageId, deliveryId: delivery.id }
      return
    }
    const attempt = input.attemptId ? r.wakeAttempts.get(input.attemptId) : r.wakeAttempts.latestForDelivery(delivery.id)
    if (!attempt) throw fail('INVALID', '缺少投递尝试记录，不能提交')
    if (!manual) {
      if (delivery.state !== 'in_flight' || delivery.stage !== 'in_turn' || delivery.attemptId !== attempt.id) {
        result = { committed: false, reason: 'not_in_turn' }
        return
      }
      if (r.wakeFreezes.active(delivery.dshSessionId)) { result = { committed: false, reason: 'frozen' }; return }
    } else {
      if (delivery.state !== 'review') throw fail('CONFLICT', '只有待核对投递可以由人工确认原消息')
      if (!input.operator || !input.reason) throw fail('PERMISSION_DENIED', '人工确认必须带操作者与理由')
      if (input.reviewId) {
        const review = r.wakeReviews.get(input.reviewId)
        if (!review || review.status !== 'open' || review.deliveryId !== delivery.id) throw fail('CONFLICT', '核对项不存在或已处理')
      }
    }
    const channel = r.channels.get(delivery.channelId)
    if (!channel || channel.status !== 'active') throw fail('CHANNEL_ARCHIVED', '频道已归档，不能回写')
    const source = r.messages.get(delivery.sourceMessageId)
    if (!source || source.channelId !== delivery.channelId) throw fail('NOT_FOUND', '原消息不存在或不属于该频道')
    if (!r.members.isMember(delivery.channelId, 'bot', delivery.botId)) throw fail('PERMISSION_DENIED', 'Bot 已不是该频道成员，不能回写')
    let binding
    try { binding = getActiveBindingForBot(db, delivery.botId) } catch { binding = undefined }
    if (!binding || binding.status !== 'active' || binding.dshSessionId !== delivery.dshSessionId
      || binding.id !== attempt.bindingId || Number(binding.generation) !== Number(attempt.bindingGeneration)) {
      throw fail('BINDING_STALE', 'Bot 主会话绑定或代次已变化，旧尝试的回执不能改写当前频道')
    }
    const text = String(input.text === undefined || input.text === null ? '' : input.text).trim().slice(0, 8000)
    if (!text) throw fail('INVALID', '最终可见答复为空，不能提交')
    const replyMessageId = newId('msg')
    const turn = input.turn === undefined ? (attempt.turn ?? null) : input.turn
    const step = input.step === undefined ? (attempt.step ?? null) : input.step
    r.wakeCommits.create({
      deliveryId: delivery.id, attemptId: attempt.id, reviewId: input.reviewId || null,
      channelId: delivery.channelId, sourceMessageId: delivery.sourceMessageId, replyMessageId,
      turn, step, inboundMessageId: input.inboundMessageId || null, eventSeq: input.eventSeq ?? null,
      operator: manual ? input.operator : null, reason: manual ? input.reason : null, at,
    })
    const message = {
      id: replyMessageId, projectId: db.projectId, channelId: delivery.channelId,
      senderType: 'bot', senderId: delivery.botId, content: text, mentions: [], replyTo: delivery.sourceMessageId, createdAt: at,
    }
    r.messages.save(message)
    if (!r.wakePending.markReplyCommitted(delivery.id, replyMessageId, at)) throw fail('CONFLICT', '投递已消费或写回条件不再满足')
    r.wakeAttempts.update(attempt.id, { state: 'succeeded', turn: turn === null ? undefined : turn, step: step === null ? undefined : step, claimedAt: attempt.claimedAt || at, endedAt: at, updatedAt: at, error: null })
    if (manual && input.reviewId) {
      const resolved = r.wakeReviews.resolve(input.reviewId, { resolution: 'confirmed_original', operator: input.operator, reason: input.reason, at })
      if (!resolved.changed) throw fail('CONFLICT', '核对项已处理')
    }
    db.appendEvent({
      kind: 'message/post', subjectType: 'bot_channel', subjectId: delivery.channelId,
      payload: { messageId: replyMessageId, senderType: 'bot', senderId: delivery.botId, replyTo: delivery.sourceMessageId, autoReply: !manual, deliveryId: delivery.id, attemptId: attempt.id },
    })
    db.appendEvent({
      kind: 'channel/bot-reply', subjectType: 'bot_channel', subjectId: delivery.channelId,
      payload: { messageId: replyMessageId, botId: delivery.botId, replyTo: delivery.sourceMessageId, deliveryId: delivery.id, attemptId: attempt.id, turn, step },
    })
    if (manual) {
      db.appendEvent({
        kind: 'channel/wake-review-resolved', subjectType: 'bot_channel', subjectId: delivery.channelId,
        payload: { deliveryId: delivery.id, reviewId: input.reviewId || null, resolution: 'confirmed_original', operator: input.operator, reason: input.reason, replyMessageId },
      })
    }
    result = { committed: true, message, deliveryId: delivery.id, attemptId: attempt.id, replyMessageId, turn, step }
  })
  if (result && result.committed) {
    syncTargetsForDelivery(db, input.deliveryId, r, at)
    // 频道正式提交发生在项目库事务内；共享账本随后独立结算，成功回复的模型用量未知仍如实记 unknown。
    try { result.capacity = finalizeWakeCapacity(db, result.attemptId, 'completed', { release: true }) } catch (error) { result.capacity = { ok: false, error: String(error && error.message || error) } }
  }
  return result
}

function isFinalCandidate(candidate) { return Boolean(candidate && candidate.eligible && candidate.visibleText) }

/** 供核对页使用：即使归属不清，也只在“成功结束 + 唯一最终步”时给出可确认的最终正文。 */
export function inspectReviewFinal(db, review, r = null) {
  const repos = r || createChatRepositories(db)
  const delivery = repos.wakePending.get(review.deliveryId)
  const attempt = (review.attemptId && repos.wakeAttempts.get(review.attemptId)) || repos.wakeAttempts.latestForDelivery(review.deliveryId)
  const turnNo = attempt && attempt.turn !== undefined ? attempt.turn : undefined
  const turn = turnNo !== undefined ? repos.wakeTurns.get(delivery.dshSessionId, turnNo) : undefined
  const candidates = turnNo !== undefined ? repos.wakeCandidates.listForTurn(delivery.dshSessionId, turnNo) : []
  const maxStep = candidates.length ? Math.max(...candidates.map((c) => Number(c.step))) : null
  const finalRows = maxStep === null ? [] : candidates.filter((c) => Number(c.step) === maxStep)
  let finalReply = { available: false, text: null, reason: 'no_candidate' }
  const inputs = turnNo !== undefined ? repos.wakeInputs.listForTurn(delivery.dshSessionId, turnNo) : []
  const assistantIntegrityFailed = turnNo !== undefined && repos.wakeEvents.hasOutcome(delivery.dshSessionId, turnNo, UNRECOGNIZED_ASSISTANT_EVENT)
  if (turnNo === undefined) finalReply.reason = 'not_consumed_into_turn'
  else if (!turn || turn.status !== 'ended' || turn.endReason !== 'completed') finalReply.reason = 'turn_not_completed'
  else if (assistantIntegrityFailed) finalReply.reason = UNRECOGNIZED_ASSISTANT_EVENT
  else if (hasDirectUserInput(inputs)) finalReply.reason = 'direct_chat_mixed'
  else if (finalRows.length !== 1) finalReply.reason = 'ambiguous_final_step'
  else if (!isFinalCandidate(finalRows[0])) finalReply.reason = finalRows[0].ineligibleReason || 'not_eligible'
  else finalReply = { available: true, text: finalRows[0].visibleText, reason: null, step: finalRows[0].step, eventSeq: finalRows[0].eventSeq, messageId: finalRows[0].messageId || null, candidateId: finalRows[0].id }
  const evaluation = evaluateFinalReply({ candidates, inputs })
  const annotatedCandidates = candidates.map((c) => ({
    id: c.id, turn: c.turn, step: c.step, eventSeq: c.eventSeq, messageId: c.messageId || null,
    // 脱敏：只有可作最终候选的 eligible 行才返回可见正文；工具步/未知块/中断/历史不兼容行只留元数据。
    visibleText: c.eligible ? c.visibleText : '', eligible: c.eligible, eligibleAsFinal: Number(c.step) === maxStep && c.eligible,
    isFinalStep: Number(c.step) === maxStep, ineligibleReason: safeToken(c.ineligibleReason, 80),
    hasToolCall: c.hasToolCall, hasUnknownBlock: c.hasUnknownBlock, hasReasoning: c.hasReasoning, interrupted: c.interrupted,
  }))
  // 重算每个候选作为最终答复的资格：只有最高 step 的 eligible 候选才算 eligibleAsFinal（归档/私聊清除后自然为 false）。
  const annotated = annotatedCandidates.map((c) => ({
    ...c,
    eligibleAsFinal: Boolean(finalReply.available && Number(c.step) === Number(finalReply.step) && c.eligible),
  }))
  return { delivery, attempt, turn, turnNo, candidates: annotated, inputs, finalReply: finalReply.available ? { ...finalReply, step: maxStep } : finalReply, evaluation }
}

function reviewView(db, review, repos = null) {
  const r = repos || createChatRepositories(db)
  const inspected = inspectReviewFinal(db, review, r)
  const freeze = r.wakeFreezes.active(review.dshSessionId) || null
  const commit = r.wakeCommits.getByDelivery(review.deliveryId) || null
  const channel = inspected.delivery ? r.channels.get(inspected.delivery.channelId) : undefined
  let bindingValid = false
  try {
    const b = getActiveBindingForBot(db, review.botId)
    bindingValid = Boolean(b && b.status === 'active' && b.dshSessionId === review.dshSessionId)
  } catch { bindingValid = false }
  return {
    id: review.id, status: review.status, reason: review.reason, createdAt: review.createdAt,
    resolution: review.resolution || null, operator: review.operator || null, resolutionReason: review.resolutionReason || null, resolvedAt: review.resolvedAt || null,
    deliveryId: review.deliveryId, attemptId: review.attemptId || null, dshSessionId: review.dshSessionId,
    botId: review.botId, channelId: review.channelId, sourceMessageId: review.sourceMessageId,
    delivery: inspected.delivery ? {
      state: inspected.delivery.state, stage: inspected.delivery.stage, attemptCount: inspected.delivery.attemptCount,
      outboundMessageId: inspected.delivery.outboundMessageId || null, bindingGeneration: inspected.delivery.bindingGeneration ?? null,
      bound: bindingValid, channelActive: Boolean(channel && channel.status === 'active'), replyMessageId: inspected.delivery.replyMessageId || null,
    } : null,
    attempt: curatedAttempt(inspected.attempt),
    turn: inspected.turn ? { turn: inspected.turn.turn, status: inspected.turn.status, endReason: safeToken(inspected.turn.endReason, 80), competing: inspected.turn.competing } : null,
    // 未知来源只保留 seq / 不透明引用与归一化后的已知标签；不返回任何输入正文。
    inputs: inspected.inputs.map((i) => ({
      seq: i.seq, messageId: safeId(i.messageId), sourceKind: sanitizeSourceKind(i.sourceKind),
      sourceForm: sanitizeSourceForm(i.sourceForm), isOurs: i.isOurs === true, deliveryId: safeId(i.deliveryId),
    })),
    candidates: inspected.candidates,
    finalReply: inspected.finalReply.available
      ? { ...inspected.finalReply, text: inspected.finalReply.text, step: inspected.finalReply.step }
      : { available: false, text: null, reason: safeToken(inspected.finalReply.reason, 80) || 'unavailable' },
    bindingValid,
    freeze: curatedFreeze(freeze),
    commit: commit ? {
      id: safeId(commit.id), replyMessageId: safeId(commit.replyMessageId), attemptId: safeId(commit.attemptId),
      operator: safeToken(commit.operator, 120), reason: safeToken(commit.reason, 300), committedAt: commit.committedAt || null,
    } : null,
    queue: queueForSession(r, review.dshSessionId),
    outbox: inspected.delivery ? outboxInfoForDelivery(r, inspected.delivery.id) : null,
    canConfirmOriginal: Boolean(review.status === 'open' && inspected.finalReply.available && bindingValid && channel && channel.status === 'active'),
  }
}

export function listWakeReviews(db, options = {}) {
  const operator = checkReviewer(db, options.operator, { action: 'wake.reviews.list', request: options.request })
  const r = createChatRepositories(db)
  const reviews = r.wakeReviews.list(options.status === undefined ? 'open' : options.status)
  return { operator, reviews: reviews.map((rv) => reviewView(db, rv, r)) }
}

export function getWakeReview(db, idOrDeliveryId, options = {}) {
  checkReviewer(db, options.operator, { action: 'wake.review.get', target: idOrDeliveryId, request: options.request })
  const r = createChatRepositories(db)
  const review = r.wakeReviews.get(idOrDeliveryId) || r.wakeReviews.getByDelivery(idOrDeliveryId)
  if (!review) throw fail('NOT_FOUND', '核对项不存在：' + String(idOrDeliveryId))
  return reviewView(db, review, r)
}

export function listWakeDeliveries(db, options = {}) {
  const operator = checkReviewer(db, options.operator, { action: 'wake.deliveries.list', request: options.request })
  const r = createChatRepositories(db)
  let rows = r.wakePending.listAll()
  if (options.status) rows = rows.filter((d) => d.state === options.status || d.stage === options.status)
  if (options.sessionId) rows = rows.filter((d) => d.dshSessionId === options.sessionId)
  const queueBySession = new Map()
  for (const d of rows) {
    if (!d.dshSessionId) continue
    if (!queueBySession.has(d.dshSessionId)) queueBySession.set(d.dshSessionId, queueForSession(r, d.dshSessionId))
  }
  // 管理列表只返回队列/状态/原因/时间/不透明引用；不返回任何候选正文、输入原文或宿主原始负载。
  const deliveries = rows.map((d) => {
    const queue = queueBySession.get(d.dshSessionId) || []
    const q = queue.find((x) => x.deliveryId === d.id)
    return {
      deliveryId: safeId(d.id), channelId: safeId(d.channelId), sourceMessageId: safeId(d.sourceMessageId),
      botId: safeId(d.botId), dshSessionId: safeId(d.dshSessionId), state: d.state, stage: d.stage,
      attemptId: safeId(d.attemptId), attemptCount: d.attemptCount, outboundMessageId: safeId(d.outboundMessageId),
      bindingGeneration: d.bindingGeneration ?? null,
      error: safeToken(d.error, 200) || null, reviewReason: safeToken(d.reviewReason, 120) || null,
      replyMessageId: safeId(d.replyMessageId),
      createdAt: d.createdAt, consumedAt: d.consumedAt || null, updatedAt: d.updatedAt,
      retryable: d.retryable === true, queuePosition: q ? q.position : null,
      review: reviewSummary(r.wakeReviews.getByDelivery(d.id)),
      outbox: outboxInfoForDelivery(r, d.id),
    }
  })
  return {
    operator, deliveries,
    queue: deliveries.filter((d) => d.queuePosition !== null).map((d) => ({
      queuePosition: d.queuePosition, deliveryId: d.deliveryId, botId: d.botId, channelId: d.channelId,
      state: d.state, stage: d.stage, createdAt: d.createdAt,
    })),
    freezes: r.wakeFreezes.list('active').map(curatedFreeze),
    unavailable: '历史记录若缺少尝试/回执证据，不会自动重投，只能人工核对处置。',
  }
}

export function resolveWakeReview(db, input = {}) {
  const operator = checkReviewer(db, input.operator, { action: 'wake.review.resolve', target: input.reviewId || input.deliveryId || null, request: input.request })
  const reason = String(input.reason === undefined || input.reason === null ? '' : input.reason).trim()
  if (!reason) throw fail('INVALID', '处置核对项必须填写理由（reason）')
  const action = String(input.action || '')
  if (!['confirm_original', 'non_channel', 'abandon'].includes(action)) throw fail('INVALID', '核对动作必须是 confirm_original / non_channel / abandon')
  const r = createChatRepositories(db)
  const review = input.reviewId ? r.wakeReviews.get(input.reviewId) : r.wakeReviews.getByDelivery(String(input.deliveryId || ''))
  if (!review) throw fail('NOT_FOUND', '核对项不存在')
  if (review.status !== 'open') throw fail('CONFLICT', '核对项已处理，不能重复处置')
  const at = input.at || nowIso()
  if (action === 'confirm_original') {
    const inspected = inspectReviewFinal(db, review, r)
    if (!inspected.finalReply.available) {
      throw fail('NOT_FINAL_REPLY', '不能把中间步、失败/未结束输出或非唯一最终文本确认为最终回复（' + inspected.finalReply.reason + '）', { reason: inspected.finalReply.reason })
    }
    const result = commitFinalReply(db, {
      deliveryId: review.deliveryId, attemptId: review.attemptId || (inspected.attempt && inspected.attempt.id),
      text: inspected.finalReply.text, turn: inspected.turnNo, step: inspected.finalReply.step,
      inboundMessageId: inspected.finalReply.messageId, eventSeq: inspected.finalReply.eventSeq,
      reviewId: review.id, manual: true, operator, reason, at,
    })
    if (!result || !result.committed) throw fail('CONFLICT', '确认原消息未能提交（' + String(result && result.reason || 'unknown') + '）')
    return { ok: true, action, review: reviewView(db, r.wakeReviews.get(review.id), r), message: result.message, freeze: r.wakeFreezes.active(review.dshSessionId) || null, resumeRequired: true }
  }
  let closed = false
  db.tx(() => {
    const delivery = r.wakePending.get(review.deliveryId)
    if (!delivery) throw fail('NOT_FOUND', '投递不存在')
    const stage = action === 'non_channel' ? 'non_channel' : 'abandoned'
    if (!r.wakePending.markClosed(delivery.id, stage, operator + ':' + reason, at).changed) throw fail('CONFLICT', '投递当前状态不允许关闭：' + delivery.state)
    const attempt = (review.attemptId && r.wakeAttempts.get(review.attemptId)) || r.wakeAttempts.latestForDelivery(delivery.id)
    if (attempt) r.wakeAttempts.update(attempt.id, { state: 'abandoned', endedAt: at, updatedAt: at, error: action })
    const resolved = r.wakeReviews.resolve(review.id, { resolution: action, operator, reason, at })
    if (!resolved.changed) throw fail('CONFLICT', '核对项已处理')
    db.appendEvent({
      kind: 'channel/wake-review-resolved', subjectType: 'bot_channel', subjectId: review.channelId,
      payload: { deliveryId: delivery.id, reviewId: review.id, resolution: action, operator, reason, autoReply: false },
    })
    closed = true
  })
  if (closed) {
    syncTargetsForDelivery(db, review.deliveryId, r, at)
    const closedAttempt = (review.attemptId && r.wakeAttempts.get(review.attemptId)) || r.wakeAttempts.latestForDelivery(review.deliveryId)
    if (closedAttempt) { try { finalizeWakeCapacity(db, closedAttempt.id, 'cancelled', { release: true }) } catch { /* 占用保留待对账，不掩盖人工关闭 */ } }
  }
  return { ok: true, action, review: reviewView(db, r.wakeReviews.get(review.id), r), message: null, freeze: r.wakeFreezes.active(review.dshSessionId) || null, resumeRequired: true }
}

/** 显式恢复：旧轮已结束/已隔离 + 全部未决核清 + 绑定仍有效，才解冻；解冻后只由安全泵放行下一条一次。 */
export function resumeWakeSession(db, input = {}) {
  const operator = checkReviewer(db, input.operator, { action: 'wake.session.resume', target: input.dshSessionId || null, request: input.request })
  const reason = String(input.reason === undefined || input.reason === null ? '' : input.reason).trim()
  if (!reason) throw fail('INVALID', '恢复自动投递必须填写理由（reason）')
  const dshSessionId = String(input.dshSessionId || '').trim()
  if (!dshSessionId) throw fail('INVALID', '必须指定要恢复的 dshSessionId')
  const r = createChatRepositories(db)
  const at = input.at || nowIso()
  let result = null
  db.tx(() => {
    const freeze = r.wakeFreezes.active(dshSessionId)
    if (!freeze) throw fail('NOT_FROZEN', '该会话当前没有生效的冻结')
    const openReviews = r.wakeReviews.listOpenForSession(dshSessionId)
    const pendingReviews = r.wakePending.listForSession(dshSessionId).filter((d) => d.state === 'review')
    if (openReviews.length > 0 || pendingReviews.length > 0) {
      throw fail('OPEN_WAKE_REVIEWS', '仍有未处置的待核对项，不能恢复自动投递', { reviewIds: openReviews.map((x) => x.id), deliveryIds: pendingReviews.map((x) => x.id) })
    }
    const active = r.wakePending.listActive(dshSessionId)
    if (active.length > 0) throw fail('ACTIVE_WAKE_DELIVERY', '会话仍有在途投递未落定，不能恢复', { deliveryIds: active.map((x) => x.id) })
    let evidence = null
    const delivery = freeze.deliveryId ? r.wakePending.get(freeze.deliveryId) : undefined
    const attempt = delivery ? ((delivery.attemptId && r.wakeAttempts.get(delivery.attemptId)) || r.wakeAttempts.latestForDelivery(delivery.id)) : undefined
    if (attempt && attempt.turn !== undefined) {
      const turn = r.wakeTurns.get(dshSessionId, attempt.turn)
      if (turn && turn.status !== 'open') evidence = 'ended'
    }
    const openTurns = r.wakeTurns.listOpen(dshSessionId)
    if (evidence === 'ended' && openTurns.length === 0) { /* 可靠结束证据 */ } else if (evidence === 'ended') evidence = null
    const flag = String(input.oldTurn || input.evidence || '').trim().toLowerCase()
    if (['ended', 'isolated', '已结束', '已隔离'].includes(flag) || input.oldTurnSettled === true || input.isolated === true) evidence = evidence || 'operator_confirmed:' + (flag || 'settled')
    if (!evidence) throw fail('OLD_TURN_NOT_SETTLED', '旧轮尚未证实已结束或已隔离，不能恢复自动投递；请提供可靠结束证据或显式确认已隔离')
    if (freeze.botId) {
      let binding
      try { binding = getActiveBindingForBot(db, freeze.botId) } catch { binding = undefined }
      if (!binding || binding.status !== 'active' || binding.dshSessionId !== dshSessionId) throw fail('BINDING_INVALID', 'Bot 当前有效绑定已不指向该物理会话，不能恢复')
    }
    const released = r.wakeFreezes.release(freeze.id, { operator, reason, at })
    if (!released.changed) throw fail('CONFLICT', '冻结状态已变化，恢复失败')
    db.appendEvent({
      kind: 'channel/wake-session-resumed', subjectType: 'bot_channel', subjectId: null,
      payload: { dshSessionId, botId: freeze.botId || null, freezeId: freeze.id, operator, reason, evidence, resumedAt: at },
    })
    result = { resumed: true, dshSessionId, freezeId: freeze.id, botId: freeze.botId || null, operator, evidence }
  })
  if (result && result.resumed) {
    const rt = runtimeOf(db)
    if (rt && rt.mode === WAKE_MODES.SAFE && typeof rt.pumpAfterResume === 'function') {
      try { rt.pumpAfterResume(db, dshSessionId) } catch { /* 恢复后只补泵一次，失败留给下次启动扫描 */ }
    }
  }
  return result
}

export { WAKE_MODES }
