// ADR-0014 / T11：项目目录旁自动生成的本地密钥自签不是独立观察者；未显式注入受保护权威时验收保持关闭。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { appendEvidence } from '../../evidence/store.js'
import { sliceEvidenceTrust, registerAcceptanceAuthority, clearAcceptanceAuthority } from '../../evidence/trust.js'

test('本地同用户密钥自签默认不能推进验收；只有显式注册受保护权威（模拟组合根注入）才可正向验收', () => {
  const root = mkdtempSync(join(tmpdir(), 'adr14-local-denied-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'p-local-denied', projectName: 'deny', root })
  try {
    const plane = controlPlaneFor(db)
    assert.equal(plane.provenanceAuthority.keyFile !== undefined, true)
    assert.equal(plane.provenanceAuthority.trustedForAcceptance, false, '本地自动密钥默认不具验收可信性')
    const unit = plane.createUnit({ title: '受保护验收', acceptanceCriteria: [] })
    plane.advanceUnit(unit.id, 'implementation', 'active')
    plane.advanceUnit(unit.id, 'implementation', 'complete', { facts: { worktree: { verified: true, branch: 'main', commitSha: 'sha-local', headSha: 'sha-local', allowedScopeVerified: true } } })
    plane.recordFacts(unit.id, { currentSha: 'sha-local' })
    // 模拟同用户进程读取本地密钥后直接自签，未经过独立受保护权威注册。
    const selfSigned = plane.provenanceAuthority.issueObserved({
      id: 'ev-local-selfsigned', type: 'test', sourceSystem: 'host-checker', commitSha: 'sha-local', standardVersion: 'std-local',
      environmentFingerprint: 'env-local', criterionIds: [], deliveryUnitId: unit.id, sliceId: 'sl-local',
    })
    appendEvidence(db, selfSigned)
    const verdict = sliceEvidenceTrust(db, 'sl-local')
    assert.equal(verdict.trustedCount, 0, '本地自签不得计 trusted')
    assert.equal(verdict.items[0].reasons.includes('no-authority') || verdict.items[0].reasons.includes('declared-not-independently-observed'), true)
    assert.throws(() => plane.recordVerification(unit.id, {
      verificationId: 'ver-local-denied', commitSha: 'sha-local', standardVersion: 'std-local', environmentFingerprint: 'env-local',
      qa: { verifierId: 'qa-independent-1', independent: true }, evidenceIds: ['ev-local-selfsigned'],
    }), (error) => error && error.code === 'UNTRUSTED_EVIDENCE' && /authority-not-independently-trusted/.test(JSON.stringify(error.details)))
    assert.equal(plane.repos.deliveryUnits.get(unit.id).state.verification, 'pending', '默认关闭时验收状态不推进')

    // 仅有组合根/独立宿主显式注入后才可作本地模拟正向；真实生产仍应注入不可被模型读取的受保护权威。
    registerAcceptanceAuthority(db, plane.provenanceAuthority)
    assert.equal(plane.provenanceAuthority.trustedForAcceptance, true)
    assert.equal(sliceEvidenceTrust(db, 'sl-local').trustedCount, 1, '显式注入后同一验签链可用于本地模拟')
    const ok = plane.recordVerification(unit.id, {
      verificationId: 'ver-local-allowed', commitSha: 'sha-local', standardVersion: 'std-local', environmentFingerprint: 'env-local',
      qa: { verifierId: 'qa-independent-1', independent: true }, evidenceIds: ['ev-local-selfsigned'],
    })
    assert.equal(ok.unit.state.verification, 'passed')
    clearAcceptanceAuthority(db)
  } finally {
    try { db.close() } catch { /* closed */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
  }
})
