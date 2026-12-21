// ADR-0009 集成缺口回归：对账读真实 deliveries、写入租约、决策到期/去重、投影游标。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { getProjectionCursor } from '../../storage/events.js'
import { makeDecision } from '../../domain/decision.js'
import * as gitAdapter from '../../workspaces/git-adapter.js'
import * as lease from '../../workspaces/lease.js'
import { admitWorkspace, releaseWorkspace, getWorkspaceBinding } from '../../application/workspace-admission.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-integration-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'integration', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}

function makeWorktreeRepo(root) {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: repo })
  writeFileSync(join(repo, 'a.txt'), 'hello', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo })
  return repo
}

test('对账读取真实 deliveries 表：merged 缺 merge_sha → merged-missing-sha 并落 reconcile_anomalies', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    const at = new Date().toISOString()
    const insert = db.db.prepare('INSERT INTO deliveries(id, project_id, slice_id, branch, pr_ref, head_sha, merge_sha, state, opened_at) VALUES (?,?,?,?,?,?,?,?,?)')
    insert.run('deliv-bad', 'wp', 's-bad', 'feat/x', '!7', 'head-1', null, 'merged', at)
    insert.run('deliv-ok', 'wp', 's-ok', 'feat/y', '!8', 'head-2', 'abc1234', 'merged', at)
    db.appendEvent({ kind: 'test/seed' })

    const result = await plane.reconcile()
    const hits = result.anomalies.filter((a) => a.check === 'merged-missing-sha')
    assert.equal(hits.length, 1, '只有缺 merge_sha 的那条命中')
    assert.equal(hits[0].subject, 'deliv-bad')
    assert.equal(hits[0].evidence.deliveryId, 'deliv-bad')
    assert.equal(hits[0].evidence.prRef, '!7')

    const stored = plane.repos.anomalies.list('open').filter((a) => a.check === 'merged-missing-sha')
    assert.equal(stored.length, 1, '异常落库到 reconcile_anomalies')
    assert.equal(stored[0].subject, 'deliv-bad')
  } finally { cleanup() }
})

test('ADR13/T05 legacy dispatchTask 也须工作树准入：缺证明 WORKSPACE_UNCONFIRMED 零 Run；confirmed 绑定可正向创建 queued Run', () => {
  const { root, db, cleanup } = newDb()
  lease.resetLeases()
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'pay-bot', capabilities: [{ domain: 'payment', taskTypes: ['implement'], tools: ['*'], maxRisk: 'strict' }] })
    const unit = plane.createUnit({ title: '租约交付' })
    const repo = makeWorktreeRepo(root)
    const task = { projectId: 'wp', deliveryUnitId: unit.id, workItemId: 'wi-lease-1', taskType: 'implement', risk: 'standard', dshSessionId: 'dsh-wt-1', idempotencyKey: 'idem-legacy-1' }
    // 旧入口既不能靠无 worktree，也不能靠历史 unit.worktree 投影启动写 Run。
    assert.throws(() => plane.dispatchTask(task), (e) => e.code === 'WORKSPACE_UNCONFIRMED' && e.details.reason === 'WORKSPACE_ADMISSION_MISSING')
    assert.equal(plane.repos.assignments.listRuns().length, 0, '拒绝时零 Run')
    assert.throws(() => plane.dispatchTask({ ...task, workspaceId: 'ws-forged' }), (e) => e.code === 'WORKSPACE_UNCONFIRMED' && e.details.reason === 'WORKSPACE_BINDING_MISSING')
    assert.equal(plane.repos.assignments.listRuns().length, 0)
    // 合法正向：真实 Git 提交派生独立写树，持有跨进程租约，经同一 admission 复核后才允许旧同步入口建 Run。
    const admitted = admitWorkspace(db, { projectId: 'wp', unitId: unit.id, workItemId: 'wi-lease-1', directionId: 'wi-lease-1', repoRoot: repo, grantedPaths: ['a.txt'], owner: 'legacy-owner-1', runId: 'legacy-run-1' })
    assert.equal(admitted.status, 'confirmed'); assert.equal(admitted.mode, 'read-write')
    assert.notEqual(admitted.canonicalRoot.toLowerCase(), repo.toLowerCase(), '旧入口正向也不得写 PM 主树')
    assert.throws(() => plane.dispatchTask({ ...task, workspaceId: admitted.id, deliveryUnitId: 'du-other' }), (e) => e.code === 'WORKSPACE_UNCONFIRMED' && e.details.reason === 'WORKSPACE_UNIT_MISMATCH')
    const res = plane.dispatchTask({ ...task, workspaceId: admitted.id, worktree: { absolutePath: admitted.canonicalRoot } })
    assert.equal(res.run.status, 'queued')
    assert.equal(res.lease.owner, 'legacy-owner-1', '旧入口复用已确认物理租约的持有者，不另造 owner 争抢')
    assert.equal(res.lease.epoch, admitted.lease.epoch, '沿用准入代次，不越代')
    assert.equal(res.run.worktree.canonicalRoot.toLowerCase(), admitted.canonicalRoot.toLowerCase(), 'Run 记录绑定真实方向树')
    assert.equal(lease.getLeaseRecord(admitted.canonicalRoot).owner, 'legacy-owner-1', '物理锁仍由准入持有者持有一代')
    assert.equal(releaseWorkspace(db, admitted.id, admitted.receipt).ok, true)
    assert.equal(lease.getLeaseRecord(admitted.canonicalRoot), undefined)
    assert.equal(getWorkspaceBinding(db, admitted.id).status, 'released')
  } finally { lease.resetLeases(); cleanup() }
})

test('决策到期：abort→cancelled，none→expired，低风险 proceed-recommended 仅显式授权才 decided(policy-default)，未授权只过期；未到期/无 deadline 不动', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    const past = '2026-01-01T00:00:00.000Z'
    const future = '2099-01-01T00:00:00.000Z'
    const save = (d) => plane.repos.decisions.save(makeDecision({ projectId: 'wp', ...d }))
    save({ id: 'dec-abort', kind: 'risk', question: 'q-abort', deadline: past, defaultAction: 'abort' })
    save({ id: 'dec-none', kind: 'risk', question: 'q-none', deadline: past, defaultAction: 'none' })
    save({ id: 'dec-proceed', kind: 'risk', question: 'q-proceed', deadline: past, defaultAction: 'proceed-recommended', recommended: 'A', options: ['A', 'B'], defaultAuthorization: { by: 'owner', source: 'panel', at: '2026-01-01T00:00:00.000Z', reason: '低风险默认动作显式授权' } })
    save({ id: 'dec-unauth', kind: 'risk', question: 'q-unauth', deadline: past, defaultAction: 'proceed-recommended', recommended: 'A', options: ['A', 'B'] })
    save({ id: 'dec-future', kind: 'risk', question: 'q-future', deadline: future, defaultAction: 'abort' })
    save({ id: 'dec-nodeadline', kind: 'risk', question: 'q-nodeadline', defaultAction: 'abort' })

    const changed = plane.expireDecisions('2026-12-19T00:00:00.000Z')
    assert.equal(changed.length, 4)
    const byId = new Map(plane.repos.decisions.list().map((d) => [d.id, d]))
    assert.equal(byId.get('dec-abort').status, 'cancelled')
    assert.equal(byId.get('dec-none').status, 'expired')
    assert.equal(byId.get('dec-proceed').status, 'decided')
    assert.equal(byId.get('dec-proceed').answer, 'A')
    assert.equal(byId.get('dec-proceed').decidedBy, 'deadline-default')
    assert.equal(byId.get('dec-proceed').approvalSource, 'policy-default', '低风险默认动作不算人工批准')
    assert.equal(byId.get('dec-proceed').humanApproved, false)
    assert.equal(byId.get('dec-unauth').status, 'expired', '无显式授权的低风险默认值也不得自动采用')
    assert.equal(byId.get('dec-unauth').defaultBlocked, 'authorization-required')
    assert.equal(byId.get('dec-future').status, 'pending')
    assert.equal(byId.get('dec-nodeadline').status, 'pending')

    const events = db.listEvents({ kinds: ['control/decision-expired'], limit: 50 })
    assert.equal(events.length, 4, '每个到期决策落一条 control/decision-expired 事件')
    // 再次调用：无变化、不重复写事件
    assert.equal(plane.expireDecisions('2026-12-19T00:00:00.000Z').length, 0)
    assert.equal(db.listEvents({ kinds: ['control/decision-expired'], limit: 50 }).length, 4)
  } finally { cleanup() }
})

test('决策去重：同 project+kind+question 两条 pending 合并成 1 条，另一条 cancelled 且带 mergedInto', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    const mk = (id, question) => plane.repos.decisions.save(makeDecision({ id, projectId: 'wp', kind: 'scope-change', question }))
    mk('dec-dup-a', '是否扩大范围？')
    mk('dec-dup-b', '是否扩大范围？')
    mk('dec-other', '另一个问题')

    const res = plane.mergeDuplicateDecisions()
    assert.equal(res.merged.length, 1)
    const mergedId = res.merged[0].id
    const keptId = res.merged[0].mergedInto
    assert.ok(['dec-dup-a', 'dec-dup-b'].includes(mergedId))
    assert.notEqual(keptId, mergedId)
    assert.deepEqual(res.kept.map((d) => d.id).sort(), [keptId, 'dec-other'].sort())

    const all = new Map(plane.repos.decisions.list().map((d) => [d.id, d]))
    assert.equal(all.get(keptId).status, 'pending')
    assert.equal(all.get(mergedId).status, 'cancelled')
    assert.equal(all.get(mergedId).mergedInto, keptId)
    assert.equal(all.get('dec-other').status, 'pending')
    assert.equal(plane.repos.decisions.list('pending').length, 2)
    assert.equal(db.listEvents({ kinds: ['control/decision-merged'], limit: 50 }).length, 1)
    // 再调用无重复可合并
    assert.equal(plane.mergeDuplicateDecisions().merged.length, 0)
  } finally { cleanup() }
})

test('投影游标：snapshot 记 control-room 游标，reconcile 记 reconcile 游标，均等于当时 db.revision()', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    const seeded = db.appendEvent({ kind: 'test/seed', payload: { n: 1 } })
    const snap = plane.snapshot()
    assert.equal(snap.cursor, db.revision())
    assert.equal(snap.cursor, seeded.seq)
    assert.equal(getProjectionCursor(db, 'control-room'), db.revision())

    db.appendEvent({ kind: 'test/seed', payload: { n: 2 } })
    assert.equal(db.revision(), 2)
    const result = await plane.reconcile()
    assert.equal(result.cursor, db.revision())
    assert.equal(getProjectionCursor(db, 'reconcile'), db.revision())

    const snap2 = plane.snapshot()
    assert.equal(snap2.cursor, db.revision())
    assert.equal(getProjectionCursor(db, 'control-room'), db.revision())
  } finally { cleanup() }
})
