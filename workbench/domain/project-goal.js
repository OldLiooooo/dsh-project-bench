// workbench/domain/project-goal.js
// ADR-0009 §5（ProjectGoal）、§7（产品进度按 Goal → DeliveryUnit 统计）、§14
// 层：domain — 产品目标实体与完成口径（纯逻辑）。

import { domainError, CODES } from './errors.js'
import { effectiveVerification } from './delivery-unit.js'

function effectiveOf(u) {
  if (!u || !u.state) return undefined
  if (u.effectiveVerification) return u.effectiveVerification
  // 兼容只给 { id, state } 的纯投影测试/旧结构；有证据字段的权威单元才做派生失效判定。
  if (u.evidence === undefined) return u.state.verification
  const ctx = { ...(u.facts || {}) }
  if (!ctx.currentSha && u.worktree) ctx.currentSha = u.worktree.commitSha || u.worktree.headSha
  if (Array.isArray(u.acceptanceCriteria) && u.acceptanceCriteria.length > 0) ctx.acceptanceCriteria = u.acceptanceCriteria
  try { return effectiveVerification(u.state, u.evidence || [], ctx) } catch { return u.state.verification }
}

/** 构造产品目标（用户关心的结果，工程杂项不得冒充）。 */
export function makeGoal(input) {
  if (!input || !input.title) throw domainError(CODES.INVALID, 'ProjectGoal 需要 title')
  return {
    id: input.id || ('goal-' + Date.now().toString(36)),
    projectId: input.projectId,
    title: input.title,
    scope: input.scope || '',
    outcome: input.outcome || '',          // 用户可观察的结果
    deliveryUnitIds: Array.isArray(input.deliveryUnitIds) ? input.deliveryUnitIds : [],
    phase: input.phase || 'current',       // current | phase2 | maintenance
    status: input.status || 'active',
    createdAt: input.createdAt || new Date().toISOString(),
  }
}

/**
 * 目标进度投影（只读）：按关联 DeliveryUnit 的四轴状态聚合。
 * 不把调研/运维/复盘等工程杂项混入产品进度分母。
 */
export function goalProgress(goal, units) {
  const related = (units || []).filter((u) => goal.deliveryUnitIds.includes(u.id))
  const count = (pred) => related.filter(pred).length
  return {
    goalId: goal.id,
    total: related.length,
    implemented: count((u) => u.state && u.state.implementation === 'complete'),
    verified: count((u) => effectiveOf(u) === 'passed'),
    merged: count((u) => u.state && u.state.integration === 'merged'),
    released: count((u) => u.state && u.state.release === 'release_verified'),
    blocked: count((u) => u.state && (u.state.implementation === 'blocked' || u.state.integration === 'conflict')),
  }
}
