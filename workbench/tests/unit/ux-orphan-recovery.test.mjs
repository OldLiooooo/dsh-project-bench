// UX / held-orphan 工作树锁的受控人工恢复协议。
// 真实临时 git repo + ProjectDb：held-orphan 只能由人显式确认并给出具名证据后释放；
// 任何缺失/错误证明都不得释放磁盘锁或改变绑定；恢复只释放租约，绝不 stage/commit/clean/delete 工作树。
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import {
  admitWorkspace, getWorkspaceBinding, listWorkspaceBindings, markWorkspaceOrphanHeld,
  recoverHeldOrphanWorkspace, releaseWorkspace, verifyWorkspace,
} from '../../application/workspace-admission.js'
import { getLeaseRecord, inspectWorkspaceLock, resetLeases } from '../../workspaces/lease.js'
import { createDispatchGitRepo, headOf } from '../fixtures/dispatch-git-sandbox.mjs'

const ORPHAN_REASON = 'HOST_RESTART_SESSION_NOT_LIVE_IN_THIS_PROCESS'

function humanProof(owner, epoch, overrides = {}) {
  return { kind: 'human-confirmed', owner, epoch, evidenceRef: 'test-evidence://cleanup', confirmedBy: 'test:human-operator', observedAt: new Date().toISOString(), ...overrides }
}

function dbEvents(db, kind, subjectId) {
  return db.listEvents({ kinds: [kind], ...(subjectId ? { subjectId } : {}), limit: 200 })
}

function lockInfo(tree) {
  const lock = getLeaseRecord(tree)
  return lock ? { owner: lock.owner, epoch: lock.epoch, token: lock.token, expiresAt: lock.expiresAt } : undefined
}

function fixture(prefix, { hold = true } = {}) {
  const repo = createDispatchGitRepo(prefix)
  const projectRoot = join(repo.base, 'project')
  mkdirSync(projectRoot, { recursive: true })
  const db = new ProjectDb(join(projectRoot, '.project', 'project.db'), { projectId: 'p-' + randomUUID().slice(0, 6), projectName: prefix, root: projectRoot })
  const admitted = admitWorkspace(db, {
    projectId: db.projectId, unitId: 'u-orphan-recovery', directionId: 'd-orphan-recovery', repoRoot: repo.root,
    grantedPaths: ['src/**', 'notes/**', 'README.md'], owner: 'run-orphan', runId: 'run-orphan', ttlMs: 60000,
  })
  assert.equal(admitted.status, 'confirmed')
  assert.notEqual(admitted.canonicalRoot.toLowerCase(), repo.root.toLowerCase(), '必须在独立链接工作树上验证，而非源树')
  if (hold) {
    const held = markWorkspaceOrphanHeld(db, admitted.id, { reason: ORPHAN_REASON, sessionId: 'sess-orphan-1' })
    assert.equal(held.ok, true)
    assert.equal(held.status, 'held-orphan')
  }
  return {
    repo, db, admitted, tree: admitted.canonicalRoot,
    cleanup() {
      try {
        for (const b of listWorkspaceBindings(db, { projectId: db.projectId })) {
          if (b.mode !== 'read-write' || b.status === 'released' || b.status === 'prepared' || !getLeaseRecord(b.canonicalRoot)) continue
          const proof = b.status === 'held-orphan' ? humanProof(b.owner, b.lease.epoch) : undefined
          releaseWorkspace(db, b.id, { owner: b.owner, epoch: b.lease.epoch, ...(proof ? { stopProof: proof } : {}) })
        }
      } catch { /* 测试清理尽力而为；下面 resetLeases 仍会清掉本进程签发的锁 */ }
      resetLeases()
      try { db.close() } catch { /* */ }
      repo.cleanup()
    },
  }
}

test('UX 人工恢复：无确认 / 无 actor / 无 evidenceRef 一律拒绝，绑定与磁盘锁逐字段不变', () => {
  const fx = fixture('wb-ux-orphan-refuse-')
  try {
    const before = getWorkspaceBinding(fx.db, fx.admitted.id)
    const beforeLock = lockInfo(fx.tree)
    assert.equal(before.status, 'held-orphan')
    assert.equal(before.verified, false)
    assert.equal(before.unresolved, true)
    assert.ok(beforeLock, 'held-orphan 必须保留真实磁盘锁')
    const cases = [
      [{}, 'HUMAN_CONFIRMATION_REQUIRED', '空输入'],
      [{ confirmed: false, actor: 'alice', evidenceRef: 'ticket-1' }, 'HUMAN_CONFIRMATION_REQUIRED', 'confirmed=false'],
      [{ confirmed: 1, actor: 'alice', evidenceRef: 'ticket-1' }, 'HUMAN_CONFIRMATION_REQUIRED', 'confirmed 必须严格为 true（数字 1）'],
      [{ confirmed: 'true', actor: 'alice', evidenceRef: 'ticket-1' }, 'HUMAN_CONFIRMATION_REQUIRED', 'confirmed 必须严格为 true（字符串）'],
      [{ confirmed: true, evidenceRef: 'ticket-1' }, 'ACTOR_REQUIRED', '缺 actor'],
      [{ confirmed: true, actor: '   ', evidenceRef: 'ticket-1' }, 'ACTOR_REQUIRED', 'actor 全空白'],
      [{ confirmed: true, actor: 42, evidenceRef: 'ticket-1' }, 'ACTOR_REQUIRED', 'actor 非字符串'],
      [{ confirmed: true, actor: 'alice' }, 'EVIDENCE_REF_REQUIRED', '缺 evidenceRef 且无 note'],
      [{ confirmed: true, actor: 'alice', evidenceRef: '   ' }, 'EVIDENCE_REF_REQUIRED', 'evidenceRef 全空白'],
      [{ confirmed: true, actor: 'alice', evidenceRef: null }, 'EVIDENCE_REF_REQUIRED', 'evidenceRef=null'],
      [null, 'HUMAN_CONFIRMATION_REQUIRED', 'input=null'],
      ['confirmed', 'HUMAN_CONFIRMATION_REQUIRED', 'input 非对象'],
    ]
    for (const [input, reason, label] of cases) {
      const res = recoverHeldOrphanWorkspace(fx.db, fx.admitted.id, input)
      assert.equal(res.ok, false, label)
      assert.equal(res.status, 'held-orphan', label)
      assert.equal(res.reason, reason, label)
      assert.equal(res.binding.status, 'held-orphan', label)
      assert.deepEqual(getWorkspaceBinding(fx.db, fx.admitted.id), before, label + '：拒绝后持久绑定必须逐字段不变')
      assert.deepEqual(lockInfo(fx.tree), beforeLock, label + '：拒绝后磁盘锁（含 token/过期时间）必须原样保留')
    }
    assert.equal(dbEvents(fx.db, 'workspace/released').length, 0, '拒绝不得产生 released 事件')
    assert.equal(dbEvents(fx.db, 'workspace/orphan-recovered').length, 0, '拒绝不得产生恢复事件')
    assert.equal(inspectWorkspaceLock(fx.tree).present, true)
    assert.equal(inspectWorkspaceLock(fx.tree).owner, fx.admitted.owner)
    assert.equal(inspectWorkspaceLock(fx.tree).epoch, fx.admitted.lease.epoch)
  } finally { fx.cleanup() }
})

test('UX 人工恢复：releaseWorkspace 对 held-orphan 强制校验 human-confirmed stopProof；错误 owner/epoch/证据/种类都拒绝，合法证明才释放', () => {
  const fx = fixture('wb-ux-orphan-proof-')
  try {
    const before = getWorkspaceBinding(fx.db, fx.admitted.id)
    const beforeLock = lockInfo(fx.tree)
    const owner = fx.admitted.owner
    const epoch = fx.admitted.lease.epoch
    const good = humanProof(owner, epoch, { evidenceRef: 'ticket://OPS-4242#comment-7', confirmedBy: 'human:alice' })
    const attempts = [
      ['缺失 stopProof（仅原 owner+epoch 回执）', { owner, epoch }, 'STOP_PROOF_REQUIRED'],
      ['空输入（无回执也无 stopProof）', {}, 'STOP_PROOF_REQUIRED'],
      ['stopProof=null', { owner, epoch, stopProof: null }, 'STOP_PROOF_REQUIRED'],
      ['stopProof 非对象', { owner, epoch, stopProof: 'human-confirmed' }, 'STOP_PROOF_REQUIRED'],
      ['仅 host-stopped 证明（不得冒充人工确认）', { owner, epoch, stopProof: { ...good, kind: 'host-stopped', hostState: 'stopped' } }, 'HUMAN_CONFIRMATION_REQUIRED'],
      ['仅 process-exited 证明（不得冒充人工确认）', { owner, epoch, stopProof: { ...good, kind: 'process-exited', exited: true } }, 'HUMAN_CONFIRMATION_REQUIRED'],
      ['未知 proof.kind', { owner, epoch, stopProof: { ...good, kind: 'ttl-expired' } }, 'STOP_PROOF_KIND_UNSUPPORTED'],
      ['证明 owner 错误', { owner, epoch, stopProof: { ...good, owner: 'run-someone-else' } }, 'STOP_PROOF_OWNER_MISMATCH'],
      ['证明 owner 缺失', { owner, epoch, stopProof: { ...good, owner: undefined } }, 'STOP_PROOF_OWNER_MISMATCH'],
      ['证明 epoch 错误', { owner, epoch, stopProof: { ...good, epoch: epoch + 1 } }, 'STOP_PROOF_EPOCH_MISMATCH'],
      ['证明 epoch 缺失', { owner, epoch, stopProof: { ...good, epoch: undefined } }, 'STOP_PROOF_EPOCH_MISMATCH'],
      ['证明缺 evidenceRef', { owner, epoch, stopProof: { ...good, evidenceRef: undefined } }, 'STOP_PROOF_EVIDENCE_REQUIRED'],
      ['证明 evidenceRef 全空白', { owner, epoch, stopProof: { ...good, evidenceRef: '   ' } }, 'STOP_PROOF_EVIDENCE_REQUIRED'],
      ['证明缺 confirmedBy', { owner, epoch, stopProof: { ...good, confirmedBy: undefined } }, 'STOP_PROOF_CONFIRMER_REQUIRED'],
      ['证明 confirmedBy 全空白', { owner, epoch, stopProof: { ...good, confirmedBy: '   ' } }, 'STOP_PROOF_CONFIRMER_REQUIRED'],
      ['证明 confirmedBy 非字符串', { owner, epoch, stopProof: { ...good, confirmedBy: 42 } }, 'STOP_PROOF_CONFIRMER_REQUIRED'],
      ['证明缺 observedAt', { owner, epoch, stopProof: { ...good, observedAt: undefined } }, 'STOP_PROOF_TIME_INVALID'],
      ['证明 observedAt 非法', { owner, epoch, stopProof: { ...good, observedAt: 'not-a-date' } }, 'STOP_PROOF_TIME_INVALID'],
      ['证明 observedAt 来自未来', { owner, epoch, stopProof: { ...good, observedAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() } }, 'STOP_PROOF_TIME_INVALID'],
      ['回执 owner 错误', { owner: 'run-attacker', epoch, stopProof: good }, 'LEASE_PROOF_MISMATCH'],
      ['回执 epoch 错误', { owner, epoch: epoch + 7, stopProof: good }, 'LEASE_PROOF_MISMATCH'],
      ['完全缺回执', { stopProof: good }, 'LEASE_PROOF_MISMATCH'],
      ['只传 proof 别名而不传 stopProof', { owner, epoch, proof: good }, 'STOP_PROOF_REQUIRED'],
    ]
    for (const [label, input, reason] of attempts) {
      const res = releaseWorkspace(fx.db, fx.admitted.id, input)
      assert.equal(res.ok, false, label)
      assert.equal(res.status, 'held-orphan', label)
      assert.equal(res.reason, reason, label)
      assert.equal(res.binding.status, 'held-orphan', label)
      assert.deepEqual(getWorkspaceBinding(fx.db, fx.admitted.id), before, label + '：拒绝后绑定必须原样')
      assert.deepEqual(lockInfo(fx.tree), beforeLock, label + '：拒绝后磁盘锁必须原样保留')
    }
    assert.equal(dbEvents(fx.db, 'workspace/released').length, 0)

    // 直接调用 releaseWorkspace：原 owner+epoch 回执 + 绑定当前锁的合法人工确认证明才成功。
    const released = releaseWorkspace(fx.db, fx.admitted.id, { owner, epoch, stopProof: good })
    assert.equal(released.ok, true)
    assert.equal(released.status, 'released')
    assert.equal(released.recoveredFrom, 'held-orphan')
    assert.deepEqual(released.stopProof, { kind: 'human-confirmed', owner, epoch, evidenceRef: 'ticket://OPS-4242#comment-7', confirmedBy: 'human:alice', observedAt: good.observedAt })
    assert.equal(getWorkspaceBinding(fx.db, fx.admitted.id).status, 'released')
    assert.equal(getLeaseRecord(fx.tree), undefined, '成功释放后磁盘锁必须真的移除')
    const events = dbEvents(fx.db, 'workspace/released', fx.admitted.id)
    assert.equal(events.length, 1)
    assert.deepEqual(events[0].payload.stopProof, released.stopProof)
    assert.equal(events[0].payload.recoveredFrom, 'held-orphan')
    assert.equal(events[0].payload.manualChangesPreserved, true)
    assert.equal(events[0].payload.autoCleaned, false)
    assert.equal(existsSync(join(fx.tree, 'README.md')), true, '释放租约不删除工作树')
  } finally { fx.cleanup() }
})

test('UX 人工恢复：正确人工确认释放成功，绑定 released、磁盘锁移除，未提交/已暂存/未跟踪文件原样保留，审计事件可查', () => {
  const fx = fixture('wb-ux-orphan-recover-')
  try {
    const own = getWorkspaceBinding(fx.db, fx.admitted.id)
    const lockBefore = lockInfo(fx.tree)
    assert.ok(lockBefore)
    // 在受管工作树中制造三种人工改动：已修改的跟踪文件、已暂存的新文件、未跟踪文件。
    const readmeOriginal = readFileSync(join(fx.tree, 'README.md'), 'utf8')
    const readmeEdited = readmeOriginal + '\n人工修改，尚未提交，必须保留\n'
    writeFileSync(join(fx.tree, 'README.md'), readmeEdited, 'utf8')
    mkdirSync(join(fx.tree, 'src'), { recursive: true })
    mkdirSync(join(fx.tree, 'notes'), { recursive: true })
    writeFileSync(join(fx.tree, 'src', 'staged-keep.js'), 'export const staged = "human staged content"\n', 'utf8')
    fx.repo.git(['add', '--', 'src/staged-keep.js'], { cwd: fx.tree })
    writeFileSync(join(fx.tree, 'src', 'untracked-keep.js'), 'export const untracked = 1\n', 'utf8')
    writeFileSync(join(fx.tree, 'notes', 'handover.txt'), '人工备注：保留这些未提交/未跟踪文件\n', 'utf8')
    const headBefore = headOf(fx.tree)
    const statusBefore = fx.repo.git(['status', '--porcelain'], { cwd: fx.tree })
    const stagedBefore = fx.repo.git(['diff', '--cached', '--name-only'], { cwd: fx.tree })
    assert.match(statusBefore, /README\.md/)
    assert.match(statusBefore, /A  src\/staged-keep\.js/)
    assert.match(statusBefore, /src\/untracked-keep\.js/)
    assert.match(statusBefore, /notes\//, '未跟踪的 notes 目录整体出现在 porcelain 输出中')

    const actor = 'human:张工'
    const evidenceRef = 'ticket://OPS-4242#comment-7'
    const note = '已电话/当面确认旧写者进程停止；保留全部未提交修改'
    // 调用方伪造的 stopProof/owner 必须被忽略：服务端只用持久绑定的 owner+epoch 构造证明。
    const result = recoverHeldOrphanWorkspace(fx.db, fx.admitted.id, {
      confirmed: true, actor, evidenceRef, note,
      stopProof: { kind: 'host-stopped', owner: 'attacker', epoch: 999, evidenceRef: 'forged', confirmedBy: 'nobody', observedAt: new Date().toISOString() },
      owner: 'attacker', epoch: 999,
    })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'released')
    assert.equal(result.recoveredFrom, 'held-orphan')
    assert.equal(result.owner, fx.admitted.owner)
    assert.equal(result.epoch, fx.admitted.lease.epoch)
    assert.equal(result.stopProof.kind, 'human-confirmed')
    assert.equal(result.stopProof.owner, fx.admitted.owner, '证明 owner 必须取自绑定而非调用方输入')
    assert.equal(result.stopProof.epoch, fx.admitted.lease.epoch, '证明 epoch 必须取自绑定当前锁代次')
    assert.equal(result.stopProof.evidenceRef, evidenceRef)
    assert.equal(result.stopProof.confirmedBy, actor)
    assert.ok(Number.isFinite(Date.parse(result.stopProof.observedAt)), 'observedAt 必须是服务端合法时间')
    assert.ok(Math.abs(Date.parse(result.stopProof.observedAt) - Date.now()) < 60 * 1000)
    assert.deepEqual(Object.keys(result.stopProof).sort(), ['confirmedBy', 'epoch', 'evidenceRef', 'kind', 'observedAt', 'owner'])

    const after = getWorkspaceBinding(fx.db, fx.admitted.id)
    assert.equal(after.status, 'released')
    assert.equal(after.verified, true)
    assert.equal(after.unresolved, false)
    assert.equal(after.orphanReason, ORPHAN_REASON)
    assert.equal(after.owner, fx.admitted.owner)
    assert.equal(after.lease.epoch, fx.admitted.lease.epoch)
    assert.deepEqual(after.orphanRecovery, { ...result.stopProof, releasedAt: after.releasedAt })
    assert.equal(after.releasedAt, after.leaseReleasedAt)
    assert.deepEqual(result.binding, after)
    assert.deepEqual(result.orphanRecovery, after.orphanRecovery)
    assert.equal(getLeaseRecord(fx.tree), undefined, '释放后磁盘锁必须真的消失')
    assert.equal(inspectWorkspaceLock(fx.tree).present, false)

    // 工作树与人工改动原样保留：不 stage/commit/clean/delete/reset。
    assert.equal(existsSync(fx.tree), true)
    assert.equal(readFileSync(join(fx.tree, 'README.md'), 'utf8'), readmeEdited)
    assert.equal(readFileSync(join(fx.tree, 'src', 'staged-keep.js'), 'utf8'), 'export const staged = "human staged content"\n')
    assert.equal(readFileSync(join(fx.tree, 'src', 'untracked-keep.js'), 'utf8'), 'export const untracked = 1\n')
    assert.equal(readFileSync(join(fx.tree, 'notes', 'handover.txt'), 'utf8'), '人工备注：保留这些未提交/未跟踪文件\n')
    assert.equal(headOf(fx.tree), headBefore, '不得产生新提交或移动 HEAD')
    assert.equal(fx.repo.git(['status', '--porcelain'], { cwd: fx.tree }), statusBefore, '索引/暂存/未跟踪状态必须逐行一致')
    assert.equal(fx.repo.git(['diff', '--cached', '--name-only'], { cwd: fx.tree }), stagedBefore, '已暂存内容不得被提交或撤下')
    assert.equal(fx.repo.git(['rev-parse', 'HEAD'], { cwd: fx.tree }).trim(), headBefore)

    // 审计事件：workspace/released 带 proof 摘要；另有 workspace/orphan-recovered 记录人工恢复上下文。
    const releasedEvents = dbEvents(fx.db, 'workspace/released', fx.admitted.id)
    assert.equal(releasedEvents.length, 1)
    const releasedEvent = releasedEvents[0]
    assert.equal(releasedEvent.payload.status, 'released')
    assert.equal(releasedEvent.payload.owner, fx.admitted.owner)
    assert.equal(releasedEvent.payload.epoch, fx.admitted.lease.epoch)
    assert.equal(releasedEvent.payload.recoveredFrom, 'held-orphan')
    assert.equal(releasedEvent.payload.manualChangesPreserved, true)
    assert.equal(releasedEvent.payload.autoCleaned, false)
    assert.deepEqual(releasedEvent.payload.stopProof, result.stopProof)
    const recoveredEvents = dbEvents(fx.db, 'workspace/orphan-recovered', fx.admitted.id)
    assert.equal(recoveredEvents.length, 1)
    const recovered = recoveredEvents[0].payload
    assert.equal(recovered.status, 'released')
    assert.equal(recovered.previousStatus, 'held-orphan')
    assert.equal(recovered.actor, actor)
    assert.equal(recovered.confirmedBy, actor)
    assert.equal(recovered.evidenceRef, evidenceRef)
    assert.equal(recovered.note, note)
    assert.equal(recovered.orphanReason, ORPHAN_REASON)
    assert.equal(recovered.orphanedAt, own.orphanedAt)
    assert.deepEqual(recovered.stopProof, result.stopProof)
    assert.equal(recovered.worktreePreserved, true)
    assert.equal(recovered.autoStaged, false)
    assert.equal(recovered.autoCommitted, false)
    assert.equal(recovered.autoCleaned, false)

    // 再次人工恢复：绑定已不是 held-orphan，拒绝且不产生新事件/锁。
    const again = recoverHeldOrphanWorkspace(fx.db, fx.admitted.id, { confirmed: true, actor, evidenceRef })
    assert.equal(again.ok, false)
    assert.equal(again.status, 'released')
    assert.equal(again.reason, 'NOT_HELD_ORPHAN')
    assert.equal(getLeaseRecord(fx.tree), undefined)
    assert.equal(dbEvents(fx.db, 'workspace/released', fx.admitted.id).length, 1)
    assert.equal(dbEvents(fx.db, 'workspace/orphan-recovered', fx.admitted.id).length, 1)
  } finally { fx.cleanup() }
})

test('UX 人工恢复：held-orphan 未解除前新写者准入仍失败；只有人工确认释放后新写者才能取得新 epoch 锁', () => {
  const fx = fixture('wb-ux-orphan-block-')
  try {
    const heldBefore = getWorkspaceBinding(fx.db, fx.admitted.id)
    const lockBefore = lockInfo(fx.tree)
    assert.equal(heldBefore.status, 'held-orphan')
    assert.ok(lockBefore)
    const verified = verifyWorkspace(fx.db, fx.admitted.id, { phase: 'ux-verify-orphan' })
    assert.equal(verified.ok, false)
    assert.equal(verified.status, 'held-orphan')
    assert.ok(verified.reasons.includes('ORPHANED_RELEASE_REQUIRES_RECONCILIATION'))

    const tryAdmit = (owner) => {
      try {
        return { admitted: admitWorkspace(fx.db, { projectId: fx.db.projectId, unitId: 'u-new-' + owner, directionId: 'd-new-' + owner, worktreePath: fx.tree, grantedPaths: ['src/**', 'README.md'], owner, runId: owner, ttlMs: 60000 }) }
      } catch (error) { return { error } }
    }
    // 未解除：新写者准入必须失败，原 held-orphan 绑定与磁盘锁都不动。
    const blocked = tryAdmit('run-new')
    assert.ok(blocked.error, 'held-orphan 未解除前新写者不得准入')
    assert.ok(['LEASE_HELD', 'WORKSPACE_UNCONFIRMED', 'WORKSPACE_DIRTY_REQUIRES_HUMAN'].includes(blocked.error.code), '实际错误码：' + String(blocked.error.code))
    assert.deepEqual(lockInfo(fx.tree), lockBefore, '失败的准入不得改动原锁')
    assert.deepEqual(getWorkspaceBinding(fx.db, fx.admitted.id), heldBefore, '失败的准入不得改动 held-orphan 绑定')
    assert.equal(listWorkspaceBindings(fx.db, { status: 'confirmed' }).some((b) => b.canonicalRoot.toLowerCase() === fx.tree.toLowerCase()), false, '不得留下已确认的新绑定')

    // 试图绕过确认仍失败，锁仍在。
    const refused = recoverHeldOrphanWorkspace(fx.db, fx.admitted.id, { confirmed: false, actor: 'run-new-operator', evidenceRef: 'ticket-1' })
    assert.equal(refused.ok, false)
    assert.deepEqual(lockInfo(fx.tree), lockBefore)
    const stillBlocked = tryAdmit('run-new-2')
    assert.ok(stillBlocked.error, '拒绝后新写者仍不得准入')
    assert.deepEqual(lockInfo(fx.tree), lockBefore)

    // 人工确认释放后磁盘锁移除，新写者才能在同一树上取得更高 epoch 的新锁。
    const released = recoverHeldOrphanWorkspace(fx.db, fx.admitted.id, { confirmed: true, actor: 'human:ops', evidenceRef: 'ticket://OPS-4242#comment-7' })
    assert.equal(released.ok, true)
    assert.equal(getLeaseRecord(fx.tree), undefined)
    const next = tryAdmit('run-new-3')
    assert.equal(next.error, undefined, next.error && String(next.error.message || next.error))
    assert.equal(next.admitted.status, 'confirmed')
    assert.equal(next.admitted.owner, 'run-new-3')
    assert.ok(next.admitted.lease.epoch > fx.admitted.lease.epoch, '恢复释放后新写者获得更高 epoch，旧 receipt 不能复用')
    const newLock = getLeaseRecord(fx.tree)
    assert.equal(newLock.owner, 'run-new-3')
    assert.equal(newLock.epoch, next.admitted.lease.epoch)
    assert.equal(getWorkspaceBinding(fx.db, fx.admitted.id).status, 'released', '旧绑定保持 released')
    // 旧绑定的 owner+epoch 不能释放新写者的锁，也不得把新锁误报为已释放。
    const oldRelease = releaseWorkspace(fx.db, fx.admitted.id, { owner: fx.admitted.owner, epoch: fx.admitted.lease.epoch })
    assert.equal(oldRelease.ok, false)
    assert.equal(oldRelease.reason, 'not-holder')
    assert.equal(getLeaseRecord(fx.tree).owner, 'run-new-3', '旧回执不得影响新写者的锁')
    assert.equal(getLeaseRecord(fx.tree).epoch, next.admitted.lease.epoch)
  } finally { fx.cleanup() }
})

test('UX 人工恢复：只给 note 时服务端生成 evidenceRef；普通 confirmed 绑定收工释放不要求 stopProof 且不受影响', () => {
  // 1) note-only：服务端生成可追溯 evidenceRef，证明仍明确是人工确认。
  const held = fixture('wb-ux-orphan-note-')
  try {
    const actor = 'human:李工'
    const note = '工单之外的电话确认：旧写者进程已由值班人员停止'
    const res = recoverHeldOrphanWorkspace(held.db, held.admitted.id, { confirmed: true, actor, note })
    assert.equal(res.ok, true)
    assert.equal(res.status, 'released')
    assert.match(res.stopProof.evidenceRef, /^human-note:[0-9a-f]{24}$/)
    assert.equal(res.stopProof.kind, 'human-confirmed')
    assert.equal(res.stopProof.confirmedBy, actor)
    assert.equal(res.stopProof.owner, held.admitted.owner)
    assert.equal(res.stopProof.epoch, held.admitted.lease.epoch)
    const event = dbEvents(held.db, 'workspace/released', held.admitted.id)[0]
    assert.equal(event.payload.stopProof.evidenceRef, res.stopProof.evidenceRef)
    assert.equal(event.payload.recoveredFrom, 'held-orphan')
    const audit = dbEvents(held.db, 'workspace/orphan-recovered', held.admitted.id)[0].payload
    assert.equal(audit.note, note)
    assert.equal(audit.evidenceRef, res.stopProof.evidenceRef)
    assert.equal(getLeaseRecord(held.tree), undefined)
  } finally { held.cleanup() }

  // 2) 普通 confirmed 绑定：人工恢复入口拒绝；不带 proof 的正常收工释放保持原行为。
  const normal = fixture('wb-ux-normal-release-', { hold: false })
  try {
    const before = getWorkspaceBinding(normal.db, normal.admitted.id)
    assert.equal(before.status, 'confirmed')
    const notOrphan = recoverHeldOrphanWorkspace(normal.db, normal.admitted.id, { confirmed: true, actor: 'human:ops', evidenceRef: 'ticket-1' })
    assert.equal(notOrphan.ok, false)
    assert.equal(notOrphan.status, 'confirmed')
    assert.equal(notOrphan.reason, 'NOT_HELD_ORPHAN')
    assert.deepEqual(getWorkspaceBinding(normal.db, normal.admitted.id), before, '非 held-orphan 拒绝不得改变绑定')
    assert.ok(getLeaseRecord(normal.tree), '非 held-orphan 拒绝不得释放磁盘锁')
    assert.equal(dbEvents(normal.db, 'workspace/orphan-recovered').length, 0)

    const released = releaseWorkspace(normal.db, normal.admitted.id, { owner: normal.admitted.owner, epoch: normal.admitted.lease.epoch })
    assert.equal(released.ok, true, '普通 confirmed 绑定收工释放仍不要求 stopProof')
    assert.equal(released.status, 'released')
    assert.equal(released.stopProof, undefined)
    assert.equal(released.recoveredFrom, undefined)
    const after = getWorkspaceBinding(normal.db, normal.admitted.id)
    assert.equal(after.status, 'released')
    assert.equal(after.orphanRecovery, undefined)
    assert.equal(getLeaseRecord(normal.tree), undefined)
    const events = dbEvents(normal.db, 'workspace/released', normal.admitted.id)
    assert.equal(events.length, 1)
    assert.equal(events[0].payload.stopProof, undefined)
    assert.equal(events[0].payload.recoveredFrom, undefined)
    assert.equal(dbEvents(normal.db, 'workspace/orphan-recovered').length, 0)
    const again = recoverHeldOrphanWorkspace(normal.db, normal.admitted.id, { confirmed: true, actor: 'human:ops', evidenceRef: 'ticket-1' })
    assert.equal(again.ok, false)
    assert.equal(again.status, 'released')
    assert.equal(again.reason, 'NOT_HELD_ORPHAN')
  } finally { normal.cleanup() }
})
