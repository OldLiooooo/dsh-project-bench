// workbench/application/workspace-admission.js
// ADR-0013：工作树绑定、写前核实、租约代次、收工复核、交接与回收候选。
//
// 安全不变量：
// 1. 默认拒绝写入；只有「实际 Git 事实与持久绑定一致 + 当前进程持有效文件锁 + 收工可核对」才 confirmed。
// 2. 主工作树默认不接受新写任务；原树换主必须验证旧写者停写证明。
// 3. 人工改动绝不自动 stage/commit/reset/clean；冲突/漂移留证据与树。
// 4. 回收只列候选，不删除任何目录。

import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { domainError, CODES } from '../domain/errors.js'
import { newId, nowIso } from '../host/util.js'
import { inspectWorktree, resolveCommit, createLinkedWorktree, createSnapshotWorktree, isAncestor, commitExists } from '../workspaces/git-adapter.js'
import { normalizeGrantedPaths, checkGrantedPaths, normalizePath } from '../workspaces/path-policy.js'
import { acquireLease, renewLease, releaseLease, handoffLease, getLeaseRecord, inspectWorkspaceLock, validateStopProof } from '../workspaces/lease.js'

export const BINDING_META_PREFIX = 'workspace.binding.v1.'
export const WORKSPACE_EVENTS = Object.freeze({
  prepared: 'workspace/prepared', confirmed: 'workspace/confirmed', drifted: 'workspace/drifted', released: 'workspace/released',
  reviewed: 'workspace/reviewed', renewed: 'workspace/renewed', handedOff: 'workspace/handed-off', orphanHeld: 'workspace/orphan-held',
  orphanRecovered: 'workspace/orphan-recovered',
})

function sha256(value) { return createHash('sha256').update(String(value)).digest('hex') }
function lower(value) { return String(value || '').replace(/[\\/]+$/, '').toLowerCase() }
function samePath(a, b) { return Boolean(a && b) && lower(a) === lower(b) }
function err(code, message, details) { return domainError(code, message, details) }

function bindingKey(id) { return BINDING_META_PREFIX + id }
function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)) }
function mustText(value, field) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw err(CODES.INVALID, field + ' 必须是非空字符串')
  return text
}

export function getWorkspaceBinding(db, id) {
  const raw = db && typeof db.getMeta === 'function' ? db.getMeta(bindingKey(String(id || ''))) : undefined
  if (!raw) return undefined
  try { return JSON.parse(raw) } catch { return undefined }
}

export function listWorkspaceBindings(db, filter = {}) {
  const rows = db.db.prepare('SELECT key FROM project_meta WHERE key LIKE ?').all(BINDING_META_PREFIX + '%')
  return rows.map((row) => db.getMeta(row.key)).filter(Boolean).map((raw) => JSON.parse(raw))
    .filter((b) => (!filter.projectId || b.projectId === filter.projectId) && (!filter.unitId || b.unitId === filter.unitId)
      && (!filter.directionId || b.directionId === filter.directionId) && (!filter.runId || b.runId === filter.runId)
      && (!filter.status || b.status === filter.status))
}

function persist(db, binding) {
  binding.updatedAt = nowIso()
  db.setMeta(bindingKey(binding.id), JSON.stringify(binding))
  // 供既有面板/验收查询读取的投影；权威结构在 project_meta（同一 SQLite 事务内写入）。
  try {
    const at = binding.updatedAt
    db.db.prepare(`INSERT INTO workspace_bindings(id,project_id,run_id,absolute_path,branch,baseline_sha,head_sha,dirty_state,granted_json,verified,unresolved,data_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET run_id=excluded.run_id,absolute_path=excluded.absolute_path,branch=excluded.branch,baseline_sha=excluded.baseline_sha,head_sha=excluded.head_sha,
        dirty_state=excluded.dirty_state,granted_json=excluded.granted_json,verified=excluded.verified,unresolved=excluded.unresolved,data_json=excluded.data_json,updated_at=excluded.updated_at`)
      .run(binding.id, binding.projectId, binding.runId || null, binding.canonicalRoot, binding.branchRef || null, binding.baselineSha || null,
        binding.lastObservedHeadSha || binding.headSha || null, binding.dirtyState ? 1 : 0, JSON.stringify(binding.grantedPaths || []),
        binding.verified ? 1 : 0, binding.unresolved ? 1 : 0, JSON.stringify(binding), binding.createdAt || at, at)
  } catch { /* 老库无工程投影表时仍以 project_meta 为权威持久事实 */ }
  return binding
}

function event(db, kind, binding, payload = {}) {
  db.appendEvent({
    kind, subjectType: 'workspace', subjectId: binding.id,
    payload: { workspaceId: binding.id, projectId: binding.projectId, runId: binding.runId || null, directionId: binding.directionId || null, unitId: binding.unitId || null,
      branchRef: binding.branchRef || null, canonicalRoot: binding.canonicalRoot || null, status: binding.status, owner: binding.owner || null, epoch: binding.lease && binding.lease.epoch || null, ...payload },
  })
}

function resolveBindingArg(db, idOrBinding) {
  if (idOrBinding && typeof idOrBinding === 'object') {
    const fresh = getWorkspaceBinding(db, idOrBinding.id)
    if (!fresh) throw err(CODES.NOT_FOUND, '工作树绑定不存在：' + String(idOrBinding.id))
    return fresh
  }
  const found = getWorkspaceBinding(db, String(idOrBinding || ''))
  if (!found) throw err(CODES.NOT_FOUND, '工作树绑定不存在：' + String(idOrBinding || ''))
  return found
}

function assertProject(db, projectId) {
  if (String(projectId || '') !== String(db.projectId || '')) {
    throw err('CROSS_PROJECT_WORKSPACE', '工作树绑定/准入必须属于当前项目，不能跨项目共用绑定', { requestProjectId: projectId || null, actualProjectId: db.projectId || null })
  }
}

function entrySummary(entries) {
  return (entries || []).map((e) => ({ x: e.x, y: e.y, path: e.path, ...(e.origPath ? { origPath: e.origPath } : {}), status: e.status, untracked: e.untracked, staged: e.staged, unstaged: e.unstaged }))
}

function safeSegment(value, fallback) { return String(value || fallback || '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || fallback }

function nextTreePath(db, facts, input) {
  if (input.worktreePath) return input.worktreePath
  const base = input.worktreesRoot || join(dirname(facts.topLevel), basename(facts.topLevel) + '-worktrees')
  const seg = safeSegment(input.projectId || db.projectId, 'project') + '-' + safeSegment(input.directionId || input.workItemId, 'direction') + '-' + randomUUID().slice(0, 8)
  return join(base, seg)
}

/**
 * 准备持久绑定。写任务默认创建独立分支 + linked worktree；已有独立树按真实事实盘点。
 * 此阶段不授予写资格（status=prepared）。
 */
export function prepareWorkspace(db, input = {}) {
  const projectId = String(input.projectId || db.projectId || '')
  assertProject(db, projectId)
  const directionId = mustText(input.directionId || input.direction, 'directionId')
  const unitId = mustText(input.unitId || input.deliveryUnitId, 'unitId')
  const grantedPaths = normalizeGrantedPaths(input.grantedPaths || [])
  let facts
  let created = null
  const repoRootInput = input.repoRoot || input.sourceRoot
  const readonlyRequested = input.readonly === true || input.mode === 'readonly-snapshot'
  if (repoRootInput) {
    const sourceFacts = inspectWorktree(repoRootInput)
    if (!sourceFacts.verified) throw err('WORKSPACE_UNCONFIRMED', '无法核实源仓库：' + (sourceFacts.reason || 'unknown'), { reason: 'REPO_UNVERIFIED', repoRoot: repoRootInput })
    if (sourceFacts.detached && !readonlyRequested) throw err('WORKSPACE_UNCONFIRMED', '源仓库处于 detached HEAD，不能据此自动创建写分支；请给出明确 baseline 与分支', { reason: 'SOURCE_DETACHED' })
    const baselineSha = input.baselineSha ? resolveCommit(repoRootInput, input.baselineSha) : resolveCommit(repoRootInput, 'HEAD')
    if (!baselineSha) throw err('WORKSPACE_UNCONFIRMED', '起始提交不存在，不能采基线', { baselineSha: input.baselineSha || 'HEAD' })
    const short = randomUUID().slice(0, 6)
    let branch = String(input.branchRef || input.branch || ('dsh/' + safeSegment(projectId, 'project') + '/' + safeSegment(directionId, 'direction') + '-' + short)).replace(/^refs\/heads\//, '')
    const targetPath = nextTreePath(db, sourceFacts, { ...input, projectId })
    if (readonlyRequested) {
      // QA 快照：从提交对象派生 detached 干净树，与可能正在被编辑/有未跟踪文件的源树彻底分离。
      created = createSnapshotWorktree({ repoRoot: sourceFacts.canonicalRoot, worktreePath: targetPath, baselineSha })
    } else {
      // 新写任务默认独立树；不会覆盖已有用户目录。
      created = createLinkedWorktree({ repoRoot: sourceFacts.canonicalRoot, worktreePath: targetPath, branch, baselineSha })
    }
    facts = inspectWorktree(created.worktreePath)
    if (!facts.verified) throw err('WORKSPACE_UNCONFIRMED', '新工作树创建后仍无法核实：' + (facts.reason || 'unknown'), { reason: 'NEW_TREE_UNVERIFIED', worktreePath: targetPath })
  } else {
    const root = input.worktreePath || input.absolutePath
    if (!root) throw err('WORKSPACE_UNCONFIRMED', '没有提供可核实的独立工作树或源仓库；不会回落到 PM 根目录', { reason: 'NO_WORKSPACE_TARGET' })
    facts = inspectWorktree(root)
    if (!facts.verified) throw err('WORKSPACE_UNCONFIRMED', '工作树无法核实：' + (facts.reason || 'unknown'), { reason: facts.reason || 'WORKTREE_UNVERIFIED', requestedRoot: root })
    // 目录可以位于某仓库内部的普通子目录：那不是该仓库的工作树顶层，禁止把整仓 HEAD/范围冒充绑定目录。
    if (!samePath(facts.canonicalRoot, facts.topLevel)) throw err('WORKSPACE_UNCONFIRMED', '指定目录不是 Git 工作树顶层；拒绝把仓库内子目录当作独立写入边界', { reason: 'NOT_WORKTREE_TOPLEVEL', requestedRoot: root, actualTopLevel: facts.topLevel })
    const expectedRef = input.branchRef ? (String(input.branchRef).startsWith('refs/') ? String(input.branchRef) : 'refs/heads/' + String(input.branchRef)) : null
    const readonlySnapshotMode = input.mode === 'readonly-snapshot' || input.readonly === true
    if (facts.detached && !readonlySnapshotMode) throw err('WORKSPACE_UNCONFIRMED', '工作树处于 detached HEAD，不能确认为可写方向树', { reason: 'DETACHED_HEAD', head: facts.head })
    if (facts.detached && readonlySnapshotMode && input.baselineSha && facts.head !== resolveCommit(facts.canonicalRoot, input.baselineSha)) {
      throw err('WORKSPACE_UNCONFIRMED', '只读快照的 detached HEAD 与声明的提交不一致', { reason: 'SNAPSHOT_HEAD_MISMATCH', head: facts.head, baselineSha: input.baselineSha })
    }
    if (expectedRef && expectedRef !== facts.branchRef) throw err('WORKSPACE_DRIFTED', '实际分支与请求不一致', { reason: 'BRANCH_MISMATCH', expectedBranchRef: expectedRef, actualBranchRef: facts.branchRef })
    if (input.baselineSha && !commitExists(facts.canonicalRoot, input.baselineSha)) throw err('WORKSPACE_UNCONFIRMED', '声明的 baseline 提交不存在', { reason: 'BASELINE_MISSING', baselineSha: input.baselineSha })
  }
  const baselineSha = input.baselineSha && resolveCommit(facts.canonicalRoot, input.baselineSha) ? resolveCommit(facts.canonicalRoot, input.baselineSha) : facts.head
  if (input.baselineSha && baselineSha !== resolveCommit(facts.canonicalRoot, input.baselineSha)) throw err('WORKSPACE_UNCONFIRMED', 'baseline 无法解析为提交')
  const originalTree = Boolean(input.originalTree === true || facts.isMainWorktree || (input.mainRoot && samePath(input.mainRoot, facts.canonicalRoot)))
  const mode = input.mode === 'readonly-snapshot' || input.readonly === true ? 'readonly-snapshot' : input.mode === 'manual-serial' ? 'manual-serial' : 'read-write'
  const now = nowIso()
  const binding = {
    id: newId('wsb'), projectId, repoId: facts.repoId, directionId, unitId, workItemId: input.workItemId || null,
    runId: input.runId || null, sessionId: null,
    branchRef: facts.branchRef, branch: facts.branch, baselineSha, expectedHeadSha: facts.head, lastObservedHeadSha: facts.head,
    grantedPaths, worktreeId: facts.worktreeId, canonicalRoot: facts.canonicalRoot,
    gitDir: facts.gitDir, commonDir: facts.commonDir, headTree: facts.headTree,
    mode, status: 'prepared', verified: false, unresolved: true, dirtyState: facts.dirty, detached: facts.detached,
    snapshotCommit: readonlyRequested ? baselineSha : undefined,
    humanChanges: entrySummary(facts.entries), isOriginalTree: originalTree, userCreated: input.userCreated === true,
    createdBy: input.createdBy || null, createdWorktree: created, treeCreatedByWorkbench: Boolean(created),
    owner: null, lease: null, createdAt: now, updatedAt: now,
  }
  return db.tx(() => {
    persist(db, binding)
    event(db, WORKSPACE_EVENTS.prepared, binding, { originalTree, createdTree: Boolean(created), baselineSha, head: facts.head })
    return clone(binding)
  })
}

function mismatchReasons(binding, facts, { atConfirm = false } = {}) {
  const reasons = []
  if (!facts.verified) return ['GIT_FACTS_UNVERIFIED:' + String(facts.reason || 'unknown')]
  if (!samePath(binding.canonicalRoot, facts.canonicalRoot) || !samePath(binding.canonicalRoot, facts.topLevel)) reasons.push('CANONICAL_ROOT_MISMATCH')
  if (binding.repoId !== facts.repoId) reasons.push('REPO_ID_MISMATCH')
  if (binding.worktreeId !== facts.worktreeId) reasons.push('WORKTREE_ID_MISMATCH')
  if (!samePath(binding.commonDir, facts.commonDir)) reasons.push('COMMON_DIR_MISMATCH')
  if (!samePath(binding.gitDir, facts.gitDir)) reasons.push('GIT_DIR_MISMATCH')
  if (!facts.registered) reasons.push('WORKTREE_NOT_REGISTERED')
  if (facts.bare) reasons.push('BARE_REPOSITORY')
  const snapshotBinding = binding.mode === 'readonly-snapshot'
  if (facts.detached) {
    // 只读 QA 快照按提交固定为 detached；若它被检出到分支或换了提交，同样视为漂移。
    if (!snapshotBinding) reasons.push('HEAD_DETACHED')
    else if (binding.branchRef !== null || binding.detached !== true) reasons.push('SNAPSHOT_REF_MISMATCH')
  } else if (!facts.branchRef) reasons.push('HEAD_BRANCH_UNKNOWN')
  if (!facts.detached && binding.branchRef !== facts.branchRef) reasons.push('BRANCH_MISMATCH')
  if (facts.detached && binding.mode !== 'readonly-snapshot') reasons.push('HEAD_DETACHED')
  if (!facts.head) reasons.push('HEAD_MISSING')
  if (!facts.headTree || (binding.headTree && facts.headTree !== binding.headTree && facts.head === binding.baselineSha)) reasons.push('HEAD_TREE_MISMATCH')
  if (!binding.baselineSha || !commitExists(binding.canonicalRoot, binding.baselineSha)) reasons.push('BASELINE_MISSING')
  else if (facts.head) {
    const fromBaseline = isAncestor(binding.canonicalRoot, binding.baselineSha, facts.head)
    if (!fromBaseline.ok) reasons.push('HISTORY_UNKNOWN')
    else if (!fromBaseline.value) reasons.push('BASELINE_NOT_ANCESTOR')
  }
  const expected = atConfirm ? binding.expectedHeadSha : (binding.lastObservedHeadSha || binding.expectedHeadSha)
  if (expected && facts.head) {
    if (atConfirm && facts.head !== expected) reasons.push('EXPECTED_HEAD_MISMATCH')
    else if (!atConfirm) {
      const sinceObserved = isAncestor(binding.canonicalRoot, expected, facts.head)
      if (!sinceObserved.ok) reasons.push('HISTORY_UNKNOWN')
      else if (!sinceObserved.value) reasons.push('HISTORY_REWRITTEN_OR_RESET')
    }
  }
  return [...new Set(reasons)]
}

function leaseMatches(binding) {
  if (!binding.lease || !binding.owner) return { ok: false, reason: 'LEASE_MISSING' }
  const lock = getLeaseRecord(binding.canonicalRoot)
  if (!lock) return { ok: false, reason: 'LEASE_MISSING' }
  if (lock.expired) return { ok: false, reason: 'LEASE_EXPIRED', lock }
  if (lock.owner !== binding.owner || Number(lock.epoch) !== Number(binding.lease.epoch) || sha256(lock.token || '') !== binding.lease.tokenHash) {
    return { ok: false, reason: 'LEASE_FENCED', lock }
  }
  return { ok: true, lock }
}

function markDrifted(db, binding, reasons, extra = {}) {
  const at = nowIso()
  return db.tx(() => {
    const wasDrifted = binding.status === 'drifted'
    binding.status = 'drifted'
    binding.verified = false
    binding.unresolved = true
    binding.driftReasons = reasons
    binding.driftedAt = binding.driftedAt || at
    persist(db, binding)
    if (!wasDrifted || extra.forceEvent) event(db, WORKSPACE_EVENTS.drifted, binding, { reasons, ...extra })
    return { ok: false, status: 'drifted', reasons, binding: clone(binding) }
  })
}

/**
 * 核实绑定并确认允许写。写者必须持有与持久绑定一致的当前文件锁（owner+epoch+token）。
 * 任何 Git 漂移/未登记/detached/历史改写/脏树都拒绝；绝不按“目录字符串相等”放行。
 */
export function confirmWorkspace(db, idOrBinding, input = {}) {
  const binding = resolveBindingArg(db, idOrBinding)
  assertProject(db, binding.projectId)
  if (binding.status === 'released') throw err(CODES.CONFLICT, '绑定已释放，不能重新确认；请创建新绑定', { workspaceId: binding.id })
  const readonly = binding.mode === 'readonly-snapshot' || binding.mode === 'manual-serial'
  if (binding.mode === 'manual-serial') {
    throw err('WORKSPACE_UNCONFIRMED', '无 Git 的人工串行流程不能产生 Git 已验证结论；只能由人显式推进，默认不允许自动写', { reason: 'MANUAL_SERIAL_NOT_GIT_VERIFIED', workspaceId: binding.id })
  }
  const facts = inspectWorktree(binding.canonicalRoot)
  const reasons = mismatchReasons(binding, facts, { atConfirm: true })
  if (reasons.length > 0) return markDrifted(db, binding, reasons, { phase: 'confirm' })
  // 首写前人工改动必须保留并询问，不自动 stash/stage/commit/reset。
  if (facts.dirty) {
    const humanChanges = entrySummary(facts.entries)
    db.tx(() => {
      binding.humanChanges = humanChanges
      binding.dirtyState = true
      binding.verified = false
      binding.unresolved = true
      binding.updatedAt = nowIso()
      persist(db, binding)
      db.appendEvent({ kind: 'workspace/human-changes-detected', subjectType: 'workspace', subjectId: binding.id,
        payload: { workspaceId: binding.id, canonicalRoot: binding.canonicalRoot, humanChanges, actionRequired: '询问保留方式；禁止自动清理、暂存、提交或重置' } })
    })
    throw err('WORKSPACE_DIRTY_REQUIRES_HUMAN', '工作树已有未提交/未跟踪改动，需先记录并询问保留方式；未启动写入，未改动任何文件', { workspaceId: binding.id, humanChanges, preserved: true })
  }
  if (binding.isOriginalTree && !readonly) {
    const previous = getLeaseRecord(binding.canonicalRoot)
    const expectedPrior = previous || input.previousWriter
    const proof = validateStopProof(input.stopProof || input.proof, expectedPrior)
    if (!proof.ok) {
      throw err('WORKSPACE_UNCONFIRMED', '原工作树换人前必须先证明旧写者已停写；心跳/TTL/会话状态不构成停写证明', {
        reason: expectedPrior ? proof.reason : 'ORIGINAL_TREE_WRITER_UNKNOWN', workspaceId: binding.id, canonicalRoot: binding.canonicalRoot,
      })
    }
  }
  let receipt = null
  let acquiredHere = false
  if (!readonly) {
    let supplied = input.lease || input.receipt
    if (!supplied && input.owner) {
      const got = acquireLease(binding.canonicalRoot, { owner: String(input.owner), ttlMs: input.ttlMs, projectId: binding.projectId, runId: binding.runId || undefined, reason: input.reason || 'workspace confirm' })
      if (!got.ok) {
        throw err(got.reason === 'LEASE_HELD' || got.reason === 'LEASE_FENCED' ? 'LEASE_HELD' : 'WORKSPACE_UNCONFIRMED', '无法取得工作树写租约：' + String(got.reason || 'unknown'), {
          reason: got.reason, holder: got.holder, epoch: got.epoch, canonicalRoot: binding.canonicalRoot, workspaceId: binding.id,
        })
      }
      receipt = { owner: got.lease.owner, epoch: got.epoch, token: got.token, expiresAt: got.lease.expiresAt }
      acquiredHere = true
    } else {
      receipt = supplied
      if (!receipt) {
        const lock = getLeaseRecord(binding.canonicalRoot)
        if (lock) receipt = { owner: lock.owner, epoch: lock.epoch, token: lock.token }
      }
    }
    const lock = getLeaseRecord(binding.canonicalRoot)
    if (!lock || !receipt || lock.expired || receipt.owner !== lock.owner || Number(receipt.epoch) !== Number(lock.epoch) || (receipt.token && receipt.token !== lock.token)) {
      if (acquiredHere && receipt) releaseLease(binding.canonicalRoot, receipt)
      throw err('WORKSPACE_UNCONFIRMED', '写租约未持有、已过期或凭证不匹配，不能确认写边界', {
        reason: lock ? (lock.expired ? 'LEASE_EXPIRED' : 'LEASE_PROOF_MISMATCH') : 'LEASE_MISSING', workspaceId: binding.id, canonicalRoot: binding.canonicalRoot,
      })
    }
    binding.owner = lock.owner
    binding.lease = { owner: lock.owner, epoch: lock.epoch, tokenHash: sha256(lock.token), expiresAt: lock.expiresAt }
    binding.runId = input.runId || binding.runId || null
    binding.sessionId = input.sessionId || binding.sessionId || null
    binding.workItemId = input.workItemId || binding.workItemId || null
  }
  const at = nowIso()
  binding.status = 'confirmed'
  binding.verified = true
  binding.unresolved = false
  binding.dirtyState = false
  binding.humanChanges = []
  binding.driftReasons = []
  binding.confirmedAt = at
  binding.confirmedHeadSha = facts.head
  binding.expectedHeadSha = facts.head
  binding.lastObservedHeadSha = facts.head
  binding.headTree = facts.headTree
  binding.indexFingerprint = facts.indexFingerprint
  binding.cleanedAt = undefined
  return db.tx(() => {
    persist(db, binding)
    event(db, WORKSPACE_EVENTS.confirmed, binding, {
      baselineSha: binding.baselineSha, head: facts.head, indexFingerprint: facts.indexFingerprint, mode: binding.mode, readonly,
      lock: binding.lease ? { owner: binding.lease.owner, epoch: binding.lease.epoch, expiresAt: binding.lease.expiresAt } : null,
    })
    const admitted = clone(binding)
    // 仅本次调用回传给调用方用于续约/释放的凭据；持久绑定/事件只保存 token 的哈希。
    if (!readonly && receipt) admitted.receipt = { owner: receipt.owner, epoch: receipt.epoch, token: receipt.token, expiresAt: binding.lease && binding.lease.expiresAt }
    return admitted
  })
}

/**
 * 重新核对已确认绑定；同 HEAD 的脏工作区仍会如实记录 dirtyState/fingerprints。
 * 分支切换、detached、目录消失、公共目录/仓库变化、变基/重置、租约换代都转为 drifted。
 */
export function verifyWorkspace(db, idOrBinding, input = {}) {
  const binding = resolveBindingArg(db, idOrBinding)
  assertProject(db, binding.projectId)
  const facts = inspectWorktree(binding.canonicalRoot)
  const reasons = mismatchReasons(binding, facts, { atConfirm: false })
  if (!facts.verified) {
    // root 消失/detached 等：即使 mismatchReasons 已给原因，也不触碰或回退文件。
  }
  let lock
  if (binding.status !== 'released' && binding.mode === 'read-write') {
    const check = leaseMatches(binding)
    if (!check.ok) reasons.push(check.reason)
    lock = check.lock
  }
  if (binding.status === 'confirmed' && reasons.length > 0) return markDrifted(db, binding, [...new Set(reasons)], { phase: input.phase || 'verify', head: facts.head || null })
  if (reasons.length > 0 && binding.status !== 'confirmed') {
    return { ok: false, status: binding.status, reasons: [...new Set(reasons)], binding: clone(binding) }
  }
  if (binding.status !== 'confirmed') {
    return { ok: false, status: binding.status, reasons: [binding.status === 'held-orphan' ? 'ORPHANED_RELEASE_REQUIRES_RECONCILIATION' : 'NOT_CONFIRMED'], binding: clone(binding) }
  }
  if (facts.verified) {
    binding.lastObservedHeadSha = facts.head
    binding.dirtyState = facts.dirty
    binding.humanChanges = entrySummary(facts.entries)
    binding.indexFingerprint = facts.indexFingerprint
    binding.headTree = facts.headTree
    binding.lastVerifiedAt = nowIso()
    persist(db, binding)
  }
  return { ok: true, status: 'confirmed', dirtyState: facts.dirty, headSha: facts.head, binding: clone(binding), lock: lock ? { owner: lock.owner, epoch: lock.epoch, expiresAt: lock.expiresAt } : null }
}

export const refreshWorkspace = verifyWorkspace

/**
 * 高层准入：准备绑定(如需) → 申请物理锁 → 确认 Git/路径/基线 → 返回可用于启动的 confirmed 绑定。
 * 只读研究/干净只读快照不占写租约，但绑定仍须核实。失败时释放本次刚取得的锁。
 */
export function admitWorkspace(db, input = {}) {
  const readonlyRequested = input.readonly === true || input.mode === 'readonly-snapshot'
  const preparedById = input.workspaceId || input.bindingId
  let binding
  try {
    binding = preparedById ? resolveBindingArg(db, preparedById) : getWorkspaceBinding(db, input.id) || prepareWorkspace(db, { ...input, projectId: input.projectId || db.projectId, readonly: readonlyRequested })
    if (input.projectId) assertProject(db, input.projectId)
    if (readonlyRequested && binding.mode !== 'readonly-snapshot') {
      // 已存在的绑定切换为只读快照需新版本，避免热改正在进行写入的绑定。
      if (binding.status !== 'prepared') throw err(CODES.CONFLICT, '已确认/已释放绑定不能热切为只读快照，请新建只读绑定', { workspaceId: binding.id })
      binding.mode = 'readonly-snapshot'
    }
    if (input.expectedHeadSha && input.expectedHeadSha !== binding.expectedHeadSha) throw err('WORKSPACE_DRIFTED', '请求期望的 HEAD 与绑定不一致', { reason: 'EXPECTED_HEAD_MISMATCH' })
    return confirmWorkspace(db, binding, { ...input, stopProof: input.stopProof, proof: input.proof, previousWriter: input.previousWriter, owner: input.owner || input.runId || binding.runId || ('admit:' + binding.id), runId: input.runId || binding.runId, sessionId: input.sessionId, workItemId: input.workItemId, ttlMs: input.ttlMs })
  } catch (error) {
    throw error
  }
}

/** 续约：只接受当前 owner/epoch/token；先复核绑定仍 confirmed，已漂移则拒绝续约。 */
export function renewWorkspace(db, idOrBinding, input = {}) {
  const binding = resolveBindingArg(db, idOrBinding)
  assertProject(db, binding.projectId)
  if (binding.mode !== 'read-write') throw err(CODES.INVALID, '只读绑定不持写租约，无需续约')
  const verified = verifyWorkspace(db, binding, { phase: 'renew' })
  if (!verified.ok) throw err('WORKSPACE_UNCONFIRMED', '工作树已漂移或租约失效，不能续约', { reason: verified.reasons || [verified.status], workspaceId: binding.id })
  const receipt = input.receipt || input.lease || { owner: input.owner, epoch: input.epoch, token: input.token }
  const result = renewLease(binding.canonicalRoot, receipt, input.ttlMs || 300000)
  if (!result.ok) throw err('WORKSPACE_UNCONFIRMED', '续约被拒：' + String(result.reason), { reason: result.reason, workspaceId: binding.id })
  binding.lease.expiresAt = result.lease.expiresAt
  binding.lastRenewedAt = nowIso()
  return db.tx(() => { persist(db, binding); event(db, WORKSPACE_EVENTS.renewed, binding, { expiresAt: result.lease.expiresAt, epoch: result.epoch }); return { ok: true, lease: { owner: binding.owner, epoch: result.epoch, expiresAt: result.lease.expiresAt }, binding: clone(binding) } })
}

/**
 * 交接：旧写者停写证明 + 匹配的旧凭证才允许换主；新写者获得新 epoch/token。
 * 未提交改动不自动清理；有脏状态先拒绝交接并要求人保留/处置。
 */
export function handoffWorkspace(db, idOrBinding, input = {}) {
  const binding = resolveBindingArg(db, idOrBinding)
  assertProject(db, binding.projectId)
  const verified = verifyWorkspace(db, binding, { phase: 'handoff' })
  if (!verified.ok) throw err('WORKSPACE_UNCONFIRMED', '交接前工作树核对失败：' + String((verified.reasons || []).join(',')), { reason: verified.reasons || [verified.status], workspaceId: binding.id })
  const facts = inspectWorktree(binding.canonicalRoot)
  if (!facts.verified) throw err('WORKSPACE_UNCONFIRMED', '交接前无法核实工作树', { reason: facts.reason })
  if (facts.dirty) throw err('WORKSPACE_DIRTY_REQUIRES_HUMAN', '工作树有未提交/未跟踪改动，不能带脏状态交接；请先由人决定保留方式', { workspaceId: binding.id, humanChanges: entrySummary(facts.entries) })
  const toOwner = mustText(input.toOwner || input.newOwner || input.owner, 'toOwner')
  const from = input.from || input.receipt || { owner: binding.owner, epoch: binding.lease && binding.lease.epoch }
  const result = handoffLease(binding.canonicalRoot, { from, toOwner, stopProof: input.stopProof || input.proof, ttlMs: input.ttlMs || 300000, projectId: binding.projectId, runId: input.runId || null, reason: input.reason || 'workspace handoff' })
  if (!result.ok) throw err('WORKSPACE_UNCONFIRMED', '交接被拒：' + String(result.reason), { reason: result.reason, holder: result.holder, epoch: result.epoch, workspaceId: binding.id })
  const previousOwner = binding.owner
  const previousRunId = binding.runId
  binding.previousOwners = [...(binding.previousOwners || []), { owner: previousOwner, epoch: binding.lease.epoch, runId: previousRunId, releasedAt: nowIso() }]
  binding.owner = toOwner
  binding.lease = { owner: toOwner, epoch: result.epoch, tokenHash: sha256(result.token), expiresAt: result.lease.expiresAt }
  binding.runId = input.runId || null
  binding.sessionId = null
  binding.baselineSha = facts.head
  binding.expectedHeadSha = facts.head
  binding.lastObservedHeadSha = facts.head
  binding.handedOffAt = nowIso()
  return db.tx(() => {
    persist(db, binding)
    event(db, WORKSPACE_EVENTS.handedOff, binding, { fromOwner: previousOwner, fromEpoch: binding.previousOwners.at(-1).epoch, toOwner, epoch: result.epoch, stopProof: { kind: input.stopProof && input.stopProof.kind || input.proof && input.proof.kind, evidenceRef: input.stopProof && (input.stopProof.evidenceRef || input.stopProof.verificationId) || input.proof && (input.proof.evidenceRef || input.proof.verificationId) } })
    return { ok: true, handedOff: true, binding: clone(binding), lease: { owner: toOwner, epoch: result.epoch, expiresAt: result.lease.expiresAt }, token: result.token }
  })
}

/**
 * 收工复核：确认实际 HEAD/分支/绑定、索引/未暂存/未跟踪/内容指纹与授权范围。
 * 永远保留工作树现状；不自动暂存、提交、清理或重置。release=true 时凭证一致才释放锁。
 */
export function finalizeWorkspace(db, idOrBinding, input = {}) {
  const binding = resolveBindingArg(db, idOrBinding)
  assertProject(db, binding.projectId)
  const verified = verifyWorkspace(db, binding, { phase: 'finalize' })
  if (!verified.ok) return { ok: false, status: verified.status, reasons: verified.reasons || [verified.status], binding: verified.binding }
  const facts = inspectWorktree(binding.canonicalRoot)
  const diff = facts.diffSince(binding.baselineSha)
  const paths = new Set(diff.paths)
  for (const entry of facts.entries) { paths.add(entry.path); if (entry.origPath) paths.add(entry.origPath) }
  const changedFiles = [...paths]
  const scope = checkGrantedPaths(changedFiles, binding.grantedPaths)
  const committed = diff.ok ? diff.entries.map((entry) => ({ status: entry.status, path: entry.path, ...(entry.origPath && entry.origPath !== entry.path ? { origPath: entry.origPath } : {}) })) : []
  const uncommitted = {
    staged: facts.entries.filter((e) => e.staged).map((e) => ({ x: e.x, y: e.y, path: e.path, ...(e.origPath ? { origPath: e.origPath } : {}) })),
    unstaged: facts.entries.filter((e) => !e.untracked && e.y !== ' ').map((e) => ({ x: e.x, y: e.y, path: e.path })),
    untracked: facts.entries.filter((e) => e.untracked).map((e) => e.path),
    files: entrySummary(facts.entries),
  }
  const review = {
    reviewedAt: nowIso(), baselineSha: binding.baselineSha, headSha: facts.head, headTree: facts.headTree, branchRef: facts.branchRef,
    indexFingerprint: facts.indexFingerprint, fingerprints: facts.fingerprints, committed, uncommitted,
    changedFiles, diffBasis: diff.ok ? 'git-nul' : 'unknown', diffReason: diff.ok ? undefined : diff.reason,
    allowedScopeVerified: diff.ok && scope.allowed, scopeViolations: scope.violations,
    dirtyState: facts.dirty, manualChangesPreserved: true, autoStaged: false, autoCommitted: false, autoCleaned: false,
  }
  db.tx(() => {
    binding.lastReview = review
    binding.dirtyState = facts.dirty
    binding.lastObservedHeadSha = facts.head
    binding.expectedHeadSha = facts.head
    persist(db, binding)
    event(db, WORKSPACE_EVENTS.reviewed, binding, { head: facts.head, baselineSha: binding.baselineSha, changedFiles, scopeViolations: scope.violations, allowedScopeVerified: review.allowedScopeVerified, dirtyState: facts.dirty })
  })
  let released = null
  if (input.release === true) released = releaseWorkspace(db, binding, input)
  return { ok: diff.ok && scope.allowed, status: 'reviewed', ...review, binding: clone(binding), ...(released ? { released } : {}) }
}

/**
 * held-orphan 释放前的人工停写确认校验：只接受绑定到当前持锁者 owner+epoch 的
 * human-confirmed 证明。validateStopProof 也接受宿主/进程发出的停写证明；人工恢复
 * 入口绝不把宿主观察或 TTL/心跳过期冒充为人工确认，也不改动磁盘锁或绑定。
 */
function validateHeldOrphanReleaseProof(binding, proof) {
  if (!proof || typeof proof !== 'object') return { ok: false, reason: 'STOP_PROOF_REQUIRED' }
  if (!binding.owner || !binding.lease || binding.lease.epoch === undefined || binding.lease.epoch === null) return { ok: false, reason: 'WORKSPACE_LEASE_RECEIPT_MISSING' }
  const lock = getLeaseRecord(binding.canonicalRoot)
  if (!lock) return { ok: false, reason: 'LEASE_MISSING' }
  if (lock.owner !== binding.owner || Number(lock.epoch) !== Number(binding.lease.epoch) || (binding.lease.tokenHash && sha256(lock.token || '') !== binding.lease.tokenHash)) {
    return { ok: false, reason: 'LEASE_FENCED' }
  }
  const checked = validateStopProof(proof, { owner: binding.owner, epoch: binding.lease.epoch })
  if (!checked.ok) return { ok: false, reason: checked.reason }
  if (proof.kind !== 'human-confirmed') return { ok: false, reason: 'HUMAN_CONFIRMATION_REQUIRED' }
  if (typeof proof.evidenceRef !== 'string' || proof.evidenceRef.trim() === '') return { ok: false, reason: 'STOP_PROOF_EVIDENCE_REQUIRED' }
  if (typeof proof.confirmedBy !== 'string' || proof.confirmedBy.trim() === '') return { ok: false, reason: 'STOP_PROOF_CONFIRMER_REQUIRED' }
  return { ok: true, proof: { kind: 'human-confirmed', owner: binding.owner, epoch: binding.lease.epoch, evidenceRef: proof.evidenceRef.trim(), confirmedBy: proof.confirmedBy.trim(), observedAt: proof.observedAt } }
}

function stopProofSummary(proof) {
  return { kind: proof.kind, owner: proof.owner, epoch: proof.epoch, evidenceRef: proof.evidenceRef, confirmedBy: proof.confirmedBy, observedAt: proof.observedAt }
}

/**
 * 释放写租约：必须 owner+epoch/token 与当前锁匹配；记录 workspace/released，不删除树。
 * held-orphan 绑定额外强制 input.stopProof：必须是绑定当前 owner+epoch 的 human-confirmed
 * 人工确认证据。缺失/不匹配/非人工确认时返回 {ok:false,status:'held-orphan',reason} 且不触碰磁盘锁。
 * 普通 confirmed/drifted 绑定的收工释放行为不变。
 */
export function releaseWorkspace(db, idOrBinding, input = {}) {
  const binding = resolveBindingArg(db, idOrBinding)
  assertProject(db, binding.projectId)
  if (binding.status === 'released' && !getLeaseRecord(binding.canonicalRoot)) return { ok: true, status: 'released', alreadyReleased: true, binding: clone(binding) }
  if (binding.mode !== 'read-write') throw err(CODES.INVALID, '只读绑定没有写租约可释放', { workspaceId: binding.id })
  const heldOrphan = binding.status === 'held-orphan'
  // held-orphan 首先要求人工确认证明；缺失时无论回执如何都直接拒绝（不触碰锁/绑定）。
  if (heldOrphan && (!input.stopProof || typeof input.stopProof !== 'object')) {
    return { ok: false, status: 'held-orphan', reason: 'STOP_PROOF_REQUIRED', binding: clone(binding), manualProofRequired: true }
  }
  const receipt = input.receipt || input.lease || (input.owner && { owner: input.owner, epoch: input.epoch, token: input.token }) || { owner: input.owner, epoch: input.epoch, token: input.token }
  const expectedHash = binding.lease && binding.lease.tokenHash
  const validBindingReceipt = binding.owner && receipt.owner === binding.owner && Number(receipt.epoch) === Number(binding.lease && binding.lease.epoch)
    && (receipt.token === undefined || sha256(receipt.token) === expectedHash)
  if (!validBindingReceipt) {
    // 先与持久绑定核对，再触碰文件锁：避免拿着别代凭证误释放当前新租约。
    return { ok: false, status: heldOrphan ? 'held-orphan' : 'lease-held', reason: 'LEASE_PROOF_MISMATCH', binding: clone(binding), ...(heldOrphan ? { manualProofRequired: true } : {}) }
  }
  let humanProof = null
  if (heldOrphan) {
    const checked = validateHeldOrphanReleaseProof(binding, input.stopProof)
    if (!checked.ok) return { ok: false, status: 'held-orphan', reason: checked.reason, binding: clone(binding), manualProofRequired: true }
    humanProof = checked.proof
  }
  const result = releaseLease(binding.canonicalRoot, receipt)
  if (!result.ok) return { ok: false, status: heldOrphan ? 'held-orphan' : 'lease-held', reason: result.reason, binding: clone(binding) }
  const at = nowIso()
  binding.status = 'released'
  binding.verified = true
  binding.unresolved = false
  binding.releasedAt = at
  binding.leaseReleasedAt = at
  binding.releasedEpoch = result.epoch
  const proofSummary = humanProof ? stopProofSummary(humanProof) : null
  if (proofSummary) binding.orphanRecovery = { ...proofSummary, releasedAt: at }
  const facts = inspectWorktree(binding.canonicalRoot)
  binding.dirtyState = facts.verified ? facts.dirty : binding.dirtyState
  return db.tx(() => {
    persist(db, binding)
    event(db, WORKSPACE_EVENTS.released, binding, {
      epoch: result.epoch, owner: result.owner, dirtyState: binding.dirtyState, manualChangesPreserved: true, autoCleaned: false,
      ...(proofSummary ? { stopProof: proofSummary, recoveredFrom: 'held-orphan' } : {}),
    })
    return { ok: true, status: 'released', binding: clone(binding), epoch: result.epoch, owner: result.owner, ...(proofSummary ? { recoveredFrom: 'held-orphan', stopProof: proofSummary } : {}) }
  })
}

/**
 * 受控人工恢复 held-orphan 工作树：只有人显式确认（confirmed === true）、给出具名 actor 与非空
 * evidenceRef（或 note，由服务端据此生成 evidenceRef）时才继续。服务端用绑定当前的 owner+epoch
 * 构造 human-confirmed stopProof 并走强化后的 releaseWorkspace；调用方无法自带/改写 proof。
 * 绝不自动触发；只释放租约并把绑定置为 released，绝不 stage/commit/clean/delete 工作树或其中文件。
 * 失败时绑定/事件/磁盘锁一律不变。返回：
 *   {ok:true,status:'released',recoveredFrom:'held-orphan',binding,epoch,owner,stopProof,orphanRecovery}
 *   {ok:false,status:'held-orphan',reason,binding}（非 held-orphan 时为该绑定状态 + reason:'NOT_HELD_ORPHAN'）
 */
export function recoverHeldOrphanWorkspace(db, idOrBinding, input = {}) {
  const binding = resolveBindingArg(db, idOrBinding)
  assertProject(db, binding.projectId)
  if (binding.status !== 'held-orphan') return { ok: false, status: binding.status, reason: 'NOT_HELD_ORPHAN', binding: clone(binding) }
  const request = input && typeof input === 'object' ? input : {}
  const refuse = (reason) => ({ ok: false, status: 'held-orphan', reason, binding: clone(binding) })
  if (request.confirmed !== true) return refuse('HUMAN_CONFIRMATION_REQUIRED')
  const actor = typeof request.actor === 'string' ? request.actor.trim() : ''
  if (!actor) return refuse('ACTOR_REQUIRED')
  if (!binding.owner || !binding.lease || binding.lease.epoch === undefined || binding.lease.epoch === null) return refuse('WORKSPACE_LEASE_RECEIPT_MISSING')
  const note = typeof request.note === 'string' ? request.note.trim() : ''
  const observedAt = nowIso()
  let evidenceRef = typeof request.evidenceRef === 'string' ? request.evidenceRef.trim() : ''
  if (!evidenceRef && note) {
    // 调用方只给了人工说明时，服务端生成可追溯的引用（标识这次人工确认，不冒充宿主/进程证据）。
    evidenceRef = 'human-note:' + sha256([binding.id, binding.owner, binding.lease.epoch, actor, observedAt, note].join('\n')).slice(0, 24)
  }
  if (!evidenceRef) return refuse('EVIDENCE_REF_REQUIRED')
  // 服务端从持久绑定构造证明：owner/epoch 不取自调用方输入，observedAt 取服务端当前时间。
  const stopProof = { kind: 'human-confirmed', owner: binding.owner, epoch: binding.lease.epoch, evidenceRef, confirmedBy: actor, observedAt }
  return db.tx(() => {
    const released = releaseWorkspace(db, binding.id, {
      owner: binding.owner, epoch: binding.lease.epoch, stopProof, actor, note: note || undefined,
      reason: note ? 'human-confirmed-held-orphan-recovery: ' + note : 'human-confirmed-held-orphan-recovery',
    })
    if (!released.ok) return released
    const proofSummary = stopProofSummary(stopProof)
    event(db, WORKSPACE_EVENTS.orphanRecovered, released.binding, {
      actor, confirmedBy: actor, evidenceRef, observedAt, note: note || undefined,
      previousStatus: 'held-orphan', orphanReason: binding.orphanReason || null, orphanedAt: binding.orphanedAt || null,
      owner: binding.owner, epoch: binding.lease.epoch, stopProof: proofSummary,
      worktreePreserved: true, autoStaged: false, autoCommitted: false, autoCleaned: false,
    })
    const recoveredBinding = resolveBindingArg(db, binding.id)
    return { ok: true, status: 'released', recoveredFrom: 'held-orphan', binding: clone(recoveredBinding), epoch: released.epoch, owner: released.owner, stopProof: proofSummary, orphanRecovery: clone(recoveredBinding.orphanRecovery) }
  })
}

/**
 * The writer is no longer confirmed stopped (for example only a host-restart reconciliation
 * observed the session as not live in this process). Keep the disk lock held, but stop calling
 * the binding confirmed: a later writer must explicitly release it with the original receipt or
 * reconcile it by hand. TTL expiry and a local absence check are not stop proof.
 */
export function markWorkspaceOrphanHeld(db, idOrBinding, input = {}) {
  const binding = resolveBindingArg(db, idOrBinding)
  assertProject(db, binding.projectId)
  if (binding.mode !== 'read-write') return { ok: true, skipped: true, status: binding.status, binding: clone(binding) }
  if (binding.status === 'released' || binding.status === 'prepared') return { ok: true, skipped: true, status: binding.status, binding: clone(binding) }
  if (binding.status === 'held-orphan') return { ok: true, already: true, status: binding.status, binding: clone(binding), manualProofRequired: true }
  const at = nowIso()
  const previousStatus = binding.status
  binding.status = 'held-orphan'
  binding.verified = false
  binding.unresolved = true
  binding.orphanedAt = at
  binding.orphanReason = String(input.reason || input.reasonCode || 'WRITER_STOP_UNCONFIRMED')
  binding.orphanSessionId = input.sessionId || null
  return db.tx(() => {
    persist(db, binding)
    event(db, WORKSPACE_EVENTS.orphanHeld, binding, { previousStatus, reason: binding.orphanReason, sessionId: binding.orphanSessionId, leaseHeld: Boolean(binding.lease), manualProofRequired: true })
    return { ok: true, status: 'held-orphan', binding: clone(binding), manualProofRequired: true }
  })
}

/**
 * Settle a workspace only for sessions explicitly marked `workspaceReleasePolicy:
 * 'on-session-end'` (the restricted worker, which has no raw shell/background tool). Clean exit
 * releases the lease with the persisted owner+epoch; a host-restart observation is ambiguous
 * (the old process may still be alive somewhere) and moves the binding to held-orphan instead.
 * Other sessions/bindings keep their historical behaviour until separately migrated.
 */
export function settleWorkspaceForEndedSession(db, sessionRow, input = {}) {
  const context = sessionRow && sessionRow.context && typeof sessionRow.context === 'object' ? sessionRow.context : {}
  if (context.workspaceReleasePolicy !== 'on-session-end') return { ok: true, skipped: true, reason: 'POLICY_NOT_ENABLED' }
  if (!sessionRow || sessionRow.status === 'active') return { ok: false, skipped: true, reason: 'SESSION_NOT_ENDED' }
  const workspaceId = context.workspaceId || (context.workspace && context.workspace.id)
  if (!workspaceId) return { ok: true, skipped: true, reason: 'NO_WORKSPACE_BINDING' }
  let binding
  try { binding = resolveBindingArg(db, workspaceId) } catch (error) { return { ok: false, status: 'unknown', reason: 'WORKSPACE_BINDING_MISSING', workspaceId, error: String((error && error.message) || error) } }
  if (binding.mode !== 'read-write') return { ok: true, skipped: true, reason: 'NOT_WRITABLE_BINDING', status: binding.status, workspaceId }
  if (context.runId && binding.runId && String(context.runId) !== String(binding.runId)) {
    return { ok: false, status: binding.status, reason: 'WORKSPACE_RUN_MISMATCH', workspaceId, bindingRunId: binding.runId, sessionRunId: context.runId }
  }
  if (binding.status === 'released') return { ok: true, alreadyReleased: true, status: 'released', workspaceId, binding: clone(binding) }
  const failureCode = input.failureCode || sessionRow.failureCode || ''
  // Only independently confirmable stop proofs may release: a clean self-finish (no failure code /
  // writerStopConfirmed), DSH's session/disposed hook (INTERRUPTED), or our own unload disposer after
  // the host confirmed the Agent is gone (PLUGIN_UNLOAD). Heartbeat staleness, delivery failure or
  // another scheduler's supersede guess is not proof the old writer stopped: keep the disk lock and
  // demand explicit reconciliation instead of handing the same tree to a new writer.
  const stopConfirmed = input.writerStopConfirmed === true || input.stopConfirmed === true
    || !failureCode || failureCode === 'INTERRUPTED' || failureCode === 'PLUGIN_UNLOAD'
  if (input.stopUnconfirmed === true || !stopConfirmed) {
    const reason = failureCode === 'HOST_RESTART' ? 'HOST_RESTART_SESSION_NOT_LIVE_IN_THIS_PROCESS'
      : (failureCode ? 'WRITER_STOP_UNCONFIRMED:' + failureCode : 'WRITER_STOP_UNCONFIRMED')
    const held = markWorkspaceOrphanHeld(db, binding.id, { reason, sessionId: sessionRow.id })
    return { ...held, orphanTransition: true, failureCode: failureCode || undefined }
  }
  if (!binding.owner || !binding.lease || binding.lease.epoch === undefined) {
    return { ok: false, status: binding.status, reason: 'WORKSPACE_LEASE_RECEIPT_MISSING', workspaceId }
  }
  const beforeStatus = binding.status
  const result = releaseWorkspace(db, binding.id, { owner: binding.owner, epoch: binding.lease.epoch, reason: input.reason || 'session-ended:' + String(sessionRow.id) })
  return { ...result, previousStatus: beforeStatus, sessionId: sessionRow.id, policy: 'on-session-end' }
}

/** 对账入口别名：只读刷新并记录 confirmed/drifted 证据。 */
export function reconcileWorkspace(db, idOrBinding, input = {}) { return verifyWorkspace(db, idOrBinding, { ...input, phase: 'reconcile' }) }

/**
 * 回收候选：只读列出，永不删除。用户创建/主工作树、仍被占用、有未提交改动、缺提交或待交接项都只保留。
 */
export function reclaimWorkspaceCandidates(db) {
  const candidates = []
  const blocked = []
  for (const binding of listWorkspaceBindings(db)) {
    const lock = inspectWorkspaceLock(binding.canonicalRoot)
    const facts = inspectWorktree(binding.canonicalRoot)
    const blockers = []
    if (binding.isOriginalTree) blockers.push('原工作树（人工/项目主树），不自动回收')
    if (binding.userCreated) blockers.push('用户自行创建的工作树，不自动回收')
    if (!binding.treeCreatedByWorkbench || binding.createdWorktree === null) blockers.push('无法证明由工作台服务创建，按用户工作树保留')
    if (lock.present) blockers.push('仍有租约占用（owner=' + String(lock.owner || 'unknown') + ', epoch=' + String(lock.epoch || 'unknown') + '）')
    if (!facts.verified) blockers.push('无法核实的 Git 工作树：' + String(facts.reason || 'unknown'))
    else {
      if (facts.dirty) blockers.push('存在未提交/未跟踪改动：' + facts.changedFiles.slice(0, 20).join(', '))
      if (facts.detached || !facts.branchRef) blockers.push('detached HEAD，提交尚未落到可交接分支')
      if (!facts.head) blockers.push('HEAD 提交未知')
      if (facts.branchRef !== binding.branchRef) blockers.push('分支与绑定不一致')
    }
    if (binding.mode !== 'read-write') blockers.push('只读/人工流程绑定不参与回收')
    if (binding.pendingHandoff || binding.handoffPending) blockers.push('存在待交接事项')
    if (binding.runId && !['released', 'prepared'].includes(binding.status)) blockers.push('绑定尚未释放，Run 终态/结果仍需核对')
    if (!binding.runId && !['released', 'prepared'].includes(binding.status)) blockers.push('仍未释放占用')
    const eligible = blockers.length === 0
    const entry = { workspaceId: binding.id, path: binding.canonicalRoot, projectId: binding.projectId, runId: binding.runId || null, directionId: binding.directionId, status: binding.status, eligible, reason: '', keep: [], blockers }
    if (eligible) {
      entry.reason = binding.status === 'prepared' ? '仅预留、从未确认写入且工作树干净；仅列候选' : '已释放、无未提交改动、提交已保存在分支；仅列候选'
      // 回收候选仍需保留的东西：分支引用与提交对象；本函数绝不删除目录或分支。
      entry.keep = ['分支引用：' + String(facts.branchRef), '提交对象：' + String(facts.head)]
      entry.path = facts.topLevel || binding.canonicalRoot
      entry.commit = facts.head
      entry.branchRef = facts.branchRef
      entry.requiresHumanConfirmation = true
      candidates.push(entry)
    } else {
      entry.reason = blockers[0]
      entry.keep = blockers.slice()
      blocked.push(entry)
    }
  }
  return { candidates, blocked, total: candidates.length + blocked.length, destructiveActionPerformed: false }
}

/** 便捷别名：返回可回收候选数组（仍不删除）。 */
export function listReclaimCandidates(db) { return reclaimWorkspaceCandidates(db).candidates }

export function bindingFingerprint(root) {
  const facts = inspectWorktree(root)
  return facts.verified ? { repoId: facts.repoId, worktreeId: facts.worktreeId, head: facts.head, indexFingerprint: facts.indexFingerprint } : null
}
