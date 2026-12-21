// workbench/application/metrics.js
// ADR-0009 §11.2 / 评审点 17 / §14：Token 与质量指标（口径定义 + 纯计算器 + 项目库采集）。
// 指标以“通过交付/最终合入的单位成本、缺陷率与人工负担”为准，不追求最低 token。
//
// 采集不新增表：
//   - tokens/retrievals/humanInterventions 等用量样本 → events 表 kind='metrics/sample'（append-only）；
//   - 验收通过/已合入交付单位数 → delivery_units 表的 state_json（verification / integration）；
//   - QA 拒签次数 → metrics/sample.rejectedQa + events 表 session/end 的 failureCode='QA_REJECTED'。
// 数据不足时对应计数为 0；采集失败不抛，结果带 error 字段。

import { newId, nowIso } from '../host/util.js'

export const DELIVERY_METRIC_NAMES = Object.freeze([
  'tokens_per_accepted_delivery',
  'tokens_per_merged_delivery',
  'tokens_per_rejected_qa',
  'context_reuse_rate',
  'duplicate_retrieval_rate',
  'retry_token_ratio',
  'human_intervention_count',
])

/** 用量/计数样本写入 events 表时使用的 kind（§18 事件模型，不新增表）。 */
export const METRICS_SAMPLE_KIND = 'metrics/sample'

/** 样本 payload 的规范化数值字段（缺失一律按 0 落库）。 */
export const METRICS_SAMPLE_FIELDS = Object.freeze([
  'totalTokens',
  'cachedTokens',
  'inputTokens',
  'retryTokens',
  'retrievals',
  'duplicateRetrievals',
  'humanInterventions',
  'rejectedQa',
])

const FIELD_ALIASES = Object.freeze({
  total_tokens: 'totalTokens',
  cached_tokens: 'cachedTokens',
  input_tokens: 'inputTokens',
  retry_tokens: 'retryTokens',
  duplicate_retrievals: 'duplicateRetrievals',
  human_interventions: 'humanInterventions',
  rejected_qa: 'rejectedQa',
})

function n(v) { const x = Number(v); return Number.isFinite(x) ? x : 0 }
function ratio(num, den) { const d = n(den); return d > 0 ? n(num) / d : null }
function count(v) { return Math.max(0, n(v)) }
function errorText(error) { return String(error && error.message ? error.message : error) }

function parseJsonSafe(text, fallback) {
  if (text === undefined || text === null || text === '') return fallback
  if (typeof text === 'object') return text
  try { return JSON.parse(text) } catch (error) { return fallback }
}

/**
 * 计算交付质量/成本指标（纯函数）。
 * @param {object} input {
 *   totalTokens, cachedTokens, inputTokens,
 *   acceptedDeliveries, mergedDeliveries, rejectedQa,
 *   retrievals, duplicateRetrievals, retryTokens, humanInterventions
 * }
 */
export function computeDeliveryMetrics(input = {}) {
  const totalTokens = n(input.totalTokens)
  return {
    tokens_per_accepted_delivery: ratio(totalTokens, input.acceptedDeliveries),
    tokens_per_merged_delivery: ratio(totalTokens, input.mergedDeliveries),
    tokens_per_rejected_qa: ratio(totalTokens, input.rejectedQa),
    context_reuse_rate: ratio(input.cachedTokens, input.inputTokens || totalTokens),
    duplicate_retrieval_rate: ratio(input.duplicateRetrievals, input.retrievals),
    retry_token_ratio: ratio(input.retryTokens, totalTokens),
    human_intervention_count: n(input.humanInterventions),
  }
}

/** 兼容 ProjectDb（有 .db / .projectId / appendEvent）与裸 DatabaseSync。 */
function rawOf(db) {
  if (!db) return undefined
  if (db.db && typeof db.db.prepare === 'function') return db.db
  if (typeof db.prepare === 'function') return db
  return undefined
}

function projectIdOf(db, options = {}) {
  if (db && typeof db.projectId === 'string' && db.projectId) return db.projectId
  if (options && options.projectId) return String(options.projectId)
  const raw = rawOf(db)
  if (!raw) return undefined
  try {
    const row = raw.prepare('SELECT id FROM projects LIMIT 1').get()
    return row && row.id ? String(row.id) : undefined
  } catch (error) { return undefined }
}

function normalizeAt(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : undefined
  if (typeof value === 'number') {
    const date = new Date(value)
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
  }
  return String(value)
}

function parseTime(value) {
  if (value === undefined || value === null || value === '') return undefined
  const date = value instanceof Date ? value : new Date(value)
  const ms = date.getTime()
  return Number.isFinite(ms) ? ms : undefined
}

function inPeriod(at, sinceMs, untilMs) {
  if (sinceMs === undefined && untilMs === undefined) return true
  const ms = parseTime(at)
  if (ms === undefined) return false
  if (sinceMs !== undefined && ms < sinceMs) return false
  if (untilMs !== undefined && ms > untilMs) return false
  return true
}

/** 把任意输入规范化为样本 payload（全部为 >= 0 的数值）。 */
export function normalizeMetricsSample(input = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const out = {}
  for (const key of METRICS_SAMPLE_FIELDS) out[key] = count(src[key])
  for (const alias of Object.keys(FIELD_ALIASES)) {
    const key = FIELD_ALIASES[alias]
    if (src[key] === undefined && src[alias] !== undefined) out[key] = count(src[alias])
  }
  return out
}

/** 裸 DatabaseSync 兜底：直接向 events 表追加一条事件（ProjectDb 路径不走到这里）。 */
function insertEventRaw(raw, projectId, eventInput) {
  const at = eventInput.at || nowIso()
  if (eventInput.idempotencyKey) {
    const existing = raw.prepare('SELECT id, seq, at FROM events WHERE project_id = ? AND idempotency_key = ?')
      .get(projectId, eventInput.idempotencyKey)
    if (existing) return { id: existing.id, seq: Number(existing.seq), at: existing.at, duplicate: true }
  }
  const last = raw.prepare('SELECT MAX(seq) AS s FROM events WHERE project_id = ?').get(projectId)
  const seq = (last && last.s ? Number(last.s) : 0) + 1
  const id = newId('evt')
  raw.prepare(
    'INSERT INTO events(id, project_id, seq, at, kind, actor_session, role, slice_id, subject_type, subject_id, payload_json, schema_version, idempotency_key, causation_id, correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id, projectId, seq, at, eventInput.kind ?? METRICS_SAMPLE_KIND,
    eventInput.actorSession ?? null, eventInput.role ?? null, eventInput.sliceId ?? null,
    eventInput.subjectType ?? null, eventInput.subjectId ?? null,
    JSON.stringify(eventInput.payload ?? {}), 1,
    eventInput.idempotencyKey ?? null, null, null,
  )
  return { id, seq, at, duplicate: false }
}

/**
 * 记录一条用量/计数样本：写入 events 表 kind='metrics/sample'（不新增表、不改其它表）。
 * 失败不抛：返回 { ok:false, error }，不阻断调用方主流程。
 *
 * @param {object} db ProjectDb（主路径）或裸 DatabaseSync
 * @param {object} input 样本数值（camelCase，兼容 snake_case），另可带 at/sliceId/actorSession/role/idempotencyKey
 * @returns {{ok:boolean, kind?:string, id?:string, seq?:number, at?:string, duplicate?:boolean, payload:object, error?:string}}
 */
export function recordMetricsSample(db, input = {}) {
  let payload = normalizeMetricsSample(input)
  try {
    const opts = input && typeof input === 'object' ? input : {}
    payload = normalizeMetricsSample(opts)
    const raw = rawOf(db)
    if (!raw) return { ok: false, error: 'recordMetricsSample: 无法访问数据库（需要 ProjectDb 或 DatabaseSync）', payload }
    const eventInput = {
      kind: METRICS_SAMPLE_KIND,
      at: normalizeAt(opts.at),
      payload,
    }
    if (opts.sliceId) eventInput.sliceId = opts.sliceId
    if (opts.actorSession) eventInput.actorSession = opts.actorSession
    if (opts.role) eventInput.role = opts.role
    if (opts.subjectType) eventInput.subjectType = opts.subjectType
    if (opts.subjectId) eventInput.subjectId = opts.subjectId
    if (opts.idempotencyKey) eventInput.idempotencyKey = opts.idempotencyKey

    let appended
    if (typeof db.appendEvent === 'function' && db.projectId) {
      const run = () => db.appendEvent(eventInput)
      appended = typeof db.tx === 'function' ? db.tx(run) : run()
    } else {
      const projectId = projectIdOf(db, opts)
      if (!projectId) return { ok: false, error: 'recordMetricsSample: 无法确定 projectId', payload }
      appended = insertEventRaw(raw, projectId, eventInput)
    }
    return {
      ok: true,
      kind: METRICS_SAMPLE_KIND,
      id: appended.id,
      seq: appended.seq,
      at: appended.at,
      duplicate: Boolean(appended.duplicate),
      payload,
    }
  } catch (error) {
    return { ok: false, error: 'recordMetricsSample: ' + errorText(error), payload }
  }
}

function selectEventsByKind(raw, projectId, kind) {
  if (projectId) {
    return raw.prepare('SELECT at, payload_json FROM events WHERE project_id = ? AND kind = ? ORDER BY seq ASC').all(projectId, kind)
  }
  return raw.prepare('SELECT at, payload_json FROM events WHERE kind = ? ORDER BY seq ASC').all(kind)
}

/**
 * 从项目库聚合计算 §11.2 的 7 项交付指标（只读、不抛）。
 *
 * 数据来源：
 *   - acceptedDeliveries / mergedDeliveries：delivery_units.state_json 的 verification='passed' / integration='merged'；
 *   - token、retrieval、humanInterventions 等：events 表 kind='metrics/sample' 的 payload 求和；
 *   - rejectedQa：样本 payload.rejectedQa 求和 + session/end 事件中 failureCode='QA_REJECTED' 的次数。
 * 可选 options.since / options.until（ISO 时间；按 event.at 过滤样本与拒签事件）。
 * 数据不足时对应计数为 0；失败时返回零值指标并带 error 字段。
 *
 * @param {object} db ProjectDb（主路径）或裸 DatabaseSync
 * @param {{since?:string|Date, until?:string|Date, projectId?:string}} options
 * @returns {object} computeDeliveryMetrics 的结果 + { sourceCounts, error? }
 */
export function collectDeliveryMetrics(db, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const sinceMs = parseTime(opts.since)
  const untilMs = parseTime(opts.until)
  const sourceCounts = {
    deliveryUnits: 0,
    acceptedDeliveries: 0,
    mergedDeliveries: 0,
    sampleEvents: 0,
    rejectedQaEvents: 0,
    totalTokens: 0,
    cachedTokens: 0,
    inputTokens: 0,
    retryTokens: 0,
    retrievals: 0,
    duplicateRetrievals: 0,
    humanInterventions: 0,
    rejectedQa: 0,
    since: opts.since ?? null,
    until: opts.until ?? null,
  }
  const raw = rawOf(db)
  if (!raw) {
    return {
      ...computeDeliveryMetrics({}),
      sourceCounts,
      error: 'collectDeliveryMetrics: 无法访问数据库（需要 ProjectDb 或 DatabaseSync）',
    }
  }
  const projectId = projectIdOf(db, opts)
  const errors = []

  // 1) delivery_units：验收通过数 / 已合入数
  let unitsTotal = 0
  let acceptedDeliveries = 0
  let mergedDeliveries = 0
  try {
    const rows = projectId
      ? raw.prepare('SELECT state_json FROM delivery_units WHERE project_id = ?').all(projectId)
      : raw.prepare('SELECT state_json FROM delivery_units').all()
    unitsTotal = rows.length
    for (const row of rows) {
      const parsed = parseJsonSafe(row.state_json, {})
      const state = parsed && typeof parsed === 'object' && parsed.state && typeof parsed.state === 'object'
        ? parsed.state : parsed
      if (state && state.verification === 'passed') acceptedDeliveries += 1
      if (state && state.integration === 'merged') mergedDeliveries += 1
    }
  } catch (error) {
    errors.push('delivery_units: ' + errorText(error))
  }

  // 2) metrics/sample 事件：token / retrieval / humanInterventions / rejectedQa 样本求和
  const sums = {}
  for (const key of METRICS_SAMPLE_FIELDS) sums[key] = 0
  let sampleEvents = 0
  try {
    const rows = selectEventsByKind(raw, projectId, METRICS_SAMPLE_KIND)
    for (const row of rows) {
      if (!inPeriod(row.at, sinceMs, untilMs)) continue
      sampleEvents += 1
      const payload = parseJsonSafe(row.payload_json, {})
      for (const key of METRICS_SAMPLE_FIELDS) sums[key] += count(payload && payload[key])
    }
  } catch (error) {
    errors.push('metrics/sample: ' + errorText(error))
  }

  // 3) QA 拒签事件：验收会话离场 verdict=rejected → session/end payload.failureCode='QA_REJECTED'
  let rejectedQaEvents = 0
  try {
    const rows = selectEventsByKind(raw, projectId, 'session/end')
    for (const row of rows) {
      if (!inPeriod(row.at, sinceMs, untilMs)) continue
      const payload = parseJsonSafe(row.payload_json, {})
      if (payload && payload.failureCode === 'QA_REJECTED') rejectedQaEvents += 1
    }
  } catch (error) {
    errors.push('session/end: ' + errorText(error))
  }

  const rejectedQa = sums.rejectedQa + rejectedQaEvents
  sourceCounts.deliveryUnits = unitsTotal
  sourceCounts.acceptedDeliveries = acceptedDeliveries
  sourceCounts.mergedDeliveries = mergedDeliveries
  sourceCounts.sampleEvents = sampleEvents
  sourceCounts.rejectedQaEvents = rejectedQaEvents
  sourceCounts.totalTokens = sums.totalTokens
  sourceCounts.cachedTokens = sums.cachedTokens
  sourceCounts.inputTokens = sums.inputTokens
  sourceCounts.retryTokens = sums.retryTokens
  sourceCounts.retrievals = sums.retrievals
  sourceCounts.duplicateRetrievals = sums.duplicateRetrievals
  sourceCounts.humanInterventions = sums.humanInterventions
  sourceCounts.rejectedQa = rejectedQa

  const metrics = computeDeliveryMetrics({
    totalTokens: sums.totalTokens,
    cachedTokens: sums.cachedTokens,
    inputTokens: sums.inputTokens,
    retryTokens: sums.retryTokens,
    retrievals: sums.retrievals,
    duplicateRetrievals: sums.duplicateRetrievals,
    humanInterventions: sums.humanInterventions,
    acceptedDeliveries,
    mergedDeliveries,
    rejectedQa,
  })
  const result = { ...metrics, sourceCounts }
  if (errors.length > 0) result.error = errors.join('; ')
  return result
}
