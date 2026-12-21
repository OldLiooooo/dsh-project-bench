// workbench/bots/checkpoint.js
// ADR-0009 §6（Run 结束生成结构化 Checkpoint）、§9.1（Run 工作记忆）
// 层：bots — Run Checkpoint 结构化模型。
// 职责：记录完成项、失败项、最后验证 SHA、当前工作树、下一步、未决问题和证据引用；
//       支持暂停/恢复/重试时的上下文重建。Checkpoint 不是项目事实，不替代 Evidence。

import { domainError, CODES } from '../domain/errors.js'

/** 从 Run 结束事实构造 Checkpoint（纯函数）。 */
export function buildCheckpoint(input) {
  if (!input || !input.runId) throw domainError(CODES.INVALID, 'Checkpoint 需要 runId')
  return {
    runId: input.runId,
    assignmentId: input.assignmentId,
    status: input.status || 'succeeded',
    completed: Array.isArray(input.completed) ? input.completed : [],
    failed: Array.isArray(input.failed) ? input.failed : [],
    lastVerifiedSha: input.lastVerifiedSha || null,
    worktree: input.worktree || null,        // { path, head, branch, dirty, changes }
    nextSteps: Array.isArray(input.nextSteps) ? input.nextSteps : [],
    openQuestions: Array.isArray(input.openQuestions) ? input.openQuestions : [],
    evidenceIds: Array.isArray(input.evidenceIds) ? input.evidenceIds : [],
    // 注意：Checkpoint 的 notes 是工作记忆，不是长期记忆；要长期保留需走 memory_propose。
    workingNotes: typeof input.workingNotes === 'string' ? input.workingNotes : '',
    createdAt: input.createdAt || new Date().toISOString(),
  }
}

/** 校验 Checkpoint 基本结构（可恢复性前置）。 */
export function assertCheckpoint(cp) {
  if (!cp || !cp.runId) throw domainError(CODES.INVALID, 'Checkpoint 缺 runId')
  if (!cp.worktree && !cp.lastVerifiedSha) {
    throw domainError(CODES.MISSING_PREREQUISITE, 'Checkpoint 至少要有 worktree 或 lastVerifiedSha 才能恢复上下文', { runId: cp.runId })
  }
  return true
}
