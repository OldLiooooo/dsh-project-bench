// workbench/domain/delivery-unit.js
// ADR-0009 §5（DeliveryUnit 聚合根）、§7（四轴状态与 8 条晋级规则）、§14
// 层：domain — 可独立验收、合入、发布的交付单元及其状态机。纯逻辑，不依赖 I/O。
// 职责：维护 implementation / verification / integration / release 四条独立状态轴与合法转换；
//       校验晋级前置（Worktree/Branch/SHA、精确被测 SHA、PR/CI/merge SHA、发布验证）。
// 边界：不读写数据库，不调用外部系统；事实采集由 application / integrations 提供。

import {
  domainError, CODES, invalidTransition, missingPrerequisite, staleEvidence, needsReconciliation,
} from './errors.js'
import { computeValidity } from './evidence.js'

/**
 * 四轴状态枚举（ADR-0009 §7.1）。
 * 注意：verification 只有 pending|passed|rejected；stale 属于证据有效性轴（§7.2），
 * 不是生命周期状态，不能人工推进，只能由 effectiveVerification() 从证据派生。
 */
export const AXES = Object.freeze({
  implementation: Object.freeze(['pending', 'active', 'complete', 'blocked']),
  verification: Object.freeze(['pending', 'passed', 'rejected']),
  integration: Object.freeze(['not_started', 'pr_open', 'merged', 'conflict']),
  release: Object.freeze(['not_released', 'deployed', 'release_verified', 'rolled_back']),
})

/** 合法的相邻/跳转转换（未列出的均视为非法，除非显式人工覆盖）。 */
const ALLOWED = Object.freeze({
  implementation: Object.freeze({
    pending: ['active', 'blocked'],
    active: ['complete', 'blocked', 'pending'],
    blocked: ['active', 'pending'],
    complete: [], // 终态：要重做必须新建 Run/WorkItem，不回退
  }),
  verification: Object.freeze({
    pending: ['passed', 'rejected'],
    passed: ['rejected'],                 // 复验 QA 否定结论；SHA/环境/标准变化不改状态，由 effectiveVerification 派生 stale
    rejected: ['pending'],                // 返工后重新验收（先回 pending 再判）
  }),
  integration: Object.freeze({
    not_started: ['pr_open', 'conflict', 'merged'], // 外部事实可乱序到达（已合入、缺验收），如实登记
    pr_open: ['merged', 'conflict', 'not_started'],
    conflict: ['pr_open', 'not_started'],
    merged: [], // 终态
  }),
  release: Object.freeze({
    not_released: ['deployed', 'rolled_back'],
    deployed: ['release_verified', 'rolled_back', 'deployed'], // 同状态重部署是新记录
    release_verified: ['rolled_back', 'deployed'],   // 新部署/回滚都会使旧发布验证失效
    rolled_back: ['deployed', 'release_verified'],    // 回滚后的新部署须重新验证
  }),
})

export function emptyState() {
  return {
    implementation: 'pending',
    verification: 'pending',
    integration: 'not_started',
    release: 'not_released',
  }
}

/** 校验状态值合法；未知值（unknown）显式报错，不推断成功。 */
export function assertValidState(axis, value) {
  const allowed = AXES[axis]
  if (!allowed) throw domainError(CODES.INVALID, '未知状态轴：' + axis)
  if (value === undefined || value === null) return allowed[0]
  if (!allowed.includes(value)) {
    throw domainError(CODES.INVALID, '状态轴 ' + axis + ' 的非法值：' + String(value), { axis, value, allowed })
  }
  return value
}

/**
 * 校验一次状态转换是否合法（纯判断，不改对象）。
 * @returns {boolean}
 */
export function canTransition(axis, from, to) {
  assertValidState(axis, from)
  assertValidState(axis, to)
  const targets = ALLOWED[axis][from] || []
  return targets.includes(to)
}

/**
 * 晋级规则 1：implementation=complete 前置。
 * 必须绑定受控 Worktree、Branch、Commit SHA。
 */
export function checkImplementationComplete(worktree) {
  if (!worktree || !worktree.verified) {
    throw missingPrerequisite('implementation=complete 需要受控（verified）工作树', { worktree })
  }
  if (!worktree.branch) throw missingPrerequisite('implementation=complete 需要 branch', { worktree })
  if (!worktree.commitSha) throw missingPrerequisite('implementation=complete 需要 commit SHA', { worktree })
  if (!worktree.allowedScopeVerified) {
    throw missingPrerequisite('implementation=complete 需要授权路径校验通过', { worktree })
  }
  return true
}

/**
 * 晋级规则 2 + 4：verification=passed 前置。
 * 必须有覆盖验收标准的证据，且绑定精确被测 SHA；SHA 变化则旧证据 stale。
 */
export function checkVerificationPassed(input) {
  const { evidence = [], acceptanceCriteria = [], targetSha, currentSha } = input
  if (!targetSha) throw missingPrerequisite('verification=passed 需要 targetSha（被测版本）')
  if (currentSha && currentSha !== targetSha) {
    throw staleEvidence('被测 SHA ' + targetSha + ' 与当前 HEAD ' + currentSha + ' 不一致', { targetSha, currentSha })
  }
  if (!Array.isArray(evidence) || evidence.length === 0) {
    throw missingPrerequisite('verification=passed 需要至少一条绑定被测 SHA 且有效的证据', { targetSha, evidenceCount: 0 })
  }
  // ADR-0014：有效性必须由 computeValidity 判定（缺 SHA/标准/环境、未验签/自述证据 → unknown，不是 valid）。
  const validityCtx = {
    currentSha: targetSha,
    environmentFingerprint: input.environmentFingerprint,
    criterionVersions: input.criterionVersions,
    verifiedEvidenceIds: input.verifiedEvidenceIds,
    trustOf: input.trustOf,
    now: input.now,
  }
  const valid = evidence.filter((e) => e && e.commitSha === targetSha && computeValidity(e, validityCtx) === 'valid')
  if (valid.length === 0) {
    throw missingPrerequisite('verification=passed 需要至少一条绑定被测 SHA 且有效的证据', { targetSha, evidenceCount: evidence.length })
  }
  // 每条验收标准都要被某条有效证据覆盖
  const covered = new Set()
  for (const e of valid) for (const id of (e.criterionIds || [])) covered.add(id)
  const missing = acceptanceCriteria.filter((c) => {
    const id = typeof c === 'string' ? c : c.id
    return id && !covered.has(id)
  })
  if (missing.length > 0) {
    throw missingPrerequisite('verification=passed 有 ' + missing.length + ' 条验收标准未被证据覆盖', { missing })
  }
  return true
}

/**
 * 晋级规则 3：verification=rejected 必须关联问题或返工 WorkItem。
 */
export function checkVerificationRejected(input) {
  const { reworkWorkItemId, issueIds = [] } = input || {}
  if (!reworkWorkItemId && issueIds.length === 0) {
    throw missingPrerequisite('verification=rejected 必须关联问题或返工 WorkItem', { input })
  }
  return true
}

/**
 * 晋级规则 5：integration=merged 前置。
 * 必须能从代码托管系统确认 PR、CI 和 merge SHA。
 */
export function checkIntegrationMerged(input) {
  const { pr, ci, mergeSha } = input || {}
  if (!pr || !pr.merged) throw missingPrerequisite('integration=merged 需要已合并的 PR', { pr })
  if (!ci || !ci.passed) throw missingPrerequisite('integration=merged 需要 CI 通过', { ci })
  if (!mergeSha) throw missingPrerequisite('integration=merged 需要 merge SHA', { mergeSha })
  // ADR-0014 T36：CI 必须针对实际 head/合并对象，不能拿旧 head 的绿灯充数。
  const checked = ci.checkedSha || ci.headSha
  const head = pr.headSha || input.actualHead
  if (checked && head && checked !== head) {
    throw staleEvidence('CI 检查对象 ' + checked + ' 不是当前 head ' + head, { checkedSha: checked, headSha: head })
  }
  if (input.trust && input.trust !== 'observed' && input.trust !== 'collector') {
    throw missingPrerequisite('integration=merged 需要 observed/受信 collector 的托管事实（当前 ' + input.trust + '）', { trust: input.trust })
  }
  return true
}

/**
 * 晋级规则 6：release=release_verified 前置。
 * ADR-0014 T38：发布验证必须绑定本次 deploymentId + environment + artifactDigest；
 * 缺失或错配 → DEPLOYMENT_PROOF_MISMATCH。没有绑定字段的旧布尔值不再算发布后验证。
 */
export function checkReleaseVerified(input) {
  const { deployment, postReleaseVerification } = input || {}
  if (!deployment || !deployment.recorded) throw missingPrerequisite('release=release_verified 需要部署记录', { deployment })
  if (!deployment.deploymentId || !deployment.environment || !deployment.artifactDigest) {
    throw missingPrerequisite('release=release_verified 需要带 deploymentId/environment/artifactDigest 的部署记录', { deployment })
  }
  const check = postReleaseVerification
  if (!check || typeof check !== 'object') {
    throw domainError(CODES.DEPLOYMENT_PROOF_MISMATCH, '发布后验证缺失：必须绑定本次部署、环境与产物摘要', { deploymentId: deployment.deploymentId })
  }
  const mismatch = check.deploymentId !== deployment.deploymentId
    || check.environment !== deployment.environment
    || check.artifactDigest !== deployment.artifactDigest
  if (mismatch) {
    throw domainError(CODES.DEPLOYMENT_PROOF_MISMATCH, 'DEPLOYMENT_PROOF_MISMATCH：发布验证绑定的是另一次部署/环境/产物', {
      expected: { deploymentId: deployment.deploymentId, environment: deployment.environment, artifactDigest: deployment.artifactDigest },
      actual: { deploymentId: check.deploymentId, environment: check.environment, artifactDigest: check.artifactDigest },
    })
  }
  if (check.passed !== true) {
    throw missingPrerequisite('release=release_verified 需要本次部署的发布后验证通过', { postReleaseVerification: check })
  }
  return true
}

/**
 * 晋级规则 7：来源缺失/冲突 → needs_reconciliation，不推断成功。
 */
export function assertSourceKnown(value, what) {
  if (value === undefined || value === null || value === 'unknown') {
    throw needsReconciliation(what, { value })
  }
  return value
}

/**
 * 应用一次状态转换（纯函数，返回新 state + 审计信息，不改入参）。
 * @param {object} state 当前四轴状态
 * @param {string} axis 状态轴
 * @param {string} to 目标状态
 * @param {object} facts 晋级事实（worktree / evidence / pr / deployment 等）
 * @param {object} options { override?:{operator,reason,originalValue,sourceFact} }
 */
export function transition(state, axis, to, facts, options = {}) {
  const from = assertValidState(axis, state && state[axis])
  assertValidState(axis, to)
  if (from === to) return { state: { ...state, [axis]: to }, changed: false, override: false }

  let override = false
  if (!canTransition(axis, from, to)) {
    const o = options.override
    if (!o || !o.operator || !o.reason) throw invalidTransition(from, to, axis)
    // 规则 8：人工覆盖必须记录操作者、理由、时间、原值与来源事实。
    override = true
  }

  // 晋级前置校验（无论正常转换还是人工覆盖都要显式留痕，覆盖时不阻断但记录缺失）
  const prereq = {
    implementation: () => to === 'complete' ? checkImplementationComplete(facts && facts.worktree) : null,
    verification: () => {
      if (to === 'passed') return checkVerificationPassed(facts || {})
      if (to === 'rejected') return checkVerificationRejected(facts || {})
      return null
    },
    integration: () => to === 'merged' ? checkIntegrationMerged(facts || {}) : null,
    release: () => to === 'release_verified' ? checkReleaseVerified(facts || {}) : null,
  }[axis]
  let missing = null
  if (prereq) {
    try { prereq() } catch (error) {
      if (!override) throw error
      missing = { code: error.code, message: error.message }
    }
  }

  const next = { ...state, [axis]: to }
  return {
    state: next,
    changed: true,
    override,
    missingPrerequisite: missing,
    audit: {
      axis, from, to, override,
      operator: override ? options.override.operator : undefined,
      reason: override ? options.override.reason : undefined,
      originalValue: from,
      sourceFact: options.override && options.override.sourceFact,
      at: options.at || new Date().toISOString(),
    },
  }
}

/**
 * 派生投影：verification 的「当前是否仍有效」（ADR-0009 §7.2 `verification_effective: passed｜stale`）。
 * stale 不在生命周期枚举里：仅当 state.verification==='passed' 但支撑证据在当前上下文下不再有效时派生为 'stale'，
 * 否则返回 state.verification 原值（pending / rejected / passed；历史遗留的 'stale' 值也原样返回）。
 *
 * 支撑证据 = evidenceList 中 computeValidity(e, context)==='valid' 的证据：
 *  - 一条有效证据都没有（含列表为空）→ 'stale'（保守默认，不推断成功）；
 *  - context.acceptanceCriteria 给出时，有效证据必须覆盖全部验收标准（按 evidence.criterionIds），否则 → 'stale'；
 *  - 其余 → 'passed'。被 supersede 的旧证据虽为 stale，但新证据有效时仍判 passed。
 *
 * @param {object} state 四轴状态（只读，不修改）
 * @param {object[]} evidenceList 该交付单元的支撑证据（只读，不修改）
 * @param {object} [context] { currentSha?, targetSha?(currentSha 别名), environmentFingerprint?,
 *                              criterionVersions?, acceptanceCriteria?, requiresSha? }
 * @returns {string} 原值或 'stale'
 */
export function effectiveVerification(state, evidenceList, context = {}) {
  const raw = state && state.verification
  if (raw !== 'passed') return raw
  const ctx = context && typeof context === 'object' ? context : {}
  // 允许调用方以 targetSha 表示「当前被测版本」（与 checkVerificationPassed 的入参口径一致）
  const effectiveCtx = (ctx.currentSha === undefined || ctx.currentSha === null) && ctx.targetSha !== undefined && ctx.targetSha !== null
    ? { ...ctx, currentSha: ctx.targetSha }
    : ctx
  const evidence = Array.isArray(evidenceList) ? evidenceList : []
  const valid = evidence.filter((e) => computeValidity(e, effectiveCtx) === 'valid')
  if (valid.length === 0) return 'stale'
  const criteria = Array.isArray(effectiveCtx.acceptanceCriteria) ? effectiveCtx.acceptanceCriteria : null
  if (criteria && criteria.length > 0) {
    const covered = new Set()
    for (const e of valid) for (const id of (e && Array.isArray(e.criterionIds) ? e.criterionIds : [])) covered.add(id)
    const missing = criteria.filter((c) => {
      const id = typeof c === 'string' ? c : (c && c.id)
      return id && !covered.has(id)
    })
    if (missing.length > 0) return 'stale'
  }
  return 'passed'
}

/** 交付是否"完成"：四轴都到各自终态（merged + release_verified）。用于进度统计，不替代单轴判断。 */
export function isFullyDelivered(state) {
  return state.implementation === 'complete'
    && state.verification === 'passed'
    && state.integration === 'merged'
    && state.release === 'release_verified'
}

/** 是否可交付（进入主线）：实现完成 + 验收通过 + 已合入；发布状态单独看。 */
export function isMergedToMain(state) {
  return state.implementation === 'complete'
    && state.verification === 'passed'
    && state.integration === 'merged'
}
