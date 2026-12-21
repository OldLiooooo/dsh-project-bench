// workbench/bots/capabilities.js
// ADR-0009 §6（能力包含领域、工具、读写范围、风险等级、可执行任务类型）
// 层：bots — 能力模型与校验（纯逻辑）。
// 职责：定义能力项的规范结构、校验与匹配规则；供 routing.js 与 permission-service.js 使用。
// 边界：不决定具体候选人选；不执行工具。

import { domainError, CODES } from '../domain/errors.js'

/** 风险档位（ADR-0009 §6：Quick/Standard/Strict）。数值越大越严格。 */
export const RISK_LEVELS = Object.freeze({ quick: 0, standard: 1, strict: 2 })

/** 任务类型（与 ADR-0009 §5 WorkItem 类型对齐）。 */
export const TASK_TYPES = Object.freeze(['implement', 'research', 'design', 'qa', 'security', 'performance', 'review', 'release', 'docs'])

/** 读写范围：read | write | none。 */
export const ACCESS = Object.freeze(['none', 'read', 'write'])

/**
 * 能力项规范结构：
 * {
 *   domain: string,             // 领域标签，如 payment / frontend / db
 *   taskTypes: string[],        // 可执行的任务类型
 *   tools: string[],            // 可用工具名（'*' 表示全部；前缀 '*' 如 'memory_*'）
 *   access: { read: string[], write: string[] },  // 路径模式（glob）
 *   maxRisk: 'quick'|'standard'|'strict',          // 能承担的最高风险档位
 * }
 */
export function assertCapability(cap) {
  if (!cap || typeof cap !== 'object') throw domainError(CODES.INVALID, '能力项必须是对象')
  if (typeof cap.domain !== 'string' || !cap.domain) throw domainError(CODES.INVALID, '能力项需要 domain')
  if (!Array.isArray(cap.taskTypes) || cap.taskTypes.some((t) => !TASK_TYPES.includes(t))) {
    throw domainError(CODES.INVALID, '能力项 taskTypes 非法：' + JSON.stringify(cap.taskTypes))
  }
  if (!Array.isArray(cap.tools)) throw domainError(CODES.INVALID, '能力项需要 tools 数组')
  if (cap.maxRisk && !(cap.maxRisk in RISK_LEVELS)) throw domainError(CODES.INVALID, '能力项 maxRisk 非法：' + cap.maxRisk)
  const access = cap.access || {}
  for (const key of ['read', 'write']) {
    if (access[key] !== undefined && !Array.isArray(access[key])) {
      throw domainError(CODES.INVALID, '能力项 access.' + key + ' 必须是数组')
    }
  }
  return true
}

/** 能力是否覆盖某任务类型。 */
export function canDoTask(cap, taskType) {
  return Array.isArray(cap.taskTypes) && cap.taskTypes.includes(taskType)
}

/** 能力是否能承担某风险档位（maxRisk 越高可接的任务越广）。 */
export function canTakeRisk(cap, risk) {
  const max = RISK_LEVELS[cap.maxRisk || 'standard']
  const need = RISK_LEVELS[risk || 'standard']
  if (max === undefined || need === undefined) return false
  return max >= need
}

/** 工具名匹配：支持 '*' 与前缀通配（如 'memory_*'）。 */
export function toolAllowed(cap, toolName) {
  if (!Array.isArray(cap.tools)) return false
  for (const pattern of cap.tools) {
    if (pattern === '*') return true
    if (pattern === toolName) return true
    if (typeof pattern === 'string' && pattern.endsWith('*') && toolName.startsWith(pattern.slice(0, -1))) return true
  }
  return false
}

/**
 * 能力是否满足一个任务的最低要求。
 * @param {object} cap 能力
 * @param {object} requirement { taskType, risk, tools?, paths? }
 */
export function satisfies(cap, requirement) {
  if (!canDoTask(cap, requirement.taskType)) return false
  if (!canTakeRisk(cap, requirement.risk)) return false
  for (const tool of (requirement.tools || [])) {
    if (!toolAllowed(cap, tool)) return false
  }
  return true
}
