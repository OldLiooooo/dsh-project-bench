// workbench/domain/acceptance-criterion.js
// ADR-0009 §5（AcceptanceCriterion）、§7（verification=passed 必须覆盖验收标准）、§14
// 层：domain — 验收标准实体与覆盖判定（纯逻辑）。

import { domainError, CODES } from './errors.js'

/** 构造验收标准（稳定 ID + 版本，绑定 DeliveryUnit）。 */
export function makeCriterion(input) {
  if (!input || !input.description) throw domainError(CODES.INVALID, '验收标准需要 description')
  return {
    id: input.id || ('ac-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)),
    deliveryUnitId: input.deliveryUnitId,
    description: input.description,
    version: input.version || 1,
    evidenceIds: Array.isArray(input.evidenceIds) ? input.evidenceIds : [],
    status: input.status || 'pending',       // pending | covered | waived
    createdAt: input.createdAt || new Date().toISOString(),
  }
}

/** 一组证据是否覆盖该标准（至少一条有效证据声明覆盖）。 */
export function isCovered(criterion, evidence, context) {
  return (evidence || []).some((e) => {
    if (e.validity === 'stale' || e.validity === 'revoked') return false
    if (context && context.currentSha && e.commitSha && e.commitSha !== context.currentSha) return false
    return Array.isArray(e.criterionIds) && e.criterionIds.includes(criterion.id)
  })
}
