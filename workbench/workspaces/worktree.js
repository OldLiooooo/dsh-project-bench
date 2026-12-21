// workbench/workspaces/worktree.js
// ADR-0009 §8（WorkspaceBinding 字段：absolute_path/branch/baseline_sha/current_head_sha/dirty_state 等）
// 层：workspaces — Worktree 绑定与验证（纯编排，事实来自 git-adapter）。
// 职责：为代码写入 Assignment/Run 创建或绑定实际 Worktree；无法验证时标记 unresolved，
//       不得显示受控完成。不依赖 Prompt 中的路径声明。

import { inspectWorktree, commitExists, changedSince } from './git-adapter.js'
import { checkGrantedPaths } from './path-policy.js'
import { domainError, CODES } from '../domain/errors.js'

/**
 * 绑定并验证一个工作树（ADR-0009 §8）。
 * @param {object} input { absolutePath, branch?, baselineSha?, grantedPaths? }
 * @returns {object} WorkspaceBinding（含 verified / unresolved / violations）
 */
export function bindWorktree(input) {
  const absolutePath = String(input && input.absolutePath || '')
  if (!absolutePath) throw domainError(CODES.INVALID, 'absolutePath 必填')
  const facts = inspectWorktree(absolutePath)
  const binding = {
    absolutePath,
    branch: input.branch,
    baselineSha: input.baselineSha,
    grantedPaths: Array.isArray(input.grantedPaths) ? input.grantedPaths : [],
    createdAt: input.createdAt || new Date().toISOString(),
    assumedUnder: input.deliveryUnitId,
    workItemId: input.workItemId,
    assignmentId: input.assignmentId,
    runId: input.runId,
    dshSessionId: input.dshSessionId,
  }
  if (!facts.verified) {
    return { ...binding, verified: false, unresolved: true, reason: facts.reason || 'worktree-unverifiable', headSha: null, dirtyState: null }
  }
  // 分支校验：若声明了 branch 且与实际不一致 → unresolved（不推断成功）。
  if (binding.branch && binding.branch !== facts.branch) {
    return { ...binding, verified: false, unresolved: true, reason: 'branch-mismatch', expectedBranch: binding.branch, actualBranch: facts.branch, headSha: facts.head, dirtyState: facts.dirty }
  }
  // baseline SHA 必须是有效提交。
  if (binding.baselineSha && !commitExists(absolutePath, binding.baselineSha)) {
    return { ...binding, verified: false, unresolved: true, reason: 'baseline-sha-missing', headSha: facts.head, dirtyState: facts.dirty }
  }
  const changed = changedSince(absolutePath, binding.baselineSha)
  const check = checkGrantedPaths(changed, binding.grantedPaths)
  return {
    ...binding,
    branch: binding.branch || facts.branch,
    verified: true,
    unresolved: false,
    headSha: facts.head,
    currentHeadSha: facts.head,
    commitSha: facts.head,
    actualBranch: facts.branch,
    dirtyState: facts.dirty,
    changedFiles: changed,
    scopeViolations: check.violations,
    allowedScopeVerified: check.allowed,
  }
}

/** 受控完成判据：只有 verified 且无越界改动的工作树才算受控（ADR-0009 §8）。 */
export function isControlledWorktree(binding) {
  return Boolean(binding && binding.verified && !binding.unresolved && binding.allowedScopeVerified
    && binding.headSha && (binding.actualBranch || binding.branch))
}
