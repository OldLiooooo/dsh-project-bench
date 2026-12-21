// workbench/domain/decision.js
// ADR-0009 §5（Decision）、§11（待用户决策）、§7 规则 8（人工覆盖记录）、v2 评审点 16（Decision 协议）
// ADR-0015（意图与批准）：时间、风险、默认动作与裁决的纯逻辑守卫（双账本共用，不并表）。
// 层：domain — 需人类拍板的决策与人工覆盖记录（纯逻辑，不读写数据库）。

import { domainError, CODES } from './errors.js'

export const DECISION_KINDS = Object.freeze(['product-behavior', 'scope-change', 'risk', 'conflict', 'production', 'irreversible'])
export const DECISION_STATUSES = Object.freeze(['pending', 'decided', 'cancelled', 'expired'])
export const DEFAULT_ACTION_KINDS = Object.freeze(['none', 'proceed-recommended', 'abort', 'escalate'])
/** 服务端策略版本：写进 decision meta；无此版本的存量高影响批准按旧批准重提。 */
export const DECISION_POLICY_VERSION = 'adr15-d1'

/** 不可逆、发布、范围、验收等必须由人明确确认的事项；超时只能过期，不能自动通过。 */
const HIGH_IMPACT_KIND = new Set(['gate', 'irreversible', 'production', 'release', 'deploy', 'deployment', 'publish', 'scope-change', 'scope', 'acceptance', 'criteria'])
const HIGH_IMPACT_TEXT = /不可逆|发布|上线|投产|部署|合入|回滚|灰度|生产环境|扩大范围|范围变更|验收标准|验收口径|调整验收|修改验收|删除数据|清空数据|永久删除|release|deploy|rollback|publish|irreversible|acceptance criteria|scope change/i

const ISO_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/**
 * 严格解析 ISO 8601 带时区的时间。只接受 `YYYY-MM-DDTHH:mm[:ss[.fff]][Z|±HH:mm]`：
 * 拒绝纯日期、无时区、Date.parse 会宽容接受的非法日期（如 2 月 30 日）和非字符串。
 * @returns epoch milliseconds，或 null（非法）。
 */
export function parseDecisionTime(value) {
  if (typeof value !== 'string') return null
  const match = ISO_TIME_RE.exec(value.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  const fraction = match[7] === undefined ? 0 : Number(('0.' + match[7]))
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null
  if (hour > 23 || minute > 59 || second > 59) return null
  let offsetMinutes = 0
  if (match[8] !== 'Z') {
    const sign = match[9] === '-' ? -1 : 1
    const oh = Number(match[10])
    const om = Number(match[11])
    if (oh > 14 || om > 59 || (oh === 14 && om !== 0)) return null
    offsetMinutes = sign * (oh * 60 + om)
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, 0) + Math.round(fraction * 1000) - offsetMinutes * 60000
  return Number.isFinite(ms) ? ms : null
}

/** 严格规范化时间；非法直接拒绝（供写入口在写前校验，保证零写入）。 */
export function normalizeDecisionTime(value, field = 'time') {
  const ms = parseDecisionTime(value)
  if (ms === null) {
    throw domainError(CODES.INVALID, (field || 'time') + ' 必须是合法 ISO 8601 带时区时间（如 2026-12-21T18:00:00+08:00）', {
      field: field || 'time', reason: 'TIME_INVALID', value: value === undefined ? null : String(value),
    })
  }
  return new Date(ms).toISOString()
}

/** 是否为高影响事项（不可逆 / 发布 / 范围 / 验收）。保守：信息不明时按高影响处理。 */
export function isHighImpactDecision(decision) {
  const d = decision || {}
  if (d.irreversible === true || d.reversible === false) return true
  if (HIGH_IMPACT_KIND.has(String(d.kind || '').toLowerCase())) return true
  for (const key of ['impactLevel', 'riskLevel', 'impact', 'category', 'scopeType', 'changeType']) {
    const value = d[key]
    if (typeof value === 'string' && /high|critical|irreversible|production|release|deploy|publish|scope|acceptance|criteria|高影响|不可逆|发布|范围|验收/i.test(value)) return true
  }
  for (const key of ['tags', 'labels']) {
    const list = Array.isArray(d[key]) ? d[key] : []
    for (const item of list) {
      if (/high|critical|irreversible|production|release|deploy|publish|scope|acceptance|criteria|高影响|不可逆|发布|范围|验收/i.test(String(item))) return true
    }
  }
  const text = [d.title, d.question, d.consequences, d.impact, d.defaultAction].filter((part) => typeof part === 'string').join(' ')
  return HIGH_IMPACT_TEXT.test(text)
}

/** 截止状态：none（无期限）/ invalid（存量非法）/ active（未到）/ expired（now >= deadline）。 */
export function deadlineState(decision, nowMs) {
  const raw = decision ? decision.deadline : undefined
  if (raw === undefined || raw === null || raw === '') return { state: 'none', deadlineMs: null }
  const deadlineMs = parseDecisionTime(raw)
  if (deadlineMs === null) return { state: 'invalid', deadlineMs: null }
  if (!Number.isFinite(nowMs)) return { state: 'invalid', deadlineMs }
  return { state: nowMs >= deadlineMs ? 'expired' : 'active', deadlineMs }
}

/** 低风险默认动作的显式授权：必须记录授权人、来源与有效时间，不能由系统/到期器自签。 */
export function checkDefaultAuthorization(decision) {
  const decisionObj = decision || {}
  const auth = decisionObj.defaultAuthorization
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return { ok: false, reason: 'authorization-required' }
  const by = auth.by ?? auth.authorizedBy ?? auth.operator
  const source = auth.source ?? auth.channel ?? auth.via
  const atRaw = auth.at ?? auth.authorizedAt
  if (typeof by !== 'string' || by.trim() === '' || typeof source !== 'string' || source.trim() === '') {
    return { ok: false, reason: 'authorization-invalid' }
  }
  if (/^(deadline-default|system|policy|auto|timeout)$/i.test(by.trim())) return { ok: false, reason: 'authorization-self-signed' }
  const atMs = parseDecisionTime(atRaw)
  if (atMs === null) return { ok: false, reason: 'authorization-invalid-time' }
  const deadlineMs = parseDecisionTime(decisionObj.deadline)
  if (deadlineMs !== null && atMs > deadlineMs) return { ok: false, reason: 'authorization-after-deadline' }
  return { ok: true, by: by.trim(), source: source.trim(), at: new Date(atMs).toISOString(), reason: typeof auth.reason === 'string' ? auth.reason : undefined }
}

function optionValueOf(option, index) {
  const letter = String.fromCharCode(65 + (index % 26))
  if (option && typeof option === 'object') {
    if (option.value !== undefined) return String(option.value)
    if (option.id !== undefined) return String(option.id)
    return letter
  }
  return letter
}

/** 把默认值（推荐值/defaultOption）解析成可选中的机器值；不合法返回 null。 */
function resolveDefaultValue(decision, raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null
  const wanted = String(raw)
  const options = Array.isArray(decision.options) ? decision.options : []
  if (options.length === 0) return wanted
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index]
    const machine = optionValueOf(option, index)
    if (wanted === machine) return machine
    if (typeof option === 'string' && option === wanted) return machine
    if (option && typeof option === 'object') {
      for (const key of ['value', 'id', 'label', 'title', 'text']) {
        if (option[key] !== undefined && String(option[key]) === wanted) return machine
      }
    }
  }
  return null
}

/** 到期时的候选默认动作（control 用 defaultAction，主账本用 defaultOption）。 */
function defaultCandidate(decision) {
  if (decision.defaultAction === 'proceed-recommended') return { raw: decision.recommended, field: 'resume-recommended' }
  if (decision.defaultOption !== undefined && decision.defaultOption !== null && String(decision.defaultOption).trim() !== '') {
    return { raw: decision.defaultOption, field: 'defaultOption' }
  }
  return null
}

/**
 * 构造决策（v2 Decision 协议：最小字段集 + ADR-0015 兼容字段）。
 * 字段：decision_id(id) / question / options / recommendation / evidenceIds /
 *       impact(consequences) / deadline / defaultAction / requester / blockingScope。
 * 追加兼容字段：intentId/intentRevision/criteriaRevision/subjectId/targetRef/appointmentGeneration/defaultAuthorization。
 */
export function makeDecision(input) {
  if (!input || !input.question) throw domainError(CODES.INVALID, '决策需要 question')
  const kind = input.kind || 'product-behavior'
  if (!DECISION_KINDS.includes(kind)) throw domainError(CODES.INVALID, '决策类型非法：' + kind)
  const defaultAction = input.defaultAction || 'none'
  if (!DEFAULT_ACTION_KINDS.includes(defaultAction)) throw domainError(CODES.INVALID, 'defaultAction 非法：' + defaultAction)
  const irreversible = input.irreversible === true || input.reversible === false
  let deadline = null
  if (input.deadline !== undefined && input.deadline !== null && input.deadline !== '') {
    deadline = normalizeDecisionTime(input.deadline, 'deadline')
  }
  let createdAt
  if (input.createdAt !== undefined && input.createdAt !== null) createdAt = normalizeDecisionTime(input.createdAt, 'createdAt')
  else if (input.now !== undefined && input.now !== null) createdAt = normalizeDecisionTime(input.now, 'now')
  else createdAt = new Date().toISOString()
  // 高影响事项禁止配置“超时采用推荐值”。即使存量数据里已有，expireDecision 仍会拒绝自动通过。
  if (defaultAction === 'proceed-recommended' && isHighImpactDecision({ ...input, kind, irreversible, defaultAction })) {
    throw domainError(CODES.INVALID, '高影响决策（不可逆/发布/范围/验收）禁止设置超时自动采用推荐值', {
      reason: 'HIGH_IMPACT_DEFAULT_FORBIDDEN', decisionId: input.id ?? null, kind,
    })
  }
  const decision = {
    id: input.id || ('dec-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)),
    projectId: input.projectId,
    kind,
    question: input.question,
    options: Array.isArray(input.options) ? input.options : [],
    recommended: input.recommended,
    recommendation: input.recommendation || input.recommended,
    consequences: input.consequences,
    impact: input.impact || input.consequences,
    evidenceIds: Array.isArray(input.evidenceIds) ? input.evidenceIds : (Array.isArray(input.evidenceRefs) ? input.evidenceRefs : []),
    deadline,
    defaultAction,
    requester: input.requester || null,
    blockingScope: input.blockingScope || null,
    status: input.status || 'pending',
    irreversible,
    decidedBy: input.decidedBy,
    answer: input.answer,
    decidedAt: input.decidedAt || null,
    createdAt,
  }
  // ADR-0015 兼容元数据：原样保留显式字段，供服务端策略写入 decision meta 并参与摘要绑定。
  for (const key of ['title', 'sliceId', 'stage', 'gate', 'intentId', 'intentRevision', 'criteriaRevision', 'subjectId', 'targetRef', 'appointmentGeneration', 'requestedAction', 'scope', 'defaultOption', 'defaultAuthorization', 'approvalValidForMs', 'approvalExpiresAt', 'evidenceRefs', 'standards', 'acceptanceCriteria', 'optionDigest', 'evidenceDigest', 'targetDigest']) {
    if (input[key] !== undefined) decision[key] = input[key]
  }
  if (decision.targetDigest === undefined && typeof decision.targetRef === 'string' && decision.targetRef !== '') decision.targetDigest = decision.targetRef
  return decision
}

/** 裁决决策（人拍板）。终态不可再改；已过期（含 now >= deadline）一律拒绝并返回稳定码 DECISION_EXPIRED。 */
export function decideDecision(decision, input) {
  if (!decision) throw domainError(CODES.INVALID, '缺少决策')
  const at = input && input.at !== undefined && input.at !== null ? normalizeDecisionTime(input.at, 'at') : new Date().toISOString()
  const atMs = parseDecisionTime(at)
  if (decision.status === 'expired') {
    throw domainError(CODES.DECISION_EXPIRED, '决策已过期，不能再裁决：' + String(decision.id || ''), { decisionId: decision.id, status: 'expired', now: at })
  }
  if (decision.status !== 'pending') throw domainError(CODES.CONFLICT, '决策已是 ' + decision.status + '，不能再裁决')
  const time = deadlineState(decision, atMs)
  if (time.state === 'expired') {
    throw domainError(CODES.DECISION_EXPIRED, '决策已到答复截止时间，不能再裁决：' + String(decision.id || ''), {
      decisionId: decision.id, status: 'expired', deadline: decision.deadline, now: at,
    })
  }
  if (!input || input.answer === undefined || input.answer === null || input.answer === '') {
    throw domainError(CODES.INVALID, '裁决必须给出 answer')
  }
  if (isHighImpactDecision(decision) && input.confirmed !== true) {
    throw domainError(CODES.CONFIRM_REQUIRED, '高影响决策必须由人二次确认（confirmed=true）', { decisionId: decision.id, irreversible: decision.irreversible === true })
  }
  return {
    ...decision,
    status: 'decided',
    answer: input.answer,
    decidedBy: input.decidedBy || 'human',
    decidedAt: at,
    confirmed: true,
    humanApproved: true,
    approvalSource: 'human',
  }
}

/**
 * 到期处理：只落安全结果，不替人批准高影响事项。
 * - abort → cancelled；
 * - proceed-recommended / defaultOption：仅低风险 + 显式授权 + 选项合法时才自动采用，
 *   结果标 approvalSource='policy-default'、humanApproved=false，不算人工批准；
 * - 其余（含不可逆/发布/范围/验收、未授权默认值）→ expired。
 * at 非法直接抛 INVALID（调用方须在写前校验）。
 */
export function expireDecision(decision, at = new Date().toISOString()) {
  const atIso = normalizeDecisionTime(at, 'at')
  if (!decision || decision.status !== 'pending') return decision
  const nowMs = parseDecisionTime(atIso)
  const time = deadlineState(decision, nowMs)
  if (time.state === 'none' || time.state === 'invalid' || time.state === 'active') return decision
  const highImpact = isHighImpactDecision(decision)
  const candidate = defaultCandidate(decision)
  if (decision.defaultAction === 'abort') {
    return {
      ...decision, status: 'cancelled', decidedBy: 'deadline-default', decidedAt: atIso,
      expiredAt: atIso, humanApproved: false, defaultOutcome: 'aborted',
    }
  }
  if (candidate) {
    if (highImpact) {
      return { ...decision, status: 'expired', decidedAt: atIso, expiredAt: atIso, humanApproved: false, defaultApplied: false, defaultBlocked: 'high-impact' }
    }
    const auth = checkDefaultAuthorization(decision)
    if (!auth.ok) {
      return { ...decision, status: 'expired', decidedAt: atIso, expiredAt: atIso, humanApproved: false, defaultApplied: false, defaultBlocked: auth.reason }
    }
    const answer = resolveDefaultValue(decision, candidate.raw)
    if (answer === null) {
      return { ...decision, status: 'expired', decidedAt: atIso, expiredAt: atIso, humanApproved: false, defaultApplied: false, defaultBlocked: 'invalid-default-option' }
    }
    return {
      ...decision, status: 'decided', answer, decidedBy: 'deadline-default', decidedAt: atIso,
      expiredAt: atIso, humanApproved: false, approvalSource: 'policy-default', defaultApplied: true,
      defaultAuthorization: auth, defaultOutcome: candidate.field === 'defaultOption' ? 'default-option' : 'proceed-recommended',
    }
  }
  return { ...decision, status: 'expired', decidedAt: atIso, expiredAt: atIso, humanApproved: false, defaultApplied: false }
}

/** 撤回（未裁决前可撤回）。 */
export function withdrawDecision(decision, input = {}) {
  if (!decision || decision.status !== 'pending') throw domainError(CODES.CONFLICT, '只有 pending 决策可撤回')
  const at = input.at !== undefined && input.at !== null ? normalizeDecisionTime(input.at, 'at') : new Date().toISOString()
  return { ...decision, status: 'cancelled', decidedBy: input.by || 'requester', decidedAt: at }
}

/** 合并同类决策：同 project+kind+question 的多个 pending 决策合并成一个（返回保留项与被合并 ids）。 */
export function mergeDuplicates(decisions) {
  const seen = new Map()
  const merged = []
  const keep = []
  for (const d of decisions || []) {
    if (!d || d.status !== 'pending') { keep.push(d); continue }
    const key = [d.projectId || '', d.kind, d.question].join('|')
    if (seen.has(key)) { merged.push({ id: d.id, into: seen.get(key).id }); continue }
    seen.set(key, d)
    keep.push(d)
  }
  return { decisions: keep, merged }
}

/** 人工覆盖记录（ADR-0009 §7 规则 8：操作者/理由/时间/原值/来源事实，缺一不可）。 */
export function makeOverride(input) {
  for (const field of ['operator', 'reason', 'originalValue', 'sourceFact']) {
    if (input[field] === undefined || input[field] === null || input[field] === '') {
      throw domainError(CODES.INVALID, '人工覆盖必须记录 ' + field)
    }
  }
  return {
    operator: input.operator,
    reason: input.reason,
    originalValue: input.originalValue,
    newValue: input.newValue,
    sourceFact: input.sourceFact,
    at: input.at || new Date().toISOString(),
  }
}

/** 不可逆/高影响决策是否二次确认（ADR-0009 §11、ADR-0015）。 */
export function needsDoubleConfirm(decision) {
  return Boolean(decision && isHighImpactDecision(decision) && decision.status === 'pending')
}
