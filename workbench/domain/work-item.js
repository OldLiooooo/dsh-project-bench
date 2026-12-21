// workbench/domain/work-item.js
// ADR-0009 §5（WorkItem）、§6（Assignment/Run 关系）、§14
// 层：domain — 交付单元内的可执行工作项（纯逻辑）。

import { randomUUID } from 'node:crypto'
import { domainError, CODES } from './errors.js'

export const WORK_ITEM_TYPES = Object.freeze(['implement', 'research', 'design', 'qa', 'security', 'performance', 'review', 'release', 'docs'])

/** 构造 WorkItem（Slice/Task 不得双重代表交付和执行，统一归入此类）。 */
export function makeWorkItem(input) {
  if (!input || !input.title) throw domainError(CODES.INVALID, 'WorkItem 需要 title')
  const type = input.type || 'implement'
  if (!WORK_ITEM_TYPES.includes(type)) throw domainError(CODES.INVALID, 'WorkItem 类型非法：' + type)
  return {
    id: input.id || ('wi-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 8)),
    deliveryUnitId: input.deliveryUnitId,
    title: input.title,
    type,
    status: input.status || 'pending',      // pending | active | done | blocked
    acceptanceCriterionIds: Array.isArray(input.acceptanceCriterionIds) ? input.acceptanceCriterionIds : [],
    dependsOn: Array.isArray(input.dependsOn) ? input.dependsOn : [],
    assignmentId: input.assignmentId,
    createdAt: input.createdAt || new Date().toISOString(),
  }
}

/** 依赖是否满足（下游才可开工）。 */
export function dependenciesMet(item, doneIds) {
  const done = new Set(doneIds || [])
  return (item.dependsOn || []).every((id) => done.has(id))
}
