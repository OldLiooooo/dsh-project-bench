// workbench/workspaces/lease.js
// ADR-0013 §3/§4：同一物理工作树的跨进程写租约。
//
// 旧实现用进程内 Map：另一个插件/进程完全看不见，而且过期即可抢占。这里换成
// 临时目录里的原子 mkdir 锁（owner + 单调 epoch + 随机 token）。TTL 只表示「需要续约」，
// **过期不等于旧写者已停写**：没有停写证明时锁仍占着，绝不自动换主。
//
// 租约文件只是互斥凭证，不替代 Git 写入边界；业务切片租约仍由 host/leases.js 管理。

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, posix as posixPath, resolve, win32 as win32Path } from 'node:path'
import { realpathSync } from 'node:fs'

const PROCESS_TAG = randomUUID()
const issuedTokens = new Set()

function lockRoot() {
  return process.env.DSH_WORKSPACE_LOCK_ROOT || join(tmpdir(), 'dsh-project-workbench-workspace-locks-v1')
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* 无法等待时只重试读取 */ }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
}

/**
 * 规范化工作树路径作为租约键：解析符号链接/尾部分隔符；Windows 大小写不敏感。
 * 该键只用于找锁文件，不代替 Git top-level/公共目录的身份核对。
 */
export function canonicalWorktreeKey(worktreePath) {
  const raw = String(worktreePath || '').trim()
  if (!raw) return ''
  let resolved
  try { resolved = realpathSync.native ? realpathSync.native(raw) : realpathSync(raw) } catch { resolved = resolve(raw) }
  if (process.platform === 'win32') return win32Path.normalize(resolved).replace(/[\\/]+$/, '').toLowerCase()
  return posixPath.normalize(resolved).replace(/\/+$/, '')
}

export function lockPathsFor(worktreePath) {
  const key = canonicalWorktreeKey(worktreePath)
  if (!key) return undefined
  const root = lockRoot()
  const id = createHash('sha256').update(key).digest('hex')
  return { key, root, dir: join(root, id + '.lock'), epochFile: join(root, id + '.epoch'), guard: join(root, id + '.handoff') }
}

function withGuard(paths, fn) {
  try { mkdirSync(paths.guard) } catch (error) {
    if (error && error.code === 'EEXIST') return { ok: false, reason: 'LEASE_BUSY', fenced: false }
    try { mkdirSync(paths.root, { recursive: true }); mkdirSync(paths.guard) } catch (inner) { return { ok: false, reason: 'LEASE_BUSY' } }
  }
  try { return fn() } finally { try { rmSync(paths.guard, { recursive: true, force: true }) } catch { /* 锁内操作已结束 */ } }
}

function nextEpoch(paths, existingEpoch = 0) {
  let last = 0
  try { last = Number(readFileSync(paths.epochFile, 'utf8').trim()) || 0 } catch { last = 0 }
  const epoch = Math.max(last, Number(existingEpoch) || 0) + 1
  writeFileSync(paths.epochFile, String(epoch), 'utf8')
  return epoch
}

function receiptOf(ownerOrReceipt, maybeEpoch, maybeToken) {
  if (ownerOrReceipt && typeof ownerOrReceipt === 'object') {
    return {
      owner: String(ownerOrReceipt.owner || ownerOrReceipt.holder || (ownerOrReceipt.lease && ownerOrReceipt.lease.owner) || ''),
      epoch: ownerOrReceipt.epoch === undefined || ownerOrReceipt.epoch === null ? undefined : Number(ownerOrReceipt.epoch),
      token: ownerOrReceipt.token || ownerOrReceipt.leaseToken || undefined,
      ttlMs: ownerOrReceipt.ttlMs,
      reason: ownerOrReceipt.reason,
    }
  }
  let epoch
  let token
  if (typeof maybeEpoch === 'number') epoch = maybeEpoch
  else if (typeof maybeEpoch === 'string') token = maybeEpoch
  else if (maybeEpoch && typeof maybeEpoch === 'object') {
    epoch = maybeEpoch.epoch === undefined ? undefined : Number(maybeEpoch.epoch)
    token = maybeEpoch.token || maybeEpoch.leaseToken
  }
  if (maybeToken !== undefined) token = maybeToken
  return { owner: String(ownerOrReceipt || ''), epoch, token }
}

function proofMatches(receipt, existing, { requireStrong = false } = {}) {
  if (!existing || receipt.owner !== existing.owner) return false
  // token 与 epoch 都给出时必须同时匹配：只改 epoch 或只窃取 token 都不足以放行。
  if (receipt.token !== undefined && receipt.token !== existing.token) return false
  if (receipt.epoch !== undefined && Number(receipt.epoch) !== Number(existing.epoch)) return false
  if (receipt.token !== undefined || receipt.epoch !== undefined) return true
  // 兼容最初一代的旧调用（只有 owner）。换代后没有 epoch/token 的回执一律不算凭证。
  return !requireStrong && Number(existing.epoch) === 1
}

function readOwner(paths) {
  for (let i = 0; i < 25; i += 1) {
    const value = readJson(join(paths.dir, 'owner.json'))
    if (value && value.owner && Number.isFinite(Number(value.epoch))) return value
    if (!existsSync(paths.dir)) return undefined
    sleepSync(5)
  }
  return undefined
}

function writeOwner(paths, owner) {
  const tmp = join(paths.dir, 'owner.' + process.pid + '.' + randomUUID() + '.tmp')
  writeFileSync(tmp, JSON.stringify(owner), 'utf8')
  renameSync(tmp, join(paths.dir, 'owner.json'))
}

/** 读取磁盘上的租约，包括已过期的占用（过期仍占锁，不能被静默覆盖）。 */
export function getLeaseRecord(worktreePath) {
  const paths = lockPathsFor(worktreePath)
  if (!paths || !existsSync(paths.dir)) return undefined
  const owner = readOwner(paths)
  if (!owner) return undefined
  return { ...owner, key: paths.key, expired: Number(owner.expiresAt) <= Date.now() }
}

/**
 * 尝试获取租约。被持有（含已过期但未证明停写）返回 {ok:false, holder, epoch, reason}。
 * 同一 owner+token 重入会续期，不换 epoch；换主必须经 handoffLease 并提供停写证明。
 */
function acquireLeaseImpl(worktreePath, input = {}) {
  const paths = lockPathsFor(worktreePath)
  if (!paths) return { ok: false, reason: 'INVALID_WORKTREE' }
  const owner = String(input.owner || '')
  if (!owner) return { ok: false, reason: 'OWNER_REQUIRED' }
  try { mkdirSync(paths.root, { recursive: true }) } catch { return { ok: false, reason: 'LOCK_ROOT_UNAVAILABLE' } }
  const now = Date.now()
  const ttlMs = Math.max(1000, Number(input.ttlMs) || 300000)
  let fresh = false
  try {
    mkdirSync(paths.dir)
    fresh = true
  } catch (error) {
    if (!error || error.code !== 'EEXIST') return { ok: false, reason: 'LOCK_IO_ERROR', detail: String(error && error.message || error) }
  }
  if (fresh) {
    const epoch = nextEpoch(paths, Number(input.minEpoch) || 0)
    const lease = {
      owner, epoch, token: randomUUID(), processTag: PROCESS_TAG, pid: process.pid, hostname: hostname(),
      expiresAt: now + ttlMs, acquiredAt: new Date(now).toISOString(), renewedAt: new Date(now).toISOString(),
      reason: input.reason === undefined ? undefined : String(input.reason), projectId: input.projectId, runId: input.runId,
    }
    writeOwner(paths, lease)
    issuedTokens.add(lease.token)
    return { ok: true, lease: { ...lease }, epoch, token: lease.token, renewed: false, leaseId: paths.key }
  }
  const existing = readOwner(paths)
  if (!existing) return { ok: false, reason: 'LEASE_INITIALIZING', holder: null }
  const active = Number(existing.expiresAt) > now
  if (existing.owner === owner && active) {
    if (input.token !== undefined && input.token !== existing.token) return { ok: false, reason: 'LEASE_FENCED', holder: existing.owner, epoch: existing.epoch }
    if (input.epoch !== undefined && Number(input.epoch) !== Number(existing.epoch)) return { ok: false, reason: 'LEASE_FENCED', holder: existing.owner, epoch: existing.epoch }
    if (input.token === undefined && input.epoch === undefined && Number(existing.epoch) > 1) return { ok: false, reason: 'LEASE_FENCED', holder: existing.owner, epoch: existing.epoch }
    const lease = { ...existing, expiresAt: now + ttlMs, renewedAt: new Date(now).toISOString(), reason: input.reason === undefined ? existing.reason : String(input.reason) }
    writeOwner(paths, lease)
    return { ok: true, lease: { ...lease }, epoch: lease.epoch, token: lease.token, renewed: true, leaseId: paths.key }
  }
  return {
    ok: false, reason: active ? 'LEASE_HELD' : 'LEASE_EXPIRED_PROOF_REQUIRED', holder: existing.owner,
    epoch: existing.epoch, expiresAt: existing.expiresAt, expired: !active,
  }
}

/** 仅当前 owner 且凭证匹配时续期；过期锁不能靠续期复活。 */
export function renewLease(worktreePath, ownerOrReceipt, ttlOrOptions = 300000) {
  const paths = lockPathsFor(worktreePath)
  if (!paths) return { ok: false, reason: 'INVALID_WORKTREE' }
  return withGuard(paths, () => {
    const existing = getLeaseRecord(worktreePath)
    if (!existing) return { ok: false, reason: 'not-holder' }
    const receipt = typeof ownerOrReceipt === 'object' ? receiptOf(ownerOrReceipt) : receiptOf(ownerOrReceipt, typeof ttlOrOptions === 'number' ? undefined : ttlOrOptions)
    if (!proofMatches(receipt, existing, { requireStrong: false })) return { ok: false, reason: 'LEASE_FENCED' }
    if (Number(existing.expiresAt) <= Date.now()) return { ok: false, reason: 'LEASE_EXPIRED_PROOF_REQUIRED' }
    const ttlMs = typeof ttlOrOptions === 'number' ? ttlOrOptions : Number((ttlOrOptions && ttlOrOptions.ttlMs) || 300000)
    const lease = { ...existing, expiresAt: Date.now() + Math.max(1000, Number(ttlMs) || 300000), renewedAt: new Date().toISOString() }
    delete lease.expired
    delete lease.key
    writeOwner(paths, lease)
    return { ok: true, lease: { ...lease }, epoch: lease.epoch }
  })
}

/** 释放必须有 owner+epoch/token 凭证；旧回执不能释放换代后的新租约。 */
export function releaseLease(worktreePath, ownerOrReceipt, maybeEpoch, maybeToken) {
  const paths = lockPathsFor(worktreePath)
  if (!paths) return { ok: false, reason: 'INVALID_WORKTREE' }
  return withGuard(paths, () => {
    const existing = readOwner(paths)
    if (!existing || !existsSync(paths.dir)) return { ok: false, reason: 'not-holder' }
    const receipt = receiptOf(ownerOrReceipt, maybeEpoch, maybeToken)
    if (receipt.owner !== existing.owner) return { ok: false, reason: 'not-holder' }
    if (!proofMatches(receipt, existing, { requireStrong: false })) return { ok: false, reason: 'LEASE_FENCED' }
    // 先保留 epoch 记录，再移除占用目录；epoch 永不回退。
    const released = { owner: existing.owner, epoch: existing.epoch, token: existing.token, expiresAt: existing.expiresAt }
    try { rmSync(paths.dir, { recursive: true, force: true }) } catch (error) { return { ok: false, reason: 'LOCK_IO_ERROR', detail: String(error && error.message || error) } }
    issuedTokens.delete(existing.token)
    return { ok: true, released: true, lease: released, epoch: existing.epoch, owner: existing.owner }
  })
}

/** 给准入层用：只读查询，过期也返回记录（供判定确认丢失/需要复核）。 */
export function getLease(worktreePath) {
  const lease = getLeaseRecord(worktreePath)
  if (!lease || lease.expired) return undefined
  return lease
}

/**
 * 校验「旧写者已停写」证明。心跳过期、TTL 到期、会话行结束、仅仅口头 stopped 都不够：
 * 必须有宿主/进程/人工的具名证据，并绑定当前 owner+epoch。
 */
export function validateStopProof(proof, expected) {
  if (!proof || typeof proof !== 'object') return { ok: false, reason: 'STOP_PROOF_REQUIRED' }
  if (!expected) return { ok: false, reason: 'NO_CURRENT_WRITER' }
  if (String(proof.owner || '') !== String(expected.owner)) return { ok: false, reason: 'STOP_PROOF_OWNER_MISMATCH' }
  if (Number(proof.epoch) !== Number(expected.epoch)) return { ok: false, reason: 'STOP_PROOF_EPOCH_MISMATCH' }
  if (!['host-stopped', 'process-exited', 'human-confirmed'].includes(proof.kind)) return { ok: false, reason: 'STOP_PROOF_KIND_UNSUPPORTED' }
  const evidence = proof.evidenceRef || proof.verificationId || proof.exitReceipt
  if (typeof evidence !== 'string' || evidence.trim() === '') return { ok: false, reason: 'STOP_PROOF_EVIDENCE_REQUIRED' }
  const observed = Date.parse(proof.observedAt)
  if (!Number.isFinite(observed) || observed > Date.now() + 5 * 60 * 1000) return { ok: false, reason: 'STOP_PROOF_TIME_INVALID' }
  if (proof.kind === 'human-confirmed' && !(proof.confirmedBy || proof.observedBy)) return { ok: false, reason: 'STOP_PROOF_CONFIRMER_REQUIRED' }
  if (proof.kind === 'host-stopped' && proof.hostState !== undefined && !['stopped', 'exited', 'terminated', 'not-running'].includes(proof.hostState)) return { ok: false, reason: 'STOP_PROOF_HOST_NOT_STOPPED' }
  if (proof.kind === 'process-exited' && proof.exited !== undefined && proof.exited !== true) return { ok: false, reason: 'STOP_PROOF_PROCESS_NOT_EXITED' }
  return { ok: true, proof: { ...proof } }
}

/**
 * 换主：先验证旧写者停写证明，再在同一原子 guard 内递增 epoch、换 owner/token。
 * 不修改任何工作树文件；失败时保留旧锁，由人工核对。
 */
export function handoffLease(worktreePath, input = {}) {
  const paths = lockPathsFor(worktreePath)
  if (!paths) return { ok: false, reason: 'INVALID_WORKTREE' }
  const toOwner = String(input.toOwner || input.newOwner || '')
  if (!toOwner) return { ok: false, reason: 'OWNER_REQUIRED' }
  return withGuard(paths, () => {
    const existing = readOwner(paths)
    if (!existing) return { ok: false, reason: 'NO_CURRENT_WRITER' }
    if (input.from && !proofMatches(receiptOf(input.from), existing, { requireStrong: true })) return { ok: false, reason: 'LEASE_FENCED' }
    const check = validateStopProof(input.stopProof || input.proof, existing)
    if (!check.ok) return { ok: false, reason: check.reason, holder: existing.owner, epoch: existing.epoch }
    const epoch = nextEpoch(paths, existing.epoch)
    const now = Date.now()
    const lease = {
      owner: toOwner, epoch, token: randomUUID(), processTag: PROCESS_TAG, pid: process.pid, hostname: hostname(),
      expiresAt: now + Math.max(1000, Number(input.ttlMs) || 300000), acquiredAt: new Date(now).toISOString(), renewedAt: new Date(now).toISOString(),
      reason: input.reason === undefined ? existing.reason : String(input.reason), projectId: input.projectId, runId: input.runId,
      previousOwner: existing.owner, previousEpoch: existing.epoch, stopProof: check.proof,
    }
    writeOwner(paths, lease)
    issuedTokens.delete(existing.token)
    issuedTokens.add(lease.token)
    return { ok: true, lease: { ...lease }, epoch, token: lease.token, renewed: false, handedOff: true, previousOwner: existing.owner, previousEpoch: existing.epoch }
  })
}

// token → 原始路径；只用于 resetLeases 的安全清理。
const ownedPaths = new Map()

/** 仅清理由本进程签发且仍由本进程持有的锁；不会删除其他进程/测试的租约。 */
export function resetLeases() {
  for (const token of [...issuedTokens]) {
    // token 不直接定位目录；通过本进程保留的映射清理。
    const path = ownedPaths.get(token)
    if (!path) continue
    const current = getLeaseRecord(path)
    if (current && current.token === token) {
      const paths = lockPathsFor(path)
      try { rmSync(paths.dir, { recursive: true, force: true }) } catch { /* 清理失败留待显式释放 */ }
      // 仅测试清理入口：只重置本进程刚持有且已清空的哨兵；生产释放永不调用 resetLeases，epoch 只增不复用。
      try { if (!existsSync(paths.dir)) rmSync(paths.epochFile, { force: true }) } catch { /* 残留 epoch 只会让下一代更保守 */ }
    } else if (!current) {
      const paths = lockPathsFor(path)
      try { rmSync(paths.epochFile, { force: true }) } catch { /* 同上 */ }
    }
    issuedTokens.delete(token)
  }
  ownedPaths.clear()
}

/** 获取并记住本进程签发的 token（只用于 resetLeases 的安全清理）。 */
export function acquireLease(worktreePath, input = {}) {
  const result = acquireLeaseImpl(worktreePath, input)
  if (result.ok && result.token) ownedPaths.set(result.token, String(worktreePath))
  return result
}

/** 候选工作树的所有磁盘锁摘要（只读，用于对账/回收候选，不授权接管）。 */
export function inspectWorkspaceLock(worktreePath) {
  const paths = lockPathsFor(worktreePath)
  if (!paths) return { present: false }
  const owner = readOwner(paths)
  if (!owner) return { present: existsSync(paths.dir), unknown: existsSync(paths.dir), lockFile: paths.dir }
  let lastEpoch = 0
  try { lastEpoch = Number(readFileSync(paths.epochFile, 'utf8').trim()) || 0 } catch { lastEpoch = owner.epoch }
  return { present: true, owner: owner.owner, epoch: owner.epoch, token: owner.token, expiresAt: owner.expiresAt, expired: Number(owner.expiresAt) <= Date.now(), pid: owner.pid, hostname: owner.hostname, lastEpoch, lockFile: paths.dir }
}
