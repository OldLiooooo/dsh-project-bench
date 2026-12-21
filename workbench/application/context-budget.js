// workbench/application/context-budget.js
// ADR-0009 §9.4（soul/core 不能排除在总上下文预算之外；Context 诊断统计全部块）、§11.1（总预算与截断优先级）、§12
// ADR-0012 §6（实际文本与诊断共用；缺宿主统计标估算/未知，不能填 0；硬约束放不下暂停并请求缩小范围）。
// 层：application — Prompt 总预算分配与诊断。
//
// §11.1 截断优先级（从先裁到后裁）：
//   toolHistory → taskBrief → l2 → l1 → botMemory → l0 → systemPolicy（安全/系统策略永不裁）
// 所有块都计入总预算；先在各自块预算内截断，再按同一优先级压到 hardLimit 以内。

import { estimateTokens, truncateToTokens } from '../host/util.js'
import { DEFAULT_STANDING_LIMITS } from '../memory/constants.js'

/** 预算块定义（全部纳入总预算，不再有"例外预算"）。 */
export const BUDGET_BLOCKS = Object.freeze([
  'systemPolicy', 'botMemory', 'l0', 'l1', 'l2', 'taskBrief', 'toolHistory',
])

/**
 * ADR-0009 §11.1 截断优先级（先裁 → 后裁）。
 * systemPolicy 永不裁，因此不在列表中；l0 是最后才裁的注入块。
 */
export const TRUNCATION_PRIORITY = Object.freeze([
  'toolHistory', 'taskBrief', 'l2', 'l1', 'botMemory', 'l0',
])

/** 默认预算（token）；botMemory 是显式子预算，与其他块共同受 hardLimit 约束。 */
export function defaultBudget() {
  return {
    systemPolicy: 800,
    botMemory: 2000,
    l0: 400,
    l1: 300,
    l2: 900,
    taskBrief: 600,
    toolHistory: 2000,
    hardLimit: 8000,
  }
}

function textOf(value) {
  if (value === undefined || value === null) return ''
  return String(value)
}

function budgetNumber(value, fallback) {
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? num : fallback
}

/**
 * 按 token 上限截断文本，保证结果（含 truncateToTokens 附加的省略号）实际不超过上限。
 * 上限 <= 0 时返回空串（truncateToTokens(text, 0) 会留下一个 '…'，这里显式兜底）。
 */
function truncateWithin(text, maxTokens) {
  const limit = Math.max(0, Math.floor(budgetNumber(maxTokens, 0)))
  if (!text || limit <= 0) return ''
  if (estimateTokens(text) <= limit) return text
  let result = truncateToTokens(text, limit)
  let guard = 0
  // truncateToTokens 先按无省略号部分做二分，再拼上 '…'，结果可能比 limit 多 1 token。
  while (estimateTokens(result) > limit && guard < 4) {
    guard += 1
    const nextBudget = Math.max(1, limit - guard)
    result = truncateToTokens(text, nextBudget)
    if (nextBudget <= 1) break
  }
  if (estimateTokens(result) <= limit) return result
  // 极端兜底（limit 极小）：逐字符保留到上限，不附加省略号。
  let out = ''
  for (const ch of String(text)) {
    const next = out + ch
    if (estimateTokens(next) > limit) break
    out = next
  }
  return out
}

/**
 * 统计各块 token 占用（传入文本映射），判定是否超预算/的总量。
 * 兼容旧字段（usage/total/hardLimit/overHardLimit/overBlocks），并附加 remaining/overBy。
 *
 * ADR-0012 三态口径：
 *   - 文本已知且未提供宿主统计 → source:'estimate', tokens=保守估算（不是 0，也不是精确值）；
 *   - 提供了宿主统计（options.hostUsage[key]={tokens,source?}）→ source:'host', tokens=宿主计数；
 *   - 块未提供（undefined/null，且无宿主统计）→ tokens:null, known:false, source:'unknown'，
 *     并列入 unknown[]；total 只累加已知块，绝不把“未知”当 0 填进 usage。
 * @param {object} blocks { systemPolicy?:text, botMemory?:text, l0?:text, ... }
 * @param {object} budget 预算覆盖
 * @param {object} options { hostUsage?: { [block]: {tokens:number, source?:string} | number } }
 */
export function diagnose(blocks, budget = {}, options = {}) {
  const source = blocks && typeof blocks === 'object' ? blocks : {}
  const overrides = budget && typeof budget === 'object' ? budget : {}
  const b = { ...defaultBudget(), ...overrides }
  const hostUsage = options && typeof options === 'object' && options.hostUsage && typeof options.hostUsage === 'object' ? options.hostUsage : {}
  const usage = {}
  const unknown = []
  let total = 0
  for (const key of BUDGET_BLOCKS) {
    const raw = source[key]
    const supplied = raw !== undefined && raw !== null
    const hostRaw = hostUsage[key]
    const host = typeof hostRaw === 'number' ? { tokens: hostRaw } : (hostRaw && typeof hostRaw === 'object' ? hostRaw : undefined)
    let entry
    if (host && host.known !== false && host.tokens !== null && host.tokens !== undefined && Number.isFinite(Number(host.tokens))) {
      const tokens = Number(host.tokens)
      entry = { tokens, budget: b[key], over: tokens > b[key], known: true, source: 'host', estimated: false, hostSource: host.source || 'host' }
      total += tokens
    } else if (supplied) {
      const tokens = estimateTokens(textOf(raw))
      entry = { tokens, budget: b[key], over: tokens > b[key], known: true, source: 'estimate', estimated: true }
      total += tokens
    } else {
      entry = { tokens: null, budget: b[key], over: false, known: false, source: 'unknown', estimated: null }
      unknown.push(key)
    }
    usage[key] = entry
  }
  const hardLimit = budgetNumber(b.hardLimit, defaultBudget().hardLimit)
  return {
    usage,
    total,
    hardLimit,
    overHardLimit: total > hardLimit,
    overBlocks: BUDGET_BLOCKS.filter((k) => usage[k].known && usage[k].over),
    remaining: Math.max(0, hardLimit - total),
    overBy: Math.max(0, total - hardLimit),
    unknown: unknown.slice(),
    partial: unknown.length > 0,
    estimatedBlocks: BUDGET_BLOCKS.filter((k) => usage[k].estimated),
    knownBlocks: BUDGET_BLOCKS.filter((k) => usage[k].known),
  }
}

function hardConstraintTexts(input) {
  if (!input) return []
  const list = Array.isArray(input) ? input : [input]
  const out = []
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    if (typeof item === 'string') { if (item.trim()) out.push({ id: 'constraint-' + i, text: item }) }
    else if (item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim()) out.push({ id: item.id || ('constraint-' + i), text: item.text })
  }
  return out
}

/**
 * 按 ADR-0009 §11.1 把各块文本分配到预算内（ADR-0012：未知块不填 0；硬约束丢失则暂停）。
 *
 * 规则：
 * 1) 每块先压回自己的块预算（systemPolicy 永不裁）；按截断优先级顺序处理，结果顺序稳定。
 * 2) 总 token 仍超 hardLimit 时，继续按同一优先级从低价值块开始裁：
 *    能整块去掉就整块去掉，否则只把当前块截到刚好够用，后续（更高价值）块尽量完整保留。
 * 3) 只剩 systemPolicy 仍超限时保留原文，并在结果标 overHardLimit=true。
 * 4) options.hardConstraints（字符串或 {id,text}）必须原样存在于最终实际文本中；放不下 → paused=true，
 *    pauseReason='REQUIRED_CONSTRAINT_OVER_BUDGET'，调用方应暂停生成并请求缩小范围，而不是带着被截断的限定语继续。
 *
 * @param {object} blocks { systemPolicy?, botMemory?, l0?, l1?, l2?, taskBrief?, toolHistory? }
 * @param {object} budget 预算覆盖（同 defaultBudget 字段）
 * @param {object} options { hostUsage?, hardConstraints? }
 * @returns {{blocks:object, truncated:string[], usage:object, total:number, hardLimit:number,
 *   overHardLimit:boolean, diagnostics:object, paused:boolean, pauseReason?:string, missingConstraints?:Array}}
 */
export function applyBudget(blocks, budget = {}, options = {}) {
  const overrides = budget && typeof budget === 'object' ? budget : {}
  const opts = options && typeof options === 'object' ? options : {}
  const b = { ...defaultBudget(), ...overrides }
  const hardLimit = budgetNumber(b.hardLimit, defaultBudget().hardLimit)
  const defaults = defaultBudget()
  const source = blocks && typeof blocks === 'object' ? blocks : {}
  const hostUsage = opts.hostUsage && typeof opts.hostUsage === 'object' ? opts.hostUsage : {}
  const original = {}
  const present = {}
  for (const key of BUDGET_BLOCKS) {
    present[key] = source[key] !== undefined && source[key] !== null
    original[key] = present[key] ? textOf(source[key]) : undefined
  }

  const before = diagnose(original, b, { hostUsage })
  const out = { ...original }
  const truncated = []
  const mark = (key) => { if (!truncated.includes(key)) truncated.push(key) }
  const hostTokensOf = (key) => {
    const h = hostUsage[key]
    if (typeof h === 'number' && Number.isFinite(h)) return Math.max(0, h)
    if (h && typeof h === 'object' && h.known !== false && h.tokens !== null && h.tokens !== undefined && Number.isFinite(Number(h.tokens))) return Math.max(0, Number(h.tokens))
    return 0
  }
  const tokenCount = (key) => (present[key] ? estimateTokens(out[key]) : hostTokensOf(key))

  // 1) 块级预算：按截断优先级（toolHistory 先裁）逐块截断；systemPolicy 永不裁。
  for (const key of TRUNCATION_PRIORITY) {
    if (!present[key]) continue
    const cap = budgetNumber(b[key], defaults[key])
    if (estimateTokens(out[key]) <= cap) continue
    const next = truncateWithin(out[key], cap)
    if (next !== out[key]) {
      out[key] = next
      mark(key)
    }
  }

  // 2) 总硬上限：仍按同一优先级裁剪，尽量保留高优先级块（l0/botMemory/l1/...）。
  let total = BUDGET_BLOCKS.reduce((sum, key) => sum + tokenCount(key), 0)
  for (const key of TRUNCATION_PRIORITY) {
    if (total <= hardLimit) break
    const tokens = tokenCount(key)
    if (tokens <= 0) continue
    const excess = total - hardLimit
    if (!present[key]) {
      // 宿主侧块（拿不到正文，只有统计）：不能在这里裁，留给调用方/宿主处理；继续看其它可裁块。
      continue
    }
    if (tokens <= excess) {
      // 整块去掉就够（或仍不够）→ 去掉后继续看下一个优先级。
      out[key] = ''
      total -= tokens
      mark(key)
    } else {
      // 只需部分截断：截到刚好把总量压回 hardLimit，保留该块尽可能多的内容。
      const next = truncateWithin(out[key], tokens - excess)
      if (next !== out[key]) {
        const nextTokens = estimateTokens(next)
        out[key] = next
        total += nextTokens - tokens
        mark(key)
      }
      if (total <= hardLimit) break
      // 理论上 truncateWithin 已保证 <= 目标；若未压下去，继续下一优先级的块兜底。
    }
  }

  const after = diagnose(out, b, { hostUsage })
  const constraints = hardConstraintTexts(opts.hardConstraints)
  const joined = BUDGET_BLOCKS.map((key) => textOf(out[key])).join('\n')
  const missingConstraints = constraints.filter((item) => !joined.includes(item.text)).map((item) => ({ id: item.id, chars: item.text.length }))
  const paused = missingConstraints.length > 0
  const diagnostics = {
    ...after,
    before: { total: before.total, overHardLimit: before.overHardLimit, usage: before.usage, unknown: before.unknown },
    truncated: truncated.slice(),
    trimOrder: [...TRUNCATION_PRIORITY, 'systemPolicy'],
    savedTokens: Math.max(0, before.total - after.total),
    actualTexts: Object.fromEntries(BUDGET_BLOCKS.map((key) => [key, textOf(out[key])])),
    paused,
    pauseReason: paused ? 'REQUIRED_CONSTRAINT_OVER_BUDGET' : null,
    missingConstraints: paused ? missingConstraints : [],
  }
  return {
    blocks: out,
    truncated,
    usage: after.usage,
    total: after.total,
    hardLimit: after.hardLimit,
    overHardLimit: after.overHardLimit,
    unknown: after.unknown,
    partial: after.partial,
    paused,
    pauseReason: paused ? 'REQUIRED_CONSTRAINT_OVER_BUDGET' : undefined,
    missingConstraints: paused ? missingConstraints : [],
    action: paused ? 'pause-and-request-narrower-scope' : 'continue',
    note: paused ? '必需约束在预算内放不下：已暂停，请缩小范围或调高预算后再继续（不得截掉限定语继续执行）。' : undefined,
    diagnostics,
  }
}

/**
 * 实际注入文本与诊断共用同一份计划：调用方必须使用返回的 blocks 作为最终注入文本，
 * 不要再各自重新拼接/各自估算（避免诊断说一套、模型看到另一套）。
 */
export function planPromptBudget(blocks, budget = {}, options = {}) {
  const result = applyBudget(blocks, budget, options)
  const ordered = ['systemPolicy', 'l0', 'l1', 'l2', 'botMemory', 'taskBrief', 'toolHistory']
  const text = ordered.map((key) => textOf(result.blocks[key])).filter((part) => part.length > 0).join('\n\n')
  return { ...result, text, diagnostics: { ...result.diagnostics, actualTotal: estimateTokens(text) } }
}

/**
 * Bot 常驻记忆注入前的子预算裁剪（按实际 token 估算，不按字符数当 token）。
 * 返回 planning；调用方必须注入 planning.text，并在 planning.truncated 时不把被裁掉的条目视为已完整注入。
 */
export function capBotMemoryText(text, budgetTokens) {
  const budget = defaultBudget()
  const cap = budgetNumber(budgetTokens, budget.botMemory)
  const result = applyBudget({ botMemory: text }, { ...budget, botMemory: cap, hardLimit: cap })
  return {
    text: textOf(result.blocks.botMemory),
    tokens: estimateTokens(textOf(result.blocks.botMemory)),
    budget: cap,
    truncated: result.truncated.includes('botMemory'),
    diagnostics: result.diagnostics,
    usage: result.usage,
    unknown: result.unknown,
  }
}

/** 字符上限提示（沿用 Tobs 默认；字符数便于人理解）。 */
export function standingLimitsHint() {
  return { soul: DEFAULT_STANDING_LIMITS.soul, coreMemory: DEFAULT_STANDING_LIMITS.coreMemory }
}
