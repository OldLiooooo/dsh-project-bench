// workbench/application/capacity-service.js
// ADR-0017（T27–T30）：跨项目共享容量协调器。
//
// 定位：一份共享 SQLite 账本（默认 $DSH_HOME/storages/workbench-control/capacity.db，或显式 dbPath）。
//   - 各项目库隔离不变；账本只存资源池、匿名占用引用（projectId/runId/ownerRef）、代次与用量，
//     不存正文/提示词/凭据。
//   - 同一协调器内多资源预留是一个 IMMEDIATE 事务：全部可用才一起占用，否则整条请求排队，
//     不会"占了一半再等另一半"。
//
// 核心不变量（均可在 tests/unit/adr17-capacity.test.mjs 复核）：
//   1. capacityRequestId（逻辑请求）≠ attemptId（供应方真实尝试）。同 requestId 重放幂等；
//      重试必须新 attemptId 并真实计费；重复回执不重复扣；乱序/迟到回执不为负。
//   2. 用量从 cap_attempts 明细聚合得出，不维护可被减成负数的计数器。
//   3. 缺用量 = unknown：结算时保留预估占用（不回落为 0），报告里 unknownAttempts / usageComplete 明示。
//   4. 取消：cancel_requested/stop_requested → stopping → stopped；超时 stop_unknown。
//      只有队列/host/children/provider 各维度证据齐全才释放；本地停止 ≠ 供应商/远端已停止。
//      stop_unknown 与未知归属的占用一直保留，直到显式核对。
//   5. 续租/释放/开始尝试/结算都校验 ownerEpoch；代次不符一律拒绝，旧实例迟到回执不改新租约。
//   6. 项目间轮转（按项目最近获准次序）；项目内优先级 + 等待时长；前台/恢复可使用保留槽位。
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { openLedger } from '../storage/adr17-18-ledger.js'
import { newId } from '../host/util.js'

export const LANES = Object.freeze(['stop', 'recovery', 'foreground', 'normal', 'background'])
export const INTERACTIVE_LANES = Object.freeze(['stop', 'recovery', 'foreground'])
const LANE_RANK = Object.freeze({ stop: 50, recovery: 40, foreground: 30, normal: 20, background: 10 })
export const POOL_KINDS = Object.freeze(['concurrency', 'exclusive', 'rpm', 'tpm', 'cost', 'disk'])
export const REQUEST_STATES = Object.freeze(['queued', 'reserved', 'completed', 'released', 'cancelled'])
export const CANCEL_STATES = Object.freeze(['none', 'cancel_requested', 'stop_requested', 'stopping', 'stopped', 'stop_unknown'])
export const STOP_OPEN_STATES = Object.freeze(['cancel_requested', 'stop_requested', 'stopping'])
export const STOP_DIMENSIONS = Object.freeze(['queue', 'host', 'children', 'provider'])
export const WAIT_REASONS = Object.freeze(['pool_saturated', 'exclusive_busy', 'rate_limited', 'budget_exhausted', 'disk_low', 'project_paused'])
const DEFAULT_STOP_TIMEOUT_MS = 30_000
const DEFAULT_WINDOW_MS = 60_000
const DEFAULT_TTL_MS = 120_000

export function defaultCapacityDbPath() {
  const explicit = process.env.PROJECT_WORKBENCH_CAPACITY_DB
  if (explicit && String(explicit).trim() !== '') return resolve(String(explicit).trim())
  const home = process.env.DSH_HOME && String(process.env.DSH_HOME).trim() !== '' ? String(process.env.DSH_HOME).trim() : join(homedir(), '.dsh')
  return join(home, 'storages', 'workbench-control', 'capacity.db')
}

function capError(code, message, details) {
  const error = new Error(message || code)
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

function toMs(now) {
  if (now === undefined || now === null) return Date.now()
  if (typeof now === 'number' && Number.isFinite(now)) return now
  if (now instanceof Date) return now.getTime()
  const parsed = Date.parse(String(now))
  return Number.isFinite(parsed) ? parsed : Date.now()
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}'
}

function digestOf(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

function parseJson(text, fallback) {
  try { return text === null || text === undefined ? fallback : JSON.parse(text) } catch { return fallback }
}

function nonNegativeNumber(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined
}

/**
 * 解析供应方用量。缺字段/非法值 → known:false；显式 0 是已知的 0。
 * @returns {{known:boolean,tokens:number|null,fields:string[]}}
 */
export function parseTokenUsage(usage) {
  if (!usage || typeof usage !== 'object') return { known: false, tokens: null, fields: [] }
  const input = nonNegativeNumber(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokens)
  const output = nonNegativeNumber(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? usage.completionTokens)
  const cacheRead = nonNegativeNumber(usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? usage.cacheRead)
  const cacheWrite = nonNegativeNumber(usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? usage.cacheWrite)
  const parts = [input, output, cacheRead, cacheWrite].filter((v) => v !== undefined)
  if (parts.length > 0) return { known: true, tokens: parts.reduce((a, b) => a + b, 0), fields: ['components'] }
  const total = nonNegativeNumber(usage.totalTokens ?? usage.total_tokens ?? usage.tokens)
  if (total !== undefined) return { known: true, tokens: total, fields: ['total'] }
  return { known: false, tokens: null, fields: [] }
}

function parseCost(receipt) {
  if (!receipt || typeof receipt !== 'object') return undefined
  const candidates = [receipt.cost, receipt.costUsd, receipt.cost_usd, receipt.usage && receipt.usage.cost, receipt.usage && receipt.usage.costUsd]
  for (const value of candidates) {
    const n = nonNegativeNumber(value)
    if (n !== undefined) return n
  }
  return undefined
}

export function createCapacityService(options = {}) {
  const dbPath = options.dbPath || defaultCapacityDbPath()
  const ledger = openLedger(dbPath, 'capacity')
  const raw = ledger.raw
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
  const nowMs = (now) => (now === undefined || now === null ? toMs(clock()) : toMs(now))
  let closed = false

  function tx(fn) {
    if (raw.isTransaction) return fn()
    raw.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      raw.exec('COMMIT')
      return result
    } catch (error) {
      try { raw.exec('ROLLBACK') } catch { /* keep original */ }
      throw error
    }
  }

  function metaInteger(key, initial = 0) {
    const row = raw.prepare('SELECT value FROM cap_meta WHERE key = ?').get(key)
    if (row) return Number(row.value)
    raw.prepare('INSERT INTO cap_meta(key, value) VALUES (?, ?)').run(key, String(initial))
    return initial
  }

  function nextCounter(key) {
    const next = metaInteger(key, 0) + 1
    raw.prepare('INSERT INTO cap_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(next))
    return next
  }

  function eventLocked(atMs, projectId, requestId, kind, payload = {}) {
    raw.prepare('INSERT INTO cap_events(at_ms, project_id, request_id, kind, payload_json) VALUES (?,?,?,?,?)')
      .run(atMs, projectId ?? null, requestId ?? null, kind, JSON.stringify(payload ?? {}))
  }

  function notifyLocked(atMs, projectId, poolId, kind, message, payload = {}) {
    raw.prepare('INSERT INTO cap_notifications(at_ms, project_id, pool_id, kind, message, payload_json) VALUES (?,?,?,?,?,?)')
      .run(atMs, projectId ?? null, poolId, kind, message, JSON.stringify(payload ?? {}))
  }

  // ------------------------------------------------------------------ pools

  function configurePool(input = {}) {
    const poolId = typeof input.poolId === 'string' ? input.poolId.trim() : ''
    if (!poolId) throw capError('INVALID', 'poolId 必须是非空字符串')
    const kind = input.kind
    if (!POOL_KINDS.includes(kind)) throw capError('INVALID', '未知资源池类型：' + String(kind))
    const capacity = Number(input.capacity)
    if (!Number.isFinite(capacity) || capacity < 0) throw capError('INVALID', 'capacity 必须是非负有限数')
    const soft = input.softLimit === undefined || input.softLimit === null ? null : Number(input.softLimit)
    if (soft !== null && (!Number.isFinite(soft) || soft < 0)) throw capError('INVALID', 'softLimit 必须是非负有限数')
    const windowMs = ['rpm', 'tpm'].includes(kind) ? Math.max(1, Number(input.windowMs) || DEFAULT_WINDOW_MS) : null
    const reserveInteractive = Math.min(capacity, Math.max(0, Number(input.reserveInteractive) || 0))
    return tx(() => {
      const at = nowMs(input.now)
      raw.prepare(`INSERT INTO cap_pools(pool_id, kind, capacity, soft_limit, window_ms, reserve_interactive, soft_notified, updated_ms)
        VALUES (?,?,?,?,?,?,0,?)
        ON CONFLICT(pool_id) DO UPDATE SET kind=excluded.kind, capacity=excluded.capacity, soft_limit=excluded.soft_limit,
          window_ms=excluded.window_ms, reserve_interactive=excluded.reserve_interactive, soft_notified=0, updated_ms=excluded.updated_ms`)
        .run(poolId, kind, capacity, soft, windowMs, reserveInteractive, at)
      return poolView(raw.prepare('SELECT * FROM cap_pools WHERE pool_id = ?').get(poolId))
    })
  }

  function getPool(poolId) {
    return raw.prepare('SELECT * FROM cap_pools WHERE pool_id = ?').get(poolId)
  }

  function poolView(row) {
    if (!row) return undefined
    return {
      poolId: row.pool_id, kind: row.kind, capacity: Number(row.capacity),
      softLimit: row.soft_limit === null ? null : Number(row.soft_limit), windowMs: row.window_ms === null ? null : Number(row.window_ms),
      reserveInteractive: Number(row.reserve_interactive), softNotified: Boolean(row.soft_notified),
    }
  }

  /** 当前池占用（从明细聚合；未知用量保留预估）。 */
  function poolUsage(poolRow, atMs) {
    const windowMs = poolRow.window_ms === null ? null : Number(poolRow.window_ms)
    if (poolRow.kind === 'concurrency' || poolRow.kind === 'exclusive' || poolRow.kind === 'disk') {
      const row = raw.prepare('SELECT COALESCE(SUM(units), 0) AS used FROM cap_reservations WHERE pool_id = ? AND held = 1').get(poolRow.pool_id)
      return { kind: poolRow.kind, used: Number(row.used), reservedUnknown: 0, inFlight: 0, unknownAttempts: 0, usageComplete: true }
    }
    let cutoff = null
    if (windowMs !== null) cutoff = atMs - windowMs
    const rows = raw.prepare(`SELECT a.* FROM cap_attempts a JOIN cap_reservations r ON r.request_id = a.request_id AND r.pool_id = ?
      WHERE r.kind = ? ${cutoff !== null ? 'AND a.started_ms > ?' : ''}`).all(...[poolRow.pool_id, poolRow.kind, ...(cutoff !== null ? [cutoff] : [])])
    let used = 0
    let reservedUnknown = 0
    let inFlight = 0
    let unknownAttempts = 0
    let knownTokens = 0
    let unknownTokensReserve = 0
    for (const a of rows) {
      if (poolRow.kind === 'rpm') { used += 1; continue }
      const settled = a.state === 'settled'
      if (!settled) {
        inFlight += 1
        used += poolRow.kind === 'tpm' ? Number(a.estimate_tokens) : Number(a.estimate_cost)
        continue
      }
      if (poolRow.kind === 'tpm') {
        if (a.tokens_known) { used += Number(a.actual_tokens); knownTokens += Number(a.actual_tokens) } else {
          unknownAttempts += 1
          used += Number(a.estimate_tokens)
          unknownTokensReserve += Number(a.estimate_tokens)
        }
      } else {
        if (a.cost_known) { used += Number(a.actual_cost) } else if (Number(a.estimate_cost) > 0) {
          unknownAttempts += 1
          used += Number(a.estimate_cost)
        } else if (!a.tokens_known) {
          unknownAttempts += 1
        }
      }
    }
    if (poolRow.kind === 'cost') {
      // 已预留但尚未开始任何尝试的逻辑请求：其预估费用计入占用（先预估再结算；开始尝试后由 attempt 明细接管，避免双计）。
      const pending = raw.prepare(`SELECT q.estimate_cost AS est FROM cap_requests q JOIN cap_reservations r ON r.request_id = q.request_id AND r.pool_id = ?
        WHERE q.state = 'reserved' AND r.held = 1 AND NOT EXISTS (SELECT 1 FROM cap_attempts a WHERE a.request_id = q.request_id)`).all(poolRow.pool_id)
      for (const p of pending) used += Number(p.est)
    }
    return {
      kind: poolRow.kind, used, reservedUnknown: unknownTokensReserve, inFlight, unknownAttempts,
      usageComplete: unknownAttempts === 0, knownTokens, windowMs,
    }
  }

  function oldestAttemptMs(poolId) {
    const row = raw.prepare(`SELECT MIN(a.started_ms) AS oldest FROM cap_attempts a JOIN cap_reservations r ON r.request_id = a.request_id AND r.pool_id = ? WHERE r.kind IN ('rpm','tpm')`).get(poolId)
    return row && row.oldest !== null && row.oldest !== undefined ? Number(row.oldest) : null
  }

  /**
   * 检查一组资源此刻能否给这条请求（纯读）。
   * @returns {{ok:boolean, blocks:Array<{poolId,kind,reason,available,capacity,need,retryAfterMs,softExceeded}>}}
   */
  function evaluate(pools, lane, estimateTokens, estimateCost, atMs) {
    const interactive = INTERACTIVE_LANES.includes(lane)
    const blocks = []
    for (const rs of pools) {
      const pool = getPool(rs.poolId)
      if (!pool) throw capError('POOL_NOT_CONFIGURED', '资源池未配置：' + rs.poolId, { poolId: rs.poolId })
      const kind = pool.kind
      const unitNeed = kind === 'rpm' ? 1 : kind === 'tpm' ? estimateTokens : kind === 'cost' ? estimateCost : Number(rs.units === undefined ? 1 : rs.units)
      if (!Number.isFinite(unitNeed) || unitNeed < 0) throw capError('INVALID', 'units/estimate 必须是非负有限数')
      const usage = poolUsage(pool, atMs)
      if (kind === 'concurrency' || kind === 'exclusive' || kind === 'disk') {
        const reservedHeadroom = interactive ? 0 : Number(pool.reserve_interactive)
        const limit = Math.max(0, Number(pool.capacity) - reservedHeadroom)
        const need = Number(rs.units === undefined ? 1 : rs.units)
        if (usage.used + need > limit + 1e-9) {
          const reason = kind === 'exclusive' ? 'exclusive_busy' : kind === 'disk' ? 'disk_low' : 'pool_saturated'
          blocks.push({ ok: false, poolId: pool.pool_id, kind, reason, available: Math.max(0, limit - usage.used), capacity: Number(pool.capacity), need, reservedForInteractive: reservedHeadroom })
          continue
        }
        const softLimit = pool.soft_limit === null ? null : Number(pool.soft_limit)
        blocks.push({ ok: true, poolId: pool.pool_id, kind, projected: usage.used + need, softExceeded: softLimit !== null && usage.used + need >= softLimit, softLimit })
      } else {
        const projected = usage.used + unitNeed
        const softLimit = pool.soft_limit === null ? null : Number(pool.soft_limit)
        if (projected > Number(pool.capacity) + 1e-9) {
          let retryAfterMs = null
          if (kind === 'rpm' || kind === 'tpm') {
            const oldest = oldestAttemptMs(pool.pool_id)
            if (oldest !== null && pool.window_ms !== null) retryAfterMs = Math.max(0, oldest + Number(pool.window_ms) - atMs)
          }
          blocks.push({
            ok: false, poolId: pool.pool_id, kind,
            reason: kind === 'cost' ? 'budget_exhausted' : kind === 'disk' ? 'disk_low' : 'rate_limited',
            available: Math.max(0, Number(pool.capacity) - usage.used), capacity: Number(pool.capacity), need: unitNeed,
            retryAfterMs, usageUnknown: usage.unknownAttempts > 0,
          })
          continue
        }
        blocks.push({ ok: true, poolId: pool.pool_id, kind, projected, softExceeded: softLimit !== null && projected >= softLimit, softLimit })
      }
    }
    return { ok: blocks.every((b) => b.ok === true), blocks }
  }

  function poolSpecs(resources) {
    if (!Array.isArray(resources) || resources.length === 0) throw capError('INVALID', 'resources 必须是非空数组')
    const seen = new Set()
    return resources.map((rs) => {
      const poolId = typeof rs === 'string' ? rs : String(rs && rs.poolId || '').trim()
      if (!poolId) throw capError('INVALID', '资源项缺少 poolId')
      if (seen.has(poolId)) throw capError('INVALID', '同一请求内资源池重复：' + poolId)
      seen.add(poolId)
      const units = rs && typeof rs === 'object' && rs.units !== undefined ? Number(rs.units) : 1
      if (!Number.isFinite(units) || units <= 0) throw capError('INVALID', '资源 units 必须是正数')
      return { poolId, units }
    })
  }

  function requestRow(requestId) {
    return raw.prepare('SELECT * FROM cap_requests WHERE request_id = ?').get(String(requestId || ''))
  }

  function reservationsOf(requestId) {
    return raw.prepare('SELECT * FROM cap_reservations WHERE request_id = ? ORDER BY pool_id').all(requestId)
  }

  function attemptsOf(requestId) {
    return raw.prepare('SELECT * FROM cap_attempts WHERE request_id = ? ORDER BY attempt_no').all(requestId)
  }

  function evidenceOf(requestId) {
    const out = {}
    for (const row of raw.prepare('SELECT * FROM cap_stop_evidence WHERE request_id = ?').all(requestId)) out[row.dimension] = { confirmed: Boolean(row.confirmed), evidenceRef: row.evidence_ref ?? undefined, at: new Date(row.at_ms).toISOString() }
    return out
  }

  function requiredStopDimensions(request, attempts) {
    if (attempts.length === 0) return ['queue']
    const dims = ['host', 'children', 'provider']
    if (request.channel_id) dims.push('queue')
    return dims
  }

  function requestView(row, optionsView = {}) {
    if (!row) return undefined
    const attempts = attemptsOf(row.request_id)
    const reservations = reservationsOf(row.request_id)
    const evidence = evidenceOf(row.request_id)
    const required = requiredStopDimensions(row, attempts)
    const missingDims = (STOP_OPEN_STATES.includes(row.cancel_state) || row.cancel_state === 'stop_unknown')
      ? required.filter((d) => !evidence[d] || !evidence[d].confirmed) : []
    const knownTokens = attempts.filter((a) => a.state === 'settled' && a.tokens_known).reduce((sum, a) => sum + Number(a.actual_tokens), 0)
    const unknownAttempts = attempts.filter((a) => a.state === 'settled' && !a.tokens_known).length
    const reservedUnknownTokens = attempts.filter((a) => a.state === 'settled' && !a.tokens_known).reduce((sum, a) => sum + Number(a.estimate_tokens), 0)
    const estimatedTokens = attempts.reduce((sum, a) => sum + Number(a.estimate_tokens), 0)
    const knownCost = attempts.filter((a) => a.state === 'settled' && a.cost_known && a.actual_cost !== null).reduce((sum, a) => sum + Number(a.actual_cost), 0)
    const unknownCostAttempts = attempts.filter((a) => a.state === 'settled' && !a.cost_known).length
    const view = {
      requestId: row.request_id,
      reservationId: row.reservation_id,
      projectId: row.project_id,
      runId: row.run_id ?? undefined,
      direction: row.direction ?? undefined,
      ownerRef: row.owner_ref ?? undefined,
      lane: row.lane,
      priority: Number(row.priority),
      policyVersion: row.policy_version ?? undefined,
      channelId: row.channel_id ?? undefined,
      state: row.state,
      cancelState: row.cancel_state,
      ownerEpoch: Number(row.owner_epoch),
      leaseState: row.lease_state,
      waiting: row.state === 'queued',
      waitReason: row.wait_reason ?? null,
      waitDetail: parseJson(row.wait_detail_json, null),
      leaseExpiresAt: row.expires_ms === null ? null : new Date(Number(row.expires_ms)).toISOString(),
      lastConfirmedAt: row.last_confirmed_ms === null ? null : new Date(Number(row.last_confirmed_ms)).toISOString(),
      createdAt: new Date(Number(row.created_ms)).toISOString(),
      externalResult: Boolean(row.external_result),
      usage: {
        estimatedTokens, actualTokens: knownTokens, unknownAttempts,
        tokensComplete: unknownAttempts === 0,
        unknownTokensHeld: reservedUnknownTokens,
        actualCost: knownCost, unknownCostAttempts,
      },
      attempts: attempts.map((a) => ({
        attemptId: a.attempt_id, attemptNo: Number(a.attempt_no), state: a.state, outcome: a.outcome ?? undefined,
        estimateTokens: Number(a.estimate_tokens), estimateCost: Number(a.estimate_cost),
        tokensKnown: Boolean(a.tokens_known), tokens: a.tokens_known ? Number(a.actual_tokens) : null,
        costKnown: Boolean(a.cost_known), cost: a.cost_known && a.actual_cost !== null ? Number(a.actual_cost) : null,
        usageState: a.usage_state, startedAt: new Date(Number(a.started_ms)).toISOString(),
        settledAt: a.settled_ms === null ? null : new Date(Number(a.settled_ms)).toISOString(),
      })),
      stop: { requiredDimensions: required, evidence, missingDimensions: missingDims },
    }
    if (optionsView.includeResources !== false) {
      view.resources = reservations.map((r) => ({ poolId: r.pool_id, kind: r.kind, units: Number(r.units), held: Boolean(r.held) }))
    }
    return view
  }

  function releaseHeldLocked(requestId, atMs) {
    raw.prepare('UPDATE cap_reservations SET held = 0, released_ms = ? WHERE request_id = ? AND held = 1').run(atMs, requestId)
  }

  // ------------------------------------------------------------------ reservation

  function reserveLocked(req, resources, atMs) {
    const existing = requestRow(req.requestId)
    if (existing) return undefined
    const queueSeq = nextCounter('queue_seq')
    const lane = LANES.includes(req.lane) ? req.lane : 'normal'
    const estimateTokens = Math.max(0, Number(req.estimateTokens) || 0)
    const estimateCost = Math.max(0, Number(req.estimateCost) || 0)
    const ttlMs = Math.max(1, Number(req.ttlMs) || DEFAULT_TTL_MS)
    const digest = req.requestDigest !== undefined ? String(req.requestDigest) : null
    raw.prepare(`INSERT INTO cap_requests(request_id, reservation_id, project_id, run_id, direction, owner_ref, lane, priority,
        policy_version, request_digest, channel_id, estimate_tokens, estimate_cost, state, cancel_state, owner_epoch, queue_seq,
        lease_state, created_ms, updated_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      req.requestId, newId('rsv'), req.projectId, req.runId ?? null, req.direction ?? null, req.ownerRef ?? null, lane,
      Math.trunc(Number(req.priority) || 0), req.policyVersion ?? null, digest, req.channelId ?? null, estimateTokens, estimateCost,
      'queued', 'none', 1, queueSeq, 'ok', atMs, atMs,
    )
    for (const rs of resources) {
      const pool = getPool(rs.poolId)
      raw.prepare('INSERT INTO cap_reservations(request_id, pool_id, kind, units, held, acquired_ms) VALUES (?,?,?,?,0,?)')
        .run(req.requestId, rs.poolId, pool.kind, rs.units, atMs)
    }
    eventLocked(atMs, req.projectId, req.requestId, 'request/created', { lane, priority: Number(req.priority) || 0, estimateTokens, estimateCost, resources: resources.map((r) => r.poolId) })
  }

  function updateWaitLocked(row, evaluation, atMs, reasonOverride, detailOverride) {
    let reason = reasonOverride ?? null
    let detail = detailOverride ?? null
    if (!reason) {
      const blocked = evaluation.blocks.filter((b) => b.ok === false)
      if (blocked.length > 0) {
        reason = blocked[0].reason
        detail = { blockedBy: blocked, evaluatedAt: new Date(atMs).toISOString() }
      }
    }
    raw.prepare('UPDATE cap_requests SET wait_reason = ?, wait_detail_json = ?, updated_ms = ? WHERE request_id = ?')
      .run(reason, detail ? JSON.stringify(detail) : null, atMs, row.request_id)
    return { reason, detail }
  }

  function checkSoftLocked(pool, usage, atMs, projectId, requestId) {
    if (!pool || pool.soft_limit === null) return
    const soft = Number(pool.soft_limit)
    const crossed = usage >= soft
    if (crossed && !pool.soft_notified) {
      raw.prepare('UPDATE cap_pools SET soft_notified = 1 WHERE pool_id = ?').run(pool.pool_id)
      notifyLocked(atMs, projectId, pool.pool_id, 'soft_limit', '资源池 ' + pool.pool_id + ' 达到软阈值（' + usage + '/' + soft + '），硬上限 ' + pool.capacity + ' 仍生效', { usage, softLimit: soft, capacity: Number(pool.capacity), requestId })
      eventLocked(atMs, projectId, requestId, 'pool/soft_limit', { poolId: pool.pool_id, usage, softLimit: soft })
    } else if (!crossed && pool.soft_notified) {
      raw.prepare('UPDATE cap_pools SET soft_notified = 0 WHERE pool_id = ?').run(pool.pool_id)
    }
  }

  function grantLocked(row, atMs) {
    const pools = reservationsOf(row.request_id)
    row.resources = pools.map((r) => ({ poolId: r.pool_id, units: Number(r.units) }))
    const evaluation = evaluate(pools.map((r) => ({ poolId: r.pool_id, units: Number(r.units) })), row.lane, Number(row.estimate_tokens), Number(row.estimate_cost), atMs)
    if (!evaluation.ok) return { granted: false, evaluation }
    const ttlMs = Number(row.__ttlMs) || DEFAULT_TTL_MS
    raw.prepare("UPDATE cap_reservations SET held = 1, acquired_ms = ? WHERE request_id = ?").run(atMs, row.request_id)
    tokenCounter = nextCounter('grant_counter')
    raw.prepare(`INSERT INTO cap_project_turns(project_id, last_granted_seq, last_granted_ms) VALUES (?,?,?)
      ON CONFLICT(project_id) DO UPDATE SET last_granted_seq = excluded.last_granted_seq, last_granted_ms = excluded.last_granted_ms`).run(row.project_id, tokenCounter, atMs)
    raw.prepare(`UPDATE cap_requests SET state = 'reserved', reserved_ms = ?, updated_ms = ?, last_confirmed_ms = ?, expires_ms = ?,
      wait_reason = NULL, wait_detail_json = NULL, lease_state = 'ok' WHERE request_id = ?`).run(atMs, atMs, atMs, atMs + ttlMs, row.request_id)
    eventLocked(atMs, row.project_id, row.request_id, 'request/reserved', { lane: row.lane, priority: Number(row.priority), byRotation: true })
    for (const pool of pools) {
      const poolRow = getPool(pool.pool_id)
      const usage = poolUsage(poolRow, atMs)
      // 授予后再取实际占用（已含本次预留的预估/单位）；不再额外叠加，避免把同一份预估算两次。
      checkSoftLocked(poolRow, usage.used, atMs, row.project_id, row.request_id)
    }
    return { granted: true, evaluation }
  }

  let tokenCounter = 0

  /**
   * 公平轮转：交互/恢复通道优先；同通道内按项目最近一次获准次序轮转（没获准过的先来），
   * 项目内按优先级、再按入队先后。选中但资源暂不够的请求保持排队并刷新等待原因。
   */
  function pumpLocked(atMs, maxGrants = 500) {
    let grantedCount = 0
    for (let round = 0; round < maxGrants; round += 1) {
      const queued = raw.prepare("SELECT * FROM cap_requests WHERE state = 'queued' ORDER BY queue_seq ASC").all()
      if (queued.length === 0) break
      const turns = new Map(raw.prepare('SELECT project_id, last_granted_seq FROM cap_project_turns').all().map((r) => [r.project_id, Number(r.last_granted_seq)]))
      const candidates = queued.map((row) => ({ row, rank: LANE_RANK[row.lane] ?? LANE_RANK.normal, lastTurn: turns.get(row.project_id) ?? 0 }))
      candidates.sort((a, b) => (b.rank - a.rank) || (a.lastTurn - b.lastTurn) || (Number(b.row.priority) - Number(a.row.priority)) || (Number(a.row.queue_seq) - Number(b.row.queue_seq)))
      let granted = false
      for (const candidate of candidates) {
        const row = candidate.row
        // 项目暂停期间不获准新工作（只影响所在项目；其它项目照常轮转）。
        const pausedRow = raw.prepare('SELECT paused FROM cap_projects WHERE project_id = ?').get(row.project_id)
        if (pausedRow && pausedRow.paused) continue
        const pools = reservationsOf(row.request_id).map((r) => ({ poolId: r.pool_id, units: Number(r.units) }))
        const evaluation = evaluate(pools, row.lane, Number(row.estimate_tokens), Number(row.estimate_cost), atMs)
        if (!evaluation.ok) continue
        const result = grantLocked(row, atMs)
        if (result.granted) { grantedCount += 1; granted = true; break }
      }
      if (!granted) break
    }
    // 刷新仍排队者的等待原因
    for (const row of raw.prepare("SELECT * FROM cap_requests WHERE state = 'queued'").all()) {
      const paused = raw.prepare('SELECT paused, pause_reason FROM cap_projects WHERE project_id = ?').get(row.project_id)
      if (paused && paused.paused) { updateWaitLocked(row, null, atMs, 'project_paused', { reason: paused.pause_reason || 'paused' }); continue }
      const pools = reservationsOf(row.request_id).map((r) => ({ poolId: r.pool_id, units: Number(r.units) }))
      const evaluation = evaluate(pools, row.lane, Number(row.estimate_tokens), Number(row.estimate_cost), atMs)
      updateWaitLocked(row, evaluation, atMs)
    }
    return grantedCount
  }

  /**
   * 申请容量。返回 {requestId, reservationId, status:'reserved'|'queued', waitReason?, ...}。
   * 相同 requestId + 相同 requestDigest → 幂等返回当前状态；同 ID 不同内容 → REQUEST_CONTENT_CHANGED。
   */
  function reserve(input = {}) {
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
    if (!requestId) throw capError('INVALID', 'requestId 必须是非空字符串')
    if (!projectId) throw capError('INVALID', 'projectId 必须是非空字符串')
    const resources = poolSpecs(input.resources)
    if (input.lane !== undefined && !LANES.includes(input.lane)) throw capError('INVALID', '未知通道：' + String(input.lane))
    const digest = input.requestDigest === undefined ? undefined : String(input.requestDigest)
    const at = nowMs(input.now)
    return tx(() => {
      const existing = requestRow(requestId)
      if (existing) {
        if (digest !== undefined && existing.request_digest !== null && existing.request_digest !== digest) {
          throw capError('REQUEST_CONTENT_CHANGED', '同一 capacityRequestId 的请求内容发生变化', { requestId })
        }
        return { ...requestView(existing), created: false, duplicate: true }
      }
      const req = { ...input, requestId, projectId, resources, requestDigest: digest, lane: input.lane || 'normal' }
      reserveLocked(req, resources, at)
      const paused = raw.prepare('SELECT paused, pause_reason FROM cap_projects WHERE project_id = ?').get(projectId)
      if (paused && paused.paused) {
        const row = requestRow(requestId)
        updateWaitLocked(row, null, at, 'project_paused', { reason: paused.pause_reason || 'paused' })
        eventLocked(at, projectId, requestId, 'request/queued', { reason: 'project_paused' })
      } else {
        const row = requestRow(requestId)
        row.__ttlMs = input.ttlMs
        const evaluation = evaluate(resources, req.lane, Math.max(0, Number(input.estimateTokens) || 0), Math.max(0, Number(input.estimateCost) || 0), at)
        if (evaluation.ok) {
          // 通过与 pump 相同的授予路径，保证软阈值/轮转记录一致。
          raw.prepare('UPDATE cap_requests SET expires_ms = ? WHERE request_id = ?').run(at + Math.max(1, Number(input.ttlMs) || DEFAULT_TTL_MS), requestId)
          grantLocked({ ...row, __ttlMs: input.ttlMs }, at)
        } else {
          updateWaitLocked(row, evaluation, at)
          eventLocked(at, projectId, requestId, 'request/queued', { reason: requestRow(requestId).wait_reason })
        }
      }
      return { ...requestView(requestRow(requestId)), created: true, duplicate: false }
    })
  }

  // ------------------------------------------------------------------ attempts & receipts

  function channelRow(channelId) {
    return raw.prepare('SELECT * FROM cap_channel_health WHERE channel_id = ?').get(String(channelId))
  }

  function channelView(row, atMs) {
    if (!row) return { channelId: null, exists: false, allowed: true, reason: null, consecutiveFailures: 0, paused: false }
    let allowed = true
    let reason = null
    let retryAfterMs = null
    if (row.paused) { allowed = false; reason = 'channel_paused' } else if (row.next_retry_ms !== null && Number(row.next_retry_ms) > atMs) {
      allowed = false; reason = 'channel_backoff'; retryAfterMs = Number(row.next_retry_ms) - atMs
    }
    return {
      channelId: row.channel_id, exists: true, allowed, reason, retryAfterMs,
      consecutiveFailures: Number(row.consecutive_failures), totalFailures: Number(row.total_failures),
      paused: Boolean(row.paused), pauseReason: row.pause_reason ?? undefined,
      maxAttempts: Number(row.max_attempts), nextRetryAt: row.next_retry_ms === null ? null : new Date(Number(row.next_retry_ms)).toISOString(),
      lastErrorCode: row.last_error_code ?? undefined,
    }
  }

  function channelState(input = {}) {
    return channelView(channelRow(input.channelId), nowMs(input.now))
  }

  function recordChannelFailure(input = {}) {
    const channelId = typeof input === 'string' ? input : input.channelId
    if (!channelId) throw capError('INVALID', 'channelId 必填')
    const at = nowMs(input && typeof input === 'object' ? input.now : undefined)
    return tx(() => {
      const cfg = input && typeof input === 'object' ? input : {}
      const existing = channelRow(channelId)
      const maxAttempts = Math.max(1, Number(cfg.maxAttempts) || (existing ? Number(existing.max_attempts) : 3))
      const baseDelayMs = Math.max(0, Number(cfg.baseDelayMs) || 1000)
      const maxDelayMs = Math.max(baseDelayMs, Number(cfg.maxDelayMs) || 30_000)
      const failures = (existing ? Number(existing.consecutive_failures) : 0) + 1
      const total = (existing ? Number(existing.total_failures) : 0) + 1
      const paused = failures >= maxAttempts ? 1 : (existing ? Number(existing.paused) : 0)
      const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, failures - 1)))
      const nextRetry = paused ? null : at + delay
      raw.prepare(`INSERT INTO cap_channel_health(channel_id, consecutive_failures, total_failures, paused, pause_reason, max_attempts, next_retry_ms, last_error_code, updated_ms)
        VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(channel_id) DO UPDATE SET consecutive_failures=excluded.consecutive_failures, total_failures=excluded.total_failures,
          paused=excluded.paused, pause_reason=excluded.pause_reason, max_attempts=excluded.max_attempts, next_retry_ms=excluded.next_retry_ms,
          last_error_code=excluded.last_error_code, updated_ms=excluded.updated_ms`)
        .run(channelId, failures, total, paused, paused ? 'max_attempts' : (existing ? existing.pause_reason : null), maxAttempts, nextRetry, cfg.errorCode ?? null, at)
      eventLocked(at, cfg.projectId ?? null, cfg.requestId ?? null, paused ? 'channel/paused' : 'channel/backoff', { channelId, failures, maxAttempts, nextRetryAt: nextRetry === null ? null : new Date(nextRetry).toISOString() })
      return channelView(channelRow(channelId), at)
    })
  }

  function recordChannelSuccess(input = {}) {
    const channelId = typeof input === 'string' ? input : input.channelId
    if (!channelId) throw capError('INVALID', 'channelId 必填')
    const at = nowMs(input && typeof input === 'object' ? input.now : undefined)
    return tx(() => {
      const existing = channelRow(channelId)
      if (!existing) return channelView(null, at)
      raw.prepare('UPDATE cap_channel_health SET consecutive_failures = 0, next_retry_ms = NULL, updated_ms = ? WHERE channel_id = ?').run(at, channelId)
      return channelView(channelRow(channelId), at)
    })
  }

  /** 人工恢复入口：只有显式人工恢复才解除 max_attempts 触发的暂停。 */
  function manualResumeChannel(input = {}) {
    const channelId = input.channelId
    if (!channelId) throw capError('INVALID', 'channelId 必填')
    const at = nowMs(input.now)
    if (!input.reviewedBy) throw capError('INVALID', '人工恢复需要 reviewedBy')
    return tx(() => {
      const existing = channelRow(channelId)
      if (!existing) return channelView(null, at)
      raw.prepare('UPDATE cap_channel_health SET paused = 0, pause_reason = NULL, consecutive_failures = 0, next_retry_ms = NULL, updated_ms = ? WHERE channel_id = ?').run(at, channelId)
      eventLocked(at, input.projectId ?? null, null, 'channel/manually_resumed', { channelId, reviewedBy: input.reviewedBy })
      return channelView(channelRow(channelId), at)
    })
  }

  /**
   * 开始一次真实供应方尝试。必须核对 ownerEpoch；同 attemptId 幂等；新 attemptId 才计新增消耗。
   */
  function beginAttempt(input = {}) {
    const requestId = input.requestId
    const attemptId = typeof input.attemptId === 'string' ? input.attemptId.trim() : ''
    if (!attemptId) throw capError('INVALID', 'attemptId 必须是非空字符串（重试必须使用新 attemptId）')
    const at = nowMs(input.now)
    let expiredError = null
    const outcome = tx(() => {
      const row = requestRow(requestId)
      if (!row) throw capError('REQUEST_NOT_FOUND', '容量请求不存在：' + String(requestId))
      if (input.ownerEpoch !== undefined && Number(input.ownerEpoch) !== Number(row.owner_epoch)) {
        throw capError('OWNER_EPOCH_MISMATCH', 'ownerEpoch 不匹配，旧所有者不能开始尝试', { requestId, expected: Number(row.owner_epoch), actual: input.ownerEpoch })
      }
      const existing = raw.prepare('SELECT * FROM cap_attempts WHERE attempt_id = ?').get(attemptId)
      if (existing) {
        if (existing.request_id !== requestId) throw capError('ATTEMPT_ID_CONFLICT', 'attemptId 已属于其它请求', { attemptId })
        return { duplicate: true, created: false, attempt: attemptView(existing), request: requestView(row) }
      }
      if (row.state === 'queued') throw capError('REQUEST_NOT_RESERVED', '请求仍在排队，不能开始尝试', { requestId, waitReason: row.wait_reason })
      if (row.state !== 'reserved') throw capError('REQUEST_NOT_ACTIVE', '请求状态为 ' + row.state + '，不能开始新的尝试', { requestId, state: row.state })
      if (STOP_OPEN_STATES.includes(row.cancel_state) || row.cancel_state === 'stopped' || row.cancel_state === 'stop_unknown') {
        throw capError('REQUEST_STOPPING', '请求已进入停止流程，不得开始新尝试', { requestId, cancelState: row.cancel_state })
      }
      if (row.lease_state === 'expired' || (row.expires_ms !== null && Number(row.expires_ms) < at)) {
        // 过期占用继续保留（不自动释放给他人）；此处持久化过期事实后提交，再在事务外抛错。
        if (row.lease_state !== 'expired') {
          raw.prepare("UPDATE cap_requests SET lease_state = 'expired', updated_ms = ? WHERE request_id = ?").run(at, requestId)
          eventLocked(at, row.project_id, requestId, 'reservation/expired_held', { held: true })
        }
        expiredError = capError('LEASE_EXPIRED', '占用已过期但尚未盘点，先续租确认所有权', { requestId })
        return null
      }
      if (row.channel_id) {
        const state = channelView(channelRow(row.channel_id), at)
        if (!state.allowed) throw capError(state.reason === 'channel_paused' ? 'CHANNEL_PAUSED' : 'CHANNEL_BACKOFF', '渠道暂不可重试：' + state.reason, state)
      }
      // 速率/预算池在每次尝试前复核（同一请求多池：任一不过即拒绝，尚未写任何行）。
      const pools = reservationsOf(requestId)
      for (const rs of pools) {
        const pool = getPool(rs.pool_id)
        const usage = poolUsage(pool, at)
        if (pool.kind === 'rpm') {
          if (usage.used + 1 > Number(pool.capacity) + 1e-9) {
            const oldest = oldestAttemptMs(pool.pool_id)
            const retryAfterMs = oldest !== null && pool.window_ms !== null ? Math.max(0, oldest + Number(pool.window_ms) - at) : null
            throw capError('RATE_LIMITED', '请求速率池已满：' + pool.pool_id, { poolId: pool.pool_id, retryAfterMs })
          }
        } else if (pool.kind === 'tpm') {
          const need = Math.max(0, Number(input.estimateTokens ?? row.estimate_tokens) || 0)
          if (usage.used + need > Number(pool.capacity) + 1e-9) throw capError('RATE_LIMITED', 'token 速率池已满：' + pool.pool_id, { poolId: pool.pool_id, retryAfterMs: pool.window_ms })
        } else if (pool.kind === 'cost') {
          const need = Math.max(0, Number(input.estimateCost ?? row.estimate_cost) || 0)
          if (usage.used + need > Number(pool.capacity) + 1e-9) throw capError('BUDGET_EXHAUSTED', '硬预算已用尽：' + pool.pool_id, { poolId: pool.pool_id, used: usage.used, capacity: Number(pool.capacity), need })
        }
      }
      const last = raw.prepare('SELECT COALESCE(MAX(attempt_no), 0) AS n FROM cap_attempts WHERE request_id = ?').get(requestId)
      const attemptNo = Number(last.n) + 1
      const estTokens = Math.max(0, Number(input.estimateTokens ?? row.estimate_tokens) || 0)
      const estCost = Math.max(0, Number(input.estimateCost ?? row.estimate_cost) || 0)
      raw.prepare(`INSERT INTO cap_attempts(attempt_id, request_id, project_id, attempt_no, channel_id, state, estimate_tokens, estimate_cost, usage_state, started_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(attemptId, requestId, row.project_id, attemptNo, row.channel_id ?? null, 'in_flight', estTokens, estCost, 'pending', at)
      eventLocked(at, row.project_id, requestId, 'attempt/started', { attemptId, attemptNo, estimateTokens: estTokens, estimateCost: estCost })
      return { duplicate: false, created: true, attempt: attemptView(raw.prepare('SELECT * FROM cap_attempts WHERE attempt_id = ?').get(attemptId)), request: requestView(requestRow(requestId)) }
    })
    if (expiredError) throw expiredError
    return outcome
  }

  function attemptView(a) {
    return {
      attemptId: a.attempt_id, requestId: a.request_id, attemptNo: Number(a.attempt_no), state: a.state, outcome: a.outcome ?? undefined,
      estimateTokens: Number(a.estimate_tokens), estimateCost: Number(a.estimate_cost),
      tokensKnown: Boolean(a.tokens_known), tokens: a.tokens_known ? Number(a.actual_tokens) : null,
      costKnown: Boolean(a.cost_known), cost: a.cost_known && a.actual_cost !== null ? Number(a.actual_cost) : null,
      usageState: a.usage_state, startedAt: new Date(Number(a.started_ms)).toISOString(),
      settledAt: a.settled_ms === null ? null : new Date(Number(a.settled_ms)).toISOString(),
    }
  }

  function settleRequestLocked(row, newState, atMs) {
    releaseHeldLocked(row.request_id, atMs)
    raw.prepare('UPDATE cap_requests SET state = ?, settled_ms = COALESCE(settled_ms, ?), released_ms = ?, updated_ms = ? WHERE request_id = ?')
      .run(newState, atMs, atMs, atMs, row.request_id)
  }

  /**
   * 回执结算。同一 attempt 只应用一次；重复/冲突/迟到回执都留痕但不改计数。
   * 缺用量：tokensKnown=false → 保留估算占用，usageState='unknown'，报告 unknownAttempts≥1。
   */
  function settleAttempt(input = {}) {
    const requestId = input.requestId
    const attemptId = input.attemptId
    const receipt = input.receipt && typeof input.receipt === 'object' ? input.receipt : {}
    const at = nowMs(input.now)
    return tx(() => {
      const row = requestRow(requestId)
      if (!row) throw capError('REQUEST_NOT_FOUND', '容量请求不存在：' + String(requestId))
      const attempt = raw.prepare('SELECT * FROM cap_attempts WHERE attempt_id = ?').get(String(attemptId || ''))
      if (!attempt) throw capError('ATTEMPT_NOT_FOUND', '尝试不存在：' + String(attemptId))
      if (attempt.request_id !== requestId) throw capError('ATTEMPT_MISMATCH', 'attemptId 不属于该请求')
      if (input.ownerEpoch !== undefined && Number(input.ownerEpoch) !== Number(row.owner_epoch)) {
        throw capError('OWNER_EPOCH_MISMATCH', 'ownerEpoch 不匹配，迟到回执不能修改新租约', { requestId, expected: Number(row.owner_epoch), actual: input.ownerEpoch })
      }
      const digest = digestOf({ usage: receipt.usage ?? null, cost: receipt.cost ?? null, costUsd: receipt.costUsd ?? null, outcome: receipt.outcome ?? input.outcome ?? null })
      const receiptKey = receipt.receiptKey ?? receipt.id ?? null
      if (attempt.state === 'settled') {
        const same = digest === attempt.receipt_digest || (receiptKey !== null && receiptKey === attempt.receipt_key)
        const kind = same ? 'duplicate' : 'conflict'
        raw.prepare('INSERT INTO cap_receipts(at_ms, request_id, attempt_id, kind, receipt_key, digest, payload_json) VALUES (?,?,?,?,?,?,?)')
          .run(at, requestId, attemptId, kind, receiptKey, digest, JSON.stringify({ usage: receipt.usage ?? null, cost: receipt.cost ?? null }))
        eventLocked(at, row.project_id, requestId, kind === 'duplicate' ? 'receipt/duplicate' : 'receipt/conflict', { attemptId, digest })
        return { applied: false, duplicate: same, conflict: !same, late: !['reserved', 'queued'].includes(row.state), attempt: attemptView(attempt), request: requestView(row), usageState: attempt.usage_state, tokens: attempt.tokens_known ? Number(attempt.actual_tokens) : null }
      }
      if (attempt.state !== 'in_flight') throw capError('INVALID', '尝试状态不可结算：' + attempt.state)
      const tokens = parseTokenUsage(receipt.usage ?? input.usage)
      const costParsed = input.cost !== undefined ? nonNegativeNumber(input.cost) : parseCost(receipt)
      const costPools = reservationsOf(requestId).some((r) => r.kind === 'cost')
      const tokensKnown = tokens.known
      const costKnown = costParsed !== undefined || !costPools
      const actualTokens = tokensKnown ? tokens.tokens : Number(attempt.estimate_tokens)
      const actualCost = costParsed !== undefined ? costParsed : (costPools ? Number(attempt.estimate_cost) : 0)
      const outcome = String(input.outcome ?? receipt.outcome ?? 'completed')
      const usageState = tokensKnown && costKnown ? 'known' : 'unknown'
      raw.prepare(`UPDATE cap_attempts SET state = 'settled', outcome = ?, actual_tokens = ?, actual_cost = ?, tokens_known = ?, cost_known = ?,
        usage_state = ?, settled_ms = ?, receipt_key = ?, receipt_digest = ? WHERE attempt_id = ?`)
        .run(outcome, actualTokens, actualCost, tokensKnown ? 1 : 0, costKnown ? 1 : 0, usageState, at, receiptKey, digest, attemptId)
      raw.prepare('INSERT INTO cap_receipts(at_ms, request_id, attempt_id, kind, receipt_key, digest, payload_json) VALUES (?,?,?,?,?,?,?)')
        .run(at, requestId, attemptId, 'applied', receiptKey, digest, JSON.stringify({ usage: receipt.usage ?? null, cost: receipt.cost ?? null, outcome }))
      if (!tokensKnown) raw.prepare('UPDATE cap_requests SET unknown_usage = 1, updated_ms = ? WHERE request_id = ?').run(at, requestId)
      eventLocked(at, row.project_id, requestId, 'attempt/settled', { attemptId, outcome, usageState, tokens: tokensKnown ? actualTokens : null, estimateHeld: tokensKnown ? 0 : Number(attempt.estimate_tokens), cost: costKnown ? actualCost : null })

      let late = false
      let released = false
      const fresh = requestRow(requestId)
      if (outcome !== 'completed') {
        // 失败尝试：保持原占用，等待调用方决定重试或完成/释放；真实重试会新增 attempt 并计消耗。
      } else if (fresh.state === 'reserved' && fresh.cancel_state === 'stop_unknown') {
        // 外部结果已产生但停止仍未知：不释放占用，只记录事实。
        raw.prepare('UPDATE cap_requests SET external_result = 1, updated_ms = ? WHERE request_id = ?').run(at, requestId)
        eventLocked(at, fresh.project_id, requestId, 'external_result/while_stop_unknown', { attemptId })
      } else if (fresh.state === 'reserved') {
        releaseHeldLocked(requestId, at)
        const afterCancel = STOP_OPEN_STATES.includes(fresh.cancel_state)
        // 已取消但存在外部结果：保留取消时间线，结果只结算一次，占用随完成释放。
        raw.prepare("UPDATE cap_requests SET state = 'completed', settled_ms = COALESCE(settled_ms, ?), released_ms = ?, external_result = 1, cancel_state = CASE WHEN cancel_state IN ('cancel_requested','stop_requested','stopping') THEN 'stopped' ELSE cancel_state END, stopped_ms = CASE WHEN cancel_state IN ('cancel_requested','stop_requested','stopping') THEN ? ELSE stopped_ms END, updated_ms = ? WHERE request_id = ?").run(at, at, at, at, requestId)
        released = true
        if (afterCancel) {
          eventLocked(at, fresh.project_id, requestId, 'external_result/after_cancel', { attemptId, cancelState: fresh.cancel_state, settledOnce: true })
        } else {
          eventLocked(at, fresh.project_id, requestId, 'request/completed', { attemptId })
        }
        if (fresh.channel_id) {
          raw.prepare('UPDATE cap_channel_health SET consecutive_failures = 0, next_retry_ms = NULL, updated_ms = ? WHERE channel_id = ?').run(at, fresh.channel_id)
        }
        pumpLocked(at)
      } else {
        late = true
        raw.prepare('UPDATE cap_requests SET external_result = MAX(external_result, 1), updated_ms = ? WHERE request_id = ?').run(at, requestId)
        eventLocked(at, fresh.project_id, requestId, 'receipt/late_applied', { attemptId, requestState: fresh.state })
      }
      if (outcome !== 'completed' && fresh.channel_id && input.channelFailure !== false) {
        // 调用方通常用 recordChannelFailure 显式驱动退避；这里不改渠道健康，避免一次普通失败被重复计数。
      }
      return { applied: true, duplicate: false, conflict: false, late, released, outcome, usageState, tokens: tokensKnown ? actualTokens : null, cost: costKnown ? actualCost : null, attempt: attemptView(raw.prepare('SELECT * FROM cap_attempts WHERE attempt_id = ?').get(attemptId)), request: requestView(requestRow(requestId)) }
    })
  }

  /** 逻辑请求收尾（例如失败后决定不重试）。有在途尝试时拒绝，必须先等回执/停止证明。 */
  function completeRequest(input = {}) {
    const requestId = input.requestId
    const at = nowMs(input.now)
    return tx(() => {
      const row = requestRow(requestId)
      if (!row) throw capError('REQUEST_NOT_FOUND', '容量请求不存在：' + String(requestId))
      if (input.ownerEpoch !== undefined && Number(input.ownerEpoch) !== Number(row.owner_epoch)) throw capError('OWNER_EPOCH_MISMATCH', 'ownerEpoch 不匹配', { expected: Number(row.owner_epoch) })
      if (row.state === 'completed' || row.state === 'released') return { duplicate: true, request: requestView(row) }
      if (row.state === 'queued') {
        raw.prepare("UPDATE cap_requests SET state = 'cancelled', cancel_state = 'stopped', wait_reason = NULL, wait_detail_json = NULL, stopped_ms = ?, updated_ms = ? WHERE request_id = ?").run(at, at, requestId)
        eventLocked(at, row.project_id, requestId, 'request/completed_without_start', {})
        return { duplicate: false, request: requestView(requestRow(requestId)) }
      }
      // 先看停止是否已确认：stop_unknown / stopping 期间无论是否还有在途尝试都不能释放。
      if (row.cancel_state === 'stop_unknown' || STOP_OPEN_STATES.includes(row.cancel_state)) throw capError('STOP_NOT_CONFIRMED', '停止尚未确认，不能释放占用', { requestId, cancelState: row.cancel_state })
      const inflight = raw.prepare("SELECT COUNT(*) AS n FROM cap_attempts WHERE request_id = ? AND state = 'in_flight'").get(requestId).n
      if (Number(inflight) > 0) throw capError('ATTEMPTS_IN_FLIGHT', '仍有在途尝试，不能释放占用', { requestId, inFlight: Number(inflight) })
      releaseHeldLocked(requestId, at)
      const newState = input.outcome === 'abandoned' ? 'released' : 'completed'
      raw.prepare('UPDATE cap_requests SET state = ?, settled_ms = COALESCE(settled_ms, ?), released_ms = ?, updated_ms = ? WHERE request_id = ?').run(newState, at, at, at, requestId)
      eventLocked(at, row.project_id, requestId, 'request/completed', { reason: input.reason ?? null, outcome: input.outcome ?? 'completed' })
      pumpLocked(at)
      return { duplicate: false, request: requestView(requestRow(requestId)) }
    })
  }

  // ------------------------------------------------------------------ ownership: renew / release / takeover

  function renew(input = {}) {
    const requestId = input.requestId
    const at = nowMs(input.now)
    return tx(() => {
      const row = requestRow(requestId)
      if (!row) throw capError('REQUEST_NOT_FOUND', '容量请求不存在：' + String(requestId))
      if (row.owner_epoch !== Number(input.ownerEpoch) || input.ownerEpoch === undefined) throw capError('OWNER_EPOCH_MISMATCH', '续租必须匹配当前 ownerEpoch', { expected: Number(row.owner_epoch), actual: input.ownerEpoch })
      if (row.state !== 'reserved') throw capError('REQUEST_NOT_ACTIVE', '只有已预留的占用可以续租', { state: row.state })
      if (!['none', 'stopped'].includes(row.cancel_state) && row.cancel_state !== 'none') {
        if (row.cancel_state === 'stop_unknown' || STOP_OPEN_STATES.includes(row.cancel_state)) throw capError('REQUEST_STOPPING', '停止流程中的占用不能续租', { cancelState: row.cancel_state })
      }
      const ttlMs = Math.max(1, Number(input.ttlMs) || DEFAULT_TTL_MS)
      raw.prepare("UPDATE cap_requests SET last_confirmed_ms = ?, expires_ms = ?, lease_state = 'ok', updated_ms = ? WHERE request_id = ?").run(at, at + ttlMs, at, requestId)
      eventLocked(at, row.project_id, requestId, 'reservation/renewed', { ownerEpoch: Number(row.owner_epoch), expiresAt: new Date(at + ttlMs).toISOString() })
      return requestView(requestRow(requestId))
    })
  }

  /** 显式释放：校验 ownerEpoch；有在途尝试或停止未确认时拒绝（未知保留占用）。 */
  function release(input = {}) {
    const requestId = input.requestId
    const at = nowMs(input.now)
    return tx(() => {
      const row = requestRow(requestId)
      if (!row) throw capError('REQUEST_NOT_FOUND', '容量请求不存在：' + String(requestId))
      if (input.ownerEpoch === undefined || Number(input.ownerEpoch) !== Number(row.owner_epoch)) throw capError('OWNER_EPOCH_MISMATCH', '释放必须匹配当前 ownerEpoch', { expected: Number(row.owner_epoch), actual: input.ownerEpoch })
      if (row.state === 'released' || row.state === 'completed' || row.state === 'cancelled') return { duplicate: true, released: false, request: requestView(row) }
      if (row.state === 'queued') {
        raw.prepare("UPDATE cap_requests SET state = 'cancelled', cancel_state = 'stopped', stopped_ms = ?, wait_reason = NULL, wait_detail_json = NULL, released_ms = ?, updated_ms = ? WHERE request_id = ?").run(at, at, at, requestId)
        eventLocked(at, row.project_id, requestId, 'request/released', { reason: input.reason ?? 'released_while_queued' })
        return { duplicate: false, released: true, request: requestView(requestRow(requestId)) }
      }
      const inflight = raw.prepare("SELECT COUNT(*) AS n FROM cap_attempts WHERE request_id = ? AND state = 'in_flight'").get(requestId).n
      if (Number(inflight) > 0) throw capError('RELEASE_BLOCKED_INFLIGHT', '仍有在途尝试，不能提前释放', { requestId, inFlight: Number(inflight) })
      if (row.cancel_state === 'stop_unknown' || STOP_OPEN_STATES.includes(row.cancel_state)) throw capError('STOP_NOT_CONFIRMED', '停止尚未确认，占用保留', { requestId, cancelState: row.cancel_state })
      releaseHeldLocked(requestId, at)
      raw.prepare("UPDATE cap_requests SET state = 'released', released_ms = ?, updated_ms = ? WHERE request_id = ?").run(at, at, requestId)
      eventLocked(at, row.project_id, requestId, 'request/released', { reason: input.reason ?? 'released', ownerEpoch: Number(row.owner_epoch) })
      pumpLocked(at)
      return { duplicate: false, released: true, request: requestView(requestRow(requestId)) }
    })
  }

  /** 所有权接管（例如协调器重启后由新进程接手）：代次 +1，旧代次之后所有写操作被拒。占用不释放。 */
  function takeover(input = {}) {
    const requestId = input.requestId
    const at = nowMs(input.now)
    return tx(() => {
      const row = requestRow(requestId)
      if (!row) throw capError('REQUEST_NOT_FOUND', '容量请求不存在：' + String(requestId))
      if (Number(input.expectedOwnerEpoch) !== Number(row.owner_epoch)) throw capError('OWNER_EPOCH_MISMATCH', '接管必须给当前 ownerEpoch', { expected: Number(row.owner_epoch), actual: input.expectedOwnerEpoch })
      if (!['reserved', 'queued'].includes(row.state)) throw capError('REQUEST_NOT_ACTIVE', '该请求已终结，不能接管', { state: row.state })
      const next = Number(row.owner_epoch) + 1
      raw.prepare('UPDATE cap_requests SET owner_epoch = ?, owner_ref = COALESCE(?, owner_ref), updated_ms = ? WHERE request_id = ?').run(next, input.newOwnerRef ?? null, at, requestId)
      eventLocked(at, row.project_id, requestId, 'reservation/taken_over', { fromEpoch: Number(row.owner_epoch), toEpoch: next, newOwnerRef: input.newOwnerRef ?? null })
      return requestView(requestRow(requestId))
    })
  }

  // ------------------------------------------------------------------ stop protocol

  function requestStop(input = {}) {
    const at = nowMs(input.now)
    const timeoutMs = Math.max(0, Number(input.stopTimeoutMs) || DEFAULT_STOP_TIMEOUT_MS)
    return tx(() => {
      let targets = []
      if (input.requestId) {
        const row = requestRow(input.requestId)
        if (!row) throw capError('REQUEST_NOT_FOUND', '容量请求不存在：' + String(input.requestId))
        targets = [row]
      } else {
        let sql = 'SELECT * FROM cap_requests WHERE 1=1'
        const params = []
        if (input.projectId) { sql += ' AND project_id = ?'; params.push(input.projectId) }
        if (input.runId) { sql += ' AND run_id = ?'; params.push(input.runId) }
        if (input.direction) { sql += ' AND direction = ?'; params.push(input.direction) }
        if (!input.projectId && !input.runId && !input.direction) throw capError('INVALID', '停止必须指定 requestId、runId、direction 或 projectId')
        sql += " AND state IN ('queued','reserved') ORDER BY queue_seq ASC"
        targets = raw.prepare(sql).all(...params)
      }
      if (input.projectId && !input.requestId && !input.runId && !input.direction) {
        raw.prepare(`INSERT INTO cap_projects(project_id, paused, pause_reason, updated_ms) VALUES (?,1,?,?)
          ON CONFLICT(project_id) DO UPDATE SET paused = 1, pause_reason = excluded.pause_reason, updated_ms = excluded.updated_ms`).run(input.projectId, 'project_stop_requested', at)
        eventLocked(at, input.projectId, null, 'project/stop_requested', { requestedBy: input.requestedBy ?? null, timeoutMs })
      }
      const requested = []
      const late = []
      for (const row of targets) {
        if (row.state === 'completed' || row.state === 'released') {
          // 已完成后再收到取消：保留时间线，不改已完成事实。
          eventLocked(at, row.project_id, row.request_id, 'cancel/late_after_complete', { requestedBy: input.requestedBy ?? null, state: row.state })
          late.push({ requestId: row.request_id, state: row.state, cancelState: row.cancel_state, late: true })
          continue
        }
        if (row.state === 'cancelled') continue
        if (row.state === 'queued') {
          raw.prepare("UPDATE cap_requests SET state = 'cancelled', cancel_state = 'stopped', stop_requested_ms = ?, stopped_ms = ?, updated_ms = ?, wait_reason = NULL, wait_detail_json = NULL WHERE request_id = ?").run(at, at, at, row.request_id)
          eventLocked(at, row.project_id, row.request_id, 'stop/queued_cancelled', { requestedBy: input.requestedBy ?? null })
          requested.push({ requestId: row.request_id, state: 'cancelled', cancelState: 'stopped', started: false })
          continue
        }
        if (row.state === 'reserved') {
          if (STOP_OPEN_STATES.includes(row.cancel_state) || row.cancel_state === 'stop_unknown') {
            requested.push({ requestId: row.request_id, state: row.state, cancelState: row.cancel_state, duplicate: true })
            continue
          }
          raw.prepare("UPDATE cap_requests SET cancel_state = 'stop_requested', stop_requested_ms = ?, stop_deadline_ms = ?, updated_ms = ? WHERE request_id = ?").run(at, at + timeoutMs, at, row.request_id)
          eventLocked(at, row.project_id, row.request_id, 'stop/requested', { requestedBy: input.requestedBy ?? null, timeoutMs, attemptsStarted: attemptsOf(row.request_id).length })
          requested.push({ requestId: row.request_id, state: row.state, cancelState: 'stop_requested', started: true })
        }
      }
      return { requested, late, targets: targets.length }
    })
  }

  function markStopping(input = {}) {
    const at = nowMs(input.now)
    return tx(() => {
      const row = requestRow(input.requestId)
      if (!row) throw capError('REQUEST_NOT_FOUND', '容量请求不存在：' + String(input.requestId))
      if (!['cancel_requested', 'stop_requested'].includes(row.cancel_state)) throw capError('INVALID_STOP_TRANSITION', '只有 stop_requested/cancel_requested 可以进入 stopping', { cancelState: row.cancel_state })
      raw.prepare("UPDATE cap_requests SET cancel_state = 'stopping', updated_ms = ? WHERE request_id = ?").run(at, row.request_id)
      eventLocked(at, row.project_id, row.request_id, 'stop/stopping', { note: input.note ?? null })
      return requestView(requestRow(row.request_id))
    })
  }

  function finalizeStopLocked(row, at, evidenceRef, reviewer) {
    raw.prepare("UPDATE cap_requests SET cancel_state = 'stopped', stopped_ms = ?, updated_ms = ? WHERE request_id = ?").run(at, at, row.request_id)
    releaseHeldLocked(row.request_id, at)
    if (row.state === 'reserved' || row.state === 'queued') {
      raw.prepare("UPDATE cap_requests SET state = 'cancelled', released_ms = ?, updated_ms = ? WHERE request_id = ?").run(at, at, row.request_id)
    }
    eventLocked(at, row.project_id, row.request_id, 'stop/stopped', { evidenceRef: evidenceRef ?? null, reviewer: reviewer ?? null, externalResult: Boolean(row.external_result) })
    pumpLocked(at)
  }

  /**
   * 登记某个维度的停止证据。本地 host/children 停止不等于供应商已停止：
   * 必须等 provider 维度（远端停止或最终回执）齐全才进入 stopped 并释放占用。
   */
  function recordStopEvidence(input = {}) {
    const requestId = input.requestId
    const dimension = input.dimension
    if (!STOP_DIMENSIONS.includes(dimension)) throw capError('INVALID', '未知停止证据维度：' + String(dimension))
    const at = nowMs(input.now)
    return tx(() => {
      const row = requestRow(requestId)
      if (!row) throw capError('REQUEST_NOT_FOUND', '容量请求不存在：' + String(requestId))
      if (row.cancel_state === 'stopped') return { stopped: true, duplicate: true, cancelState: 'stopped', request: requestView(row) }
      if (!STOP_OPEN_STATES.includes(row.cancel_state) && row.cancel_state !== 'stop_unknown') throw capError('INVALID_STOP_TRANSITION', '尚未请求停止，不能登记停止证据', { cancelState: row.cancel_state })
      const confirmed = input.confirmed === false ? 0 : 1
      raw.prepare(`INSERT INTO cap_stop_evidence(request_id, dimension, confirmed, evidence_ref, at_ms) VALUES (?,?,?,?,?)
        ON CONFLICT(request_id, dimension) DO UPDATE SET confirmed = excluded.confirmed, evidence_ref = excluded.evidence_ref, at_ms = excluded.at_ms`).run(requestId, dimension, confirmed, input.evidenceRef ?? null, at)
      eventLocked(at, row.project_id, requestId, 'stop/evidence', { dimension, confirmed: Boolean(confirmed), evidenceRef: input.evidenceRef ?? null })
      const attempts = attemptsOf(requestId)
      const required = requiredStopDimensions(row, attempts)
      const ev = evidenceOf(requestId)
      const missing = required.filter((d) => !ev[d] || !ev[d].confirmed)
      if (missing.length === 0) {
        finalizeStopLocked(row, at, input.evidenceRef, input.reviewer ?? null)
        return { stopped: true, cancelState: 'stopped', missingDimensions: [], request: requestView(requestRow(requestId)) }
      }
      return { stopped: false, cancelState: row.cancel_state, missingDimensions: missing, request: requestView(requestRow(requestId)) }
    })
  }

  /** 超时扫描：未拿到完整停止证据 → stop_unknown，占用继续保留（不显示已停止）。 */
  function tickStops(input = {}) {
    const at = nowMs(input.now)
    return tx(() => {
      const rows = raw.prepare("SELECT * FROM cap_requests WHERE cancel_state IN ('cancel_requested','stop_requested','stopping') AND stop_deadline_ms IS NOT NULL AND stop_deadline_ms <= ?").all(at)
      const expired = []
      for (const row of rows) {
        raw.prepare("UPDATE cap_requests SET cancel_state = 'stop_unknown', updated_ms = ? WHERE request_id = ?").run(at, row.request_id)
        eventLocked(at, row.project_id, row.request_id, 'stop/unknown', { deadlineMs: Number(row.stop_deadline_ms), held: true })
        expired.push(requestView(requestRow(row.request_id)))
      }
      return expired
    })
  }

  /** 人工/证据解除 stop_unknown。resolution: 'stopped' 确认已停止；'result_final' 确认已有最终外部结果。 */
  function resolveStopUnknown(input = {}) {
    const at = nowMs(input.now)
    return tx(() => {
      const row = requestRow(input.requestId)
      if (!row) throw capError('REQUEST_NOT_FOUND', '容量请求不存在：' + String(input.requestId))
      if (row.cancel_state !== 'stop_unknown') throw capError('INVALID_STOP_TRANSITION', '请求不在 stop_unknown', { cancelState: row.cancel_state })
      if (!['stopped', 'result_final'].includes(input.resolution)) throw capError('INVALID', 'resolution 必须是 stopped 或 result_final')
      if (!input.reviewer || !input.evidenceRef) throw capError('INVALID', '解除 stop_unknown 需要 reviewer 与 evidenceRef')
      const attempts = attemptsOf(input.requestId)
      const required = requiredStopDimensions(row, attempts)
      for (const dimension of required) {
        raw.prepare(`INSERT INTO cap_stop_evidence(request_id, dimension, confirmed, evidence_ref, at_ms) VALUES (?,?,1,?,?)
          ON CONFLICT(request_id, dimension) DO UPDATE SET confirmed = 1, evidence_ref = excluded.evidence_ref, at_ms = excluded.at_ms`).run(input.requestId, dimension, input.evidenceRef, at)
      }
      if (input.resolution === 'result_final') raw.prepare('UPDATE cap_requests SET external_result = 1 WHERE request_id = ?').run(input.requestId)
      finalizeStopLocked(requestRow(input.requestId), at, input.evidenceRef, input.reviewer)
      const updated = raw.prepare('SELECT * FROM cap_requests WHERE request_id = ?').get(input.requestId)
      if (input.resolution === 'result_final') raw.prepare('UPDATE cap_requests SET state = ? WHERE request_id = ?').run('completed', input.requestId)
      eventLocked(at, row.project_id, input.requestId, 'stop/resolved_unknown', { resolution: input.resolution, reviewer: input.reviewer, evidenceRef: input.evidenceRef })
      return { stopped: true, cancelState: 'stopped', request: requestView(requestRow(input.requestId)), previous: 'stop_unknown' }
    })
  }

  // ------------------------------------------------------------------ project pause & expiry

  function pauseProject(input = {}) {
    const at = nowMs(input.now)
    return tx(() => {
      raw.prepare(`INSERT INTO cap_projects(project_id, paused, pause_reason, updated_ms) VALUES (?,1,?,?)
        ON CONFLICT(project_id) DO UPDATE SET paused = 1, pause_reason = excluded.pause_reason, updated_ms = excluded.updated_ms`).run(input.projectId, input.reason ?? 'paused', at)
      eventLocked(at, input.projectId, null, 'project/paused', { reason: input.reason ?? 'paused' })
      for (const row of raw.prepare("SELECT * FROM cap_requests WHERE state = 'queued' AND project_id = ?").all(input.projectId)) updateWaitLocked(row, null, at, 'project_paused', { reason: input.reason ?? 'paused' })
      return { projectId: input.projectId, paused: true, reason: input.reason ?? 'paused' }
    })
  }

  function resumeProject(input = {}) {
    const at = nowMs(input.now)
    return tx(() => {
      raw.prepare('UPDATE cap_projects SET paused = 0, pause_reason = NULL, updated_ms = ? WHERE project_id = ?').run(at, input.projectId)
      eventLocked(at, input.projectId, null, 'project/resumed', {})
      const granted = pumpLocked(at)
      return { projectId: input.projectId, paused: false, granted }
    })
  }

  /** 过期扫描：只标记过期并保留占用，绝不自动释放或分配给新请求。 */
  function sweepExpired(input = {}) {
    const at = nowMs(input.now)
    return tx(() => {
      const rows = raw.prepare("SELECT * FROM cap_requests WHERE state = 'reserved' AND lease_state = 'ok' AND expires_ms IS NOT NULL AND expires_ms <= ?").all(at)
      const expired = []
      for (const row of rows) {
        raw.prepare("UPDATE cap_requests SET lease_state = 'expired', updated_ms = ? WHERE request_id = ?").run(at, row.request_id)
        eventLocked(at, row.project_id, row.request_id, 'reservation/expired_held', { expiresAt: new Date(Number(row.expires_ms)).toISOString() })
        expired.push(requestView(requestRow(row.request_id)))
      }
      return expired
    })
  }

  /** 协调器重启后的盘点：列出仍占用的请求，必须先恢复/确认，不会自动开放新派单。 */
  function recoverAfterRestart() {
    const rows = raw.prepare("SELECT * FROM cap_requests WHERE state IN ('queued','reserved') ORDER BY queue_seq ASC").all()
    return {
      active: rows.map((r) => requestView(r)),
      heldSlots: Number(raw.prepare('SELECT COUNT(*) AS n FROM cap_reservations WHERE held = 1').get().n),
      note: '占用保持；需对每条续租/接管或完成停止证明后才释放。',
    }
  }

  // ------------------------------------------------------------------ reports

  function explain(requestId) {
    const row = requestRow(requestId)
    if (!row) return undefined
    const view = requestView(row)
    return { ...view, wait: row.state === 'queued' ? { reason: row.wait_reason, detail: parseJson(row.wait_detail_json, null) } : null }
  }

  function notifications(input = {}) {
    let sql = 'SELECT * FROM cap_notifications WHERE 1=1'
    const params = []
    if (input.projectId) { sql += ' AND project_id = ?'; params.push(input.projectId) }
    sql += ' ORDER BY id ASC'
    return raw.prepare(sql).all(...params).map((n) => ({ id: Number(n.id), at: new Date(Number(n.at_ms)).toISOString(), projectId: n.project_id ?? undefined, poolId: n.pool_id, kind: n.kind, message: n.message, payload: parseJson(n.payload_json, {}) }))
  }

  function events(requestId, limit = 200) {
    const rows = requestId
      ? raw.prepare('SELECT * FROM cap_events WHERE request_id = ? ORDER BY seq ASC LIMIT ?').all(requestId, limit)
      : raw.prepare('SELECT * FROM cap_events ORDER BY seq ASC LIMIT ?').all(limit)
    return rows.map((e) => ({ seq: Number(e.seq), at: new Date(Number(e.at_ms)).toISOString(), projectId: e.project_id ?? undefined, requestId: e.request_id ?? undefined, kind: e.kind, payload: parseJson(e.payload_json, {}) }))
  }

  /** 项目/资源仪表：预计、实际、未知单列；缺失用量绝不并入 0。 */
  function report(input = {}) {
    const at = nowMs(input.now)
    const poolRows = raw.prepare('SELECT * FROM cap_pools ORDER BY pool_id').all()
    const pools = poolRows.map((pool) => {
      const usage = poolUsage(pool, at)
      const view = poolView(pool)
      let display = null
      if (['tpm', 'cost'].includes(pool.kind)) {
        // 不把"部分未知"折算成纯数字用量：known + unknownHeld 同时给出。
        display = { known: usage.kind === 'tpm' ? usage.knownTokens : usage.used - usage.reservedUnknown, unknownHeld: usage.reservedUnknown, usageComplete: usage.usageComplete }
      }
      return { ...view, usage, display }
    })
    let reqs = raw.prepare('SELECT * FROM cap_requests ORDER BY queue_seq ASC').all()
    if (input.projectId) reqs = reqs.filter((r) => r.project_id === input.projectId)
    const requests = reqs.map((r) => requestView(r))
    const queued = requests.filter((r) => r.state === 'queued').map((r) => ({ requestId: r.requestId, projectId: r.projectId, lane: r.lane, runId: r.runId, reason: r.waitReason, detail: r.waitDetail, estimatedTokens: r.usage.estimatedTokens }))
    const byProject = {}
    for (const r of requests) {
      const bucket = byProject[r.projectId] || (byProject[r.projectId] = { projectId: r.projectId, active: 0, queued: 0, estimatedTokens: 0, actualTokens: 0, unknownAttempts: 0, tokensComplete: true, unknownTokensHeld: 0, unknownCostAttempts: 0 })
      if (r.state === 'reserved') bucket.active += 1
      if (r.state === 'queued') bucket.queued += 1
      bucket.estimatedTokens += r.usage.estimatedTokens
      bucket.actualTokens += r.usage.actualTokens
      bucket.unknownAttempts += r.usage.unknownAttempts
      bucket.unknownCostAttempts += r.usage.unknownCostAttempts
      bucket.unknownTokensHeld += r.usage.unknownTokensHeld
      if (!r.usage.tokensComplete) bucket.tokensComplete = false
    }
    return { at: new Date(at).toISOString(), pools, projects: Object.values(byProject), queued, notifications: notifications(input) }
  }

  /** 只读模拟：不写任何行，返回是否可立即预留及原因。 */
  function simulate(input = {}) {
    const requestId = input.requestId
    const existing = requestId ? requestRow(requestId) : undefined
    if (existing) return { simulated: true, existing: true, status: existing.state, waitReason: existing.wait_reason ?? null }
    const projectId = input.projectId
    if (!projectId) throw capError('INVALID', 'projectId 必填')
    const resources = poolSpecs(input.resources)
    for (const rs of resources) if (!getPool(rs.poolId)) throw capError('POOL_NOT_CONFIGURED', '资源池未配置：' + rs.poolId)
    const at = nowMs(input.now)
    const lane = LANES.includes(input.lane) ? input.lane : 'normal'
    const paused = raw.prepare('SELECT paused, pause_reason FROM cap_projects WHERE project_id = ?').get(projectId)
    if (paused && paused.paused) return { simulated: true, wouldReserve: false, status: 'queued', waitReason: 'project_paused', detail: { reason: paused.pause_reason || 'paused' } }
    const evaluation = evaluate(resources, lane, Math.max(0, Number(input.estimateTokens) || 0), Math.max(0, Number(input.estimateCost) || 0), at)
    const blocked = evaluation.blocks.filter((b) => b.ok === false)
    return {
      simulated: true, wouldReserve: evaluation.ok, status: evaluation.ok ? 'reserved' : 'queued',
      waitReason: evaluation.ok ? null : blocked[0].reason,
      detail: evaluation.ok ? null : { blockedBy: blocked },
      estimate: { tokens: Math.max(0, Number(input.estimateTokens) || 0), cost: Math.max(0, Number(input.estimateCost) || 0) },
      softWarnings: evaluation.blocks.filter((b) => b.ok && b.softExceeded).map((b) => ({ poolId: b.poolId, projected: b.projected, softLimit: b.softLimit })),
    }
  }

  function requestDetail(requestId) {
    return requestView(requestRow(requestId))
  }

  function projectPauseState(projectId) {
    const row = raw.prepare('SELECT * FROM cap_projects WHERE project_id = ?').get(projectId)
    return { projectId, paused: Boolean(row && row.paused), reason: row ? row.pause_reason ?? undefined : undefined }
  }

  function close() {
    if (closed) return
    closed = true
    try { raw.close() } catch { /* already closed */ }
  }

  return {
    dbPath, ledgerVersion: ledger.version,
    configurePool, reserve, simulate, beginAttempt, settleAttempt, completeRequest,
    renew, release, takeover, requestStop, markStopping, recordStopEvidence, tickStops, resolveStopUnknown,
    recordChannelFailure, recordChannelSuccess, manualResumeChannel, channelState,
    pauseProject, resumeProject, projectPauseState, sweepExpired, recoverAfterRestart,
    explain, requestDetail, report, notifications, events, close,
    // 只读辅助（报告/测试）
    poolReport(poolId, now) {
      const pool = getPool(poolId)
      if (!pool) return undefined
      return { ...poolView(pool), usage: poolUsage(pool, nowMs(now)) }
    },
    _raw: raw,
  }
}

export default createCapacityService
