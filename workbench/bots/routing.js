// workbench/bots/routing.js
// ADR-0009 §6（调度器根据依赖、风险、能力、可用性和文件冲突路由）、§12（事件触发而非高频轮询）
// 层：bots — 能力路由（确定性策略；LLM 可提议，最终由本模块校验）。

import { RISK_LEVELS } from './capabilities.js'

/**
 * 计算可执行某任务的候选 Bot，按确定性顺序排序。
 * @param {object} input {
 *   registry, taskType, risk, tools?, paths?,
 *   availability?: Record<botId,boolean>,   // 可用性（默认全部可用）
 *   busyBots?: Set<string>,                 // 正在执行、不可再接的 Bot
 *   conflictBots?: Set<string>,             // 因文件冲突被排除的 Bot
 *   prefer?: string[],                      // LLM 提议的候选（只影响排序，不过滤权限）
 * }
 * @returns {Array<{botId,score,reason}>}
 */
export function routeCandidates(input) {
  const registry = input.registry
  const risk = input.risk || 'standard'
  const availability = input.availability || {}
  const busy = input.busyBots || new Set()
  const conflict = input.conflictBots || new Set()
  const prefer = Array.isArray(input.prefer) ? input.prefer : []
  const requirement = { taskType: input.taskType, risk, tools: input.tools || [], paths: input.paths || [] }

  const scored = []
  for (const bot of registry.listActive()) {
    if (availability[bot.id] === false) continue
    if (busy.has(bot.id)) continue
    if (conflict.has(bot.id)) continue
    if (!registry.canPerform(bot.id, requirement)) continue
    let score = 0
    const reasons = []
    // 风险匹配：maxRisk 越接近所需档位越好（避免用 strict 专家做 quick 任务）。
    const maxRisk = Math.max(...bot.capabilities.map((c) => RISK_LEVELS[c.maxRisk || 'standard']))
    score += Math.max(0, 2 - Math.abs(maxRisk - RISK_LEVELS[risk]))
    reasons.push('risk=' + (maxRisk >= RISK_LEVELS[risk]))
    // 领域匹配：能力 domain 命中输入 domain 优先。
    if (input.domain && bot.capabilities.some((c) => c.domain === input.domain)) {
      score += 3
      reasons.push('domain=' + input.domain)
    }
    // LLM 提议的候选加分（仅排序，不绕过权限）。
    const preferIndex = prefer.indexOf(bot.id)
    if (preferIndex >= 0) { score += 5 - preferIndex; reasons.push('preferred') }
    scored.push({ botId: bot.id, score, reason: reasons.join(',') })
  }
  scored.sort((a, b) => b.score - a.score || a.botId.localeCompare(b.botId))
  return scored
}

/** 单一最佳候选（无候选返回 undefined，不强行指派）。 */
export function pickBest(input) {
  return routeCandidates(input)[0]
}
