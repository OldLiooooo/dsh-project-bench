// ADR-0009 §11.1 上下文预算接线 + §11.2/§14 Token 指标采集单测
// 覆盖：applyBudget 截断顺序与硬上限、systemPolicy 永不裁、diagnose 兼容、
//       recordMetricsSample + collectDeliveryMetrics（真实 ProjectDb）、prompts.js 接线回归。
// 运行：node --test --test-reporter=spec --test-isolation=none workbench/tests/unit/budget-metrics.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { estimateTokens } from '../../host/util.js'
import * as store from '../../host/store.js'
import {
  applyBudget, diagnose, defaultBudget, BUDGET_BLOCKS, TRUNCATION_PRIORITY,
} from '../../application/context-budget.js'
import {
  recordMetricsSample, collectDeliveryMetrics, computeDeliveryMetrics,
  DELIVERY_METRIC_NAMES, METRICS_SAMPLE_KIND, METRICS_SAMPLE_FIELDS,
} from '../../application/metrics.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-budget-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-budget', projectName: '预算指标', root })
  return {
    root,
    db,
    cleanup() {
      try { db.close() } catch (error) { /* closed */ }
      try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* best effort */ }
    },
  }
}

/** n 个 CJK 字 = n token（estimateTokens 对 CJK 每字 1 token，便于精确构造）。 */
function cjk(n) { return '字'.repeat(n) }

function smallBlocks(overrides = {}) {
  return {
    systemPolicy: cjk(100),
    botMemory: cjk(500),
    l0: cjk(300),
    l1: cjk(200),
    l2: cjk(400),
    taskBrief: cjk(300),
    toolHistory: cjk(500),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// §11.1 上下文预算
// ---------------------------------------------------------------------------

test('diagnose：保留旧字段（usage/total/hardLimit/overHardLimit/overBlocks）并新增 remaining/overBy', () => {
  const d = diagnose({ botMemory: cjk(100), l0: 'abc', toolHistory: 'x'.repeat(50) })
  assert.equal(d.overHardLimit, false)
  assert.ok(d.total > 0)
  assert.equal(d.usage.botMemory.tokens, 100)
  assert.equal(d.usage.l0.tokens, estimateTokens('abc'))
  assert.equal(d.usage.botMemory.budget, 2000)
  assert.equal(d.hardLimit, 8000)
  assert.equal(d.remaining, 8000 - d.total)
  assert.equal(d.overBy, 0)
  assert.deepEqual(d.overBlocks, [])

  const over = diagnose({ botMemory: cjk(100000) }, { hardLimit: 100 })
  assert.equal(over.overHardLimit, true)
  assert.ok(over.overBlocks.includes('botMemory'))
  assert.equal(over.hardLimit, 100)
  assert.equal(over.remaining, 0)
  assert.equal(over.overBy, over.total - 100)

  // 空/非法输入不抛
  assert.equal(diagnose(undefined).total, 0)
  assert.equal(diagnose(undefined).overHardLimit, false)
})

test('applyBudget：预算内不截断，返回结构与 diagnose 一致', () => {
  const blocks = smallBlocks() // 合计 2300 token，均未超各自块预算，总量 < 8000
  const result = applyBudget(blocks)
  assert.deepEqual(result.truncated, [])
  assert.equal(result.total, 2300)
  assert.equal(result.hardLimit, 8000)
  assert.equal(result.overHardLimit, false)
  for (const key of BUDGET_BLOCKS) {
    assert.equal(result.blocks[key], blocks[key], key + ' 不应被改动')
    assert.equal(result.usage[key].tokens, estimateTokens(blocks[key]))
  }
  assert.ok(result.diagnostics && typeof result.diagnostics === 'object')
  assert.equal(result.diagnostics.total, 2300)
  assert.equal(result.diagnostics.before.total, 2300)
  assert.deepEqual(result.diagnostics.truncated, [])
  assert.deepEqual(result.diagnostics.trimOrder, [...TRUNCATION_PRIORITY, 'systemPolicy'])
})

test('applyBudget：按块预算截断，顺序遵循 ADR 优先级；systemPolicy 永不裁', () => {
  const blocks = {
    systemPolicy: cjk(1200), // 超 800 块预算但永不裁
    botMemory: cjk(500),
    l0: cjk(300),
    l1: cjk(200),
    l2: cjk(2000), // 超 900
    taskBrief: cjk(1000), // 超 600
    toolHistory: cjk(3000), // 超 2000
  }
  const result = applyBudget(blocks)
  // 截断顺序：toolHistory → taskBrief → l2（l1/botMemory/l0 未超块预算）
  assert.deepEqual(result.truncated, ['toolHistory', 'taskBrief', 'l2'])
  assert.deepEqual(TRUNCATION_PRIORITY, ['toolHistory', 'taskBrief', 'l2', 'l1', 'botMemory', 'l0'])
  // systemPolicy 原样保留，即使超出自己的块预算
  assert.equal(result.blocks.systemPolicy, blocks.systemPolicy)
  assert.equal(estimateTokens(result.blocks.systemPolicy), 1200)
  assert.equal(result.usage.systemPolicy.over, true)
  // 各超限块被压回块预算内（含省略号后的实际 token）
  assert.ok(estimateTokens(result.blocks.toolHistory) <= 2000 && estimateTokens(result.blocks.toolHistory) >= 1999)
  assert.ok(estimateTokens(result.blocks.taskBrief) <= 600 && estimateTokens(result.blocks.taskBrief) >= 599)
  assert.ok(estimateTokens(result.blocks.l2) <= 900 && estimateTokens(result.blocks.l2) >= 899)
  // 未超块预算的块原样保留
  assert.equal(result.blocks.botMemory, blocks.botMemory)
  assert.equal(result.blocks.l0, blocks.l0)
  assert.equal(result.blocks.l1, blocks.l1)
  // 总量 = 1200 + 500 + 300 + 200 + 900 + 600 + 2000 = 5700 ≤ 8000
  assert.equal(result.total, 5700)
  assert.equal(result.overHardLimit, false)
  assert.deepEqual(result.diagnostics.truncated, ['toolHistory', 'taskBrief', 'l2'])
})

test('applyBudget：超 hardLimit 时按优先级先裁 toolHistory，尽量保留高优先级块', () => {
  const blocks = smallBlocks() // 2300
  const result = applyBudget(blocks, { hardLimit: 2000 }) // 需裁 300
  assert.deepEqual(result.truncated, ['toolHistory'])
  assert.ok(estimateTokens(result.blocks.toolHistory) <= 200)
  assert.ok(estimateTokens(result.blocks.toolHistory) >= 199)
  for (const key of ['systemPolicy', 'botMemory', 'l0', 'l1', 'l2', 'taskBrief']) {
    assert.equal(result.blocks[key], blocks[key], key + ' 应完整保留')
  }
  assert.ok(result.total <= 2000)
  assert.equal(result.total, 2000)
  assert.equal(result.overHardLimit, false)
})

test('applyBudget：继续按 toolHistory → taskBrief → l2 顺序裁，更高优先级的 l1/botMemory/l0 不动', () => {
  const blocks = smallBlocks() // 2300
  const result = applyBudget(blocks, { hardLimit: 1300 }) // 需裁 1000
  // 先整块去掉 toolHistory(500) → 1800；再整块去掉 taskBrief(300) → 1500；
  // l2(400) 只需截到 200 就回到 1300，l1/botMemory/l0/systemPolicy 完整保留。
  assert.deepEqual(result.truncated, ['toolHistory', 'taskBrief', 'l2'])
  assert.equal(result.blocks.toolHistory, '')
  assert.equal(result.blocks.taskBrief, '')
  assert.ok(estimateTokens(result.blocks.l2) <= 200)
  assert.ok(estimateTokens(result.blocks.l2) >= 199)
  for (const key of ['systemPolicy', 'botMemory', 'l0', 'l1']) {
    assert.equal(result.blocks[key], blocks[key], key + ' 应完整保留')
  }
  assert.ok(result.total <= 1300)
  assert.equal(result.total, 1300)
  assert.equal(result.overHardLimit, false)
})

test('applyBudget：只剩 systemPolicy 仍超限时保留并标 overHardLimit', () => {
  const blocks = smallBlocks({ systemPolicy: cjk(900) })
  const result = applyBudget(blocks, { hardLimit: 200 })
  assert.equal(result.blocks.systemPolicy, blocks.systemPolicy, 'systemPolicy 永不裁')
  assert.equal(estimateTokens(result.blocks.systemPolicy), 900)
  for (const key of TRUNCATION_PRIORITY) assert.equal(result.blocks[key], '', key + ' 应被裁空')
  assert.deepEqual(result.truncated, ['toolHistory', 'taskBrief', 'l2', 'l1', 'botMemory', 'l0'])
  assert.equal(result.total, 900)
  assert.equal(result.hardLimit, 200)
  assert.equal(result.overHardLimit, true)
  assert.equal(result.usage.systemPolicy.tokens, 900)
  assert.equal(result.diagnostics.overHardLimit, true)
  assert.equal(result.diagnostics.before.total, 3100)
  assert.equal(result.diagnostics.savedTokens, 2200)

  // hardLimit=0 同样只保留 systemPolicy
  const zero = applyBudget(blocks, { hardLimit: 0 })
  assert.equal(zero.blocks.systemPolicy, blocks.systemPolicy)
  assert.equal(zero.total, 900)
  assert.equal(zero.overHardLimit, true)
  assert.equal(zero.truncated.length, 6)
})

test('applyBudget：预算里显式覆盖块预算与 hardLimit 生效', () => {
  const blocks = smallBlocks()
  const result = applyBudget(blocks, { toolHistory: 100, botMemory: 200, hardLimit: 500 })
  // 先块级：toolHistory 500→100，botMemory 500→200；总量 2300-400-300=1600
  // 再 hardLimit 500：toolHistory 100 去掉→1500；taskBrief 300 去掉→1200；l2 400 去掉→800；
  // l1 200 去掉→600；botMemory 200 只需截到 100 就回到 500，l0(300) 无需再裁。
  assert.equal(result.blocks.systemPolicy, blocks.systemPolicy)
  assert.equal(result.blocks.l0, blocks.l0, 'l0 是最后才裁的块，此时已回到 hardLimit 内，应完整保留')
  assert.equal(result.blocks.toolHistory, '')
  assert.ok(estimateTokens(result.blocks.botMemory) <= 100 && estimateTokens(result.blocks.botMemory) >= 99)
  assert.equal(result.total, 500)
  assert.ok(result.total <= 500)
  assert.equal(result.overHardLimit, false)
  assert.ok(result.truncated.includes('toolHistory'))
  assert.ok(result.truncated.includes('botMemory'))
})

// ---------------------------------------------------------------------------
// §11.2 / §14 Token 指标采集
// ---------------------------------------------------------------------------

function insertDeliveryUnit(db, id, state) {
  const at = '2026-12-01T00:00:00.000Z'
  db.db.prepare(
    'INSERT INTO delivery_units(id, project_id, goal_id, title, state_json, facts_json, worktree_json, acceptance_json, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, db.projectId, null, '交付 ' + id, JSON.stringify(state), '{}', null, '[]', 'active', at, at)
}

test('recordMetricsSample + collectDeliveryMetrics：真实 ProjectDb 聚合 7 项指标', (t) => {
  const fx = newDb()
  t.after(() => fx.cleanup())
  const { db } = fx

  // delivery_units：2 个验收通过，其中 1 个已合入
  insertDeliveryUnit(db, 'du-1', { implementation: 'complete', verification: 'passed', integration: 'merged', release: 'not_released' })
  insertDeliveryUnit(db, 'du-2', { implementation: 'complete', verification: 'passed', integration: 'pr_open', release: 'not_released' })
  insertDeliveryUnit(db, 'du-3', { implementation: 'in_progress', verification: 'pending', integration: 'not_started', release: 'not_released' })
  insertDeliveryUnit(db, 'du-4', { implementation: 'complete', verification: 'rejected', integration: 'not_started', release: 'not_released' })

  // 两条样本事件（不同 at，用于验证 since 过滤）
  const s1 = recordMetricsSample(db, {
    at: '2026-12-01T00:00:00.000Z',
    totalTokens: 1000, cachedTokens: 200, inputTokens: 1000, retryTokens: 100,
    retrievals: 10, duplicateRetrievals: 2, humanInterventions: 1, rejectedQa: 1,
  })
  assert.equal(s1.ok, true)
  assert.equal(s1.kind, METRICS_SAMPLE_KIND)
  assert.equal(s1.payload.totalTokens, 1000)
  assert.equal(s1.payload.rejectedQa, 1)
  assert.ok(s1.seq > 0 && s1.id)

  // snake_case 兼容 + 缺省字段规范化为 0
  const s2 = recordMetricsSample(db, {
    at: '2026-12-10T00:00:00.000Z',
    total_tokens: 500, cached_tokens: 100, input_tokens: 500, retry_tokens: 50,
    retrievals: 5, duplicate_retrievals: 1, human_interventions: 2,
  })
  assert.equal(s2.ok, true)
  assert.equal(s2.payload.totalTokens, 500)
  assert.equal(s2.payload.duplicateRetrievals, 1)
  assert.equal(s2.payload.rejectedQa, 0)
  for (const key of METRICS_SAMPLE_FIELDS) assert.equal(typeof s2.payload[key], 'number', key + ' 必须是数值')

  // 事件确实落在 events 表（不新增表）
  const rows = db.db.prepare("SELECT * FROM events WHERE kind = 'metrics/sample' ORDER BY seq ASC").all()
  assert.equal(rows.length, 2)
  assert.equal(JSON.parse(rows[0].payload_json).totalTokens, 1000)
  assert.ok(rows[0].id === s1.id && rows[1].id === s2.id)

  // 全量聚合
  const all = collectDeliveryMetrics(db)
  assert.equal(all.error, undefined)
  assert.equal(all.tokens_per_accepted_delivery, 750) // 1500 / 2
  assert.equal(all.tokens_per_merged_delivery, 1500) // 1500 / 1
  assert.equal(all.tokens_per_rejected_qa, 1500) // 1500 / 1
  assert.equal(all.context_reuse_rate, 0.2) // 300 / 1500
  assert.equal(all.duplicate_retrieval_rate, 0.2) // 3 / 15
  assert.equal(all.retry_token_ratio, 0.1) // 150 / 1500
  assert.equal(all.human_intervention_count, 3)
  for (const name of DELIVERY_METRIC_NAMES) assert.ok(name in all, '结果应包含 ' + name)
  assert.equal(all.sourceCounts.deliveryUnits, 4)
  assert.equal(all.sourceCounts.acceptedDeliveries, 2)
  assert.equal(all.sourceCounts.mergedDeliveries, 1)
  assert.equal(all.sourceCounts.sampleEvents, 2)
  assert.equal(all.sourceCounts.rejectedQa, 1)
  assert.equal(all.sourceCounts.rejectedQaEvents, 0)
  assert.equal(all.sourceCounts.totalTokens, 1500)
  assert.equal(all.sourceCounts.cachedTokens, 300)
  assert.equal(all.sourceCounts.retryTokens, 150)
  assert.equal(all.sourceCounts.retrievals, 15)
  assert.equal(all.sourceCounts.duplicateRetrievals, 3)
  assert.equal(all.sourceCounts.humanInterventions, 3)

  // QA 拒签事件：session/end payload.failureCode='QA_REJECTED' 也计入 rejectedQa
  db.tx(() => db.appendEvent({
    kind: 'session/end', at: '2026-12-11T00:00:00.000Z', subjectType: 'session', subjectId: 'sess-qa',
    payload: { name: '验收-预算-验收', status: 'failed', failureCode: 'QA_REJECTED' },
  }))
  const withQaReject = collectDeliveryMetrics(db)
  assert.equal(withQaReject.sourceCounts.rejectedQaEvents, 1)
  assert.equal(withQaReject.sourceCounts.rejectedQa, 2) // 样本 1 + 事件 1
  assert.equal(withQaReject.tokens_per_rejected_qa, 750) // 1500 / 2

  // since 过滤（按 event.at）：只保留 2026-12-05 之后的样本
  const recent = collectDeliveryMetrics(db, { since: '2026-12-05T00:00:00.000Z' })
  assert.equal(recent.error, undefined)
  assert.equal(recent.sourceCounts.sampleEvents, 1)
  assert.equal(recent.sourceCounts.totalTokens, 500)
  assert.equal(recent.sourceCounts.cachedTokens, 100)
  assert.equal(recent.sourceCounts.retryTokens, 50)
  assert.equal(recent.sourceCounts.retrievals, 5)
  assert.equal(recent.sourceCounts.duplicateRetrievals, 1)
  assert.equal(recent.sourceCounts.humanInterventions, 2)
  assert.equal(recent.sourceCounts.rejectedQaEvents, 1)
  assert.equal(recent.sourceCounts.rejectedQa, 1)
  assert.equal(recent.tokens_per_accepted_delivery, 250) // 500 / 2
  assert.equal(recent.tokens_per_merged_delivery, 500)
  assert.equal(recent.tokens_per_rejected_qa, 500) // 500 / 1
  assert.equal(recent.retry_token_ratio, 0.1)
  assert.equal(recent.human_intervention_count, 2)

  // until 过滤：只取 12-01 那条样本（不含 12-11 拒签事件）
  const early = collectDeliveryMetrics(db, { until: '2026-12-05T00:00:00.000Z' })
  assert.equal(early.sourceCounts.sampleEvents, 1)
  assert.equal(early.sourceCounts.totalTokens, 1000)
  assert.equal(early.sourceCounts.rejectedQaEvents, 0)
  assert.equal(early.tokens_per_rejected_qa, 1000) // 1000 / 1（样本 rejectedQa=1）
})

test('collectDeliveryMetrics：空库数据不足时计数为 0、比率为 null；裸 DatabaseSync 兜底可用', (t) => {
  const fx = newDb()
  t.after(() => fx.cleanup())
  const { db } = fx

  const empty = collectDeliveryMetrics(db)
  assert.equal(empty.error, undefined)
  for (const name of DELIVERY_METRIC_NAMES) {
    if (name === 'human_intervention_count') assert.equal(empty[name], 0)
    else assert.equal(empty[name], null, name + ' 无数据时应为 null')
  }
  assert.equal(empty.sourceCounts.deliveryUnits, 0)
  assert.equal(empty.sourceCounts.sampleEvents, 0)
  assert.equal(empty.sourceCounts.totalTokens, 0)
  assert.equal(empty.sourceCounts.rejectedQa, 0)

  // 裸 DatabaseSync 兜底：仍能定位项目并写/读 metrics/sample
  const rawWrite = recordMetricsSample(db.db, { totalTokens: 25, cachedTokens: 5 })
  assert.equal(rawWrite.ok, true)
  assert.equal(rawWrite.payload.totalTokens, 25)
  const rawRead = collectDeliveryMetrics(db.db)
  assert.equal(rawRead.error, undefined)
  assert.equal(rawRead.sourceCounts.sampleEvents, 1)
  assert.equal(rawRead.sourceCounts.totalTokens, 25)
  assert.equal(rawRead.context_reuse_rate, 0.2)
})

test('collectDeliveryMetrics / recordMetricsSample：失败不抛，返回零值/错误信息', () => {
  const bad = collectDeliveryMetrics(null)
  assert.equal(typeof bad.error, 'string')
  assert.equal(bad.human_intervention_count, 0)
  assert.equal(bad.tokens_per_accepted_delivery, null)
  assert.equal(bad.sourceCounts.sampleEvents, 0)

  let writeError
  let writeResult
  try {
    writeResult = recordMetricsSample(null, { totalTokens: 10 })
  } catch (error) { writeError = error }
  assert.equal(writeError, undefined, 'recordMetricsSample 不应抛错')
  assert.equal(writeResult.ok, false)
  assert.equal(typeof writeResult.error, 'string')
  assert.equal(writeResult.payload.totalTokens, 10)

  // computeDeliveryMetrics 纯函数口径不变
  const m = computeDeliveryMetrics({ totalTokens: 1000, acceptedDeliveries: 2, mergedDeliveries: 1, rejectedQa: 0, cachedTokens: 300, inputTokens: 1000, retrievals: 10, duplicateRetrievals: 2, retryTokens: 100, humanInterventions: 3 })
  assert.equal(m.tokens_per_accepted_delivery, 500)
  assert.equal(m.tokens_per_merged_delivery, 1000)
  assert.equal(m.tokens_per_rejected_qa, null)
  assert.equal(m.context_reuse_rate, 0.3)
  assert.equal(m.duplicate_retrieval_rate, 0.2)
  assert.equal(m.retry_token_ratio, 0.1)
  assert.equal(m.human_intervention_count, 3)
})

// ---------------------------------------------------------------------------
// prompts.js 接线（不改变注入文本；预算诊断失败不阻断注入）
// ---------------------------------------------------------------------------

test('prompts.js 接线：项目会话 L0/L1L2 provider 正常返回，预算诊断不抛错、不改变文本', async (t) => {
  const fx = newDb()
  t.after(() => fx.cleanup())
  const { registerPrompts } = await import('../../host/prompts.js')
  const { resetInjectionState, markSessionStartInjection } = await import('../../host/context.js')
  resetInjectionState()
  t.after(() => resetInjectionState())

  const row = store.createSession(fx.db, { kind: 'pm', dshSessionId: 'dsh-budget-pm', provider: 'deepseek', model: 'deepseek-v4' })
  assert.ok(row.id)
  markSessionStartInjection('dsh-budget-pm', undefined)

  const contexts = []
  const ctx = {
    get: () => undefined,
    systemPrompt: { context(entry) { contexts.push(entry); return () => {} } },
    logger: { warn() {} },
  }
  const registry = {
    rootForWorkspace: () => ({ root: fx.root, workspaceId: 'ws-budget' }),
    open: () => fx.db,
  }
  registerPrompts(ctx, registry, null)
  const l0 = contexts.find((entry) => entry.name === 'workbench:l0')
  const l1l2 = contexts.find((entry) => entry.name === 'workbench:l1l2')
  assert.ok(l0 && l1l2, '应注册 L0 与 L1/L2 两个 provider')

  const agent = { session: { id: 'dsh-budget-pm', header: { cwd: fx.root, agentPreset: 'project-office' } } }
  const l0Text = l0.text({ agent })
  assert.match(l0Text, /工作台 L0/)
  assert.match(l0Text, /预算指标/)
  const fullText = l1l2.text({ agent })
  assert.ok(fullText.length > 0, '首步应注入 L1/L2')
  assert.match(fullText, /角色：PM/)

  // 非项目会话不注入、不抛
  const plain = { session: { id: 'dsh-budget-plain', header: { cwd: fx.root, agentPreset: 'standard' } } }
  assert.equal(l0.text({ agent: plain }), '')
  assert.equal(l1l2.text({ agent: plain }), '')
  assert.equal(l0.text({}), '')
})
