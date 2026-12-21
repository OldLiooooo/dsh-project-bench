// §7 状态机 + §8 Worktree 绑定 单元测试（ADR-0009）。
// 运行：node --test --test-isolation=none workbench/tests/unit/engineering-control.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import * as du from '../../domain/delivery-unit.js'
import * as runDomain from '../../domain/run.js'
import * as evidenceDomain from '../../domain/evidence.js'
import * as errors from '../../domain/errors.js'
import { createDeliveryService } from '../../application/delivery-service.js'
import { createProvenanceAuthority } from '../../application/delivery-provenance.js'
import { createAssignmentService } from '../../application/assignment-service.js'
import * as gitAdapter from '../../workspaces/git-adapter.js'
import * as pathPolicy from '../../workspaces/path-policy.js'
import * as worktree from '../../workspaces/worktree.js'
import * as lease from '../../workspaces/lease.js'

const HERE = dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------
// §7 DeliveryUnit 四轴状态机
// ---------------------------------------------------------------------------

const controlledWt = { verified: true, branch: 'feature/pay', commitSha: 'abc123', allowedScopeVerified: true }
// ADR-0014：有效证据必须绑定 SHA + 标准 + 环境，且由受信上下文（已验签）认可；
// 仅自填 validity:'valid' 不再有效（见下方显式拒绝断言与 adr14-delivery-provenance.test.mjs）。
const validEvidence = (sha, ids) => ({ id: 'ev-1', type: 'test', sourceSystem: 'observed', commitSha: sha, validity: 'valid', criterionIds: ids, standardVersion: 'std-1', environmentFingerprint: 'env-A' })
const trustedCtx = { trustOf: () => 'observed' }

test('四轴独立：implementation 晋级到 complete 需要受控 worktree/branch/SHA/授权校验', () => {
  assert.equal(du.emptyState().implementation, 'pending')
  assert.throws(() => du.checkImplementationComplete({ verified: false }), { code: 'MISSING_PREREQUISITE' })
  assert.throws(() => du.checkImplementationComplete({ verified: true, branch: 'x' }), { code: 'MISSING_PREREQUISITE' })
  assert.equal(du.checkImplementationComplete(controlledWt), true)
})

test('状态转换合法性：未列转换被拒，终态不可回退', () => {
  assert.equal(du.canTransition('implementation', 'pending', 'active'), true)
  assert.equal(du.canTransition('implementation', 'pending', 'complete'), false)
  assert.throws(() => du.transition(du.emptyState(), 'implementation', 'complete', { worktree: controlledWt }),
    { code: 'INVALID_TRANSITION' })
  const active = du.transition(du.emptyState(), 'implementation', 'active', {}).state
  const complete = du.transition(active, 'implementation', 'complete', { worktree: controlledWt }).state
  assert.equal(complete.implementation, 'complete')
  assert.throws(() => du.transition(complete, 'implementation', 'active', {}), { code: 'INVALID_TRANSITION' })
})

test('verification=passed：需要绑定被测 SHA 的有效证据 + 覆盖所有验收标准；自填/未验签证据显式拒绝', () => {
  const criteria = [{ id: 'AC1' }, { id: 'AC2' }]
  const base = { targetSha: 'abc123', acceptanceCriteria: criteria, ...trustedCtx }
  assert.throws(() => du.checkVerificationPassed({ ...base, evidence: [] }), { code: 'MISSING_PREREQUISITE' })
  assert.throws(() => du.checkVerificationPassed({ ...base, evidence: [validEvidence('abc123', ['AC1'])] }), { code: 'MISSING_PREREQUISITE' })
  assert.equal(du.checkVerificationPassed({ ...base, evidence: [validEvidence('abc123', ['AC1', 'AC2'])] }), true)
  // ADR-0014 显式拒绝：Bot 自填 validity:'valid'（无受信上下文 / 自述来源 / 缺标准/环境）→ 不算有效证据。
  const selfReported = { id: 'ev-self', type: 'test', sourceSystem: 'ci', commitSha: 'abc123', validity: 'valid', criterionIds: ['AC1', 'AC2'], standardVersion: 'std-1', environmentFingerprint: 'env-A' }
  assert.throws(() => du.checkVerificationPassed({ targetSha: 'abc123', acceptanceCriteria: criteria, evidence: [selfReported] }), { code: 'MISSING_PREREQUISITE' })
  assert.throws(() => du.checkVerificationPassed({ ...base, evidence: [{ ...validEvidence('abc123', ['AC1', 'AC2']), source: 'declared' }] }), { code: 'MISSING_PREREQUISITE' })
  assert.throws(() => du.checkVerificationPassed({ ...base, evidence: [{ ...validEvidence('abc123', ['AC1', 'AC2']), standardVersion: undefined }] }), { code: 'MISSING_PREREQUISITE' })
  assert.throws(() => du.checkVerificationPassed({ ...base, evidence: [{ ...validEvidence('abc123', ['AC1', 'AC2']), environmentFingerprint: undefined }] }), { code: 'MISSING_PREREQUISITE' })
  // SHA 变化 → stale
  assert.throws(() => du.checkVerificationPassed({ ...base, currentSha: 'def456', evidence: [validEvidence('abc123', ['AC1', 'AC2'])] }), { code: 'STALE_EVIDENCE' })
})

test('integration=merged 需要 PR+CI+merge SHA；release_verified 需要部署+发布后验证（ADR-0014 绑定）', () => {
  assert.throws(() => du.checkIntegrationMerged({ pr: { merged: false }, ci: { passed: true }, mergeSha: 'm' }), { code: 'MISSING_PREREQUISITE' })
  assert.equal(du.checkIntegrationMerged({ pr: { merged: true }, ci: { passed: true }, mergeSha: 'm' }), true)
  // CI 指向旧 head / declared 来源 → 不得合入
  assert.throws(() => du.checkIntegrationMerged({ pr: { merged: true, headSha: 'head-2' }, ci: { passed: true, checkedSha: 'head-1' }, mergeSha: 'm' }), { code: 'STALE_EVIDENCE' })
  assert.throws(() => du.checkIntegrationMerged({ pr: { merged: true }, ci: { passed: true }, mergeSha: 'm', trust: 'declared' }), { code: 'MISSING_PREREQUISITE' })
  // 只有自填 postReleaseVerification:{passed:true} → 不再是有效发布证明
  assert.throws(() => du.checkReleaseVerified({ deployment: { recorded: true }, postReleaseVerification: { passed: true } }), { code: 'MISSING_PREREQUISITE' })
  assert.throws(() => du.checkReleaseVerified({ deployment: { recorded: true } }), { code: 'MISSING_PREREQUISITE' })
  const deployment = { recorded: true, deploymentId: 'dep-1', environment: 'staging', artifactDigest: 'sha256:art' }
  const postReleaseVerification = { passed: true, deploymentId: 'dep-1', environment: 'staging', artifactDigest: 'sha256:art' }
  assert.equal(du.checkReleaseVerified({ deployment, postReleaseVerification }), true)
  // 错配 → DEPLOYMENT_PROOF_MISMATCH（环境 / 部署 ID / 产物摘要）
  for (const wrong of [{ environment: 'production' }, { deploymentId: 'dep-2' }, { artifactDigest: 'sha256:other' }]) {
    assert.throws(() => du.checkReleaseVerified({ deployment, postReleaseVerification: { ...postReleaseVerification, ...wrong } }), { code: 'DEPLOYMENT_PROOF_MISMATCH' })
  }
  assert.throws(() => du.checkReleaseVerified({ deployment, postReleaseVerification: { ...postReleaseVerification, passed: false } }), { code: 'MISSING_PREREQUISITE' })
})

test('规则 7/8：来源未知 → needs_reconciliation；人工覆盖记录操作者/理由/原值', () => {
  assert.throws(() => du.assertSourceKnown('unknown', 'PR 状态'), { code: 'NEEDS_RECONCILIATION' })
  assert.equal(du.assertSourceKnown('merged', 'PR 状态'), 'merged')
  // 人工覆盖一个非法转换：必须带 operator+reason
  const st = du.emptyState()
  assert.throws(() => du.transition(st, 'implementation', 'complete', { worktree: null }, { override: { operator: 'x' } }), { code: 'INVALID_TRANSITION' })
  const forced = du.transition(st, 'implementation', 'complete', { worktree: controlledWt }, { override: { operator: '人', reason: '历史数据补齐', sourceFact: 'legacy' } })
  assert.equal(forced.override, true)
  assert.equal(forced.audit.originalValue, 'pending')
  assert.equal(forced.audit.operator, '人')
})

test('完成口径：isFullyDelivered / isMergedToMain 分开判断', () => {
  const merged = { implementation: 'complete', verification: 'passed', integration: 'merged', release: 'not_released' }
  assert.equal(du.isMergedToMain(merged), true)
  assert.equal(du.isFullyDelivered(merged), false)
  assert.equal(du.isFullyDelivered({ ...merged, release: 'release_verified' }), true)
})

// ---------------------------------------------------------------------------
// §7 Evidence 有效性
// ---------------------------------------------------------------------------

test('证据有效性（ADR-0014）：需受信上下文 + SHA/标准/环境绑定；SHA 变化即 stale；自述证据 unknown；supersede 不改旧', () => {
  const ev = { id: 'e1', type: 'qa', sourceSystem: 'observed', commitSha: 'sha1', criterionIds: ['AC1'], standardVersion: 'std-1', environmentFingerprint: 'env-A' }
  const ctx = (over = {}) => ({ trustOf: () => 'observed', ...over })
  assert.equal(evidenceDomain.computeValidity(ev, ctx({ currentSha: 'sha1' })), 'valid')
  assert.equal(evidenceDomain.computeValidity(ev, ctx({ currentSha: 'sha2' })), 'stale')
  assert.equal(evidenceDomain.computeValidity({ ...ev, revoked: true }, ctx({ currentSha: 'sha1' })), 'revoked')
  assert.equal(evidenceDomain.computeValidity(ev, ctx({ requiresSha: true })), 'valid') // commitSha 存在
  // 自述/无验证链：没有受信上下文，或证据自带 validity:'valid' 但未被验签 → unknown
  assert.equal(evidenceDomain.computeValidity(ev, { currentSha: 'sha1' }), 'unknown')
  assert.equal(evidenceDomain.computeValidity({ id: 'e-self', type: 'qa', sourceSystem: 'qa-bot', commitSha: 'sha1', validity: 'valid', criterionIds: ['AC1'], standardVersion: 'std-1', environmentFingerprint: 'env-A' }, { currentSha: 'sha1' }), 'unknown')
  assert.equal(evidenceDomain.computeValidity({ ...ev, standardVersion: undefined }, ctx({ currentSha: 'sha1' })), 'unknown')
  assert.equal(evidenceDomain.computeValidity({ ...ev, environmentFingerprint: undefined }, ctx({ currentSha: 'sha1' })), 'unknown')
  assert.equal(evidenceDomain.computeValidity({ ...ev, expiresAt: '2020-01-01T00:00:00.000Z' }, ctx({ currentSha: 'sha1', now: '2026-12-20T00:00:00.000Z' })), 'stale')
  const replacement = { id: 'e2', type: 'qa', sourceSystem: 'observed', commitSha: 'sha2', criterionIds: ['AC1'], standardVersion: 'std-1', environmentFingerprint: 'env-A' }
  const sup = evidenceDomain.supersede(ev, replacement)
  assert.equal(sup.supersedesId, 'e1')
  // 新记录指向被替代的旧记录；新记录本身在匹配 SHA 下有效，旧记录被标记 supersededBy 后为 stale。
  assert.equal(evidenceDomain.computeValidity(sup, ctx({ currentSha: 'sha2' })), 'valid')
  assert.equal(evidenceDomain.computeValidity({ ...ev, supersededBy: sup.id }, ctx({ currentSha: 'sha1' })), 'stale')
})

// ---------------------------------------------------------------------------
// §7 Run 状态机 + 幂等（application）
// ---------------------------------------------------------------------------

test('Run 状态机：queued→claimed→running→succeeded；终态不可转', () => {
  let r = { status: 'queued', assignmentId: 'a1', dshSessionId: 'dsh-1' }
  for (const to of ['claimed', 'running', 'succeeded']) {
    r = runDomain.transitionRun(r, to).run
  }
  assert.equal(r.status, 'succeeded')
  assert.throws(() => runDomain.transitionRun(r, 'running'), { code: 'INVALID_TRANSITION' })
  assert.equal(runDomain.isTerminalRun('failed'), true)
})

test('assignment-service 幂等创建 Run；重试生成新 Run 不复用终态', () => {
  const svc = createAssignmentService()
  const asg = svc.createAssignment({ projectId: 'p', deliveryUnitId: 'du', workItemId: 'wi', botId: 'botA' })
  const first = svc.createRun({ assignmentId: asg.id, dshSessionId: 'dsh-1', idempotencyKey: 'k1' })
  assert.equal(first.created, true)
  const again = svc.createRun({ assignmentId: asg.id, dshSessionId: 'dsh-2', idempotencyKey: 'k1' })
  assert.equal(again.created, false)
  assert.equal(again.run.id, first.run.id)
  assert.equal(again.run.dshSessionId, 'dsh-1') // 幂等：不覆盖
  // 跑到终态再重试
  let r = first.run
  for (const to of ['claimed', 'running', 'failed']) r = svc.transitionTo(r.id, to, { failureCode: 'X' }).run
  const retried = svc.retry(r.id, { dshSessionId: 'dsh-3' })
  assert.equal(retried.created, true)
  assert.equal(retried.run.attempt, 2)
  assert.equal(retried.run.assignmentId, asg.id)
  assert.throws(() => svc.transitionTo(r.id, 'running'), { code: 'INVALID_TRANSITION' })
})

// ---------------------------------------------------------------------------
// §8 Worktree 绑定 + 路径策略 + 租约
// ---------------------------------------------------------------------------

test('路径策略：拒绝绝对路径/..，glob 匹配授权范围', () => {
  assert.equal(pathPolicy.normalizePath('src/a.ts'), 'src/a.ts')
  assert.throws(() => pathPolicy.normalizePath('../etc'), { code: 'INVALID' })
  assert.throws(() => pathPolicy.normalizePath('C:/abs'), { code: 'INVALID' })
  assert.equal(pathPolicy.matchesPattern('src/refund/a.ts', 'src/refund/**'), true)
  assert.equal(pathPolicy.matchesPattern('src/other/a.ts', 'src/refund/**'), false)
  const check = pathPolicy.checkGrantedPaths(['src/refund/a.ts', 'src/secret.ts'], ['src/refund/**'])
  assert.equal(check.allowed, false)
  assert.deepEqual(check.violations, ['src/secret.ts'])
})

test('git-adapter：识别真实 git 仓库并读出 head/branch（用临时仓库）', () => {
  if (!gitAdapter.gitAvailable()) { console.log('skip: git 不可用'); return }
  const root = mkdtempSync(join(tmpdir(), 'ec-git-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: root })
    execFileSync('git', ['config', 'user.email', 't@t'], { cwd: root })
    execFileSync('git', ['config', 'user.name', 't'], { cwd: root })
    writeFileSync(join(root, 'a.txt'), 'hello', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: root })
    assert.equal(gitAdapter.isGitRepo(root), true)
    const wt = gitAdapter.inspectWorktree(root)
    assert.equal(wt.verified, true)
    assert.ok(wt.head && wt.head.length >= 7)
    assert.ok(wt.branch)
    assert.equal(wt.dirty, false)
    assert.equal(gitAdapter.commitExists(root, wt.head), true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('worktree 绑定：受控/非受控判定，分支不符标 unresolved', () => {
  const b1 = worktree.bindWorktree({ absolutePath: '/nonexistent', branch: 'x', baselineSha: 'y', grantedPaths: [] })
  assert.equal(b1.verified, false)
  assert.equal(b1.unresolved, true)
  assert.equal(worktree.isControlledWorktree(b1), false)
})

test('租约：并发互斥、epoch 递增、释放后可再取（磁盘锁/凭证，不靠进程内 Map）', () => {
  // 新契约 epoch 跨进程持久单调；使用本轮唯一工作树路径，不以固定 '/wt' 的全局计数=1 为期望。
  const dir = mkdtempSync(join(tmpdir(), 'lease-old-api-'))
  try {
    lease.resetLeases()
    const a = lease.acquireLease(dir, { owner: 'run-1', ttlMs: 60000 })
    assert.equal(a.ok, true)
    assert.ok(a.epoch >= 1 && typeof a.token === 'string' && a.token.length > 0, '第一写者得到单调 epoch 与凭据')
    const b = lease.acquireLease(dir, { owner: 'run-2', ttlMs: 60000 })
    assert.equal(b.ok, false)
    assert.equal(b.holder, 'run-1')
    assert.equal(lease.renewLease(dir, { owner: 'run-2' }).ok, false)
    assert.equal(lease.releaseLease(dir, { owner: 'run-2', epoch: a.epoch, token: a.token }).ok, false, '他人不能借赢家回执释放')
    assert.equal(lease.releaseLease(dir, a).ok, true)
    const c = lease.acquireLease(dir, { owner: 'run-2', ttlMs: 60000 })
    assert.equal(c.ok, true)
    assert.equal(c.epoch, a.epoch + 1, '释放后再取 epoch 继续递增，旧 token 不能释放新租约')
    assert.equal(lease.releaseLease(dir, a).ok, false, '旧回执不能释放新一代租约')
    assert.equal(lease.releaseLease(dir, c).ok, true)
  } finally {
    lease.resetLeases()
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
})

// ---------------------------------------------------------------------------
// application/delivery-service 端到端用例
// ---------------------------------------------------------------------------

test('delivery-service（ADR-0014）：自填证据显式拒绝 → observed 受信证据逐轴晋级 → 完成口径', () => {
  const authority = createProvenanceAuthority({ secret: 'engineering-control-test-secret-0123456789abcdef' })
  const svc = createDeliveryService(undefined, { authority })
  const unit = svc.createUnit({ projectId: 'p', title: '支付宝充值', acceptanceCriteria: [{ id: 'AC1' }] })
  // implementation
  svc.recordFacts(unit.id, { worktree: controlledWt })
  let r = svc.advance(unit.id, 'implementation', 'active')
  assert.equal(r.unit.state.implementation, 'active')
  r = svc.advance(unit.id, 'implementation', 'complete')
  assert.equal(r.unit.state.implementation, 'complete')

  // ADR-0014：旧写法「自填 validity:'valid' 证据 + advance passed」必须显式拒绝，不推进、不落为通过依据。
  assert.throws(() => svc.advance(unit.id, 'verification', 'passed', {
    facts: { targetSha: 'abc123', currentSha: 'abc123', evidence: [validEvidence('abc123', ['AC1'])] },
  }), { code: 'UNTRUSTED_EVIDENCE' })
  assert.equal(svc.status(unit.id).state.verification, 'pending')

  // 正确路径：宿主/验证权威签发的 observed 证据 + 验收轮次（绑定 SHA/标准/环境/独立 QA/证据）。
  const observed = authority.issueObserved({
    id: 'ev-obs-1', type: 'test', sourceSystem: 'host-checker', commitSha: 'abc123',
    standardVersion: 'std-1', environmentFingerprint: 'env-A', criterionIds: ['AC1'], artifactDigest: 'sha256:art-1',
  })
  svc.recordEvidence(unit.id, observed)
  const round = svc.recordVerification(unit.id, {
    verificationId: 'ver-1', commitSha: 'abc123', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-independent', independent: true }, evidenceIds: ['ev-obs-1'],
  })
  assert.equal(round.changed, true)
  assert.equal(round.unit.state.verification, 'passed')
  assert.equal(svc.evaluateVerification(unit.id).status, 'passed')
  // 同轮同输入幂等
  const replay = svc.recordVerification(unit.id, {
    verificationId: 'ver-1', commitSha: 'abc123', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-independent', independent: true }, evidenceIds: ['ev-obs-1'],
  })
  assert.equal(replay.idempotent, true)

  // integration：observed 托管事实（实际 mergeSha = 当前 head，CI 检查对象 = 实际 head）。
  const at = new Date().toISOString()
  svc.recordIntegration(unit.id, {
    integrationId: 'int-1', origin: 'observed', source: 'local-git-receipt', repository: 'repo-local', targetBranch: 'main',
    prId: 'local-pr-1', headSha: 'abc123', ciPassed: true, ciCheckedSha: 'abc123', merged: true, mergeSha: 'abc123', observedAt: at,
  })
  r = svc.advance(unit.id, 'integration', 'pr_open')
  assert.equal(r.unit.state.integration, 'pr_open')
  r = svc.advance(unit.id, 'integration', 'merged')
  assert.equal(r.unit.state.integration, 'merged')
  assert.equal(svc.status(unit.id).mergedToMain, true)
  assert.equal(svc.status(unit.id).fullyDelivered, false)

  // release：新部署产生新 deploymentId 并清空 postCheck 指针；自填 passed 布尔值不能推进。
  const dep = svc.recordDeployment(unit.id, {
    environment: 'staging', artifactDigest: 'sha256:art-1', operator: 'release-bot',
    receipt: { id: 'rcpt-1', status: 'deployed', origin: 'observed' }, origin: 'observed',
  })
  assert.equal(dep.unit.state.release, 'deployed')
  svc.recordFacts(unit.id, { postReleaseVerification: { passed: true } })
  assert.throws(() => svc.advance(unit.id, 'release', 'release_verified'), { code: 'MISSING_PREREQUISITE' })
  const postEv = authority.issueObserved({
    id: 'ev-post-1', type: 'test', sourceSystem: 'host-checker', commitSha: 'abc123', standardVersion: 'std-1',
    environmentFingerprint: 'env-A', deploymentId: dep.deploymentId, environment: 'staging', artifactDigest: 'sha256:art-1',
  })
  svc.recordEvidence(unit.id, postEv)
  const pc = svc.recordPostCheck(unit.id, {
    deploymentId: dep.deploymentId, environment: 'staging', artifactDigest: 'sha256:art-1', checks: ['health', 'smoke'], evidenceIds: ['ev-post-1'],
  })
  assert.equal(pc.passed, true)
  r = svc.advance(unit.id, 'release', 'release_verified')
  assert.equal(r.unit.state.release, 'release_verified')
  assert.equal(svc.status(unit.id).fullyDelivered, true)
  assert.ok(svc.repository.audit.length >= 4)
})
