// workbench/application/assignment-service.js
// ADR-0009 §6（Assignment 持续责任、Run 一次尝试、幂等操作键）、§7（Run 状态机）、§14
// 层：application — Assignment 与 Run 的创建、认领、暂停、恢复、重试、取消用例。
// 职责：以幂等键避免断线后重复副作用；保证每个 Run 绑定原生 DSH Session 与执行摘要。
// 边界：不调度专家选择（dispatch-service.js）；不实现 DSH 会话适配（runtime/dsh/）。

import { transitionRun, assertRunBinding, isTerminalRun } from '../domain/run.js'
import { domainError, CODES } from '../domain/errors.js'

export function createInMemoryAssignmentRepository() {
  const assignments = new Map()
  const runs = new Map()
  const byIdempotencyKey = new Map()
  return {
    saveAssignment(a) { assignments.set(a.id, a); return a },
    getAssignment(id) { return assignments.get(id) },
    saveRun(r) { runs.set(r.id, r); return r },
    getRun(id) { return runs.get(id) },
    listRuns(assignmentId) { return [...runs.values()].filter((r) => r.assignmentId === assignmentId) },
    getByKey(key) { return byIdempotencyKey.get(key) },
    setKey(key, runId) { byIdempotencyKey.set(key, runId) },
  }
}

export function createAssignmentService(repository) {
  const repo = repository || createInMemoryAssignmentRepository()

  function createAssignment(input) {
    const id = input.id || ('asg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7))
    const assignment = {
      id,
      projectId: input.projectId,
      deliveryUnitId: input.deliveryUnitId,
      workItemId: input.workItemId,
      ownerBotId: input.botId || input.ownerBotId,
      goal: input.goal,
      inputSnapshot: input.inputSnapshot || {},
      grantedPaths: input.grantedPaths || [],
      dependencies: input.dependencies || [],
      exitCriteria: input.exitCriteria || [],
      kind: input.kind || 'execution',
      requestKey: input.requestKey,
      createdBy: input.createdBy,
      createdAt: input.createdAt || new Date().toISOString(),
      status: 'active',
    }
    return repo.saveAssignment(assignment)
  }

  /**
   * 创建 Run（幂等）：相同 idempotencyKey 返回已有 Run，不重复副作用。
   * Run 必须绑定 dshSessionId 与 assignmentId（ADR-0009 §6）。
   */
  function createRun(input) {
    const key = input.idempotencyKey
    if (key) {
      const existingId = repo.getByKey(key)
      if (existingId) return { run: repo.getRun(existingId), created: false }
    }
    if (!input.dshSessionId) throw domainError(CODES.MISSING_PREREQUISITE, 'Run 必须绑定 dshSessionId')
    const id = input.id || ('run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7))
    const run = {
      id,
      assignmentId: input.assignmentId,
      dshSessionId: input.dshSessionId,
      status: 'queued',
      worktree: input.worktree,
      context: input.context || {},
      attempt: input.attempt || 1,
      idempotencyKey: key || undefined,
      createdAt: input.createdAt || new Date().toISOString(),
    }
    assertRunBinding(run)
    repo.saveRun(run)
    if (key) repo.setKey(key, id)
    return { run, created: true }
  }

  /** 推进 Run 状态（终态不可再转；重试请建新 Run）。 */
  function transitionTo(runId, to, options = {}) {
    const run = repo.getRun(runId)
    if (!run) throw domainError(CODES.NOT_FOUND, 'Run 不存在：' + runId)
    if (isTerminalRun(run.status)) {
      throw domainError(CODES.INVALID_TRANSITION, 'Run ' + runId + ' 已是终态 ' + run.status + '；重试应创建新 Run 并复用幂等键', { runId, status: run.status })
    }
    const result = transitionRun(run, to, options)
    repo.saveRun(result.run)
    return result
  }

  /** 重试：以新 Run 承接同一 Assignment，保留幂等键语义。 */
  function retry(runId, input = {}) {
    const old = repo.getRun(runId)
    if (!old || !isTerminalRun(old.status)) throw domainError(CODES.INVALID, '只有终态的 Run 能重试')
    return createRun({
      assignmentId: old.assignmentId,
      dshSessionId: input.dshSessionId,
      worktree: input.worktree || old.worktree,
      context: input.context || old.context,
      attempt: (old.attempt || 1) + 1,
      idempotencyKey: input.idempotencyKey,
    })
  }

  function listRuns(assignmentId) { return repo.listRuns(assignmentId) }

  return { createAssignment, createRun, transitionTo, retry, listRuns, repository: repo }
}
