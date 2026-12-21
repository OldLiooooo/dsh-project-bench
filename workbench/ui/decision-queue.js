// workbench/ui/decision-queue.js
// ADR-0009 §11（待用户决策及选项/证据/影响/推荐；不可逆操作二次确认）
// 层：ui — 待决策队列视图模型。

import { needsDoubleConfirm } from '../domain/decision.js'

/** 构造决策卡视图（不可逆标记 + 二次确认要求）。 */
export function buildDecisionCards(decisions) {
  return (decisions || []).filter((d) => d.status === 'pending').map((d) => ({
    id: d.id,
    kind: d.kind,
    question: d.question,
    options: d.options || [],
    recommended: d.recommended,
    consequences: d.consequences,
    evidenceIds: d.evidenceIds || [],
    irreversible: Boolean(d.irreversible),
    requiresDoubleConfirm: needsDoubleConfirm(d),
  }))
}
