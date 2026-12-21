// workbench/application/permission-service.js
// ADR-0009 §6（最小权限）、§8（Worktree 授权路径）、§9.3（记忆权限）、§15、§14
// 层：application — 统一的权限判定与执行。
// 职责：按 Project / Bot / Assignment / Workspace / 工具范围判定读写权限；
//       作为工具执行器与 HTTP 入口的共同授权点，不依赖 Prompt 自觉。

import { domainError, CODES } from '../domain/errors.js'
import { toolAllowed } from '../bots/capabilities.js'
import { checkGrantedPaths } from '../workspaces/path-policy.js'

/**
 * 创建权限服务。
 * @param {object} deps { botRegistry }
 */
export function createPermissionService(deps = {}) {
  const registry = deps.botRegistry

  /**
   * 校验一次工具调用是否允许（ADR-0009 §6/§15：最小权限）。
   * @param {object} ctx {
   *   projectId, botId, assignmentId?, tool, paths?,
   *   workspaceVerified?, grantedPaths?, globalPolicy?
   * }
   * @returns {{allowed:boolean, reason?:string}}
   */
  function checkToolCall(ctx) {
    const botId = String(ctx.botId || '')
    if (!botId) return { allowed: false, reason: '缺少 botId' }
    const bot = registry ? registry.get(botId) : undefined
    if (!bot) {
      // 没有 Registry 时退化为「显式能力列表」校验（调用方传 capabilities）。
      if (!Array.isArray(ctx.capabilities)) return { allowed: false, reason: '未知 Bot 且未提供能力' }
    }
    const capabilities = bot ? bot.capabilities : ctx.capabilities
    // 1) 全局策略（Agent 不可改）：安全/系统指令优先级最高。
    const policy = bot ? bot.globalPolicy : (ctx.globalPolicy || {})
    if (Array.isArray(policy.deniedTools) && policy.deniedTools.includes(ctx.tool)) {
      return { allowed: false, reason: '全局策略禁止工具 ' + ctx.tool }
    }
    // 2) 工具范围：能力必须允许该工具。
    const toolPermitted = capabilities.some((cap) => toolAllowed(cap, ctx.tool))
    if (!toolPermitted) return { allowed: false, reason: 'Bot 能力不包含工具 ' + ctx.tool }
    // 3) 路径范围：写操作必须在授权路径内，且工作树需已验证。
    if (Array.isArray(ctx.paths) && ctx.paths.length > 0) {
      const isWrite = Boolean(ctx.write)
      if (isWrite && !ctx.workspaceVerified) {
        return { allowed: false, reason: '写操作要求工作树已验证（unresolved 不允许受控写入）' }
      }
      const granted = ctx.grantedPaths || []
      const check = checkGrantedPaths(ctx.paths, granted)
      if (!check.allowed) return { allowed: false, reason: '路径越出授权范围：' + check.violations.join(', ') }
    }
    // 4) Assignment 绑定（若提供）：必须有对应 assignmentId。
    if (ctx.requiresAssignment && !ctx.assignmentId) {
      return { allowed: false, reason: '该操作要求绑定 assignmentId' }
    }
    return { allowed: true }
  }

  /** 强制版：不允许时抛领域错误（供工具执行器直接调用）。 */
  function requireToolCall(ctx) {
    const result = checkToolCall(ctx)
    if (!result.allowed) throw domainError(CODES.PERMISSION_DENIED, result.reason, ctx)
    return true
  }

  return { checkToolCall, requireToolCall }
}
