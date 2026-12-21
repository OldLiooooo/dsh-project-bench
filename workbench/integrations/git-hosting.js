// workbench/integrations/git-hosting.js
// ADR-0009 §4/§7/§10/§14 + ADR-0014 T36（V3）
// 层：integrations — 代码托管/CI 适配器（PR、CI、merge SHA、目标分支、实际 head）。
// 职责：读取 PR/CI/合入事实并显式区分 declared / observed / unknown；为 DeliveryUnit 提供来源事实。
// 边界：不判断验收/发布是否通过；不自动做高风险合并；离线返回 available:false（不虚构 PR/CI）。

/**
 * 归一托管事实并显式标注来源：
 *  - observed：平台/本地 Git 回执，带 source + observedAt + origin='observed'（或 sourceKind='observed'），且非 manual/bot；
 *  - declared：Bot/人工录入的布尔值（旧 self-reported 或 origin=manual/declared/bot）；
 *  - unknown：离线/字段缺失/来源不明。
 * 只写 merged:true/ciPassed:true 而没有回执来源的输入一律 declared，不能推进合入/发布。
 */
export function classifyHostingFacts(input) {
  if (!input || typeof input !== 'object') return 'unknown'
  if (input.available === false) return 'unknown'
  const explicit = input.origin || input.trust || input.sourceKind
  if (explicit === 'observed' || explicit === 'collector') {
    if (input.source === 'manual' || input.source === 'bot' || input.source === 'declared') return 'declared'
    if (!input.source && !input.receipt) return 'unknown'
    return explicit
  }
  if (explicit === 'declared' || explicit === 'manual' || explicit === 'bot' || explicit === 'self') return 'declared'
  if (input.receipt && input.receipt.origin === 'observed') return 'observed'
  if (input.declared === true) return 'declared'
  if (input.source === 'manual' || input.source === 'bot' || input.source === 'declared') return 'declared'
  if (input.merged !== undefined || input.ciPassed !== undefined || input.prId !== undefined || input.pr !== undefined) return 'declared'
  return 'unknown'
}

/** PR/CI 事实规范结构 → 用于 integration 晋级前置与 ADR-0014 集成记录。 */
export function normalizePrFacts(input) {
  const raw = input && typeof input === 'object' ? input : null
  const trust = classifyHostingFacts(raw)
  if (!raw) {
    return {
      available: false, trust: 'unknown', origin: 'unknown', source: 'unknown', repository: null, targetBranch: null,
      pr: { id: null, merged: false, url: null, headSha: null, targetBranch: null },
      actualHead: null, ci: { passed: false, url: null, checkedSha: null, runId: null, observedAt: null, matchesHead: null },
      mergeSha: null, merged: false, observedAt: null, checkedAt: null, equivalence: null, reason: 'no-facts',
    }
  }
  const prRaw = raw.pr && typeof raw.pr === 'object' ? raw.pr : {}
  const ciRaw = raw.ci && typeof raw.ci === 'object' ? raw.ci : {}
  const prId = raw.prId || (typeof raw.pr === 'string' ? raw.pr : prRaw.id) || null
  const headSha = raw.headSha || raw.actualHead || raw.prHeadSha || prRaw.headSha || prRaw.head || null
  const checkedSha = raw.ciCheckedSha || raw.ciHeadSha || raw.ciSha || ciRaw.checkedSha || ciRaw.headSha || null
  const observedAt = raw.observedAt || raw.checkedAt || ciRaw.observedAt || (raw.receipt && raw.receipt.observedAt) || null
  const source = raw.source || (raw.receipt && raw.receipt.source) || 'unknown'
  const ciPassed = raw.ciPassed === true || ciRaw.passed === true || raw.ciStatus === 'success' || ciRaw.status === 'success'
  const merged = raw.merged === true || raw.state === 'merged' || prRaw.merged === true
  const targetBranch = raw.targetBranch || raw.baseBranch || raw.base || prRaw.targetBranch || prRaw.baseBranch || null
  const mergeSha = raw.mergeSha || raw.mergedSha || raw.mergeCommitSha || null
  const available = raw.available !== false && trust !== 'unknown'
  return {
    available,
    trust,
    origin: trust,
    source: String(source),
    repository: raw.repository || raw.repo || raw.repoId || null,
    targetBranch,
    pr: { id: prId, merged, url: raw.url || prRaw.url || null, headSha, targetBranch },
    actualHead: headSha,
    ci: {
      passed: ciPassed,
      url: raw.ciUrl || ciRaw.url || null,
      checkedSha,
      runId: raw.ciRunId || ciRaw.runId || null,
      observedAt,
      matchesHead: checkedSha && headSha ? checkedSha === headSha : null,
    },
    mergeSha,
    merged,
    observedAt,
    checkedAt: observedAt,
    equivalence: raw.equivalence || null,
    reason: raw.reason || (available ? null : 'source-unknown'),
  }
}

/**
 * 创建代码托管适配器（查询由调用方注入，避免插件绑死某个平台）。
 * @param {object} deps { queryPr(prRef) => facts, source? }
 */
export function createGitHostingAdapter(deps = {}) {
  const queryPr = deps.queryPr
  const source = deps.source || 'git-hosting'
  return {
    source,
    async readPr(prRef) {
      if (typeof queryPr !== 'function') return { available: false, trust: 'unknown', reason: 'no-query-pr' }
      try {
        const factsRaw = await queryPr(prRef)
        if (!factsRaw || typeof factsRaw !== 'object') return { available: false, trust: 'unknown', reason: 'no-facts' }
        const normalizedInput = { ...factsRaw, source: factsRaw.source || source }
        // 平台查询回执默认视为 observed（除非调用方显式 declared/manual）。
        if (!normalizedInput.origin && !normalizedInput.trust && !normalizedInput.sourceKind) {
          normalizedInput.origin = factsRaw.source === 'manual' || factsRaw.source === 'bot' ? 'declared' : 'observed'
        }
        const facts = normalizePrFacts(normalizedInput)
        return { available: true, trust: facts.trust, facts }
      } catch (error) {
        // 离线/查询失败：不保留旧绿灯，返回 unknown。
        return { available: false, trust: 'unknown', reason: String(error && error.message ? error.message : error) }
      }
    },
  }
}
