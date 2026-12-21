// §10 对账器 + §11 Control Room + §4/§10 证据/集成适配 + §12 预算 单元测试（ADR-0009）。
// 运行：node --test --test-isolation=none workbench/tests/unit/control-plane.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

import * as goal from '../../domain/project-goal.js'
import * as wi from '../../domain/work-item.js'
import * as ac from '../../domain/acceptance-criterion.js'
import * as decision from '../../domain/decision.js'
import { createIdMap, schemaState } from '../../storage/migrations.js'
import { writeWithEvent, inTransaction } from '../../storage/transactions.js'
import { buildControlProjection } from '../../storage/projections.js'
import * as evidenceStore from '../../evidence/store.js'
import { createProvenanceAuthority } from '../../application/delivery-provenance.js'
import * as evidenceValidity from '../../evidence/validity.js'
import * as collector from '../../evidence/collector.js'
import { parseProjectCheck, createProjectAdapter } from '../../integrations/project-adapter.js'
import { normalizePrFacts, createGitHostingAdapter } from '../../integrations/git-hosting.js'
import { normalizeDeployment, createDeployAdapter } from '../../integrations/deploy.js'
import * as checks from '../../reconcile/checks.js'
import * as autoFix from '../../reconcile/auto-fix.js'
import { createReconciler } from '../../reconcile/reconciler.js'
import { diagnose, defaultBudget, BUDGET_BLOCKS } from '../../application/context-budget.js'
import { buildControlRoomView } from '../../ui/control-room.js'
import { buildMemoryTree, buildVersionView } from '../../ui/memory-page.js'
import { buildDecisionCards } from '../../ui/decision-queue.js'
import { buildEvidenceView } from '../../ui/evidence-view.js'
import { ProjectDb } from '../../host/db.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------
// domain 骨架
// ---------------------------------------------------------------------------

test('ProjectGoal：构造 + 按 DeliveryUnit 聚合进度（不含工程杂项）', () => {
  const g = goal.makeGoal({ projectId: 'p', title: '充值可消费', deliveryUnitIds: ['du1', 'du2'] })
  assert.equal(g.phase, 'current')
  const units = [
    { id: 'du1', state: { implementation: 'complete', verification: 'passed', integration: 'merged', release: 'not_released' } },
    { id: 'du2', state: { implementation: 'complete', verification: 'pending', integration: 'not_started', release: 'not_released' } },
    { id: 'du3', state: { implementation: 'complete', verification: 'passed', integration: 'merged', release: 'release_verified' } }, // 非关联
  ]
  const p = goal.goalProgress(g, units)
  assert.equal(p.total, 2)
  assert.equal(p.implemented, 2)
  assert.equal(p.verified, 1)
  assert.equal(p.merged, 1)
  assert.equal(p.released, 0)
})

test('WorkItem / AcceptanceCriterion / Decision 构造与判定', () => {
  const item = wi.makeWorkItem({ deliveryUnitId: 'du', title: '实现充值', type: 'implement', dependsOn: ['wi0'] })
  assert.equal(wi.dependenciesMet(item, ['wi0']), true)
  assert.equal(wi.dependenciesMet(item, []), false)
  assert.throws(() => wi.makeWorkItem({ title: 'x', type: 'bogus' }), { code: 'INVALID' })

  const ac1 = ac.makeCriterion({ deliveryUnitId: 'du', description: '资金守恒' })
  assert.equal(ac.isCovered(ac1, [{ id: 'e1', validity: 'valid', criterionIds: [ac1.id], commitSha: 's1' }], { currentSha: 's1' }), true)
  assert.equal(ac.isCovered(ac1, [{ id: 'e1', validity: 'valid', criterionIds: [ac1.id], commitSha: 's1' }], { currentSha: 's2' }), false)

  const d = decision.makeDecision({ projectId: 'p', question: '是否接入第三方支付？', kind: 'product-behavior', irreversible: true })
  assert.equal(decision.needsDoubleConfirm(d), true)
  assert.throws(() => decision.makeOverride({ operator: '人', reason: 'x' }), { code: 'INVALID' })
  assert.ok(decision.makeOverride({ operator: '人', reason: 'x', originalValue: 'pending', sourceFact: 'legacy' }).at)
})

// ---------------------------------------------------------------------------
// storage 骨架
// ---------------------------------------------------------------------------

test('storage：idMap 可重跑、事务+事件原子、schemaState 自检', () => {
  const root = mkdtempSync(join(HERE, '.tmp-cp-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'cp', projectName: 'cp', root })
  try {
    const m = createIdMap()
    m.record('slice', 's1', 'deliveryUnit', 'du1')
    assert.equal(m.lookup('slice', 's1').newId, 'du1')
    m.record('slice', 's1', 'deliveryUnit', 'du1')
    assert.equal(m.all().length, 1)
    const st = schemaState(db)
    assert.equal(st.version, 19)
    assert.equal(st.ok, true)
    const before = db.revision()
    const out = writeWithEvent(db, () => ({ ok: true }), { kind: 'test/atomic' })
    assert.equal(out.result.ok, true)
    assert.equal(db.revision(), before + 1)
    assert.equal(inTransaction(db, () => 42), 42)
  } finally { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } }
})

// ---------------------------------------------------------------------------
// evidence / integrations
// ---------------------------------------------------------------------------

test('evidence（ADR-0014）：信封保留签名；自填 validity 不再有效；observed 验签后才有效；采集规范化 fail-closed', () => {
  const root = mkdtempSync(join(HERE, '.tmp-ev-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'ev', projectName: 'ev', root })
  try {
    const authority = createProvenanceAuthority({ keyDir: join(root, '.project', 'provenance') })
    // 旧路径写入的自填证据：保留原信封字段，但没有签名，validity:'valid' 只是历史自述。
    const e = evidenceStore.appendEvidence(db, {
      id: 'ev1', type: 'test', sourceSystem: 'ci', commitSha: 's1', criterionIds: ['AC1'],
      validity: 'valid', deliveryUnitId: 'du1', standardVersion: 'std-1', environmentFingerprint: 'env-A',
    })
    assert.equal(e.id, 'ev1')
    const got = evidenceStore.getEvidence(db, 'ev1')
    assert.equal(got.type, 'test')
    assert.equal(got.deliveryUnitId, 'du1')
    assert.equal(got.provenance, undefined)
    const list = evidenceStore.listEvidence(db, 'du1')
    assert.equal(list.length, 1)
    const re = evidenceValidity.revalidate(list, { currentSha: 's2' })
    assert.equal(re[0].currentValidity, 'stale')
    // 没有受信上下文（未验签）→ unknown，不算覆盖标准。
    assert.equal(evidenceValidity.criterionCovered(list, 'AC1', { currentSha: 's1' }), false)
    assert.equal(evidenceValidity.criterionCovered(list, 'AC1', { currentSha: 's1', trustOf: () => 'declared' }), false)
    // 受信上下文也不认可没有签名的旧证据（trustOf 只是调用方声明；真实路径由 authority.verify 产生）。
    // 正确路径：宿主验证权威签发 observed 证据 → 验签通过 → valid，覆盖标准。
    const observed = authority.issueObserved({
      id: 'ev-obs', type: 'test', sourceSystem: 'host-checker', commitSha: 's1', criterionIds: ['AC1'],
      standardVersion: 'std-1', environmentFingerprint: 'env-A', deliveryUnitId: 'du1',
    })
    evidenceStore.appendEvidence(db, observed)
    const list2 = evidenceStore.listEvidence(db, 'du1')
    assert.equal(list2.length, 2)
    const trustCtx = { currentSha: 's1', trustOf: (ev) => authority.verify(ev) }
    assert.equal(evidenceValidity.criterionCovered(list2, 'AC1', trustCtx), true)
    assert.equal(evidenceValidity.criterionCovered(list2, 'AC1', { currentSha: 's2', trustOf: (ev) => authority.verify(ev) }), false)
    const sum = evidenceValidity.validitySummary(list2, { currentSha: 's2', trustOf: (ev) => authority.verify(ev) })
    assert.equal(sum.stale, 2)
    const sumOk = evidenceValidity.validitySummary(list2, trustCtx)
    assert.equal(sumOk.valid, 1)
    assert.equal(sumOk.unknown, 1)

    // 采集规范化：缺来源链 → unknown；exitCode 非 0 → stale；只有签名 observed 才 valid。
    const norm = collector.normalizeEvidence({ sourceSystem: 'ci', exitCode: 0, commitSha: 's1', criterionIds: ['AC1'] })
    assert.equal(norm.validity, 'unknown')
    assert.equal(collector.normalizeEvidence({ sourceSystem: 'ci', exitCode: 1 }).validity, 'stale')
    assert.equal(collector.normalizeEvidence(observed, { authority }).validity, 'valid')
    const tampered = collector.normalizeEvidence({ ...observed, commitSha: 's9' }, { authority })
    assert.equal(tampered.validity, 'unknown')
    assert.ok(collector.reuseKey(norm).includes('s1'))
  } finally { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } }
})

test('integrations：项目检查 JSON / PR / 部署 规范化与适配器', async () => {
  const parsed = parseProjectCheck({ ok: true, type: 'test', head: 'sha1', criterionIds: ['AC1'] })
  assert.equal(parsed.exitCode, 0)
  assert.equal(parsed.passed, true)
  const pa = createProjectAdapter({ source: 'lumio-cli', exec: async () => ({ stdout: '{"ok":true,"head":"s1"}', exitCode: 0 }) })
  const r = await pa.runCheck('node verify.mjs')
  assert.equal(r.available, true)
  assert.equal(r.result.commitSha, 's1')

  // ADR-0014：只写 merged/ciPassed 布尔值而没有平台回执来源 → declared（只展示，不推进合入）。
  const pr = normalizePrFacts({ prId: '!419', merged: true, ciPassed: true, mergeSha: 'm1' })
  assert.equal(pr.ci.passed, true)
  assert.equal(pr.trust, 'declared')
  assert.equal(pr.observedAt, null)
  assert.equal(normalizePrFacts({}).trust, 'unknown')
  // 平台回执（queryPr 注入的来源）→ observed，保留实际 head 与 CI 检查对象。
  const gh = createGitHostingAdapter({ queryPr: async () => ({ merged: true, ciPassed: true, mergeSha: 'm2', repository: 'repo-a', targetBranch: 'main', headSha: 'h2', ciCheckedSha: 'h1', observedAt: new Date().toISOString() }) })
  const ghR = await gh.readPr('!419')
  assert.equal(ghR.facts.mergeSha, 'm2')
  assert.equal(ghR.facts.trust, 'observed')
  assert.equal(ghR.facts.actualHead, 'h2')
  assert.equal(ghR.facts.ci.checkedSha, 'h1')
  assert.equal(ghR.facts.ci.matchesHead, false, 'CI 指旧 head 必须显式可见')
  // 平台离线/抛错 → unknown（不沿用旧绿灯）
  const ghDown = createGitHostingAdapter({ queryPr: async () => { throw new Error('offline') } })
  const ghDownR = await ghDown.readPr('!419')
  assert.equal(ghDownR.available, false)
  assert.equal(ghDownR.trust, 'unknown')

  // 部署：自述 deployed/postReleaseVerified 布尔值只展示，不再当作有效发布后验证。
  const dep = normalizeDeployment({ deployed: true, environment: 'prod', postReleaseVerified: true })
  assert.equal(dep.recorded, true)
  assert.equal(dep.origin, 'declared')
  assert.equal(dep.postReleaseVerification.passed, false)
  assert.equal(dep.postReleaseVerification.declaredPassed, true)
  // observed 回执：区分 origin；自填的 postReleaseVerified 依然不算有效证明。
  const depObs = normalizeDeployment({ deployed: true, environment: 'prod', artifactDigest: 'sha256:a', deploymentId: 'd1', receipt: { id: 'r1', status: 'deployed', origin: 'observed' }, origin: 'observed', postReleaseVerified: true })
  assert.equal(depObs.origin, 'observed')
  assert.equal(depObs.postReleaseVerification.passed, false)
  assert.equal(depObs.postReleaseVerification.declaredPassed, true)
  const da = createDeployAdapter({ queryDeployment: async () => ({ deployed: true, postReleaseVerified: false }) })
  const dR = await da.read('v1')
  assert.equal(dR.facts.postReleaseVerification.passed, false)
  const daDown = createDeployAdapter({ queryDeployment: async () => { throw new Error('receiver offline') } })
  const dDown = await daDown.read('v1')
  assert.equal(dDown.available, false)
  assert.equal(dDown.trust, 'unknown')
})

// ---------------------------------------------------------------------------
// §10 对账器
// ---------------------------------------------------------------------------

test('对账检查：六类漂移都能发现', () => {
  const units = [
    { id: 'u1', state: { verification: 'passed', implementation: 'complete', integration: 'not_started', release: 'not_released' }, worktree: null, evidence: [], facts: {} },
    { id: 'u2', state: { verification: 'rejected', implementation: 'active', integration: 'not_started', release: 'not_released' }, worktree: { verified: true }, facts: {} },
    { id: 'u3', state: { verification: 'passed', implementation: 'complete', integration: 'not_started', release: 'not_released' }, worktree: { verified: true, headSha: 's', branch: 'b' }, evidence: [{ id: 'e', commitSha: 'old', validity: 'valid', criterionIds: [] }], facts: { currentSha: 'new' } },
    { id: 'u4', state: { verification: 'pending', implementation: 'active', integration: 'merged', release: 'not_released' }, worktree: { verified: true }, evidence: [], facts: {} },
  ]
  const deliveries = [{ id: 'd1', state: 'merged', mergeSha: null, prRef: '!1' }]
  const runs = [{ id: 'r1', worktree: { unresolved: true, verified: false } }]
  const all = checks.runAllChecks({ units, deliveries, runs })
  const names = new Set(all.map((a) => a.check))
  assert.ok(names.has('verified-missing-delivery'))
  assert.ok(names.has('merged-missing-sha'))
  assert.ok(names.has('stale-evidence'))
  assert.ok(names.has('rejection-no-rework'))
  assert.ok(names.has('unverified-worktree'))
  assert.ok(names.has('state-contradiction'))
  assert.equal(checks.CHECK_NAMES.length, 6)
})

test('对账器：低风险自动修复 + 高风险升级决策 + 审计', async () => {
  const a1 = { id: 'merged-missing-sha:d1', check: 'merged-missing-sha', needsUserDecision: false, subject: 'd1', evidence: { deliveryId: 'd1' }, suggestion: 'x', impact: 'y' }
  const a2 = { id: 'state-contradiction:u3', check: 'state-contradiction', needsUserDecision: true, subject: 'u3', evidence: { unitId: 'u3' }, suggestion: 'z', impact: 'w' }
  const fixed = []
  const audited = []
  const rec = createReconciler({
    loadState: async () => ({ units: [], deliveries: [], runs: [] }),
    facts: { d1: { mergeSha: 'm-fixed' } },
    onFix: (a, p) => fixed.push([a, p]),
    audit: (e) => audited.push(e),
  })
  // 直接测试 auto-fix 与 escalate（reconcile 主循环用 checks 生成，这里验证组合）
  const fix1 = autoFix.tryAutoFix(a1, { facts: { d1: { mergeSha: 'm-fixed' } }, onFix: (a, p) => fixed.push([a, p]) })
  assert.equal(fix1.fixed, true)
  assert.equal(fix1.patch.deliveryMergeSha, 'm-fixed')
  assert.equal(autoFix.isAutoFixable(a2), false)
  const esc = autoFix.escalate(a2)
  assert.equal(esc.kind, 'conflict')
  assert.ok(esc.question.includes('state-contradiction'))
  assert.ok(fixed.length >= 1)
})

// ---------------------------------------------------------------------------
// §12 预算 + §11 UI 视图模型
// ---------------------------------------------------------------------------

test('上下文预算：全部块纳入总量，botMemory 不再是例外', () => {
  const b = defaultBudget()
  assert.equal(BUDGET_BLOCKS.includes('botMemory'), true)
  assert.equal(BUDGET_BLOCKS.includes('toolHistory'), true)
  const d = diagnose({ botMemory: '字'.repeat(100), l0: 'abc', toolHistory: 'x'.repeat(50) })
  assert.equal(d.overHardLimit, false)
  assert.ok(d.total > 0)
  assert.ok(d.usage.botMemory.tokens > 0)
  const over = diagnose({ botMemory: '字'.repeat(100000) }, { hardLimit: 100 })
  assert.equal(over.overHardLimit, true)
  assert.ok(over.overBlocks.includes('botMemory'))
})

test('Control Room / 记忆页 / 决策队列 / 证据视图模型', () => {
  const units = [{ id: 'du1', state: { implementation: 'complete', verification: 'passed', integration: 'merged', release: 'not_released' } }]
  const goals = [{ id: 'g1', title: '充值', deliveryUnitIds: ['du1'] }]
  const runs = [{ id: 'r1', assignmentId: 'a1', status: 'running' }]
  const anomalies = [{ id: 'x', check: 'stale-evidence', severity: 'medium', impact: 'i', suggestion: 's', needsUserDecision: false }]
  const decisions = [{ id: 'd1', status: 'pending', kind: 'risk', question: 'q', options: [], irreversible: true }]
  const view = buildControlRoomView({ goals, units, runs, anomalies, decisions })
  assert.equal(view.goals[0].merged, 1)
  assert.equal(view.inProgress.length, 1)
  assert.equal(view.decisionQueue.length, 1)
  assert.equal(view.anomalies.length, 1)
  assert.equal(view.defaults.anomaliesFirst, true)

  const tree = buildMemoryTree([{ path: 'notes/x', currentVersion: 2, summary: 's', state: 'inferred' }, { path: 'soul', currentVersion: 1, summary: '人格', state: 'inferred' }])
  assert.equal(tree.standing[0].path, 'soul')
  assert.equal(tree.notes.length, 1)
  assert.equal(buildVersionView([{ version: 1, summary: 's', actorKind: 'human', actorId: 'h', causeKind: 'write', createdAt: 't' }])[0].hasDiff, true)

  const cards = buildDecisionCards(decisions)
  assert.equal(cards[0].requiresDoubleConfirm, true)

  const evView = buildEvidenceView([{ id: 'e1', type: 'test', sourceSystem: 'ci', commitSha: 's1', criterionIds: [], createdAt: 't' }], { currentSha: 's2' })
  assert.equal(evView[0].validity, 'stale')
})
