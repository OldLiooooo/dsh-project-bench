// ADR-0015 / T03 T08 T15 T16：双账本决策守卫回归。
// 覆盖：真实 decision_create/gate_submit 入口、主账本 gate 批准、控制面 decide/expire/HTTP、
// 截止前/等于/后、非法时间零写入、扫描顺序、双连接竞争、不可逆/高影响超时、同键旧批准 stale。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as docs from '../../host/docs.js'
import * as project from '../../host/project.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { handleControlPost } from '../../host/control-http.js'
import { createToolDeps } from '../../host/tools/index.js'
import { decisionCreate, gateSubmit } from '../../host/tools/pm-tools.js'
import { setDecisionClock, setDecisionPolicy } from '../../host/decision-policy.js'
import { makeDecision, expireDecision, decideDecision, isHighImpactDecision } from '../../domain/decision.js'
import { authorityForDb } from '../../application/delivery-provenance.js'
import { registerAcceptanceAuthority } from '../../evidence/trust.js'
import { appendEvidence } from '../../evidence/store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const T0 = '2026-12-20T10:00:00.000Z'
const T0MS = Date.parse(T0)
const iso = (offsetMs) => new Date(T0MS + offsetMs).toISOString()
const S = 1000
const M = 60 * S

function newDb(projectId = 'p-adr15') {
  const root = mkdtempSync(join(HERE, '.tmp-adr15-'))
  const path = join(root, '.project', 'project.db')
  const db = new ProjectDb(path, { projectId, projectName: 'adr15', root })
  const extra = []
  return {
    root, path, projectId, db, extra,
    reopen() {
      const other = new ProjectDb(path, { projectId })
      other.root = root
      extra.push(other)
      return other
    },
    cleanup() {
      for (const item of [db, ...extra]) { try { item.close() } catch { /* closed */ } }
      try { rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
    },
  }
}

function controlled(db, start = T0) {
  const clock = { now: start }
  setDecisionClock(db, () => clock.now)
  return {
    clock,
    at(value) { clock.now = value; return value },
    advance(ms) { clock.now = new Date(Date.parse(clock.now) + ms).toISOString(); return clock.now },
  }
}

function saveControl(db, input) {
  const plane = controlPlaneFor(db)
  plane.repos.decisions.save(makeDecision({ projectId: db.projectId, ...input }))
  return plane
}

async function expectCode(promiseOrFn, code, label) {
  const fn = typeof promiseOrFn === 'function' ? promiseOrFn : () => promiseOrFn
  let thrown
  try { await fn() } catch (error) { thrown = error }
  assert.ok(thrown, (label || '期望抛出错误') + '：实际未抛出')
  assert.equal(thrown.code, code, (label || '错误码不符') + '：实际 ' + thrown.code + ' / ' + thrown.message)
  return thrown
}

function toolEnv(db, root, projectJson = { exportMap: {}, criteriaRevision: 1 }) {
  const registry = {
    projectJson: () => projectJson,
    open: () => db, ensure: () => db,
    rootForWorkspace: () => ({ workspaceId: 'ws-adr15', root }),
  }
  const ctx = { logger: { info() {}, warn() {} }, get: () => undefined, agents: { get: () => undefined, list: () => [] } }
  const bus = { emit() {} }
  const deps = createToolDeps(ctx, registry, bus)
  const actor = { kind: 'pm', db, root, dshSessionId: 'dsh-pm-adr15' }
  const exec = { agent: { session: { id: 'dsh-pm-adr15', header: { cwd: root, agentPreset: 'project-office' } } }, signal: new AbortController().signal }
  return { deps, actor, exec, registry }
}

let adr15EvidenceSeq = 0
function seedGateInputs(db) {
  db.db.prepare("INSERT INTO stages(id, project_id, key, name, status, gate, position) VALUES (?,?,?,?,?,?,?)").run('st-s1', db.projectId, 'S1', '产品', 'active', 'G1', 1)
  db.db.prepare("INSERT INTO stages(id, project_id, key, name, status, gate, position) VALUES (?,?,?,?,?,?,?)").run('st-s2', db.projectId, 'S2', 'UX', 'pending', 'G2', 2)
  const slice = store.createSlice(db, { key: 'adr15-slice', title: '审批回归切片', type: 'workitem' })
  const doc = docs.createDocument(db, { sliceId: slice.id, type: 'prd', logicalKey: 'prd/adr15', title: 'ADR15 PRD', stage: 'S1' })
  docs.writeDocumentVersion(db, { docId: doc.id, content: '# ADR15 PRD\n\n验收：禁止过期批准推进。\n', authorSession: 'dsh-dev-adr15' })
  // ADR-0014：gate_submit 只接受已验证 provenance 的证据；夹具用登记在项目权威上的受保护 collector 令牌
  // 真实签发（含命令原文 + exitCode=0 + SHA/标准/环境绑定）并落权威表，不是自填 validity:'valid'。
  const authority = authorityForDb(db)
  registerAcceptanceAuthority(db, authority) // 测试显式注入：模拟独立受保护验收权威
  const token = 'adr15-test-collector-token-0123456789'
  authority.registerCollectorToken('adr15-test-collector', token)
  const signed = authority.issueCollectorEvidence('adr15-test-collector', token, {
    id: 'ev-adr15-collector-' + (++adr15EvidenceSeq), type: 'test', sourceSystem: 'collector:adr15-test-collector',
    kind: 'command', command: 'node --test', exitCode: 0, resultSummary: '12 passed', sliceId: slice.id,
    commitSha: 'a'.repeat(40), standardVersion: 'std-1', environmentFingerprint: 'env-test', criterionIds: [],
  })
  appendEvidence(db, signed)
  const evidence = { id: signed.id, command: signed.command, exitCode: signed.exitCode, source: 'collector' }
  return { slice, doc, evidence }
}

test('主账本入口 decision_create/gate_submit：服务端签发期限、非法/过期时间零写入、批准签发独立使用期限', async () => {
  const fx = newDb()
  try {
    const tc = controlled(fx.db)
    setDecisionPolicy(fx.db, { answerTtlMs: 60 * S, highImpactAnswerTtlMs: 60 * S, approvalTtlMs: 30 * S })
    const { deps, actor, exec, registry } = toolEnv(fx.db, fx.root)

    // 真实 decision_create：未给 deadline → 服务端按策略签发，revision=1。
    const low = await decisionCreate.execute({ title: '退款走异步还是同步', question: '退款接口同步返回还是异步回调？', options: ['同步', '异步'], recommended: '异步' }, exec, actor, deps)
    assert.equal(low.decision.deadline, iso(60 * S), '服务端策略签发答复截止')
    assert.equal(low.decision.revision, 1)
    assert.equal(low.decision.policyVersion, 'adr15-d1')
    assert.equal(low.decision.highImpact, false)
    assert.equal(low.decision.approvalValidUntil, null)

    // 非法时间、已过期时间、高影响 + 超时默认选项：全部写前拒绝、零写入。
    const beforeCount = Number(fx.db.db.prepare('SELECT COUNT(*) AS c FROM decisions').get().c)
    const beforeRev = fx.db.revision()
    await expectCode(decisionCreate.execute({ title: '坏时间', question: '2 月 30 日？', options: ['A'], deadline: '2026-02-30T10:00:00Z' }, exec, actor, deps), 'INVALID', '非法日期')
    await expectCode(decisionCreate.execute({ title: '无时区', question: '何时？', options: ['A'], deadline: '2026-12-21 10:00:00' }, exec, actor, deps), 'INVALID', '缺时区')
    await expectCode(decisionCreate.execute({ title: '过去', question: '昨天？', options: ['A'], deadline: iso(-S) }, exec, actor, deps), 'INVALID', '已过期时间')
    await expectCode(decisionCreate.execute({ title: '调整验收标准', question: '是否接受新的验收口径？', options: ['接受', '拒绝'], defaultOption: 'A' }, exec, actor, deps), 'INVALID', '高影响禁止超时默认')
    assert.equal(Number(fx.db.db.prepare('SELECT COUNT(*) AS c FROM decisions').get().c), beforeCount, '非法请求不得新增决策')
    assert.equal(fx.db.revision(), beforeRev, '非法请求不得写事件')

    // 真实 gate_submit：服务端签发期限，快照绑定意图/标准/证据/选项摘要。
    const { doc, evidence } = seedGateInputs(fx.db)
    const gate = await gateSubmit.execute({ gate: 'G1', docIds: [doc.id], evidenceIds: [evidence.id], summary: 'PRD v1 完成，申请 G1' }, exec, actor, deps)
    assert.equal(gate.decision.deadline, iso(60 * S), 'gate 决策也由服务端签发期限')
    assert.equal(gate.decision.highImpact, true)
    assert.equal(gate.decision.revision, 1)
    const approvalRow = fx.db.db.prepare('SELECT * FROM approvals WHERE id = ?').get(gate.approvalId)
    const snapshot = JSON.parse(approvalRow.snapshot_json)
    assert.equal(snapshot.answerDeadline, gate.decision.deadline)
    assert.equal(snapshot.policyVersion, 'adr15-d1')
    assert.equal(snapshot.intentRevision, 1)
    assert.equal(snapshot.criteriaRevision, 1)
    assert.ok(snapshot.intent && snapshot.intent.evidenceDigest && snapshot.intent.scopeDigest)
    assert.ok(snapshot.intent.evidenceRefs.includes(evidence.id))
    assert.equal(snapshot.intent.optionDigest, gate.decision.binding.optionDigest)

    // 截止前：批准成功；答复截止与批准可使用期限是两个不同窗口。
    tc.at(iso(59 * S))
    const approved = await project.resolveDecisionAction({}, fx.db, { id: gate.decision.id, status: 'approved', confirmed: true, decidedBy: 'owner' }, { root: fx.root, projectJson: registry.projectJson(fx.root) })
    assert.equal(approved.decision.status, 'approved')
    assert.equal(approved.decision.revision, 2)
    assert.equal(approved.decision.humanApproved, true)
    assert.equal(approved.decision.approvalSource, 'human')
    assert.equal(approved.decision.deadline, iso(60 * S))
    assert.equal(approved.decision.approvalValidUntil, iso(59 * S + 30 * S), '批准使用期限从批准时刻起按策略另行签发')
    assert.notEqual(approved.decision.approvalValidUntil, approved.decision.deadline)
    assert.equal(approved.actions.approved, true)
    assert.equal(fx.db.listEvents({ kinds: ['decision/resolve'], limit: 10 }).length, 1)
  } finally { fx.cleanup() }
})

test('主账本 gate 批准：now == deadline（含）先提交过期再抛 DECISION_EXPIRED；不冻结不推进，重复答复不多写', async () => {
  const fx = newDb()
  try {
    const tc = controlled(fx.db)
    setDecisionPolicy(fx.db, { answerTtlMs: 60 * S, highImpactAnswerTtlMs: 60 * S })
    const { deps, actor, exec } = toolEnv(fx.db, fx.root)
    const { doc, evidence } = seedGateInputs(fx.db)
    const gate = await gateSubmit.execute({ gate: 'G1', docIds: [doc.id], evidenceIds: [evidence.id], summary: '提交 G1' }, exec, actor, deps)
    tc.at(iso(60 * S)) // now >= deadline：恰好截止也过期
    const first = await expectCode(project.resolveDecisionAction({}, fx.db, { id: gate.decision.id, status: 'approved', confirmed: true, decidedBy: 'owner' }, { root: fx.root, projectJson: { exportMap: {}, criteriaRevision: 1 } }), 'DECISION_EXPIRED', '恰好截止批准')
    assert.equal(first.status, 409)
    assert.equal(first.details.expired, true)
    const stored = store.getDecision(fx.db, gate.decision.id)
    assert.equal(stored.status, 'expired')
    assert.equal(stored.revision, 2)
    assert.equal(stored.humanApproved, false)
    assert.equal(fx.db.listEvents({ kinds: ['decision/expired'], limit: 20 }).length, 1, '过期事件已持久化且只一条')
    assert.equal(fx.db.listEvents({ kinds: ['decision/resolve'], limit: 20 }).length, 0)
    assert.equal(fx.db.listEvents({ kinds: ['gate/approve'], limit: 20 }).length, 0)
    assert.equal(fx.db.listEvents({ kinds: ['stage/change'], limit: 20 }).length, 0)
    assert.equal(docs.getDocument(fx.db, doc.id).status !== 'frozen', true, '过期批准不得冻结文档')
    assert.equal(fx.db.db.prepare('SELECT status FROM stages WHERE id = ?').get('st-s1').status, 'active', '阶段不推进')
    assert.equal(fx.db.db.prepare('SELECT status FROM approvals WHERE id = ?').get(gate.approvalId).status, 'pending', '过期批准不能把 pending approval 标成 approved')
    const eventsAfterFirst = fx.db.revision()
    await expectCode(project.resolveDecisionAction({}, fx.db, { id: gate.decision.id, status: 'approved', confirmed: true, decidedBy: 'owner' }, { root: fx.root }), 'DECISION_EXPIRED', '再次答复过期')
    assert.equal(fx.db.listEvents({ kinds: ['decision/expired'], limit: 20 }).length, 1, '重复答复不重复写过期事件')
    assert.equal(fx.db.revision(), eventsAfterFirst, '已过期后再次答复零写入')
    // 主账本到期后 plane 入口同样稳定返回 DECISION_EXPIRED（不并表但同一错误码）。
    const late = await expectCode(project.resolveDecisionAction({}, fx.db, { id: gate.decision.id, status: 'rejected', decidedBy: 'owner' }, { root: fx.root }), 'DECISION_EXPIRED', '过期后驳回也拒绝')
    assert.equal(late.details.status, 'expired')
  } finally { fx.cleanup() }
})

test('主账本批准前范围复核：标准/证据/选项变化 → DECISION_STALE 零推进；旧无期限或缺范围高影响批准降级重提', async () => {
  const fx = newDb()
  try {
    const tc = controlled(fx.db)
    setDecisionPolicy(fx.db, { answerTtlMs: 60 * S, highImpactAnswerTtlMs: 60 * S })
    // 1) 选项漂移（同一决策键、创建后被改）：拒绝且不落定。
    const d = store.createDecision(fx.db, { title: '低风险样式取舍', question: '按钮用圆角还是直角？', options: ['圆角', '直角'], recommended: '圆角', deadline: iso(60 * S) })
    fx.db.db.prepare('UPDATE decisions SET options_json = ? WHERE id = ?').run(JSON.stringify(['直角', '圆角']), d.id)
    const drift = await expectCode(project.resolveDecisionAction({}, fx.db, { id: d.id, status: 'approved', decidedBy: 'owner', answer: 'A' }, { root: fx.root }), 'DECISION_STALE', '选项漂移')
    assert.equal(drift.details.reason, 'OPTION_DRIFT')
    assert.equal(store.getDecision(fx.db, d.id).status, 'pending')
    assert.equal(store.getDecision(fx.db, d.id).revision, 1)
    assert.equal(fx.db.listEvents({ kinds: ['decision/resolve', 'decision/expired'], limit: 20 }).length, 0)
    // 同键重提新版本（新 decision id）可正常批准，旧申请保持 stale 可查。
    const retried = store.createDecision(fx.db, { title: '低风险样式取舍', question: '按钮用圆角还是直角？', options: ['直角', '圆角'], recommended: '直角', deadline: iso(60 * S) })
    const ok = await project.resolveDecisionAction({}, fx.db, { id: retried.id, status: 'approved', decidedBy: 'owner', answer: 'A' }, { root: fx.root })
    assert.equal(ok.decision.status, 'approved')
    assert.equal(store.getDecision(fx.db, d.id).status, 'pending', '旧键不被新答复冒充')
    // 2) 标准/验收版本变化：gate_submit 后改动项目标准，批准被拒。
    const env2 = toolEnv(fx.db, fx.root, { exportMap: {}, criteriaRevision: 1 })
    const { doc, evidence } = seedGateInputsFor(fx.db, 's2')
    const gate = await gateSubmit.execute({ gate: 'G1', docIds: [doc.id], evidenceIds: [evidence.id], summary: '提交 G1（标准 v1）' }, env2.exec, env2.actor, env2.deps)
    const changedStd = await expectCode(project.resolveDecisionAction({}, fx.db, { id: gate.decision.id, status: 'approved', confirmed: true, decidedBy: 'owner' }, { root: fx.root, projectJson: { exportMap: {}, criteriaRevision: 2 } }), 'DECISION_STALE', '标准版本变化')
    assert.equal(changedStd.details.reason, 'STANDARDS_DRIFT')
    assert.equal(store.getDecision(fx.db, gate.decision.id).status, 'pending')
    assert.equal(fx.db.db.prepare('SELECT status FROM documents WHERE id = ?').get(doc.id).status !== 'frozen', true)
    // 3) 证据在提交后被改：批准被拒，状态不变。
    fx.db.db.prepare('UPDATE evidence SET result_summary = ? WHERE id = ?').run('被改写的证据', evidence.id)
    const changedEv = await expectCode(project.resolveDecisionAction({}, fx.db, { id: gate.decision.id, status: 'approved', confirmed: true, decidedBy: 'owner' }, { root: fx.root, projectJson: { exportMap: {}, criteriaRevision: 1 } }), 'DECISION_STALE', '证据漂移')
    assert.equal(changedEv.details.reason, 'EVIDENCE_DRIFT')
    assert.equal(store.getDecision(fx.db, gate.decision.id).status, 'pending')
    assert.equal(fx.db.listEvents({ kinds: ['gate/approve'], limit: 20 }).length, 0)
    // 4) 旧批准降级：无期限 / 有期限但无策略范围元数据（raw 存量），批准一律 stale 重提。
    const legacyAt = tc.at(iso(10 * S))
    fx.db.db.prepare("INSERT INTO decisions(id, project_id, kind, title, question, options_json, status, irreversible, deadline, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run('legacy-nodeadline', fx.db.projectId, 'gate', '旧门禁', '旧批准？', '[]', 'pending', 1, null, legacyAt)
    const e1 = await expectCode(() => store.resolveDecision(fx.db, { id: 'legacy-nodeadline', status: 'approved', confirmed: true, decidedBy: 'owner' }), 'DECISION_STALE', '旧无期限批准')
    assert.equal(e1.details.reason, 'DEADLINE_MISSING')
    fx.db.db.prepare("INSERT INTO decisions(id, project_id, kind, title, question, options_json, status, irreversible, deadline, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run('legacy-noscope', fx.db.projectId, 'gate', '旧门禁', '旧批准？', '[]', 'pending', 1, iso(60 * S), legacyAt)
    const e2 = await expectCode(() => store.resolveDecision(fx.db, { id: 'legacy-noscope', status: 'approved', confirmed: true, decidedBy: 'owner' }), 'DECISION_STALE', '旧缺范围批准')
    assert.equal(e2.details.reason, 'LEGACY_SCOPE_MISSING')
    for (const id of ['legacy-nodeadline', 'legacy-noscope']) assert.equal(store.getDecision(fx.db, id).status, 'pending')
    assert.equal(fx.db.listEvents({ kinds: ['decision/resolve'], limit: 20 }).filter((e) => String(e.subjectId).startsWith('legacy-')).length, 0)
  } finally { fx.cleanup() }
})

function seedGateInputsFor(db, suffix) {
  const slice = store.createSlice(db, { key: 'adr15-' + suffix, title: '审批回归-' + suffix, type: 'workitem' })
  const doc = docs.createDocument(db, { sliceId: slice.id, type: 'prd', logicalKey: 'prd/adr15-' + suffix, title: 'ADR15 PRD ' + suffix, stage: 'S1' })
  docs.writeDocumentVersion(db, { docId: doc.id, content: '# ADR15 PRD ' + suffix + '\n\n验收：范围复核。\n', authorSession: 'dsh-dev-adr15' })
  // ADR-0014：同 seedGateInputs，用受保护 collector 令牌真实签发可信证据。
  const authority = authorityForDb(db)
  registerAcceptanceAuthority(db, authority) // 测试显式注入：模拟独立受保护验收权威
  const token = 'adr15-test-collector-token-0123456789'
  authority.registerCollectorToken('adr15-test-collector', token)
  const signed = authority.issueCollectorEvidence('adr15-test-collector', token, {
    id: 'ev-adr15-collector-' + (++adr15EvidenceSeq), type: 'test', sourceSystem: 'collector:adr15-test-collector',
    kind: 'command', command: 'node --test ' + suffix, exitCode: 0, resultSummary: 'passed ' + suffix, sliceId: slice.id,
    commitSha: 'a'.repeat(40), standardVersion: 'std-1', environmentFingerprint: 'env-test', criterionIds: [],
  })
  appendEvidence(db, signed)
  const evidence = { id: signed.id, command: signed.command, exitCode: signed.exitCode, source: 'collector' }
  return { slice, doc, evidence }
}

test('控制面决定：截止前成功；now==deadline 先提交 expired 再抛 DECISION_EXPIRED；非法时间/时钟零写入；HTTP 忽略客户端 now', async () => {
  const fx = newDb('p-control')
  try {
    const tc = controlled(fx.db)
    setDecisionPolicy(fx.db, { approvalTtlMs: 30 * S })
    const plane = saveControl(fx.db, { id: 'c-ok', kind: 'risk', question: '采用甲还是乙？', options: ['甲', '乙'], recommended: '甲', deadline: iso(60 * S), defaultAction: 'none' })
    plane.repos.decisions.save(makeDecision({ id: 'c-eq', projectId: fx.db.projectId, kind: 'risk', question: '采用丙还是丁？', options: ['丙', '丁'], recommended: '丙', deadline: iso(60 * S), defaultAction: 'none' }))
    plane.repos.decisions.save(makeDecision({ id: 'c-http', projectId: fx.db.projectId, kind: 'risk', question: '配色用暖色还是冷色？', options: ['暖色', '冷色'], recommended: '暖色', deadline: iso(60 * S), defaultAction: 'none' }))
    plane.repos.decisions.save(makeDecision({ id: 'c-invalid', projectId: fx.db.projectId, kind: 'risk', question: '何时复核？', options: ['稍后'], recommended: '稍后', deadline: iso(120 * S), defaultAction: 'none' }))

    // 截止前成功：签发人类批准来源与独立使用期限。
    tc.at(iso(59 * S))
    const decided = plane.decideDecision({ id: 'c-ok', answer: 'A', decidedBy: 'owner' })
    assert.equal(decided.status, 'decided')
    assert.equal(decided.answer, 'A')
    assert.equal(decided.revision, 1)
    assert.equal(decided.humanApproved, true)
    assert.equal(decided.approvalSource, 'human')
    assert.equal(decided.approvalValidUntil, iso(59 * S + 30 * S))
    assert.equal(fx.db.listEvents({ kinds: ['control/decision'], limit: 20 }).length, 1)
    await expectCode(() => plane.decideDecision({ id: 'c-ok', answer: 'B', decidedBy: 'other' }), 'CONFLICT', '重复裁决')
    assert.equal(fx.db.listEvents({ kinds: ['control/decision'], limit: 20 }).length, 1, '输家不写事件')

    // now == deadline：先落 expired + 一条事件，再抛稳定码。再次答复不重复写。
    tc.at(iso(60 * S))
    const expiredError = await expectCode(() => plane.decideDecision({ id: 'c-eq', answer: 'A', decidedBy: 'owner' }), 'DECISION_EXPIRED', '等于截止')
    assert.equal(expiredError.details.expired, true)
    assert.equal(plane.getDecision('c-eq').status, 'expired')
    assert.equal(plane.getDecision('c-eq').revision, 1)
    assert.equal(fx.db.db.prepare('SELECT status FROM control_decisions WHERE id = ?').get('c-eq').status, 'expired')
    assert.equal(fx.db.listEvents({ kinds: ['control/decision-expired'], limit: 20 }).filter((e) => e.subjectId === 'c-eq').length, 1)
    const revAfter = fx.db.revision()
    await expectCode(() => plane.decideDecision({ id: 'c-eq', answer: 'B', decidedBy: 'owner' }), 'DECISION_EXPIRED', '已过期再答复')
    assert.equal(fx.db.revision(), revAfter, '已过期再答复零写入')

    // 非法时间/非法时钟：写前拒绝且零写入。
    const beforeRev = fx.db.revision()
    await expectCode(() => plane.decideDecision({ id: 'c-invalid', answer: 'A', now: '2026-02-30T00:00:00Z' }), 'INVALID', '非法 now')
    await expectCode(() => plane.expireDecisions('not-a-time'), 'INVALID', '非法扫描时间')
    tc.at('not-a-time')
    await expectCode(() => plane.expireDecisions(), 'INVALID', '非法注入时钟')
    assert.equal(fx.db.revision(), beforeRev, '非法时间不得写事件')
    assert.equal(plane.getDecision('c-invalid').status, 'pending')
    tc.at(iso(10 * S))

    // HTTP 控制面：请求体里的 now 不得改写服务器时钟；未二次确认的高影响批准拒绝。
    let httpStatus = 0; let payload = null
    const sendJson = (s, p) => { httpStatus = s; payload = p }
    const sendError = (e) => { httpStatus = e.status; payload = e }
    await handleControlPost(fx.db, { action: 'decide', id: 'c-http', answer: 'A', decidedBy: 'owner', now: iso(10 * 60 * S) }, sendJson, sendError)
    assert.equal(httpStatus, 200, '服务器时钟仍在截止前，客户端 now 不生效')
    assert.equal(payload.decision.status, 'decided')
    // 正常服务端建单（不是手工塞 pending 行）才能进入确认流程。
    const irr = plane.createDecision({ id: 'c-irr', kind: 'irreversible', question: '是否永久删除旧数据？', irreversible: true, options: ['批准', '删除'], recommended: '删除', deadline: iso(60 * S), defaultAction: 'none' })
    assert.equal(irr.deadline, iso(60 * S))
    assert.equal(irr.revision, 1)
    await handleControlPost(fx.db, { action: 'decide', id: 'c-irr', answer: 'A', decidedBy: 'owner' }, sendJson, sendError)
    assert.equal(httpStatus, 409)
    assert.equal(payload.code, 'CONFIRM_REQUIRED', '控制面不可逆/高影响须二次确认')
    assert.equal(plane.getDecision('c-irr').status, 'pending')
    assert.equal(fx.db.listEvents({ kinds: ['control/decision'], limit: 20 }).some((e) => e.subjectId === 'c-irr'), false)
    await handleControlPost(fx.db, { action: 'decide', id: 'c-irr', answer: 'A', decidedBy: 'owner', confirmed: true }, sendJson, sendError)
    assert.equal(httpStatus, 200)
    assert.equal(payload.decision.status, 'decided')
    assert.equal(payload.decision.humanApproved, true)
    // 手工绕过服务端建单的存量行没有期限/范围元数据；确认后仍失败关闭，须重新建单，不得凭 confirmed 放行。
    plane.repos.decisions.save(makeDecision({ id: 'c-legacy-no-meta', projectId: fx.db.projectId, kind: 'irreversible', question: '是否永久删除旧数据？', irreversible: true, options: ['批准', '删除'], recommended: '删除', deadline: iso(60 * S), defaultAction: 'none' }))
    await handleControlPost(fx.db, { action: 'decide', id: 'c-legacy-no-meta', answer: 'A', decidedBy: 'owner', confirmed: true }, sendJson, sendError)
    assert.equal(httpStatus, 409)
    assert.equal(payload.code, 'DECISION_STALE')
    assert.equal(plane.getDecision('c-legacy-no-meta').status, 'pending')
    await handleControlPost(fx.db, { action: 'expire-decisions', now: iso(999 * M) }, sendJson, sendError)
    assert.equal(httpStatus, 200)
    assert.deepEqual(payload.changed, [], 'HTTP 到期扫描只认服务器时钟')
    assert.equal(plane.getDecision('c-invalid').status, 'pending')
  } finally { fx.cleanup() }
})

test('不可逆/高影响超时绝不自动通过；低风险默认动作须显式授权且来源为 policy-default 不算人工批准', async () => {
  const fx = newDb('p-irrev')
  try {
    controlled(fx.db)
    const plane = controlPlaneFor(fx.db)
    // makeDecision 层直接禁止高影响 + proceed-recommended。
    assert.throws(() => makeDecision({ projectId: fx.db.projectId, kind: 'irreversible', irreversible: true, question: '发布到生产？', options: ['A', 'B'], recommended: 'A', deadline: iso(60 * S), defaultAction: 'proceed-recommended' }), (error) => error.code === 'INVALID')
    assert.equal(isHighImpactDecision({ kind: 'scope-change', question: '扩大范围？' }), true)
    assert.equal(isHighImpactDecision({ kind: 'product-behavior', question: '是否调整验收标准？' }), true)
    assert.equal(isHighImpactDecision({ kind: 'production', question: '发布到生产？' }), true)
    // 存量/旁路写入的高影响记录仍带 proceed-recommended：到期必须安全降级为 expired。
    plane.repos.decisions.save({ id: 'hi-legacy', projectId: fx.db.projectId, kind: 'irreversible', question: '发布到生产？', irreversible: true, status: 'pending', deadline: iso(60 * S), defaultAction: 'proceed-recommended', recommended: 'A', options: ['A', 'B'], createdAt: T0 })
    plane.repos.decisions.save(makeDecision({ id: 'hi-none', projectId: fx.db.projectId, kind: 'production', question: '发布到生产？', irreversible: true, options: ['A', 'B'], recommended: 'A', deadline: iso(60 * S), defaultAction: 'none' }))
    plane.repos.decisions.save(makeDecision({ id: 'low-unauth', projectId: fx.db.projectId, kind: 'risk', question: '采用甲还是乙？', options: ['甲', '乙'], recommended: 'A', deadline: iso(30 * S), defaultAction: 'proceed-recommended' }))
    plane.repos.decisions.save(makeDecision({ id: 'low-auth', projectId: fx.db.projectId, kind: 'risk', question: '采用丙还是丁？', options: ['丙', '丁'], recommended: 'A', deadline: iso(30 * S), defaultAction: 'proceed-recommended', defaultAuthorization: { by: 'owner', source: 'panel', at: T0, reason: '低风险显式授权' } }))

    const changed = plane.expireDecisions(iso(60 * S))
    assert.deepEqual(changed.map((d) => d.id).sort(), ['hi-legacy', 'hi-none', 'low-auth', 'low-unauth'], '扫描覆盖全部到期项；两个低风险先于两个高影响')
    assert.equal(changed[0].deadline, iso(30 * S), '较早截止的低风险项先处理')
    assert.equal(changed[3].deadline, iso(60 * S), '较晚截止的高影响项后排且不自动通过')
    const byId = new Map(plane.listDecisions().map((d) => [d.id, d]))
    assert.equal(byId.get('hi-legacy').status, 'expired', '不可逆高影响绝不因超时变 decided')
    assert.equal(byId.get('hi-legacy').defaultApplied, false)
    assert.equal(byId.get('hi-legacy').defaultBlocked, 'high-impact')
    assert.equal(byId.get('hi-legacy').answer, undefined)
    assert.equal(byId.get('hi-legacy').humanApproved, false)
    assert.equal(byId.get('hi-none').status, 'expired')
    assert.equal(byId.get('low-unauth').status, 'expired', '低风险无显式授权也不自动采用')
    assert.equal(byId.get('low-unauth').defaultBlocked, 'authorization-required')
    assert.equal(byId.get('low-auth').status, 'decided')
    assert.equal(byId.get('low-auth').answer, 'A')
    assert.equal(byId.get('low-auth').decidedBy, 'deadline-default')
    assert.equal(byId.get('low-auth').approvalSource, 'policy-default')
    assert.equal(byId.get('low-auth').humanApproved, false, '策略默认动作不得标成人工批准')
    assert.equal(byId.get('low-auth').defaultApplied, true)
    assert.equal(fx.db.listEvents({ kinds: ['control/decision'], limit: 20 }).length, 0, '到期采用默认值不是人工决策事件')
    assert.equal(fx.db.listEvents({ kinds: ['control/decision-expired'], limit: 20 }).length, 4)
    // 主账本同规则：不可逆/范围措辞的高影响决策不得配置 defaultOption；低风险未授权到期只过期。
    assert.throws(() => store.createDecision(fx.db, { title: '扩大范围', question: '是否把范围扩大到 B 项目？', options: ['是', '否'], defaultOption: 'A', deadline: iso(60 * S) }), (error) => error.code === 'INVALID')
    const mainLow = store.createDecision(fx.db, { title: '按钮用色', question: '用蓝色还是绿色？', options: ['蓝色', '绿色'], recommended: '蓝色', defaultOption: 'A', deadline: iso(30 * S) })
    assert.equal(mainLow.defaultAuthorization, null)
    assert.equal(expireDecision(mainLow, iso(30 * S)).status, 'expired')
    assert.equal(expireDecision(mainLow, iso(30 * S)).defaultBlocked, 'authorization-required')
  } finally { fx.cleanup() }
})

test('扫描与答复顺序互换结果相同：到期事件只一条；扫描按截止时间稳定升序，未到期/无期限不动', async () => {
  async function runOrder(scanFirst) {
    const fx = newDb('p-order')
    try {
      const tc = controlled(fx.db)
      const plane = saveControl(fx.db, { id: 'd-order', kind: 'risk', question: '选择方案甲还是乙？', options: ['甲', '乙'], recommended: '甲', deadline: iso(60 * S), defaultAction: 'none' })
      tc.at(iso(60 * S))
      let expiredChanged = 0
      let decideCode = null
      if (scanFirst) {
        expiredChanged = plane.expireDecisions(iso(60 * S)).length
        try { plane.decideDecision({ id: 'd-order', answer: 'A' }) } catch (error) { decideCode = error.code }
      } else {
        try { plane.decideDecision({ id: 'd-order', answer: 'A' }) } catch (error) { decideCode = error.code }
        expiredChanged = plane.expireDecisions(iso(60 * S)).length
      }
      const d = plane.getDecision('d-order')
      const expiredEvents = fx.db.listEvents({ kinds: ['control/decision-expired'], limit: 20 }).filter((e) => e.subjectId === 'd-order')
      const decisionEvents = fx.db.listEvents({ kinds: ['control/decision'], limit: 20 })
      return { status: d.status, revision: d.revision, expiredChanged, decideCode, expiredEvents: expiredEvents.length, decisionEvents: decisionEvents.length }
    } finally { fx.cleanup() }
  }
  const scanFirst = await runOrder(true)
  const answerFirst = await runOrder(false)
  assert.deepEqual(scanFirst, { status: 'expired', revision: 1, expiredChanged: 1, decideCode: 'DECISION_EXPIRED', expiredEvents: 1, decisionEvents: 0 })
  const persistent = ({ expiredChanged, ...rest }) => rest
  assert.deepEqual(persistent(answerFirst), persistent(scanFirst), '先答复还是先扫描必须得到同一持久结果与同一数量的事件')
  assert.equal(answerFirst.expiredChanged, 0, '答复路径已先持久化过期，随后扫描不得重复改写')

  const fx = newDb('p-scan')
  try {
    setDecisionClock(fx.db, () => iso(500 * S))
    const plane = controlPlaneFor(fx.db)
    for (const d of [
      { id: 'z-late', deadline: iso(120 * S), question: '晚截止？' },
      { id: 'no-deadline', deadline: null, question: '无期限？' },
      { id: 'a-mid', deadline: iso(90 * S), question: '中截止？' },
      { id: 'm-early', deadline: iso(60 * S), question: '早截止？' },
    ]) {
      if (d.deadline === null) plane.repos.decisions.save({ id: d.id, projectId: fx.db.projectId, kind: 'risk', question: d.question, status: 'pending', defaultAction: 'none', options: [] })
      else plane.repos.decisions.save(makeDecision({ id: d.id, projectId: fx.db.projectId, kind: 'risk', question: d.question, options: ['A'], recommended: 'A', deadline: d.deadline, defaultAction: 'none' }))
    }
    const changed = plane.expireDecisions()
    assert.deepEqual(changed.map((d) => d.id), ['m-early', 'a-mid', 'z-late'], '按截止时间升序扫描，无期限排在最后且不动')
    const eventOrder = fx.db.listEvents({ kinds: ['control/decision-expired'], limit: 20 }).map((e) => e.subjectId).reverse()
    assert.deepEqual(eventOrder, ['m-early', 'a-mid', 'z-late'], '到期事件顺序与稳定扫描顺序一致')
    assert.equal(plane.getDecision('no-deadline').status, 'pending')
    assert.equal(plane.expireDecisions().length, 0)
    assert.equal(fx.db.listEvents({ kinds: ['control/decision-expired'], limit: 20 }).length, 3)
  } finally { fx.cleanup() }
})

test('双连接竞争：control_decisions 与 decisions 各最多一个赢家、只写一条有效事件；expectedRevision 过期者明确冲突', async () => {
  const fx = newDb('p-race')
  try {
    setDecisionClock(fx.db, () => T0)
    const plane1 = controlPlaneFor(fx.db)
    plane1.repos.decisions.save(makeDecision({ id: 'race-control', projectId: fx.projectId, kind: 'risk', question: '采用甲还是乙？', options: ['甲', '乙'], recommended: '甲', deadline: iso(60 * S), defaultAction: 'none' }))
    const db2 = fx.reopen()
    setDecisionClock(db2, () => T0)
    const plane2 = controlPlaneFor(db2)
    // 两个独立 SQLite 连接都看到同一 pending 版本 revision=0（legacy 决策首次进入策略账本）。
    assert.equal(plane1.getDecision('race-control').revision, 0)
    assert.equal(plane2.getDecision('race-control').revision, 0)
    const win1 = plane1.decideDecision({ id: 'race-control', answer: 'A', decidedBy: 'window-1', expectedRevision: 0 })
    assert.equal(win1.status, 'decided')
    assert.equal(win1.revision, 1)
    const lose = await expectCode(() => plane2.decideDecision({ id: 'race-control', answer: 'B', decidedBy: 'window-2', expectedRevision: 0 }), 'CONFLICT', '第二窗口旧 revision')
    assert.equal(lose.details.reason, 'REVISION_CONFLICT')
    assert.equal(plane2.getDecision('race-control').answer, 'A', '赢家答案不被覆盖')
    const controlEvents = fx.db.listEvents({ kinds: ['control/decision'], limit: 20 }).filter((e) => e.subjectId === 'race-control')
    assert.equal(controlEvents.length, 1, '只赢家写一条有效事件')
    assert.equal(controlEvents[0].payload.decidedBy, 'window-1')
    assert.equal(fx.db.listEvents({ kinds: ['control/decision-expired'], limit: 20 }).length, 0)

    // 主账本：db1 创建（revision=1）；db2 先批准；db1 第二窗口再裁决必须冲突且不写第二条 resolve 事件。
    const main = store.createDecision(fx.db, { title: '低风险取舍', question: '卡片用横排还是竖排？', options: ['横排', '竖排'], recommended: '横排', deadline: iso(60 * S) })
    assert.equal(store.getDecision(db2, main.id).revision, 1)
    const mainWin = store.resolveDecision(db2, { id: main.id, status: 'approved', decidedBy: 'window-2', answer: 'A', expectedRevision: 1 })
    assert.equal(mainWin.status, 'approved')
    assert.equal(mainWin.revision, 2)
    const mainLose = await expectCode(() => project.resolveDecisionAction({}, fx.db, { id: main.id, status: 'rejected', decidedBy: 'window-1', expectedRevision: 1 }, { root: fx.root }), 'CONFLICT', '主账本第二窗口')
    assert.equal(mainLose.status, 409)
    assert.equal(store.getDecision(fx.db, main.id).status, 'approved', '赢家结果保留')
    assert.equal(store.getDecision(fx.db, main.id).decidedBy, 'window-2')
    assert.equal(fx.db.listEvents({ kinds: ['decision/resolve'], limit: 20 }).filter((e) => e.subjectId === main.id).length, 1, '主账本竞争只一条 resolve 事件')
    assert.equal(fx.db.listEvents({ kinds: ['decision/expired'], limit: 20 }).filter((e) => e.subjectId === main.id).length, 0)
  } finally { fx.cleanup() }
})

test('T08 控制面正常建单入口：服务端签发期限与范围；客户端不能伪造项目/状态/时间；非法请求零写入', async () => {
  const fx = newDb('p-create')
  try {
    const tc = controlled(fx.db)
    const beforeRev = fx.db.revision()
    let httpStatus = 0; let payload = null
    const sendJson = (s, p) => { httpStatus = s; payload = p }
    const sendError = (e) => { httpStatus = e.status || 400; payload = e }
    // HTTP 正常建单：无期限由服务端签发，客户端夹带 projectId/status/createdAt 不生效。
    await handleControlPost(fx.db, { action: 'create-decision', kind: 'risk', question: '按钮用圆角还是直角？', options: ['圆角', '直角'], recommended: '圆角', projectId: 'other-project', status: 'decided', createdAt: '1999-01-01T00:00:00Z' }, sendJson, sendError)
    assert.equal(httpStatus, 200, JSON.stringify(payload))
    assert.equal(payload.decision.projectId, 'p-create')
    assert.equal(payload.decision.status, 'pending')
    assert.equal(payload.decision.createdAt, T0)
    assert.equal(payload.decision.deadline, iso(24 * 60 * M))
    assert.equal(payload.decision.revision, 1)
    assert.equal(payload.decision.policyVersion, 'adr15-d1')
    // 非法时间在写前拒绝，事件/决策数量都不变。
    const count = () => Number(fx.db.db.prepare('SELECT COUNT(*) c FROM control_decisions').get().c)
    const n = count(); const rev = fx.db.revision()
    await handleControlPost(fx.db, { action: 'create-decision', kind: 'risk', question: '何时？', options: ['A'], deadline: '2026-02-30T10:00:00Z' }, sendJson, sendError)
    assert.equal(httpStatus, 400)
    assert.equal(count(), n)
    assert.equal(fx.db.revision(), rev)
    // 新入口生成的不可逆事项：确认前拒绝、确认后恰好一条有效事件并可追踪原决定。
    tc.at(iso(10 * S))
    const hi = await handleControlPost(fx.db, { action: 'create-decision', kind: 'production', question: '是否发布到生产？', options: ['批准', '拒绝'], irreversible: true, deadline: iso(60 * S), constraints: 'x' }, sendJson, sendError).then(() => payload)
    assert.equal(httpStatus, 200); assert.equal(hi.decision.kind, 'production'); assert.equal(hi.decision.highImpact, true)
    await handleControlPost(fx.db, { action: 'decide', id: hi.decision.id, answer: 'A' }, sendJson, sendError)
    assert.equal(httpStatus, 409); assert.equal(payload.code, 'CONFIRM_REQUIRED')
    await handleControlPost(fx.db, { action: 'decide', id: hi.decision.id, answer: 'A', confirmed: true, expectedRevision: 1 }, sendJson, sendError)
    assert.equal(httpStatus, 200); assert.equal(payload.decision.status, 'decided'); assert.equal(payload.decision.answer, 'A')
    assert.equal(fx.db.listEvents({ kinds: ['control/decision-created'], limit: 20 }).filter((e) => e.subjectId === hi.decision.id).length, 1)
    assert.equal(fx.db.listEvents({ kinds: ['control/decision'], limit: 20 }).filter((e) => e.subjectId === hi.decision.id).length, 1)
    assert.ok(beforeRev >= 0)
  } finally { fx.cleanup() }
})

test('T35 反向：别切片的已签名命令证据不能替本次门禁背书；拒绝后零 approval/decision', async () => {
  const fx = newDb('p-cross-slice')
  try {
    controlled(fx.db)
    const { slice, doc } = seedGateInputs(fx.db)
    const { deps, actor, exec } = toolEnv(fx.db, fx.root)
    const other = store.createSlice(fx.db, { key: 'other-slice', title: '另一无关切片' })
    const authority = authorityForDb(fx.db)
    const token = 'adr15-cross-slice-collector-token-0123456789'
    authority.registerCollectorToken('adr15-cross-slice', token)
    const foreign = authority.issueCollectorEvidence('adr15-cross-slice', token, {
      id: 'ev-foreign-slice', type: 'test', sourceSystem: 'collector:adr15-cross-slice', kind: 'command', command: 'node --test', exitCode: 0,
      sliceId: other.id, commitSha: 'f'.repeat(40), standardVersion: 'std-for-other', environmentFingerprint: 'another-machine', criterionIds: ['UNRELATED'], resultSummary: '别切片绿灯',
    })
    appendEvidence(fx.db, foreign)
    const beforeApprovals = fx.db.db.prepare('SELECT COUNT(*) n FROM approvals').get().n
    const beforeDecisions = fx.db.db.prepare('SELECT COUNT(*) n FROM decisions').get().n
    await assert.rejects(gateSubmit.execute({ gate: 'G1', docIds: [doc.id], evidenceIds: [foreign.id], summary: '试图借用别切片证据' }, exec, actor, deps), (error) => error && error.code === 'UNTRUSTED_EVIDENCE' && /切片不匹配/.test(error.message))
    assert.equal(fx.db.db.prepare('SELECT COUNT(*) n FROM approvals').get().n, beforeApprovals, '拒绝不得建 approval')
    assert.equal(fx.db.db.prepare('SELECT COUNT(*) n FROM decisions').get().n, beforeDecisions, '拒绝不得建 decision')
    assert.equal(store.getSlice(fx.db, slice.id).status, 'open')
  } finally { fx.cleanup() }
})

test('主账本低风险默认授权：非法/自签/过期授权写前拒绝零写入；now==deadline 答复先提交过期再抛 DECISION_EXPIRED', async () => {
  const fx = newDb('p-legacy-more')
  try {
    const tc = controlled(fx.db)
    // 非法 defaultAuthorization（时间非法 / 授权晚于截止 / 自签 / 缺来源）在创建时写前拒绝。
    const before = fx.db.revision()
    const count = () => Number(fx.db.db.prepare('SELECT COUNT(*) AS c FROM decisions').get().c)
    const countBefore = count()
    for (const auth of [
      { by: 'owner', source: 'panel', at: 'not-a-time' },
      { by: 'owner', source: 'panel', at: iso(120 * S) },
      { by: 'deadline-default', source: 'panel', at: T0 },
      { by: 'owner', source: '', at: T0 },
    ]) {
      assert.throws(() => store.createDecision(fx.db, { title: '低风险', question: '甲还是乙？', options: ['甲', '乙'], defaultOption: 'A', defaultAuthorization: auth, deadline: iso(60 * S) }), (error) => error.code === 'INVALID', '非法授权必须拒绝：' + JSON.stringify(auth))
    }
    assert.equal(count(), countBefore, '非法授权零决策写入')
    assert.equal(fx.db.revision(), before, '非法授权零事件写入')

    // 低风险主账本决策：到期不走人工批准，过期已持久化且 humanApproved=false；重复答复不多写事件。
    const d = store.createDecision(fx.db, { title: '低风险', question: '用甲还是乙配色？', options: ['甲', '乙'], recommended: '甲', defaultOption: 'A', deadline: iso(60 * S) })
    tc.at(iso(60 * S))
    const first = await expectCode(project.resolveDecisionAction({}, fx.db, { id: d.id, status: 'approved', decidedBy: 'owner' }, { root: fx.root }), 'DECISION_EXPIRED', '恰好截止')
    assert.equal(first.details.expired, true)
    assert.equal(first.details.defaultApplied, false)
    const stored = store.getDecision(fx.db, d.id)
    assert.equal(stored.status, 'expired')
    assert.equal(stored.humanApproved, false)
    assert.equal(stored.revision, 2)
    assert.equal(fx.db.listEvents({ kinds: ['decision/expired'], limit: 20 }).filter((e) => e.subjectId === d.id).length, 1)
    assert.equal(fx.db.listEvents({ kinds: ['decision/resolve'], limit: 20 }).filter((e) => e.subjectId === d.id).length, 0)
    const revAfter = fx.db.revision()
    await expectCode(project.resolveDecisionAction({}, fx.db, { id: d.id, status: 'rejected', decidedBy: 'owner' }, { root: fx.root }), 'DECISION_EXPIRED', '过期后驳回')
    assert.equal(fx.db.revision(), revAfter, '过期后再次答复零写入')
  } finally { fx.cleanup() }
})
