// workbench/reconcile/auto-fix.js
// ADR-0009 §10 / v2 评审点 15：自动修复白名单与禁止清单（显式、默认拒绝）。
// 允许的自动修复只限"重新抓取/补齐外部事实引用/重建索引/重生成投影"，不改变验收结论、范围、
// 发布状态，不接受记忆提案，不关闭 QA 拒签。

/** 可自动修复的白名单（低风险、确定性、只改事实引用与投影）。 */
export const AUTO_FIXABLE = Object.freeze(['merged-missing-sha', 'verified-missing-delivery'])

/** 禁止自动修复的清单（必须人确认 / 用户决策）。 */
export const FORBIDDEN_AUTO_FIX = Object.freeze([
  'change-verification-conclusion', 'change-scope', 'accept-memory-proposal',
  'close-qa-rejection', 'declare-release', 'change-acceptance-criteria',
])

/** 该异常是否可自动修复。 */
export function isAutoFixable(anomaly) {
  return Boolean(anomaly && AUTO_FIXABLE.includes(anomaly.check) && !anomaly.needsUserDecision)
}

/** 某类修复是否被禁止。 */
export function isForbiddenFix(kind) {
  return FORBIDDEN_AUTO_FIX.includes(kind)
}

/**
 * 尝试自动修复一条低风险异常（只补事实引用，不推状态、不替用户下结论）。
 * @param {object} anomaly
 * @param {object} deps { facts: Record<anomalyId, 权威事实>, onFix(anomaly, patch) => void }
 * @returns {{fixed:boolean, patch?:object, reason?:string}}
 */
export function tryAutoFix(anomaly, deps = {}) {
  if (!isAutoFixable(anomaly)) {
    return { fixed: false, reason: '高风险或需用户决策，不自动修复' }
  }
  const facts = deps.facts || {}
  const authoritative = facts[anomaly.id] || facts[anomaly.subject]
  if (!authoritative) return { fixed: false, reason: '没有可核对的权威事实，标记 needs_reconciliation' }

  let patch = null
  if (anomaly.check === 'merged-missing-sha' && authoritative.mergeSha) {
    patch = { kind: 'fill-external-fact', deliveryMergeSha: authoritative.mergeSha }
  }
  if (anomaly.check === 'verified-missing-delivery' && authoritative.worktree) {
    patch = { kind: 'fill-external-fact', worktree: authoritative.worktree }
  }
  if (!patch) return { fixed: false, reason: '权威事实不足以确定修复内容' }
  if (isForbiddenFix(patch.kind)) return { fixed: false, reason: '该修复类型在禁止自动修复清单内' }

  if (typeof deps.onFix === 'function') {
    // 修复补丁必须真正落库才算 fixed；应用失败则按未修复处理（后续升级/保留 open）。
    try {
      deps.onFix(anomaly, patch)
    } catch (error) {
      return { fixed: false, reason: '应用修复失败：' + String(error && error.message ? error.message : error) }
    }
  }
  return { fixed: true, patch }
}

/** 高风险的升级为用户决策（交给 domain/decision 构造决策卡，不在这里替用户拍板）。 */
export function escalate(anomaly) {
  if (!anomaly.needsUserDecision && !['state-contradiction'].includes(anomaly.check)) {
    return null
  }
  return {
    kind: anomaly.check === 'state-contradiction' ? 'conflict' : 'risk',
    question: '对账发现「' + anomaly.check + '」，需要处理：' + anomaly.suggestion,
    evidenceIds: anomaly.evidence ? [anomaly.evidence.unitId || anomaly.evidence.deliveryId].filter(Boolean) : [],
    consequences: anomaly.impact,
    requester: 'reconciler',
    blockingScope: anomaly.subject || 'delivery',
    defaultAction: 'escalate',
  }
}
