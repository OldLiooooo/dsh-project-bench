// workbench/application/wake-correlation.js
// ADR-0016 / C1：纯函数——真实 DSH 事件形状的可见性过滤、最终性判定与稳定标识。
// 安全边界：reasoning / tool-call / 未知块的内容绝不从这里流出；只返回 type:'text' 的可见正文与元数据。

import { createHash, randomUUID } from 'node:crypto'

export const WAKE_MODES = Object.freeze({ OFF: 'off', SAFE: 'safe' })
/** 活动 turn 中出现无法解析/不认识的 assistant/* 事件后，整轮只能进入待核对，不能自动或人工确认为最终答复。 */
export const UNRECOGNIZED_ASSISTANT_EVENT = 'assistant_event_unrecognized'

/** 每个接收者独立 deliveryId：项目、频道、源消息、目标 Bot 唯一确定。 */
export function deliveryIdFor(projectId, channelId, sourceMessageId, botId) {
  const digest = createHash('sha256')
    .update(JSON.stringify([String(projectId), String(channelId), String(sourceMessageId), String(botId)]))
    .digest('hex')
  return 'dlv_' + digest.slice(0, 32)
}

export function newAttemptId() { return 'wat_' + randomUUID() }
export function newOutboundMessageId() { return randomUUID() }

export function isSafeInt(value) { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }

/**
 * 严格解析真实 DSH `assistant/message` 事件：
 *   { type:'assistant/message', seq, time, surfaceOp:'append', data:{ turn, step, interrupted?, message:{ id, role:'assistant', content:[...] } } }
 * 只保留 type:'text' 块；reasoning / tool-call / 未知块内容不返回、不记录。裸 data.text 等旧回退一律不认。
 */
export function inspectAssistantMessage(event) {
  const out = {
    validShape: false, visibleText: '', eligible: false, ineligibleReason: null,
    hasToolCall: false, hasUnknownBlock: false, hasReasoning: false, interrupted: false,
    turn: null, step: null, seq: null, messageId: null, surfaceOk: false,
  }
  if (!event || typeof event !== 'object' || event.type !== 'assistant/message') return out
  const data = event.data
  if (!data || typeof data !== 'object') return out
  const seqOk = isSafeInt(event.seq)
  const turnOk = isSafeInt(data.turn)
  const stepOk = isSafeInt(data.step)
  out.seq = seqOk ? event.seq : null
  out.turn = turnOk ? data.turn : null
  out.step = stepOk ? data.step : null
  out.surfaceOk = event.surfaceOp === 'append' && event.ignorable !== true
  const message = data.message
  const roleOk = Boolean(message && typeof message === 'object' && message.role === 'assistant' && Array.isArray(message.content))
  out.messageId = roleOk && typeof message.id === 'string' && message.id ? message.id : null
  out.validShape = Boolean(seqOk && turnOk && stepOk && out.surfaceOk && roleOk)
  if (!roleOk) return out
  out.interrupted = data.interrupted === true
  const parts = []
  for (const block of message.content) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) { out.hasUnknownBlock = true; continue }
    const type = block.type
    if (type === 'text') {
      if (typeof block.text === 'string') {
        const part = block.text.trim()
        if (part) parts.push(part)
      } else {
        out.hasUnknownBlock = true
      }
    } else if (type === 'reasoning') {
      // 只记“存在”，绝不读取/保存其正文。
      out.hasReasoning = true
    } else if (type === 'tool-call' || type === 'tool-use') {
      out.hasToolCall = true
    } else {
      out.hasUnknownBlock = true
    }
  }
  out.visibleText = parts.join('\n')
  let reason = null
  if (!out.validShape) reason = 'invalid_shape'
  else if (out.interrupted) reason = 'interrupted'
  else if (out.hasToolCall) reason = 'tool_call_step'
  else if (out.hasUnknownBlock) reason = 'unknown_block'
  else if (!out.visibleText) reason = 'empty_text'
  out.eligible = reason === null
  out.ineligibleReason = reason
  return out
}

/** 旧导出保留：只返回“可作最终答复”的可见正文；旧形状、reasoning、工具步、未知块一律返回空串。 */
export function extractAssistantText(event) {
  const inspected = inspectAssistantMessage(event)
  return inspected.eligible ? inspected.visibleText : ''
}

/** 解析真实 DSH `turn/end`：只有 reason.kind === 'completed' 才算成功结束。 */
export function classifyTurnEnd(event) {
  if (!event || event.type !== 'turn/end' || !event.data || typeof event.data !== 'object') return { valid: false }
  if (!isSafeInt(event.seq) || !isSafeInt(event.data.turn)) return { valid: false }
  const reason = event.data.reason
  const kind = reason && typeof reason === 'object' && typeof reason.kind === 'string' ? reason.kind : null
  return { valid: true, seq: event.seq, turn: event.data.turn, reasonKind: kind }
}

export const KNOWN_FAILURE_REASONS = Object.freeze(['aborted', 'error', 'max-tokens', 'blocked', 'interrupted', 'cancelled', 'canceled'])

/**
 * 按已验证协议选出唯一最终可见答复：
 *  - 最终步 = 该 turn 里最高的 assistant step（含带工具的中间步，它们永远不入选）；
 *  - 最终步必须恰好只有一条 assistant/message 且该步无工具调用/未知块/中断/非空可见正文；
 *  - 输入集合必须恰好只有这一条投递、无任何竞争输入。
 * 不按正文、时间、in_flight 或“最后一条非空文本”猜测。
 */
/** 已知直接对话（私聊）混入过该 turn：其输出不属于频道，也不进入频道隔离区。 */
export function hasDirectUserInput(inputs = []) {
  return Array.isArray(inputs) && inputs.some((i) => i && !i.isOurs && i.sourceKind === 'user')
}

export function evaluateFinalReply({ candidates = [], inputs = [] } = {}) {
  if (hasDirectUserInput(inputs) || candidates.some((c) => c && c.ineligibleReason === 'direct_chat_mixed' && Number(c.step) === candidates.reduce((m, x) => Math.max(m, Number(x.step)), -1))) {
    return { ok: false, reason: 'direct_chat_mixed' }
  }
  if (!Array.isArray(candidates) || candidates.length === 0) return { ok: false, reason: 'no_candidate' }
  const maxStep = candidates.reduce((m, c) => Math.max(m, Number(c.step)), -1)
  const finalRows = candidates.filter((c) => Number(c.step) === maxStep)
  if (finalRows.length !== 1) return { ok: false, reason: 'ambiguous_final_step', step: maxStep }
  const final = finalRows[0]
  if (!final.eligible) return { ok: false, reason: final.ineligibleReason || 'not_eligible', step: maxStep }
  if (!final.visibleText) return { ok: false, reason: 'empty_text', step: maxStep }
  const ours = inputs.filter((i) => i.isOurs)
  const competing = inputs.filter((i) => !i.isOurs)
  if (competing.length > 0) return { ok: false, reason: 'ambiguous_input', step: maxStep, candidate: final }
  if (ours.length !== 1) return { ok: false, reason: ours.length === 0 ? 'missing_input' : 'ambiguous_input', step: maxStep, candidate: final }
  return {
    ok: true, reason: null, step: maxStep, candidate: final,
    input: ours[0], deliveryId: ours[0].deliveryId || final.deliveryId,
    text: final.visibleText,
  }
}
