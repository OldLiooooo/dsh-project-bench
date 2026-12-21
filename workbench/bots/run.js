// workbench/bots/run.js
// ADR-0009 §6（Run 绑定原生 DSH Session、执行摘要与幂等操作键）、§7（Run 状态机）、§14
// 层：bots — Run 记录构造与绑定校验（状态机在 domain/run.js，用例在 application/assignment-service.js）。

import { domainError, CODES } from '../domain/errors.js'

/** 构造 Run 记录（一次执行尝试，绑定 DSH Session）。 */
export function makeRun(input) {
  if (!input || !input.assignmentId) throw domainError(CODES.INVALID, 'Run 需要 assignmentId')
  if (!input.dshSessionId) throw domainError(CODES.MISSING_PREREQUISITE, 'Run 必须绑定 dshSessionId')
  return {
    id: input.id || ('run-' + Date.now().toString(36)),
    assignmentId: input.assignmentId,
    dshSessionId: input.dshSessionId,
    status: input.status || 'queued',
    worktree: input.worktree || null,
    context: input.context || {},
    attempt: input.attempt || 1,
    idempotencyKey: input.idempotencyKey,
    createdAt: input.createdAt || new Date().toISOString(),
  }
}

/** 执行摘要（Run 结束时写，供 Checkpoint 与 PM 汇报）。 */
export function executionSummary(run, result) {
  return {
    runId: run.id,
    status: result.status || run.status,
    durationMs: result.durationMs,
    failureCode: result.failureCode,
    failureDetail: result.failureDetail,
    changedFiles: Array.isArray(result.changedFiles) ? result.changedFiles : [],
    evidenceIds: Array.isArray(result.evidenceIds) ? result.evidenceIds : [],
  }
}
