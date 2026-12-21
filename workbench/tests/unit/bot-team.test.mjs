// §6 Bot 团队：能力注册 / 路由 / 风险档位调度 / Checkpoint / 权限 单元测试（ADR-0009）。
// 运行：node --test --test-isolation=none workbench/tests/unit/bot-team.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

import * as caps from '../../bots/capabilities.js'
import { createBotRegistry } from '../../bots/registry.js'
import { routeCandidates, pickBest } from '../../bots/routing.js'
import { buildCheckpoint, assertCheckpoint } from '../../bots/checkpoint.js'
import { makeAssignment, exitSatisfied } from '../../bots/assignment.js'
import { makeRun, executionSummary } from '../../bots/run.js'
import { createAssignmentService } from '../../application/assignment-service.js'
import { createDispatchService, flowForRisk } from '../../application/dispatch-service.js'
import { createPermissionService } from '../../application/permission-service.js'

const payCap = { domain: 'payment', taskTypes: ['implement', 'review'], tools: ['memory_*', 'git_*'], access: { read: ['src/**'], write: ['src/pay/**'] }, maxRisk: 'strict' }
const uiCap = { domain: 'frontend', taskTypes: ['implement', 'design'], tools: ['read', 'write'], access: { read: ['src/**'], write: ['src/ui/**'] }, maxRisk: 'standard' }
const qaCap = { domain: 'qa', taskTypes: ['qa'], tools: ['criteria_*'], access: { read: ['src/**'], write: [] }, maxRisk: 'strict' }

function registry() {
  const r = createBotRegistry()
  r.register({ id: 'pay-bot', displayName: '支付专家', capabilities: [payCap] })
  r.register({ id: 'ui-bot', displayName: '前端', capabilities: [uiCap] })
  r.register({ id: 'qa-bot', displayName: 'QA', capabilities: [qaCap] })
  return r
}

test('能力模型：校验、任务类型、风险档位、工具通配', () => {
  assert.equal(caps.assertCapability(payCap), true)
  assert.throws(() => caps.assertCapability({ domain: 'x', taskTypes: ['bogus'], tools: [] }), { code: 'INVALID' })
  assert.equal(caps.canDoTask(payCap, 'implement'), true)
  assert.equal(caps.canDoTask(payCap, 'qa'), false)
  assert.equal(caps.canTakeRisk(uiCap, 'strict'), false)
  assert.equal(caps.canTakeRisk(payCap, 'strict'), true)
  assert.equal(caps.toolAllowed(payCap, 'memory_write'), true)  // memory_* 通配
  assert.equal(caps.toolAllowed(payCap, 'bash'), false)
  assert.equal(caps.satisfies(payCap, { taskType: 'implement', risk: 'strict', tools: ['memory_read'] }), true)
})

test('Registry：注册、能力判断、未知 Bot 报错、身份不等于数量上限', () => {
  const r = registry()
  assert.equal(r.listActive().length, 3)
  assert.equal(r.canPerform('pay-bot', { taskType: 'implement', risk: 'strict' }), true)
  assert.equal(r.canPerform('ui-bot', { taskType: 'implement', risk: 'strict' }), false)
  assert.throws(() => r.assertKnown('ghost'), { code: 'NOT_FOUND' })
  // 再注册一个专家：不设数量上限
  r.register({ id: 'sec-bot', capabilities: [{ domain: 'security', taskTypes: ['qa'], tools: [], maxRisk: 'strict' }] })
  assert.equal(r.listActive().length, 4)
})

test('路由：按能力/风险/领域/可用性/冲突筛选，LLM 提议只影响排序不过滤权限', () => {
  const r = registry()
  const base = { registry: r, taskType: 'implement', risk: 'standard', domain: 'frontend' }
  const cands = routeCandidates(base)
  assert.ok(cands.length >= 1)
  assert.equal(cands[0].botId, 'ui-bot')
  assert.equal(pickBest(base).botId, 'ui-bot')
  // 冲突排除前端 → 只剩支付专家（standard 也能做 implement）
  const withConflict = routeCandidates({ ...base, conflictBots: new Set(['ui-bot']) })
  assert.ok(!withConflict.some((c) => c.botId === 'ui-bot'))
  // 不可用排除
  assert.ok(!routeCandidates({ ...base, availability: { 'ui-bot': false } }).some((c) => c.botId === 'ui-bot'))
  // LLM 提议一个无权限的 bot 不会让它入选
  assert.ok(!routeCandidates({ ...base, prefer: ['qa-bot'] }).some((c) => c.botId === 'qa-bot'))
  // strict 实现任务只有支付专家
  assert.equal(pickBest({ registry: r, taskType: 'implement', risk: 'strict' }).botId, 'pay-bot')
})

test('风险档位：Quick/Standard/Strict 对应不同流程强度', () => {
  assert.deepEqual(flowForRisk('quick'), { risk: 'quick', independentQA: false, gate: false, worktreeRequired: false, humanApproval: false })
  assert.equal(flowForRisk('standard').independentQA, true)
  assert.equal(flowForRisk('strict').humanApproval, true)
  assert.throws(() => flowForRisk('bogus'), { code: 'INVALID' })
})

test('dispatch-service：预演 + 实际派单；高风险需 worktree；幂等键不重复', () => {
  const r = registry()
  const svc = createDispatchService({ botRegistry: r, assignmentService: createAssignmentService() })
  const task = {
    projectId: 'p', deliveryUnitId: 'du', workItemId: 'wi', taskType: 'implement', risk: 'strict',
    domain: 'payment', dshSessionId: 'dsh-1', idempotencyKey: 'k-dispatch',
    worktree: { absolutePath: '/wt' },
  }
  const preview = svc.preview(task)
  assert.equal(preview.best.botId, 'pay-bot')
  const d1 = svc.dispatch(task)
  assert.equal(d1.chosen.botId, 'pay-bot')
  assert.equal(d1.flow.risk, 'strict')
  assert.equal(d1.created, true)
  const d2 = svc.dispatch({ ...task, dshSessionId: 'dsh-2' })
  assert.equal(d2.created, false)
  assert.equal(d2.run.id, d1.run.id)
  // 高风险无 worktree 被拒
  assert.throws(() => svc.dispatch({ ...task, worktree: null, idempotencyKey: 'k2' }), { code: 'MISSING_PREREQUISITE' })
  // 无候选被拒
  assert.throws(() => svc.dispatch({ ...task, taskType: 'qa', risk: 'strict', prefer: [], idempotencyKey: 'k3', availability: { 'pay-bot': false, 'qa-bot': false } }), { code: 'NOT_FOUND' })
})

test('Checkpoint：构造、恢复前置、工作记忆不替代证据', () => {
  const cp = buildCheckpoint({ runId: 'r1', assignmentId: 'a1', status: 'succeeded', completed: ['x'], lastVerifiedSha: 'sha1', evidenceIds: ['e1'], workingNotes: '下次注意资金守恒' })
  assert.equal(cp.evidenceIds.length, 1)
  assert.equal(assertCheckpoint(cp), true)
  assert.throws(() => assertCheckpoint(buildCheckpoint({ runId: 'r2' })), { code: 'MISSING_PREREQUISITE' })
})

test('Assignment 记录 / 退出条件 / Run 执行摘要', () => {
  const a = makeAssignment({ workItemId: 'wi', ownerBotId: 'pay-bot', exitCriteria: ['AC1', 'AC2'] })
  assert.equal(exitSatisfied(a, { metCriteria: ['AC1'] }), false)
  assert.equal(exitSatisfied(a, { metCriteria: ['AC1', 'AC2'] }), true)
  assert.throws(() => makeAssignment({ workItemId: 'wi' }), { code: 'INVALID' })
  const r = makeRun({ assignmentId: a.id, dshSessionId: 'dsh-1' })
  const summary = executionSummary(r, { status: 'succeeded', changedFiles: ['src/pay/a.ts'], evidenceIds: ['e1'] })
  assert.equal(summary.runId, r.id)
  assert.equal(summary.changedFiles.length, 1)
})

test('权限服务：全局策略 > 工具范围 > 路径授权 > 工作树验证', () => {
  const r = registry()
  const perm = createPermissionService({ botRegistry: r })
  const base = { projectId: 'p', botId: 'pay-bot', tool: 'memory_read', grantedPaths: ['src/pay/**'] }
  assert.equal(perm.checkToolCall({ ...base, paths: ['src/pay/a.ts'], workspaceVerified: true }).allowed, true)
  assert.equal(perm.checkToolCall({ ...base, paths: ['src/other/a.ts'], workspaceVerified: true }).allowed, false)
  // 写操作要求工作树已验证
  assert.equal(perm.checkToolCall({ ...base, tool: 'git_commit', paths: ['src/pay/a.ts'], write: true, workspaceVerified: false }).allowed, false)
  assert.equal(perm.checkToolCall({ ...base, tool: 'git_commit', paths: ['src/pay/a.ts'], write: true, workspaceVerified: true }).allowed, true)
  // 工具不在能力内
  assert.equal(perm.checkToolCall({ ...base, tool: 'bash', workspaceVerified: true }).allowed, false)
  // 全局策略禁止优先
  r.register({ id: 'locked', capabilities: [{ domain: 'x', taskTypes: ['research'], tools: ['*'] }], globalPolicy: { deniedTools: ['bash'] } })
  assert.equal(perm.checkToolCall({ ...base, botId: 'locked', tool: 'bash', workspaceVerified: true }).allowed, false)
  // 强制版抛错
  assert.throws(() => perm.requireToolCall({ ...base, tool: 'bash', workspaceVerified: true }), { code: 'PERMISSION_DENIED' })
})
