// ADR-0015/T44：两套账本同一项目决策收件箱的只读快照投影。控制面决策批准前后都可见，但不能混写 legacy decisions。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { buildSnapshot, listPendingDecisions } from '../../host/snapshot.js'
import { setDecisionClock } from '../../host/decision-policy.js'

test('T15/T44 控制面决策：pending 进入收件箱且带 revision/期限/来源；approved 后移入已拍板；legacy 账本保持0', () => {
  const root = mkdtempSync(join(tmpdir(), 'adr15-inbox-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'p-inbox', projectName: 'inbox', root })
  try {
    const plane = controlPlaneFor(db)
    const created = plane.createDecision({ title: '真机验收：是否推进灰度？', question: '核对证据后决定。', options: ['暂缓，继续验收', '确认推进灰度'], recommended: '暂缓，继续验收' })
    let snap = buildSnapshot(db, { root })
    assert.equal(snap.pendingDecisions.length, 1)
    assert.equal(snap.resolvedControlDecisions.length, 0)
    let row = snap.pendingDecisions[0]
    assert.equal(row.id, created.id)
    assert.equal(row._ledger, 'control', '前端据此路由到 /control decide，不发 legacy /decision')
    assert.equal(row.title, '真机验收：是否推进灰度？')
    assert.deepEqual(row.options, ['暂缓，继续验收', '确认推进灰度'])
    assert.equal(row.revision, 1)
    assert.ok(row.deadline && Number.isFinite(Date.parse(row.deadline)))
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM decisions').get().n, 0, '控制面投影不得写入 legacy decisions')

    assert.throws(() => plane.decideDecision({ id: created.id, answer: 'A', decidedBy: 'panel', confirmed: true, expectedRevision: 1, rationale: { spoof: true } }), (error) => error && error.code === 'INVALID', '非文本理由在写入前拒绝')
    assert.throws(() => plane.decideDecision({ id: created.id, answer: 'A', decidedBy: 'panel', confirmed: true, expectedRevision: 1, rationale: 'x'.repeat(2001) }), (error) => error && error.code === 'INVALID', '过长理由写前拒绝')
    assert.equal(plane.listDecisions('pending').length, 1, '非法理由不得消耗决策')
    const decided = plane.decideDecision({ id: created.id, answer: 'A', decidedBy: 'panel', confirmed: true, expectedRevision: 1, rationale: '  核对两条证据后允许记录。  ' })
    assert.equal(decided.status, 'decided')
    assert.equal(decided.rationale, '核对两条证据后允许记录。', '人工理由去首尾空白后随决策持久化')
    assert.equal(decided.humanApproved, true)
    snap = buildSnapshot(db, { root })
    assert.equal(snap.pendingDecisions.length, 0, '批准后不得继续留在待拍板')
    assert.equal(snap.resolvedControlDecisions.length, 1)
    row = snap.resolvedControlDecisions[0]
    assert.equal(row._ledger, 'control')
    assert.equal(row.status, 'approved', '展示状态兼容旧收件箱已批准徽标')
    assert.equal(row.sourceStatus, 'decided', '保留真实账本状态')
    assert.equal(row.answer, 'A')
    assert.equal(row.decidedBy, 'panel')
    assert.equal(row.revision, 2)
    assert.equal(row.humanApproved, true)
    assert.equal(row.rationale, '核对两条证据后允许记录。')
    const ev = db.db.prepare("SELECT payload_json FROM events WHERE kind='control/decision' ORDER BY seq DESC LIMIT 1").get()
    assert.equal(JSON.parse(ev.payload_json).rationale, '核对两条证据后允许记录。', '审计事件同时记录人工理由')
    assert.ok(row.decidedAt)
    assert.ok(row.approvalValidUntil)
    assert.equal(listPendingDecisions(db).length, 0)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM decisions').get().n, 0)
  } finally { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } }
})

test('T15/T44 超期控制决策：服务端时钟先落 expired，快照只投影为过期历史，不伪装批准且不留在待拍板', () => {
  const root = mkdtempSync(join(tmpdir(), 'adr15-inbox-expired-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'p-inbox-exp', projectName: 'inbox-exp', root })
  const T0 = Date.parse('2026-12-20T10:00:00.000Z')
  try {
    const plane = controlPlaneFor(db)
    setDecisionClock(db, T0)
    const created = plane.createDecision({ title: '短期限决策', question: '到期后不得批准。', options: ['暂缓', '推进'], recommended: '暂缓', deadline: new Date(T0 + 60_000).toISOString() })
    assert.equal(buildSnapshot(db, { root }).pendingDecisions.length, 1)
    setDecisionClock(db, T0 + 120_000)
    const changed = plane.expireDecisions()
    assert.equal(Array.isArray(changed) ? changed.length : Number(changed && changed.changed), 1, '服务端时钟越过 deadline 后才扫描过期')
    const snap = buildSnapshot(db, { root })
    assert.equal(snap.pendingDecisions.length, 0, '过期后退出待拍板')
    assert.equal(snap.resolvedControlDecisions.length, 1)
    const row = snap.resolvedControlDecisions[0]
    assert.equal(row.id, created.id)
    assert.equal(row._ledger, 'control')
    assert.equal(row.sourceStatus, 'expired')
    assert.equal(row.status, 'expired', '界面显示已过期而不是 approved')
    assert.equal(row.humanApproved, false)
    assert.equal(row.answer ?? null, null)
    assert.equal(row.decidedBy ?? null, null)
    const raw = JSON.parse(db.db.prepare('SELECT data_json FROM control_decisions WHERE id=?').get(created.id).data_json)
    assert.notEqual(raw.answer, 'A')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM decisions').get().n, 0)
  } finally { try { setDecisionClock(db, null) } catch { /* */ } try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } }
})
