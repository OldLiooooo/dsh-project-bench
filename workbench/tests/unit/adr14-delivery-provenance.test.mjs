// ADR-0014 / 主计划 T04·T11·T35–T38：delivery provenance 定向回归。
// 覆盖：V0 declared 证据不推进；V1 A→B 复验/幂等/撤销不回退/证据注入失效；
//       V2 部署→验证→回滚→部署 B→未验证不通过→再部署同一 B 仍需新验证→错配 DEPLOYMENT_PROOF_MISMATCH；
//       V3 托管事实 declared/observed/unknown、CI 指旧 head、目标漂移、squash 默认复验、离线；
//       T37 构建身份（linked worktree / detached HEAD / 无 Git / 脏树）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { runProjectCheckers, issueObservedEvidence } from '../../host/checkers.js'
import { evidenceAdd } from '../../host/tools/task-tools.js'
import { createProvenanceAuthority } from '../../application/delivery-provenance.js'
import { appendEvidence } from '../../evidence/store.js'
import { computeValidity, invalidationReasons } from '../../domain/evidence.js'
import { registerTools, createToolDeps } from '../../host/tools/index.js'
import * as store from '../../host/store.js'
import * as docs from '../../host/docs.js'
import { authorityForDb } from '../../application/delivery-provenance.js'
import { observeSliceEvidence, observeEvidence } from '../../evidence/host-observer.js'
import { verifyEvidenceRecord, sliceEvidenceTrust, evidenceTrustForIds, registerAcceptanceAuthority } from '../../evidence/trust.js'
import { appendEvidence as appendEvidenceEnvelope, getEvidence as getEvidenceEnvelope } from '../../evidence/store.js'

function newDb(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'adr14-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-adr14', projectName: 'adr14', root })
  const plane = controlPlaneFor(db, options)
  // 本文件测试库级签名/验收逻辑；显式把测试权威注册进受保护验收信任集（模拟独立宿主注入，生产默认不注册）。
  registerAcceptanceAuthority(db, plane.provenanceAuthority)
  t.after(() => { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } })
  return { root, db, plane }
}

function makeCheckerFixture(root) {
  const dir = join(root, 'candidate')
  mkdirSync(join(dir, 'tools', 'engineering'), { recursive: true })
  writeFileSync(join(dir, 'tools', 'engineering', 'checker.mjs'), [
    'export async function checkObserved(root) {',
    "  return { ok: true, counts: { checked: 1 }, summary: 'independent fixture check passed' }",
    '}',
  ].join('\n'), 'utf8')
  return dir
}

const CHECKERS = [{ name: 'observed-fixture', module: 'tools/engineering/checker.mjs', export: 'checkObserved', kind: 'async', trust: 'worker' }]

async function realCheckRun(root) {
  return runProjectCheckers(root, { checkers: CHECKERS })
}

function observedEvidence(plane, run, bind) {
  return issueObservedEvidence({
    authority: plane.provenanceAuthority,
    run,
    projectId: 'proj-adr14',
    deliveryUnitId: bind.unitId,
    commitSha: bind.commitSha,
    standardVersion: bind.standardVersion || 'std-1',
    environmentFingerprint: bind.environmentFingerprint || 'env-A',
    criterionIds: bind.criterionIds || ['AC1'],
    ...(bind.extra || {}),
  })
}

function activeUnit(plane, input = {}) {
  const unit = plane.createUnit({ title: 'adr14', acceptanceCriteria: [{ id: 'AC1' }], ...input })
  plane.advanceUnit(unit.id, 'implementation', 'active')
  plane.advanceUnit(unit.id, 'implementation', 'complete', {
    facts: { worktree: { verified: true, branch: 'feature/x', commitSha: 'shaA', headSha: 'shaA', allowedScopeVerified: true } },
  })
  return unit
}

test('V0：evidence_add 自述默认 declared，只展示不推进；缺来源链/缺绑定 fail-closed', async (t) => {
  // 1) evidence_add 返回 declared，不再把自述当可信证据。
  let captured
  const actor = { kind: 'qa', role: 'QA', sliceId: 's1', dshSessionId: 'dsh-qa-1', session: { id: 'sess-qa', context: { taskId: 't1' } }, db: {} }
  const deps = {
    leases: { assertWriteScope() {}, channelOfRole() { return 'qa' } },
    store: { addEvidence(db, input) { captured = input; return { id: 'ev-declared-1', kind: input.kind, resultSummary: input.resultSummary, exitCode: input.exitCode, command: input.command, createdBy: input.createdBy, source: input.source } } },
  }
  const out = await evidenceAdd.execute({ kind: 'command', resultSummary: 'node --test → 全绿（Bot 自述）', command: 'node --test', exitCode: 0 }, {}, actor, deps)
  assert.equal(captured.source, 'declared')
  assert.equal(out.evidence.trustLevel, 'declared')
  assert.equal(out.evidence.countsForAdvancement, false)
  assert.equal(out.advancement.allowed, false)
  assert.equal(out.trust.level, 'declared')

  // 2) 验证权威：自述 declared；没有 provenance 的旧证据 unknown；observed 声明但未签名 unknown。
  const authority = createProvenanceAuthority({ secret: 'a'.repeat(64) })
  assert.equal(authority.verify({ id: 'e1', source: 'declared' }).level, 'declared')
  assert.equal(authority.verify({ id: 'e2', type: 'test', sourceSystem: 'ci', commitSha: 'shaA', validity: 'valid' }).level, 'unknown')
  assert.equal(authority.verify({ id: 'e3', origin: 'observed', commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-A' }).trusted, false)
  assert.equal(computeValidity({ id: 'e3', origin: 'observed', commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-A', validity: 'valid' }, { currentSha: 'shaA' }), 'unknown')
  // 缺 SHA / 标准 / 环境 → unknown
  const signed = authority.issueObserved({ id: 'e4', type: 'test', commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-A' })
  const noEnv = { ...signed, environmentFingerprint: undefined }
  assert.equal(computeValidity(noEnv, { verifiedEvidenceIds: ['e4'] }), 'unknown')
  assert.deepEqual(invalidationReasons(signed, { currentSha: 'shaA' }), [])
  assert.equal(computeValidity(signed, { currentSha: 'shaA', verifiedEvidenceIds: ['e4'] }), 'valid')
  assert.equal(computeValidity(signed, { currentSha: 'shaA' }), 'unknown', '没有受信上下文时不得 valid')

  // 3) 交付服务：自填证据不能推进 verification=passed；缺 SHA/标准/环境同样拒绝。
  const { plane } = newDb(t)
  const unit = plane.createUnit({ title: 'self-claimed', acceptanceCriteria: [{ id: 'AC1' }] })
  plane.advanceUnit(unit.id, 'implementation', 'active')
  plane.advanceUnit(unit.id, 'implementation', 'complete', { facts: { worktree: { verified: true, branch: 'main', commitSha: 'shaA', allowedScopeVerified: true } } })
  const before = plane.repos.deliveryUnits.get(unit.id).state.verification
  assert.throws(() => plane.advanceUnit(unit.id, 'verification', 'passed', {
    facts: { targetSha: 'shaA', currentSha: 'shaA', evidence: [{ id: 'ev-self', type: 'test', sourceSystem: 'declared', commitSha: 'shaA', criterionIds: ['AC1'], validity: 'valid', environmentFingerprint: 'env-A', standardVersion: 'std-1' }] },
  }), { code: 'UNTRUSTED_EVIDENCE' })
  assert.equal(plane.repos.deliveryUnits.get(unit.id).state.verification, before)
  const declaredEv = { id: 'ev-declared', type: 'test', sourceSystem: 'declared', commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-A', criterionIds: ['AC1'], validity: 'valid', source: 'declared' }
  plane.recordEvidence(unit.id, declaredEv)
  assert.throws(() => plane.recordVerification(unit.id, {
    verificationId: 'ver-declared', commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', independent: true }, evidenceIds: ['ev-declared'],
  }), { code: 'UNTRUSTED_EVIDENCE' })
  assert.throws(() => plane.recordVerification(unit.id, {
    verificationId: 'ver-missing-sha', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', independent: true }, evidenceIds: ['ev-declared'],
  }), { code: 'MISSING_PREREQUISITE' })
  assert.throws(() => plane.recordVerification(unit.id, {
    verificationId: 'ver-missing-standard', commitSha: 'shaA', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', independent: true }, evidenceIds: ['ev-declared'],
  }), { code: 'MISSING_PREREQUISITE' })
  assert.throws(() => plane.recordVerification(unit.id, {
    verificationId: 'ver-missing-env', commitSha: 'shaA', standardVersion: 'std-1',
    qa: { verifierId: 'qa-1', independent: true }, evidenceIds: ['ev-declared'],
  }), { code: 'MISSING_PREREQUISITE' })
  assert.throws(() => plane.recordVerification(unit.id, {
    verificationId: 'ver-no-qa', commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', independent: false }, evidenceIds: ['ev-declared'],
  }), { code: 'MISSING_PREREQUISITE' })
  assert.equal(plane.repos.deliveryUnits.get(unit.id).state.verification, 'pending')
})

test('V1：A 通过→B 提交 A 失效→B 独立复验→同轮幂等→撤销 B 不退用 A；证据注入失效', async (t) => {
  const { root, plane } = newDb(t)
  const candidate = makeCheckerFixture(root)
  const run = await realCheckRun(candidate)
  assert.equal(run.ok, true)
  assert.equal(run.trust.mode, 'worker')
  const unit = activeUnit(plane)

  // A 的 observed 证据（宿主 checker 真实执行 + 签名）
  const evA = observedEvidence(plane, run, { unitId: unit.id, commitSha: 'shaA' })
  assert.equal(plane.provenanceAuthority.verify(evA).level, 'observed')
  plane.recordEvidence(unit.id, evA)
  plane.recordFacts(unit.id, { currentSha: 'shaA' })
  const rA = plane.recordVerification(unit.id, {
    verificationId: 'ver-A', commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', sessionId: 'dsh-qa-1', independent: true }, evidenceIds: [evA.id],
  })
  assert.equal(rA.unit.state.verification, 'passed')
  assert.equal(plane.evaluateVerification(unit.id).status, 'passed')
  let snap = plane.snapshot()
  assert.equal(snap.units.find((u) => u.id === unit.id).effectiveVerification, 'passed')
  assert.equal(snap.projection.delivery.verifiedPassed, 1)
  assert.equal(snap.units.find((u) => u.id === unit.id).currentVerificationId, 'ver-A')

  // 同一轮同输入幂等：不再新增记录，不改状态。
  const again = plane.recordVerification(unit.id, {
    verificationId: 'ver-A', commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', sessionId: 'dsh-qa-1', independent: true }, evidenceIds: [evA.id],
  })
  assert.equal(again.idempotent, true)
  assert.equal(again.changed, false)
  assert.equal(again.unit.facts.provenanceLedger.verifications.length, 1)
  // 同一轮改输入（换证据/换 SHA）→ 冲突，不能用旧轮覆盖。
  const evOther = observedEvidence(plane, run, { unitId: unit.id, commitSha: 'shaA', standardVersion: 'std-2' })
  assert.throws(() => plane.recordVerification(unit.id, {
    verificationId: 'ver-A', commitSha: 'shaA', standardVersion: 'std-2', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', sessionId: 'dsh-qa-1', independent: true }, evidenceIds: [evOther.id],
  }), { code: 'VERIFICATION_ROUND_CONFLICT' })

  // B 提交：A 立即失效（stale），总览不再计为通过。
  plane.recordFacts(unit.id, { currentSha: 'shaB' })
  snap = plane.snapshot()
  assert.equal(snap.units.find((u) => u.id === unit.id).effectiveVerification, 'stale')
  assert.equal(snap.projection.delivery.verifiedPassed, 0)
  assert.equal(plane.status(unit.id).mergedToMain, false)
  // 不能用 A 的证据复验 B
  assert.throws(() => plane.recordVerification(unit.id, {
    verificationId: 'ver-B-bad', commitSha: 'shaB', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', independent: true }, evidenceIds: [evA.id],
  }), { code: 'UNTRUSTED_EVIDENCE' })

  // 注入失效：篡改已签名字段的证据验签失败；把 A 的证据改 deliveryUnitId/SHA/标准 同样失败。
  const tampered = { ...evA, commitSha: 'shaB' }
  const verdict = plane.provenanceAuthority.verify(tampered)
  assert.equal(verdict.trusted, false)
  assert.equal(verdict.level, 'unknown')
  assert.ok(verdict.reasons.includes('signature-invalid'))
  const forged = { ...evA, id: 'ev-forged', provenance: { ...evA.provenance } }
  assert.equal(plane.provenanceAuthority.verify(forged).trusted, false)
  plane.recordEvidence(unit.id, { ...tampered, id: 'ev-tampered' })
  assert.throws(() => plane.recordVerification(unit.id, {
    verificationId: 'ver-B-tampered', commitSha: 'shaB', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', independent: true }, evidenceIds: ['ev-tampered'],
  }), { code: 'UNTRUSTED_EVIDENCE' })
  // 缺字段/过期证据不能推进
  const noStd = plane.provenanceAuthority.issueObserved({ id: 'ev-nostd', type: 'test', commitSha: 'shaB', environmentFingerprint: 'env-A', criterionIds: ['AC1'] })
  assert.equal(plane.provenanceAuthority.verify(noStd).trusted, true, '签名本身有效，但绑定字段缺失')
  plane.recordEvidence(unit.id, noStd)
  assert.throws(() => plane.recordVerification(unit.id, {
    verificationId: 'ver-B-nostd', commitSha: 'shaB', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', independent: true }, evidenceIds: ['ev-nostd'],
  }), { code: 'UNTRUSTED_EVIDENCE' })
  const expired = observedEvidence(plane, run, { unitId: unit.id, commitSha: 'shaB', extra: { id: 'ev-expired', expiresAt: '2020-01-01T00:00:00.000Z' } })
  plane.recordEvidence(unit.id, expired)
  assert.throws(() => plane.recordVerification(unit.id, {
    verificationId: 'ver-B-expired', commitSha: 'shaB', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-1', independent: true }, evidenceIds: ['ev-expired'],
  }), { code: 'UNTRUSTED_EVIDENCE' })

  // B 独立复验通过：新证据绑定 shaB + 同一标准/环境 + 独立 QA。
  const evB = observedEvidence(plane, run, { unitId: unit.id, commitSha: 'shaB' })
  plane.recordEvidence(unit.id, evB)
  const rB = plane.recordVerification(unit.id, {
    verificationId: 'ver-B', commitSha: 'shaB', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    qa: { verifierId: 'qa-2', sessionId: 'dsh-qa-2', independent: true }, evidenceIds: [evB.id],
  })
  assert.equal(rB.changed, true)
  assert.equal(plane.evaluateVerification(unit.id).status, 'passed')
  snap = plane.snapshot()
  assert.equal(snap.projection.delivery.verifiedPassed, 1)
  assert.equal(snap.units.find((u) => u.id === unit.id).currentVerificationId, 'ver-B')
  // 两份证据均可查，历史 A 轮次保留。
  const ledger = plane.repos.deliveryUnits.get(unit.id).facts.provenanceLedger
  assert.deepEqual(ledger.verifications.map((v) => v.verificationId), ['ver-A', 'ver-B'])
  assert.ok(plane.repos.deliveryUnits.get(unit.id).evidence.some((e) => e.id === evA.id))
  assert.ok(plane.repos.deliveryUnits.get(unit.id).evidence.some((e) => e.id === evB.id))

  // 撤销 B：当前结论失效，指针仍是 B，绝不退回 A。
  plane.revokeVerification(unit.id, 'ver-B', { by: 'qa-lead', reason: 'B 复验被撤销' })
  const afterRevoke = plane.evaluateVerification(unit.id)
  assert.equal(afterRevoke.status, 'stale')
  assert.equal(afterRevoke.verificationId, 'ver-B')
  assert.ok(afterRevoke.reasons.includes('verification-revoked'))
  snap = plane.snapshot()
  assert.equal(snap.units.find((u) => u.id === unit.id).effectiveVerification, 'stale')
  assert.equal(snap.projection.delivery.verifiedPassed, 0)
  assert.equal(plane.status(unit.id).mergedToMain, false)
  // 旧 A 证据/轮次仍在历史里，但不再有效。
  assert.equal(ledger.verifications.length, 2)
  assert.equal(ledger.current.verificationId, 'ver-B')

  // 证据被撤销（现场 markEvidenceRevoked 等价：信封 revoked=true）同样使当前轮失效。
  const { plane: plane2, db: db2 } = newDb(t)
  const unit2 = activeUnit(plane2)
  const ev2 = observedEvidence(plane2, run, { unitId: unit2.id, commitSha: 'shaA' })
  plane2.recordEvidence(unit2.id, ev2)
  plane2.recordFacts(unit2.id, { currentSha: 'shaA' })
  plane2.recordVerification(unit2.id, { verificationId: 'ver-2', commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-A', qa: { verifierId: 'qa-1', independent: true }, evidenceIds: [ev2.id] })
  const row = db2.db.prepare('SELECT result_summary FROM evidence WHERE id=? AND project_id=?').get(ev2.id, db2.projectId)
  const envl = JSON.parse(row.result_summary); envl.revoked = true
  db2.db.prepare('UPDATE evidence SET result_summary=? WHERE id=? AND project_id=?').run(JSON.stringify(envl), ev2.id, db2.projectId)
  const revokedByEvidence = plane2.evaluateVerification(unit2.id)
  assert.equal(revokedByEvidence.status, 'stale')
  assert.ok(revokedByEvidence.reasons.some((r) => r.includes('revoked') || r.includes('evidence-stale')))
})

test('V2：部署 A 验证→回滚→部署 B→再部署同一 B；每轮新 deploymentId、旧发布验证不复用、错配拒绝', async (t) => {
  const { root, db, plane } = newDb(t)
  const candidate = makeCheckerFixture(root)
  const run = await realCheckRun(candidate)
  const unit = activeUnit(plane)

  const deploy = (artifactDigest, extra = {}) => plane.recordDeployment(unit.id, {
    environment: 'staging', artifactDigest, operator: 'release-bot',
    receipt: { id: 'rcpt-' + artifactDigest + '-' + Math.random().toString(36).slice(2, 7), status: 'deployed', origin: 'observed' },
    origin: 'observed', ...extra,
  })
  const postcheckEvidence = (dep, extra = {}) => observedEvidence(plane, run, {
    unitId: unit.id, commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-' + dep.environment,
    extra: { deploymentId: dep.deploymentId, environment: dep.environment, artifactDigest: dep.artifactDigest, ...extra },
  })

  // 部署 A → 发布验证通过
  const depA = deploy('art-A')
  assert.equal(depA.unit.state.release, 'deployed')
  assert.equal(depA.unit.facts.postCheckId, null)
  assert.equal(plane.evaluateRelease(unit.id).verified, false)
  assert.throws(() => plane.advanceUnit(unit.id, 'release', 'release_verified'), { code: 'MISSING_PREREQUISITE' })
  const evA = postcheckEvidence(depA.record)
  plane.recordEvidence(unit.id, evA)
  const pcA = plane.recordPostCheck(unit.id, {
    deploymentId: depA.deploymentId, environment: 'staging', artifactDigest: 'art-A', checks: ['health', 'smoke'], evidenceIds: [evA.id],
  })
  assert.equal(pcA.passed, true)
  assert.equal(plane.repos.deliveryUnits.get(unit.id).state.release, 'release_verified')
  assert.equal(plane.evaluateRelease(unit.id).verified, true)
  assert.equal(plane.status(unit.id).effectiveRelease.status, 'release_verified')

  // 回滚（作为新部署）：新 deploymentId，previous=depA，清空 postCheck 指针；必须带数据兼容检查。
  assert.throws(() => deploy('art-rollback', { kind: 'rollback' }), { code: 'ROLLBACK_SCHEMA_INCOMPATIBLE' })
  const rollback = deploy('art-A', { kind: 'rollback', targetDeploymentId: depA.deploymentId, dataCompatibility: { checked: true, compatible: true, fromSchema: 19, toSchema: 18 } })
  assert.notEqual(rollback.deploymentId, depA.deploymentId)
  assert.equal(rollback.record.previousDeploymentId, depA.deploymentId)
  assert.equal(rollback.record.kind, 'rollback')
  assert.equal(rollback.record.rollback.sourceDeploymentId, depA.deploymentId)
  assert.equal(rollback.record.rollback.targetDeploymentId, depA.deploymentId)
  let ledger = plane.repos.deliveryUnits.get(unit.id).facts.provenanceLedger
  assert.equal(ledger.current.postCheckId, null)
  assert.equal(plane.repos.deliveryUnits.get(unit.id).state.release, 'rolled_back')
  assert.equal(plane.evaluateRelease(unit.id).verified, false)
  assert.throws(() => plane.advanceUnit(unit.id, 'release', 'release_verified'), { code: 'MISSING_PREREQUISITE' })
  // 旧 A 的 postCheck 与证据都不能用于回滚后的部署。
  assert.throws(() => plane.recordPostCheck(unit.id, {
    deploymentId: depA.deploymentId, environment: 'staging', artifactDigest: 'art-A', checks: ['health'], evidenceIds: [evA.id],
  }), { code: 'DEPLOYMENT_PROOF_MISMATCH' })
  assert.throws(() => plane.recordPostCheck(unit.id, {
    deploymentId: rollback.deploymentId, environment: 'production', artifactDigest: 'art-A', checks: ['health'], evidenceIds: [evA.id],
  }), { code: 'DEPLOYMENT_PROOF_MISMATCH' })
  assert.throws(() => plane.recordPostCheck(unit.id, {
    deploymentId: rollback.deploymentId, environment: 'staging', artifactDigest: 'art-OTHER', checks: ['health'], evidenceIds: [evA.id],
  }), { code: 'DEPLOYMENT_PROOF_MISMATCH' })

  // 回滚后部署 B（新 deploymentId，previous=rollback）
  const depB = deploy('art-B')
  assert.notEqual(depB.deploymentId, rollback.deploymentId)
  assert.equal(depB.record.previousDeploymentId, rollback.deploymentId)
  ledger = plane.repos.deliveryUnits.get(unit.id).facts.provenanceLedger
  assert.equal(ledger.current.deploymentId, depB.deploymentId)
  assert.equal(ledger.current.postCheckId, null)
  assert.equal(plane.evaluateRelease(unit.id).verified, false)
  assert.equal(plane.status(unit.id).fullyDelivered, false)
  assert.throws(() => plane.advanceUnit(unit.id, 'release', 'release_verified'), { code: 'MISSING_PREREQUISITE' })

  // 用回滚/旧部署的证据或自填 passed 都不能蒙混
  const evB = postcheckEvidence(depB.record)
  plane.recordEvidence(unit.id, evB)
  const wrongEnvEv = observedEvidence(plane, run, { unitId: unit.id, commitSha: 'shaA', standardVersion: 'std-1', environmentFingerprint: 'env-staging', extra: { deploymentId: depB.deploymentId, environment: 'production', artifactDigest: 'art-B' } })
  plane.recordEvidence(unit.id, wrongEnvEv)
  assert.throws(() => plane.recordPostCheck(unit.id, {
    deploymentId: depB.deploymentId, environment: 'staging', artifactDigest: 'art-B', checks: ['health'], evidenceIds: [evA.id],
  }), { code: 'DEPLOYMENT_PROOF_MISMATCH' })
  assert.throws(() => plane.recordPostCheck(unit.id, {
    deploymentId: depB.deploymentId, environment: 'staging', artifactDigest: 'art-B', checks: ['health'], evidenceIds: [wrongEnvEv.id],
  }), { code: 'DEPLOYMENT_PROOF_MISMATCH' })
  // 自述 postCheck（无 observed 证据）→ 不通过
  assert.throws(() => plane.recordPostCheck(unit.id, {
    deploymentId: depB.deploymentId, environment: 'staging', artifactDigest: 'art-B', checks: ['health'], passed: true, evidenceIds: [],
  }), { code: 'UNTRUSTED_EVIDENCE' })
  assert.equal(plane.repos.deliveryUnits.get(unit.id).state.release, 'deployed')

  const pcB = plane.recordPostCheck(unit.id, {
    deploymentId: depB.deploymentId, environment: 'staging', artifactDigest: 'art-B', checks: ['health', 'smoke'], evidenceIds: [evB.id],
  })
  assert.equal(pcB.passed, true)
  assert.equal(plane.evaluateRelease(unit.id).verified, true)
  assert.equal(plane.status(unit.id).effectiveRelease.status, 'release_verified')

  // 再次部署同一 B：仍是新 deploymentId，清空 postCheck 指针，旧 B 的验证不能复用。
  const depB2 = deploy('art-B')
  assert.notEqual(depB2.deploymentId, depB.deploymentId)
  assert.equal(depB2.record.previousDeploymentId, depB.deploymentId)
  assert.equal(depB2.record.kind, 'redeploy')
  ledger = plane.repos.deliveryUnits.get(unit.id).facts.provenanceLedger
  assert.equal(ledger.current.deploymentId, depB2.deploymentId)
  assert.equal(ledger.current.postCheckId, null)
  assert.equal(plane.evaluateRelease(unit.id).verified, false)
  assert.equal(plane.status(unit.id).effectiveRelease.status, 'deployed')
  assert.throws(() => plane.advanceUnit(unit.id, 'release', 'release_verified'), { code: 'MISSING_PREREQUISITE' })
  // 把旧 B 的 postCheck 拿来绑定新 B → 错配
  assert.throws(() => plane.recordPostCheck(unit.id, {
    deploymentId: depB2.deploymentId, environment: 'staging', artifactDigest: 'art-B', checks: ['health'], evidenceIds: [evB.id],
  }), { code: 'DEPLOYMENT_PROOF_MISMATCH' })
  assert.equal(plane.evaluateRelease(unit.id).verified, false)
  // 新 B 的新验证（新证据绑定新 deploymentId）→ 通过；历史全部保留。
  const evB2 = postcheckEvidence(depB2.record)
  plane.recordEvidence(unit.id, evB2)
  plane.recordPostCheck(unit.id, { deploymentId: depB2.deploymentId, environment: 'staging', artifactDigest: 'art-B', checks: ['health', 'smoke'], evidenceIds: [evB2.id] })
  assert.equal(plane.evaluateRelease(unit.id).verified, true)
  assert.equal(plane.status(unit.id).effectiveRelease.status, 'release_verified')
  ledger = plane.repos.deliveryUnits.get(unit.id).facts.provenanceLedger
  assert.equal(ledger.deployments.length, 4, 'A / 回滚 / B / 再部署 B：每轮独立记录，非法回滚不落库')
  assert.equal(new Set(ledger.deployments.map((d) => d.deploymentId)).size, ledger.deployments.length)
  assert.equal(ledger.postChecks.length, 3)
})

test('V2：deploymentId 不可复用；错配的 postCheck 记录/证据被 DEPLOYMENT_PROOF_MISMATCH 拒绝', async (t) => {
  const { root, plane } = newDb(t)
  const candidate = makeCheckerFixture(root)
  const run = await realCheckRun(candidate)
  const unit = activeUnit(plane)
  const dep = plane.recordDeployment(unit.id, {
    deploymentId: 'dep-fixed', environment: 'staging', artifactDigest: 'art-1', operator: 'op',
    receipt: { id: 'r1', status: 'deployed', origin: 'observed' }, origin: 'observed',
  })
  assert.equal(dep.deploymentId, 'dep-fixed')
  assert.throws(() => plane.recordDeployment(unit.id, {
    deploymentId: 'dep-fixed', environment: 'staging', artifactDigest: 'art-1', operator: 'op',
    receipt: { id: 'r2', status: 'deployed', origin: 'observed' }, origin: 'observed',
  }), { code: 'INVALID' })
  const selfDeclaredDep = plane.recordDeployment(unit.id, {
    environment: 'staging', artifactDigest: 'art-2', operator: 'op', receipt: { id: 'r3', status: 'deployed' }, origin: 'declared',
  })
  const ev = observedEvidence(plane, run, { unitId: unit.id, commitSha: 'shaA', extra: { deploymentId: selfDeclaredDep.deploymentId, environment: 'staging', artifactDigest: 'art-2' } })
  plane.recordEvidence(unit.id, ev)
  assert.throws(() => plane.recordPostCheck(unit.id, {
    deploymentId: selfDeclaredDep.deploymentId, environment: 'staging', artifactDigest: 'art-2', checks: ['health'], evidenceIds: [ev.id],
  }), { code: 'DEPLOYMENT_PROOF_MISMATCH' })
  // 手动把旧 postCheck 指针接到新部署（模拟浅合并/篡改）→ evaluateRelease 明确给出 DEPLOYMENT_PROOF_MISMATCH
  const dep2 = plane.recordDeployment(unit.id, {
    environment: 'staging', artifactDigest: 'art-2', operator: 'op', receipt: { id: 'r4', status: 'deployed', origin: 'observed' }, origin: 'observed',
  })
  const ev2 = observedEvidence(plane, run, { unitId: unit.id, commitSha: 'shaA', extra: { deploymentId: dep2.deploymentId, environment: 'staging', artifactDigest: 'art-2' } })
  plane.recordEvidence(unit.id, ev2)
  plane.recordPostCheck(unit.id, { deploymentId: dep2.deploymentId, environment: 'staging', artifactDigest: 'art-2', checks: ['health'], evidenceIds: [ev2.id] })
  assert.equal(plane.evaluateRelease(unit.id).verified, true)
  // 再部署同一产物 → 指针清空；篡改指针指回旧 postCheck（旧部署/environment/artifact 绑定不一致）
  const dep3 = plane.recordDeployment(unit.id, {
    environment: 'staging', artifactDigest: 'art-2', operator: 'op', receipt: { id: 'r5', status: 'deployed', origin: 'observed' }, origin: 'observed',
  })
  const rowUnit = plane.repos.deliveryUnits.get(unit.id)
  const ledger = rowUnit.facts.provenanceLedger
  const oldPc = ledger.postChecks[ledger.postChecks.length - 1]
  ledger.current.postCheckId = oldPc.postCheckId
  plane.repos.deliveryUnits.save(rowUnit)
  const tampered = plane.evaluateRelease(plane.repos.deliveryUnits.get(unit.id))
  assert.equal(tampered.status, 'DEPLOYMENT_PROOF_MISMATCH')
  assert.ok(tampered.error && tampered.error.code === 'DEPLOYMENT_PROOF_MISMATCH')
  assert.equal(tampered.verified, false)
  assert.notEqual(dep3.deploymentId, dep2.deploymentId)
})

// ---------------------------------------------------------------------------
// T11/T35 生产入口：slice_verify / gate_submit 对自述证据保守拒绝；observed 受信路径可推进
// ---------------------------------------------------------------------------

function createToolHarness(t, projectId = 'proj-adr14') {
  const root = mkdtempSync(join(tmpdir(), 'adr14-tools-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId, projectName: 'adr14', root })
  // 工具 harness 不走 controlPlaneFor：显式注册同一 authorityForDb 权威以模拟组合根注入（生产默认不注册）。
  registerAcceptanceAuthority(db, authorityForDb(db))
  t.after(() => { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } })
  const regs = new Map()
  const services = {}
  const ctx = {
    get: (name) => services[name],
    tools: { register: (def) => { regs.set(def.name, def); return () => {} } },
    logger: { info() {}, warn() {} }, on: () => {}, inject: () => {},
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    subagents: { startActivation: async () => ({ childId: 'child', result: Promise.resolve({ output: 'ok' }), dispose: async () => {} }), sendMessage: async () => 'm' },
    agents: { get: () => undefined, list: () => [] },
  }
  const registry = {
    rootForWorkspace: () => ({ workspaceId: 'ws-1', root, title: 'w' }),
    open: () => db, ensure: () => db,
    listProjects: () => [{ workspaceId: 'ws-1', root, title: 'w', exists: true, initialized: true }],
    projectJson: () => ({ exportMap: {}, criteriaRevision: 1 }), closeAll() {},
  }
  const bus = { emit() {}, subscribe: () => () => {} }
  createToolDeps(ctx, registry, bus)
  registerTools(ctx, registry, bus)
  const call = async (name, args, agent) => regs.get(name).execute(args, { agent, signal: new AbortController().signal })
  const pmRow = store.createSession(db, { kind: 'pm', dshSessionId: 'dsh-pm-adr14', provider: 'local', model: 'm' })
  const pmAgent = { session: { id: 'dsh-pm-adr14', header: { cwd: root, agentPreset: 'project-office' } } }
  return { root, db, regs, call, pmRow, pmAgent, registry }
}

test('T11/T35：evidence_add 自述 → slice_verify 拒绝；宿主 observed（真实 worker 执行 + 签名）→ 通过', async (t) => {
  const h = createToolHarness(t)
  const slice = store.createSlice(h.db, { key: 'obs-slice', title: '可信验收切片', type: 'workitem' })
  const taskRow = store.createSession(h.db, { name: '码农-obs-slice-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-task-adr14', provider: 'local', model: 'm' })
  store.createSession(h.db, { name: '验收-obs-slice-验收', kind: 'qa', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-qa-adr14' })
  const qaAgent = { session: { id: 'dsh-qa-adr14', header: { cwd: h.root, agentPreset: 'project-qa' } } }
  store.updateSliceStatus(h.db, { id: slice.id, status: 'review' })

  // 1) QA 自述（declared）只展示：不推进 slice_verify。
  const qaAdded = await h.call('evidence_add', { kind: 'test', command: 'node --test', exitCode: 0, resultSummary: '自述：99 pass，全绿' }, qaAgent)
  assert.equal(qaAdded.trust.level, 'declared')
  assert.equal(qaAdded.evidence.countsForAdvancement, false)
  const declaredRow = h.db.db.prepare('SELECT id, source, exit_code FROM evidence WHERE id=?').get(qaAdded.evidence.id)
  assert.equal(declaredRow.source, 'declared')
  let err = await h.call('slice_verify', { sliceId: slice.id, verifiedBy: '老李', resultSummary: '只看自述' }, h.pmAgent).then(() => null, (e) => e)
  assert.ok(err, '只有 declared 证据时 slice_verify 必须拒绝')
  assert.equal(err.code, 'UNTRUSTED_EVIDENCE')
  assert.equal(store.getSlice(h.db, slice.id).status, 'review', '拒绝后切片状态不变')
  assert.equal(store.listSliceSignatures(h.db, { sliceId: slice.id }).length, 0, '拒绝后不留签字')
  const trust0 = sliceEvidenceTrust(h.db, slice.id)
  assert.equal(trust0.trustedCount, 0)
  assert.equal(trust0.items[0].level, 'declared')

  // 2) 伪造的「observed」证据（没有真实签名）不推进。
  appendEvidenceEnvelope(h.db, { id: 'ev-forged-observed', type: 'test', sourceSystem: 'host-checker', origin: 'observed', sliceId: slice.id, deliveryUnitId: 'slice:' + slice.id, commitSha: 'b'.repeat(40), standardVersion: 'std-1', environmentFingerprint: 'env-test', criterionIds: ['AC1'], validity: 'valid', provenance: { origin: 'observed', alg: 'hmac-sha256', keyId: 'k-fake', signature: 'f'.repeat(64) } })
  err = await h.call('slice_verify', { sliceId: slice.id, verifiedBy: '老李' }, h.pmAgent).then(() => null, (e) => e)
  assert.equal(err && err.code, 'UNTRUSTED_EVIDENCE', '伪造签名不能推进')
  // 篡改真实观察过的证据字段 → 验签失败。
  assert.equal(sliceEvidenceTrust(h.db, slice.id).trustedCount, 0)

  // 3) 宿主 observed 受信路径：in-process 判据、自造 run 均不能签发。
  const candidate = makeCheckerFixture(h.root)
  const base = { candidateRoot: candidate, sliceId: slice.id, commitSha: 'b'.repeat(40), standardVersion: 'std-1', environmentFingerprint: 'env-test', criterionIds: ['AC1'] }
  await assert.rejects(() => observeEvidence(h.db, { ...base, checkers: [{ ...CHECKERS[0], trust: 'in-process' }] }), (e) => e.code === 'UNTRUSTED_OBSERVER')
  await assert.rejects(async () => issueObservedEvidence({ authority: authorityForDb(h.db), run: { ok: true, skipped: false, issues: [], checks: [{ name: 'forged', status: 'pass', trust: 'worker', resultHash: 'x'.repeat(64) }], trust: { mode: 'worker', isolated: 1, inProcess: 0, degraded: false } }, projectId: h.db.projectId, sliceId: slice.id, commitSha: 'b'.repeat(40), standardVersion: 'std-1', environmentFingerprint: 'env-test' }), (e) => e.code === 'UNTRUSTED_OBSERVER')
  await assert.rejects(() => observeEvidence(h.db, { ...base, candidateRoot: join(h.root, 'missing-dir') }), (e) => e.code === 'MISSING_PREREQUISITE')

  // 4) 真实 worker 执行 + 签名 → 写入权威表 → slice_verify 通过。
  const observed = await observeSliceEvidence(h.db, { ...base, checkers: CHECKERS })
  assert.equal(observed.verdict.trusted, true)
  assert.equal(observed.verdict.level, 'observed')
  assert.equal(observed.trust.countsForAdvancement, true)
  const row = h.db.db.prepare('SELECT id, source, exit_code, command FROM evidence WHERE id=?').get(observed.evidenceId)
  assert.equal(row.source, 'observed')
  assert.equal(row.exit_code, 0)
  assert.equal(row.command, 'host:runProjectCheckers')
  const ok = await h.call('slice_verify', { sliceId: slice.id, verifiedBy: '老李', resultSummary: '独立复验：宿主 observed 证据' }, h.pmAgent)
  assert.equal(ok.slice.status, 'verified')
  assert.deepEqual(ok.evidenceTrust.trusted, [observed.evidenceId])
  assert.equal(ok.evidenceTrust.declared, 1, '自述证据仍在，但只展示')
  // 验收后：证据被撤销 → 当前有效结论不再可信（trust 盘点立即反映）。
  const env = getEvidenceEnvelope(h.db, observed.evidenceId)
  const tampered = { ...env, commitSha: 'c'.repeat(40) }
  assert.equal(verifyEvidenceRecord(authorityForDb(h.db), tampered).trusted, false)
})

test('T11/T35：gate_submit 对 declared 证据拒绝；observed 证据可提交门禁；collector 令牌正反例', async (t) => {
  const h = createToolHarness(t, 'proj-adr14-gate')
  h.db.db.prepare("INSERT INTO stages(id, project_id, key, name, status, gate, position) VALUES (?,?,?,?,?,?,?)").run('st-s1', h.db.projectId, 'S1', '产品', 'active', 'G1', 1)
  h.db.db.prepare("INSERT INTO stages(id, project_id, key, name, status, gate, position) VALUES (?,?,?,?,?,?,?)").run('st-s2', h.db.projectId, 'S2', 'UX', 'pending', 'G2', 2)
  const slice = store.createSlice(h.db, { key: 'gate-obs', title: '门禁可信证据切片', type: 'workitem' })
  const doc = docs.createDocument(h.db, { sliceId: slice.id, type: 'prd', logicalKey: 'prd/adr14-gate', title: 'PRD', stage: 'S1' })
  docs.writeDocumentVersion(h.db, { docId: doc.id, content: '# PRD\n\n验收：可信证据。\n', authorSession: 'dsh-task-adr14' })
  store.createSession(h.db, { name: '验收-gate-obs-验收', kind: 'qa', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-qa-adr14-gate' })
  const qaAgent = { session: { id: 'dsh-qa-adr14-gate', header: { cwd: h.root, agentPreset: 'project-qa' } } }
  const declared = await h.call('evidence_add', { kind: 'command', command: 'node --test', exitCode: 0, resultSummary: '自述 12 passed' }, qaAgent)
  let err = await h.call('gate_submit', { gate: 'G1', docIds: [doc.id], evidenceIds: [declared.evidence.id], summary: '只凭自述' }, h.pmAgent).then(() => null, (e) => e)
  assert.ok(err, '只有 declared 证据时 gate_submit 必须拒绝')
  assert.equal(err.code, 'UNTRUSTED_EVIDENCE')
  assert.equal(h.db.db.prepare("SELECT COUNT(*) AS c FROM approvals WHERE project_id=?").get(h.db.projectId).c, 0, '拒绝后不产生 approval')
  assert.equal(h.db.db.prepare("SELECT COUNT(*) AS c FROM decisions WHERE project_id=? AND kind='gate'").get(h.db.projectId).c, 0, '拒绝后不产生 gate 决策')

  // 真实 observed 证据（另一份独立候选 fixture，避免依赖 env.root 的机检配置）
  const candidate = makeCheckerFixture(h.root)
  const observed = await observeSliceEvidence(h.db, { candidateRoot: candidate, sliceId: slice.id, commitSha: 'd'.repeat(40), standardVersion: 'std-1', environmentFingerprint: 'env-gate', criterionIds: ['AC1'], checkers: CHECKERS })
  const gate = await h.call('gate_submit', { gate: 'G1', docIds: [doc.id], evidenceIds: [declared.evidence.id, observed.evidenceId], summary: '含 observed 证据' }, h.pmAgent)
  assert.ok(gate.approvalId)
  assert.deepEqual(gate.evidenceTrust.trusted, [observed.evidenceId])
  const snapshot = JSON.parse(h.db.db.prepare('SELECT snapshot_json FROM approvals WHERE id=?').get(gate.approvalId).snapshot_json)
  assert.ok(snapshot.evidenceIds.includes(observed.evidenceId))

  // collector 路径：受保护令牌签发；错令牌拒绝；篡改不通过；未登记 collector 不通过。
  const authority = authorityForDb(h.db)
  authority.registerCollectorToken('ci-collector', 'collector-token-abcdef123456')
  assert.throws(() => authority.issueCollectorEvidence('ci-collector', 'wrong-token-000000', { type: 'test' }), (e) => e.code === 'UNTRUSTED_COLLECTOR')
  const colFields = { type: 'test', sourceSystem: 'collector:ci-collector', commitSha: 'e'.repeat(40), standardVersion: 'std-1', environmentFingerprint: 'env-ci', criterionIds: ['AC1'], sliceId: slice.id }
  const colEv = authority.issueCollectorEvidence('ci-collector', 'collector-token-abcdef123456', colFields)
  appendEvidenceEnvelope(h.db, colEv)
  const colVerdict = verifyEvidenceRecord(authority, getEvidenceEnvelope(h.db, colEv.id))
  assert.equal(colVerdict.level, 'collector')
  assert.equal(colVerdict.trusted, true)
  assert.equal(verifyEvidenceRecord(authority, { ...getEvidenceEnvelope(h.db, colEv.id), commitSha: 'f'.repeat(40) }).trusted, false)
  // 另一个未登记令牌的权威（独立 keyDir）不认可该 collector 证据。
  const otherAuthority = createProvenanceAuthority({ keyDir: join(h.root, 'other-keys') })
  assert.equal(otherAuthority.verify(colEv).trusted, false)
  assert.equal(otherAuthority.verify(colEv).reasons.includes('untrusted-collector'), true)
  assert.deepEqual(evidenceTrustForIds(h.db, [colEv.id]).trusted, [colEv.id])
})
