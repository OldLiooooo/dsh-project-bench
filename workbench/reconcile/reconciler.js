// workbench/reconcile/reconciler.js
// ADR-0009 §10（Reconciler：订阅 DSH/Git/PR/CI/部署事件并定期全量核对；输出异常、影响、证据、建议、是否需决策）
// 层：reconcile — 对账器主循环。

import { runAllChecks } from './checks.js'
import { tryAutoFix, escalate, isAutoFixable } from './auto-fix.js'

/**
 * 创建对账器。
 * @param {object} deps { loadState():{units,deliveries,runs}, onFix?, facts?, audit? }
 */
export function createReconciler(deps = {}) {
  const loadState = deps.loadState
  if (typeof loadState !== 'function') throw new Error('reconciler 需要 loadState()')

  /**
   * 跑一轮对账（确定性；不改权威事实，只产出异常 + 对低风险项调用 onFix）。
   */
  async function reconcile() {
    const state = await loadState()
    const anomalies = runAllChecks({
      units: state.units || [],
      deliveries: state.deliveries || [],
      runs: state.runs || [],
    })
    const fixed = []
    const decisions = []
    const unresolved = []
    for (const a of anomalies) {
      if (isAutoFixable(a)) {
        const result = tryAutoFix(a, { facts: deps.facts, onFix: deps.onFix })
        if (result.fixed) {
          fixed.push({ anomaly: a, patch: result.patch })
          if (typeof deps.audit === 'function') deps.audit({ kind: 'reconcile/auto-fix', anomaly: a, patch: result.patch })
          continue
        }
      }
      const decision = escalate(a)
      if (decision) decisions.push({ anomaly: a, decision })
      else unresolved.push(a)
    }
    return {
      anomalies,
      fixed,
      decisions,
      unresolved,
      summary: {
        total: anomalies.length,
        fixed: fixed.length,
        needsDecision: decisions.length,
        unresolved: unresolved.length,
      },
      at: new Date().toISOString(),
    }
  }

  return { reconcile }
}
