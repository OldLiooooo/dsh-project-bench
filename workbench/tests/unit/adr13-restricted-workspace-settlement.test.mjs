// T32/R16: restricted-worker session end must settle its *workspace* lease, not just the slice lease.
// A clean end releases with the persisted owner+epoch; HOST_RESTART is ambiguous (old process could
// still be alive) so it becomes held-orphan with the disk lock kept. Other sessions are unchanged.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import {
  admitWorkspace, getWorkspaceBinding, getWorkspaceBinding as readBinding, markWorkspaceOrphanHeld,
  releaseWorkspace, settleWorkspaceForEndedSession, verifyWorkspace,
} from '../../application/workspace-admission.js'
import { getLeaseRecord, resetLeases } from '../../workspaces/lease.js'
import { createDispatchGitRepo } from '../fixtures/dispatch-git-sandbox.mjs'

// held-orphan 释放必须带人工确认证明；普通 confirmed/drifted 收工释放不要求 proof（会忽略它）。
function humanProof(owner, epoch, overrides = {}) {
  return { kind: 'human-confirmed', owner, epoch, evidenceRef: 'test-evidence://adr13-settlement', confirmedBy: 'test:human-operator', observedAt: new Date().toISOString(), ...overrides }
}

function dbEvents(db, kind, subjectId) {
  return db.listEvents({ kinds: [kind], ...(subjectId ? { subjectId } : {}), limit: 200 })
}

function fixture(prefix, policy = 'on-session-end') {
  const repo = createDispatchGitRepo(prefix)
  const projectRoot = join(repo.base, 'project')
  mkdirSync(projectRoot, { recursive: true })
  const db = new ProjectDb(join(projectRoot, '.project', 'project.db'), { projectId: 'p-' + randomUUID().slice(0, 6), projectName: prefix, root: projectRoot })
  const slice = store.createSlice(db, { type: 'workitem', key: 'r16', title: 'R16 workspace settlement' })
  const admitted = admitWorkspace(db, { projectId: db.projectId, unitId: 'u-r16', directionId: 'd-r16', repoRoot: repo.root, grantedPaths: ['src/**'], owner: 'run-r16', runId: 'run-r16', ttlMs: 60000 })
  assert.equal(admitted.status, 'confirmed')
  const dshSessionId = 'dsh-r16-' + randomUUID().slice(0, 8)
  const context = { workspaceId: admitted.id, runId: 'run-r16', workspace: { id: admitted.id, canonicalRoot: admitted.canonicalRoot }, worktree: admitted.canonicalRoot }
  if (policy) context.workspaceReleasePolicy = policy
  const row = store.createSession(db, { name: '码农-' + slice.key + '-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId, context })
  return {
    repo, db, admitted, row,
    cleanup() {
      try {
        if (getLeaseRecord(admitted.canonicalRoot)) releaseWorkspace(db, admitted.id, { owner: admitted.owner, epoch: admitted.lease.epoch, stopProof: humanProof(admitted.owner, admitted.lease.epoch, { evidenceRef: 'test-evidence://adr13-settlement-cleanup' }) })
      } catch { /* */ }
      resetLeases(); try { db.close() } catch { /* */ }; repo.cleanup()
    },
  }
}

test('T32/R16 受限任务干净收工：会话终态提交后自动释放 workspace 锁，绑定 released，重复 endSession 幂等', () => {
  const fx = fixture('wb-adr13-r16-clean-')
  try {
    assert.ok(getLeaseRecord(fx.admitted.canonicalRoot), '收工前必须有真实磁盘锁')
    const ended = store.endSession(fx.db, { id: fx.row.id, status: 'done' })
    assert.equal(ended.status, 'done')
    assert.ok(ended.workspaceSettlement && ended.workspaceSettlement.ok === true)
    assert.equal(ended.workspaceSettlement.status, 'released')
    assert.equal(ended.workspaceSettlement.previousStatus, 'confirmed')
    assert.equal(readBinding(fx.db, fx.admitted.id).status, 'released')
    assert.equal(getLeaseRecord(fx.admitted.canonicalRoot), undefined, '释放后磁盘锁必须真的消失')
    const again = store.endSession(fx.db, { id: fx.row.id, status: 'done' })
    assert.equal(again.workspaceSettlement.ok, true)
    assert.equal(again.workspaceSettlement.alreadyReleased, true, '幂等重放不得假装再次释放或改变代次')
  } finally { fx.cleanup() }
})

test('T32/R16 受限任务非正常中断（session disposed）也释放工作树；普通未 opt-in 会话保持原状', () => {
  const restricted = fixture('wb-adr13-r16-interrupted-')
  try {
    const ended = store.endSession(restricted.db, { id: restricted.row.id, status: 'interrupted', failureCode: 'INTERRUPTED', failureDetail: 'host disposed task' })
    assert.equal(ended.workspaceSettlement.ok, true)
    assert.equal(ended.workspaceSettlement.status, 'released')
    assert.equal(getWorkspaceBinding(restricted.db, restricted.admitted.id).status, 'released')
    assert.equal(getLeaseRecord(restricted.admitted.canonicalRoot), undefined)
  } finally { restricted.cleanup() }

  const ordinary = fixture('wb-adr13-r16-policy-off-', null)
  try {
    const ended = store.endSession(ordinary.db, { id: ordinary.row.id, status: 'done' })
    assert.equal(Object.prototype.hasOwnProperty.call(ended, 'workspaceSettlement'), false, '未显式启用策略的普通任务不被本次改动改变')
    assert.equal(getWorkspaceBinding(ordinary.db, ordinary.admitted.id).status, 'confirmed')
    assert.ok(getLeaseRecord(ordinary.admitted.canonicalRoot), '普通任务旧行为保持：锁仍由原生命周期管理')
  } finally { ordinary.cleanup() }
})

test('T32/R16 HOST_RESTART 不能证明旧写者已停：不自动释放锁，改为 held-orphan/resolved=false；新写者被拒，只有带人工确认证明的原 owner+epoch 显式释放才可清理', () => {
  const fx = fixture('wb-adr13-r16-restart-')
  try {
    const ended = store.endSession(fx.db, { id: fx.row.id, status: 'interrupted', failureCode: 'HOST_RESTART', failureDetail: '重启对账：本进程无 live agent；不证明另一进程已停写' })
    assert.equal(ended.workspaceSettlement.ok, true)
    assert.equal(ended.workspaceSettlement.orphanTransition, true)
    assert.equal(ended.workspaceSettlement.status, 'held-orphan')
    const held = getWorkspaceBinding(fx.db, fx.admitted.id)
    assert.equal(held.status, 'held-orphan')
    assert.equal(held.verified, false)
    assert.equal(held.unresolved, true)
    assert.equal(held.orphanReason, 'HOST_RESTART_SESSION_NOT_LIVE_IN_THIS_PROCESS')
    assert.ok(getLeaseRecord(fx.admitted.canonicalRoot), '不自动释放：仍保留原磁盘锁待人工/显式核对')
    const verified = verifyWorkspace(fx.db, fx.admitted.id, { phase: 'r16-after-restart' })
    assert.equal(verified.ok, false)
    assert.equal(verified.status, 'held-orphan')
    assert.ok(verified.reasons.includes('ORPHANED_RELEASE_REQUIRES_RECONCILIATION'))
    // 新写者尝试自动准入同一树：旧锁仍持有，必须失败且不得把 held-orphan 当已释放。
    assert.throws(() => admitWorkspace(fx.db, { projectId: fx.db.projectId, unitId: 'u-r16b', directionId: 'd-r16b', worktreePath: fx.admitted.canonicalRoot, grantedPaths: ['src/**'], owner: 'run-new', runId: 'run-new', ttlMs: 60000 }),
      (error) => error && ['WORKSPACE_UNCONFIRMED', 'LEASE_HELD', 'WORKSPACE_DIRTY_REQUIRES_HUMAN'].includes(error.code))
    assert.equal(getWorkspaceBinding(fx.db, fx.admitted.id).status, 'held-orphan')
    const epoch = fx.admitted.lease.epoch
    // 仅凭原 owner+epoch 回执（无 stopProof）不足以释放 held-orphan：锁与绑定必须原样保留。
    const missingProof = releaseWorkspace(fx.db, fx.admitted.id, { owner: 'run-r16', epoch })
    assert.equal(missingProof.ok, false, '缺失 stopProof 不得释放 held-orphan')
    assert.equal(missingProof.status, 'held-orphan')
    assert.equal(missingProof.reason, 'STOP_PROOF_REQUIRED')
    assert.equal(getWorkspaceBinding(fx.db, fx.admitted.id).status, 'held-orphan')
    assert.ok(getLeaseRecord(fx.admitted.canonicalRoot), '缺失 stopProof 时磁盘锁必须仍在')
    assert.equal(dbEvents(fx.db, 'workspace/released').length, 0)
    const wrongEpoch = releaseWorkspace(fx.db, fx.admitted.id, { owner: 'run-r16', epoch: epoch + 99, stopProof: humanProof('run-r16', epoch) })
    assert.equal(wrongEpoch.ok, false, '错代次回执不得释放')
    assert.equal(wrongEpoch.status, 'held-orphan')
    assert.equal(getWorkspaceBinding(fx.db, fx.admitted.id).status, 'held-orphan')
    assert.ok(getLeaseRecord(fx.admitted.canonicalRoot))
    const wrongProof = releaseWorkspace(fx.db, fx.admitted.id, { owner: 'run-r16', epoch, stopProof: humanProof('run-r16', epoch + 99) })
    assert.equal(wrongProof.ok, false, '证明的 epoch 必须匹配当前锁')
    assert.equal(wrongProof.status, 'held-orphan')
    assert.equal(wrongProof.reason, 'STOP_PROOF_EPOCH_MISMATCH')
    assert.ok(getLeaseRecord(fx.admitted.canonicalRoot))
    const released = releaseWorkspace(fx.db, fx.admitted.id, { owner: 'run-r16', epoch, stopProof: humanProof('run-r16', epoch) })
    assert.equal(released.ok, true, '原 owner+epoch 回执 + 合法 human-confirmed 证明才可清理孤儿占用')
    assert.equal(getWorkspaceBinding(fx.db, fx.admitted.id).status, 'released')
    assert.equal(getLeaseRecord(fx.admitted.canonicalRoot), undefined)
    assert.equal(released.stopProof.kind, 'human-confirmed')
    assert.equal(released.stopProof.owner, 'run-r16')
    assert.equal(released.stopProof.epoch, epoch)
    const releasedEvents = dbEvents(fx.db, 'workspace/released')
    assert.equal(releasedEvents.length, 1)
    assert.equal(releasedEvents[0].payload.stopProof.evidenceRef, 'test-evidence://adr13-settlement')
    assert.equal(releasedEvents[0].payload.stopProof.confirmedBy, 'test:human-operator')
  } finally { fx.cleanup() }
})

test('T32/R16/P2 外部猜测 HEARTBEAT_TIMEOUT/SUPERSEDED_UNREACHABLE 不等于旧写已停：不得自动释放受限 workspace', () => {
  for (const failureCode of ['HEARTBEAT_TIMEOUT', 'SUPERSEDED_UNREACHABLE']) {
    const fx = fixture('wb-adr13-r16-unproven-')
    try {
      const ended = store.endSession(fx.db, { id: fx.row.id, status: 'interrupted', failureCode, failureDetail: 'scheduler live-check guess, no writer stop proof' })
      assert.equal(ended.workspaceSettlement.ok, true)
      assert.equal(ended.workspaceSettlement.orphanTransition, true, failureCode + ' 不能走直接释放')
      assert.equal(ended.workspaceSettlement.status, 'held-orphan')
      const held = getWorkspaceBinding(fx.db, fx.admitted.id)
      assert.equal(held.status, 'held-orphan'); assert.equal(held.verified, false); assert.equal(held.unresolved, true)
      assert.equal(held.orphanReason, 'WRITER_STOP_UNCONFIRMED:' + failureCode)
      assert.ok(getLeaseRecord(fx.admitted.canonicalRoot), '必须保留原磁盘锁，避免旧写未停时新写者拿到同一棵树')
    } finally { fx.cleanup() }
  }
})

test('T32/R16/P2 session_finish_task 显式自停证明（含 failed 状态）可释放；同码无证明保持 held-orphan', () => {
  for (const confirmed of [false, true]) {
    const fx = fixture('wb-adr13-r16-selfstop-')
    try {
      const ended = store.endSession(fx.db, { id: fx.row.id, status: 'failed', failureCode: 'TASK_REPORTED_FAILED', failureDetail: 'worker reported failure', ...(confirmed ? { writerStopConfirmed: true } : {}) })
      assert.equal(ended.workspaceSettlement.ok, true)
      if (confirmed) {
        assert.equal(ended.workspaceSettlement.status, 'released')
        assert.equal(getLeaseRecord(fx.admitted.canonicalRoot), undefined)
      } else {
        assert.equal(ended.workspaceSettlement.status, 'held-orphan', '仅凭失败码不能证明旧写已停')
        assert.ok(getLeaseRecord(fx.admitted.canonicalRoot))
      }
    } finally { fx.cleanup() }
  }
})

test('T32/R16 runId 不匹配的上下文不得借受限策略释放别的 Run 的工作树', () => {
  const fx = fixture('wb-adr13-r16-mismatch-')
  try {
    const wrong = { ...fx.row, status: 'done', context: { ...fx.row.context, runId: 'run-someone-else' } }
    const settlement = settleWorkspaceForEndedSession(fx.db, wrong, { failureCode: undefined })
    assert.equal(settlement.ok, false)
    assert.equal(settlement.reason, 'WORKSPACE_RUN_MISMATCH')
    assert.equal(getWorkspaceBinding(fx.db, fx.admitted.id).status, 'confirmed')
    assert.ok(getLeaseRecord(fx.admitted.canonicalRoot))
  } finally { fx.cleanup() }
})
