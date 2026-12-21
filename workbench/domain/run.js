// workbench/domain/run.js
// ADR-0009 §6（Run 是一次尝试，绑定 DSH Session）、§7（Run 状态机）、§14
// 层：domain — Run 实体与状态转换（纯逻辑）。

import { domainError, CODES, invalidTransition } from './errors.js'

export const RUN_STATES = Object.freeze(['queued', 'claimed', 'running', 'waiting_human', 'paused', 'succeeded', 'failed', 'cancelled'])
const TERMINAL = Object.freeze(['succeeded', 'failed', 'cancelled'])

const ALLOWED = Object.freeze({
  queued: ['claimed', 'cancelled'],
  claimed: ['running', 'cancelled'],
  running: ['succeeded', 'failed', 'waiting_human', 'paused', 'cancelled'],
  waiting_human: ['running', 'cancelled'],
  paused: ['running', 'cancelled'],
  succeeded: [],
  failed: [],
  cancelled: [],
})

export function isTerminalRun(state) { return TERMINAL.includes(state) }

export function canRunTransition(from, to) {
  if (!RUN_STATES.includes(from)) throw domainError(CODES.INVALID, '非法 Run 状态：' + String(from))
  if (!RUN_STATES.includes(to)) throw domainError(CODES.INVALID, '非法 Run 状态：' + String(to))
  return (ALLOWED[from] || []).includes(to)
}

/**
 * Run 状态转换。终态不可再转（重试用新 Run + 幂等键，不回退旧 Run）。
 */
export function transitionRun(run, to, options = {}) {
  const from = run && run.status ? run.status : 'queued'
  if (!canRunTransition(from, to)) throw invalidTransition(from, to, 'run')
  const next = { ...run, status: to }
  if (to === 'succeeded' || to === 'failed' || to === 'cancelled') {
    next.endedAt = options.at || new Date().toISOString()
    if (to === 'failed') {
      next.failureCode = options.failureCode
      next.failureDetail = options.failureDetail
    }
  }
  if (to === 'paused' || to === 'waiting_human') next.blockedReason = options.reason
  return { run: next, changed: true, audit: { axis: 'run', from, to, at: options.at || new Date().toISOString() } }
}

/** 校验 Run 绑定是否完整（ADR-0009 §6：绑定原生 DSH Session + 执行摘要）。 */
export function assertRunBinding(run) {
  if (!run || !run.dshSessionId) throw domainError(CODES.MISSING_PREREQUISITE, 'Run 必须绑定 dshSessionId')
  if (!run.assignmentId) throw domainError(CODES.MISSING_PREREQUISITE, 'Run 必须绑定 assignmentId')
  return true
}
