// 第二轮审计整改回归：5 P1 + 3 P2。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { handleControlPost } from '../../host/control-http.js'
import { registerWakeHooks, resetWakeDispatcher, flushOutbox } from '../../host/wake-adapters.js'
import { appendEvidence } from '../../evidence/store.js'
import { registerAcceptanceAuthority } from '../../evidence/trust.js'
import * as lease from '../../workspaces/lease.js'
import { createRepositories } from '../../storage/repositories.js'
import { getProjectionCursor } from '../../storage/events.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-rel-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'reliability', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}
function responders() {
  return {
    sendJson: (status, payload) => { responders.last = { status, payload } },
    sendError: (error) => { responders.last = { status: error.status || 400, payload: error } },
  }
}
function cap(domain = 'payment') { return { domain, taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' } }
function fakeHost(root, db, botId, dshSessionId, delivered, handlers, options = {}) {
  const fakeCtx = {
    agents: { get: (id) => (id === dshSessionId ? { followup: (msg) => delivered.push(msg) } : undefined) },
    on: (event, handler) => { (handlers[event] ||= []).push(handler) },
    effect: () => {},
    logger: { warn: () => {} },
  }
  const fakeRegistry = { rootForWorkspace: () => ({ root, workspaceId: 'wp' }), open: () => db }
  // 新契约：只有显式 mode:'safe' 才允许自动投递/回写；旧用例的真实形状事件由下方 emit 发送。
  return registerWakeHooks(fakeCtx, fakeRegistry, { inFlightTimeoutMs: 10 * 60 * 1000, ...options })
}
function emitWake(handlers, root, sessionId, event) {
  for (const handler of handlers['session/event'] || []) handler({ id: sessionId, header: { cwd: root } }, event)
}
const wakeMsg = (seq, turn, step, id, content, extra = {}) => ({
  type: 'assistant/message', seq, surfaceOp: 'append', data: { turn, step, message: { id, role: 'assistant', content }, ...extra },
})
const wakeInput = (seq, id) => ({ type: 'user/message', seq, surfaceOp: 'append', data: { id, role: 'user', content: [{ type: 'text', text: 'synthetic wake input' }], source: { kind: 'project-workbench' } } })
const wakeTurn = (turn) => [
  { type: 'turn/start', seq: turn * 10 + 1, data: { turn } },
  { type: 'turn/end', seq: turn * 10 + 9, data: { turn, reason: { kind: 'completed' } } },
]
function finishWakeTurn(handlers, root, sessionId, turn, userMessageId, finalText) {
  const events = wakeTurn(turn)
  emitWake(handlers, root, sessionId, events[0])
  emitWake(handlers, root, sessionId, wakeInput(turn * 10 + 2, userMessageId))
  emitWake(handlers, root, sessionId, wakeMsg(turn * 10 + 4, turn, 1, `asst-${turn}-progress`, [{ type: 'reasoning', text: 'NEVER-POST-REASONING' }, { type: 'text', text: '中间进度' }]))
  emitWake(handlers, root, sessionId, wakeMsg(turn * 10 + 6, turn, 2, `asst-${turn}-final`, [{ type: 'text', text: finalText }]))
  emitWake(handlers, root, sessionId, events[1])
}

test('P1-1 多频道并发唤醒：默认不自动投递；显式 safe 下同一 Bot 串行，仅成功最终步回流原频道', () => {
  for (const mode of ['off', 'safe']) {
    const { root, db, cleanup } = newDb()
    try {
      resetWakeDispatcher()
      const plane = controlPlaneFor(db)
    registerAcceptanceAuthority(db, plane.provenanceAuthority) // 测试显式注入受保护验收权威（生产默认不注册）
      plane.registerBot({ id: 'b1', displayName: '支付专家', capabilities: [cap()] })
      plane.bindBotSession({ botId: 'b1', dshSessionId: 'dsh-serial-1' })
      const chA = plane.chat.createChannel({ name: '频道A', kind: 'group', members: [{ memberType: 'bot', memberId: 'b1' }] })
      const chB = plane.chat.createChannel({ name: '频道B', kind: 'group', members: [{ memberType: 'bot', memberId: 'b1' }] })
      const delivered = []
      const handlers = {}
      fakeHost(root, db, 'b1', 'dsh-serial-1', delivered, handlers, mode === 'safe' ? { mode: 'safe', now: () => new Date('2026-12-20T00:00:00Z') } : {})

      const qa = plane.chat.postMessage({ channelId: chA.id, senderType: 'human', senderId: 'panel', content: 'question A', mentions: ['b1'] })
      const qb = plane.chat.postMessage({ channelId: chB.id, senderType: 'human', senderId: 'panel', content: 'question B', mentions: ['b1'] })
      if (mode === 'off') {
        assert.equal(delivered.length, 0, '默认关闭时任何自动投递都必须为 0')
        assert.equal(handlers['session/event'], undefined, '默认关闭不注册旧自动回写监听器')
        assert.equal(qa.wakeReport.skipped, true)
        assert.equal(plane.chat.listMessages({ channelId: chA.id }).length, 1, '人工消息仍可发，但没有 bot 回帖')
        assert.equal(plane.chat.listMessages({ channelId: chB.id }).length, 1)
        continue
      }
      assert.equal(delivered.length, 1, '同一 Bot 主会话同时只能投递一条，第二条应排队')
      assert.match(delivered[0].content[0].text, /question A/)
      assert.equal(qb.wakeReport.report[0].delivered, false)
      assert.equal(qb.wakeReport.report[0].reason, 'queued')

      // 真实形状：先 progress（含 reasoning）不消费、不释放 B；成功最终步后才提交 A、泵出 B。
      const [tsA, teA] = wakeTurn(1)
      emitWake(handlers, root, 'dsh-serial-1', tsA)
      emitWake(handlers, root, 'dsh-serial-1', wakeInput(12, delivered[0].id))
      emitWake(handlers, root, 'dsh-serial-1', wakeMsg(14, 1, 1, 'assistant-progress-A', [{ type: 'reasoning', text: 'NEVER-POST-REASONING' }, { type: 'text', text: '中间进度' }]))
      assert.equal(delivered.length, 1, '中间步骤不得释放 B')
      assert.equal(plane.chat.listMessages({ channelId: chA.id }).length, 1, '成功结束前 A 不得回帖')
      emitWake(handlers, root, 'dsh-serial-1', wakeMsg(16, 1, 2, 'assistant-final-A', [{ type: 'text', text: 'answer for A' }]))
      assert.equal(plane.chat.listMessages({ channelId: chA.id }).length, 1, 'assistant/message 不是最终提交边界')
      emitWake(handlers, root, 'dsh-serial-1', teA)
      assert.equal(delivered.length, 2, 'A 成功结束并归位后才泵出 B')
      assert.match(delivered[1].content[0].text, /question B/)
      finishWakeTurn(handlers, root, 'dsh-serial-1', 2, delivered[1].id, 'answer for B')

      const msgsA = plane.chat.listMessages({ channelId: chA.id })
      const msgsB = plane.chat.listMessages({ channelId: chB.id })
      assert.equal(msgsA.length, 2)
      assert.equal(msgsB.length, 2)
      assert.equal(msgsA[1].senderType, 'bot')
      assert.equal(msgsA[1].content, 'answer for A')
      assert.equal(msgsA[1].replyTo, qa.message.id)
      assert.equal(msgsB[1].senderType, 'bot')
      assert.equal(msgsB[1].content, 'answer for B')
      assert.equal(msgsB[1].replyTo, qb.message.id)
      assert.equal(JSON.stringify(msgsA.concat(msgsB)).includes('NEVER-POST-REASONING'), false, '推理/中间进度绝不进频道')
    } finally {
      resetWakeDispatcher()
      cleanup()
    }
  }
})

test('P1-2 真实 HEAD 变化：对账刷新 worktree 事实 → stale-evidence + 总览/目标不再计验收通过', async () => {
  const { root, db, cleanup } = newDb()
  try {
    let head = 'sha1'
    const fakeBind = (input) => ({
      absolutePath: input.absolutePath, branch: input.branch || 'main', baselineSha: input.baselineSha,
      grantedPaths: input.grantedPaths || [], verified: true, unresolved: false,
      headSha: head, commitSha: head, actualBranch: 'main', allowedScopeVerified: true, changedFiles: [],
    })
    const plane = controlPlaneFor(db, { bindWorktree: fakeBind })
    registerAcceptanceAuthority(db, plane.provenanceAuthority) // 显式注入测试受保护权威；生产默认不注册
    const goal = plane.createGoal({ title: '充值目标' })
    const unit = plane.createUnit({ title: '充值验收', goalId: goal.id })
    plane.bindUnitWorktree({ unitId: unit.id, absolutePath: join(root, 'repo'), grantedPaths: [] })
    // ADR-0014：自填证据不能推进；用宿主权威签发的 observed 证据 + 验收轮次。
    const evSha1 = plane.provenanceAuthority.issueObserved({
      id: 'ev-sha1', type: 'test', sourceSystem: 'host-checker', commitSha: 'sha1', standardVersion: 'std-1',
      environmentFingerprint: 'env-A', criterionIds: [], deliveryUnitId: unit.id,
    })
    appendEvidence(db, evSha1)
    plane.delivery.advance(unit.id, 'implementation', 'active')
    plane.delivery.advance(unit.id, 'implementation', 'complete')
    plane.recordFacts(unit.id, { currentSha: 'sha1' })
    plane.recordVerification(unit.id, {
      verificationId: 'ver-sha1', commitSha: 'sha1', standardVersion: 'std-1', environmentFingerprint: 'env-A',
      qa: { verifierId: 'qa-rel-1', independent: true }, evidenceIds: ['ev-sha1'],
    })
    let snap = plane.snapshot()
    assert.equal(snap.projection.delivery.verifiedPassed, 1)
    assert.equal(snap.view.goals[0].verified, 1)
    assert.equal(snap.units.find((u) => u.id === unit.id).effectiveVerification, 'passed')

    // Git 产生新提交（HEAD 变化），不手动改 DB
    head = 'sha2'
    const rec = await plane.reconcile({})
    assert.ok(rec.anomalies.some((a) => a.check === 'stale-evidence' && a.subject === unit.id), '对账应报 stale-evidence')
    snap = plane.snapshot()
    const fresh = snap.units.find((u) => u.id === unit.id)
    assert.equal(fresh.worktree.headSha, 'sha2', '对账应刷新 worktree 真实 HEAD')
    assert.equal(fresh.effectiveVerification, 'stale')
    assert.equal(snap.projection.delivery.verifiedPassed, 0, '总览不应把 stale 验收计为通过')
    assert.equal(snap.view.goals[0].verified, 0, '目标进度不应把 stale 验收计为通过')
  } finally { cleanup() }
})

test('P1-3 验收标准必须全部覆盖：标准取自交付单元，证据取自持久化证据库', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    registerAcceptanceAuthority(db, plane.provenanceAuthority) // 测试显式注入受保护验收权威（生产默认不注册）
    const unit = plane.createUnit({ title: '双标准', acceptanceCriteria: [{ id: 'c1' }, { id: 'c2' }] })
    plane.delivery.advance(unit.id, 'implementation', 'active')
    plane.delivery.advance(unit.id, 'implementation', 'complete', { facts: { worktree: { verified: true, branch: 'main', commitSha: 'sha1', allowedScopeVerified: true } } })
    appendEvidence(db, { id: 'ev-c1', type: 'test', sourceSystem: 'ci', commitSha: 'sha1', criterionIds: ['c1'], deliveryUnitId: unit.id })
    const { sendJson, sendError } = responders()
    // ADR-0014 显式拒绝：旧写法（临时自填 validity:'valid' 证据 + advance passed）不再推进。
    await handleControlPost(db, {
      action: 'advance', unitId: unit.id, axis: 'verification', to: 'passed',
      facts: { targetSha: 'sha1', currentSha: 'sha1', evidence: [{ id: 'ev-tmp', type: 'test', sourceSystem: 'ci', commitSha: 'sha1', criterionIds: ['c1'], validity: 'valid' }] },
    }, sendJson, sendError)
    assert.equal(responders.last.status, 400, JSON.stringify(responders.last.payload))
    assert.equal(responders.last.payload.code, 'UNTRUSTED_EVIDENCE')
    assert.equal(plane.repos.deliveryUnits.get(unit.id).state.verification, 'pending')

    // 正确路径：标准取自交付单元（c1+c2），证据取自持久化证据库且必须验签通过。
    // 只持久化 c1 的 observed 证据（另一个持久化行 ev-c1 是自述/无签名，不算）→ 覆盖不全被拒。
    const evC1 = plane.provenanceAuthority.issueObserved({
      id: 'ev-obs-c1', type: 'test', sourceSystem: 'host-checker', commitSha: 'sha1', standardVersion: 'std-1',
      environmentFingerprint: 'env-A', criterionIds: ['c1'], deliveryUnitId: unit.id,
    })
    appendEvidence(db, evC1)
    plane.recordFacts(unit.id, { currentSha: 'sha1' })
    let coverageError
    try {
      plane.recordVerification(unit.id, {
        verificationId: 'ver-c1-only', commitSha: 'sha1', standardVersion: 'std-1', environmentFingerprint: 'env-A',
        qa: { verifierId: 'qa-rel-2', independent: true }, evidenceIds: ['ev-obs-c1'],
      })
    } catch (error) { coverageError = error }
    assert.ok(coverageError, '只覆盖 c1 的验收轮次必须被拒')
    assert.equal(coverageError.code, 'UNTRUSTED_EVIDENCE')
    assert.ok(coverageError.details.problems.some((p) => p.includes('criteria-uncovered:c2')), JSON.stringify(coverageError.details))
    assert.equal(plane.repos.deliveryUnits.get(unit.id).state.verification, 'pending')

    // 持久化 c2 的 observed 证据后，验收轮次通过；HTTP advance 不重复传 evidence 也按当前有效轮次通过。
    const evC2 = plane.provenanceAuthority.issueObserved({
      id: 'ev-obs-c2', type: 'test', sourceSystem: 'host-checker', commitSha: 'sha1', standardVersion: 'std-1',
      environmentFingerprint: 'env-A', criterionIds: ['c2'], deliveryUnitId: unit.id,
    })
    appendEvidence(db, evC2)
    plane.recordVerification(unit.id, {
      verificationId: 'ver-c1-c2', commitSha: 'sha1', standardVersion: 'std-1', environmentFingerprint: 'env-A',
      qa: { verifierId: 'qa-rel-2', independent: true }, evidenceIds: ['ev-obs-c1', 'ev-obs-c2'],
    })
    await handleControlPost(db, {
      action: 'advance', unitId: unit.id, axis: 'verification', to: 'passed',
      facts: { targetSha: 'sha1', currentSha: 'sha1' },
    }, sendJson, sendError)
    assert.equal(responders.last.status, 200, JSON.stringify(responders.last.payload))
    assert.equal(plane.repos.deliveryUnits.get(unit.id).state.verification, 'passed')
    assert.equal(plane.snapshot().units.find((u) => u.id === unit.id).effectiveVerification, 'passed')
  } finally { cleanup() }
})

test('P1-4 旧 dispatchTask 无新工作树准入默认拒绝，零 Run/零租约；路径规范化仍一致（正向锁在 adr13）', () => {
  const { root, db, cleanup } = newDb()
  try {
    lease.resetLeases()
    const repoDir = join(root, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const repoDot = repoDir + (process.platform === 'win32' ? '\\\\.' : '/.')
    assert.equal(lease.canonicalWorktreeKey(repoDir), lease.canonicalWorktreeKey(repoDot))

    const plane = controlPlaneFor(db)
    registerAcceptanceAuthority(db, plane.provenanceAuthority) // 测试显式注入受保护验收权威（生产默认不注册）
    plane.registerBot({ id: 'b1', capabilities: [cap()] })
    const repos = createRepositories(db)
    const wt = (path) => ({ absolutePath: path, branch: 'main', verified: true, unresolved: false, headSha: 'sha1', commitSha: 'sha1', allowedScopeVerified: true, grantedPaths: [] })
    repos.deliveryUnits.save({ id: 'du-a', projectId: 'wp', title: 'A', state: { implementation: 'pending', verification: 'pending', integration: 'not_started', release: 'not_released' }, facts: {}, worktree: wt(repoDir), acceptanceCriteria: [] })
    repos.deliveryUnits.save({ id: 'du-b', projectId: 'wp', title: 'B', state: { implementation: 'pending', verification: 'pending', integration: 'not_started', release: 'not_released' }, facts: {}, worktree: wt(repoDot), acceptanceCriteria: [] })

    const taskA = { projectId: 'wp', deliveryUnitId: 'du-a', workItemId: 'wi-a', taskType: 'implement', risk: 'quick', dshSessionId: 'dsh-a', idempotencyKey: 'lease-k-a' }
    // T05/W0：旧入口没有 confirmed 工作树绑定，不能仅凭 repos 里的伪 worktree 或 dshSessionId 启动写 Run。
    assert.throws(() => plane.dispatchTask(taskA), (error) => error && error.code === 'WORKSPACE_UNCONFIRMED')
    assert.equal(lease.getLease(repoDir), undefined, '被拒绝的旧派单不得顺手取得物理锁')
    assert.equal(lease.getLease(repoDot), undefined)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM assignments WHERE project_id = ?').get('wp').n, 0)
    assert.equal(plane.repos.assignments.listRuns().length, 0)
    // 重复同一非法请求也不得产生任何成功/幂等记录。
    assert.throws(() => plane.dispatchTask({ ...taskA, dshSessionId: 'dsh-a2' }), (error) => error && error.code === 'WORKSPACE_UNCONFIRMED')
    assert.equal(plane.repos.assignments.listRuns().length, 0)
  } finally { lease.resetLeases(); cleanup() }
})

test('P1-5 日程事务回滚不重复唤醒：发件箱随事务回滚，重试只投递一次', () => {
  const { root, db, cleanup } = newDb()
  try {
    resetWakeDispatcher()
    const plane = controlPlaneFor(db)
    registerAcceptanceAuthority(db, plane.provenanceAuthority) // 测试显式注入受保护验收权威（生产默认不注册）
    plane.registerBot({ id: 'b1', capabilities: [cap()] })
    plane.bindBotSession({ botId: 'b1', dshSessionId: 'dsh-outbox-1' })
    const ch = plane.chat.createChannel({ name: '日程群', members: [{ memberType: 'bot', memberId: 'b1' }] })
    const delivered = []
    const handlers = {}
    // 日程自动触发是受控能力：本用例显式开启 safe，默认 off 的验证由 adr16-c1 单独覆盖。
    fakeHost(root, db, 'b1', 'dsh-outbox-1', delivered, handlers, { mode: 'safe', now: () => new Date('2026-12-19T10:00:00Z') })
    plane.chat.createSchedule({ name: '巡检', botId: 'b1', prompt: '检查构建', kind: 'once', runAt: '2026-12-19T00:00:00Z', channelId: ch.id })

    const origAppend = db.appendEvent.bind(db)
    let failOnce = true
    db.appendEvent = (input) => {
      if (failOnce && input && input.kind === 'schedule/fired') { failOnce = false; throw new Error('audit-event-failed') }
      return origAppend(input)
    }
    assert.throws(() => plane.chat.tickSchedules({ now: '2026-12-19T10:00:00Z' }), /audit-event-failed/)
    assert.equal(delivered.length, 0, '事务回滚时不得提前调用宿主 Agent')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM bot_schedule_runs').get().n, 0)
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM bot_outbox WHERE state='pending'").get().n, 0)

    db.appendEvent = origAppend
    const res = plane.chat.tickSchedules({ now: '2026-12-19T10:00:00Z' })
    assert.equal(res.fired, 1)
    assert.equal(delivered.length, 1, '重试只唤醒一次')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM bot_schedule_runs').get().n, 1)
    // 新契约：调用返回只是已尝试；未收到宿主耐久 inbox 回执前不得把发件箱标 sent。
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM bot_outbox WHERE state='sent'").get().n, 0, '未证实接收不得标 sent')
    assert.ok(db.db.prepare('SELECT COUNT(*) n FROM bot_outbox').get().n >= 1, '发件箱有可审计记录')
    const beforeFlush = delivered.length
    flushOutbox(db)
    assert.equal(delivered.length, beforeFlush, '已提交待确认的尝试重放 flush 不得重复唤醒')
  } finally {
    resetWakeDispatcher()
    cleanup()
  }
})

test('P2-1 晋级事实持久化：HTTP 晋级后 facts/worktree 可读回，临时证据也不立即 stale', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    registerAcceptanceAuthority(db, plane.provenanceAuthority) // 测试显式注入受保护验收权威（生产默认不注册）
    const unit = plane.createUnit({ title: '事实持久化' })
    const { sendJson, sendError } = responders()
    await handleControlPost(db, { action: 'advance', unitId: unit.id, axis: 'implementation', to: 'active' }, sendJson, sendError)
    await handleControlPost(db, {
      action: 'advance', unitId: unit.id, axis: 'implementation', to: 'complete',
      facts: { worktree: { verified: true, branch: 'main', commitSha: 'sha1', allowedScopeVerified: true } },
    }, sendJson, sendError)
    assert.equal(responders.last.status, 200, JSON.stringify(responders.last.payload))
    let fresh = plane.repos.deliveryUnits.get(unit.id)
    assert.equal(fresh.worktree.verified, true, 'worktree 应持久化')
    assert.equal(fresh.facts.worktree.branch, 'main', 'facts 应持久化')
    // ADR-0014 显式拒绝：自述/自填 validity:'valid' 的临时证据不能推进验收（403），也不落库为通过依据。
    await handleControlPost(db, {
      action: 'advance', unitId: unit.id, axis: 'verification', to: 'passed',
      facts: { targetSha: 'sha1', currentSha: 'sha1', evidence: [{ id: 'ev-tmp-1', type: 'test', sourceSystem: 'declared', commitSha: 'sha1', criterionIds: [], validity: 'valid' }] },
    }, sendJson, sendError)
    assert.equal(responders.last.status, 400, JSON.stringify(responders.last.payload))
    assert.equal(responders.last.payload.code, 'UNTRUSTED_EVIDENCE')
    fresh = plane.repos.deliveryUnits.get(unit.id)
    assert.equal(fresh.state.verification, 'pending')
    assert.equal(Number(db.db.prepare('SELECT COUNT(*) AS c FROM evidence WHERE id=?').get('ev-tmp-1').c), 0, '被拒的自填临时证据不得落库成为通过依据')

    // 正确路径：宿主 observed 证据落权威表 + 验收轮次（同事务）→ 状态 passed 且投影不立即 stale。
    const evObs = plane.provenanceAuthority.issueObserved({
      id: 'ev-obs-p21', type: 'test', sourceSystem: 'host-checker', commitSha: 'sha1', standardVersion: 'std-1',
      environmentFingerprint: 'env-A', criterionIds: [], deliveryUnitId: unit.id,
    })
    appendEvidence(db, evObs)
    plane.recordFacts(unit.id, { currentSha: 'sha1' })
    plane.recordVerification(unit.id, {
      verificationId: 'ver-p21', commitSha: 'sha1', standardVersion: 'std-1', environmentFingerprint: 'env-A',
      qa: { verifierId: 'qa-rel-3', independent: true }, evidenceIds: ['ev-obs-p21'],
    })
    fresh = plane.repos.deliveryUnits.get(unit.id)
    assert.equal(fresh.state.verification, 'passed')
    assert.ok(fresh.evidence.some((e) => e.id === 'ev-obs-p21'), 'observed 证据应落 evidence 表')
    assert.ok(fresh.facts.provenanceLedger.verifications.some((v) => v.verificationId === 'ver-p21'), '验收轮次随单元持久化')
    const snap = plane.snapshot()
    assert.equal(snap.units.find((u) => u.id === unit.id).effectiveVerification, 'passed', '刚通过不应显示 stale')
    assert.equal(snap.units.find((u) => u.id === unit.id).currentVerificationId, 'ver-p21')
  } finally { cleanup() }
})

test('P2-2 派单失败不残留 Assignment（旧入口缺工作树准入/会话证明均在写库前拒绝）', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    registerAcceptanceAuthority(db, plane.provenanceAuthority) // 测试显式注入受保护验收权威（生产默认不注册）
    plane.registerBot({ id: 'b1', capabilities: [cap()] })
    const unit = plane.createUnit({ title: '无会话派单' })
    assert.throws(() => plane.dispatchTask({ projectId: 'wp', deliveryUnitId: unit.id, workItemId: 'wi-1', taskType: 'implement', risk: 'quick' }), (error) => error && error.code === 'WORKSPACE_UNCONFIRMED', '新安全门先拒绝无证明旧派单；同样零副作用')
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM assignments WHERE project_id='wp'").get().n, 0)
    assert.equal(plane.repos.assignments.listRuns().length, 0)
  } finally { cleanup() }
})

test('P2-3 创建频道失败整体回滚：成员含不存在 Bot 时不留频道/成员', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    registerAcceptanceAuthority(db, plane.provenanceAuthority) // 测试显式注入受保护验收权威（生产默认不注册）
    plane.registerBot({ id: 'b1', capabilities: [cap()] })
    assert.throws(() => plane.chat.createChannel({
      name: '坏频道', createdBy: 'panel',
      members: [{ memberType: 'bot', memberId: 'b1' }, { memberType: 'bot', memberId: 'ghost' }],
    }), { code: 'NOT_FOUND' })
    assert.equal(plane.chat.listChannels().length, 0)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM bot_channel_members').get().n, 0)
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM bot_channels WHERE project_id='wp'").get().n, 0)
  } finally { cleanup() }
})
