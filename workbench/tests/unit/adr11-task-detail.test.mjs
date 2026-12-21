// ADR-0011/T44：原工作项详情的四段信息由同一快照投影提供；只展示，不写库，不把缺证据说成通过。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { buildControlRoomView } from '../../ui/control-room.js'

test('T44 原任务详情：预期/实际/证据/下一步同屏数据；未验收与无证据保持 unknown，控制面决策卡保留后果/期限/确认要求', () => {
  const root = mkdtempSync(join(tmpdir(), 'adr11-task-detail-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'p-detail', projectName: 'detail', root })
  try {
    const plane = controlPlaneFor(db)
    const unit = plane.createUnit({ title: '导出插件', acceptanceCriteria: [{ id: 'AC1', text: '导出无损' }] })
    const work = plane.createWorkItem({ deliveryUnitId: unit.id, title: '实现导出', type: 'implement' })
    const beforeRev = db.revision()
    const snap = plane.snapshot()
    assert.equal(db.revision(), beforeRev, '读取/派生详情不得写库')
    const d = snap.workItemDetails[work.id]
    assert.ok(d, '快照应包含工作项详情')
    assert.equal(d.expected.title, '实现导出')
    assert.equal(d.expected.type, 'implement')
    assert.equal(d.expected.acceptanceCriteria.length, 1)
    assert.equal(d.actual.workItemStatus, 'pending')
    assert.ok(['pending', 'unknown'].includes(d.actual.verification), '未验只能 pending/unknown，不能显示通过')
    assert.deepEqual(d.evidence, [], '无证据明确为空，不等于已证实')
    assert.match(d.next, /统一派单|验收标准/)
    assert.equal(JSON.stringify(d).includes('self-valid'), false)

    const hi = plane.createDecision({ id: 'dec-detail', kind: 'production', question: '是否发布到生产？', options: ['批准', '拒绝'], irreversible: true, consequences: '将影响线上用户，不能自动撤回', deadline: new Date(Date.now() + 60000).toISOString() })
    const view = buildControlRoomView({ decisions: [hi], goals: [], units: [], runs: [], anomalies: [] })
    const card = view.decisionQueue[0]
    assert.equal(card.requiresConfirmation, true)
    assert.equal(card.consequences, '将影响线上用户，不能自动撤回')
    assert.equal(card.revision, 1)
    assert.ok(card.deadline)
    assert.equal(card.humanApproved, false)
  } finally {
    try { db.close() } catch { /* closed */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* */ }
  }
})
