// workbench/host/wake-adapters.js
// ADR-0010 §8 + ADR-0016 C0/C1：宿主唤醒适配器（默认安全关闭；显式 safe 才进入受限自动化）。
//
// 默认 off：不调用宿主 Agent、不回写频道、不消费、不做定时/重启补发；切换时在途项转待核对，未发项留队。
// 显式 safe：只把真实 DSH `assistant/message` 的 type:'text' 可见块当候选；收到成功 `turn/end` 且唯一最终步、
// 唯一归属时才在事务内提交一次；失败/中断/未知/超时/归属不清不消费并按会话冻结；绝不落盘 reasoning/tool 内容。

import { newId, nowIso } from './util.js'
import { reserveDispatchCapacity, beginDispatchCapacity, abandonDispatchCapacity, recordWakeCapacity } from './capacity-bridge.js'
import { createChatRepositories } from '../storage/chat-repositories.js'
import { findBotMainSessionRow, resolveSessionMember, getActiveBindingForBot } from './bot-membership.js'
import * as store from './store.js'
import {
  WAKE_MODES, resolveWakeMode, runtimeOf, setActiveWakeRuntime, setWakeRuntimeForDb, isWakeAutomationEnabled,
  currentWakeRuntime, quarantineDelivery, failDelivery, commitFinalReply, syncTargetsForDelivery, recomputeOutbox,
  ensureOutboxTargets, inspectReviewFinal, clearWakeRuntimes, sanitizeSourceKind, sanitizeSourceForm,
} from './wake-control.js'
import {
  extractAssistantText, inspectAssistantMessage, classifyTurnEnd, isSafeInt,
  deliveryIdFor, newAttemptId, newOutboundMessageId, evaluateFinalReply, KNOWN_FAILURE_REASONS, hasDirectUserInput,
  UNRECOGNIZED_ASSISTANT_EVENT,
} from '../application/wake-correlation.js'

export { extractAssistantText }

let currentDispatcher = null
const DEFAULT_IN_FLIGHT_TIMEOUT_MS = 10 * 60 * 1000
const RELEVANT_EVENTS = new Set(['turn/start', 'turn/end', 'step/start', 'step/end', 'assistant/message', 'user/message', 'agent/inbox/spliced'])

export function registerWakeDispatcher(dispatcher) {
  const previous = currentDispatcher
  currentDispatcher = dispatcher
  return () => { if (currentDispatcher === dispatcher) currentDispatcher = previous }
}
export function resetWakeDispatcher() { currentDispatcher = null; clearWakeRuntimes() }
export function hasWakeDispatcher() { return typeof currentDispatcher === 'function' }

function clockNow(options = {}, fallbackRuntime = null) {
  const now = options && options.now !== undefined ? options.now : (fallbackRuntime && fallbackRuntime.options && fallbackRuntime.options.now)
  try {
    const v = typeof now === 'function' ? now() : now
    if (v instanceof Date && Number.isFinite(v.getTime())) return new Date(v.getTime())
    if (typeof v === 'number' && Number.isFinite(v)) return new Date(v)
    if (typeof v === 'string' && v) { const d = new Date(v); if (Number.isFinite(d.getTime())) return d }
  } catch { /* 时钟函数异常时退回系统时钟 */ }
  return new Date()
}
function isoNow(options = {}, runtime = null) { return clockNow(options, runtime).toISOString() }
function mergedOptions(options = {}, runtime = null) {
  const base = runtime && runtime.options ? runtime.options : {}
  return { ...base, ...(options && typeof options === 'object' ? options : {}) }
}

/** 调用已注册的唤醒分发器；默认 off 时返回 auto-disabled。 */
export function dispatchWake(db, wake) {
  if (typeof currentDispatcher !== 'function') return { skipped: 'no-dispatcher', delivered: [], attempted: [], report: [] }
  try {
    return currentDispatcher(db, wake)
  } catch (error) {
    const reason = String(error && error.message ? error.message : error)
    try { db.appendEvent({ kind: 'channel/wake-delivery', subjectType: 'bot_channel', subjectId: wake && wake.channelId, payload: { messageId: wake && wake.messageId, delivered: false, attempted: false, reason: reason.slice(0, 200) } }) } catch { /* */ }
    return { delivered: [], attempted: [], report: [{ delivered: false, attempted: false, reason }] }
  }
}

function findBotMainSession(db, botId) {
  try { return findBotMainSessionRow(db, botId) } catch { return undefined }
}

function pendingText(db, repos, pending) {
  const message = repos.messages.get(pending.sourceMessageId)
  const channel = repos.channels.get(pending.channelId)
  if (message) {
    return '[Bot 频道消息' + (channel && channel.name ? ' · ' + channel.name : '') + '] '
      + message.senderId + ': ' + message.content
  }
  return '[Bot 频道消息] ' + String(pending.sourceMessageId)
}

function appendDeliveryEvent(db, delivery, result) {
  if (!delivery) return
  try {
    db.appendEvent({
      kind: 'channel/wake-delivery', subjectType: 'bot_channel', subjectId: delivery.channelId,
      payload: {
        messageId: delivery.sourceMessageId, deliveryId: delivery.id, botId: delivery.botId, dshSessionId: delivery.dshSessionId,
        attemptId: result.attemptId || null, outboundMessageId: result.outboundMessageId || null,
        attempted: Boolean(result.attempted), delivered: result.delivered === true,
        stage: result.stage || delivery.stage || null, reason: result.reason || null,
      },
    })
  } catch { /* 审计失败不改变已落定的投递事实 */ }
}

function currentAttemptFor(repos, delivery) {
  if (!delivery) return undefined
  return (delivery.attemptId && repos.wakeAttempts.get(delivery.attemptId)) || repos.wakeAttempts.latestForDelivery(delivery.id)
}

/**
 * 对单个 delivery 做一次受控尝试：调用前先持久化 attemptId/outboundMessageId/绑定代次；宿主调用不在事务内。
 * 只允许 queued（或明确失败且可重试）的投递；冻结/在途阻塞保持原状，不误标 sent/failed。
 */
export function attemptWakeDelivery(db, deliveryId, ctx, options = {}) {
  const runtime = runtimeOf(db)
  if (!runtime || runtime.mode !== WAKE_MODES.SAFE) {
    const d = createChatRepositories(db).wakePending.get(deliveryId)
    return { botId: d && d.botId, dshSessionId: d && d.dshSessionId, deliveryId, pendingId: deliveryId, attempted: false, delivered: false, reason: 'auto-disabled', stage: d && d.stage }
  }
  const repos = createChatRepositories(db)
  const opts = mergedOptions(options, runtime)
  const at = isoNow(opts, runtime)
  let delivery = repos.wakePending.get(deliveryId)
  if (!delivery) return { deliveryId, attempted: false, delivered: false, reason: 'not-found' }
  const base = { botId: delivery.botId, dshSessionId: delivery.dshSessionId, deliveryId, pendingId: deliveryId }
  if (repos.wakeFreezes.active(delivery.dshSessionId)) {
    appendDeliveryEvent(db, delivery, { attempted: false, delivered: false, reason: 'frozen', stage: delivery.stage })
    return { ...base, attempted: false, delivered: false, reason: 'frozen', stage: delivery.stage }
  }
  const active = repos.wakePending.listActive(delivery.dshSessionId).filter((d) => d.id !== deliveryId)
  if (active.length > 0) {
    appendDeliveryEvent(db, delivery, { attempted: false, delivered: false, reason: 'queued', stage: delivery.stage })
    return { ...base, attempted: false, delivered: false, reason: 'queued', stage: delivery.stage }
  }
  if (!(delivery.state === 'queued' || (delivery.state === 'failed' && delivery.retryable))) {
    return { ...base, attempted: false, delivered: false, reason: delivery.state === 'failed' ? 'failed' : 'not-eligible', stage: delivery.stage }
  }
  // 提交宿主前重验项目内事实（频道归档、原消息、成员、目标主会话绑定）。
  if (!delivery.dshSessionId) return failPreflight(db, repos, delivery, 'no-main-session', false)
  const channel = repos.channels.get(delivery.channelId)
  if (!channel || channel.status !== 'active') return failPreflight(db, repos, delivery, 'channel-archived', false)
  const source = repos.messages.get(delivery.sourceMessageId)
  if (!source || source.channelId !== delivery.channelId) return failPreflight(db, repos, delivery, 'source-missing', false)
  if (!repos.members.isMember(delivery.channelId, 'bot', delivery.botId)) return failPreflight(db, repos, delivery, 'not-member', false)
  let binding
  try { binding = getActiveBindingForBot(db, delivery.botId) } catch { binding = undefined }
  if (!binding || binding.status !== 'active' || binding.dshSessionId !== delivery.dshSessionId) return failPreflight(db, repos, delivery, 'binding-stale', false)
  const row = findBotMainSession(db, delivery.botId)
  if (!row || (row.dshSessionId || row.dsh_session_id) !== delivery.dshSessionId) return failPreflight(db, repos, delivery, 'no-main-session', false)
  let agent
  try { agent = ctx && ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(delivery.dshSessionId) : undefined } catch { agent = undefined }
  if (!agent) return failPreflight(db, repos, delivery, 'no-live-agent', true)
  const hasSend = typeof agent.followup === 'function' || typeof agent.send === 'function'
  if (!hasSend) return failPreflight(db, repos, delivery, 'no-send-api', false)

  // T27/T26：真正 followup/send 前先申请共享槽；队列/预算/暂停时保持 queued，不领取、不触达宿主。
  // 每个新 attemptNo 是新逻辑请求；同一次宿主持有直到正式提交/明确失败，未知隔离不释放。
  let capacityState = null
  try {
    capacityState = reserveDispatchCapacity(db, {
      capacityService: opts.capacityService, requestKey: 'wake:' + deliveryId + ':' + (Number(delivery.attemptCount || 0) + 1),
      runId: deliveryId, direction: 'wake:' + delivery.botId, ownerRef: delivery.botId, lane: opts.capacityLane || 'normal',
      estimateTokens: opts.capacityEstimateTokens, estimateCost: opts.capacityEstimateCost,
    })
  } catch (error) {
    if (error && ['CAPACITY_WAIT_REQUIRED', 'CAPACITY_POOL_UNCONFIGURED', 'CAPACITY_LEDGER_UNAVAILABLE'].includes(error.code)) {
      return { ...base, attempted: false, delivered: false, reason: error.code === 'CAPACITY_WAIT_REQUIRED' ? 'capacity_wait' : 'capacity_unavailable', stage: delivery.stage, capacity: { code: error.code, waitReason: error.details && error.details.waitReason || null, requestId: error.details && error.details.requestId || null } }
    }
    throw error
  }
  // 事务：重验条件 → 生成并持久化 attemptId / outbound message.id / 绑定代次 → 条件领取。
  let attempt = null; let outboundId = null; let text = ''
  let claimed = false
  try {
    db.tx(() => {
      const fresh = repos.wakePending.get(deliveryId)
      if (!fresh || !(fresh.state === 'queued' || (fresh.state === 'failed' && fresh.retryable))) return
      if (repos.wakeFreezes.active(fresh.dshSessionId)) return
      if (repos.wakePending.listActive(fresh.dshSessionId).some((d) => d.id !== deliveryId)) return
      const b = getActiveBindingForBot(db, fresh.botId)
      if (!b || b.status !== 'active' || b.dshSessionId !== fresh.dshSessionId) return
      const attemptNo = fresh.attemptCount + 1
      const aid = newAttemptId()
      const oid = newOutboundMessageId()
      if (!repos.wakePending.claimAttempt(deliveryId, {
        attemptId: aid, outboundMessageId: oid, bindingId: b.id, bindingGeneration: b.generation,
        sessionRowId: b.sessionId, dshSessionId: fresh.dshSessionId, at,
      })) return
      attempt = repos.wakeAttempts.create({
        id: aid, deliveryId, attemptNo, state: 'prepared', outboundMessageId: oid, dshSessionId: fresh.dshSessionId,
        botId: fresh.botId, channelId: fresh.channelId, sourceMessageId: fresh.sourceMessageId,
        bindingId: b.id, bindingGeneration: b.generation, sessionRowId: b.sessionId, createdAt: at, updatedAt: at,
      })
      outboundId = oid
      text = pendingText(db, repos, fresh)
      claimed = true
    })
  } catch { claimed = false }
  if (!claimed || !attempt) {
    if (capacityState) { try { abandonDispatchCapacity(capacityState, 'wake-not-claimed') } catch { /* 保留原结果 */ } }
    return { ...base, attempted: false, delivered: false, reason: 'not-claimed', stage: repos.wakePending.get(deliveryId)?.stage }
  }
  syncTargetsForDelivery(db, deliveryId, repos, at)

  // 宿主调用在事务外。message.id 是回执关联键；不写任何内部推理内容。
  const message = { id: outboundId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'project-workbench' } }
  let callError = null
  try {
    if (capacityState) {
      try {
        capacityState = beginDispatchCapacity(capacityState, attempt.id)
        recordWakeCapacity(db, attempt.id, capacityState)
      } catch (capacityError) {
        // 尚未触达宿主：释放预留并把本次投递作为可重试失败，不留下“已提交”假象。
        try { abandonDispatchCapacity(capacityState, 'wake-capacity-begin-failed') } catch { /* */ }
        capacityState = null
        const reason = String(capacityError && capacityError.code || capacityError && capacityError.message || capacityError).slice(0, 300)
        try { repos.wakeAttempts.update(attempt.id, { state: 'failed', error: reason, endedAt: at, updatedAt: at }) } catch { /* */ }
        failDelivery(db, deliveryId, attempt.id, reason || 'capacity-begin-failed', { retryable: true, at })
        return { ...base, attemptId: attempt.id, outboundMessageId: outboundId, attempted: false, delivered: false, reason: reason || 'capacity-begin-failed', stage: 'failed', capacity: { code: capacityError && capacityError.code || 'CAPACITY_BEGIN_FAILED' } }
      }
    }
    if (typeof agent.followup === 'function') agent.followup(message)
    else agent.send(message, 'next-turn', true)
  } catch (error) { callError = error }
  if (callError) {
    // followup/send 同步抛错：宿主明确未接受本次调用；结算为已知 0 消耗并归还槽。若调用已接受但异步失败，不走这里（保持占用）。
    if (capacityState) { try { abandonDispatchCapacity(capacityState, 'wake-host-call-threw') } catch { /* 保留投递失败语义 */ } }
    const reason = String(callError && callError.message ? callError.message : callError).slice(0, 300)
    try { repos.wakeAttempts.update(attempt.id, { state: 'failed', error: reason, endedAt: at, updatedAt: at }) } catch { /* */ }
    failDelivery(db, deliveryId, attempt.id, reason || 'host-call-failed', { retryable: true, at })
    return { ...base, attemptId: attempt.id, outboundMessageId: outboundId, attempted: true, delivered: false, reason, stage: 'failed' }
  }
  // 调用成功返回仅代表尝试过：没有耐久回执证据时保持 submitted，不标 sent/host_received。
  let stageNow = null
  try {
    db.tx(() => {
      const freshAttempt = repos.wakeAttempts.get(attempt.id)
      if (freshAttempt && freshAttempt.state === 'prepared') {
        repos.wakeAttempts.update(attempt.id, { state: 'submitted', submittedAt: at, updatedAt: at })
      }
      repos.wakePending.markSubmitted(deliveryId, attempt.id, at)
      delivery = repos.wakePending.get(deliveryId)
      stageNow = delivery ? delivery.stage : null
    })
  } catch { stageNow = null }
  delivery = repos.wakePending.get(deliveryId) || delivery
  const result = { ...base, attemptId: attempt.id, outboundMessageId: outboundId, attempted: true, delivered: Boolean(delivery && ['host_received', 'in_turn', 'replied'].includes(delivery.stage)), reason: null, stage: delivery ? delivery.stage : stageNow, pendingId: deliveryId }
  appendDeliveryEvent(db, delivery, result)
  syncTargetsForDelivery(db, deliveryId, repos, at)
  return result
}

function failPreflight(db, repos, delivery, reason, retryable) {
  failDelivery(db, delivery.id, null, reason, { retryable })
  return { botId: delivery.botId, dshSessionId: delivery.dshSessionId, deliveryId: delivery.id, pendingId: delivery.id, attempted: false, delivered: false, reason, stage: 'failed', retryable }
}

/** 泵出某 Bot 主会话队列中的下一条唤醒（安全模式；冻结/在途时不放行）。 */
export function pumpWakeQueue(db, ctx, botId, dshSessionId, options = {}) {
  const runtime = runtimeOf(db)
  if (!runtime || runtime.mode !== WAKE_MODES.SAFE) return { botId, dshSessionId, delivered: false, attempted: false, reason: 'auto-disabled' }
  const opts = mergedOptions(options, runtime)
  const repos = createChatRepositories(db)
  const now = clockNow(opts, runtime)
  const at = now.toISOString()
  if (repos.wakeFreezes.active(dshSessionId)) return { botId, dshSessionId, delivered: false, attempted: false, reason: 'frozen' }
  const inFlight = repos.wakePending.inFlight(dshSessionId)
  if (inFlight) {
    const timeout = Number(opts.inFlightTimeoutMs ?? opts.timeoutMs) || DEFAULT_IN_FLIGHT_TIMEOUT_MS
    const started = new Date(inFlight.deliveredAt || inFlight.createdAt).getTime()
    if (Number.isFinite(started) && now.getTime() - started > timeout) {
      quarantineDelivery(db, inFlight.id, 'timeout', { elapsedMs: now.getTime() - started, stage: inFlight.stage }, { at })
      return { botId, dshSessionId, delivered: false, attempted: false, reason: 'frozen', deliveryId: inFlight.id }
    }
    return { botId, dshSessionId, delivered: false, attempted: false, reason: 'queued' }
  }
  const pending = repos.wakePending.nextQueued(dshSessionId)
  if (!pending) return { botId, dshSessionId, delivered: false, attempted: false, reason: 'empty' }
  const res = attemptWakeDelivery(db, pending.id, ctx, opts)
  return { ...res, botId: botId || pending.botId, dshSessionId: dshSessionId || pending.dshSessionId }
}

/** 创建宿主 Agent 唤醒分发器：只尝试给定 payload 的目标，不把“调用过”说成“已收到”。 */
export function createAgentWakeDispatcher(ctx, options = {}) {
  return function wakeWithAgents(db, wake) {
    const runtime = runtimeOf(db)
    if (!runtime || runtime.mode !== WAKE_MODES.SAFE) return { skipped: 'auto-disabled', delivered: [], attempted: [], report: [] }
    const opts = mergedOptions(options, runtime)
    const targets = Array.isArray(wake && wake.targets) ? wake.targets : []
    const repos = createChatRepositories(db)
    const report = []
    for (const botId of targets) {
      if (!(wake && wake.channelId && wake.messageId)) { report.push({ botId, attempted: false, delivered: false, reason: 'missing-source' }); continue }
      const row = findBotMainSession(db, botId)
      const dshSessionId = row && (row.dshSessionId || row.dsh_session_id) || ''
      const deliveryId = deliveryIdFor(db.projectId, wake.channelId, wake.messageId, botId)
      let existing = repos.wakePending.get(deliveryId)
      if (!existing) {
        repos.wakePending.add({ id: deliveryId, dshSessionId, botId, channelId: wake.channelId, sourceMessageId: wake.messageId, createdAt: isoNow(opts, runtime) })
        existing = repos.wakePending.get(deliveryId)
      }
      report.push(attemptWakeDelivery(db, deliveryId, ctx, opts))
    }
    return { attempted: report.filter((r) => r.attempted).map((r) => r.botId), delivered: report.filter((r) => r.delivered === true).map((r) => r.botId), report }
  }
}

function ensureScanned(runtime, db) {
  if (!runtime) return
  if (!runtime.scannedDbs) runtime.scannedDbs = new WeakSet()
  if (runtime.scannedDbs.has(db)) return
  runtime.scannedDbs.add(db)
  // 懒扫描只做对账/隔离（在途转核对、旧发件箱补目标）；真正的投递尝试交给本次 flushOutbox 做并逐目标报告。
  try { scanWakeDeliveries(db, runtime.ctx, { ...(runtime.options || {}), skipPump: true }) } catch { /* 单项目扫描失败不阻断安全门 */ }
  try { if (runtime.dbs) runtime.dbs.add(db) } catch { /* */ }
}

/**
 * 事务发件箱投递：默认 off 不改状态、不触达宿主；safe 时按目标独立尝试/重试明确失败且可重试的目标。
 * 父发件箱只有全部目标获得宿主耐久接收证据（或已回复）才标记 sent；失败/排队/待核对/仅尝试过都不算。
 */
export function flushOutbox(db, options = {}) {
  const runtime = runtimeOf(db)
  const repos = createChatRepositories(db)
  const opts = mergedOptions(options, runtime)
  const limit = Math.max(1, Math.min(Number(opts.limit) || 20, 100))
  if (runtime) ensureScanned(runtime, db)
  if (!runtime || runtime.mode !== WAKE_MODES.SAFE) {
    return repos.outbox.listDispatchable(limit).map((row) => ({ id: row.id, dedupeKey: row.dedupeKey, payload: row.payload, skipped: true, reason: 'auto-disabled' }))
  }
  // 先按可控时钟扫描未决超时：超时项冻结，不把排队中的下一条送进同一物理会话。
  try { sweepWakeTimeouts(db, runtime.ctx, opts) } catch { /* */ }
  const at = isoNow(opts, runtime)
  const boxes = repos.outbox.listDispatchable(limit)
  const results = []
  for (const row of boxes) {
    if (row.kind !== 'channel-wake') continue
    // 兼容旧发件箱：按接收者快照补齐独立 delivery 与目标行（旧 sent 不升格为已收到）。
    db.tx(() => {
      ensureOutboxTargets(db, row, repos, at)
    })
    let current = recomputeOutbox(db, row.id, repos, at)
    if (!current || ['sent', 'closed'].includes(current.outbox.state)) continue
    const reports = []
    for (const target of current.targets) {
      // 每轮只看新鲜状态：已收到/已回复/待核对的目标绝不重试。
      const fresh = repos.wakePending.get(target.deliveryId)
      if (!fresh) continue
      const eligible = fresh.state === 'queued' || (fresh.state === 'failed' && fresh.retryable)
      if (!eligible) continue
      reports.push(attemptWakeDelivery(db, fresh.id, runtime.ctx, { ...opts, at: undefined }))
      current = recomputeOutbox(db, row.id, repos, isoNow(opts, runtime))
    }
    if (current) {
      results.push({
        id: row.id, dedupeKey: row.dedupeKey, payload: row.payload,
        result: {
          attempted: reports.filter((r) => r.attempted).map((r) => r.botId),
          delivered: reports.filter((r) => r.delivered === true).map((r) => r.botId),
          report: reports,
        },
        outbox: current.outbox, targets: current.targets,
      })
    }
  }
  return results
}

/** 真实 DSH 事件提交结果（真实形状）后，返回可见候选：只由 type:'text' 块组成。 */
export function createWakeTracker() { return { events: [] } }

/**
 * 受控事件入口（仅 safe 运行态）：按会话/turn/step/type/messageId 或 seq 去重，耐久记录输入与可见候选。
 * assistant/message 只暂存，不消费不放行；成功 turn/end 后由事务提交唯一最终答复；其余进入失败/待核对隔离。
 */
export function handleWakeSessionEvent(db, session, event, ctx, options = {}) {
  const runtime = runtimeOf(db)
  if (!runtime || runtime.mode !== WAKE_MODES.SAFE) return undefined
  const dshSessionId = session && session.id ? String(session.id) : ''
  if (!dshSessionId || !event || typeof event !== 'object') return undefined
  const rawType = event.type
  const isAssistantEnvelope = typeof rawType === 'string' && rawType.startsWith('assistant/')
  if (!RELEVANT_EVENTS.has(rawType) && !isAssistantEnvelope) return undefined
  // 只保存已识别的事件类型；未来/未知的 assistant/* 只记归一化标签，原样载荷不落库。
  const storedEventType = isAssistantEnvelope && rawType !== 'assistant/message' ? 'assistant/unknown' : rawType
  const opts = mergedOptions(options, runtime)
  const repos = createChatRepositories(db)
  // 当前没有在途/待核对的投递：私聊、主动输出、通知一律不落任何正文。
  const relatedBefore = repos.wakePending.listForSession(dshSessionId).filter((d) => ['in_flight', 'review'].includes(d.state) && !d.consumedAt)
  if (relatedBefore.length === 0) return undefined
  // 先按主动计时规则把已过期的在途项冻结，再处理迟到事件：冻结后只留证据，不自动回写。
  try { sweepWakeTimeouts(db, ctx, opts) } catch { /* 超时扫描失败仍按后续条件保护 */ }
  // 无法解析的 assistant 事件即使缺 seq/形状损坏也必须留下整轮失效标记；其余事件仍要求稳定 seq。
  if (!isSafeInt(event.seq) && !isAssistantEnvelope) return undefined
  const eventSeq = isSafeInt(event.seq) ? event.seq : null
  const now = clockNow(opts, runtime)
  const at = now.toISOString()
  const openBefore = repos.wakeTurns.openTurn(dshSessionId)
  let turnForKey = null; let stepForKey = null; let messageIdForKey = null
  if (rawType === 'assistant/message') {
    const d = event.data && typeof event.data === 'object' ? event.data : {}
    // turn 字段本身损坏时归到当前活动 turn；没有活动 turn 就不能把异常扩散到别的轮次。
    turnForKey = isSafeInt(d.turn) ? d.turn : (openBefore ? openBefore.turn : null)
    stepForKey = isSafeInt(d.step) ? d.step : null
    messageIdForKey = d.message && typeof d.message.id === 'string' ? d.message.id : null
  } else if (rawType === 'user/message') {
    turnForKey = openBefore ? openBefore.turn : null
    messageIdForKey = event.data && typeof event.data.id === 'string' ? event.data.id : null
  } else if (rawType === 'agent/inbox/spliced') {
    messageIdForKey = null
  } else if (isAssistantEnvelope) {
    const d = event.data && typeof event.data === 'object' ? event.data : {}
    turnForKey = isSafeInt(d.turn) ? d.turn : (openBefore ? openBefore.turn : null)
    stepForKey = isSafeInt(d.step) ? d.step : null
  } else {
    const d = event.data || {}
    turnForKey = isSafeInt(d.turn) ? d.turn : null
    stepForKey = isSafeInt(d.step) ? d.step : null
  }
  const dedupeKey = [dshSessionId, storedEventType, 't:' + (turnForKey === null ? '' : turnForKey), 's:' + (stepForKey === null ? '' : stepForKey), 'm:' + (messageIdForKey || ''), 'q:' + (eventSeq === null ? '' : eventSeq)].join('|')
  const actions = { commits: [], fails: [], quarantines: [], syncs: new Set() }
  let eventRowId = null
  let processing = 'duplicate'
  try {
    db.tx(() => {
      const ins = repos.wakeEvents.insertOnce({
        dshSessionId, eventType: storedEventType, eventSeq, turn: turnForKey, step: stepForKey,
        messageId: messageIdForKey, dedupeKey, at,
      })
      if (!ins.created) { processing = 'duplicate'; return }
      eventRowId = ins.id
      processing = 'recorded'
      // 活动 turn 内任何其它 assistant/* 事件均视为未知：只留元数据标记并清掉旧候选，整轮待核对。
      if (isAssistantEnvelope && rawType !== 'assistant/message') {
        const turn = turnForKey === null ? undefined : repos.wakeTurns.get(dshSessionId, turnForKey)
        if (!turn || turn.status !== 'open') { processing = 'ignored_assistant_event'; return }
        repos.wakeCandidates.purgeVisibleForTurn(dshSessionId, turn.turn, UNRECOGNIZED_ASSISTANT_EVENT)
        processing = UNRECOGNIZED_ASSISTANT_EVENT
        return
      }
      if (event.type === 'turn/start') {
        const d = event.data || {}
        if (!isSafeInt(d.turn)) { processing = 'invalid_turn_start'; return }
        const priorOpen = repos.wakeTurns.openTurn(dshSessionId)
        if (priorOpen && priorOpen.turn !== d.turn) {
          for (const att of repos.wakeAttempts.listForTurn(dshSessionId, priorOpen.turn)) {
            const del = repos.wakePending.get(att.deliveryId)
            if (del && del.state === 'in_flight') actions.quarantines.push({ deliveryId: del.id, reason: 'turn_boundary_unknown', details: { openTurn: priorOpen.turn, newTurn: d.turn } })
          }
        }
        const existing = repos.wakeTurns.get(dshSessionId, d.turn)
        if (existing && existing.status !== 'open') { processing = 'turn_restart_conflict'; return }
        repos.wakeTurns.ensureOpen(dshSessionId, d.turn, event.seq, at)
        processing = 'turn_started'
        return
      }
      if (event.type === 'step/start' || event.type === 'step/end') {
        const d = event.data || {}
        if (isSafeInt(d.turn) && !repos.wakeTurns.get(dshSessionId, d.turn)) repos.wakeTurns.ensureOpen(dshSessionId, d.turn, null, at)
        processing = 'step_recorded'
        return
      }
      if (event.type === 'agent/inbox/spliced') {
        const inserted = Array.isArray(event.data && event.data.inserted) ? event.data.inserted : []
        let matched = false
        for (const m of inserted) {
          if (!m || typeof m.id !== 'string' || !m.id) continue
          const att = repos.wakeAttempts.byOutboundId(dshSessionId, m.id)
          if (!att) continue
          const del = repos.wakePending.get(att.deliveryId)
          if (!del || !['in_flight', 'review'].includes(del.state) || del.consumedAt) continue
          if (!['prepared', 'submitted', 'host_received'].includes(att.state)) continue
          // 耐久 inbox splice 是宿主接收证据（不是调用返回）。
          repos.wakeAttempts.update(att.id, { state: 'host_received', hostReceivedAt: att.hostReceivedAt || at, updatedAt: at })
          repos.wakePending.markHostReceived(del.id, att.id, at)
          actions.syncs.add(del.id)
          matched = true
        }
        processing = matched ? 'host_receipt' : 'no_matching_receipt'
        return
      }
      if (event.type === 'user/message') {
        const msg = event.data || {}
        const msgId = typeof msg.id === 'string' ? msg.id : null
        // 只保留归一化的已知来源标签；未知来源只存引用（seq/messageId）与 unknown，不落原始来源字符串/正文。
        const sourceKind = sanitizeSourceKind(msg.source && msg.source.kind) || 'unknown'
        const sourceForm = sanitizeSourceForm(msg.source && msg.source.form)
        const open = repos.wakeTurns.openTurn(dshSessionId)
        if (!open) { processing = 'no_open_turn'; return }
        if (sourceKind === 'runtime-context') { processing = 'runtime_context'; return }
        const att = msgId ? repos.wakeAttempts.byOutboundId(dshSessionId, msgId) : undefined
        let ours = false
        let delivery = null
        if (att && sourceKind === 'project-workbench' && ['prepared', 'submitted', 'host_received', 'in_turn', 'unknown'].includes(att.state)) {
          delivery = repos.wakePending.get(att.deliveryId)
          if (delivery && ['in_flight', 'review'].includes(delivery.state) && !delivery.consumedAt) ours = true
        }
        if (ours) {
          const duplicateClaim = att.state === 'in_turn' || (att.turn !== undefined && att.turn !== open.turn)
          const startFresh = !duplicateClaim
          repos.wakeAttempts.update(att.id, {
            state: 'in_turn', turn: open.turn, step: null, claimedAt: att.claimedAt || at,
            hostReceivedAt: att.hostReceivedAt || at, updatedAt: at,
          })
          if (duplicateClaim) repos.wakeTurns.markCompeting(dshSessionId, open.turn, at)
          const inputKey = [dshSessionId, 'input', 't:' + open.turn, 'm:' + (msgId || ''), 'q:' + event.seq].join('|')
          repos.wakeInputs.add({ dshSessionId, turn: open.turn, seq: event.seq, messageId: msgId, sourceKind, sourceForm, isOurs: true, deliveryId: delivery.id, dedupeKey: inputKey, at })
          if (!duplicateClaim || delivery.state === 'in_flight') repos.wakePending.markInTurn(delivery.id, att.id, at)
          actions.syncs.add(delivery.id)
          processing = duplicateClaim ? 'duplicate_ours_input' : (delivery.state === 'review' ? 'ours_in_review' : 'claimed_by_delivery')
        } else {
          const inputKey = [dshSessionId, 'input', 't:' + open.turn, 'm:' + (msgId || ''), 'q:' + event.seq].join('|')
          repos.wakeInputs.add({ dshSessionId, turn: open.turn, seq: event.seq, messageId: msgId, sourceKind, sourceForm, isOurs: false, dedupeKey: inputKey, at })
          repos.wakeTurns.markCompeting(dshSessionId, open.turn, at)
          if (sourceKind === 'user') {
            // 已知直接对话（私聊）混入：不保留该轮任何可见候选正文到频道隔离区。
            repos.wakeCandidates.purgeVisibleForTurn(dshSessionId, open.turn, 'direct_chat_mixed')
            processing = 'direct_user_input'
          } else {
            processing = 'competing_input'
          }
        }
        return
      }
      if (event.type === 'assistant/message') {
        const inspected = inspectAssistantMessage(event)
        if (!inspected.validShape) {
          // 反例：旧候选仍可解析，后续 assistant/message 却坏了。不能只忽略坏事件；整轮失去最终性并清掉旧可见候选。
          const turn = turnForKey === null ? undefined : repos.wakeTurns.get(dshSessionId, turnForKey)
          if (turn && turn.status === 'open') {
            repos.wakeCandidates.purgeVisibleForTurn(dshSessionId, turn.turn, UNRECOGNIZED_ASSISTANT_EVENT)
            processing = UNRECOGNIZED_ASSISTANT_EVENT
          } else {
            processing = 'ignored_invalid_shape'
          }
          return
        }
        const turn = repos.wakeTurns.get(dshSessionId, inspected.turn)
        if (!turn || turn.status !== 'open') { processing = 'ignored_after_end'; return }
        // 标记已存在于本轮：后续即使又来形状正确的助手候选也不再暂存正文，不能靠更大 step 洗掉污点。
        if (repos.wakeEvents.hasOutcome(dshSessionId, inspected.turn, UNRECOGNIZED_ASSISTANT_EVENT)) {
          processing = 'ignored_turn_integrity_failed'
          return
        }
        const attempts = repos.wakeAttempts.listForTurn(dshSessionId, inspected.turn)
        const linked = attempts.map((a) => repos.wakePending.get(a.deliveryId)).filter((d) => d && ['in_flight', 'review'].includes(d.state) && !d.consumedAt)
        if (linked.length === 0) { processing = 'unlinked_ignored'; return }
        if (hasDirectUserInput(repos.wakeInputs.listForTurn(dshSessionId, inspected.turn))) {
          // 私聊混入后的助手输出不是频道候选：不存正文、不进频道隔离区。
          processing = 'ignored_direct_chat'
          return
        }
        const candidateKey = [dshSessionId, 'candidate', 't:' + inspected.turn, 's:' + inspected.step, 'q:' + event.seq, 'm:' + (inspected.messageId || '')].join('|')
        repos.wakeCandidates.add({
          dshSessionId, turn: inspected.turn, step: inspected.step, eventSeq: event.seq, messageId: inspected.messageId,
          deliveryId: linked.length === 1 ? linked[0].id : null,
          // T24：只存允许留存的可见候选正文；工具步/未知块/中断/混合步的文本一律不落库。
          visibleText: inspected.eligible ? inspected.visibleText : '',
          eligible: inspected.eligible, ineligibleReason: inspected.ineligibleReason,
          hasToolCall: inspected.hasToolCall, hasUnknownBlock: inspected.hasUnknownBlock, hasReasoning: inspected.hasReasoning,
          interrupted: inspected.interrupted, dedupeKey: candidateKey, at,
        })
        processing = 'candidate_staged'
        return
      }
      if (event.type === 'turn/end') {
        const ce = classifyTurnEnd(event)
        if (!ce.valid) { processing = 'invalid_turn_end'; return }
        const existing = repos.wakeTurns.get(dshSessionId, ce.turn)
        const attempts = repos.wakeAttempts.listForTurn(dshSessionId, ce.turn)
        const linked = attempts.map((a) => repos.wakePending.get(a.deliveryId)).filter((d) => d && d.state === 'in_flight' && !d.consumedAt)
        if (existing && existing.status !== 'open') {
          processing = 'duplicate_turn_end_conflict'
          for (const d of linked) actions.quarantines.push({ deliveryId: d.id, reason: 'turn_end_conflict', details: { turn: ce.turn, seq: event.seq } })
          return
        }
        repos.wakeTurns.end(dshSessionId, ce.turn, event.seq, ce.reasonKind || 'unknown', 'ended', at)
        if (ce.reasonKind === 'completed') {
          processing = 'turn_completed'
          if (linked.length === 0) { processing = 'turn_completed_no_active_delivery'; return }
          // 活动 turn 曾出现无法解析/未知 assistant 事件：成功结束也不得自动提交，一律待核对并冻结。
          if (repos.wakeEvents.hasOutcome(dshSessionId, ce.turn, UNRECOGNIZED_ASSISTANT_EVENT)) {
            for (const d of linked) actions.quarantines.push({ deliveryId: d.id, reason: UNRECOGNIZED_ASSISTANT_EVENT, details: { turn: ce.turn, eventSeq: ce.seq } })
            processing = 'turn_completed_assistant_event_unrecognized'
            return
          }
          const candidates = repos.wakeCandidates.listForTurn(dshSessionId, ce.turn)
          const inputs = repos.wakeInputs.listForTurn(dshSessionId, ce.turn)
          if (linked.length > 1) {
            for (const d of linked) actions.quarantines.push({ deliveryId: d.id, reason: 'ambiguous_input', details: { turn: ce.turn, multipleDeliveries: linked.length } })
            processing = 'turn_completed_ambiguous'; return
          }
          const delivery = linked[0]
          const att = attempts.find((a) => a.deliveryId === delivery.id) || currentAttemptFor(repos, delivery)
          const ev = evaluateFinalReply({ candidates, inputs })
          if (ev.ok && ev.deliveryId === delivery.id && att && att.id === delivery.attemptId) {
            actions.commits.push({ deliveryId: delivery.id, attemptId: att.id, text: ev.text, turn: ce.turn, step: ev.step, inboundMessageId: ev.input.messageId || null, eventSeq: ev.candidate.eventSeq })
            processing = 'turn_completed_final_ready'
          } else if (['ambiguous_input', 'missing_input', 'ambiguous_final_step', 'direct_chat_mixed'].includes(ev.reason)) {
            actions.quarantines.push({ deliveryId: delivery.id, reason: ev.reason, details: { turn: ce.turn, evaluation: ev.reason } })
            processing = 'turn_completed_needs_review'
          } else {
            actions.fails.push({ deliveryId: delivery.id, attemptId: att && att.id, reason: 'no_final_reply:' + String(ev.reason || 'unknown'), retryable: false })
            processing = 'turn_completed_no_final_reply'
          }
          return
        }
        if (KNOWN_FAILURE_REASONS.includes(ce.reasonKind)) {
          processing = 'turn_failed_' + ce.reasonKind
          for (const d of linked) actions.fails.push({ deliveryId: d.id, attemptId: (attempts.find((a) => a.deliveryId === d.id) || {}).id, reason: 'turn_' + ce.reasonKind, retryable: false })
          return
        }
        processing = 'turn_end_unknown'
        for (const d of linked) actions.quarantines.push({ deliveryId: d.id, reason: 'unknown_turn_end:' + String(ce.reasonKind || 'missing'), details: { turn: ce.turn } })
      }
    })
  } catch (error) {
    processing = 'handler_error'
    return undefined
  }
  if (eventRowId) { try { repos.wakeEvents.setOutcome(eventRowId, processing) } catch { /* */ } }
  for (const id of actions.syncs) { try { syncTargetsForDelivery(db, id, repos, at) } catch { /* */ } }
  // 事务提交后执行提交/失败/隔离（宿主调用已完成，提交成功后才泵下一条）。
  for (const c of actions.commits) {
    let res = null
    try { res = commitFinalReply(db, c) } catch (error) { res = { committed: false, errorCode: error && error.code || 'COMMIT_FAILED', errorMessage: error && error.message } }
    if (res && res.committed) {
      try { pumpAfterRelease(db, ctx, dshSessionId, opts) } catch { /* */ }
      return res.message
    }
    if (res && res.duplicate) return undefined
    if (res && res.reason === 'frozen') continue
    if (res && res.errorCode === 'CHANNEL_ARCHIVED') {
      // 频道已归档：暂存的可见候选也不留在频道隔离区，不允许人工再写回。
      try { repos.wakeCandidates.purgeVisibleForDelivery(c.deliveryId, 'channel_archived') } catch { /* */ }
    }
    try { quarantineDelivery(db, c.deliveryId, 'commit_blocked:' + String(res && (res.errorCode || res.reason) || 'unknown'), { turn: c.turn }, { at }) } catch { /* */ }
  }
  for (const f of actions.fails) {
    let changed = false
    try { changed = failDelivery(db, f.deliveryId, f.attemptId, f.reason, { retryable: f.retryable, at }) } catch { /* */ }
    if (changed) { try { pumpAfterRelease(db, ctx, dshSessionId, opts) } catch { /* */ } }
  }
  for (const q of actions.quarantines) {
    try { quarantineDelivery(db, q.deliveryId, q.reason, q.details || {}, { at }) } catch { /* */ }
  }
  return undefined
}

function pumpAfterRelease(db, ctx, dshSessionId, options) {
  const runtime = runtimeOf(db)
  if (!runtime || runtime.mode !== WAKE_MODES.SAFE) return
  const repos = createChatRepositories(db)
  if (repos.wakeFreezes.active(dshSessionId)) return
  if (repos.wakePending.inFlight(dshSessionId)) return
  const next = repos.wakePending.nextQueued(dshSessionId)
  if (!next) return
  pumpWakeQueue(db, ctx, next.botId, dshSessionId, options)
}

/** 旧导出：不再从单个 assistant/message 文本直接回写；交给受控事件入口，仅 safe 生效。 */
export function handleAssistantReply(db, session, event, ctx, options = {}) {
  const runtime = runtimeOf(db)
  if (!runtime || runtime.mode !== WAKE_MODES.SAFE) return undefined
  if (!event || event.type !== 'assistant/message') return handleWakeSessionEvent(db, session, event, ctx, options)
  const botRow = (() => { try { return store.findSessionByDshId(db, session && session.id) } catch { return undefined } })()
  if (botRow) {
    const member = resolveSessionMember(db, botRow)
    if (!member || member.sessionRole !== 'main') return undefined
  }
  return handleWakeSessionEvent(db, session, event, ctx, options)
}

function handleAssistantEvent(ctx, registry, session, event, options = {}) {
  try {
    // 未知 assistant/* 也必须进入受控入口登记整轮失效标记，不能在这里被白名单静默丢弃。
    const type = event && event.type
    if (!event || !session || !session.id || typeof type !== 'string' || (!RELEVANT_EVENTS.has(type) && !type.startsWith('assistant/'))) return
    const cwd = session.header && session.header.cwd
    const rootInfo = registry && typeof registry.rootForWorkspace === 'function' ? registry.rootForWorkspace(cwd) : undefined
    if (!rootInfo) return
    const db = typeof registry.open === 'function' ? registry.open(rootInfo.root || rootInfo.workspaceId) : undefined
    if (!db) return
    handleWakeSessionEvent(db, session, event, ctx, options)
  } catch { /* 回流失败不影响宿主会话 */ }
}

/** 主动超时扫描：safe 下推进可控时钟即可冻结会话；off 不自动做任何投递。 */
export function sweepWakeTimeouts(db, ctx, options = {}) {
  const runtime = runtimeOf(db)
  if (!runtime || runtime.mode !== WAKE_MODES.SAFE) return { quarantined: [], checked: 0 }
  const opts = mergedOptions(options, runtime)
  const timeout = Number(opts.inFlightTimeoutMs ?? opts.timeoutMs) || DEFAULT_IN_FLIGHT_TIMEOUT_MS
  const now = clockNow(opts, runtime)
  const at = now.toISOString()
  const repos = createChatRepositories(db)
  const quarantined = []
  for (const d of repos.wakePending.listAll()) {
    if (d.state === 'in_flight') {
      const started = new Date(d.deliveredAt || d.createdAt).getTime()
      if (Number.isFinite(started) && now.getTime() - started > timeout) {
        const out = quarantineDelivery(db, d.id, 'timeout', { elapsedMs: now.getTime() - started, stage: d.stage }, { at })
        if (out) quarantined.push(d.id)
      }
    } else if (d.state === 'review') {
      // 冻结跨重启必须仍有效；补齐可能缺失的核对项/冻结行。
      try { quarantineDelivery(db, d.id, d.reviewReason || 'unresolved', {}, { at }) } catch { /* */ }
    }
  }
  return { quarantined, checked: repos.wakePending.listAll().length, at }
}

/** 启动扫描/重启对账：在途一律转待核对并冻结（不盲重发）；safe 且无冻结/无在途时只补泵下一条 queued。 */
export function scanWakeDeliveries(db, ctx, options = {}) {
  const runtime = runtimeOf(db)
  const mode = runtime && runtime.mode === WAKE_MODES.SAFE ? WAKE_MODES.SAFE : WAKE_MODES.OFF
  const opts = mergedOptions(options, runtime)
  const at = isoNow(opts, runtime)
  const repos = createChatRepositories(db)
  const quarantined = []
  for (const d of repos.wakePending.listAll()) {
    if (d.state === 'in_flight') {
      const reason = mode === WAKE_MODES.SAFE ? 'startup_unresolved' : 'automation-disabled-inflight'
      const out = quarantineDelivery(db, d.id, reason, { stage: d.stage, legacy: d.stage === 'legacy_inflight' || !d.attemptId }, { at })
      if (out) quarantined.push(d.id)
    } else if (d.state === 'review') {
      try { quarantineDelivery(db, d.id, d.reviewReason || 'unresolved', {}, { at }) } catch { /* */ }
    }
  }
  // 历史发件箱：补齐目标视图并按真实投递阶段重算，绝不把旧 sent 升格为已收到。
  for (const box of repos.outbox.listDispatchable(100)) {
    try {
      ensureOutboxTargets(db, box, repos, at)
      recomputeOutbox(db, box.id, repos, at)
    } catch { /* */ }
  }
  let pumped = 0
  if (mode === WAKE_MODES.SAFE && ctx && opts.skipPump !== true) {
    const seen = new Set()
    for (const d of repos.wakePending.listAll()) {
      if (d.state !== 'queued' && !(d.state === 'failed' && d.retryable)) continue
      if (!d.dshSessionId || seen.has(d.dshSessionId)) continue
      seen.add(d.dshSessionId)
      if (repos.wakeFreezes.active(d.dshSessionId)) continue
      if (repos.wakePending.inFlight(d.dshSessionId)) continue
      const res = pumpWakeQueue(db, ctx, d.botId, d.dshSessionId, opts)
      if (res && (res.attempted || res.reason === 'queued')) pumped += 1
      if (res && res.attempted) { /* 只为每个会话补一条 */ }
    }
  }
  return { mode, quarantined, pumped, at }
}

/** 在插件入口注册唤醒运行时：默认 off，仅显式 mode:'safe' 启用受限自动化。 */
export function registerWakeHooks(ctx, registry, options = {}) {
  const mode = resolveWakeMode(options)
  const nowOption = options.now
  const runtime = {
    mode, ctx, registry, options: { ...options, mode, now: nowOption },
    scannedDbs: new WeakSet(), dbs: new Set(),
  }
  if (nowOption !== undefined) runtime.options.now = nowOption
  runtime.pumpAfterResume = (database, dshSessionId) => pumpAfterRelease(database, ctx, dshSessionId, runtime.options)
  setActiveWakeRuntime(runtime)
  const unregisterDispatcher = registerWakeDispatcher(createAgentWakeDispatcher(ctx, runtime.options))
  let listener = null
  if (mode === WAKE_MODES.SAFE && ctx && typeof ctx.on === 'function') {
    listener = (session, event) => handleAssistantEvent(ctx, registry, session, event, runtime.options)
    try { ctx.on('session/event', listener) } catch { listener = null }
  }
  const knownDbs = []
  if (registry && typeof registry.listProjects === 'function') {
    try {
      for (const item of registry.listProjects() || []) {
        if (!item || !item.exists) continue
        try {
          const db = registry.open(item.workspaceId !== undefined ? item.workspaceId : item.root)
          if (!db) continue
          setWakeRuntimeForDb(db, runtime)
          runtime.dbs.add(db)
          knownDbs.push(db)
        } catch { /* 单项目打开失败不影响其它项目 */ }
      }
    } catch { /* registry 枚举失败时由后续 flushOutbox 懒扫描 */ }
  }
  // 启动扫描：off 也执行（把旧在途转待核对、保留队列，不投递）。
  for (const db of knownDbs) {
    runtime.scannedDbs.add(db)
    try { scanWakeDeliveries(db, ctx, runtime.options) } catch { /* */ }
  }
  let timer = null
  if (mode === WAKE_MODES.SAFE) {
    const interval = Math.max(200, Number(options.timeoutScanIntervalMs) || 5000)
    timer = setInterval(() => {
      for (const db of runtime.dbs) {
        try { sweepWakeTimeouts(db, ctx, runtime.options) } catch { /* */ }
      }
    }, interval)
    if (timer.unref) timer.unref()
  }
  let disposed = false
  const unregister = () => {
    if (disposed) return
    disposed = true
    if (timer) { try { clearInterval(timer) } catch { /* */ } timer = null }
    unregisterDispatcher()
    if (currentWakeRuntime() === runtime) clearWakeRuntimes()
    if (registry && typeof registry.listProjects === 'function') {
      for (const db of knownDbs) { try { setWakeRuntimeForDb(db, null) } catch { /* */ } }
    }
  }
  try { ctx && ctx.effect ? ctx.effect(() => unregister, 'workbench: wake runtime') : null } catch { /* */ }
  return { unregister, mode, listener }
}
