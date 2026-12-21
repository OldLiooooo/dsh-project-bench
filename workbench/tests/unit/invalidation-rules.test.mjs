// ADR-0009 §7.1/§7.2 状态语义（verification 不含 stale，stale 由证据派生）
//        + §7.4 证据失效规则（SHA / 环境指纹 / 验收标准版本 / supersede / revoke）
//        + §10 对账检查（stale-evidence）单元测试。
// 运行：node --test --test-reporter=spec --test-isolation=none workbench/tests/unit/invalidation-rules.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

import * as du from '../../domain/delivery-unit.js'
import * as evidenceDomain from '../../domain/evidence.js'
import * as checks from '../../reconcile/checks.js'

// ---------------------------------------------------------------------------
// §7.1 / §7.2 状态语义：verification: pending | passed | rejected；stale 不可人工推进
// ---------------------------------------------------------------------------

test('§7.1 verification 生命周期枚举只有 pending|passed|rejected，不含 stale', () => {
  assert.deepEqual([...du.AXES.verification], ['pending', 'passed', 'rejected'])
  assert.equal(du.AXES.verification.includes('stale'), false)
  assert.equal(du.emptyState().verification, 'pending')
  assert.throws(() => du.assertValidState('verification', 'stale'), { code: 'INVALID' })
})

test('§7.2 禁止人工推进为 stale（正常转换与人工覆盖都不行）', () => {
  assert.throws(() => du.canTransition('verification', 'pending', 'stale'), { code: 'INVALID' })
  assert.throws(() => du.canTransition('verification', 'passed', 'stale'), { code: 'INVALID' })
  assert.throws(() => du.transition(du.emptyState(), 'verification', 'stale', {}, {}), { code: 'INVALID' })
  // 人工覆盖也不能突破枚举：stale 不是生命周期状态
  const override = { override: { operator: '人', reason: '手工标 stale', originalValue: 'passed', sourceFact: 'legacy' } }
  assert.throws(
    () => du.transition({ ...du.emptyState(), verification: 'passed' }, 'verification', 'stale', {}, override),
    { code: 'INVALID' },
  )
  // 合法的相邻转换仍可用（ADR-0009 §7.3）
  assert.equal(du.canTransition('verification', 'pending', 'passed'), true)
  assert.equal(du.canTransition('verification', 'pending', 'rejected'), true)
  assert.equal(du.canTransition('verification', 'passed', 'rejected'), true)
  assert.equal(du.canTransition('verification', 'rejected', 'pending'), true)
  assert.equal(du.canTransition('verification', 'passed', 'pending'), false)
  assert.equal(du.canTransition('verification', 'rejected', 'passed'), false)
})

// ---------------------------------------------------------------------------
// §7.2 派生投影 effectiveVerification(state, evidenceList, context)
// ---------------------------------------------------------------------------

// ADR-0014：有效证据必须带 SHA + 标准 + 环境绑定，并且由验证权威（这里用 trustOf 模拟已验签）认可。
// 下面测的是 domain 的失效规则；来源验签/自述拒绝在 adr14-delivery-provenance.test.mjs 覆盖。
const ev = (over = {}) => ({ id: 'ev-1', type: 'qa', sourceSystem: 'observed', commitSha: 'sha1', validity: 'valid', criterionIds: ['AC1'], standardVersion: 'std-1', environmentFingerprint: 'env-A', ...over })
const tc = (ctx = {}) => ({ trustOf: () => 'observed', ...ctx })
const passedState = () => ({ implementation: 'complete', verification: 'passed', integration: 'not_started', release: 'not_released' })

test('effectiveVerification：非 passed 原值返回，历史遗留的 stale 值原样透传', () => {
  assert.equal(du.effectiveVerification(du.emptyState(), [], {}), 'pending')
  assert.equal(du.effectiveVerification({ ...du.emptyState(), verification: 'rejected' }, [ev()], { currentSha: 'sha2' }), 'rejected')
  assert.equal(du.effectiveVerification({ ...du.emptyState(), verification: 'stale' }, [], {}), 'stale')
})

test('effectiveVerification：passed + 证据仍有效 → passed；SHA 变化 → stale', () => {
  assert.equal(du.effectiveVerification(passedState(), [ev()], tc({ currentSha: 'sha1' })), 'passed')
  assert.equal(du.effectiveVerification(passedState(), [ev()], tc({ currentSha: 'sha2' })), 'stale')
  // 兼容调用方用 targetSha 表示当前被测版本
  assert.equal(du.effectiveVerification(passedState(), [ev()], tc({ targetSha: 'sha2' })), 'stale')
  // ADR-0014：没有受信上下文（无 verifiedEvidenceIds/trustOf）时，自述/未验签证据不算有效 → stale
  assert.equal(du.effectiveVerification(passedState(), [ev()], { currentSha: 'sha1' }), 'stale')
  assert.equal(du.effectiveVerification(passedState(), [ev()], tc({})), 'passed')
})

test('effectiveVerification：环境指纹 / 验收标准版本变化 → stale；相同 → passed', () => {
  const withEnv = ev({ environmentFingerprint: 'env-A' })
  assert.equal(du.effectiveVerification(passedState(), [withEnv], tc({ currentSha: 'sha1', environmentFingerprint: 'env-A' })), 'passed')
  assert.equal(du.effectiveVerification(passedState(), [withEnv], tc({ currentSha: 'sha1', environmentFingerprint: 'env-B' })), 'stale')

  const withVer = ev({ criterionVersions: { AC1: 1 } })
  assert.equal(du.effectiveVerification(passedState(), [withVer], tc({ currentSha: 'sha1', criterionVersions: { AC1: 1 } })), 'passed')
  assert.equal(du.effectiveVerification(passedState(), [withVer], tc({ currentSha: 'sha1', criterionVersions: { AC1: 2 } })), 'stale')
})

test('effectiveVerification：无有效支撑证据（空列表 / 撤销 / supersede / 全部失效）→ stale', () => {
  assert.equal(du.effectiveVerification(passedState(), [], tc({ currentSha: 'sha1' })), 'stale')
  assert.equal(du.effectiveVerification(passedState(), null, tc({ currentSha: 'sha1' })), 'stale')
  assert.equal(du.effectiveVerification(passedState(), [ev({ revoked: true })], tc({ currentSha: 'sha1' })), 'stale')
  // 旧证据被 supersede（stale），但新证据有效 → 仍为 passed
  const oldEv = ev({ id: 'old', supersededBy: 'new' })
  const newEv = ev({ id: 'new', supersedesId: 'old' })
  assert.equal(du.effectiveVerification(passedState(), [oldEv, newEv], tc({ currentSha: 'sha1' })), 'passed')
  // 全部证据都过期 → stale
  assert.equal(du.effectiveVerification(passedState(), [oldEv], tc({ currentSha: 'sha1' })), 'stale')
})

test('effectiveVerification：给出 acceptanceCriteria 时，有效证据必须覆盖全部标准', () => {
  const e1 = ev({ criterionIds: ['AC1'] })
  const e2 = ev({ id: 'ev-2', criterionIds: ['AC1', 'AC2'] })
  assert.equal(du.effectiveVerification(passedState(), [e1], tc({ currentSha: 'sha1', acceptanceCriteria: [{ id: 'AC1' }, { id: 'AC2' }] })), 'stale')
  assert.equal(du.effectiveVerification(passedState(), [e2], tc({ currentSha: 'sha1', acceptanceCriteria: ['AC1', 'AC2'] })), 'passed')
  assert.equal(du.effectiveVerification(passedState(), [e1], tc({ currentSha: 'sha1' })), 'passed')
  // 缺标准或环境绑定 → unknown → 不可推进
  assert.equal(du.effectiveVerification(passedState(), [ev({ standardVersion: undefined, criterionVersions: undefined })], tc({ currentSha: 'sha1' })), 'stale')
  assert.equal(du.effectiveVerification(passedState(), [ev({ environmentFingerprint: undefined })], tc({ currentSha: 'sha1' })), 'stale')
})

test('effectiveVerification：纯函数，不修改状态与证据（含冻结入参）', () => {
  const state = Object.freeze(passedState())
  const evidence = Object.freeze([Object.freeze(ev({ environmentFingerprint: 'env-A' }))])
  const context = Object.freeze({ currentSha: 'sha2', environmentFingerprint: 'env-B' })
  const stateBefore = JSON.stringify(state)
  const evidenceBefore = JSON.stringify(evidence)
  assert.equal(du.effectiveVerification(state, evidence, context), 'stale')
  assert.equal(JSON.stringify(state), stateBefore)
  assert.equal(JSON.stringify(evidence), evidenceBefore)
})

// ---------------------------------------------------------------------------
// §7.4 证据失效规则：invalidationReasons / computeValidity
// ---------------------------------------------------------------------------

test('失效原因：SHA 变化 → sha-changed；SHA 相同/缺失 → 不失效', () => {
  const e = ev()
  assert.deepEqual(evidenceDomain.invalidationReasons(e, { currentSha: 'sha1' }), [])
  assert.deepEqual(evidenceDomain.invalidationReasons(e, { currentSha: 'sha2' }), ['sha-changed'])
  assert.deepEqual(evidenceDomain.invalidationReasons(e, {}), [])
  assert.deepEqual(evidenceDomain.invalidationReasons({ ...ev({ commitSha: undefined }) }, { currentSha: 'sha2' }), [])
  assert.equal(evidenceDomain.computeValidity(e, tc({ currentSha: 'sha2' })), 'stale')
  assert.equal(evidenceDomain.computeValidity(e, tc({ currentSha: 'sha1' })), 'valid')
  // ADR-0014：没有受信上下文时，来源链缺失 → unknown（不再默认 valid）
  assert.equal(evidenceDomain.computeValidity(e, { currentSha: 'sha1' }), 'unknown')
})

test('失效原因：环境指纹变化 → environment-changed（两个字段名都支持；任一侧缺失不失效）', () => {
  const byFp = ev({ environmentFingerprint: 'env-A' })
  const byHash = ev({ environmentFingerprintHash: 'env-A' })
  for (const e of [byFp, byHash]) {
    assert.deepEqual(evidenceDomain.invalidationReasons(e, { currentSha: 'sha1', environmentFingerprint: 'env-A' }), [])
    assert.deepEqual(evidenceDomain.invalidationReasons(e, { currentSha: 'sha1', environmentFingerprint: 'env-B' }), ['environment-changed'])
    // context 未给环境指纹 → 不失效
    assert.deepEqual(evidenceDomain.invalidationReasons(e, { currentSha: 'sha1' }), [])
    assert.equal(evidenceDomain.computeValidity(e, tc({ currentSha: 'sha1', environmentFingerprint: 'env-B' })), 'stale')
    assert.equal(evidenceDomain.computeValidity(e, tc({ currentSha: 'sha1', environmentFingerprint: 'env-A' })), 'valid')
  }
  // evidence 未记录指纹 → 不产生失效原因，但 ADR-0014 下缺环境绑定 → unknown（不可推进）
  const noEnv = ev({ environmentFingerprint: undefined, environmentFingerprintHash: undefined })
  assert.deepEqual(evidenceDomain.invalidationReasons(noEnv, { currentSha: 'sha1', environmentFingerprint: 'env-B' }), [])
  assert.equal(evidenceDomain.computeValidity(noEnv, tc({ currentSha: 'sha1', environmentFingerprint: 'env-B' })), 'unknown')
})

test('失效原因：验收标准版本变化/被移除 → criteria-changed（规则见 domain/evidence.js 注释）', () => {
  // 1) 双方都有版本表：版本不同或标准被移除 → 变化
  const versioned = ev({ criterionVersions: { AC1: 1, AC2: 1 } })
  assert.deepEqual(evidenceDomain.invalidationReasons(versioned, { criterionVersions: { AC1: 1, AC2: 1 } }), [])
  assert.deepEqual(evidenceDomain.invalidationReasons(versioned, { criterionVersions: { AC1: 1, AC2: 2 } }), ['criteria-changed'])
  assert.deepEqual(evidenceDomain.invalidationReasons(versioned, { criterionVersions: { AC1: 1 } }), ['criteria-changed'])
  // context 缺版本表 → 不失效
  assert.deepEqual(evidenceDomain.invalidationReasons(versioned, {}), [])

  // 2) 证据只有 criterionIds，context 有版本表：标准在 context 缺失（被撤销）→ 变化；
  //    标准仍在 context 中时，因证据没有基线版本，不比较版本（不失效）
  const idsOnly = ev({ criterionIds: ['AC1', 'AC2'] })
  assert.deepEqual(evidenceDomain.invalidationReasons(idsOnly, { criterionVersions: { AC1: 1 } }), ['criteria-changed'])
  assert.deepEqual(evidenceDomain.invalidationReasons(idsOnly, { criterionVersions: { AC1: 9, AC2: 7 } }), [])
  // 3) 两侧字段都缺失 → 不失效
  assert.deepEqual(evidenceDomain.invalidationReasons(idsOnly, {}), [])
  assert.equal(evidenceDomain.computeValidity(versioned, { criterionVersions: { AC1: 2, AC2: 1 } }), 'stale')
})

test('失效原因：supersede / marked-stale / revoked 及优先级与组合顺序', () => {
  const base = ev()
  const sup = { ...base, supersededBy: 'ev-2' }
  assert.deepEqual(evidenceDomain.invalidationReasons(sup, { currentSha: 'sha1' }), ['superseded'])
  assert.equal(evidenceDomain.computeValidity(sup, { currentSha: 'sha1' }), 'stale')

  const revoked = { ...base, revoked: true }
  assert.deepEqual(evidenceDomain.invalidationReasons(revoked, { currentSha: 'sha1' }), ['revoked'])
  assert.equal(evidenceDomain.computeValidity(revoked, { currentSha: 'sha1' }), 'revoked')
  assert.equal(evidenceDomain.computeValidity({ ...base, validity: 'revoked' }, { currentSha: 'sha1' }), 'revoked')

  const marked = { ...base, validity: 'stale' }
  assert.deepEqual(evidenceDomain.invalidationReasons(marked, { currentSha: 'sha1' }), ['marked-stale'])
  assert.equal(evidenceDomain.computeValidity(marked, { currentSha: 'sha1' }), 'stale')

  // 多条规则同时命中：原因按固定顺序返回；revoked 优先于 stale
  const everything = {
    ...ev({
      commitSha: 'sha1',
      environmentFingerprint: 'env-A',
      criterionVersions: { AC1: 1 },
      supersededBy: 'ev-2',
      revoked: true,
    }),
  }
  assert.deepEqual(
    evidenceDomain.invalidationReasons(everything, {
      currentSha: 'sha2',
      environmentFingerprint: 'env-B',
      criterionVersions: { AC1: 2 },
    }),
    ['sha-changed', 'environment-changed', 'criteria-changed', 'superseded', 'revoked'],
  )
  assert.equal(
    evidenceDomain.computeValidity(everything, {
      currentSha: 'sha2', environmentFingerprint: 'env-B', criterionVersions: { AC1: 2 },
    }),
    'revoked',
  )
})

test('computeValidity（ADR-0014）：缺 SHA/标准/环境或未受信 → unknown；非法入参不抛错、不修改入参', () => {
  assert.equal(evidenceDomain.computeValidity(ev({ commitSha: undefined }), tc({ requiresSha: true })), 'unknown')
  assert.equal(evidenceDomain.computeValidity(ev(), tc({ requiresSha: true })), 'valid')
  assert.equal(evidenceDomain.computeValidity(ev({ standardVersion: undefined, criterionVersions: undefined }), tc({ currentSha: 'sha1' })), 'unknown')
  assert.equal(evidenceDomain.computeValidity(ev({ environmentFingerprint: undefined }), tc({ currentSha: 'sha1' })), 'unknown')
  assert.equal(evidenceDomain.computeValidity(null, tc({ currentSha: 'sha1' })), 'unknown')
  assert.equal(evidenceDomain.computeValidity(undefined), 'unknown')
  assert.deepEqual(evidenceDomain.invalidationReasons(null, { currentSha: 'sha1' }), [])
  // 没有受信上下文 / context 非法 → unknown（fail-closed）
  assert.equal(evidenceDomain.computeValidity(ev(), null), 'unknown')
  // 证据自带 validity:'valid' 或自报 origin:'observed' 不构成有效
  assert.equal(evidenceDomain.computeValidity(ev({ validity: 'valid', origin: 'observed' }), { currentSha: 'sha1' }), 'unknown')

  const frozenEv = Object.freeze(ev({ environmentFingerprint: 'env-A', criterionVersions: Object.freeze({ AC1: 1 }) }))
  const frozenCtx = Object.freeze({ currentSha: 'sha2', environmentFingerprint: 'env-B', criterionVersions: Object.freeze({ AC1: 2 }) })
  const beforeEv = JSON.stringify(frozenEv)
  const beforeCtx = JSON.stringify(frozenCtx)
  assert.deepEqual(evidenceDomain.invalidationReasons(frozenEv, frozenCtx), ['sha-changed', 'environment-changed', 'criteria-changed'])
  assert.equal(JSON.stringify(frozenEv), beforeEv)
  assert.equal(JSON.stringify(frozenCtx), beforeCtx)
})

// ---------------------------------------------------------------------------
// §10 对账检查：stale-evidence 使用扩展后的失效上下文
// ---------------------------------------------------------------------------

test('对账 checkStaleEvidence：SHA / 环境 / 验收标准变化都能发现并带原因', () => {
  const units = [
    // SHA 变化
    {
      id: 'u-sha',
      state: { verification: 'passed', implementation: 'complete', integration: 'not_started', release: 'not_released' },
      evidence: [ev({ id: 'e-sha', commitSha: 'old-sha' })],
      facts: { currentSha: 'new-sha' },
    },
    // 只有环境指纹（没有 currentSha）也能发现
    {
      id: 'u-env',
      state: { verification: 'passed', implementation: 'complete', integration: 'not_started', release: 'not_released' },
      evidence: [ev({ id: 'e-env', environmentFingerprint: 'env-A' })],
      facts: { environmentFingerprint: 'env-B' },
    },
    // 验收标准版本变化
    {
      id: 'u-crit',
      state: { verification: 'passed', implementation: 'complete', integration: 'not_started', release: 'not_released' },
      evidence: [ev({ id: 'e-crit', criterionVersions: { AC1: 1 } })],
      facts: { currentSha: 'sha1', criterionVersions: { AC1: 2 } },
    },
    // 全部匹配 → 无异常
    {
      id: 'u-ok',
      state: { verification: 'passed', implementation: 'complete', integration: 'not_started', release: 'not_released' },
      evidence: [ev({ id: 'e-ok', environmentFingerprint: 'env-A', criterionVersions: { AC1: 1 } })],
      facts: { currentSha: 'sha1', environmentFingerprint: 'env-A', criterionVersions: { AC1: 1 } },
    },
    // 没有任何上下文事实 → 不做失效判定
    {
      id: 'u-nofacts',
      state: { verification: 'passed', implementation: 'complete', integration: 'not_started', release: 'not_released' },
      evidence: [ev({ id: 'e-nofacts' })],
      facts: {},
    },
  ]

  const found = checks.checkStaleEvidence(units)
  const byUnit = new Map(found.map((a) => [a.subject, a]))
  assert.deepEqual([...byUnit.keys()].sort(), ['u-crit', 'u-env', 'u-sha'])
  for (const a of found) {
    assert.equal(a.check, 'stale-evidence')
    assert.equal(a.severity, 'medium')
    assert.equal(a.needsUserDecision, false)
    assert.equal(a.evidence.unitId, a.subject)
    assert.equal(a.evidence.evidenceIds.length, 1)
    assert.equal(a.evidence.reasons.length, 1)
  }
  assert.deepEqual(byUnit.get('u-sha').evidence.evidenceIds, ['e-sha'])
  assert.deepEqual(byUnit.get('u-sha').evidence.reasons[0].reasons, ['sha-changed'])
  assert.deepEqual(byUnit.get('u-env').evidence.reasons[0].reasons, ['environment-changed'])
  assert.deepEqual(byUnit.get('u-crit').evidence.reasons[0].reasons, ['criteria-changed'])

  // runAllChecks 汇总仍然包含 stale-evidence
  const all = checks.runAllChecks({ units, deliveries: [], runs: [] })
  assert.equal(all.filter((a) => a.check === 'stale-evidence').length, 3)
})

test('对账检查：既有六类 CHECK_NAMES 不变', () => {
  assert.equal(checks.CHECK_NAMES.length, 6)
  assert.deepEqual([...checks.CHECK_NAMES], [
    'verified-missing-delivery', 'merged-missing-sha', 'stale-evidence',
    'rejection-no-rework', 'unverified-worktree', 'state-contradiction',
  ])
})
