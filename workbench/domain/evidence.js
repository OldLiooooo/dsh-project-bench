// workbench/domain/evidence.js
// ADR-0009 §5、§7.2（stale 属于证据有效性派生，不是生命周期状态）、§7.4（失效规则）、
//          §10（Evidence 结构）、§12、§14
// 层：domain — Evidence 实体、不可原地覆盖与 supersede 规则、证据失效判定（纯逻辑）。

import { domainError, CODES } from './errors.js'

export const EVIDENCE_TYPES = Object.freeze([
  'code-check', 'test', 'qa', 'review', 'pr', 'ci', 'merge', 'deployment', 'release-verification',
])
export const VALIDITY = Object.freeze(['valid', 'stale', 'revoked', 'unknown'])

/** 证据最小结构校验（ADR-0009 §10 字段子集）。 */
export function assertEvidenceShape(evidence) {
  if (!evidence || !evidence.id) throw domainError(CODES.INVALID, '证据必须带 id')
  if (!evidence.type || !EVIDENCE_TYPES.includes(evidence.type)) {
    throw domainError(CODES.INVALID, '证据 type 非法：' + String(evidence.type))
  }
  if (!evidence.sourceSystem) throw domainError(CODES.INVALID, '证据必须有 sourceSystem')
  return true
}

/**
 * 失效原因码（ADR-0009 §7.4），数组顺序即 invalidationReasons() 的输出顺序：
 *  - sha-changed          目标 SHA 改变（evidence.commitSha ≠ context.currentSha）
 *  - environment-changed  依赖/环境指纹变化（evidence.environmentFingerprint / environmentFingerprintHash ≠ context.environmentFingerprint）
 *  - criteria-changed     验收标准版本变化或被撤销/移除
 *  - superseded           被新证据 supersede（evidence.supersededBy）
 *  - marked-stale         证据自身已被显式标记 validity='stale'（历史/采集失败留痕，向后兼容）
 *  - revoked              人工撤销（evidence.revoked 或 validity='revoked'）
 */
export const INVALIDATION_REASONS = Object.freeze([
  'sha-changed', 'environment-changed', 'criteria-changed', 'superseded', 'marked-stale', 'revoked', 'expired',
])

/** 标准绑定：显式 standardVersion，或非空 criterionVersions 表（ADR-0014 fail-closed）。 */
export function standardBindingOf(evidence) {
  if (!evidence || typeof evidence !== 'object') return undefined
  if (typeof evidence.standardVersion === 'string' && evidence.standardVersion.trim() !== '') return evidence.standardVersion
  if (evidence.criterionVersions && typeof evidence.criterionVersions === 'object' && Object.keys(evidence.criterionVersions).length > 0) {
    return JSON.stringify(evidence.criterionVersions)
  }
  return undefined
}

/** 环境绑定：environmentFingerprint 或其旧别名 environmentFingerprintHash。 */
export function environmentBindingOf(evidence) {
  if (!evidence || typeof evidence !== 'object') return undefined
  const value = evidence.environmentFingerprint || evidence.environmentFingerprintHash
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * 证据推进所需的绑定字段；缺任一项 → unknown（不可推进）。
 * @returns {string[]} 缺失字段名：commitSha / standard / environment
 */
export function missingEvidenceBindings(evidence) {
  if (!evidence || typeof evidence !== 'object') return ['commitSha', 'standard', 'environment']
  const missing = []
  if (typeof evidence.commitSha !== 'string' || evidence.commitSha.trim() === '') missing.push('commitSha')
  if (standardBindingOf(evidence) === undefined) missing.push('standard')
  if (environmentBindingOf(evidence) === undefined) missing.push('environment')
  return missing
}

/**
 * 可信来源判定（ADR-0014）：只有调用方（验证权威）给出的可信上下文才算数。
 *  - context.verifiedEvidenceIds 含 evidence.id；或
 *  - context.trustOf(evidence) 返回 observed / collector / trusted。
 * 绝不相信证据自己填的 validity:'valid' 或 origin:'observed'。
 */
export function isTrustedEvidence(evidence, context = {}) {
  if (!evidence || typeof evidence !== 'object') return false
  // 自述声明永远不算受信：即使调用方上下文过于宽松，declared 也被拒绝（纵深防御）。
  if (evidence.source === 'declared' || evidence.origin === 'declared') return false
  const ctx = context && typeof context === 'object' ? context : {}
  if (ctx.verifiedEvidenceIds) {
    if (typeof ctx.verifiedEvidenceIds.has === 'function') return ctx.verifiedEvidenceIds.has(evidence.id)
    if (Array.isArray(ctx.verifiedEvidenceIds)) return ctx.verifiedEvidenceIds.includes(evidence.id)
  }
  if (typeof ctx.trustOf === 'function') {
    try {
      const verdict = ctx.trustOf(evidence)
      const level = verdict && typeof verdict === 'object' ? verdict.level : verdict
      return level === 'observed' || level === 'collector' || level === 'trusted'
    } catch { return false }
  }
  return false
}

function present(value) {
  return value !== undefined && value !== null && value !== ''
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 验收标准变化判定（ADR-0009 §7.4-4）。规则（任一侧字段缺失 → 不失效，保持向后兼容）：
 *  1. evidence.criterionVersions 与 context.criterionVersions 都是对象：逐条比较证据记录的标准版本；
 *     context 中该标准版本不同，或该标准已从 context 中缺失（被撤销/移除）→ 变化。
 *  2. 证据只声明 criterionIds（没有 criterionVersions），而 context.criterionVersions 是对象：
 *     证据覆盖的任一标准在 context 中缺失（被撤销/移除）→ 变化；
 *     证据未记录基线版本，无法判断版本是否变化，因此不做版本比较。
 *  3. 其他情况（无 context.criterionVersions 或无任何标准字段）→ 不失效。
 */
function criteriaChanged(evidence, context) {
  const ctxVersions = context.criterionVersions
  if (!isRecord(ctxVersions)) return false
  const evVersions = evidence.criterionVersions
  if (isRecord(evVersions)) {
    for (const id of Object.keys(evVersions)) {
      if (!Object.prototype.hasOwnProperty.call(ctxVersions, id)) return true
      if (ctxVersions[id] !== evVersions[id]) return true
    }
    return false
  }
  if (Array.isArray(evidence.criterionIds)) {
    for (const id of evidence.criterionIds) {
      if (!Object.prototype.hasOwnProperty.call(ctxVersions, id)) return true
    }
  }
  return false
}

/**
 * 列出证据在当前上下文下的失效原因（ADR-0009 §7.4）。
 * 纯函数：不抛错、不修改 evidence/context；任一侧字段缺失 → 对应规则不触发。
 * @param {object} evidence
 * @param {object} [context] { currentSha, environmentFingerprint, criterionVersions, requiresSha }
 * @returns {string[]} 失效原因数组（空数组表示未失效）
 */
export function invalidationReasons(evidence, context = {}) {
  if (!evidence || typeof evidence !== 'object') return []
  const ctx = context && typeof context === 'object' ? context : {}
  const reasons = []

  // 1. 目标 SHA 改变：证据声明了 commitSha，而当前被测 SHA 不同 → sha-changed。
  if (present(evidence.commitSha) && present(ctx.currentSha) && evidence.commitSha !== ctx.currentSha) {
    reasons.push('sha-changed')
  }

  // 3. 依赖/环境指纹变化：证据记录了指纹，且当前上下文给出了不同的指纹 → environment-changed。
  const evEnv = present(evidence.environmentFingerprint)
    ? evidence.environmentFingerprint
    : evidence.environmentFingerprintHash
  if (present(evEnv) && present(ctx.environmentFingerprint) && evEnv !== ctx.environmentFingerprint) {
    reasons.push('environment-changed')
  }

  // 4. 验收标准变化。
  if (criteriaChanged(evidence, ctx)) reasons.push('criteria-changed')

  // 5. supersede / 显式标记 stale / 人工撤销。
  if (evidence.supersededBy) reasons.push('superseded')
  if (evidence.validity === 'stale') reasons.push('marked-stale')
  if (evidence.revoked || evidence.validity === 'revoked') reasons.push('revoked')

  // 6. 过期：证据自带 expiresAt/validUntil，且当前时间已过（没给 now 用真实时钟；过期不可推进）。
  const expiresAt = evidence.expiresAt || evidence.validUntil
  if (present(expiresAt)) {
    const limit = Date.parse(expiresAt)
    const nowMs = ctx.now !== undefined ? Date.parse(ctx.now) : Date.now()
    if (Number.isFinite(limit) && Number.isFinite(nowMs) && nowMs > limit) reasons.push('expired')
  }

  return reasons
}

/**
 * 计算证据有效性（ADR-0009 §7.4 + ADR-0014）。
 * 纯函数：不修改证据、不抛错，只返回判定。
 * 优先级：revoked → stale（SHA/环境/标准变化、supersede、过期…）→ unknown（缺 SHA/标准/环境绑定、
 * 无验证链/未验签/自述证据）→ valid（只有受信上下文 verifiedEvidenceIds/trustOf 认可的才算）。
 * 旧的 validity:'valid' 只是历史自述，不再单独构成有效。
 * @param {object} evidence
 * @param {object} [context] { currentSha, environmentFingerprint, criterionVersions, now?, requiresSha?,
 *                              verifiedEvidenceIds?, trustOf? }
 */
export function computeValidity(evidence, context = {}) {
  if (!evidence || typeof evidence !== 'object') return 'unknown'
  const ctx = context && typeof context === 'object' ? context : {}
  const reasons = invalidationReasons(evidence, ctx)
  if (reasons.includes('revoked')) return 'revoked'
  if (reasons.length > 0) return 'stale'
  if (missingEvidenceBindings(evidence).length > 0) return 'unknown'
  if (!isTrustedEvidence(evidence, ctx)) return 'unknown'
  return 'valid'
}

/** 一组证据中，判定是否覆盖某条验收标准且有效。 */
export function coversCriterion(evidence, criterionId, context) {
  const validity = computeValidity(evidence, context)
  return validity === 'valid' && Array.isArray(evidence.criterionIds) && evidence.criterionIds.includes(criterionId)
}

/**
 * 用新证据 supersede 旧证据（返回新记录，不改旧记录）。
 */
export function supersede(oldEvidence, newEvidence) {
  assertEvidenceShape(newEvidence)
  return {
    ...newEvidence,
    supersedesId: oldEvidence.id,
    createdAt: newEvidence.createdAt || new Date().toISOString(),
  }
}
