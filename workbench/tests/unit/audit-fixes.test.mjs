// 审计修复回归（2026-12-19）：7 项可复现问题的回归测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { createRepositories } from '../../storage/repositories.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { registerAcceptanceAuthority } from '../../evidence/trust.js'
import { handleControlPost } from '../../host/control-http.js'
import { appendEvidence } from '../../evidence/store.js'
import { createMemoryStore } from '../../memory/store.js'
import { ensureSnapshot, getSnapshot } from '../../memory/snapshot.js'
import { registerBotMemoryPrompt } from '../../host/bot-memory-prompt.js'
import * as storeApi from '../../host/store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-audit-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'audit', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}
function responders() {
  return {
    sendJson: (status, payload) => { responders.last = { status, payload } },
    sendError: (error) => { responders.last = { status: error.status || 400, payload: error } },
  }
}

test('P1-1 旧 dispatchTask 无确认工作树准入默认拒绝：零 Assignment/Run；幂等正向由统一派单测试覆盖', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'pay-bot', capabilities: [{ domain: 'payment', taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' }] })
    const unit = plane.createUnit({ title: '充值' })
    const task = { projectId: 'wp', deliveryUnitId: unit.id, workItemId: 'wi-1', taskType: 'implement', risk: 'quick', dshSessionId: 'dsh-1', idempotencyKey: 'idem-1' }
    // T05/W0：旧同步入口不再是可以绕过 admission 的第二条写路径；同一请求重放也绝不能启动一次。
    assert.throws(() => plane.dispatchTask(task), (error) => error && error.code === 'WORKSPACE_UNCONFIRMED')
    assert.throws(() => plane.dispatchTask({ ...task, dshSessionId: 'dsh-2' }), (error) => error && error.code === 'WORKSPACE_UNCONFIRMED')
    assert.equal(plane.repos.assignments.listRuns().length, 0)
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM assignments WHERE project_id='wp'").get().n, 0)
  } finally { cleanup() }
})

test('P1-2 /control advance：body.facts 正确传入并可通过晋级校验', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    const unit = plane.createUnit({ title: 'http-adv' })
    const { sendJson, sendError } = responders()
    await handleControlPost(db, { action: 'advance', unitId: unit.id, axis: 'implementation', to: 'active' }, sendJson, sendError)
    assert.equal(responders.last.status, 200)
    await handleControlPost(db, {
      action: 'advance', unitId: unit.id, axis: 'implementation', to: 'complete',
      facts: { worktree: { verified: true, branch: 'main', commitSha: 'abc', allowedScopeVerified: true } },
    }, sendJson, sendError)
    assert.equal(responders.last.status, 200, JSON.stringify(responders.last.payload))
    assert.equal(responders.last.payload.state.implementation, 'complete')
  } finally { cleanup() }
})

test('P1-3 SHA 变化：effectiveVerification 变 stale、对账报 stale-evidence、不能合入', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    registerAcceptanceAuthority(db, plane.provenanceAuthority) // 测试显式注入：模拟受保护宿主验证权威；生产默认不注册
    const unit = plane.createUnit({ title: 'stale' })
    plane.delivery.advance(unit.id, 'implementation', 'active')
    plane.delivery.advance(unit.id, 'implementation', 'complete', {
      facts: { worktree: { verified: true, branch: 'main', commitSha: 'sha1', headSha: 'sha1', allowedScopeVerified: true } },
    })
    // ADR-0014：自填 validity:'valid' 的证据显式拒绝，不能推进验收。
    assert.throws(() => plane.delivery.advance(unit.id, 'verification', 'passed', {
      facts: { targetSha: 'sha1', currentSha: 'sha1', evidence: [{ id: 'ev-self', type: 'test', sourceSystem: 'ci', commitSha: 'sha1', validity: 'valid', criterionIds: [], standardVersion: 'std-1', environmentFingerprint: 'env-A' }] },
    }), { code: 'UNTRUSTED_EVIDENCE' })
    assert.equal(plane.repos.deliveryUnits.get(unit.id).state.verification, 'pending')
    // 正确路径：宿主验证权威签发 observed 证据 → 验收轮次绑定 SHA/标准/环境/独立 QA/证据。
    const evA1 = plane.provenanceAuthority.issueObserved({
      id: 'ev-a1', type: 'test', sourceSystem: 'host-checker', commitSha: 'sha1', standardVersion: 'std-1',
      environmentFingerprint: 'env-A', criterionIds: [], deliveryUnitId: unit.id,
    })
    appendEvidence(db, evA1)
    plane.recordFacts(unit.id, { currentSha: 'sha1' })
    plane.recordVerification(unit.id, {
      verificationId: 'ver-a1', commitSha: 'sha1', standardVersion: 'std-1', environmentFingerprint: 'env-A',
      qa: { verifierId: 'qa-independent-1', independent: true }, evidenceIds: ['ev-a1'],
    })
    assert.equal(plane.repos.deliveryUnits.get(unit.id).state.verification, 'passed')
    assert.equal(plane.snapshot().units.find((u) => u.id === unit.id).effectiveVerification, 'passed')
    // 新提交：当前 SHA 变化
    plane.delivery.recordFacts(unit.id, { currentSha: 'sha2' })
    const snap = plane.snapshot()
    assert.equal(snap.units.find((u) => u.id === unit.id).effectiveVerification, 'stale')
    const rec = await plane.reconcile({})
    const anomaly = rec.anomalies.find((a) => a.check === 'stale-evidence' && a.subject === unit.id)
    assert.ok(anomaly, '对账应报 stale-evidence：' + JSON.stringify(rec.anomalies))
    assert.ok(anomaly.evidence.evidenceIds.includes('ev-a1'))
    assert.throws(() => plane.delivery.advance(unit.id, 'integration', 'merged'),
      (err) => err && err.code === 'MISSING_PREREQUISITE' && /失效/.test(err.message))
  } finally { cleanup() }
})

test('P1-4 归档的 soul/core 不再注入新会话快照，历史版本仍可按需读取', () => {
  const { db, cleanup } = newDb()
  try {
    const store = createMemoryStore(db)
    store.write({ botId: 'b1', path: 'soul', content: 'SECRET-SOUL-BODY', summary: 'soul', actorKind: 'human', actorId: 'h' })
    const s1 = ensureSnapshot(db, store, { dshSessionId: 'dsh-a1', botId: 'b1' })
    assert.ok(s1.renderedText.includes('SECRET-SOUL-BODY'))
    store.archive({ botId: 'b1', path: 'soul', actorKind: 'human', actorId: 'h' })
    const s2 = ensureSnapshot(db, store, { dshSessionId: 'dsh-a2', botId: 'b1' })
    assert.ok(!s2.renderedText.includes('SECRET-SOUL-BODY'), '归档正文不应注入新会话')
    // 历史版本仍可读
    assert.equal(store.readVersion('b1', 'soul').content, 'SECRET-SOUL-BODY')
  } finally { cleanup() }
})

test('P2-5 compaction/end 刷新快照：读 row.context.botId（会话合同）', () => {
  const { db, cleanup } = newDb()
  try {
    const store = createMemoryStore(db)
    store.write({ botId: 'b1', path: 'soul', content: 'V1-BODY', summary: 's', actorKind: 'human', actorId: 'h' })
    storeApi.createSession(db, { kind: 'bot', name: 'Bot主会话-b1', role: 'bot-main', dshSessionId: 'dsh-compact-1', context: { botId: 'b1', botRole: 'main' } })
    const first = ensureSnapshot(db, store, { dshSessionId: 'dsh-compact-1', botId: 'b1', sessionRole: 'main' })
    assert.equal(first.soulVersion, 1)
    store.write({ botId: 'b1', path: 'soul', content: 'V2-BODY', summary: 's', actorKind: 'human', actorId: 'h' })
    const handlers = {}
    const fakeCtx = {
      systemPrompt: { context: () => {} },
      on: (event, handler) => { handlers[event] = handler },
      logger: { warn: () => {} },
    }
    const fakeRegistry = { rootForWorkspace: () => ({ workspaceId: 'ws1' }), open: () => db }
    registerBotMemoryPrompt(fakeCtx, fakeRegistry, null, storeApi)
    assert.equal(typeof handlers['session/event'], 'function')
    handlers['session/event']({ id: 'dsh-compact-1', header: { cwd: '/x' } }, { type: 'compaction/end' })
    const after = getSnapshot(db, 'dsh-compact-1')
    assert.equal(after.soulVersion, 2, '压缩后快照应刷新到新版本')
    assert.ok(after.renderedText.includes('V2-BODY'))
  } finally { cleanup() }
})

test('P2-6 自动修复真实落库：worktree 写回单元，已修复异常不再 open', async () => {
  const { db, cleanup } = newDb()
  try {
    const repos = createRepositories(db)
    repos.deliveryUnits.save({
      id: 'du-fix', projectId: 'wp', title: '修复', facts: {}, worktree: null, acceptanceCriteria: [],
      state: { implementation: 'complete', verification: 'passed', integration: 'not_started', release: 'not_released' },
    })
    const plane = controlPlaneFor(db)
    const first = await plane.reconcile({})
    const anomaly = first.anomalies.find((a) => a.check === 'verified-missing-delivery' && a.subject === 'du-fix')
    assert.ok(anomaly)
    assert.equal(repos.anomalies.list('open').length, 1)
    const wt = { verified: true, branch: 'main', commitSha: 'sha1', headSha: 'sha1', allowedScopeVerified: true }
    const second = await plane.reconcile({ facts: { [anomaly.id]: { worktree: wt } } })
    assert.equal(second.summary.fixed, 1)
    assert.equal(repos.deliveryUnits.get('du-fix').worktree.verified, true)
    assert.equal(repos.anomalies.list('open').length, 0, '已修复异常不应继续呈现为 open')
  } finally { cleanup() }
})

test('P2-7 重复对账不为同一异常重复创建待决策', async () => {
  const { db, cleanup } = newDb()
  try {
    const repos = createRepositories(db)
    repos.deliveryUnits.save({
      id: 'du-contr', projectId: 'wp', title: '矛盾', facts: {}, worktree: null, acceptanceCriteria: [],
      state: { implementation: 'complete', verification: 'pending', integration: 'merged', release: 'not_released' },
    })
    const plane = controlPlaneFor(db)
    await plane.reconcile({})
    await plane.reconcile({})
    const pending = repos.decisions.list('pending').filter((d) => String(d.question).includes('state-contradiction'))
    assert.equal(pending.length, 1)
  } finally { cleanup() }
})
