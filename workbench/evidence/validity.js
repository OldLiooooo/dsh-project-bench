// workbench/evidence/validity.js
// ADR-0009 §7（代码 SHA 改变后依赖旧 SHA 的证据自动成为 stale）、§10（validity、supersedes_id）
// 层：evidence — 证据有效性计算（复用 domain/evidence.js 的纯逻辑 + 批量判定）。

import { computeValidity, coversCriterion } from '../domain/evidence.js'

/** 批量重算证据有效性（不修改原证据，返回带 currentValidity 的投影）。 */
export function revalidate(evidenceList, context = {}) {
  return (evidenceList || []).map((e) => ({
    ...e,
    currentValidity: computeValidity(e, context),
  }))
}

/** 某条验收标准是否被有效证据覆盖。 */
export function criterionCovered(evidenceList, criterionId, context) {
  return (evidenceList || []).some((e) => coversCriterion(e, criterionId, context))
}

/** 统计有效性分布（面板/对账用）。 */
export function validitySummary(evidenceList, context) {
  const summary = { valid: 0, stale: 0, revoked: 0, unknown: 0 }
  for (const e of revalidate(evidenceList, context)) {
    summary[e.currentValidity] = (summary[e.currentValidity] || 0) + 1
  }
  return summary
}
