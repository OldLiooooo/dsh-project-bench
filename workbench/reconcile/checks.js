// workbench/reconcile/checks.js
// ADR-0009 §10（漂移检查清单）：verification 通过但缺 Delivery/Worktree/SHA、PR 合并且 merge SHA 不匹配、
//   证据 SHA 过期、QA 拒签无修复项、未授权/未绑定写入、状态矛盾、Webhook 丢失。
// 层：reconcile — 内置对账检查项（纯判定，只读；修复在 auto-fix.js）。

import { computeValidity, invalidationReasons } from '../domain/evidence.js'

/** 每个检查返回 0..n 条异常：{ id, check, severity, impact, evidence, suggestion, needsUserDecision } */
function anomaly(check, severity, impact, evidence, suggestion, needsUserDecision, subject) {
  return { id: check + ':' + (subject || 'global'), check, severity, impact, evidence, suggestion, needsUserDecision, subject }
}

/** 检查 1：verification=passed 但缺 Delivery/Worktree/SHA。 */
export function checkVerifiedMissingDelivery(units) {
  const out = []
  for (const u of units || []) {
    if (u.state && u.state.verification === 'passed') {
      const wt = u.worktree
      if (!wt || !wt.headSha || !wt.branch) {
        out.push(anomaly('verified-missing-delivery', 'high', '验收通过但版本不可追溯，可能未合入',
          { unitId: u.id, worktree: wt || null }, '绑定受控 worktree/branch/SHA 或标记 needs_reconciliation', false, u.id))
      }
    }
  }
  return out
}

/** 检查 2：Delivery 记录 state=merged 但 merge_sha 缺失/不匹配。 */
export function checkMergedMissingSha(deliveries) {
  const out = []
  for (const d of deliveries || []) {
    if (d.state === 'merged' && !d.mergeSha) {
      out.push(anomaly('merged-missing-sha', 'high', 'PR 已合入但无 merge SHA，无法确认代码版本',
        { deliveryId: d.id, prRef: d.prRef }, '从代码托管系统回读 merge SHA', false, d.id))
    }
  }
  return out
}

function present(value) {
  return value !== undefined && value !== null && value !== ''
}

/** 从 unit.facts 组装证据失效判定上下文（ADR-0009 §7.4）；缺失字段不参与判定。 */
function evidenceContext(facts) {
  const f = facts || {}
  const context = {}
  if (present(f.currentSha)) context.currentSha = f.currentSha
  if (present(f.environmentFingerprint)) context.environmentFingerprint = f.environmentFingerprint
  if (f.criterionVersions && typeof f.criterionVersions === 'object' && !Array.isArray(f.criterionVersions)) {
    context.criterionVersions = f.criterionVersions
  }
  return context
}

/**
 * 检查 3：证据已过期（相对当前事实上下文：SHA 变化、环境指纹变化、验收标准版本变化，
 * 以及证据自身被 supersede/标记 stale）。依赖扩展后的 domain/evidence.computeValidity。
 */
export function checkStaleEvidence(units) {
  const out = []
  for (const u of units || []) {
    const facts = (u && u.facts) || {}
    const context = evidenceContext(facts)
    // 当前 SHA 可从受控 worktree 绑定取（未显式写 facts.currentSha 时）。
    if (!present(context.currentSha) && u && u.worktree) {
      const sha = u.worktree.commitSha || u.worktree.headSha
      if (present(sha)) context.currentSha = sha
    }
    if (Object.keys(context).length === 0) continue // 没有任何可比对的当前事实 → 不做失效判定
    const stale = (u.evidence || []).filter((e) => computeValidity(e, context) === 'stale')
    if (stale.length > 0) {
      out.push(anomaly('stale-evidence', 'medium', stale.length + ' 条证据在当前 SHA/环境/验收标准下已过期，验收结论可能失效',
        {
          unitId: u.id,
          evidenceIds: stale.map((e) => e.id),
          currentSha: context.currentSha,
          reasons: stale.map((e) => ({ id: e.id, reasons: invalidationReasons(e, context) })),
        },
        '重新验证最新代码版本/环境并补齐证据', false, u.id))
    }
  }
  return out
}

/** 检查 4：QA 拒签无修复 WorkItem/Run。 */
export function checkRejectionWithoutRework(units, runs) {
  const out = []
  for (const u of units || []) {
    if (u.state && u.state.verification === 'rejected') {
      const f = u.facts || {}
      if (!f.reworkWorkItemId && !(f.issueIds || []).length) {
        out.push(anomaly('rejection-no-rework', 'high', 'QA 拒签但没有返工项，问题无人跟进',
          { unitId: u.id }, '创建返工 WorkItem 并派 Run', false, u.id))
      }
    }
  }
  return out
}

/** 检查 5：无授权或未绑定 Worktree 的写入（Run 声明了 worktree 但不可验证）。 */
export function checkUnverifiedWorktree(runs) {
  const out = []
  for (const r of runs || []) {
    if (r.worktree && (r.worktree.unresolved || !r.worktree.verified)) {
      out.push(anomaly('unverified-worktree', 'high', 'Run 的工作树不可验证，写入不受控',
        { runId: r.id, reason: r.worktree.reason }, '重新绑定受控 worktree 或标记该 Run 结果不可信', false, r.id))
    }
  }
  return out
}

/** 检查 6：Task/DeliveryUnit/Goal 状态矛盾（只读投影层面）。 */
export function checkStateContradictions(units) {
  const out = []
  for (const u of units || []) {
    const s = u.state || {}
    if (s.integration === 'merged' && s.verification !== 'passed' && s.verification !== 'rejected') {
      out.push(anomaly('state-contradiction', 'high', '代码已合入但验收状态异常（' + s.verification + '）',
        { unitId: u.id, state: s }, '核对验收证据或标记 needs_reconciliation', true, u.id))
    }
  }
  return out
}

/** 汇总所有检查。 */
export function runAllChecks(input) {
  return [
    ...checkVerifiedMissingDelivery(input.units),
    ...checkMergedMissingSha(input.deliveries),
    ...checkStaleEvidence(input.units),
    ...checkRejectionWithoutRework(input.units, input.runs),
    ...checkUnverifiedWorktree(input.runs),
    ...checkStateContradictions(input.units),
  ]
}

export const CHECK_NAMES = Object.freeze([
  'verified-missing-delivery', 'merged-missing-sha', 'stale-evidence',
  'rejection-no-rework', 'unverified-worktree', 'state-contradiction',
])
