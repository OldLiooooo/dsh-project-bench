// workbench/host/decision-policy.js
// ADR-0015 / T03 T15 T16：两套决策账本（decisions/approvals 与 control_decisions）共用的宿主守卫。
// 只共用「时间、风险、期限、范围、revision、审计」规则，不合并两张表。
// - 服务端时钟：默认真实时间；测试/运维可用 setDecisionClock(db, fn) 注入，显式时间同样必须严格合法。
// - 决策级元数据放入既有 project_meta（decision.meta.v1.<ledger>.<id>），不新增/修改 schema。
// - 所有时间均在写事务内按同一函数判定：now >= deadline 即到期；非法时间零写入。
import { domainError, CODES } from '../domain/errors.js'
import {
  DECISION_POLICY_VERSION, parseDecisionTime, isHighImpactDecision, deadlineState, checkDefaultAuthorization,
} from '../domain/decision.js'
import { sha256 } from './util.js'

const clocks = new WeakMap()
const policies = new WeakMap()
const META_PREFIX = 'decision.meta.v1.'

export const DEFAULT_DECISION_POLICY = Object.freeze({
  policyVersion: DECISION_POLICY_VERSION,
  answerTtlMs: 24 * 60 * 60 * 1000,
  highImpactAnswerTtlMs: 24 * 60 * 60 * 1000,
  approvalTtlMs: 24 * 60 * 60 * 1000,
  maxAnswerWindowMs: 30 * 24 * 60 * 60 * 1000,
})

/** 注入/清除本连接的服务端时钟（测试用；生产不传则使用真实时间）。 */
export function setDecisionClock(db, clock) {
  if (clock === null || clock === undefined) clocks.delete(db)
  else if (typeof clock === 'function' || clock instanceof Date || typeof clock === 'number' || typeof clock === 'string') clocks.set(db, clock)
  else throw domainError(CODES.INVALID, '决策时钟必须是函数、Date、ISO 时间或毫秒数', { reason: 'INVALID_CLOCK' })
}

export function setDecisionPolicy(db, override) {
  if (override === null || override === undefined) { policies.delete(db); return }
  if (typeof override !== 'object' || Array.isArray(override)) throw domainError(CODES.INVALID, '决策策略必须是对象', { reason: 'INVALID_POLICY' })
  const next = { ...DEFAULT_DECISION_POLICY }
  for (const key of ['answerTtlMs', 'highImpactAnswerTtlMs', 'approvalTtlMs', 'maxAnswerWindowMs']) {
    if (override[key] === undefined) continue
    const value = Number(override[key])
    if (!Number.isFinite(value) || value <= 0) throw domainError(CODES.INVALID, '决策策略 ' + key + ' 必须是正数', { reason: 'INVALID_POLICY', field: key })
    next[key] = Math.floor(value)
  }
  if (next.maxAnswerWindowMs < next.answerTtlMs || next.maxAnswerWindowMs < next.highImpactAnswerTtlMs) {
    throw domainError(CODES.INVALID, '决策策略 maxAnswerWindowMs 不能小于默认答复期限', { reason: 'INVALID_POLICY' })
  }
  policies.set(db, next)
}

export function getDecisionPolicy(db) {
  return policies.get(db) || DEFAULT_DECISION_POLICY
}

/**
 * 取服务端时间。显式传入只供内部/测试注入；仍走严格解析，非法即拒绝（调用方应在任何写之前调用）。
 * @returns {{ms:number, iso:string}}
 */
export function resolveNow(db, explicit) {
  let raw
  if (explicit !== undefined) raw = typeof explicit === 'function' ? explicit() : explicit
  else if (clocks.has(db)) { const clock = clocks.get(db); raw = typeof clock === 'function' ? clock() : clock }
  else raw = new Date()
  let ms
  if (raw instanceof Date) ms = raw.getTime()
  else if (typeof raw === 'number') ms = raw
  else if (typeof raw === 'string') ms = parseDecisionTime(raw)
  else ms = NaN
  if (!Number.isFinite(ms) || typeof ms !== 'number') {
    throw domainError(CODES.INVALID, '服务端时钟/时间非法，拒绝决策写入', { reason: 'INVALID_TIME', value: raw === undefined || raw === null ? null : String(raw) })
  }
  return { ms, iso: new Date(ms).toISOString() }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map((item) => canonical(item === undefined ? null : item))
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue
      out[key] = canonical(value[key])
    }
    return out
  }
  return value === undefined ? null : value
}

export function stableStringify(value) {
  return JSON.stringify(canonical(value))
}

export function digestJson(value) {
  return sha256(stableStringify(value))
}

function metaKey(ledger, id) {
  return META_PREFIX + ledger + '.' + id
}

/** 读决策级元数据（revision/期限策略/绑定范围）；无或损坏返回 null（按旧批准处理）。 */
export function readDecisionMeta(db, ledger, id) {
  if (!id) return null
  try {
    const row = db.db.prepare('SELECT value FROM project_meta WHERE key = ?').get(metaKey(ledger, id))
    if (!row || typeof row.value !== 'string') return null
    const parsed = JSON.parse(row.value)
    if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed.revision) || parsed.revision < 1) return null
    return parsed
  } catch { return null }
}

export function writeDecisionMeta(db, ledger, id, meta) {
  db.db.prepare('INSERT INTO project_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(metaKey(ledger, id), JSON.stringify(meta))
  return meta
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

export { optionValueOf }

/** 决策内容摘要：选项、问题、负责对象、标准/证据/意图版本、期限等任何影响批准含义的字段。 */
export function optionDigestOf(decision) {
  const d = decision || {}
  const options = Array.isArray(d.options) ? d.options : []
  return digestJson({
    kind: d.kind ?? null, title: d.title ?? null, question: d.question ?? null,
    options: options.map((option, index) => ({ value: optionValueOf(option, index), raw: option ?? null })),
    recommended: d.recommended ?? null, consequences: d.consequences ?? null,
    defaultAction: d.defaultAction ?? null, defaultOption: d.defaultOption ?? null,
    irreversible: Boolean(d.irreversible), deadline: d.deadline ?? null,
    evidenceIds: Array.isArray(d.evidenceIds) ? d.evidenceIds.map(String) : [],
    stage: d.stage ?? null, gate: d.gate ?? null, sliceId: d.sliceId ?? null, blockingScope: d.blockingScope ?? null,
    intentId: d.intentId ?? null, intentRevision: d.intentRevision ?? null, criteriaRevision: d.criteriaRevision ?? null,
    subjectId: d.subjectId ?? null, targetRef: d.targetRef ?? null, appointmentGeneration: d.appointmentGeneration ?? null,
    requestedAction: d.requestedAction ?? null, scope: d.scope ?? null,
    standards: d.standards ?? null, acceptanceCriteria: d.acceptanceCriteria ?? null,
  })
}

function pickFirst() {
  for (let i = 0; i < arguments.length; i += 1) if (arguments[i] !== undefined) return arguments[i]
  return undefined
}

/** 规范化范围绑定（intent/标准/证据/对象/任职/阻断范围）。未提供字段保留显式 null，便于审计。 */
export function normalizeBinding(decision, input = {}) {
  const explicit = input && typeof input.intent === 'object' && input.intent !== null && !Array.isArray(input.intent) ? input.intent : {}
  const source = input && typeof input === 'object' ? input : {}
  const pick = (key) => pickFirst(source[key], explicit[key])
  const refsRaw = pickFirst(source.evidenceRefs, source.evidenceIds, explicit.evidenceRefs, explicit.evidenceIds, decision.evidenceIds)
  const evidenceRefs = Array.isArray(refsRaw) ? refsRaw.map(String).filter((item) => item !== '') : []
  const binding = {
    projectId: decision.projectId ?? null,
    decisionId: decision.id ?? null,
    kind: decision.kind ?? null,
    gate: decision.gate ?? null,
    stage: decision.stage ?? null,
    sliceId: decision.sliceId ?? null,
    highImpact: isHighImpactDecision(decision),
    irreversible: decision.irreversible === true,
    subjectId: pick('subjectId') ?? decision.gate ?? decision.sliceId ?? decision.id ?? null,
    workItemId: pick('workItemId') ?? null,
    intentId: pick('intentId') ?? null,
    intentRevision: pick('intentRevision') ?? null,
    criteriaRevision: pick('criteriaRevision') ?? null,
    targetRef: pick('targetRef') ?? null,
    appointmentGeneration: pick('appointmentGeneration') ?? null,
    blockingScope: pick('blockingScope') ?? decision.blockingScope ?? null,
    requestedAction: pick('requestedAction') ?? null,
    scope: pick('scope') ?? null,
    evidenceRefs,
    standards: pick('standards') ?? null,
    acceptanceCriteria: pick('acceptanceCriteria') ?? null,
    evidenceDigest: pick('evidenceDigest') ?? null,
    standardsDigest: pick('standardsDigest') ?? null,
    documentDigest: pick('documentDigest') ?? null,
    targetDigest: pick('targetDigest') ?? null,
    optionDigest: optionDigestOf(decision),
  }
  binding.scopeDigest = digestJson({ ...binding, scopeDigest: undefined })
  return binding
}

export function normalizeDefaultAuthorization(auth, deadline) {
  if (auth === undefined || auth === null) return undefined
  const check = checkDefaultAuthorization({ defaultAuthorization: auth, deadline: deadline ?? null })
  if (!check.ok) {
    throw domainError(CODES.INVALID, '默认动作授权非法（须记录授权人 by、来源 source 和有效时间 at）：' + check.reason, {
      reason: 'DEFAULT_AUTHORIZATION_INVALID', detail: check.reason,
    })
  }
  return check
}

/** 新决策的初始元数据（revision=1，绑定创建时范围）。 */
export function makeInitialMeta(ledger, decision, input = {}, now = { ms: Date.now(), iso: new Date().toISOString() }) {
  const binding = normalizeBinding(decision, input)
  const defaultAuthorization = normalizeDefaultAuthorization(input.defaultAuthorization, decision.deadline)
  return {
    version: 1,
    ledger,
    policyVersion: DECISION_POLICY_VERSION,
    revision: 1,
    createdAt: now.iso,
    updatedAt: now.iso,
    binding,
    defaultAuthorization: defaultAuthorization ?? null,
    approval: null,
    lastTransition: { type: 'create', at: now.iso, from: null, to: decision.status || 'pending', revision: 1 },
  }
}

/** 在对外决策对象上附加 revision / policy / approval 使用期限与范围（兼容旧字段，不改表结构）。 */
export function enrichDecision(decision, meta) {
  if (!decision) return decision
  const approval = meta && meta.approval ? meta.approval : (decision.approval && typeof decision.approval === 'object' ? decision.approval : null)
  return {
    ...decision,
    revision: meta ? Number(meta.revision) : (Number.isInteger(decision.revision) ? decision.revision : 0),
    policyVersion: meta ? meta.policyVersion : (decision.policyVersion ?? null),
    binding: meta ? meta.binding : (decision.binding ?? null),
    approval,
    approvalValidUntil: approval && approval.validUntil ? approval.validUntil : (decision.approvalValidUntil ?? null),
    approvalSource: approval ? (approval.source ?? null) : (decision.approvalSource ?? null),
    humanApproved: approval ? approval.humanApproved === true : decision.humanApproved === true,
    defaultAuthorization: meta && meta.defaultAuthorization ? meta.defaultAuthorization : (decision.defaultAuthorization ?? null),
    highImpact: meta && meta.binding && typeof meta.binding.highImpact === 'boolean' ? meta.binding.highImpact : isHighImpactDecision(decision),
  }
}

/** 服务端期限策略：显式期限必须严格合法、晚于当前时间且不超过策略窗口；缺失时由服务端签发。 */
export function resolveNewDecisionDeadline(db, input, draft, now) {
  const policy = getDecisionPolicy(db)
  const raw = input ? input.deadline : undefined
  if (raw !== undefined && raw !== null && raw !== '') {
    const ms = parseDecisionTime(raw)
    if (ms === null) {
      throw domainError(CODES.INVALID, 'deadline 必须是合法 ISO 8601 带时区时间（如 2026-12-21T18:00:00+08:00）', {
        field: 'deadline', reason: 'DEADLINE_INVALID', value: String(raw),
      })
    }
    if (ms <= now.ms) {
      throw domainError(CODES.INVALID, 'deadline 必须晚于当前服务端时间；已过期的时间不能创建待决事项', {
        field: 'deadline', reason: 'DEADLINE_EXPIRED', deadline: new Date(ms).toISOString(), now: now.iso,
      })
    }
    if (ms > now.ms + policy.maxAnswerWindowMs) {
      throw domainError(CODES.INVALID, 'deadline 超出服务端策略允许的最长答复窗口', {
        field: 'deadline', reason: 'DEADLINE_TOO_FAR', maxAnswerWindowMs: policy.maxAnswerWindowMs, now: now.iso,
      })
    }
    return new Date(ms).toISOString()
  }
  const ttl = isHighImpactDecision(draft) ? policy.highImpactAnswerTtlMs : policy.answerTtlMs
  return new Date(now.ms + ttl).toISOString()
}

/** 审批可使用期限在批准时由服务端签发（与“答复截止”是两个窗口）。 */
export function makeApprovalRecord(policy, meta, options = {}) {
  const nowMs = options.nowMs
  const source = options.source || 'human'
  return {
    source,
    humanApproved: options.humanApproved === true,
    grantedAt: options.nowIso,
    validForMs: policy.approvalTtlMs,
    validUntil: new Date(nowMs + policy.approvalTtlMs).toISOString(),
    scopeDigest: meta && meta.binding ? meta.binding.scopeDigest : null,
    subjectId: meta && meta.binding ? meta.binding.subjectId : null,
    intentRevision: meta && meta.binding ? meta.binding.intentRevision : null,
    criteriaRevision: meta && meta.binding ? meta.binding.criteriaRevision : null,
    appointmentGeneration: meta && meta.binding ? meta.binding.appointmentGeneration : null,
    decisionRevision: options.revision ?? (meta ? meta.revision : null),
  }
}

/**
 * 统一待决判定：过期→expire；非法期限/缺期限高影响/旧批准缺范围/选项漂移→DECISION_STALE；否则 ok。
 * @param {{decision:object, meta:object|null, nowMs:number, approvalLike?:boolean}} args
 */
export function classifyPendingDecision(args) {
  const decision = args.decision
  const meta = args.meta || null
  const approvalLike = args.approvalLike === true
  const time = deadlineState(decision, args.nowMs)
  const highImpact = isHighImpactDecision(decision)
  if (time.state === 'expired') return { action: 'expire', reason: 'deadline-reached', deadlineMs: time.deadlineMs, highImpact }
  if (time.state === 'invalid') {
    return {
      action: 'reject', code: CODES.DECISION_STALE, reason: 'DEADLINE_INVALID', highImpact,
      message: '决策期限非法或状态不明，不能裁决；请重新提交决策', details: { decisionId: decision.id, deadline: decision.deadline ?? null },
    }
  }
  if (meta && meta.binding && meta.binding.optionDigest && meta.binding.optionDigest !== optionDigestOf(decision)) {
    return {
      action: 'reject', code: CODES.DECISION_STALE, reason: 'OPTION_DRIFT', highImpact,
      message: '决策的选项、目标或标准在创建后发生变化，旧视图上的答复已失效，请重新确认后提交',
      details: { decisionId: decision.id, reason: 'OPTION_DRIFT', expectedOptionDigest: meta.binding.optionDigest, currentOptionDigest: optionDigestOf(decision) },
    }
  }
  if (approvalLike && highImpact) {
    if (time.state === 'none') {
      return {
        action: 'reject', code: CODES.DECISION_STALE, reason: 'DEADLINE_MISSING', highImpact,
        message: '高影响决策缺少有效答复期限，旧批准不能推进；请重新提交',
        details: { decisionId: decision.id, reason: 'DEADLINE_MISSING', requiresResubmit: true },
      }
    }
    if (!meta || meta.policyVersion !== DECISION_POLICY_VERSION || !meta.binding) {
      return {
        action: 'reject', code: CODES.DECISION_STALE, reason: 'LEGACY_SCOPE_MISSING', highImpact,
        message: '旧批准缺少完整的期限、意图或范围绑定，不能推进；请重新提交决策',
        details: { decisionId: decision.id, reason: 'LEGACY_SCOPE_MISSING', requiresResubmit: true },
      }
    }
  }
  return { action: 'ok', highImpact, deadlineState: time.state }
}

/** 证据引用的当前指纹（id/kind/hash/exitCode/mergeSha/时间）；缺失也进入指纹，便于发现漂移。 */
export function evidenceRefsDigest(db, ids) {
  const refs = Array.from(new Set((Array.isArray(ids) ? ids : []).map(String).filter((item) => item !== ''))).sort()
  const rows = refs.map((id) => {
    const raw = db.db.prepare('SELECT * FROM evidence WHERE project_id = ? AND id = ?').get(db.projectId, id)
    if (!raw) return { id, missing: true }
    return {
      id: raw.id, kind: raw.kind ?? null, uri: raw.uri ?? null, contentHash: raw.content_hash ?? null,
      command: raw.command ?? null, exitCode: raw.exit_code ?? null, mergeSha: raw.merge_sha ?? null,
      resultSummary: raw.result_summary ?? null, createdBy: raw.created_by ?? null, createdAt: raw.created_at ?? null,
      source: raw.source ?? null, headSha: raw.head_sha ?? null,
    }
  })
  return digestJson(rows)
}

/** 批准/执行前核对绑定范围：证据、标准、意图版本、验收标准、对象、任职等变化返回差异。 */
export function bindingDriftForApproval(db, decision, meta, options = {}) {
  const binding = meta && meta.binding ? meta.binding : null
  if (!binding) return null
  const current = options.current && typeof options.current === 'object' ? options.current : options
  if (binding.evidenceDigest) {
    const digest = evidenceRefsDigest(db, binding.evidenceRefs || [])
    if (digest !== binding.evidenceDigest) return { reason: 'EVIDENCE_DRIFT', expected: binding.evidenceDigest, current: digest }
  }
  if (binding.standardsDigest && options.projectJson !== undefined) {
    const digest = digestJson(options.projectJson)
    if (digest !== binding.standardsDigest) return { reason: 'STANDARDS_DRIFT', expected: binding.standardsDigest, current: digest }
  }
  for (const key of ['intentRevision', 'criteriaRevision', 'appointmentGeneration', 'targetRef', 'acceptanceCriteria']) {
    const supplied = current[key]
    if (supplied === undefined || supplied === null) continue
    if (binding[key] === undefined || binding[key] === null) continue
    if (typeof binding[key] === 'object' || typeof supplied === 'object') {
      if (digestJson(binding[key]) !== digestJson(supplied)) return { reason: key + '_DRIFT', expected: binding[key], current: supplied }
    } else if (String(binding[key]) !== String(supplied)) return { reason: key + '_DRIFT', expected: binding[key], current: supplied }
  }
  return null
}

export function staleError(reason, details) {
  const labels = {
    OPTION_DRIFT: '决策选项/目标/标准已变化',
    DEADLINE_MISSING: '高影响决策缺少有效期限',
    DEADLINE_INVALID: '决策期限非法或状态不明',
    LEGACY_SCOPE_MISSING: '旧批准缺少完整的期限、意图或范围绑定',
    EVIDENCE_DRIFT: '决策绑定的证据已变化或缺失',
    STANDARDS_DRIFT: '决策绑定的标准/项目配置已变化',
    INTENT_REVISION_DRIFT: '决策绑定的意图版本已变化',
    CRITERIA_REVISION_DRIFT: '决策绑定的验收标准版本已变化',
    APPOINTMENT_DRIFT: '决策绑定的任职代次已变化',
    TARGET_DRIFT: '决策绑定的目标已变化',
    ACCEPTANCE_CRITERIA_DRIFT: '验收标准已变化',
  }
  const label = labels[reason] || '决策授权范围已失效'
  return domainError(CODES.DECISION_STALE, label + '，须重新提交并经同意后再执行', { reason, requiresResubmit: true, ...(details || {}) })
}
