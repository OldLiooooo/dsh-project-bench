// ADR-0009 接线测试：SQLite 仓储 + control-plane + HTTP 入口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { createRepositories } from '../../storage/repositories.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import * as gitAdapter from '../../workspaces/git-adapter.js'
import { handleControlRoomGet, handleAnomaliesGet, handleDeliveriesGet, handleControlPost } from '../../host/control-http.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-wiring-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'wiring', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}

test('仓储：DeliveryUnit/Assignment/Run/Decision/Anomaly 落到 SQLite 并能读回', () => {
  const { db, cleanup } = newDb()
  try {
    const repos = createRepositories(db)
    repos.deliveryUnits.save({ id: 'du1', projectId: 'wp', title: '充值', state: { implementation: 'active', verification: 'pending', integration: 'not_started', release: 'not_released' }, facts: {}, acceptanceCriteria: [] })
    assert.equal(repos.deliveryUnits.get('du1').state.implementation, 'active')
    repos.assignments.saveAssignment({ id: 'a1', workItemId: 'wi1', ownerBotId: 'botA', projectId: 'wp' })
    repos.assignments.saveRun({ id: 'r1', assignmentId: 'a1', dshSessionId: 'dsh-1', status: 'queued' })
    assert.equal(repos.assignments.getRun('r1').assignmentId, 'a1')
    assert.equal(repos.assignments.getByKey('none'), undefined)
    repos.decisions.save({ id: 'd1', kind: 'risk', question: 'q', projectId: 'wp' })
    assert.equal(repos.decisions.list('pending').length, 1)
    repos.anomalies.save({ id: 'an1', check: 'stale-evidence', severity: 'medium', projectId: 'wp' })
    assert.equal(repos.anomalies.list('open').length, 1)
    repos.anomalies.resolve('an1')
    assert.equal(repos.anomalies.list('open').length, 0)
  } finally { cleanup() }
})

test('control-plane：快照 + 对账落异常 + 注册 Bot + 派单', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    assert.ok(plane.snapshot().view)
    plane.registerBot({ id: 'pay-bot', capabilities: [{ domain: 'payment', taskTypes: ['implement'], tools: ['*'], maxRisk: 'strict' }] })
    const dispatch = plane.dispatch.dispatch({
      projectId: 'wp', deliveryUnitId: 'du1', workItemId: 'wi1',
      taskType: 'implement', risk: 'strict', domain: 'payment',
      dshSessionId: 'dsh-1', worktree: { absolutePath: '/wt' },
    })
    assert.equal(dispatch.chosen.botId, 'pay-bot')
    assert.equal(dispatch.created, true)
    // 对账：派单用到的未验证 worktree 会被检查发现（unverified-worktree），并落库。
    const result = await plane.reconcile()
    assert.ok(result.summary.total >= 1)
    assert.ok(result.anomalies.some((a) => a.check === 'unverified-worktree'))
    assert.ok(plane.repos.anomalies.list('open').length >= 1)
  } finally { cleanup() }
})

test('面板闭环：注册 Bot → 新建交付单元 → 推进 → 待决策裁决（control-room 返回原始列表）', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'pay-bot', displayName: '支付专家', capabilities: [{ domain: 'payment', taskTypes: ['implement'], tools: ['*'], maxRisk: 'strict' }] })
    const unit = plane.createUnit({ title: '充值交付' })
    assert.equal(unit.title, '充值交付')
    const snap = plane.snapshot()
    assert.ok(Array.isArray(snap.units) && snap.units.length === 1)
    assert.ok(Array.isArray(snap.bots) && snap.bots.length === 1)
    assert.ok(Array.isArray(snap.decisions))
    // ADR-0015：旧的高影响无期限决策（“是否上线？”）先被拒并要求重提；旧输入保留作反例。
    plane.repos.decisions.save({ id: 'dec-1', projectId: 'wp', kind: 'risk', question: '是否上线？', status: 'pending', irreversible: false, options: ['A', 'B'], recommended: 'A' })
    assert.equal(plane.snapshot().view.decisionQueue.length, 1)
    assert.throws(() => plane.decideDecision({ id: 'dec-1', answer: 'A', decidedBy: 'panel' }), (error) => error && error.code === 'DECISION_STALE')
    assert.equal(plane.getDecision('dec-1').status, 'pending', '旧批准被拒时状态不明不推进')
    // 正样本：通过控制面正常建单的低风险普通取舍由服务端签发期限，可正常裁决（不自动升格为发布批准）。
    const normal = plane.createDecision({ id: 'dec-2', kind: 'risk', question: '按钮用圆角还是直角？', options: ['A', 'B'], recommended: 'A' })
    assert.ok(normal.deadline && normal.revision === 1, '正常建单必须有期限与版本')
    assert.equal(plane.snapshot().view.decisionQueue.length, 2)
    const decided = plane.decideDecision({ id: 'dec-2', answer: 'A', decidedBy: 'panel' })
    assert.equal(decided.status, 'decided')
    assert.equal(decided.answer, 'A')
    assert.equal(decided.humanApproved, true)
    assert.equal(plane.snapshot().view.decisionQueue.length, 1, '仅低风险决策落定；旧高影响决策仍待重提')
    // 推进 implementation 到 active
    const adv = plane.delivery.advance(unit.id, 'implementation', 'active')
    assert.equal(adv.unit.state.implementation, 'active')
  } finally { cleanup() }
})

test('目标 + 工作项 + 派单闭环：目标挂单元、进度聚合、工作项、Run 创建', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'pay-bot', displayName: '支付专家', capabilities: [{ domain: 'payment', taskTypes: ['implement'], tools: ['*'], maxRisk: 'strict' }] })
    const goal = plane.createGoal({ title: '充值可消费' })
    const unit = plane.createUnit({ title: '充值', goalId: goal.id })
    assert.deepEqual(plane.repos.goals.get(goal.id).deliveryUnitIds, [unit.id])
    const snap = plane.snapshot()
    assert.equal(snap.goals.length, 1)
    assert.equal(snap.view.goals.length, 1)
    assert.equal(snap.view.goals[0].total, 1)
    const wi = plane.createWorkItem({ deliveryUnitId: unit.id, title: '实现充值', type: 'implement' })
    assert.equal(plane.repos.workItems.get(wi.id).title, '实现充值')
    const res = plane.dispatch.dispatch({ projectId: 'wp', deliveryUnitId: unit.id, workItemId: wi.id, taskType: 'implement', risk: 'quick', dshSessionId: 'dsh-ui-1' })
    assert.equal(res.chosen.botId, 'pay-bot')
    assert.equal(res.run.status, 'queued')
    assert.equal(plane.repos.assignments.listRuns().length, 1)
  } finally { cleanup() }
})

test('HTTP 入口：control-room / deliveries / anomalies / control(reconcile)', async () => {
  const { db, cleanup } = newDb()
  try {
    let payload = null; let status = null
    const sendJson = (s, p) => { status = s; payload = p }
    const sendError = (e) => { status = e.status; payload = e }
    handleControlRoomGet(db, sendJson)
    assert.equal(status, 200)
    assert.ok(payload.view)
    handleDeliveriesGet(db, sendJson)
    assert.equal(status, 200)
    assert.deepEqual(payload.units, [])
    handleAnomaliesGet(db, { status: 'open' }, sendJson)
    assert.equal(status, 200)
    await handleControlPost(db, { action: 'reconcile' }, sendJson, sendError)
    assert.equal(status, 200)
    assert.equal(payload.ok, true)
    await handleControlPost(db, { action: 'bogus' }, sendJson, sendError)
    assert.equal(status, 400)
  } finally { cleanup() }
})

test('Worktree 绑定：真实 git 仓库 → 受控绑定 → implementation=complete 可晋级；dispatchTask 沿用单元 worktree', () => {
  const { root, db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'pay-bot', capabilities: [{ domain: 'payment', taskTypes: ['implement'], tools: ['*'], maxRisk: 'strict' }] })
    const unit = plane.createUnit({ title: '充值' })
    if (!gitAdapter.gitAvailable()) {
      // 沙箱里 git 不可用：退化为验证"未验证工作树 → unresolved 且不可晋级"。
      const binding = plane.bindUnitWorktree({ unitId: unit.id, absolutePath: join(root, 'no-repo'), grantedPaths: [] })
      assert.equal(binding.verified, false)
      assert.equal(binding.unresolved, true)
      plane.delivery.advance(unit.id, 'implementation', 'active')
      assert.throws(() => plane.delivery.advance(unit.id, 'implementation', 'complete'), { code: 'MISSING_PREREQUISITE' })
      return
    }
    const repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 't@t'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo })
    writeFileSync(join(repo, 'a.txt'), 'hello', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo })

    const binding = plane.bindUnitWorktree({ unitId: unit.id, absolutePath: repo, grantedPaths: ['a.txt'] })
    assert.equal(binding.verified, true)
    assert.ok(binding.commitSha)
    assert.ok(binding.branch)
    const fresh = plane.repos.deliveryUnits.get(unit.id)
    assert.equal(fresh.worktree.verified, true)
    plane.delivery.advance(unit.id, 'implementation', 'active')
    const done = plane.delivery.advance(unit.id, 'implementation', 'complete')
    assert.equal(done.unit.state.implementation, 'complete')
    // ADR-0013/T05：旧单元 worktree 投影不是写前准入证明；旧同步入口默认拒绝，不创建 queued 写 Run。
    assert.throws(() => plane.dispatchTask({ projectId: 'wp', deliveryUnitId: unit.id, workItemId: 'wi-1', taskType: 'implement', risk: 'standard', dshSessionId: 'dsh-wt-1' }),
      (error) => error.code === 'WORKSPACE_UNCONFIRMED' && error.details.reason === 'WORKSPACE_ADMISSION_MISSING')
    assert.equal(plane.repos.assignments.listRuns().length, 0)
    assert.equal(binding.verified, true, '历史工作树绑定仍可用于验收事实投影，但不能单独授权新写 Run')
  } finally { cleanup() }
})

test('Bot 主会话绑定：同 ID 幂等；换 ID 需显式重建并保留旧引用', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'pay-bot', capabilities: [{ domain: 'payment', taskTypes: ['implement'], tools: ['*'] }] })
    const s = plane.bindBotSession({ botId: 'pay-bot', dshSessionId: 'dsh-bot-1' })
    assert.ok(s.id)
    const row = db.db.prepare("SELECT * FROM sessions WHERE project_id='wp' AND kind='bot'").get()
    assert.equal(row.kind, 'bot')
    assert.equal(row.dsh_session_id, 'dsh-bot-1')
    assert.equal(JSON.parse(row.context_json).botId, 'pay-bot')
    // 同一 DSH ID 重复提交：返回同一行，不新增会话、不改旧引用。
    const again = plane.bindBotSession({ botId: 'pay-bot', dshSessionId: 'dsh-bot-1' })
    assert.equal(again.id, s.id)
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM sessions WHERE kind='bot'").get().n, 1)
    // 未确认旧会话失效：不能用普通绑定把 dsh-bot-1 静默改成 dsh-bot-2。
    assert.throws(() => plane.bindBotSession({ botId: 'pay-bot', dshSessionId: 'dsh-bot-2' }), { code: 'CONFLICT' })
    assert.equal(db.db.prepare("SELECT dsh_session_id FROM sessions WHERE id=?").get(s.id).dsh_session_id, 'dsh-bot-1')
    // 显式重建：旧行归档且保留旧 ID，新行成为唯一 active；两份引用互相可追。
    const rebuilt = plane.bindBotSession({
      botId: 'pay-bot', dshSessionId: 'dsh-bot-2', rebuildExisting: true, expectedDshSessionId: 'dsh-bot-1',
    })
    assert.notEqual(rebuilt.id, s.id)
    const rows = db.db.prepare("SELECT * FROM sessions WHERE kind='bot' ORDER BY started_at ASC").all()
    assert.equal(rows.length, 2)
    const oldRow = rows.find((r) => r.id === s.id)
    const newRow = rows.find((r) => r.id === rebuilt.id)
    assert.equal(oldRow.status, 'ended')
    assert.equal(oldRow.dsh_session_id, 'dsh-bot-1')
    assert.equal(JSON.parse(oldRow.context_json).archived, true)
    assert.equal(JSON.parse(oldRow.context_json).supersededBySessionId, rebuilt.id)
    assert.equal(newRow.status, 'active')
    assert.equal(newRow.dsh_session_id, 'dsh-bot-2')
    assert.equal(JSON.parse(newRow.context_json).replacesSessionId, s.id)
    assert.equal(JSON.parse(newRow.context_json).previousDshSessionId, 'dsh-bot-1')
    assert.equal(plane.snapshot().botSessions.length, 1)
    assert.equal(plane.snapshot().botSessions[0].dshSessionId, 'dsh-bot-2')
  } finally { cleanup() }
})
