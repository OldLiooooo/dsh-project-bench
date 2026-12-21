// ADR-0013 / T31–T34：默认写边界拒绝、独立方向树与真实 cwd、原始 Git 事实、跨进程租约与交接。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as leases from '../../host/leases.js'
import * as projectApi from '../../host/project.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { executeUnifiedDispatch } from '../../host/unified-dispatch.js'
import { inspectWorktree, parsePorcelainZ, parseNameStatusZ, createLinkedWorktree, changedSince } from '../../workspaces/git-adapter.js'
import { resetLeases, acquireLease, renewLease, releaseLease, handoffLease, getLeaseRecord, inspectWorkspaceLock } from '../../workspaces/lease.js'
import { matchesPattern as policyMatch, checkGrantedPaths } from '../../workspaces/path-policy.js'
import { matchesPattern as scopeMatch } from '../../host/scope.js'
import { admitWorkspace, prepareWorkspace, confirmWorkspace, verifyWorkspace, renewWorkspace, handoffWorkspace, finalizeWorkspace, releaseWorkspace, getWorkspaceBinding, reclaimWorkspaceCandidates } from '../../application/workspace-admission.js'
import { createDispatchGitRepo, headOf } from '../fixtures/dispatch-git-sandbox.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const LEASE_URL = pathToFileURL(join(HERE, '..', '..', 'workspaces', 'lease.js')).href
const sha256 = (v) => createHash('sha256').update(v).digest('hex')

function plainEnv(projectId = 'p-adr13') {
  const base = mkdtempSync(join(tmpdir(), 'wb-adr13-plain-'))
  const root = join(base, 'plain')
  mkdirSync(root, { recursive: true })
  const db = new ProjectDb(join(base, 'project', 'project.db'), { projectId, projectName: projectId, root: join(base, 'project') })
  const pm = projectApi.bindPmSession(db, { dshSessionId: 'dsh-pm-' + projectId })
  const plane = controlPlaneFor(db)
  const starts = []
  const ctx = { logger: { warn() {}, info() {} }, subagents: { startActivation: async (spec) => { starts.push(spec); return { id: spec.childId, status: 'running' } } } }
  const deps = { ctx, store, leases, project: projectApi, registry: { open: () => db, rootForWorkspace: () => ({ root, workspaceId: 'ws' }) } }
  const actor = { kind: 'pm', db, root, cwd: root, dshSessionId: pm.dshSessionId, rootInfo: { root, workspaceId: 'ws' }, session: pm, botId: 'pm:' + projectId }
  plane.registerBot({ id: 'w-bot', displayName: '写实现', capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa', 'research'], tools: ['*'], maxRisk: 'strict' }] })
  const unit = plane.createUnit({ title: '方向' })
  const wi = plane.createWorkItem({ deliveryUnitId: unit.id, title: '实现项' })
  const run = (input) => executeUnifiedDispatch({ ctx, deps, actor, parentAgent: { session: { id: pm.dshSessionId } }, input })
  return { base, root, db, plane, starts, deps, actor, unit, wi, run, cleanup() { resetLeases(); try { db.close() } catch { /* */ } rmSync(base, { recursive: true, force: true }) } }
}

test('ADR13 默认拒绝：无真实写边界不启动写 Run、不落意图；只读调研允许且不占写树', async () => {
  const env = plainEnv()
  try {
    await assert.rejects(env.run({ source: 'pm-tool', requestKey: 'no-tree', mode: 'auto', workItemId: env.wi.id, risk: 'quick', action: '写', brief: 'x' }),
      (e) => e.code === 'WORKSPACE_UNCONFIRMED')
    assert.equal(env.starts.length, 0, '拒绝发生在宿主启动之前')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n, 0, '未写派单意图')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, 0)
    assert.equal(getWorkspaceBinding(env.db, 'none'), undefined)
    // 无宿主 cwd 能力声明：即便目录是 Git 仓库也拒绝自动写。
    env.deps.workspaceHost = { supportsChildCwd: false }
    await assert.rejects(env.run({ source: 'pm-tool', requestKey: 'unsupported', mode: 'auto', workItemId: env.wi.id, risk: 'quick', action: '写', brief: 'x' }),
      (e) => e.code === 'WORKSPACE_UNCONFIRMED' && e.details.reason === 'HOST_CHILD_CWD_UNSUPPORTED')
    assert.equal(env.starts.length, 0)
    // 只读 research：无 Git 的项目仍可派，且不派生写树/不拿写锁。
    const researchUnit = env.plane.createUnit({ title: '只读调研' })
    const researchItem = env.plane.createWorkItem({ deliveryUnitId: researchUnit.id, title: '调研依赖', type: 'research' })
    const res = await env.run({ source: 'pm-tool', requestKey: 'research-only', mode: 'auto', role: '调研', workItemId: researchItem.id, risk: 'quick', action: '只读调研', brief: '只查资料，不改代码' })
    assert.equal(env.starts.length, 1)
    assert.equal(res.request.result.readonlyResearch, true)
    assert.equal(res.request.result.workspaceId, null)
    assert.equal(env.starts[0].cwd, undefined, '只读调研不伪装成已确认写树')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM workspace_bindings').get().n, 0)
  } finally { env.cleanup() }
})

test('ADR13 默认独立分支/树：真实子会话 cwd=绑定树，源树 HEAD 不变，绑定字段与事件持久化', async () => {
  const repo = createDispatchGitRepo('wb-adr13-write-')
  const db = new ProjectDb(join(repo.base, 'project', 'project.db'), { projectId: 'p-adr13-write', projectName: 'write', root: join(repo.base, 'project') })
  resetLeases()
  try {
    const pm = projectApi.bindPmSession(db, { dshSessionId: 'dsh-pm-write' })
    const plane = controlPlaneFor(db)
    const starts = []
    const ctx = { logger: { warn() {}, info() {} }, subagents: { startActivation: async (spec) => { starts.push(spec); return { id: spec.childId, status: 'running', cwd: spec.cwd } } } }
    const deps = { ctx, store, leases, project: projectApi, registry: { open: () => db, rootForWorkspace: () => ({ root: repo.root, workspaceId: 'ws' }) } }
    const actor = { kind: 'pm', db, root: repo.root, cwd: repo.root, dshSessionId: pm.dshSessionId, rootInfo: { root: repo.root }, session: pm, botId: 'pm:p-adr13-write' }
    plane.registerBot({ id: 'coder', displayName: '码农', capabilities: [{ domain: 'general', taskTypes: ['implement'], tools: ['*'], maxRisk: 'strict' }] })
    const unit = plane.createUnit({ title: '独立方向' })
    const wi = plane.createWorkItem({ deliveryUnitId: unit.id, title: '新功能' })
    const sourceHead = headOf(repo.root)
    const res = await executeUnifiedDispatch({ ctx, deps, actor, parentAgent: { session: { id: pm.dshSessionId } }, input: { source: 'pm-tool', requestKey: 'write-isolated', mode: 'auto', workItemId: wi.id, risk: 'quick', action: '实现', brief: '只改 README', grantedPaths: ['README.md'] } })
    assert.equal(starts.length, 1)
    const launch = starts[0]
    assert.ok(launch.cwd && launch.cwd !== repo.root)
    assert.equal(launch.agentOptions.cwd, launch.cwd, '宿主参数与实际启动目录同一绑定路径')
    const facts = inspectWorktree(launch.cwd)
    assert.equal(facts.verified, true)
    assert.equal(facts.canonicalRoot.toLowerCase(), launch.cwd.toLowerCase())
    assert.equal(facts.isMainWorktree, false)
    assert.notEqual(facts.commonDir.toLowerCase(), facts.gitDir.toLowerCase(), '独立 linked worktree 有独立 git-dir')
    assert.equal(facts.branchRef.startsWith('refs/heads/dsh/'), true)
    assert.equal(headOf(repo.root), sourceHead, '源/PM 主树 HEAD 未被动过')
    const binding = getWorkspaceBinding(db, res.request.result.workspaceId)
    assert.equal(binding.status, 'confirmed')
    assert.equal(binding.projectId, 'p-adr13-write')
    assert.match(binding.repoId, /^repo:[0-9a-f]{64}$/)
    assert.equal(binding.directionId, wi.id)
    assert.equal(binding.unitId, unit.id)
    assert.equal(binding.branchRef, facts.branchRef)
    assert.equal(binding.baselineSha, sourceHead, '基线来自实际派生源提交')
    assert.deepEqual(binding.grantedPaths, ['README.md'])
    assert.equal(binding.worktreeId, facts.worktreeId)
    assert.equal(binding.canonicalRoot.toLowerCase(), launch.cwd.toLowerCase())
    assert.equal(res.run.context.worktree.toLowerCase(), launch.cwd.toLowerCase(), 'Run 记录与会话/启动使用同一绑定树')
    assert.equal(res.run.context.baselineSha, sourceHead)
    assert.equal(binding.lease.owner, binding.owner)
    assert.ok(binding.lease.epoch >= 1)
    const confirmed = db.listEvents({ kinds: ['workspace/confirmed'] })[0]
    assert.ok(confirmed)
    assert.equal(confirmed.payload.workspaceId, binding.id)
    assert.equal(confirmed.payload.head, sourceHead)
    assert.equal(verifyWorkspace(db, binding.id).ok, true)
  } finally { resetLeases(); db.close(); repo.cleanup() }
})

test('ADR13 人工改动保留：脏树拒绝确认；确认后改动不被自动暂存/提交/清理，回收仅列候选', () => {
  const repo = createDispatchGitRepo('wb-adr13-dirty-')
  const db = new ProjectDb(join(repo.base, 'project', 'project.db'), { projectId: 'p-adr13-dirty', projectName: 'dirty', root: join(repo.base, 'project') })
  resetLeases()
  try {
    const base = { projectId: 'p-adr13-dirty', unitId: 'u', directionId: 'd', grantedPaths: ['README.md', 'notes/**'] }
    const tree1 = createLinkedWorktree({ repoRoot: repo.root, worktreePath: join(repo.base, 'tree1'), branch: 'dsh/dirty-admit', baselineSha: headOf(repo.root) })
    writeFileSync(join(tree1.worktreePath, 'README.md'), '人工未提交内容\n', 'utf8')
    writeFileSync(join(tree1.worktreePath, '人工 笔记.txt'), 'keep me bytes\n', 'utf8')
    const beforeStatus = spawnSync('git', ['status', '--porcelain=v1', '-z'], { cwd: tree1.worktreePath, encoding: 'utf8' }).stdout
    assert.throws(() => admitWorkspace(db, { ...base, worktreePath: tree1.worktreePath, owner: 'writer-1' }), (e) => e.code === 'WORKSPACE_DIRTY_REQUIRES_HUMAN' && e.details.humanChanges.length >= 2)
    assert.equal(readFileSync(join(tree1.worktreePath, 'README.md'), 'utf8'), '人工未提交内容\n')
    assert.equal(readFileSync(join(tree1.worktreePath, '人工 笔记.txt'), 'utf8'), 'keep me bytes\n')
    assert.equal(spawnSync('git', ['status', '--porcelain=v1', '-z'], { cwd: tree1.worktreePath, encoding: 'utf8' }).stdout, beforeStatus, 'status/index 未被准入动作改动')
    assert.equal(spawnSync('git', ['diff', '--cached', '--name-only'], { cwd: tree1.worktreePath, encoding: 'utf8' }).stdout.trim(), '', '没有自动暂存')
    assert.equal(spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: tree1.worktreePath, encoding: 'utf8' }).stdout.trim(), '1', '没有自动提交')
    assert.equal(getLeaseRecord(tree1.worktreePath), undefined, '拒绝发生在拿锁前，未遗留锁')

    const tree2 = createLinkedWorktree({ repoRoot: repo.root, worktreePath: join(repo.base, 'tree2'), branch: 'dsh/human-preserved', baselineSha: headOf(repo.root) })
    const admitted = admitWorkspace(db, { ...base, worktreePath: tree2.worktreePath, owner: 'writer-2', ttlMs: 60000 })
    assert.equal(admitted.status, 'confirmed')
    const headBefore = headOf(tree2.worktreePath)
    writeFileSync(join(tree2.worktreePath, 'README.md'), '确认后人工重写\n', 'utf8')
    mkdirSync(join(tree2.worktreePath, 'notes'), { recursive: true })
    writeFileSync(join(tree2.worktreePath, 'notes', '人工 记录.txt'), '保留 逐字节\n', 'utf8')
    const dirtyCheck = verifyWorkspace(db, admitted.id)
    assert.equal(dirtyCheck.ok, true, '同 HEAD 的工作区变化不误判为换分支；但 dirtyState 必须如实')
    assert.equal(dirtyCheck.dirtyState, true)
    const reviewed = finalizeWorkspace(db, admitted.id, { receipt: admitted.receipt, release: true })
    assert.equal(reviewed.reviewedAt !== undefined, true)
    assert.equal(reviewed.dirtyState, true)
    assert.equal(reviewed.allowedScopeVerified, true)
    assert.equal(reviewed.ok, true)
    assert.equal(reviewed.autoStaged, false)
    assert.equal(reviewed.autoCommitted, false)
    assert.equal(reviewed.autoCleaned, false)
    assert.equal(reviewed.uncommitted.untracked.includes('notes/人工 记录.txt'), true)
    assert.equal(readFileSync(join(tree2.worktreePath, 'README.md'), 'utf8'), '确认后人工重写\n')
    assert.equal(readFileSync(join(tree2.worktreePath, 'notes', '人工 记录.txt'), 'utf8'), '保留 逐字节\n')
    assert.equal(headOf(tree2.worktreePath), headBefore, '没有自动提交，HEAD 未动')
    assert.equal(spawnSync('git', ['diff', '--cached', '--name-only'], { cwd: tree2.worktreePath, encoding: 'utf8' }).stdout.trim(), '', '没有自动暂存人工改动')
    assert.equal(existsSync(tree2.worktreePath), true)
    assert.equal(getLeaseRecord(tree2.worktreePath), undefined, '收工后已按代次释放锁')
    const reclaim = reclaimWorkspaceCandidates(db)
    assert.equal(reclaim.destructiveActionPerformed, false)
    assert.equal(reclaim.candidates.some((c) => c.workspaceId === admitted.id), false, '有未提交人工改动不能成为候选')
    const kept = reclaim.blocked.find((c) => c.workspaceId === admitted.id)
    assert.ok(kept && kept.keep.some((line) => line.includes('未提交')))
    assert.equal(existsSync(join(tree2.worktreePath, 'notes', '人工 记录.txt')), true, '只列候选，绝不删除人工内容')
  } finally { resetLeases(); db.close(); repo.cleanup() }
})

test('ADR13 同树跨进程锁：原子文件锁互斥、epoch 单调、旧回执不能续约/释放新租约；不同树可并行', () => {
  const base = mkdtempSync(join(tmpdir(), 'wb-adr13-lock-'))
  const a = join(base, 'tree-a'); mkdirSync(a)
  const b = join(base, 'tree-b'); mkdirSync(b)
  const c = join(base, 'tree-c'); mkdirSync(c)
  resetLeases()
  try {
    const first = acquireLease(a, { owner: 'proc-parent', ttlMs: 60000 })
    assert.equal(first.ok, true); assert.equal(first.epoch, 1)
    // 另一 Node 进程是独立内存空间：必须通过磁盘锁看到同一持有者。
    const childCode = `import(${JSON.stringify(LEASE_URL)}).then(m=>{const r=m.acquireLease(${JSON.stringify(a)},{owner:'proc-child'});process.stdout.write(JSON.stringify({ok:r.ok,reason:r.reason,holder:r.holder,epoch:r.epoch}))})`
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], { encoding: 'utf8', timeout: 15000 })
    assert.equal(child.status, 0, child.stderr)
    const seen = JSON.parse(child.stdout)
    assert.equal(seen.ok, false); assert.equal(seen.reason, 'LEASE_HELD'); assert.equal(seen.holder, 'proc-parent')
    // 不同树独立锁可重叠持租。
    const other = acquireLease(c, { owner: 'proc-other', ttlMs: 60000 })
    assert.equal(other.ok, true)
    const oldToken = first.token
    const current = getLeaseRecord(a)
    assert.equal(current.token, oldToken)
    assert.equal(renewLease(a, { owner: 'proc-parent', epoch: 999, token: oldToken }).ok, false)
    assert.equal(releaseLease(a, { owner: 'proc-parent', epoch: 999, token: oldToken }).ok, false, '错 epoch 不能释放')
    assert.equal(getLeaseRecord(a).token, oldToken, '失败释放后锁原样保留')
    assert.equal(releaseLease(a, first).ok, true)
    assert.equal(getLeaseRecord(a), undefined)
    const again = acquireLease(a, { owner: 'proc-parent', ttlMs: 60000 })
    assert.equal(again.ok, true); assert.ok(again.epoch > first.epoch, '释放后重取 epoch 必须递增')
    assert.notEqual(again.token, oldToken)
    assert.equal(releaseLease(a, first).ok, false, '旧回执（旧 epoch+token）不能释放新租约')
    assert.equal(renewLease(a, first).ok, false, '旧回执不能续约新租约')
    assert.equal(getLeaseRecord(a).token, again.token, '新租约仍由新写者持有')
    assert.equal(getLeaseRecord(c).owner, 'proc-other', '另一棵树租约不受影响')
    assert.equal(releaseLease(a, again).ok, true)
  } finally { resetLeases(); rmSync(base, { recursive: true, force: true }) }
})

test('ADR13 续约/交接：TTL 过期不等于停写；无停写证明不接管，证明匹配旧 owner+epoch 才换代', async () => {
  const base = mkdtempSync(join(tmpdir(), 'wb-adr13-handoff-'))
  const tree = join(base, 'tree'); mkdirSync(tree)
  resetLeases()
  try {
    const old = acquireLease(tree, { owner: 'run-old', ttlMs: 1000 })
    assert.equal(old.ok, true)
    await new Promise((r) => setTimeout(r, 1150))
    const expired = getLeaseRecord(tree)
    assert.equal(expired.expired, true)
    assert.equal(acquireLease(tree, { owner: 'run-new' }).ok, false, 'TTL 到期不能自动抢占')
    assert.equal(getLeaseRecord(tree).owner, 'run-old', '失去心跳仍保留旧写者')
    assert.equal(renewLease(tree, { owner: 'run-old', epoch: old.epoch, token: old.token }).reason, 'LEASE_EXPIRED_PROOF_REQUIRED')
    const observedAt = new Date().toISOString()
    for (const bad of [
      undefined,
      { owner: 'run-old', epoch: old.epoch, kind: 'heartbeat-expired', evidenceRef: 'ttl' },
      { owner: 'run-old', epoch: old.epoch, kind: 'host-stopped', hostState: 'stopped', observedAt },
      { owner: 'run-old', epoch: old.epoch + 1, kind: 'host-stopped', hostState: 'stopped', evidenceRef: 'host-stop-1', observedAt },
    ]) {
      const denied = handoffLease(tree, { toOwner: 'run-new', stopProof: bad })
      assert.equal(denied.ok, false, JSON.stringify(bad))
      assert.equal(getLeaseRecord(tree).owner, 'run-old')
    }
    const proof = { owner: 'run-old', epoch: old.epoch, kind: 'host-stopped', hostState: 'stopped', evidenceRef: 'host-stop-receipt-1', observedAt }
    const moved = handoffLease(tree, { from: old, toOwner: 'run-new', stopProof: proof })
    assert.equal(moved.ok, true)
    assert.ok(moved.epoch > old.epoch)
    assert.equal(getLeaseRecord(tree).owner, 'run-new')
    assert.equal(releaseLease(tree, old).ok, false, '交接后旧回执不能释放新租约')
    assert.equal(renewLease(tree, old).ok, false, '交接后旧回执不能续约新租约')
    assert.equal(getLeaseRecord(tree).owner, 'run-new')
    assert.equal(releaseLease(tree, moved).ok, true)
    assert.equal(getLeaseRecord(tree), undefined)
  } finally { resetLeases(); rmSync(base, { recursive: true, force: true }) }
})

test('ADR13 绑定收工/交接/漂移：切分支或目录消失→drifted；停写证明后交接；原树默认不接管', () => {
  const repo = createDispatchGitRepo('wb-adr13-drift-')
  const db = new ProjectDb(join(repo.base, 'project', 'project.db'), { projectId: 'p-adr13-drift', projectName: 'drift', root: join(repo.base, 'project') })
  resetLeases()
  try {
    const t1 = createLinkedWorktree({ repoRoot: repo.root, worktreePath: join(repo.base, 't1'), branch: 'dsh/drift', baselineSha: headOf(repo.root) })
    const admitted = admitWorkspace(db, { projectId: 'p-adr13-drift', unitId: 'u', directionId: 'd', worktreePath: t1.worktreePath, grantedPaths: ['README.md'], owner: 'run-A', ttlMs: 60000 })
    assert.equal(admitted.status, 'confirmed')
    assert.ok(admitted.receipt && admitted.receipt.token)
    assert.equal(getWorkspaceBinding(db, admitted.id).receipt, undefined, '原始 token 不落入持久绑定')
    assert.equal(getWorkspaceBinding(db, admitted.id).lease.token, undefined)
    const wrong = releaseWorkspace(db, admitted.id, { owner: 'run-A', epoch: 999 })
    assert.equal(wrong.ok, false); assert.equal(wrong.reason, 'LEASE_PROOF_MISMATCH')
    assert.equal(getLeaseRecord(t1.worktreePath).owner, 'run-A')
    const renewed = renewWorkspace(db, admitted.id, { receipt: admitted.receipt, ttlMs: 120000 })
    assert.equal(renewed.ok, true)
    const cleanReview = finalizeWorkspace(db, admitted.id)
    assert.equal(cleanReview.ok, true)
    assert.equal(cleanReview.dirtyState, false)
    assert.equal(cleanReview.changedFiles.length, 0)
    assert.equal(db.listEvents({ kinds: ['workspace/renewed'] }).length, 1)
    // 工作树实际切换分支：即便 HEAD 相同，绑定分支已不符 → drifted，续约拒绝，收工不显示已验证。
    repo.git(['checkout', '-q', '-b', 'dsh/other-branch'], { cwd: t1.worktreePath })
    const drifted = verifyWorkspace(db, admitted.id)
    assert.equal(drifted.ok, false); assert.equal(drifted.status, 'drifted')
    assert.ok(drifted.reasons.includes('BRANCH_MISMATCH'))
    assert.throws(() => renewWorkspace(db, admitted.id, { receipt: admitted.receipt }), (e) => e.code === 'WORKSPACE_UNCONFIRMED')
    const reviewedDrift = finalizeWorkspace(db, admitted.id)
    assert.equal(reviewedDrift.ok, false); assert.equal(reviewedDrift.status, 'drifted')
    assert.equal(db.listEvents({ kinds: ['workspace/drifted'] }).length, 1)
    // 漂移绑定仍可凭正确旧凭证释放；不碰工作树文件。
    const released = releaseWorkspace(db, admitted.id, admitted.receipt)
    assert.equal(released.ok, true)
    assert.equal(db.listEvents({ kinds: ['workspace/released'] }).length, 1)
    assert.equal(existsSync(join(t1.worktreePath, 'README.md')), true)

    // 干净方向树的交接：无停写证明/to-be 凭证不匹配 → 拒绝；具名宿主停写证明 → 新 epoch，旧回执失效。
    const t2 = createLinkedWorktree({ repoRoot: repo.root, worktreePath: join(repo.base, 't2'), branch: 'dsh/handoff', baselineSha: headOf(repo.root) })
    const b2 = admitWorkspace(db, { projectId: 'p-adr13-drift', unitId: 'u', directionId: 'd2', worktreePath: t2.worktreePath, grantedPaths: ['README.md'], owner: 'run-old', ttlMs: 60000 })
    const proof = { owner: 'run-old', epoch: b2.lease.epoch, kind: 'host-stopped', hostState: 'stopped', evidenceRef: 'host-stop-receipt-2', observedAt: new Date().toISOString() }
    assert.throws(() => handoffWorkspace(db, b2.id, { toOwner: 'run-new', from: { owner: 'run-old', epoch: 999 } }), (e) => e.code === 'WORKSPACE_UNCONFIRMED')
    assert.throws(() => handoffWorkspace(db, b2.id, { toOwner: 'run-new', from: { owner: 'run-old', epoch: b2.lease.epoch } }), (e) => e.code === 'WORKSPACE_UNCONFIRMED' && e.details.reason === 'STOP_PROOF_REQUIRED')
    assert.equal(getLeaseRecord(t2.worktreePath).owner, 'run-old')
    const moved = handoffWorkspace(db, b2.id, { toOwner: 'run-new', runId: 'run-new', from: { owner: 'run-old', epoch: b2.lease.epoch, token: b2.receipt.token }, stopProof: proof })
    assert.equal(moved.handedOff, true)
    assert.ok(moved.binding.lease.epoch > b2.lease.epoch)
    assert.equal(getLeaseRecord(t2.worktreePath).owner, 'run-new')
    assert.equal(db.listEvents({ kinds: ['workspace/handed-off'] }).length, 1)
    assert.throws(() => renewWorkspace(db, b2.id, { owner: 'run-old', epoch: b2.lease.epoch, token: b2.receipt.token }), (e) => e.code === 'WORKSPACE_UNCONFIRMED' && e.details.reason === 'LEASE_FENCED')
    assert.equal(releaseWorkspace(db, b2.id, { owner: 'run-old', epoch: b2.lease.epoch, token: b2.receipt.token }).ok, false, '旧回执不能释放交接后的新租约')
    assert.equal(getLeaseRecord(t2.worktreePath).owner, 'run-new')
    assert.equal(getLeaseRecord(t2.worktreePath).epoch, moved.binding.lease.epoch)
    assert.equal(releaseWorkspace(db, b2.id, { owner: 'run-new', epoch: moved.lease.epoch, token: moved.token }).ok, true)
    assert.equal(getLeaseRecord(t2.worktreePath), undefined)
  } finally { resetLeases(); try { db.close() } catch { /* */ } repo.cleanup() }
})

test('ADR13 回收：已释放且干净的服务创建方向树仅列为候选，用户树与原树永不候选，不删除任何目录', () => {
  const repo = createDispatchGitRepo('wb-adr13-reclaim-')
  const db = new ProjectDb(join(repo.base, 'project', 'project.db'), { projectId: 'p-adr13-reclaim', projectName: 'reclaim', root: join(repo.base, 'project') })
  resetLeases()
  try {
    // 由准入服务从提交派生并释放的方向树才是候选；手工/用户创建的树不能仅凭路径猜测回收。
    const admitted = admitWorkspace(db, { projectId: 'p-adr13-reclaim', unitId: 'u', directionId: 'd', repoRoot: repo.root, grantedPaths: ['README.md'], owner: 'run-c', ttlMs: 60000 })
    assert.equal(admitted.treeCreatedByWorkbench, true)
    assert.notEqual(admitted.canonicalRoot.toLowerCase(), repo.root.toLowerCase())
    finalizeWorkspace(db, admitted.id, { receipt: admitted.receipt, release: true })
    assert.equal(getWorkspaceBinding(db, admitted.id).status, 'released')
    const before = reclaimWorkspaceCandidates(db)
    assert.equal(before.destructiveActionPerformed, false)
    const hit = before.candidates.find((c) => c.workspaceId === admitted.id)
    assert.ok(hit, JSON.stringify(before))
    assert.equal(hit.eligible, true)
    assert.equal(hit.path.toLowerCase(), admitted.canonicalRoot.toLowerCase())
    assert.ok(hit.keep.some((line) => line.includes(admitted.branchRef)))
    assert.equal(existsSync(join(admitted.canonicalRoot, 'README.md')), true, '只列候选，绝不自动回收/删除')
    // 原树（即使只读或点名）与用户自建树都不能成为回收候选。
    const userTree = createLinkedWorktree({ repoRoot: repo.root, worktreePath: join(repo.base, 'user-tree'), branch: 'dsh/user', baselineSha: headOf(repo.root) })
    const userBinding = prepareWorkspace(db, { projectId: 'p-adr13-reclaim', unitId: 'u', directionId: 'd-user', worktreePath: userTree.worktreePath, grantedPaths: ['README.md'], userCreated: true })
    assert.equal(userBinding.status, 'prepared')
    const after = reclaimWorkspaceCandidates(db)
    assert.equal(after.candidates.some((c) => c.workspaceId === userBinding.id), false)
    assert.equal(existsSync(userTree.worktreePath), true)
    const mainReadonly = admitWorkspace(db, { projectId: 'p-adr13-reclaim', unitId: 'u', directionId: 'qa', worktreePath: repo.root, mode: 'readonly-snapshot', readonly: true, grantedPaths: [] })
    assert.equal(mainReadonly.status, 'confirmed')
    assert.equal(mainReadonly.mode, 'readonly-snapshot')
    assert.equal(mainReadonly.isOriginalTree, true)
    assert.equal(getLeaseRecord(repo.root), undefined, '只读 QA 不拿写租约')
  } finally { resetLeases(); try { db.close() } catch { /* */ } repo.cleanup() }
})

test('ADR13/T33 Git 原始 NUL 解析：首行前导空格、中文/尾随空格、重命名双路径、已暂存/未暂存/索引/内容指纹', () => {
  const raw = [' M src/component.txt', '?? 中文 空格.txt', 'R  new name.txt', 'old name.txt', ' D deleted.txt', 'M  staged.txt', 'MM both.txt', '?? trail .txt '].join('\0') + '\0'
  const entries = parsePorcelainZ(Buffer.from(raw, 'utf8'))
  assert.equal(entries[0].x, ' '); assert.equal(entries[0].y, 'M'); assert.equal(entries[0].path, 'src/component.txt', '首条不得解析成 rc/component.txt')
  assert.equal(entries[0].staged, false); assert.equal(entries[0].unstaged, true)
  assert.equal(entries.find((e) => e.path === '中文 空格.txt').untracked, true)
  assert.equal(entries.find((e) => e.path === 'trail .txt ').path.endsWith(' '), true, '不能 trim 路径')
  const renamed = entries.find((e) => e.x === 'R')
  assert.equal(renamed.path, 'new name.txt'); assert.equal(renamed.origPath, 'old name.txt'); assert.equal(renamed.staged, true); assert.equal(renamed.status, 'renamed')
  assert.equal(entries.find((e) => e.path === 'deleted.txt').y, 'D')
  assert.equal(entries.find((e) => e.path === 'staged.txt').staged, true)
  assert.equal(entries.find((e) => e.path === 'staged.txt').unstaged, false)
  const mm = entries.find((e) => e.path === 'both.txt')
  assert.equal(mm.staged, true); assert.equal(mm.unstaged, true)
  assert.throws(() => parsePorcelainZ(' M'), /invalid porcelain record/)
  const diff = parseNameStatusZ(Buffer.from('M\0src/component.txt\0R100\0旧 名称.txt\0新 名称.txt\0D\0删除.txt\0', 'utf8'))
  assert.deepEqual(diff[0], { status: 'M', path: 'src/component.txt', origPath: 'src/component.txt' })
  assert.equal(diff[1].origPath, '旧 名称.txt'); assert.equal(diff[1].path, '新 名称.txt'); assert.equal(diff[2].status, 'D')

  const repo = createDispatchGitRepo('wb-adr13-git-')
  try {
    const baseline = headOf(repo.root)
    const initial = inspectWorktree(repo.root)
    assert.equal(initial.verified, true); assert.equal(initial.isMainWorktree, true); assert.equal(initial.dirty, false)
    assert.equal(initial.repoId, inspectWorktree(join(repo.root, '.')).repoId)
    const t = createLinkedWorktree({ repoRoot: repo.root, worktreePath: join(repo.base, 'inspect-tree'), branch: 'dsh/inspect', baselineSha: baseline })
    const root = t.worktreePath
    writeFileSync(join(root, 'base.txt'), 'one\n'); writeFileSync(join(root, 'delete.txt'), 'bye\n')
    repo.git(['add', '--', 'base.txt', 'delete.txt'], { cwd: root })
    repo.git(['commit', '-qm', 'test files'], { cwd: root })
    const clean = inspectWorktree(root)
    assert.equal(clean.dirty, false); assert.equal(clean.isMainWorktree, false)
    assert.equal(clean.branchRef, 'refs/heads/dsh/inspect')
    assert.ok(clean.head !== baseline)
    assert.equal(clean.diffSince(baseline).ok, true)
    assert.deepEqual(clean.diffSince(baseline).paths.sort(), ['base.txt', 'delete.txt'])
    writeFileSync(join(root, 'base.txt'), 'two\n'); rmSync(join(root, 'delete.txt'))
    writeFileSync(join(root, 'README.md'), 'staged\n'); repo.git(['add', '--', 'README.md'], { cwd: root }); writeFileSync(join(root, 'README.md'), 'staged then edited\n')
    writeFileSync(join(root, 'staged.txt'), 'only staged\n'); repo.git(['add', '--', 'staged.txt'], { cwd: root })
    writeFileSync(join(root, '中文 空格.txt'), '资料\n'); mkdirSync(join(root, 'src')); writeFileSync(join(root, 'src', 'component.txt'), '新\n')
    const facts = inspectWorktree(root)
    assert.equal(facts.head, clean.head, 'HEAD 未变，工作区变化仍必须识别')
    assert.equal(facts.dirty, true)
    assert.notEqual(facts.indexFingerprint, clean.indexFingerprint, '索引变化有单独指纹')
    const byPath = Object.fromEntries(facts.entries.map((e) => [e.path, e]))
    assert.equal(byPath['base.txt'].x, ' '); assert.equal(byPath['base.txt'].y, 'M')
    assert.equal(byPath['delete.txt'].y, 'D')
    assert.equal(byPath['README.md'].x, 'M'); assert.equal(byPath['README.md'].y, 'M')
    assert.equal(byPath['staged.txt'].x, 'A'); assert.equal(byPath['staged.txt'].y, ' ')
    assert.equal(byPath['中文 空格.txt'].untracked, true)
    assert.equal(byPath['src/component.txt'].untracked, true)
    assert.equal(facts.fingerprints['src/component.txt'].index, null)
    assert.equal(facts.fingerprints['base.txt'].worktree.contentHash, sha256('two\n'))
    assert.notEqual(facts.fingerprints['base.txt'].index.sha, facts.fingerprints['base.txt'].worktree.contentHash, '索引对象与工作树内容分列')
    assert.equal(facts.fingerprints['README.md'].worktree.contentHash, sha256('staged then edited\n'))
    assert.ok(facts.fingerprints['staged.txt'].index && facts.fingerprints['staged.txt'].worktree.contentHash)
    const since = facts.diffSince(baseline)
    assert.equal(since.ok, true)
    for (const p of ['base.txt', 'delete.txt']) assert.ok(since.paths.includes(p), 'NUL 提交差异：' + p)
    for (const p of ['base.txt', 'delete.txt', 'README.md', 'staged.txt', 'src/component.txt', '中文 空格.txt']) assert.equal(changedSince(root, baseline).includes(p), true, '合并提交+工作树改动：' + p)
    // 不是仓库/坏目录：verified=false（未知），不是“空差异”
    assert.equal(inspectWorktree(join(repo.base, 'absent')).verified, false)
  } finally { repo.cleanup() }
})

test('ADR13/T33 scope 精确与 glob 统一：精确文件不吞相邻文件，** 跨层、* 不跨层，重命名旧路径也须授权', () => {
  for (const match of [policyMatch, scopeMatch]) {
    assert.equal(match('src/a.js', 'src/a.js'), true)
    assert.equal(match('src/a.js.bak', 'src/a.js'), false)
    assert.equal(match('src/deep/a.js', 'src/**/*.js'), true)
    assert.equal(match('src/a.js', 'src/**/*.js'), true)
    assert.equal(match('src/deep/a.js', 'src/*.js'), false)
    assert.equal(match('src/a.js', 'src/*'), true)
    assert.equal(match('src/a/b.txt', 'src/a'), true)
    assert.equal(match('src/ab/x.txt', 'src/a'), false)
    assert.equal(match('README.md', '**') === policyMatch('README.md', '**'), true, '两个入口对同一模式同判')
  }
  assert.equal(checkGrantedPaths(['README.md', 'src/x.js'], ['README.md', 'src/**']).allowed, true)
  assert.deepEqual(checkGrantedPaths(['README.md.bak'], ['README.md']).violations, ['README.md.bak'])
  assert.equal(checkGrantedPaths(['README.md'], []).allowed, false, '空授权不允许写')
  // inspectWorktree.diffSince 返回重命名两端；checkGrantedPaths 对只授权新名字的情况必须报旧路径违规。
  const edges = ['src/old-name.js', 'src/new-name.js']
  assert.deepEqual(checkGrantedPaths(edges, ['src/new-name.js']).violations, ['src/old-name.js'])
  assert.equal(checkGrantedPaths(edges, ['src/new-name.js', 'src/old-name.js']).allowed, true)
})
