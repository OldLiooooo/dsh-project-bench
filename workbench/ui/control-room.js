// workbench/ui/control-room.js
// ADR-0009 §11（Project Control Room 默认呈现）、§14
// 层：ui — Control Room 视图数据模型（纯函数，数据经 application/投影契约获取）。
// 职责：把 buildControlProjection 的输出整理成面板可直接渲染的默认首页结构。

import { buildControlProjection } from '../storage/projections.js'
import { isHighImpactDecision } from '../domain/decision.js'

/**
 * 构造 Control Room 默认首页视图模型。
 * 只呈现：产品目标与四阶段结果、进行中交付/Bot/Run/阻塞、待决策、状态漂移。
 * 工程细节渐进展开（由面板层折叠）。
 */
export function buildControlRoomView(input) {
  const p = buildControlProjection(input)
  return {
    goals: p.goals.map((g) => ({
      id: g.goalId,
      title: (input.goals || []).find((x) => x.id === g.goalId)?.title || g.goalId,
      implemented: g.implemented,
      verified: g.verified,
      merged: g.merged,
      released: g.released,
      total: g.total,
      blocked: g.blocked,
    })),
    inProgress: (input.runs || []).filter((r) => ['queued', 'claimed', 'running', 'waiting_human', 'paused'].includes(r.status))
      .map((r) => ({ runId: r.id, assignmentId: r.assignmentId, botId: r.botId || null, status: r.status })),
    // 审查人必须看到对象、后果、期限与版本；保留原始字段，不把未知审批状态伪装成人工批准。
    decisionQueue: (input.decisions || []).filter((d) => d.status === 'pending')
      .map((d) => {
        const highImpact = d.highImpact === true || isHighImpactDecision(d)
        return {
          ...d, highImpact, requiresConfirmation: highImpact,
          humanApproved: d.humanApproved === true,
          approvalSource: d.approvalSource ?? null,
          approvalValidUntil: d.approvalValidUntil ?? null,
          revision: d.revision ?? 0,
        }
      }),
    anomalies: (input.anomalies || []).map((a) => ({
      id: a.id, check: a.check, severity: a.severity, impact: a.impact,
      suggestion: a.suggestion, needsUserDecision: a.needsUserDecision,
    })),
    summary: p.delivery,
    // 默认值：异常优先、目标其次；工程细节折叠。
    defaults: { anomaliesFirst: true, engineeringDetailsCollapsed: true },
  }
}
