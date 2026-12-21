// 收尾 5 项仓库内缺口：Token 采集接线、决策到期/合并定时、applyBudget 进 compileContext、
// 投影游标真实消费、记忆 verified 审核人 + 来源撤销复查。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { compileContext } from '../../host/context.js'
import { estimateTokens } from '../../host/util.js'
import { registerControlHooks } from '../../host/control-hooks.js'
import { recordUsageMetrics } from '../../host/session-hooks.js'
import { collectDeliveryMetrics } from '../../application/metrics.js'
import { createRepositories } from '../../storage/repositories.js'
import { appendEvidence } from '../../evidence/store.js'
import { createMemoryStore } from '../../memory/store.js'
import { createMemoryService } from '../../application/memory-service.js'
import { handleBotMemoryPost } from '../../host/bot-memory-http.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-gaps-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'gaps', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}

test('Token 采集接线：assistant/message usage → metrics/sample → collectDeliveryMetrics 汇总', () => {
  const { root, db, cleanup } = newDb()
  try {
    const registry = { rootForWorkspace: () => ({ root, workspaceId: 'wp' }), open: () => db }
    const session = { id: 'dsh-usage-1', header: { cwd: root } }
    recordUsageMetrics(registry, session, { type: 'assistant/message', data: { message: { id: 'm1' }, usage: { inputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 0, outputTokens: 50 } } })
    recordUsageMetrics(registry, session, { type: 'assistant/message', data: { message: { id: 'm2' }, usage: { inputTokens: 200, cacheReadTokens: 200, outputTokens: 100 } } })
    // 同 message id 重放不重复计（幂等键）
    recordUsageMetrics(registry, session, { type: 'assistant/message', data: { message: { id: 'm2' }, usage: { inputTokens: 200, cacheReadTokens: 200, outputTokens: 100 } } })
    const events = db.listEvents({ kinds: ['metrics/sample'] })
    assert.equal(events.length, 2, '幂等键应阻止重复采集')
    const m = collectDeliveryMetrics(db)
    assert.equal(m.tokens_per_accepted_delivery, null)
    assert.equal(m.sourceCounts.sampleEvents, 2)
    // 100+300+50=450；200+200+100=500 → 950
    assert.equal(m.sourceCounts.totalTokens, 950)
    assert.ok(m.context_reuse_rate > 0, '缓存复用率应可计算')
  } finally { cleanup() }
})

test('决策到期/合并随对账定时执行（reconcileAll）', async () => {
  const { root, db, cleanup } = newDb()
  try {
    const repos = createRepositories(db)
    repos.decisions.save({ id: 'exp-1', projectId: 'wp', kind: 'risk', question: '过期决策？', status: 'pending', deadline: '2020-01-01T00:00:00Z', defaultAction: 'abort', options: [] })
    repos.decisions.save({ id: 'dup-1', projectId: 'wp', kind: 'risk', question: '重复问题？', status: 'pending', defaultAction: 'none', options: [] })
    repos.decisions.save({ id: 'dup-2', projectId: 'wp', kind: 'risk', question: '重复问题？', status: 'pending', defaultAction: 'none', options: [] })
    const disposers = []
    const fakeCtx = { logger: { warn: () => {} }, effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) } }
    const fakeRegistry = { listProjects: () => [{ exists: true, root, workspaceId: 'wp' }], open: () => db }
    const hooks = registerControlHooks(fakeCtx, fakeRegistry, { intervalMs: 30000, scheduleEnabled: false })
    await hooks.reconcileAll('test')
    const all = repos.decisions.list()
    const expired = all.find((d) => d.id === 'exp-1')
    assert.equal(expired.status, 'cancelled', '到期 abort → cancelled')
    const dups = all.filter((d) => ['dup-1', 'dup-2'].includes(d.id))
    assert.equal(dups.filter((d) => d.status === 'pending').length, 1, '重复待决策应合并为 1 条')
    assert.equal(dups.some((d) => d.status === 'cancelled' && d.mergedInto), true)
    for (const dispose of disposers) { try { dispose() } catch { /* */ } }
  } finally { cleanup() }
})

test('applyBudget 已接进 compileContext：块预算与 hardLimit 真正生效', () => {
  const { db, cleanup } = newDb()
  try {
    const r = compileContext(db, { roleKind: 'task', includeL1: true, includeL2: true, budget: { l0: 1000, l1: 0, l2: 0, hardLimit: 50 } })
    assert.equal(r.budget.hardLimit, 50)
    assert.equal(r.degraded, true)
    assert.ok(estimateTokens(r.parts.l0) <= 50, 'l0 必须被压到 hardLimit 内，实际 ' + estimateTokens(r.parts.l0))
    assert.equal(r.parts.l1, '')
    assert.equal(r.parts.l2, '')
    assert.match(r.text, /上下文已降级/)
    // 正常预算下不应无故降级
    const ok = compileContext(db, { roleKind: 'task', includeL1: false, includeL2: false, budget: { l0: 400, l1: 300, l2: 900, hardLimit: 2000 } })
    assert.equal(ok.degraded, false)
  } finally { cleanup() }
})

test('投影游标真实消费：snapshot 重放上次游标之后的事件并前进，无新事件 consumed=0', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    const first = plane.snapshot()
    assert.equal(first.cursor, db.revision())
    assert.equal(first.cursorGap, false)
    db.appendEvent({ kind: 'test/gap-probe', payload: { n: 1 } })
    const second = plane.snapshot()
    assert.equal(second.cursor, db.revision())
    assert.equal(second.cursorConsumed, 1, '应真正重放游标后的 1 条事件')
    assert.equal(second.cursorGap, false)
    const third = plane.snapshot()
    assert.equal(third.cursorConsumed, 0)
    // reconcile 也消费游标
    db.appendEvent({ kind: 'test/gap-probe', payload: { n: 2 } })
    const res = await plane.reconcile({})
    assert.equal(res.cursor, db.revision())
    assert.ok(res.cursorConsumed >= 1)
  } finally { cleanup() }
})

test('记忆 verified 必须有 reviewedBy；来源撤销/删除在读路径返回 sourceIssues', () => {
  const { db, cleanup } = newDb()
  try {
    const store = createMemoryStore(db)
    assert.throws(() => store.write({ botId: 'b1', path: 'notes/v', content: 'x', summary: 's', actorKind: 'human', actorId: 'h', state: 'verified' }), { code: 'INVALID' })
    const ok = store.write({ botId: 'b1', path: 'notes/v', content: 'x', summary: 's', actorKind: 'human', actorId: 'h', state: 'verified', reviewedBy: 'reviewer-a' })
    assert.equal(ok.entry.state, 'verified')

    appendEvidence(db, { id: 'ev-src', type: 'test', sourceSystem: 'ci', commitSha: 'sha1', deliveryUnitId: 'du1' })
    store.write({ botId: 'b1', path: 'notes/e', content: '有来源', summary: 's', actorKind: 'human', actorId: 'h', sources: [{ kind: 'evidence', id: 'ev-src' }] })
    assert.deepEqual(store.sourceIssues('b1', 'notes/e'), [])
    // 模拟 evidence 被撤销（result_summary envelope.revoked=true）
    db.db.prepare("UPDATE evidence SET result_summary=? WHERE id=? AND project_id=?").run(JSON.stringify({ revoked: true, id: 'ev-src' }), 'ev-src', db.projectId)
    const issues = store.sourceIssues('b1', 'notes/e')
    assert.equal(issues.length, 1)
    assert.equal(issues[0].reason, 'revoked')
    // memory-service 读路径带出 sourceIssues
    const svc = createMemoryService(db, { role: 'human', actorId: 'panel', botId: 'b1' })
    const read = svc.read('notes/e')
    assert.equal(read.sourceIssues.length, 1)
    // 删除 evidence → missing
    db.db.prepare('DELETE FROM evidence WHERE id=? AND project_id=?').run('ev-src', db.projectId)
    assert.equal(store.sourceIssues('b1', 'notes/e')[0].reason, 'missing')
  } finally { cleanup() }
})

test('面板 /bot-memory write 转发 reviewedBy：verified 记忆可写入，缺审核人仍拒绝', () => {
  const { db, cleanup } = newDb()
  try {
    let last = null
    const sendJson = (status, payload) => { last = { status, payload } }
    const sendError = (error) => { last = { status: error.status || 400, payload: error } }
    handleBotMemoryPost(db, { botId: 'b1', action: 'write', path: 'notes/ui-verified', content: 'x', summary: 's', state: 'verified', reviewedBy: 'panel' }, sendJson, sendError)
    assert.equal(last.status, 200, JSON.stringify(last.payload))
    assert.equal(last.payload.entry.state, 'verified')
    assert.equal(last.payload.entry.reviewedBy, 'panel')
    handleBotMemoryPost(db, { botId: 'b1', action: 'write', path: 'notes/ui-verified-2', content: 'x', summary: 's', state: 'verified' }, sendJson, sendError)
    assert.equal(last.status, 400)
    assert.equal(last.payload.code, 'INVALID')
  } finally { cleanup() }
})
