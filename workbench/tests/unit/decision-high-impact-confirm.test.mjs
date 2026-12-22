// 回归（2026-12-22 试用）：旧收件箱把「需要 confirmed=true」只当成 irreversible，
// 但主账本守卫还按高影响文本（例如角色名「发布」）判定。结果可逆高影响决策在弹窗里点多少次「确认批准」
// 都发 confirmed=false → 409 CONFIRM_REQUIRED 死循环。快照必须透传服务端同口径的 highImpact。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as project from '../../host/project.js'
import { buildSnapshot } from '../../host/snapshot.js'

function withDb(prefix, fn) {
  const root = mkdtempSync(join(process.cwd(), 'workbench', 'tests', 'unit', '.tmp-' + prefix + '-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'p-' + prefix, projectName: prefix, root })
  return Promise.resolve().then(() => fn(db, root)).finally(() => {
    try { db.close() } catch { /* closed */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
  })
}

test('可逆但高影响的 legacy 决策：快照透传 highImpact，确认后批准成功（不再是 409 死循环）', () => withDb('hi-confirm', async (db, root) => {
  const created = store.createDecision(db, {
    title: '二期集结：七个写角色被工作台工作树准入故障拦住，如何恢复上岗？',
    // 「测试/发布/复盘」是角色名：不该改变决策本身，但服务端文本判定确实把它当高影响。
    question: '调研角色与独立 QA 已可拉起；产品/UX/架构/码农/测试/发布/复盘七个写角色在启动前被拒。请选择修复路径。',
    options: ['A 热修准入', 'B 切到 unified'],
    recommended: 'A',
    kind: 'risk',
    createdBy: 'dsh-pm',
  })
  assert.equal(created.irreversible, false, '前置：该决策并非不可逆')
  assert.equal(created.highImpact, true, '服务端判定为高影响（文本含角色名「发布」）')

  const row = buildSnapshot(db, { root }).pendingDecisions.find((item) => item.id === created.id)
  assert.ok(row, '待决策必须出现在收件箱快照')
  assert.equal(row._ledger, 'legacy')
  assert.equal(row.irreversible, false)
  assert.equal(row.highImpact, true, '前端必须拿到服务端同口径的 highImpact，才可能发 confirmed=true')
  assert.equal(row.revision, 1, 'legacy 收件箱现在也透传 revision/期限等绑定字段')

  // 修复前 UI 的发包形状：只按 irreversible 判断 → confirmed=false。
  await assert.rejects(
    project.resolveDecisionAction({}, db, { id: created.id, status: 'approved', answer: 'A', decidedBy: 'panel', confirmed: false, rationale: '' }, { root, projectJson: { exportMap: {} } }),
    (error) => error && error.code === 'CONFIRM_REQUIRED',
  )
  assert.equal(store.getDecision(db, created.id).status, 'pending', '缺确认被拒时零写入')

  // 修复后 UI 的发包形状：用户已在「确认批准」弹窗明确确认 → confirmed=true。
  const approved = await project.resolveDecisionAction({}, db, { id: created.id, status: 'approved', answer: 'A', decidedBy: 'panel', confirmed: true, rationale: '已核对：选 A' }, { root, projectJson: { exportMap: {} } })
  assert.equal(approved.decision.status, 'approved')
  assert.equal(approved.decision.answer, 'A')
  assert.equal(approved.decision.humanApproved, true)
  assert.equal(approved.decision.rationale, '已核对：选 A')
}))

test('低风险 legacy 决策仍不要求 confirmed；不可逆决策仍必须明确确认', () => withDb('hi-confirm-cases', async (db, root) => {
  const low = store.createDecision(db, { title: '第二个提示文案用哪句', question: '只是文案偏好，低风险。', options: ['甲', '乙'], recommended: '甲', kind: 'product-behavior' })
  assert.equal(store.getDecision(db, low.id).highImpact, false)
  const lowRow = buildSnapshot(db, { root }).pendingDecisions.find((item) => item.id === low.id)
  assert.equal(lowRow.highImpact, false)
  const lowResolved = await project.resolveDecisionAction({}, db, { id: low.id, status: 'approved', answer: 'A', decidedBy: 'panel', confirmed: false, rationale: '' }, { root, projectJson: { exportMap: {} } })
  assert.equal(lowResolved.decision.status, 'approved')

  const hard = store.createDecision(db, { title: '删除正式数据并发布', question: '是否永久删除？', options: ['取消', '确认'], recommended: '取消', kind: 'irreversible', irreversible: true })
  const hardRow = buildSnapshot(db, { root }).pendingDecisions.find((item) => item.id === hard.id)
  assert.equal(hardRow.irreversible, true)
  assert.equal(hardRow.highImpact, true)
  await assert.rejects(
    project.resolveDecisionAction({}, db, { id: hard.id, status: 'approved', answer: 'A', decidedBy: 'panel', confirmed: false }, { root, projectJson: { exportMap: {} } }),
    (error) => error && error.code === 'CONFIRM_REQUIRED',
  )
  assert.equal(store.getDecision(db, hard.id).status, 'pending')
}))
