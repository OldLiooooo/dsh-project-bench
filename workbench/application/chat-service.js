// workbench/application/chat-service.js
// ADR-0010 §4：Bot 频道 / 群聊 / 消息 / 唤醒目标 / 日程用例。
// 边界：聊天只产生消息与唤醒事件，不直接修改交付状态；不启动 DSH 会话（宿主唤醒适配器在后续切片）。

import { newId, nowIso } from '../host/util.js'
import { domainError, CODES } from '../domain/errors.js'
import { createChatRepositories } from '../storage/chat-repositories.js'
import { isValidCron, isValidTimeZone, normalizeTimeZone, nextScheduleOccurrence, schedulePlanVersion } from '../domain/schedule.js'
import { isHighImpactDecision } from '../domain/decision.js'
import {
  isWakeAutomationEnabled, listWakeDeliveries, listWakeReviews, getWakeReview,
  resolveWakeReview, resumeWakeSession,
} from '../host/wake-control.js'
import { findBotMainSessionRow } from '../host/bot-membership.js'
import { deliveryIdFor } from './wake-correlation.js'

const CHANNEL_KINDS = ['group', 'direct', 'topic']
const MEMBER_TYPES = ['bot', 'human', 'pm']
const SENDER_TYPES = ['bot', 'human', 'system']
const MAX_CONTENT = 8000

// ---- T26 日程/显式联动的策略常量（保守默认；可显式收紧或放宽到硬上限）----
export const SCHEDULE_DEFAULTS = Object.freeze({
  timezone: 'UTC', backlogLimit: 100, maxBacklogLimit: 1000,
  maxCatchUp: 20, maxCatchUpLimit: 100,
  // 超过该迟到阈值视为“停机后的补跑”。低影响日程只补最近一轮；高影响一律不补跑并暂停。
  catchUpAfterMs: 60 * 1000, highImpactMaxLatenessMs: 60 * 1000,
})
export const SCHEDULE_PAUSE_REASONS = Object.freeze({
  BACKLOG_LIMIT: 'backlog_limit_exceeded',
  HIGH_IMPACT_MISSED: 'high_impact_missed',
  INVALID_PLAN: 'schedule_plan_invalid',
})
// 显式联动：rootEventId 固定，maxHops 统计 Bot→Bot 跳数（根消息唤醒为 hop 0），maxBudget 统计整条链的唤醒目标总数。
export const LINKAGE_DEFAULTS = Object.freeze({ maxHops: 4, maxBudget: 8, maxHopsLimit: 32, maxBudgetLimit: 64 })

function wholeNumber(value, { min, max, fallback, field }) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw domainError(CODES.INVALID, field + ' 必须是 ' + min + '-' + max + ' 的整数：' + String(value))
  }
  return n
}

function scheduleTimeZone(value) {
  const raw = value === undefined || value === null || String(value).trim() === '' ? SCHEDULE_DEFAULTS.timezone : value
  try { return normalizeTimeZone(raw) } catch { throw domainError(CODES.INVALID, '无效的 IANA 时区：' + String(value)) }
}

function scheduleBacklogLimit(value, fallback = SCHEDULE_DEFAULTS.backlogLimit) {
  return wholeNumber(value, { min: 1, max: SCHEDULE_DEFAULTS.maxBacklogLimit, fallback, field: 'backlogLimit' })
}

/** 显式联动参数。`budget` 可为数字或 {max|total|limit|maxBudget}；`hop` 仅作首次建链的起点参考，续跳由账本权威计算。 */
export function parseLinkageOptions(input = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const nested = src.linkage && typeof src.linkage === 'object' ? src.linkage : {}
  const rawRoot = src.rootEventId ?? src.root_event_id ?? nested.rootEventId ?? nested.root_event_id
  let rootEventId = null
  if (rawRoot !== undefined && rawRoot !== null && String(rawRoot).trim() !== '') {
    rootEventId = String(rawRoot).trim()
    if (rootEventId.length > 200) throw domainError(CODES.INVALID, 'rootEventId 过长（>200）')
  }
  const budgetRaw = nested.maxBudget ?? nested.max_budget ?? src.maxBudget ?? src.max_budget ?? src.totalBudget ?? src.budgetLimit ?? src.budget
  const budgetObj = budgetRaw && typeof budgetRaw === 'object' ? budgetRaw : null
  const maxBudgetRaw = budgetObj ? (budgetObj.maxBudget ?? budgetObj.max ?? budgetObj.total ?? budgetObj.limit) : budgetRaw
  const maxHopsRaw = nested.maxHops ?? nested.max_hops ?? src.maxHops ?? src.max_hops ?? src.hopLimit ?? (budgetObj ? budgetObj.maxHops : undefined)
  const hopRaw = nested.hop ?? src.hop ?? src.hops ?? src.hopCount ?? src.hop_count
  return {
    rootEventId,
    maxHops: wholeNumber(maxHopsRaw, { min: 0, max: LINKAGE_DEFAULTS.maxHopsLimit, fallback: LINKAGE_DEFAULTS.maxHops, field: 'maxHops' }),
    maxBudget: wholeNumber(maxBudgetRaw, { min: 1, max: LINKAGE_DEFAULTS.maxBudgetLimit, fallback: LINKAGE_DEFAULTS.maxBudget, field: 'maxBudget' }),
    hop: wholeNumber(hopRaw, { min: 0, max: LINKAGE_DEFAULTS.maxHopsLimit, fallback: null, field: 'hop' }),
  }
}

/** 对外展示的调用链视图（只含不透明 ID、Bot、跳数、时间与预算计数，不含任何正文）。 */
export function wakeLinkageView(row) {
  if (!row) return null
  const status = row.status || 'active'
  return {
    rootEventId: row.rootEventId, status, paused: status === 'paused',
    reasons: Array.isArray(row.reasons) ? [...row.reasons] : [],
    maxHops: Number(row.maxHops), maxBudget: Number(row.maxBudget),
    currentHop: Number(row.currentHop || 0), usedBudget: Number(row.usedBudget || 0),
    remainingBudget: Math.max(0, Number(row.maxBudget) - Number(row.usedBudget || 0)),
    remainingHops: Math.max(0, Number(row.maxHops) - Number(row.currentHop || 0)),
    steps: Array.isArray(row.steps) ? row.steps.map((s) => ({ ...s })) : [],
    createdAt: row.createdAt, updatedAt: row.updatedAt, ...(row.pausedAt ? { pausedAt: row.pausedAt } : {}),
  }
}

/** 高影响判定：显式标记优先，其余复用 ADR-0015 的保守文本/标签规则；仅用于“停机后是否补跑”。 */
function isHighImpactSchedule(fields, flags = {}) {
  if (flags.highImpact === true || flags.irreversible === true) return true
  return isHighImpactDecision({
    title: fields.name || '', question: fields.prompt || '',
    impactLevel: flags.impactLevel, riskLevel: flags.riskLevel, impact: flags.impact,
    category: flags.category, tags: flags.tags, labels: flags.labels,
  })
}

function text(value, field, max = 200) {
  const out = String(value === undefined || value === null ? '' : value).trim()
  if (!out) throw domainError(CODES.INVALID, field + ' 不能为空')
  if (out.length > max) throw domainError(CODES.INVALID, field + ' 过长（>' + max + '）')
  return out
}

function normalizeMentions(list) {
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    const id = String(item === undefined || item === null ? '' : item).trim().replace(/^@/, '')
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

/** 把 flushOutbox 结果映射回某条消息的 wakeReport（兼容旧调用方字段）。 */
function wakeReportFor(flushed, messageId) {
  const hits = (Array.isArray(flushed) ? flushed : []).filter((e) => e && e.payload && e.payload.messageId === messageId)
  if (hits.length === 0) return null
  const withResult = hits.filter((e) => e.result)
  if (withResult.length === 0) return { delivered: [], attempted: [], report: [], skipped: true, reason: hits[0].reason || 'auto-disabled' }
  return {
    attempted: withResult.flatMap((e) => (Array.isArray(e.result.attempted) ? e.result.attempted : [])),
    delivered: withResult.flatMap((e) => (Array.isArray(e.result.delivered) ? e.result.delivered : [])),
    report: withResult.flatMap((e) => (Array.isArray(e.result.report) ? e.result.report : [])),
  }
}

/**
 * 纯函数：计算一条消息应唤醒哪些 Bot。
 * @param {object} input { channel, members, message, bots? }
 */
export function resolveWakeTargets(input) {
  const { channel, members = [], message, bots = [] } = input || {}
  if (!channel || channel.status !== 'active') return []
  if (!message || message.senderType === 'system') return []
  const botMembers = members.filter((m) => m.memberType === 'bot').map((m) => m.memberId)
  const senderBot = message.senderType === 'bot' ? message.senderId : undefined
  let candidates = []
  if (channel.kind === 'direct') {
    candidates = botMembers
  } else {
    const mentions = new Set((message.mentions || []).map((m) => String(m).replace(/^@/, '').toLowerCase()))
    const nameOf = new Map()
    for (const b of bots || []) {
      if (b && b.id && b.displayName) nameOf.set(b.id, String(b.displayName).toLowerCase())
    }
    candidates = botMembers.filter((id) => {
      if (mentions.has(String(id).toLowerCase())) return true
      const name = nameOf.get(id)
      return Boolean(name && mentions.has(name))
    })
  }
  return [...new Set(candidates.filter((id) => id !== senderBot))]
}

export function createChatService(db, options = {}) {
  const repos = options.repos || createChatRepositories(db)
  const botRegistry = options.botRegistry

  function channelOf(id) {
    const channel = repos.channels.get(id)
    if (!channel) throw domainError(CODES.NOT_FOUND, '频道不存在：' + String(id))
    return channel
  }

  /** 发送事务内：为每个接收者落独立 deliveryId 与发件箱目标快照；只排队，不调用宿主。 */
  function enqueueWakeTargets(channel, message, targets, at = nowIso(), dedupeKey = 'message:' + message.id) {
    const outbox = repos.outbox.add({
      dedupeKey, kind: 'channel-wake',
      payload: { channelId: channel.id, channelName: channel.name, messageId: message.id, senderId: message.senderId, content: message.content, targets: [...targets] },
      createdAt: at,
    })
    const outboxId = outbox.id || repos.outbox.getByDedupe(dedupeKey)?.id
    for (const botId of targets) {
      let row
      try { row = findBotMainSessionRow(db, botId) } catch { row = undefined }
      const dshSessionId = row && (row.dshSessionId || row.dsh_session_id) || ''
      const deliveryId = deliveryIdFor(db.projectId, channel.id, message.id, botId)
      repos.wakePending.add({ id: deliveryId, dshSessionId, botId, channelId: channel.id, sourceMessageId: message.id, createdAt: at })
      repos.outboxTargets.add({ outboxId, botId, deliveryId, channelId: channel.id, sourceMessageId: message.id, at })
    }
    return outbox
  }

  function listChannels() {
    return repos.channels.list().map((c) => {
      const members = repos.members.list(c.id)
      return { ...c, members, memberCount: members.length }
    })
  }

  function createChannel(input = {}) {
    const name = text(input.name, '频道名', 80)
    const kind = CHANNEL_KINDS.includes(input.kind) ? input.kind : 'group'
    const creator = input.createdBy
      ? (typeof input.createdBy === 'string'
          ? { memberType: 'human', memberId: input.createdBy }
          : { memberType: input.createdBy.memberType || 'human', memberId: input.createdBy.memberId })
      : null
    const channel = {
      id: newId('chan'), projectId: db.projectId, kind, name,
      purpose: String(input.purpose || '').trim().slice(0, 500),
      status: 'active', createdBy: creator ? creator.memberId : undefined,
      createdAt: nowIso(), updatedAt: nowIso(),
    }
    // 事务边界：频道 + 成员 + 事件要么全部成功，要么全部回滚（成员不存在时不留残留频道）。
    return db.tx(() => {
      repos.channels.save(channel)
      for (const m of Array.isArray(input.members) ? input.members : []) {
        addMember({ channelId: channel.id, ...m, silent: true })
      }
      if (creator && creator.memberId && !repos.members.isMember(channel.id, creator.memberType, creator.memberId)) {
        addMember({ channelId: channel.id, memberType: creator.memberType, memberId: creator.memberId, role: 'owner', silent: true })
      }
      db.appendEvent({ kind: 'channel/create', subjectType: 'bot_channel', subjectId: channel.id, payload: { name: channel.name, kind: channel.kind } })
      return channel
    })
  }

  function addMember(input = {}) {
    const channel = channelOf(input.channelId)
    const memberType = MEMBER_TYPES.includes(input.memberType) ? input.memberType : null
    if (!memberType) throw domainError(CODES.INVALID, 'memberType 必须是 bot/human/pm')
    const memberId = text(input.memberId, 'memberId', 120)
    if (memberType === 'bot' && botRegistry && typeof botRegistry.get === 'function' && !botRegistry.get(memberId)) {
      throw domainError(CODES.NOT_FOUND, '未知 Bot：' + memberId)
    }
    const role = input.role === 'owner' ? 'owner' : 'member'
    const member = repos.members.add({ channelId: channel.id, memberType, memberId, role, joinedAt: nowIso() })
    if (!input.silent) {
      db.appendEvent({ kind: 'channel/member-add', subjectType: 'bot_channel', subjectId: channel.id, payload: { memberType, memberId, role } })
    }
    return member
  }

  function postMessage(input = {}) {
    const channel = channelOf(input.channelId)
    if (channel.status !== 'active') throw domainError(CODES.INVALID, '频道已归档：' + channel.id)
    const senderType = SENDER_TYPES.includes(input.senderType) ? input.senderType : 'human'
    const senderId = text(input.senderId, 'senderId', 120)
    const content = text(input.content, '消息内容', MAX_CONTENT)
    if (senderType === 'bot' && !repos.members.isMember(channel.id, 'bot', senderId)) {
      throw domainError(CODES.PERMISSION_DENIED, 'Bot ' + senderId + ' 不是频道成员，不能发言')
    }
    // 联动参数先校验（非法时不写消息）；普通人类消息不传联动字段时保持原语义。
    const linkageInput = parseLinkageOptions(input)
    // 显式 Bot 联动的根必须已存在且属于本频道，且已有服务端建立的预算账本。
    // Bot 不能靠换 rootEventId / 自行给一个大 maxBudget 开新链；只有人类/系统发起的根消息才能建链并选择预算。
    if (senderType === 'bot' && linkageInput.rootEventId) {
      const rootRow = repos.messages.get(linkageInput.rootEventId)
      const rootChain = repos.wakeLinkages.get(linkageInput.rootEventId)
      if (!rootRow || rootRow.channelId !== channel.id || !rootChain) {
        throw domainError(CODES.INVALID, 'Bot 显式联动必须指向本频道已存在且有预算账本的根消息；不能自定新根/新预算', { field: 'rootEventId', reason: 'LINKAGE_ROOT_UNKNOWN' })
      }
    }
    // 线程扁平化：回复某条回复时，reply_to 归到线程根消息。
    let replyTo = input.replyTo ? String(input.replyTo) : undefined
    if (replyTo) {
      const target = repos.messages.get(replyTo)
      if (!target || target.channelId !== channel.id) throw domainError(CODES.NOT_FOUND, '回复的消息不存在或不在本频道：' + replyTo)
      replyTo = target.replyTo || target.id
    }
    const message = {
      id: newId('msg'), projectId: db.projectId, channelId: channel.id,
      senderType, senderId, content, mentions: normalizeMentions(input.mentions),
      replyTo, createdAt: nowIso(),
    }
    let wakeTargets = []
    let wakeSuppressed = null
    let linkageRow = null
    // 事务边界：消息 + 联动预算账本 + 事件 + 发件箱同事务；宿主投递在提交之后。
    db.tx(() => {
      const members = repos.members.list(channel.id)
      const bots = botRegistry && typeof botRegistry.list === 'function' ? botRegistry.list() : []
      const rawTargets = resolveWakeTargets({ channel, members, message, bots })
      if (rawTargets.length > 0) {
        // T26：自动回复（commitFinalReply）根本不走 postMessage，也不入队唤醒。
        // 这里只处理显式发言：Bot 要触发下一跳，必须携带 rootEventId；否则不唤醒任何 Bot。
        if (senderType === 'bot' && !linkageInput.rootEventId) {
          wakeSuppressed = { reason: 'linkage_required', targets: [...rawTargets] }
        } else {
          const rootEventId = linkageInput.rootEventId || message.id
          const existing = repos.wakeLinkages.get(rootEventId)
          const at = message.createdAt
          const chain = existing
            ? { ...existing, reasons: [...(existing.reasons || [])], steps: [...(existing.steps || [])] }
            : {
                rootEventId, status: 'active', reasons: [], maxHops: linkageInput.maxHops, maxBudget: linkageInput.maxBudget,
                // 仅 Bot 显式建链且携带 hop 时把它当起点；续跳永远由账本 currentHop+1 权威计算，不信任调用方跳数。
                currentHop: senderType === 'bot' && linkageInput.hop !== null ? Math.max(0, linkageInput.hop - 1) : 0,
                usedBudget: 0, steps: [], createdAt: at, updatedAt: at,
              }
          // 同一 rootEventId 的预算/跳数上限在首次建链后不可被后续消息擅自放宽。
          const nextHop = senderType === 'bot' ? chain.currentHop + 1 : 0
          const needed = rawTargets.length
          let blockReason = null
          const reached = []
          if (chain.status === 'paused') blockReason = 'linkage_paused'
          else if (nextHop > chain.maxHops) { blockReason = 'max_hops_exceeded'; reached.push('max_hops_exceeded') }
          else if (chain.usedBudget + needed > chain.maxBudget) { blockReason = 'budget_exhausted'; reached.push('budget_exhausted') }
          if (blockReason) {
            // 记录被抑制的调用尝试（供展示完整调用链），不增加已用预算、不写发件箱。
            let seq = chain.steps.length + 1
            for (const botId of rawTargets) {
              chain.steps.push({
                seq: seq++, hop: nextHop, fromType: senderType, fromId: senderId, toBotId: botId,
                messageId: message.id, channelId: channel.id, status: 'suppressed', reason: blockReason, at,
              })
            }
            chain.updatedAt = at
            if (chain.status !== 'paused') {
              chain.status = 'paused'; chain.pausedAt = at
              chain.reasons = [...new Set([...(chain.reasons || []), ...(reached.length ? reached : [blockReason])])]
            }
            linkageRow = repos.wakeLinkages.save(chain)
            if (chain.status === 'paused' && reached.length > 0) {
              db.appendEvent({ kind: 'channel/linkage-paused', subjectType: 'bot_channel', subjectId: channel.id, payload: wakeLinkageView(linkageRow) })
            }
            wakeSuppressed = { reason: blockReason, targets: [...rawTargets], rootEventId }
          } else {
            wakeTargets = [...rawTargets]
            const nextUsed = chain.usedBudget + needed
            const nextCurrentHop = Math.max(chain.currentHop, nextHop)
            let seq = chain.steps.length + 1
            for (const botId of rawTargets) {
              const deliveryId = deliveryIdFor(db.projectId, channel.id, message.id, botId)
              chain.steps.push({
                seq: seq++, hop: nextHop, fromType: senderType, fromId: senderId, toBotId: botId,
                messageId: message.id, channelId: channel.id, deliveryId, status: 'woken', at,
              })
            }
            chain.usedBudget = nextUsed; chain.currentHop = nextCurrentHop; chain.updatedAt = at; chain.status = 'active'
            const limitsHit = []
            if (nextUsed >= chain.maxBudget) limitsHit.push('budget_exhausted')
            if (nextCurrentHop >= chain.maxHops) limitsHit.push('max_hops_exceeded')
            if (limitsHit.length > 0) {
              chain.status = 'paused'; chain.pausedAt = at
              chain.reasons = [...new Set([...(chain.reasons || []), ...limitsHit])]
            }
            linkageRow = repos.wakeLinkages.save(chain)
            if (limitsHit.length > 0) {
              db.appendEvent({ kind: 'channel/linkage-paused', subjectType: 'bot_channel', subjectId: channel.id, payload: wakeLinkageView(linkageRow) })
            }
          }
          message.linkage = {
            rootEventId, hop: nextHop, maxHops: chain.maxHops, maxBudget: chain.maxBudget,
            usedBudget: chain.usedBudget, status: linkageRow.status,
            ...(wakeSuppressed ? { suppressed: wakeSuppressed.reason } : {}),
          }
        }
      }
      repos.messages.save(message)
      db.appendEvent({
        kind: 'message/post', subjectType: 'bot_channel', subjectId: channel.id,
        payload: { messageId: message.id, senderType, senderId, mentions: message.mentions, ...(message.linkage ? { linkage: message.linkage } : {}) },
      })
      if (wakeTargets.length > 0) {
        db.appendEvent({
          kind: 'channel/wake', subjectType: 'bot_channel', subjectId: channel.id,
          payload: { channelId: channel.id, messageId: message.id, targets: wakeTargets, ...(message.linkage ? { linkage: message.linkage } : {}) },
        })
        enqueueWakeTargets(channel, message, wakeTargets, message.createdAt)
      }
      if (wakeSuppressed) {
        db.appendEvent({
          kind: wakeSuppressed.reason === 'linkage_required' ? 'channel/wake-suppressed' : 'channel/linkage-blocked',
          subjectType: 'bot_channel', subjectId: channel.id,
          payload: { channelId: channel.id, messageId: message.id, fromType: senderType, fromId: senderId, targets: wakeSuppressed.targets, reason: wakeSuppressed.reason, ...(wakeSuppressed.rootEventId ? { rootEventId: wakeSuppressed.rootEventId } : {}), ...(message.linkage || {}) },
        })
      }
    })
    let wakeReport = null
    if (wakeTargets.length > 0 && typeof options.flushOutbox === 'function') {
      try {
        const flushed = options.flushOutbox()
        wakeReport = wakeReportFor(flushed, message.id)
      } catch { /* 发件箱投递失败不阻断发消息 */ }
    }
    return {
      message, wakeTargets, wakeReport,
      ...(wakeSuppressed ? { wakeSuppressed } : {}),
      ...(linkageRow ? { linkage: { ...wakeLinkageView(linkageRow), ...(message.linkage ? { hop: message.linkage.hop, messageStatus: message.linkage.status, ...(message.linkage.suppressed ? { suppressed: message.linkage.suppressed } : {}) } : {}) } } : {}),
    }
  }

  function listMessages(input = {}) {
    const channel = channelOf(input.channelId)
    return repos.messages.list(channel.id, { limit: input.limit, before: input.before })
  }

  function listThread(input = {}) {
    const channel = channelOf(input.channelId)
    const rootId = text(input.rootMessageId, 'rootMessageId', 120)
    const all = repos.messages.listThread(channel.id, rootId)
    const root = all.find((m) => m.id === rootId)
    if (!root) throw domainError(CODES.NOT_FOUND, '根消息不存在：' + rootId)
    return { root, replies: all.filter((m) => m.id !== rootId) }
  }

  function markRead(input = {}) {
    const channel = channelOf(input.channelId)
    const memberType = MEMBER_TYPES.includes(input.memberType) ? input.memberType : 'human'
    const memberId = text(input.memberId, 'memberId', 120)
    let messageId = input.messageId || undefined
    if (!messageId) {
      const latest = repos.messages.list(channel.id, { limit: 1 })
      messageId = latest.length ? latest[latest.length - 1].id : undefined
    }
    const rec = repos.reads.mark({ channelId: channel.id, memberType, memberId, messageId, at: input.at || nowIso() })
    db.appendEvent({ kind: 'channel/read', subjectType: 'bot_channel', subjectId: channel.id, payload: { memberType, memberId, lastReadMessageId: messageId } })
    return rec
  }

  function listReads(channelId) {
    const channel = channelOf(channelId)
    return repos.reads.list(channel.id)
  }

  function unreadCount(input = {}) {
    const channel = channelOf(input.channelId)
    const memberType = input.memberType || 'human'
    const memberId = String(input.memberId || '')
    const rec = memberId ? repos.reads.get(channel.id, memberType, memberId) : undefined
    const msgs = repos.messages.list(channel.id, { limit: 200 })
    return msgs.filter((m) => {
      if (m.senderType === memberType && m.senderId === memberId) return false
      return !rec || m.createdAt > rec.lastReadAt
    }).length
  }

  function validateScheduleBot(botId) {
    if (botRegistry && typeof botRegistry.get === 'function' && !botRegistry.get(botId)) {
      throw domainError(CODES.NOT_FOUND, '未知 Bot：' + botId)
    }
  }

  /** 校验并生成可执行计划字段（create / edit 共用）。 */
  function buildSchedulePlan(input, now, base = null) {
    const at = now instanceof Date ? now : new Date(now)
    if (Number.isNaN(at.getTime())) throw domainError(CODES.INVALID, '日程时间基准非法')
    const name = text(input.name, '日程名称', 120)
    const botId = text(input.botId, 'botId', 120)
    validateScheduleBot(botId)
    const prompt = text(input.prompt, '提示词', 4000)
    const kind = input.kind === 'cron' ? 'cron' : 'once'
    const timezone = scheduleTimeZone(input.timezone)
    const backlogLimit = scheduleBacklogLimit(input.backlogLimit ?? input.maxBacklog ?? (base && base.backlogLimit))
    let cron = null
    let runAt = null
    let nextRunAt = null
    if (kind === 'once') {
      const d = new Date(input.runAt)
      if (!input.runAt || Number.isNaN(d.getTime())) throw domainError(CODES.INVALID, '一次性日程需要合法的 runAt（ISO 时间）')
      runAt = d.toISOString()
      nextRunAt = runAt
    } else {
      if (!isValidCron(input.cron)) throw domainError(CODES.INVALID, 'cron 表达式非法（需 5 段）：' + String(input.cron || ''))
      cron = String(input.cron).trim().replace(/\s+/g, ' ')
      nextRunAt = nextScheduleOccurrence(cron, at, timezone)
      if (!nextRunAt) throw domainError(CODES.INVALID, 'cron 表达式在可预见时间内没有触发点：' + cron)
    }
    if (input.channelId) channelOf(input.channelId)
    return {
      name, botId, prompt, kind, cron, runAt, timezone, nextRunAt, backlogLimit,
      channelId: input.channelId || undefined,
      highImpact: isHighImpactSchedule({ name, prompt }, input),
    }
  }

  function createSchedule(input = {}, now = new Date()) {
    const plan = buildSchedulePlan(input, now)
    const schedule = {
      id: newId('sched'), projectId: db.projectId, ...plan,
      status: 'active', lastRunAt: null, createdBy: input.createdBy || undefined,
      createdAt: nowIso(), updatedAt: nowIso(),
    }
    repos.schedules.save(schedule)
    db.appendEvent({
      kind: 'schedule/create', subjectType: 'bot_schedule', subjectId: schedule.id,
      payload: { name: schedule.name, botId: schedule.botId, kind: schedule.kind, nextRunAt: schedule.nextRunAt, timezone: schedule.timezone, planVersion: schedule.planVersion, highImpact: schedule.highImpact, backlogLimit: schedule.backlogLimit },
    })
    return schedule
  }

  function pauseSchedule(id, reason = 'manual') {
    const s = repos.schedules.get(id)
    if (!s) throw domainError(CODES.NOT_FOUND, '日程不存在：' + String(id))
    if (s.status !== 'active') throw domainError(CODES.INVALID, '只有 active 日程可以暂停，当前：' + s.status)
    s.status = 'paused'; s.pauseReason = String(reason || 'manual'); s.updatedAt = nowIso()
    repos.schedules.save(s)
    db.appendEvent({ kind: 'schedule/paused', subjectType: 'bot_schedule', subjectId: s.id, payload: { reason: s.pauseReason, planVersion: s.planVersion } })
    return s
  }

  function resumeSchedule(id, now = new Date()) {
    const s = repos.schedules.get(id)
    if (!s) throw domainError(CODES.NOT_FOUND, '日程不存在：' + String(id))
    if (s.status !== 'paused') throw domainError(CODES.INVALID, '只有 paused 日程可以恢复，当前：' + s.status)
    const at = now instanceof Date ? now : new Date(now)
    if (Number.isNaN(at.getTime())) throw domainError(CODES.INVALID, '恢复时间基准非法')
    const timezone = scheduleTimeZone(s.timezone)
    if (s.kind === 'cron') {
      // 显式恢复只从当下重新计算未来触发点：不补跑暂停/停机期间的周期。
      const next = nextScheduleOccurrence(s.cron, at, timezone)
      if (!next) throw domainError(CODES.INVALID, 'cron 表达式没有未来触发点')
      s.nextRunAt = next
    } else {
      const runAtMs = new Date(s.runAt).getTime()
      // 一次性日程：人工显式恢复后才允许补这一次（仍不是自动补跑）。
      s.nextRunAt = runAtMs > at.getTime() ? s.runAt : at.toISOString()
    }
    const previousPauseReason = s.pauseReason || null
    s.status = 'active'; s.pauseReason = undefined; s.timezone = timezone; s.updatedAt = nowIso()
    s.planVersion = schedulePlanVersion(s)
    repos.schedules.save(s)
    db.appendEvent({ kind: 'schedule/resumed', subjectType: 'bot_schedule', subjectId: s.id, payload: { nextRunAt: s.nextRunAt, timezone: s.timezone, planVersion: s.planVersion, previousPauseReason } })
    return s
  }

  function cancelSchedule(id) {
    const s = repos.schedules.get(id)
    if (!s) throw domainError(CODES.NOT_FOUND, '日程不存在：' + String(id))
    if (s.status === 'completed' || s.status === 'cancelled') throw domainError(CODES.INVALID, '日程已是终态：' + s.status)
    // 只关闭未来触发；已产生的消息、投递尝试、Run 记录保留为外部事实，不回收不删除。
    s.status = 'cancelled'; s.nextRunAt = null; s.updatedAt = nowIso()
    repos.schedules.save(s)
    db.appendEvent({ kind: 'schedule/cancelled', subjectType: 'bot_schedule', subjectId: s.id, payload: { planVersion: s.planVersion } })
    return s
  }

  /** 编辑计划：只允许 active/paused；重新校验并生成新计划版本，旧 due 的提交会因版本不符被拒绝。 */
  function editSchedule(id, patch = {}, now = new Date()) {
    const s = repos.schedules.get(id)
    if (!s) throw domainError(CODES.NOT_FOUND, '日程不存在：' + String(id))
    if (s.status === 'completed' || s.status === 'cancelled') throw domainError(CODES.INVALID, '日程已是终态，不能编辑：' + s.status)
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw domainError(CODES.INVALID, '编辑内容必须是对象')
    const allowed = ['name', 'prompt', 'botId', 'channelId', 'kind', 'cron', 'runAt', 'timezone', 'highImpact', 'backlogLimit', 'maxBacklog', 'impactLevel', 'riskLevel', 'impact', 'category', 'tags', 'labels', 'irreversible']
    const changed = allowed.filter((k) => Object.prototype.hasOwnProperty.call(patch, k))
    if (changed.length === 0) throw domainError(CODES.INVALID, '没有可编辑的日程字段')
    const beforeVersion = s.planVersion || schedulePlanVersion(s)
    // 先合并出完整候选计划再统一走 create 同款校验；未提供的字段沿用现值。
    const kind = Object.prototype.hasOwnProperty.call(patch, 'kind') ? patch.kind : s.kind
    const merged = {
      name: Object.prototype.hasOwnProperty.call(patch, 'name') ? patch.name : s.name,
      prompt: Object.prototype.hasOwnProperty.call(patch, 'prompt') ? patch.prompt : s.prompt,
      botId: Object.prototype.hasOwnProperty.call(patch, 'botId') ? patch.botId : s.botId,
      channelId: Object.prototype.hasOwnProperty.call(patch, 'channelId') ? patch.channelId : s.channelId,
      kind, timezone: Object.prototype.hasOwnProperty.call(patch, 'timezone') ? patch.timezone : s.timezone,
      cron: kind === 'cron' ? (Object.prototype.hasOwnProperty.call(patch, 'cron') ? patch.cron : s.cron) : null,
      runAt: kind === 'once' ? (Object.prototype.hasOwnProperty.call(patch, 'runAt') ? patch.runAt : s.runAt) : null,
      backlogLimit: Object.prototype.hasOwnProperty.call(patch, 'backlogLimit') ? patch.backlogLimit
        : (Object.prototype.hasOwnProperty.call(patch, 'maxBacklog') ? patch.maxBacklog : s.backlogLimit),
    }
    const touchesImpactText = ['name', 'prompt'].some((k) => Object.prototype.hasOwnProperty.call(patch, k))
    const touchesImpactFlags = ['highImpact', 'impactLevel', 'riskLevel', 'impact', 'category', 'tags', 'labels', 'irreversible'].some((k) => Object.prototype.hasOwnProperty.call(patch, k))
    merged.highImpact = isHighImpactSchedule({ name: merged.name, prompt: merged.prompt }, patch) || (!touchesImpactText && !touchesImpactFlags && s.highImpact === true)
    const plan = buildSchedulePlan(merged, now, s)
    Object.assign(s, plan)
    s.updatedAt = nowIso()
    repos.schedules.save(s)
    db.appendEvent({
      kind: 'schedule/updated', subjectType: 'bot_schedule', subjectId: s.id,
      payload: { changed, beforePlanVersion: beforeVersion, planVersion: s.planVersion, nextRunAt: s.nextRunAt, timezone: s.timezone, highImpact: s.highImpact, backlogLimit: s.backlogLimit },
    })
    return s
  }

  /**
   * 触发所有到期日程（幂等：同一 (schedule, due_at) 只触发一次）。
   * 默认 off 直接返回；safe 下在事务内重读计划，校验 planVersion/status/nextRunAt 后：
   *  - IANA 时区计算下一次；缺失墙钟跳过、重复墙钟只算一次（domain/schedule.js）。
   *  - 停机跨多个周期只触发最近一轮，更早周期记 skipped_missed，不补发消息/宿主。
   *  - 错过的周期数超过 backlogLimit → 暂停并记 backlog_limit_exceeded。
   *  - 高影响日程晚于 highImpactMaxLatenessMs 或跨周期 → 不补跑，暂停并记 high_impact_missed。
   *  - 每轮最多补跑 maxCatchUp 个日程，其余留待下轮（积压上限）。
   *  - 触发/消息/投递/Run 分开返回；schedule fired 只表示触发，不表示任务成功。
   */
  function tickSchedules(input = {}) {
    // 默认安全关闭：不触发到期日程、不自动发频道消息、不写发件箱；日程保持原状留待显式安全模式。
    if (!isWakeAutomationEnabled(db)) return { fired: 0, skipped: 0, schedules: [], automation: 'disabled' }
    const nowDate = input.now ? new Date(input.now) : new Date(nowIso())
    if (Number.isNaN(nowDate.getTime())) throw domainError(CODES.INVALID, 'tickSchedules 的 now 非法')
    const nowMs = nowDate.getTime()
    const nowIsoStr = nowDate.toISOString()
    const maxCatchUpRaw = input.maxCatchUp ?? input.catchUpLimit ?? input.maxBacklog ?? input.backlogLimit
    const maxCatchUp = wholeNumber(maxCatchUpRaw, { min: 1, max: SCHEDULE_DEFAULTS.maxCatchUpLimit, fallback: SCHEDULE_DEFAULTS.maxCatchUp, field: 'maxCatchUp' })
    const fired = []
    const deferred = []
    const paused = []
    const errors = []
    let skipped = 0
    let caughtUpFired = 0
    const due = repos.schedules.due(nowIsoStr, input.limit)
    for (const snapshot of due) {
      let outcome = null
      try {
        outcome = db.tx(() => {
          // 提交前重核：以事务内新读到的行与计划版本为准；选取后的编辑/暂停/撤销/推进一律使本快照失效。
          const fresh = repos.schedules.get(snapshot.id)
          if (!fresh || fresh.status !== 'active' || !fresh.nextRunAt) return { kind: 'stale' }
          if (fresh.nextRunAt !== snapshot.nextRunAt) return { kind: 'stale' }
          const selectedMs = new Date(snapshot.nextRunAt).getTime()
          if (!Number.isFinite(selectedMs) || selectedMs > nowMs) return { kind: 'stale' }
          const expectedVersion = snapshot.planVersion || schedulePlanVersion(snapshot)
          const freshVersion = schedulePlanVersion(fresh)
          if (freshVersion !== expectedVersion || (snapshot.planVersion && fresh.planVersion && fresh.planVersion !== expectedVersion)) {
            return { kind: 'stale', reason: 'plan_version_changed', expectedVersion, freshVersion }
          }
          if (!isValidTimeZone(fresh.timezone || 'UTC')) {
            fresh.status = 'paused'; fresh.pauseReason = SCHEDULE_PAUSE_REASONS.INVALID_PLAN; fresh.updatedAt = nowIsoStr
            repos.schedules.save(fresh)
            db.appendEvent({ kind: 'schedule/paused', subjectType: 'bot_schedule', subjectId: fresh.id, payload: { reason: fresh.pauseReason, planVersion: freshVersion } })
            return { kind: 'paused', scheduleId: fresh.id, reason: fresh.pauseReason }
          }
          const tz = fresh.timezone || 'UTC'
          const backlogLimit = Math.max(1, Math.min(Number(fresh.backlogLimit) || SCHEDULE_DEFAULTS.backlogLimit, SCHEDULE_DEFAULTS.maxBacklogLimit))
          // 只从持久化的 nextRunAt 开始向后枚举（不反推被跳过的 DST 缺失时刻），最多看到 backlogLimit+1 个周期即停，防止长停机放大。
          const occurrences = []
          if (fresh.kind === 'cron') {
            let cursor = fresh.nextRunAt
            while (cursor && occurrences.length <= backlogLimit) {
              const ms = new Date(cursor).getTime()
              if (!Number.isFinite(ms) || ms > nowMs) break
              occurrences.push(cursor)
              if (occurrences.length > backlogLimit) break
              const next = nextScheduleOccurrence(fresh.cron, new Date(ms), tz)
              if (!next) break
              const nextMs = new Date(next).getTime()
              if (!(nextMs > ms)) break
              cursor = next
            }
          } else {
            occurrences.push(fresh.nextRunAt)
          }
          if (occurrences.length === 0) return { kind: 'stale' }
          const chosen = occurrences[occurrences.length - 1]
          const chosenMs = new Date(chosen).getTime()
          const overdue = occurrences.length > backlogLimit
          const lateMs = Math.max(0, nowMs - chosenMs)
          if (overdue) {
            for (const occ of occurrences) repos.scheduleRuns.insertOnce({ scheduleId: fresh.id, dueAt: occ, firedAt: nowIsoStr, status: 'skipped_backlog' })
            fresh.status = 'paused'; fresh.pauseReason = SCHEDULE_PAUSE_REASONS.BACKLOG_LIMIT; fresh.updatedAt = nowIsoStr
            repos.schedules.save(fresh)
            const payload = { scheduleId: fresh.id, reason: fresh.pauseReason, backlogLimit, missedObserved: occurrences.length, truncated: true, planVersion: freshVersion, timezone: tz, at: nowIsoStr }
            db.appendEvent({ kind: 'schedule/paused', subjectType: 'bot_schedule', subjectId: fresh.id, payload })
            db.appendEvent({ kind: 'schedule/backlog-limit', subjectType: 'bot_schedule', subjectId: fresh.id, payload })
            return { kind: 'paused', scheduleId: fresh.id, reason: fresh.pauseReason, backlogLimit, missedObserved: occurrences.length }
          }
          const missedHighImpact = fresh.highImpact === true && (occurrences.length > 1 || lateMs > SCHEDULE_DEFAULTS.highImpactMaxLatenessMs)
          if (missedHighImpact) {
            for (const occ of occurrences) repos.scheduleRuns.insertOnce({ scheduleId: fresh.id, dueAt: occ, firedAt: nowIsoStr, status: 'skipped_high_impact' })
            fresh.status = 'paused'; fresh.pauseReason = SCHEDULE_PAUSE_REASONS.HIGH_IMPACT_MISSED; fresh.updatedAt = nowIsoStr
            repos.schedules.save(fresh)
            const payload = { scheduleId: fresh.id, reason: fresh.pauseReason, highImpact: true, occurrencesMissed: occurrences.length, latestDueAt: chosen, lateMs, planVersion: freshVersion, timezone: tz, at: nowIsoStr }
            db.appendEvent({ kind: 'schedule/paused', subjectType: 'bot_schedule', subjectId: fresh.id, payload })
            db.appendEvent({ kind: 'schedule/catch-up-suppressed', subjectType: 'bot_schedule', subjectId: fresh.id, payload })
            return { kind: 'paused', scheduleId: fresh.id, reason: fresh.pauseReason, occurrencesMissed: occurrences.length, latestDueAt: chosen }
          }
          const catchUp = occurrences.length > 1 || lateMs > SCHEDULE_DEFAULTS.catchUpAfterMs
          if (catchUp && caughtUpFired >= maxCatchUp) {
            // 不加锁、不推进、不写任何账本：留待下一轮 tick，避免单轮积压放大。
            return { kind: 'deferred', scheduleId: fresh.id, dueAt: chosen, reason: 'catch_up_backlog_cap', maxCatchUp }
          }
          for (const occ of occurrences.slice(0, -1)) {
            repos.scheduleRuns.insertOnce({ scheduleId: fresh.id, dueAt: occ, firedAt: nowIsoStr, status: 'skipped_missed' })
          }
          const run = repos.scheduleRuns.insertOnce({ scheduleId: fresh.id, dueAt: chosen, firedAt: nowIsoStr, status: 'fired' })
          if (!run.created) return { kind: 'duplicate' }
          let messageId = null
          let channelId = null
          let targetCount = 0
          if (fresh.channelId) {
            const channel = repos.channels.get(fresh.channelId)
            if (channel && channel.status === 'active') {
              channelId = channel.id
              const message = {
                id: newId('msg'), projectId: db.projectId, channelId: channel.id,
                senderType: 'system', senderId: 'schedule:' + fresh.id,
                content: fresh.prompt, mentions: [fresh.botId], createdAt: nowIsoStr,
              }
              repos.messages.save(message)
              messageId = message.id
              repos.scheduleRuns.setMessage(run.id, messageId)
              db.appendEvent({ kind: 'message/post', subjectType: 'bot_channel', subjectId: channel.id, payload: { messageId: message.id, senderType: 'system', senderId: message.senderId, mentions: [fresh.botId], scheduleId: fresh.id, dueAt: chosen } })
              const targets = repos.members.isMember(channel.id, 'bot', fresh.botId) ? [fresh.botId] : []
              targetCount = targets.length
              if (targets.length > 0) {
                db.appendEvent({ kind: 'channel/wake', subjectType: 'bot_channel', subjectId: channel.id, payload: { channelId: channel.id, messageId: message.id, targets, scheduleId: fresh.id, dueAt: chosen } })
                // 事务发件箱 + 每目标独立 delivery；宿主 Agent 调用只在 COMMIT 之后由安全运行时处理。
                enqueueWakeTargets(channel, message, targets, nowIsoStr, 'schedule:' + fresh.id + ':' + chosen)
              }
            }
          }
          fresh.lastRunAt = chosen
          let postStatus = 'active'
          if (fresh.kind === 'cron') {
            fresh.nextRunAt = nextScheduleOccurrence(fresh.cron, new Date(nowMs), tz) || null
            if (!fresh.nextRunAt) { fresh.status = 'paused'; fresh.pauseReason = SCHEDULE_PAUSE_REASONS.INVALID_PLAN; postStatus = 'paused' }
          } else {
            fresh.status = 'completed'; fresh.nextRunAt = null; fresh.pauseReason = undefined; postStatus = 'completed'
          }
          fresh.updatedAt = nowIsoStr
          repos.schedules.save(fresh)
          db.appendEvent({
            kind: 'schedule/fired', subjectType: 'bot_schedule', subjectId: fresh.id,
            payload: {
              dueAt: chosen, messageId, nextRunAt: fresh.nextRunAt || null, firedAt: nowIsoStr,
              planVersion: freshVersion, timezone: tz, highImpact: fresh.highImpact === true,
              catchUp: { considered: occurrences.length, skippedMissed: occurrences.length - 1, latestOnly: occurrences.length > 1, lateMs },
              deliveryTargets: targetCount, outboxEnqueued: targetCount > 0, taskResult: null,
            },
          })
          return {
            kind: 'fired',
            entry: {
              scheduleId: fresh.id, dueAt: chosen, messageId, channelId, nextRunAt: fresh.nextRunAt || null,
              previousNextRunAt: snapshot.nextRunAt, firedAt: nowIsoStr, now: nowIsoStr, planVersion: freshVersion,
              timezone: tz, highImpact: fresh.highImpact === true, status: 'triggered', postStatus,
              occurrencesConsidered: occurrences.length, skippedMissed: occurrences.length - 1, lateMs, caughtUp: catchUp,
              catchUp: { considered: occurrences.length, skippedMissed: occurrences.length - 1, latestOnly: occurrences.length > 1, lateMs },
              triggerId: run.id, deliveries: [], targets: targetCount, wakeReport: null, runId: null, taskResult: null,
            },
          }
        })
      } catch (error) {
        // 事务已整体回滚：保留原错误向上抛出（审计/发件箱/触发账本不得半提交），调用方可重试。
        errors.push({ scheduleId: snapshot.id, code: error && error.code || 'SCHEDULE_TICK_FAILED', message: String(error && error.message ? error.message : error) })
        throw error
      }
      if (!outcome) continue
      if (outcome.kind === 'fired') { fired.push(outcome.entry); if (outcome.entry.catchUp) caughtUpFired += 1 }
      else if (outcome.kind === 'paused') paused.push({ scheduleId: outcome.scheduleId, reason: outcome.reason, ...(outcome.backlogLimit ? { backlogLimit: outcome.backlogLimit } : {}), ...(outcome.latestDueAt ? { latestDueAt: outcome.latestDueAt } : {}) })
      else if (outcome.kind === 'deferred') deferred.push(outcome)
      else if (outcome.kind === 'duplicate') skipped += 1
      else if (outcome.kind === 'stale') skipped += 1
    }
    // 所有事务提交成功后才投递宿主 Agent；回滚则发件箱也回滚，不会出现「DB 回滚但 Agent 已收到」。
    if (fired.length > 0 && typeof options.flushOutbox === 'function') {
      try {
        const flushed = options.flushOutbox()
        for (const f of fired) {
          if (!f.messageId) continue
          const hit = (Array.isArray(flushed) ? flushed : []).filter((e) => e && e.payload && e.payload.messageId === f.messageId && e.result)
          if (hit.length > 0) {
            f.wakeReport = {
              delivered: hit.flatMap((e) => (Array.isArray(e.result.delivered) ? e.result.delivered : [])),
              report: hit.flatMap((e) => (Array.isArray(e.result.report) ? e.result.report : [])),
            }
          }
        }
      } catch { /* 投递失败不阻断已提交的日程触发 */ }
    }
    // 触发、消息、每目标投递分记：fired 只表示触发；投递状态来自真实 delivery 行，尚未得到宿主回执就不是 delivered。
    for (const f of fired) {
      if (!f.messageId || !f.channelId) continue
      f.deliveries = repos.wakePending.listBySource(f.channelId, f.messageId).map((d) => ({ deliveryId: d.id, botId: d.botId, state: d.state, stage: d.stage }))
    }
    return {
      fired: fired.length, skipped, schedules: fired, deferred, deferredCount: deferred.length, paused, errors,
      automation: 'enabled', maxCatchUp, caughtUpFired,
      note: 'fired 仅代表日程到点触发；消息/目标投递/Run/任务结果分别记账，投递成功与任务成功另证。',
    }
  }

  return {
    repository: repos,
    listChannels, createChannel, addMember,
    listMembers: (channelId) => repos.members.list(channelId),
    postMessage, listMessages, listThread,
    markRead, listReads, unreadCount,
    createSchedule, listSchedules: () => repos.schedules.list(),
    pauseSchedule, resumeSchedule, cancelSchedule, editSchedule, tickSchedules,
    // T26：显式联动的调用链/预算账本查询（只读，不含正文）。
    getWakeLinkage: (rootEventId) => wakeLinkageView(repos.wakeLinkages.get(String(rootEventId || ''))),
    listWakeLinkages: (status) => repos.wakeLinkages.list(status).map(wakeLinkageView),
    // ADR-0016 管理 API：核对/投递详情（需有权 operator）与显式恢复。
    listWakeDeliveries: (input = {}) => listWakeDeliveries(db, input),
    listWakeReviews: (input = {}) => listWakeReviews(db, input),
    getWakeReview: (id, input = {}) => getWakeReview(db, id, input),
    resolveWakeReview: (input = {}) => resolveWakeReview(db, input),
    resumeWakeSession: (input = {}) => resumeWakeSession(db, input),
  }
}
