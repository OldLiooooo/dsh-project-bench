// ADR-0017 / T27：把共享容量账本接到真实执行入口的最小桥。
// 启用条件（fail-closed）：调用方显式传 capacityService，或显式设置 PROJECT_WORKBENCH_CAPACITY_DB，
// 或默认位置已经存在 capacity.db。未启用时返回 null 保持旧行为（灰度期）。
// 启用了账本但缺少要求的共享池 → CAPACITY_POOL_UNCONFIGURED；池满/项目暂停 → CAPACITY_WAIT_REQUIRED，零 Run/零宿主启动。
import { existsSync } from 'node:fs'
import { createCapacityService, defaultCapacityDbPath } from '../application/capacity-service.js'
import { sha256 } from './util.js'

const servicesByPath = new Map()
const servicesByDb = new WeakMap()
const DEFAULT_DISPATCH_POOLS = Object.freeze(['inference'])

export function registerCapacityServiceForDb(db, service) {
  if (db && service && typeof service.reserve === 'function') servicesByDb.set(db, service)
  return service
}
export function capacityServiceForDb(db, options = {}) {
  if (!db) return null
  if (options && options.capacityService) {
    servicesByDb.set(db, options.capacityService)
    return options.capacityService
  }
  if (servicesByDb.has(db)) return servicesByDb.get(db)
  const explicit = process.env.PROJECT_WORKBENCH_CAPACITY_DB && String(process.env.PROJECT_WORKBENCH_CAPACITY_DB).trim()
  const dbPath = explicit ? defaultCapacityDbPath() : defaultCapacityDbPath()
  if (!explicit && !existsSync(dbPath)) return null
  if (!servicesByPath.has(dbPath)) servicesByPath.set(dbPath, createCapacityService({ dbPath }))
  const svc = servicesByPath.get(dbPath)
  servicesByDb.set(db, svc)
  return svc
}
export function resetCapacityBridgeForTests(db) { if (db) servicesByDb.delete(db) }
function poolIds(options = {}) {
  const raw = options.capacityPools || process.env.PROJECT_WORKBENCH_CAPACITY_DISPATCH_POOLS || DEFAULT_DISPATCH_POOLS.join(',')
  const list = (Array.isArray(raw) ? raw : String(raw).split(',')).map((s) => String(s).trim()).filter(Boolean)
  return [...new Set(list)]
}
function capError(code, message, details) {
  return Object.assign(new Error(message), { code, details })
}

/** 统一派单逻辑请求 ID：project+requestKey 幂等；重试同一请求不重复占槽，换请求键必须新申请。 */
export function capacityRequestIdFor(db, requestKey) {
  return 'cap-' + sha256(String(db.projectId) + '|' + String(requestKey)).slice(0, 32)
}

/**
 * 在写入派单意图/启动宿主之前申请共享容量；返回 null 表示灰度未启用。
 * 不因队列/暂停/预算直接继续执行，而是抛 CAPACITY_WAIT_REQUIRED，由调用方稍后用同一 requestKey 重试。
 */
export function reserveDispatchCapacity(db, options = {}) {
  const svc = capacityServiceForDb(db, options)
  if (!svc) return null
  const pools = poolIds(options)
  if (pools.length === 0) throw capError('CAPACITY_POOL_UNCONFIGURED', '容量账本已启用但未配置任何派单共享池')
  let report
  try { report = svc.report() } catch (error) { throw capError('CAPACITY_LEDGER_UNAVAILABLE', '共享容量账本不可读：' + String(error && error.message || error)) }
  const existing = new Set((report.pools || []).map((p) => p.poolId))
  const missing = pools.filter((id) => !existing.has(id))
  if (missing.length > 0) throw capError('CAPACITY_POOL_UNCONFIGURED', '共享容量账本已启用但缺少派单池：' + missing.join(', '), { missing, required: pools })
  const requestId = capacityRequestIdFor(db, options.requestKey)
  let reserved
  try {
    reserved = svc.reserve({
      requestId, projectId: db.projectId, runId: options.runId, direction: options.direction,
      ownerRef: options.ownerRef, lane: options.lane || 'normal', policyVersion: options.policyVersion || 'dispatch-v1',
      requestDigest: options.requestDigest, resources: pools,
      estimateTokens: Math.max(0, Number(options.estimateTokens) || 0), estimateCost: Math.max(0, Number(options.estimateCost) || 0),
      ttlMs: options.ttlMs,
    })
  } catch (error) {
    if (error && error.code) throw error
    throw capError('CAPACITY_LEDGER_UNAVAILABLE', '共享容量预留失败：' + String(error && error.message || error))
  }
  if (reserved.state !== 'reserved') {
    throw capError('CAPACITY_WAIT_REQUIRED', '共享容量暂不可用（' + String(reserved.waitReason || reserved.state) + '），未写派单意图、未启动宿主', {
      requestId, state: reserved.state, waitReason: reserved.waitReason || null, waitDetail: reserved.waitDetail || null, pools,
    })
  }
  return { service: svc, requestId, ownerEpoch: reserved.ownerEpoch, reservationId: reserved.reservationId, pools, reserved }
}

/** 宿主调用前记录一次真实尝试（独立 attemptId）；失败前尚未调用的由 abandon 结算为已知 0 消耗。 */
export function beginDispatchCapacity(capacity, attemptId) {
  if (!capacity) return null
  const result = capacity.service.beginAttempt({ requestId: capacity.requestId, attemptId, ownerEpoch: capacity.ownerEpoch })
  return { ...capacity, attemptId: result.attempt ? result.attempt.attemptId : attemptId }
}

/** 启动前失败/明确未调用宿主：释放预留；不把未发生的模型调用记成未知消耗。 */
export function abandonDispatchCapacity(capacity, reason = 'dispatch-prehost-failed') {
  if (!capacity) return { skipped: true }
  try {
    if (capacity.attemptId) {
      capacity.service.settleAttempt({ requestId: capacity.requestId, attemptId: capacity.attemptId, ownerEpoch: capacity.ownerEpoch, outcome: 'failed', receipt: { outcome: 'failed', usage: { totalTokens: 0, cost: 0 } } })
    }
    return capacity.service.completeRequest({ requestId: capacity.requestId, ownerEpoch: capacity.ownerEpoch, outcome: 'abandoned', reason })
  } catch (error) { return { ok: false, error: String(error && error.message || error) } }
}

const WAKE_CAP_META = 'capacity.wake.'
/** 唤醒 attempt 已成功领取并即将 followup：把容量引用落在项目元数据，后续提交/失败/隔离可结算。 */
export function recordWakeCapacity(db, attemptId, capacity) {
  if (!db || !attemptId || !capacity) return
  db.setMeta(WAKE_CAP_META + attemptId, JSON.stringify({ requestId: capacity.requestId, ownerEpoch: capacity.ownerEpoch, attemptId: capacity.attemptId || attemptId }))
}
export function readWakeCapacity(db, attemptId) {
  try {
    const raw = db.getMeta(WAKE_CAP_META + attemptId)
    return raw ? JSON.parse(raw) : null
  } catch { return null }
}
/** 唤醒终态：正式提交=completed；同步未接受/明确失败可按 failed 结算；未知/隔离不调用此函数以保留占用。 */
export function finalizeWakeCapacity(db, attemptId, outcome = 'failed', options = {}) {
  const ref = readWakeCapacity(db, attemptId)
  if (!ref) return { skipped: true }
  let svc
  try { svc = capacityServiceForDb(db) } catch { return { ok: false, error: 'capacity-service-unavailable' } }
  if (!svc) return { ok: false, error: 'capacity-service-unavailable' }
  try {
    const settled = svc.settleAttempt({ requestId: ref.requestId, attemptId: ref.attemptId, ownerEpoch: ref.ownerEpoch, outcome, receipt: { outcome, ...(options.knownZero === true ? { usage: { totalTokens: 0, cost: 0 } } : {}) } })
    const completed = options.release === false ? null : svc.completeRequest({ requestId: ref.requestId, ownerEpoch: ref.ownerEpoch, outcome: outcome === 'completed' ? 'completed' : 'abandoned', reason: 'wake-' + outcome })
    try { db.setMeta(WAKE_CAP_META + attemptId, '') } catch { /* 结算已成功；清引用失败不归还第二次 */ }
    return { ok: true, settled, completed }
  } catch (error) { return { ok: false, error: String(error && error.code || error && error.message || error) } }
}

/** Session 生命周期终态 → 结算 attempt 并释放共享槽。未知用量保持 unknown 计账；失败不掩盖原收工。 */
export function finalizeDispatchCapacity(db, context = {}, sessionStatus = 'failed') {
  const requestId = context && context.capacityRequestId
  const attemptId = context && context.capacityAttemptId
  if (!requestId || !attemptId) return { skipped: true }
  let svc
  try { svc = capacityServiceForDb(db) } catch { return { ok: false, error: 'capacity-service-unavailable' } }
  if (!svc) return { ok: false, error: 'capacity-service-unavailable' }
  const ownerEpoch = context.capacityOwnerEpoch
  const outcome = sessionStatus === 'done' ? 'completed' : sessionStatus === 'cancelled' || sessionStatus === 'ended' ? 'cancelled' : 'failed'
  try {
    svc.settleAttempt({ requestId, attemptId, ownerEpoch, outcome, receipt: { outcome } })
    return svc.completeRequest({ requestId, ownerEpoch, outcome: outcome === 'completed' ? 'completed' : 'abandoned', reason: 'session-' + String(sessionStatus || 'unknown') })
  } catch (error) { return { ok: false, error: String(error && error.code || error && error.message || error) } }
}
