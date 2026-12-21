// workbench/domain/errors.js
// ADR-0009 §7（未知/冲突/过期显式呈现，不推断成功）、§14
// 层：domain — 稳定错误码与错误工厂。
// 职责：为领域不变量与状态转换提供统一错误码，供 application/tools/HTTP 映射，不做字符串匹配。
// 边界：不包含传输层错误格式；不依赖数据库错误文本。

/** 领域错误工厂：带稳定 code 与 details，传输层按 code 映射，不靠字符串匹配。 */
export function domainError(code, message, details) {
  const error = new Error(message || code)
  error.name = 'DomainError'
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

/** 稳定错误码清单（冻结，便于测试与文档对齐）。 */
export const CODES = Object.freeze({
  INVALID: 'INVALID',
  INVALID_TRANSITION: 'INVALID_TRANSITION',       // 状态机非法转换
  MISSING_PREREQUISITE: 'MISSING_PREREQUISITE',   // 晋级前置未满足（SHA/证据/PR 等）
  STALE_EVIDENCE: 'STALE_EVIDENCE',               // 证据绑定的 SHA 已过期
  UNVERIFIED_WORKSPACE: 'UNVERIFIED_WORKSPACE',   // 工作树不可验证（unresolved）
  NEEDS_RECONCILIATION: 'NEEDS_RECONCILIATION',   // 来源缺失/冲突，需对账
  DEPLOYMENT_PROOF_MISMATCH: 'DEPLOYMENT_PROOF_MISMATCH', // 发布验证与本次部署/环境/产物不匹配（ADR-0014）
  UNTRUSTED_EVIDENCE: 'UNTRUSTED_EVIDENCE',       // 自述/未验签/缺来源链的证据不能推进（ADR-0014）
  UNTRUSTED_OBSERVER: 'UNTRUSTED_OBSERVER',       // 非独立 worker/自造执行结果/无签发权威，不能签发 observed
  VERIFICATION_ROUND_CONFLICT: 'VERIFICATION_ROUND_CONFLICT', // 同一 verificationId 输入不一致
  INTEGRATION_RECORD_CONFLICT: 'INTEGRATION_RECORD_CONFLICT', // 同一 integrationId 输入不一致
  BUILD_IDENTITY_MISMATCH: 'BUILD_IDENTITY_MISMATCH', // buildId 与产物/来源不一致
  ROLLBACK_SCHEMA_INCOMPATIBLE: 'ROLLBACK_SCHEMA_INCOMPATIBLE', // 回滚目标与当前数据 schema 不兼容
  CONFLICT: 'CONFLICT',                           // 状态/版本冲突
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  NOT_FOUND: 'NOT_FOUND',
  // ADR-0015：稳定决策错误码（主审批与控制面共用；不得用字符串文案匹配）
  DECISION_EXPIRED: 'DECISION_EXPIRED',           // 已到答复截止；过期状态已先提交
  DECISION_STALE: 'DECISION_STALE',               // 旧批准缺期限/缺范围/目标或标准已变化，须重提
  CONFIRM_REQUIRED: 'CONFIRM_REQUIRED',           // 不可逆/高影响批准缺二次确认
})

export function invalidTransition(from, to, axis) {
  return domainError(CODES.INVALID_TRANSITION,
    '非法状态转换' + (axis ? '（' + axis + '）' : '') + '：' + String(from) + ' → ' + String(to),
    { from, to, axis })
}

export function missingPrerequisite(what, details) {
  return domainError(CODES.MISSING_PREREQUISITE, '晋级前置未满足：' + what, details)
}

export function staleEvidence(detail, details) {
  return domainError(CODES.STALE_EVIDENCE, '证据已过期：' + detail, details)
}

export function unverifiedWorkspace(detail, details) {
  return domainError(CODES.UNVERIFIED_WORKSPACE, '工作树不可验证：' + detail, details)
}

export function needsReconciliation(detail, details) {
  return domainError(CODES.NEEDS_RECONCILIATION, '来源缺失或冲突，需对账：' + detail, details)
}
