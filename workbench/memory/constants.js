// workbench/memory/constants.js
// ADR-0009 §9.2（表名与前缀）、§9.4（检索片段预算、读取硬上限）、§9.1（记忆分层）
// 层：memory — 常量与默认配置。

/** 记忆表名（全部在 project.db，bot_ 前缀）。 */
export const TABLES = Object.freeze({
  entries: 'bot_memory_entries',
  versions: 'bot_memory_versions',
  proposals: 'bot_memory_proposals',
  sessionMemory: 'bot_session_memory',
  fts: 'bot_memory_fts',
  // ADR-0012：服务端签发的读取回执（随机 ID，落库可核验）。
  readRefs: 'bot_memory_read_refs',
})

/** 逻辑路径类型。soul / core 为常驻记忆，其余以 notes/ 开头。 */
export const MEMORY_KINDS = Object.freeze(['soul', 'core', 'note'])
export const RESERVED_PATHS = Object.freeze(['soul', 'core'])
export const NOTES_PREFIX = 'notes/'

/** 常驻记忆字符上限（沿用 Tobs 默认值；字符数而非字节数）。 */
export const DEFAULT_STANDING_LIMITS = Object.freeze({ soul: 5000, coreMemory: 3000 })
export const MIN_STANDING_LIMIT = 500
export const MAX_STANDING_LIMIT = 50000

/** 检索与读取预算。 */
export const SEARCH_TOKEN_BUDGET = 500
export const SEARCH_MAX_RESULTS = 10
export const READ_MAX_CHARS = 8000
export const SHORT_QUERY_CHARS = 2 // 短于此长度时 FTS trigram 不可靠，回退 LIKE

/** 审计事件 kind（ADR-0009 §9.2 / §9.3）。 */
export const EVENT_KINDS = Object.freeze({
  write: 'bot/memory-write',
  restore: 'bot/memory-restore',
  archive: 'bot/memory-archive',
  proposalCreate: 'bot/memory-proposal-create',
  proposalDecide: 'bot/memory-proposal-decide',
  // ADR-0012
  unarchive: 'bot/memory-unarchive',
  review: 'bot/memory-review',
  proposalInvalidate: 'bot/memory-proposal-invalidate',
  readRefInvalidate: 'bot/memory-read-ref-invalidate',
})

/** ADR-0012：读取回执与提案有效期（毫秒）。可由调用方 options 覆盖，测试可用可控时钟。 */
export const READ_REF_TTL_MS = 30 * 60 * 1000
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000

/** 读取回执种类：base=读到了有效当前/历史正文；absent=确认目标不存在（仅新建）；archived=已归档（不可作基准）。 */
export const READ_REF_KINDS = Object.freeze(['base', 'absent', 'archived'])

/** actor / cause 枚举。 */
export const ACTOR_KINDS = Object.freeze(['bot', 'human', 'system'])
export const CAUSE_KINDS = Object.freeze(['seed', 'write', 'proposal', 'human-edit', 'restore', 'migration', 'review'])

/** 记忆可信状态（ADR-0009 §9.1）。 */
export const MEMORY_STATES = Object.freeze(['verified', 'inferred', 'stale', 'disputed'])

/** 提案类别（ADR-0009 v2 §9.2）：高敏类别只能由人接受，Bot 主会话不得批准。 */
export const MEMORY_CATEGORIES = Object.freeze(['experience', 'project-convention', 'architecture', 'security', 'acceptance', 'product-decision'])
export const HUMAN_ONLY_CATEGORIES = Object.freeze(['project-convention', 'architecture', 'security', 'acceptance', 'product-decision'])

/** 快照渲染/提示契约/策略版本（ADR-0009 v2 评审点 12）。 */
// v3（ADR-0012）：常驻渲染带状态/复核/来源标注，并在快照里保存条目清单（版本+修订+有效性）。
export const RENDERER_VERSION = '3'
export const PROMPT_CONTRACT_VERSION = '1'
export const POLICY_VERSION = '2'

/**
 * ADR-0012 服务端风险策略（fail-closed）：
 * 只有经验类（experience）是低风险，其余已知类别（规范/架构/安全/验收/产品决策）与任何未知类别
 * 都必须由人确认。策略由服务端计算，不信任调用方自报的 risk 字段。
 */
export const LOW_RISK_CATEGORIES = Object.freeze(['experience'])
export function proposeRiskPolicy(category) {
  const normalized = String(category === undefined || category === null ? '' : category).trim().toLowerCase()
  if (!normalized) return { category: 'experience', known: true, risk: 'low', requiresHuman: false, reason: 'default-experience' }
  if (LOW_RISK_CATEGORIES.includes(normalized)) return { category: normalized, known: true, risk: 'low', requiresHuman: false, reason: 'low-risk-experience' }
  if (MEMORY_CATEGORIES.includes(normalized)) {
    return { category: normalized, known: true, risk: 'high', requiresHuman: true, reason: 'human-review-category' }
  }
  // 未知类别不能当低风险：保留原类别名（截断）以供人工识别，但策略按最高敏处理。
  return { category: normalized.slice(0, 64), known: false, risk: 'high', requiresHuman: true, reason: 'unknown-category-fail-closed' }
}
