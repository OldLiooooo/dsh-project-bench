// workbench/bots/assignment.js
// ADR-0009 §5（Assignment：Bot 对 WorkItem 的持续责任关系）、§6（Assignment 与 Run）
// 层：bots — Assignment 实体构造与校验（记录语义；用例在 application/assignment-service.js）。

import { domainError, CODES } from '../domain/errors.js'

/** 构造 Assignment 记录（持续责任关系，不等于一次 Run）。 */
export function makeAssignment(input) {
  if (!input || !input.workItemId) throw domainError(CODES.INVALID, 'Assignment 需要 workItemId')
  if (!input.ownerBotId) throw domainError(CODES.INVALID, 'Assignment 需要 ownerBotId（负责 Bot）')
  return {
    id: input.id || ('asg-' + Date.now().toString(36)),
    projectId: input.projectId,
    deliveryUnitId: input.deliveryUnitId,
    workItemId: input.workItemId,
    ownerBotId: input.ownerBotId,
    goal: input.goal || '',
    inputSnapshot: input.inputSnapshot || {},
    grantedPaths: Array.isArray(input.grantedPaths) ? input.grantedPaths : [],
    dependencies: Array.isArray(input.dependencies) ? input.dependencies : [],
    exitCriteria: Array.isArray(input.exitCriteria) ? input.exitCriteria : [],
    status: input.status || 'active',
    createdAt: input.createdAt || new Date().toISOString(),
  }
}

/** 退出条件是否全部满足（用于判断 Assignment 是否可关闭）。 */
export function exitSatisfied(assignment, facts) {
  const criteria = assignment.exitCriteria || []
  if (criteria.length === 0) return false
  const met = new Set((facts && facts.metCriteria) || [])
  return criteria.every((c) => {
    const id = typeof c === 'string' ? c : c.id
    return met.has(id)
  })
}
