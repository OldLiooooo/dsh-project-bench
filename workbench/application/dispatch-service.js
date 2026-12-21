// workbench/application/dispatch-service.js
// ADR-0009 §6（按依赖/风险/能力/可用性/文件冲突路由；LLM 提议、确定性策略校验）、§12、§14
// 层：application — 任务排队与专家调度用例。
// 职责：根据能力与风险档位（Quick/Standard/Strict）选择 Bot、创建 Assignment/Run；
//       处理依赖、冲突文件串行、并发与重试。
// 边界：不修改 BotProfile 权限本身；最终权限与工作树校验由 permission-service / workspaces 完成。

import { domainError, CODES } from '../domain/errors.js'
import { routeCandidates, pickBest } from '../bots/routing.js'
import { RISK_LEVELS } from '../bots/capabilities.js'

/**
 * 风险档位 → 流程强度（ADR-0009 §6：小改动轻流程，高风险严格流程）。
 * 返回需要哪些环节（供上层构造任务清单；这里只给策略，不执行）。
 */
export function flowForRisk(risk) {
  const level = RISK_LEVELS[risk || 'standard']
  if (level === undefined) throw domainError(CODES.INVALID, '未知风险档位：' + risk)
  if (level === 0) return { risk: 'quick', independentQA: false, gate: false, worktreeRequired: false, humanApproval: false }
  if (level === 1) return { risk: 'standard', independentQA: true, gate: false, worktreeRequired: true, humanApproval: false }
  return { risk: 'strict', independentQA: true, gate: true, worktreeRequired: true, humanApproval: true }
}

/**
 * P0 派单模式闸门：当前只实现自动匹配。
 *
 * `direct` / `targetBotId` 是 I2 的契约；在真正实现「指定谁就只能由谁执行」之前，
 * 任何点名请求都必须在这里失败，不能把 targetBotId 当未知字段忽略后退化成排序。
 * 旧调用不带 mode / targetBotId，继续按自动匹配执行。
 * @param {object} task
 * @returns {'auto'}
 */
export function assertDispatchModeSupported(task = {}) {
  const mode = task.mode
  const hasTarget = task.targetBotId !== undefined && task.targetBotId !== null && task.targetBotId !== ''
  if (mode !== undefined && mode !== null && mode !== 'auto' && mode !== 'direct') {
    throw domainError(CODES.INVALID, '未知派单模式：' + String(mode) + '（当前仅支持 auto）', {
      mode, supportedModes: ['auto'],
    })
  }
  if (mode === 'direct' || hasTarget) {
    throw domainError(CODES.INVALID, '当前版本只支持自动匹配，不能指定 Bot 派单；请求未被受理，也未创建 Assignment 或 Run', {
      reason: 'DIRECT_DISPATCH_UNSUPPORTED', mode: mode || 'direct', targetBotId: task.targetBotId ?? null,
      supportedModes: ['auto'],
    })
  }
  return 'auto'
}

/**
 * 创建调度器。
 * @param {object} deps { botRegistry, assignmentService, permissionService? }
 */
export function createDispatchService(deps) {
  const { botRegistry, assignmentService } = deps
  if (!botRegistry) throw domainError(CODES.INVALID, 'dispatch-service 需要 botRegistry')
  if (!assignmentService) throw domainError(CODES.INVALID, 'dispatch-service 需要 assignmentService')

  /**
   * 为一个 WorkItem 选 Bot 并创建 Assignment + Run。
   * @param {object} task {
   *   projectId, deliveryUnitId, workItemId, taskType, risk, domain?, tools?, paths?,
   *   dshSessionId, goal?, inputSnapshot?, grantedPaths?, dependencies?,
   *   availability?, busyBots?, conflictBots?, prefer?, idempotencyKey?
   * }
   */
  function dispatch(task) {
    // 模式闸门必须在幂等重放之前：同 key 的历史自动派单，不能替一个点名请求冒充成功。
    const mode = assertDispatchModeSupported(task)
    const flow = flowForRisk(task.risk)
    // 幂等：同一个 idempotencyKey 已派过单 → 直接返回已有 Run/Assignment，不再新建 Assignment。
    const repo = assignmentService.repository
    if (task.idempotencyKey && repo && typeof repo.getByKey === 'function') {
      const existingId = repo.getByKey(task.idempotencyKey)
      if (existingId) {
        const run = repo.getRun(existingId)
        if (run) {
          const assignment = repo.getAssignment ? repo.getAssignment(run.assignmentId) : undefined
          return {
            assignment, run, created: false, mode,
            chosen: assignment ? { botId: assignment.ownerBotId || assignment.botId, score: 0, reason: 'idempotent-replay' } : undefined,
            candidates: [], flow,
          }
        }
      }
    }
    const candidates = routeCandidates({
      registry: botRegistry,
      taskType: task.taskType,
      risk: task.risk,
      domain: task.domain,
      tools: task.tools,
      paths: task.paths,
      availability: task.availability,
      busyBots: task.busyBots,
      conflictBots: task.conflictBots,
      prefer: task.prefer,
    })
    if (candidates.length === 0) {
      throw domainError(CODES.NOT_FOUND, '没有能承担该任务（' + task.taskType + '/' + (task.risk || 'standard') + '）的可用 Bot', {
        taskType: task.taskType, risk: task.risk,
      })
    }
    const chosen = candidates[0] // 确定性排序已定；LLM 的 prefer 只影响排序
    // 高风险任务必须有受控工作树（这里检查事实是否声明；实际校验在 worktree 绑定处）。
    if (flow.worktreeRequired && !task.worktree) {
      throw domainError(CODES.MISSING_PREREQUISITE, '风险档位 ' + flow.risk + ' 需要绑定受控 worktree', { task })
    }
    // 运行前置校验放在建 Assignment 之前：缺 dshSessionId 时不能残留孤儿 Assignment（审计 P2-2）。
    if (!task.dshSessionId) {
      throw domainError(CODES.MISSING_PREREQUISITE, '派单缺少 dshSessionId（必须先有 DSH 会话）', { task })
    }
    const assignment = assignmentService.createAssignment({
      projectId: task.projectId,
      deliveryUnitId: task.deliveryUnitId,
      workItemId: task.workItemId,
      botId: chosen.botId,
      goal: task.goal,
      inputSnapshot: task.inputSnapshot,
      grantedPaths: task.grantedPaths || [],
      dependencies: task.dependencies || [],
    })
    const created = assignmentService.createRun({
      assignmentId: assignment.id,
      dshSessionId: task.dshSessionId,
      worktree: task.worktree,
      context: { taskType: task.taskType, risk: task.risk, domain: task.domain },
      idempotencyKey: task.idempotencyKey,
    })
    return { assignment, run: created.run, created: created.created, mode, chosen, candidates, flow }
  }

  /** 预演（不落库）：只看候选与流程，供 PM/用户确认。 */
  function preview(task) {
    const mode = assertDispatchModeSupported(task)
    const flow = flowForRisk(task.risk)
    const candidates = routeCandidates({
      registry: botRegistry, taskType: task.taskType, risk: task.risk,
      domain: task.domain, tools: task.tools, paths: task.paths,
      availability: task.availability, busyBots: task.busyBots,
      conflictBots: task.conflictBots, prefer: task.prefer,
    })
    return { mode, flow, candidates, best: pickBest({ registry: botRegistry, taskType: task.taskType, risk: task.risk, prefer: task.prefer }) }
  }

  return { dispatch, preview, flowForRisk }
}
