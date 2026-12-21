// ADR-0009 v2 评审修订：治理字段与行为测试（schema v12）。
// 覆盖：ProjectDatabaseLocator、事件幂等、记忆状态元数据、来源结构化、提案并发、快照版本、Decision 协议、自动修复白名单。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { SCHEMA_VERSION } from '../../host/schema.js'
import { createMemoryStore } from '../../memory/store.js'
import { normalizeSources } from '../../memory/sources.js'
import { createProposal, decideProposal } from '../../memory/proposals.js'
import { ensureSnapshot, getSnapshot } from '../../memory/snapshot.js'
import * as decision from '../../domain/decision.js'
import * as autoFix from '../../reconcile/auto-fix.js'
import { resolveProjectDatabase, assertCanonicalDb } from '../../storage/locator.js'
import { createMemoryService } from '../../application/memory-service.js'
import { appendEvidence } from '../../evidence/store.js'
import { getProjectionCursor, setProjectionCursor, replayEvents } from '../../storage/events.js'
import { runMaintenance } from '../../reconcile/maintenance.js'
import { computeDeliveryMetrics } from '../../application/metrics.js'
import { controlPlaneFor, loadBotProfiles } from '../../host/control-plane.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-v2-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'v2', projectName: 'v2', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}

test('schema v12：新表列存在，事件幂等去重生效', () => {
  const { db, cleanup } = newDb()
  try {
    assert.equal(SCHEMA_VERSION, 19)
    const cols = (table) => db.db.prepare('PRAGMA table_info(' + table + ')').all().map((r) => r.name)
    assert.ok(cols('events').includes('idempotency_key'))
    assert.ok(cols('bot_memory_proposals').includes('base_version'))
    assert.ok(cols('bot_memory_entries').includes('confidence'))
    assert.ok(cols('bot_session_memory').includes('renderer_version'))
    const a = db.appendEvent({ kind: 'test/idem', idempotencyKey: 'k-1', payload: { x: 1 } })
    const b = db.appendEvent({ kind: 'test/idem', idempotencyKey: 'k-1', payload: { x: 2 } })
    assert.equal(a.duplicate, false)
    assert.equal(b.duplicate, true)
    assert.equal(b.id, a.id)
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM events WHERE idempotency_key='k-1'").get().n, 1)
  } finally { cleanup() }
})

test('记忆来源结构化：对象规范、字符串兼容 legacy、非法 kind 拒绝', () => {
  const sources = normalizeSources([{ kind: 'evidence', id: 'ev-1', sha: 'abc' }, 'legacy-ref'])
  assert.equal(sources[0].kind, 'evidence')
  assert.equal(sources[0].sha, 'abc')
  assert.deepEqual(sources[1], { kind: 'legacy', id: 'legacy-ref' })
  assert.throws(() => normalizeSources([{ kind: 'bogus', id: 'x' }]), { code: 'MEMORY_SOURCE_INVALID' })
  assert.throws(() => normalizeSources([{ kind: 'evidence', id: '' }]), { code: 'MEMORY_SOURCE_INVALID' })
})

test('记忆写入带状态元数据（confidence/reviewedBy/statusReason）并可读回', () => {
  const { db, cleanup } = newDb()
  try {
    const store = createMemoryStore(db)
    const w = store.write({
      botId: 'b1', path: 'notes/x', content: '经验', summary: 's',
      actorKind: 'bot', actorId: 'main', state: 'verified',
      confidence: 0.9, reviewedBy: 'human:alice', reviewedAt: '2026-12-19T00:00:00Z', statusReason: '人工复核通过',
    })
    assert.equal(w.version.state, 'verified')
    assert.equal(w.version.confidence, 0.9)
    assert.equal(w.version.reviewedBy, 'human:alice')
    assert.equal(w.version.statusReason, '人工复核通过')
  } finally { cleanup() }
})

test('提案并发：base_version 过期 → conflict 不写入；新提案接受后 accepted_version + supersede 其它 pending', () => {
  const { db, cleanup } = newDb()
  try {
    const store = createMemoryStore(db)
    store.write({ botId: 'b1', path: 'notes/x', content: 'v1', summary: 's', actorKind: 'bot', actorId: 'main' })
    const p1 = createProposal(db, { botId: 'b1', runSessionId: 'run-1', path: 'notes/x', content: 'candidate A', summary: 'A' })
    assert.equal(p1.proposal.baseVersion, 1)
    // 另一个 run 先改了记忆
    store.write({ botId: 'b1', path: 'notes/x', content: 'v2', summary: 's2', actorKind: 'bot', actorId: 'main' })
    let wrote = false
    const r1 = decideProposal(db, { id: p1.proposal.id, decision: 'accept', actorKind: 'bot', actorId: 'main' }, () => { wrote = true; return { version: { version: 99 } } })
    assert.equal(r1.conflict, true)
    assert.equal(r1.proposal.conflictStatus, 'conflict')
    assert.equal(wrote, false)
    // 新提案（基于 v2）
    const p2 = createProposal(db, { botId: 'b1', runSessionId: 'run-2', path: 'notes/x', content: 'candidate B', summary: 'B' })
    assert.equal(p2.proposal.baseVersion, 2)
    const p3 = createProposal(db, { botId: 'b1', runSessionId: 'run-3', path: 'notes/x', content: 'candidate C', summary: 'C' })
    const r2 = decideProposal(db, { id: p2.proposal.id, decision: 'accept', actorKind: 'bot', actorId: 'main' }, (input) => store.write(input))
    assert.equal(r2.conflict, false)
    assert.equal(r2.proposal.status, 'accepted')
    assert.equal(r2.proposal.acceptedVersion, 3)
    const p3After = db.db.prepare('SELECT * FROM bot_memory_proposals WHERE id=?').get(p3.proposal.id)
    assert.equal(p3After.conflict_status, 'superseded')
    assert.equal(p3After.superseded_by, p2.proposal.id)
  } finally { cleanup() }
})

test('快照记录渲染/提示契约/策略版本与预算 hash', () => {
  const { db, cleanup } = newDb()
  try {
    const store = createMemoryStore(db)
    store.write({ botId: 'b1', path: 'soul', content: 'soul text', summary: 's', actorKind: 'bot', actorId: 'main' })
    const snap = ensureSnapshot(db, store, { dshSessionId: 'dsh-1', botId: 'b1', limits: { soul: 100, coreMemory: 100 } })
    assert.ok(snap.rendererVersion)
    assert.ok(snap.promptContractVersion)
    assert.ok(snap.policyVersion)
    assert.ok(snap.budgetConfigHash)
    assert.equal(getSnapshot(db, 'dsh-1').rendererVersion, snap.rendererVersion)
  } finally { cleanup() }
})

test('Decision 协议：字段、裁决、到期默认动作（ADR-0015：低风险须显式授权，不算人工批准）、去重', () => {
  const d = decision.makeDecision({
    projectId: 'p', kind: 'risk', question: '是否接入第三方支付？', options: ['A', 'B'], recommended: 'A',
    deadline: '2026-12-20T00:00:00Z', defaultAction: 'proceed-recommended', requester: 'pm', blockingScope: 'delivery',
  })
  assert.equal(d.defaultAction, 'proceed-recommended')
  assert.equal(d.blockingScope, 'delivery')
  // 低风险但未记录显式授权：到期只标过期，不自动采用推荐值。
  const unauthorized = decision.expireDecision(d, '2026-12-21T00:00:00Z')
  assert.equal(unauthorized.status, 'expired')
  assert.equal(unauthorized.defaultBlocked, 'authorization-required')
  // 低风险 + 显式授权：可采用，但来源是 policy-default，不是人工批准。
  const authorizedInput = { ...d, defaultAuthorization: { by: 'owner', source: 'panel', at: '2026-12-19T00:00:00Z', reason: '低风险默认动作' } }
  const authorized = decision.expireDecision(authorizedInput, '2026-12-21T00:00:00Z')
  assert.equal(authorized.status, 'decided')
  assert.equal(authorized.decidedBy, 'deadline-default')
  assert.equal(authorized.approvalSource, 'policy-default')
  assert.equal(authorized.humanApproved, false)
  // 固定可控时钟：在截止前裁决；不能依赖运行测试机器的真实日期。
  const decided = decision.decideDecision(d, { answer: 'A', decidedBy: 'user', at: '2026-12-19T12:00:00Z' })
  assert.equal(decided.status, 'decided')
  assert.throws(() => decision.decideDecision(decided, { answer: 'B' }), { code: 'CONFLICT' })
  const m = decision.mergeDuplicates([d, { ...d, id: 'd2' }])
  assert.equal(m.decisions.length, 1)
  assert.equal(m.merged.length, 1)
})

test('自动修复白名单：只允许事实引用类；禁止清单拦截', () => {
  assert.equal(autoFix.isForbiddenFix('accept-memory-proposal'), true)
  assert.equal(autoFix.isForbiddenFix('declare-release'), true)
  const blocked = autoFix.tryAutoFix({ id: 'merged-missing-sha:d1', check: 'merged-missing-sha', subject: 'd1' }, { facts: { d1: { mergeSha: 'm1' } } })
  assert.equal(blocked.fixed, true)
  assert.equal(blocked.patch.kind, 'fill-external-fact')
  const esc = autoFix.escalate({ id: 'state-contradiction:u1', check: 'state-contradiction', needsUserDecision: true, suggestion: 's', impact: 'i', subject: 'u1' })
  assert.equal(esc.requester, 'reconciler')
  assert.equal(esc.defaultAction, 'escalate')
})

test('ProjectDatabaseLocator：权威路径解析与路径一致性校验', () => {
  const root = mkdtempSync(join(HERE, '.tmp-loc-'))
  try {
    // 用 local 模式（项目内 .project）避免碰真实 DSH_HOME
    const locator = resolveProjectDatabase(root, { mode: 'local' })
    assert.equal(locator.mode, 'local')
    assert.equal(locator.canonicalDbPath, join(root, '.project', 'project.db'))
    mkdirSync(join(root, '.project'), { recursive: true })
    const db = new ProjectDb(locator.canonicalDbPath, { projectId: 'loc', projectName: 'loc', root })
    try {
      const check = assertCanonicalDb(db, root, { mode: 'local' })
      assert.equal(check.ok, true)
      const other = new ProjectDb(':memory:', { projectId: 'x' })
      try { assert.equal(assertCanonicalDb(other, root, { mode: 'local' }).ok, true) } finally { other.close() }
    } finally { try { db.close() } catch { /* */ } }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('高敏提案类别：security 等只能人接受；experience 主会话可接受', () => {
  const { db, cleanup } = newDb()
  try {
    const main = createMemoryService(db, { role: 'main', actorId: 'dsh-main', botId: 'botA' })
    const run = createMemoryService(db, { role: 'run', actorId: 'run-1', botId: 'botA' })
    const prop = run.propose({ path: 'notes/sec', content: '安全结论', summary: 's', category: 'security' }).proposal
    assert.equal(prop.category, 'security')
    assert.throws(() => main.decide({ id: prop.id, decision: 'accept' }), { code: 'PERMISSION_DENIED' })
    assert.equal(db.db.prepare('SELECT status FROM bot_memory_proposals WHERE id=?').get(prop.id).status, 'pending')
    const human = createMemoryService(db, { role: 'human', actorId: 'panel', botId: 'botA' })
    assert.equal(human.decide({ id: prop.id, decision: 'accept' }).proposal.status, 'accepted')
    const p2 = run.propose({ path: 'notes/exp', content: '经验', summary: 's', category: 'experience' }).proposal
    assert.equal(main.decide({ id: p2.id, decision: 'accept' }).proposal.status, 'accepted')
  } finally { cleanup() }
})

test('来源存在性：结构化 evidence 必须存在，否则拒绝写入', () => {
  const { db, cleanup } = newDb()
  try {
    const store = createMemoryStore(db)
    assert.throws(() => store.write({
      botId: 'b1', path: 'notes/e', content: 'x', summary: 's', actorKind: 'human', actorId: 'h',
      sources: [{ kind: 'evidence', id: 'missing-ev' }],
    }), { code: 'MEMORY_SOURCE_UNKNOWN' })
    appendEvidence(db, { id: 'ev-real', type: 'test', sourceSystem: 'ci', commitSha: 'sha1', deliveryUnitId: 'du1' })
    const w = store.write({
      botId: 'b1', path: 'notes/e', content: 'x', summary: 's', actorKind: 'human', actorId: 'h',
      sources: [{ kind: 'evidence', id: 'ev-real' }],
    })
    assert.equal(w.version.sources[0].id, 'ev-real')
  } finally { cleanup() }
})

test('事件游标与重放：从游标之后按 seq 升序读，可前进', () => {
  const { db, cleanup } = newDb()
  try {
    const a = db.appendEvent({ kind: 'test/a' })
    const b = db.appendEvent({ kind: 'test/b' })
    assert.equal(getProjectionCursor(db, 'control'), 0)
    const events = replayEvents(db, { afterSeq: 0 })
    assert.ok(events.length >= 2)
    assert.ok(events[0].seq < events[1].seq)
    setProjectionCursor(db, 'control', b.seq)
    assert.equal(getProjectionCursor(db, 'control'), b.seq)
    assert.equal(replayEvents(db, { afterSeq: b.seq }).length, 0)
    assert.ok(a.seq < b.seq)
  } finally { cleanup() }
})

test('维护执行器：rebuild-fts 与 regenerate-projections 可运行', () => {
  const { db, cleanup } = newDb()
  try {
    const store = createMemoryStore(db)
    store.write({ botId: 'b1', path: 'notes/m', content: '内容', summary: 's', actorKind: 'human', actorId: 'h' })
    const r1 = runMaintenance('rebuild-fts', db)
    assert.equal(r1.ok, true)
    assert.equal(r1.indexed, 1)
    const r2 = runMaintenance('regenerate-projections', db)
    assert.equal(r2.ok, true)
    assert.ok(r2.projection)
    assert.throws(() => runMaintenance('bogus', db), { code: 'INVALID' })
  } finally { cleanup() }
})

test('Token 指标计算口径', () => {
  const m = computeDeliveryMetrics({
    totalTokens: 1000, acceptedDeliveries: 2, mergedDeliveries: 1, rejectedQa: 0,
    cachedTokens: 300, inputTokens: 1000, retrievals: 10, duplicateRetrievals: 2,
    retryTokens: 100, humanInterventions: 3,
  })
  assert.equal(m.tokens_per_accepted_delivery, 500)
  assert.equal(m.tokens_per_merged_delivery, 1000)
  assert.equal(m.tokens_per_rejected_qa, null)
  assert.equal(m.context_reuse_rate, 0.3)
  assert.equal(m.duplicate_retrieval_rate, 0.2)
  assert.equal(m.retry_token_ratio, 0.1)
  assert.equal(m.human_intervention_count, 3)
})

test('BotProfile 持久化：注册后落 project_meta，重开库自动加载', () => {
  const root = mkdtempSync(join(HERE, '.tmp-prof-'))
  const file = join(root, '.project', 'project.db')
  try {
    const db = new ProjectDb(file, { projectId: 'prof', projectName: 'prof', root })
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'b-persist', capabilities: [{ domain: 'x', taskTypes: ['implement'], tools: ['*'] }] })
    assert.equal(loadBotProfiles(db).length, 1)
    db.close()
    const db2 = new ProjectDb(file, { projectId: 'prof', projectName: 'prof', root })
    const plane2 = controlPlaneFor(db2)
    assert.ok(plane2.botRegistry.get('b-persist'))
    db2.close()
  } finally { rmSync(root, { recursive: true, force: true }) }
})
