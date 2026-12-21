// workbench/storage/projections.js
// ADR-0009 §4（Workbench 工作状态及证据关联）、§10、§12、§11（Control Room 数据源）
// 层：storage — 可重建投影（read model），从权威表/事件聚合，不写事实。

import { goalProgress } from '../domain/project-goal.js'
import { isMergedToMain, isFullyDelivered, effectiveVerification } from '../domain/delivery-unit.js'

/** 投影/统计统一使用派生验收状态：SHA/环境/标准变化后 stale 不再计入 passed。 */
export function effectiveVerificationOf(u) {
  if (!u || !u.state) return undefined
  if (u.effectiveVerification) return u.effectiveVerification
  // 兼容只给 { id, state } 的纯投影测试/旧结构；有证据字段的权威单元才做派生失效判定。
  if (u.evidence === undefined) return u.state.verification
  const ctx = { ...(u.facts || {}) }
  if (!ctx.currentSha && u.worktree) ctx.currentSha = u.worktree.commitSha || u.worktree.headSha
  if (Array.isArray(u.acceptanceCriteria) && u.acceptanceCriteria.length > 0) ctx.acceptanceCriteria = u.acceptanceCriteria
  try { return effectiveVerification(u.state, u.evidence || [], ctx) } catch { return u.state.verification }
}

/** 有效状态：把 stale 派生验收映射为 pending（用于 fullyDelivered/mergedToMain 等聚合）。 */
function effectiveState(u) {
  if (!u || !u.state) return {}
  const v = effectiveVerificationOf(u)
  return v === 'stale' ? { ...u.state, verification: 'pending' } : u.state
}

/**
 * 构建 Control Room 投影（纯函数，输入来自各 repository 的 list）。
 * @returns {object} 目标进度、交付状态、告警计数
 */
export function buildControlProjection({ goals = [], units = [], runs = [], proposals = [], anomalies = [] }) {
  const goalRows = goals.map((g) => goalProgress(g, units))
  const byAxis = (axis, value) => units.filter((u) => u.state && u.state[axis] === value).length
  const verifiedPassed = units.filter((u) => effectiveVerificationOf(u) === 'passed').length
  return {
    goals: goalRows,
    delivery: {
      total: units.length,
      implementationComplete: byAxis('implementation', 'complete'),
      verifiedPassed,
      merged: byAxis('integration', 'merged'),
      released: byAxis('release', 'release_verified'),
      fullyDelivered: units.filter((u) => isFullyDelivered(effectiveState(u))).length,
      mergedToMain: units.filter((u) => isMergedToMain(effectiveState(u))).length,
    },
    runs: {
      total: runs.length,
      active: runs.filter((r) => ['queued', 'claimed', 'running', 'waiting_human', 'paused'].includes(r.status)).length,
      failed: runs.filter((r) => r.status === 'failed').length,
    },
    pendingProposals: proposals.filter((p) => p.status === 'pending').length,
    anomalies: anomalies.length,
  }
}
