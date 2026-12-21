// workbench/ui/evidence-view.js
// ADR-0009 §10（Evidence 结构）、§11（从每个状态结论直达来源证据）
// 层：ui — 证据视图模型。

import { revalidate } from '../evidence/validity.js'

/** 按 DeliveryUnit 构造证据视图（带有效性、绑定 SHA、来源链接）。 */
export function buildEvidenceView(evidenceList, context) {
  return revalidate(evidenceList, context).map((e) => ({
    id: e.id,
    type: e.type,
    sourceSystem: e.sourceSystem,
    sourceRef: e.sourceRef,
    validity: e.currentValidity,
    commitSha: e.commitSha,
    criterionIds: e.criterionIds || [],
    artifactUri: e.artifactUri,
    at: e.createdAt,
  }))
}
