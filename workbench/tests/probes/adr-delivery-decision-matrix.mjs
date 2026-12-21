#!/usr/bin/env node
// T08 P-D 决策入口/期限/持久层探针（只读生产实现；只写本探针 .artifacts 下的隔离临时项目）。
//
// 覆盖：
//   A. 主账本 decisions/approvals：decision_create（工具）→ 服务端期限；gate_submit（工具）→ pending approval；
//      HTTP /project-workbench/api/decision 与 action-card 的 act() → 最终状态/阶段/导出动作；
//      到期在 HTTP 入口前/等于/后（服务端时钟注入），以及非法期限、超窗、默认值高影响拒绝。
//   B. 控制面 control_decisions：对账异常建单（reconcile → state-contradiction）；裁决守卫；到期扫描；
//      以及在只有仓储 save 路径时显式构造的 control_decision 样本（单独标注，不伪装成正常入口）。
//
// 用法：node workbench/tests/probes/adr-delivery-decision-matrix.mjs --out <result.json>
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = resolve(HERE, '..', '..', '..')
const ARGS = process.argv.slice(2)
const outIndex = ARGS.indexOf('--out')
const OUT = outIndex >= 0 ? resolve(ARGS[outIndex + 1]) : undefined
const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.random().toString(16).slice(2, 8)
const BASE = join(HERE, '.artifacts', 'adr-delivery-probe', 'decision-run-' + runId)
const HOME = join(BASE, 'home')
const TMP = join(BASE, 'tmp')
for (const d of [HOME, TMP]) mkdirSync(d, { recursive: true })
// 隔离：控制面/外部配置若读取 HOME/DSH_HOME，绝不指向个人 ~/.dsh。
process.env.DSH_HOME = HOME
process.env.HOME = TMP
process.env.USERPROFILE = TMP
process.env.TEMP = TMP
process.env.TMP = TMP
process.env.DSH_TELEMETRY_DISABLED = '1'

const T0 = '2026-12-20T00:00:00.000Z'
const T0_MS = Date.parse(T0)
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

const sha256 = (v) => createHash('sha256').update(String(v)).digest('hex')
const preview = (value, max = 240) => {
  const s = typeof value === 'string' ? value : JSON.stringify(value)
  return s && s.length > max ? s.slice(0, max) + '…' : s
}
const parseJsonSafe = (s, fallback) => { try { return JSON.parse(s) } catch { return fallback } }

// 这些模块必须在设置隔离环境变量之后动态 import。
const mods = {}
for (const [key, rel] of Object.entries({
  db: '../../host/db.js', store: '../../host/store.js', leases: '../../host/leases.js', docs: '../../host/docs.js',
  registry: '../../host/registry.js', bus: '../../host/bus.js', http: '../../host/http.js',
  toolsIndex: '../../host/tools/index.js', cards: '../../host/cards.js', project: '../../host/project.js',
  controlPlane: '../../host/control-plane.js', controlHttp: '../../host/control-http.js', policy: '../../host/decision-policy.js',
  domainDecision: '../../domain/decision.js',
})) mods[key] = await import(new URL(rel, import.meta.url).href)

const result = {
  probe: 'adr-delivery-decision-matrix',
  schema: 'adr-delivery-decision-matrix.v1',
  startedAt: new Date().toISOString(),
  fixedClock: T0,
  isolation: { base: BASE, home: HOME, note: '合成临时项目；未访问个人 ~/.dsh；未改生产源码' },
  sourceHashes: {},
  scenarios: {},
  limitations: [],
}

const POLICY_FILES = [
  'workbench/host/store.js', 'workbench/domain/decision.js', 'workbench/host/decision-policy.js',
  'workbench/host/project.js', 'workbench/host/tools/pm-tools.js', 'workbench/host/control-plane.js',
  'workbench/host/control-http.js', 'workbench/host/control-hooks.js', 'workbench/host/cards.js', 'workbench/host/http.js',
]
for (const rel of POLICY_FILES) {
  try { result.sourceHashes[rel] = sha256(readFileSync(join(ROOT_DIR, rel))).slice(0, 16) } catch { result.sourceHashes[rel] = null }
}

// ---------------------------------------------------------------------------
// 统一夹具：真实 registry + 真实 ProjectDb + 真实工具/卡片/HTTP 注册
// ---------------------------------------------------------------------------
function makeReq({ method = 'GET', url = '/', headers = {} } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  return req
}
function makeRes() {
  const res = new EventEmitter()
  res.statusCode = 200
  res.headers = {}
  res.chunks = []
  res.writableEnded = false
  res.headersSent = false
  res.setHeader = (key, value) => { res.headers[String(key).toLowerCase()] = value; res.headersSent = true }
  res.flushHeaders = () => {}
  res.write = (chunk) => { res.chunks.push(String(chunk)); return true }
  res.end = (body) => { if (body !== undefined) res.chunks.push(String(body)); res.writableEnded = true; res.headersSent = true; res.emit('close') }
  res.text = () => res.chunks.join('')
  res.json = () => { const t = res.text(); return t ? JSON.parse(t) : undefined }
  return res
}
const ADMITTED_PEER = { principal: { kind: 'owner' } }

const fixtures = []
function createFixture(label) {
  const root = mkdtempSync(join(BASE, 'case-' + label + '-'))
  const workspaces = [{ id: 'ws-' + label, path: root, title: '合成项目-' + label, sessionIds: [] }]
  const listeners = {}
  const regs = new Map()
  const services = {}
  const cards = []
  let cardKind
  const effects = []
  const agents = new Map()
  const ctx = {
    workspaceRegistry: { list: () => workspaces },
    webServer: { register: () => () => {} },
    get: (n) => (services[n] !== undefined ? services[n] : ctx[n]),
    tools: { register: (def) => { regs.set(def.name, def); return () => { regs.delete(def.name) } } },
    on: (name, fn) => { (listeners[name] ||= []).push(fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') effects.push(d); return typeof d === 'function' ? d : () => {} },
    inject: (deps, cb) => { if (Array.isArray(deps) && deps.includes('actionCards')) cb(ctx) },
    agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
    subagents: { startActivation: async () => ({ childId: 'probe-child', result: Promise.resolve({ output: 'ok' }), dispose: async () => {} }), sendMessage: async () => 'probe-message' },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    connection: undefined,
    actionCards: { register: (kind) => { cardKind = kind }, record: (agent, record) => { cards.push({ agentId: agent && agent.session && agent.session.id, record }) } },
  }
  const registry = mods.registry.createRegistry(ctx)
  const db = registry.ensure('ws-' + label, { name: '合成项目-' + label })
  const bus = mods.bus.createBus()
  mods.toolsIndex.registerTools(ctx, registry, bus)
  mods.cards.registerActionCards(ctx, registry, bus)
  const api = mods.http.createApi(ctx, registry, bus)
  let nowMs = T0_MS
  mods.policy.setDecisionClock(db, () => new Date(nowMs))
  function setNow(ms) { nowMs = ms; mods.policy.setDecisionClock(db, () => new Date(nowMs)) }
  async function callTool(name, args, agent) {
    const def = regs.get(name)
    if (!def) throw new Error('tool not registered: ' + name + '; got ' + [...regs.keys()].join(','))
    return def.execute(args, { agent, signal: new AbortController().signal })
  }
  async function apiCall(method, route, body) {
    const req = makeReq({ method, url: mods.http.API_PREFIX + route, headers: { 'content-type': 'application/json' } })
    const res = makeRes()
    const pending = api.handler(req, res, ADMITTED_PEER)
    if (body !== undefined) setImmediate(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') })
    await pending
    return { status: res.statusCode, body: typeof res.json === 'function' ? res.json() : res.text() }
  }
  const fixture = { label, root, ctx, registry, db, bus, api, cards, getCardKind: () => cardKind, regs, listeners, callTool, apiCall, setNow, now: () => nowMs }
  fixtures.push(fixture)
  return fixture
}

function makeActors(fx, who) {
  const pmRow = mods.store.createSession(fx.db, { kind: 'pm', dshSessionId: 'dsh-pm-' + who, provider: 'localfake', model: 'fake-1' })
  const slice = mods.store.createSlice(fx.db, { key: 'slice-' + who + '-' + Math.random().toString(36).slice(2, 7), title: '合成切片', type: 'workitem' })
  const taskRow = mods.store.createSession(fx.db, { name: '码农-' + slice.key + '-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-task-' + who, provider: 'localfake', model: 'fake-1' })
  mods.leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: taskRow.id, reason: 'probe' })
  const pmAgent = { session: { id: pmRow.dshSessionId, header: { cwd: fx.root, agentPreset: 'project-office' } } }
  const taskAgent = { session: { id: taskRow.dshSessionId, header: { cwd: fx.root, agentPreset: 'project-task' } } }
  return { pmRow, slice, taskRow, pmAgent, taskAgent }
}

function dumpState(db) {
  const decisions = db.db.prepare('SELECT * FROM decisions WHERE project_id = ? ORDER BY created_at, id').all(db.projectId).map((r) => ({
    ...r, options: parseJsonSafe(r.options_json, []), irreversible: Boolean(r.irreversible),
  }))
  const approvals = db.db.prepare('SELECT * FROM approvals WHERE project_id = ? ORDER BY rowid').all(db.projectId).map((r) => ({
    ...r, evidenceIds: parseJsonSafe(r.evidence_ids_json, []), snapshot: parseJsonSafe(r.snapshot_json, {}),
  }))
  const controlDecisions = db.db.prepare('SELECT * FROM control_decisions WHERE project_id = ? ORDER BY created_at, id').all(db.projectId).map((r) => ({
    ...r, data: parseJsonSafe(r.data_json, {}),
  }))
  const meta = db.db.prepare("SELECT key, value FROM project_meta WHERE key LIKE 'decision.meta.v1.%' ORDER BY key").all().map((r) => ({ key: r.key, value: parseJsonSafe(r.value, r.value) }))
  const stages = db.db.prepare('SELECT key, name, status, gate, position FROM stages WHERE project_id = ? ORDER BY position').all(db.projectId)
  const events = db.db.prepare('SELECT seq, kind, at, subject_type, subject_id, actor_session, payload_json FROM events WHERE project_id = ? ORDER BY seq').all(db.projectId).map((r) => ({
    seq: r.seq, kind: r.kind, at: r.at, subjectType: r.subject_type, subjectId: r.subject_id, actorSession: r.actor_session, payload: parseJsonSafe(r.payload_json, {}),
  }))
  return { decisions, approvals, controlDecisions, meta, stages, events }
}
function briefState(db) {
  const s = dumpState(db)
  return {
    counts: { decisions: s.decisions.length, approvals: s.approvals.length, controlDecisions: s.controlDecisions.length, events: s.events.length, meta: s.meta.length },
    decisions: s.decisions.map((d) => ({ id: d.id, kind: d.kind, title: d.title, status: d.status, irreversible: d.irreversible, deadline: d.deadline, default_option: d.default_option, decided_by: d.decided_by, answer: d.answer, decided_at: d.decided_at })),
    approvals: s.approvals.map((a) => ({ id: a.id, gate: a.gate, status: a.status, decision_id: a.decision_id, epoch: a.epoch, approved_by: a.approved_by, approved_at: a.approved_at, evidenceIds: a.evidenceIds, snapshotKeys: Object.keys(a.snapshot || {}) })),
    controlDecisions: s.controlDecisions.map((d) => ({ id: d.id, kind: d.kind, status: d.status, created_at: d.created_at, decided_at: d.decided_at, data: { deadline: d.data.deadline ?? null, kind: d.data.kind, defaultAction: d.data.defaultAction, answer: d.data.answer, decidedBy: d.data.decidedBy, revision: d.data.revision ?? null, approvalSource: d.data.approvalSource ?? null } })),
    meta: s.meta.map((m) => ({ key: m.key, revision: m.value && m.value.revision, policyVersion: m.value && m.value.policyVersion, ledger: m.value && m.value.ledger, deadline: m.value && m.value.deadline, bindingHighImpact: m.value && m.value.binding && m.value.binding.highImpact, approval: m.value && m.value.approval, lastTransition: m.value && m.value.lastTransition })),
    stages: s.stages.map((x) => ({ key: x.key, status: x.status, gate: x.gate })),
    eventKinds: s.events.map((e) => e.kind),
  }
}
async function attempt(fn) {
  try { return { ok: true, value: await fn() } } catch (error) {
    return { ok: false, code: error && error.code, status: error && error.status, message: String(error && error.message ? error.message : error), details: error && error.details ? preview(error.details, 260) : undefined }
  }
}

try {
  // ======================= A. 主账本：工具建单 + 期限策略 =======================
  const fx = createFixture('main')
  const actors = makeActors(fx, 'main')
  const policy = mods.policy.getDecisionPolicy(fx.db)
  const toolCreate = {}

  // A1 缺省期限 → 服务端按策略签发（低风险应 T0+answerTtlMs=24h）
  const rLow = await fx.callTool('decision_create', { title: '选择配色', question: '主色选蓝色还是绿色？', options: ['蓝色', '绿色'], recommended: '蓝色', consequences: '仅影响展示，不影响数据', irreversible: false, sliceId: actors.slice.id }, actors.pmAgent)
  const low = rLow.decision
  toolCreate.missingDeadlineLowRisk = { returnedDeadline: low.deadline, revision: low.revision, policyVersion: low.policyVersion, highImpact: low.highImpact, deadlineExpected: new Date(T0_MS + policy.answerTtlMs).toISOString() }

  // A2 显式合法期限（带时区） → 规范化为 UTC；在 30d 窗口内
  const rExplicit = await fx.callTool('decision_create', { title: '选择饮品', question: '茶还是咖啡？', options: ['茶', '咖啡'], recommended: '茶', consequences: '只影响休息区', irreversible: false, deadline: '2026-12-20T12:00:00+08:00' }, actors.pmAgent)
  toolCreate.explicitDeadline = { returnedDeadline: rExplicit.decision.deadline, input: '2026-12-20T12:00:00+08:00', expected: '2026-12-20T04:00:00.000Z' }

  // A3 非法期限 / 过去 / 超窗 / 高影响带默认值 → 必须拒绝且零写入
  const beforeRejects = briefState(fx.db)
  const rejects = {}
  rejects.invalid = await attempt(() => fx.callTool('decision_create', { title: '非法期限样本', question: '是否改配色？', options: ['是', '否'], deadline: 'tomorrow' }, actors.pmAgent))
  rejects.unparseableDate = await attempt(() => fx.callTool('decision_create', { title: '非法日期样本', question: '是否改配色？', options: ['是', '否'], deadline: '2026-02-30T00:00:00Z' }, actors.pmAgent))
  rejects.noTimezone = await attempt(() => fx.callTool('decision_create', { title: '无时区样本', question: '是否改配色？', options: ['是', '否'], deadline: '2026-12-21T10:00:00' }, actors.pmAgent))
  rejects.past = await attempt(() => fx.callTool('decision_create', { title: '过去期限样本', question: '是否改配色？', options: ['是', '否'], deadline: T0 }, actors.pmAgent))
  rejects.tooFar = await attempt(() => fx.callTool('decision_create', { title: '超窗样本', question: '是否改配色？', options: ['是', '否'], deadline: new Date(T0_MS + policy.maxAnswerWindowMs + 1000).toISOString() }, actors.pmAgent))
  rejects.highImpactDefault = await attempt(() => fx.callTool('decision_create', { title: '是否发布新版本', question: '现在发布吗？', options: ['发布', '暂缓'], recommended: '发布', irreversible: true, defaultOption: '发布' }, actors.pmAgent))
  rejects.textHighImpactDefault = await attempt(() => fx.callTool('decision_create', { title: '配色文案里带发布字样', question: '要不要发布此文案？', options: ['发布', '暂缓'], recommended: '暂缓', irreversible: false, defaultOption: '暂缓' }, actors.pmAgent))
  const afterRejects = briefState(fx.db)
  result.scenarios.A_main_tool_create_and_deadline = {
    policy,
    toolCreate,
    rejects: Object.fromEntries(Object.entries(rejects).map(([k, v]) => [k, { ok: v.ok, code: v.code, message: preview(v.message, 220), details: v.details }])),
    zeroWriteOnRejectedCreates: { beforeCounts: beforeRejects.counts, afterCounts: afterRejects.counts },
    afterCreateState: briefState(fx.db),
  }

  // A4 工具可见性：PM 可调用 decision_create/gate_submit；task 被 tools/pre-execute 拒绝
  {
    const guards = fx.listeners['tools/pre-execute'] || []
    const decide = async (name, agent) => {
      let i = 0
      let denied
      const step = async () => {
        if (i >= guards.length) return undefined
        const h = guards[i++]
        let advanced = false
        const out = await h({ name, agent }, () => { advanced = true; return step() })
        if (out !== undefined && out !== null) return out
        return advanced ? undefined : undefined
      }
      denied = await step()
      return denied
    }
    result.scenarios.A_tool_visibility = {
      pm_decision_create: preview(await decide('decision_create', actors.pmAgent), 160),
      pm_gate_submit: preview(await decide('gate_submit', actors.pmAgent), 160),
      task_decision_create: preview(await decide('decision_create', actors.taskAgent), 160),
      task_gate_submit: preview(await decide('gate_submit', actors.taskAgent), 160),
    }
  }

  // A5 普通决策：HTTP /decision 在截止前批准；检查 decisions/meta/events；approvals/control_decisions 不增
  const approveHttp = await fx.apiCall('POST', '/decision', { root: fx.root, id: low.id, status: 'approved', answer: 'A', decidedBy: 'probe-human', rationale: '合成正常批准' })
  toolCreate.httpApprovedLow = { status: approveHttp.status, ok: approveHttp.body && approveHttp.body.ok, code: approveHttp.body && approveHttp.body.code, returnedDecision: approveHttp.body && approveHttp.body.decision ? { id: approveHttp.body.decision.id, status: approveHttp.body.decision.status, answer: approveHttp.body.decision.answer, revision: approveHttp.body.decision.revision, approvalValidUntil: approveHttp.body.decision.approvalValidUntil, approvalSource: approveHttp.body.decision.approvalSource, humanApproved: approveHttp.body.decision.humanApproved } : null }
  const afterHttpApprove = briefState(fx.db)

  // A6 边界：deadline-1ms 仍可批准；now >= deadline 先持久化过期再 409 DECISION_EXPIRED；重复裁决不再写事件
  const decBefore = (await fx.callTool('decision_create', { title: '边界前样本', question: '茶还是咖啡？', options: ['茶', '咖啡'], deadline: new Date(T0_MS + HOUR).toISOString() }, actors.pmAgent)).decision
  const decEqual = (await fx.callTool('decision_create', { title: '边界等于样本', question: '茶还是咖啡？', options: ['茶', '咖啡'], deadline: new Date(T0_MS + HOUR).toISOString() }, actors.pmAgent)).decision
  const decAfter = (await fx.callTool('decision_create', { title: '边界之后样本', question: '茶还是咖啡？', options: ['茶', '咖啡'], deadline: new Date(T0_MS + HOUR).toISOString() }, actors.pmAgent)).decision
  fx.setNow(T0_MS + HOUR - 1)
  const justBefore = await fx.apiCall('POST', '/decision', { root: fx.root, id: decBefore.id, status: 'approved', answer: 'A', decidedBy: 'probe-human' })
  fx.setNow(T0_MS + HOUR)
  const atDeadline = await fx.apiCall('POST', '/decision', { root: fx.root, id: decEqual.id, status: 'approved', answer: 'A', decidedBy: 'probe-human', expectedRevision: 1 })
  const stateAtDeadline = briefState(fx.db)
  const atDeadlineEventsBefore = dumpState(fx.db).events.length
  const atDeadlineAgain = await fx.apiCall('POST', '/decision', { root: fx.root, id: decEqual.id, status: 'approved', answer: 'A', decidedBy: 'probe-human' })
  const atDeadlineEventsAfter = dumpState(fx.db).events.length
  fx.setNow(T0_MS + HOUR + 1000)
  const afterDeadline = await fx.apiCall('POST', '/decision', { root: fx.root, id: decAfter.id, status: 'approved', answer: 'A', decidedBy: 'probe-human' })
  result.scenarios.A_main_http_deadlines = {
    justBefore: { at: new Date(T0_MS + HOUR - 1).toISOString(), httpStatus: justBefore.status, ok: justBefore.body && justBefore.body.ok, decisionStatus: justBefore.body && justBefore.body.decision && justBefore.body.decision.status, errorCode: justBefore.body && justBefore.body.code },
    atDeadline: { at: new Date(T0_MS + HOUR).toISOString(), httpStatus: atDeadline.status, body: preview(atDeadline.body, 500), persistedDecision: stateAtDeadline.decisions.find((d) => d.id === decEqual.id) || null, hasExpiredEvent: stateAtDeadline.eventKinds.filter((k) => k === 'decision/expired').length },
    repeatAtDeadline: { httpStatus: atDeadlineAgain.status, code: atDeadlineAgain.body && atDeadlineAgain.body.code, eventsBefore: atDeadlineEventsBefore, eventsAfter: atDeadlineEventsAfter },
    afterDeadline: { at: new Date(T0_MS + HOUR + 1000).toISOString(), httpStatus: afterDeadline.status, code: afterDeadline.body && afterDeadline.body.code, persistedDecision: briefState(fx.db).decisions.find((d) => d.id === decAfter.id) || null },
    afterHttpApproveState: afterHttpApprove,
  }
  fx.setNow(T0_MS)

  // A7 gate_submit（工具）→ pending approval + gate decision；然后 HTTP 批准走完整最终动作
  const docWrite = await attempt(() => fx.callTool('doc_write', { mode: 'create', type: 'prd', title: '合成 PRD', content: '# 合成 PRD\n\n- 目的：探针门禁最终动作\n- 验收：合成\n', sliceId: actors.slice.id }, actors.taskAgent))
  let docId
  if (docWrite.ok) docId = docWrite.value.doc?.id || docWrite.value.docId
  const cmdEv = mods.store.addEvidence(fx.db, { kind: 'command', command: 'node --test synthetic-probe', exitCode: 0, resultSummary: 'synthetic: 1 passed' })
  const activeStage = fx.db.db.prepare("SELECT * FROM stages WHERE project_id = ? AND status = 'active' ORDER BY position LIMIT 1").get(fx.db.projectId) || fx.db.db.prepare('SELECT * FROM stages WHERE project_id = ? ORDER BY position LIMIT 1').get(fx.db.projectId)
  const gateKey = activeStage && activeStage.gate || 'G1'
  const gateArgs = { gate: gateKey, stage: activeStage && activeStage.key, docIds: docId ? [docId] : [], evidenceIds: [cmdEv.id], summary: '合成门禁：探针只验证入口/期限/最终动作。' }
  const gateSubmit = await attempt(() => fx.callTool('gate_submit', gateArgs, actors.pmAgent))
  const gateStateAfterSubmit = briefState(fx.db)
  let gateApprovalHttp = null
  let gateStateAfterApprove = null
  if (gateSubmit.ok) {
    const gd = gateSubmit.value.decision
    gateApprovalHttp = await fx.apiCall('POST', '/decision', { root: fx.root, id: gd.id, status: 'approved', answer: 'A', confirmed: true, decidedBy: 'probe-human', rationale: '合成门禁批准' })
    gateStateAfterApprove = briefState(fx.db)
  }
  result.scenarios.A_main_gate_submit_and_http_approve = {
    setup: { docWriteOk: docWrite.ok, docWriteCode: docWrite.code, docWriteMessage: docWrite.ok ? undefined : preview(docWrite.message, 300), docId: docId || null, activeStage: activeStage ? { key: activeStage.key, gate: activeStage.gate, status: activeStage.status } : null, gateKey },
    gateSubmit: gateSubmit.ok ? {
      ok: true, approvalId: gateSubmit.value.approvalId, decisionId: gateSubmit.value.decision.id, decisionDeadline: gateSubmit.value.decision.deadline,
      approvalEpoch: gateSubmit.value.approvalEpoch, machineCheck: gateSubmit.value.machineCheck ? { ok: gateSubmit.value.machineCheck.ok, skipped: gateSubmit.value.machineCheck.skipped, trust: gateSubmit.value.machineCheck.trust } : null,
    } : { ok: false, code: gateSubmit.code, message: preview(gateSubmit.message, 400), details: gateSubmit.details },
    afterSubmit: gateStateAfterSubmit,
    httpApprove: gateApprovalHttp ? { httpStatus: gateApprovalHttp.status, ok: gateApprovalHttp.body && gateApprovalHttp.body.ok, code: gateApprovalHttp.body && gateApprovalHttp.body.code, error: gateApprovalHttp.body && gateApprovalHttp.body.error, actions: preview(gateApprovalHttp.body && gateApprovalHttp.body.actions, 500), exportResult: preview(gateApprovalHttp.body && gateApprovalHttp.body.exportResult, 400) } : null,
    afterApprove: gateStateAfterApprove,
  }

  // ======================= B. 卡片入口（新 fixture，避免前面阶段已推进） =======================
  const fxC = createFixture('card')
  const actorsC = makeActors(fxC, 'card')
  const cardDecision = (await fxC.callTool('decision_create', { title: '选择茶点', question: '饼干还是水果？', options: ['饼干', '水果'], recommended: '水果', consequences: '仅影响茶歇', irreversible: false }, actorsC.pmAgent)).decision
  const kind = fxC.getCardKind()
  const cardActApprove = await attempt(() => kind.act(actorsC.pmAgent, { callId: 'probe-card-1', details: { decisionId: cardDecision.id } }, 'approve', { answer: 'B', rationale: '卡片合成批准' }))
  const cardStateApproved = briefState(fxC.db)
  const cardDecisionGate = (await fxC.callTool('decision_create', { title: '不可逆的合成事项', question: '是否执行不可逆操作？', options: ['执行', '取消'], recommended: '取消', consequences: '不可撤销', irreversible: true }, actorsC.pmAgent)).decision
  const cardUnconfirmed = await attempt(() => kind.act(actorsC.pmAgent, { callId: 'probe-card-2', details: { decisionId: cardDecisionGate.id } }, 'approve', { answer: 'A' }))
  const cardStateAfterUnconfirmed = briefState(fxC.db)
  const cardConfirmed = await attempt(() => kind.act(actorsC.pmAgent, { callId: 'probe-card-3', details: { decisionId: cardDecisionGate.id } }, 'approve', { answer: 'A', confirmed: true }))
  const cardStateAfterConfirmed = briefState(fxC.db)
  const cardRejected = await attempt(() => kind.act(actorsC.pmAgent, { callId: 'probe-card-4', details: { decisionId: cardDecision.id } }, 'reject', { rationale: '迟到驳回' }))
  result.scenarios.B_action_card_entry = {
    cardKindRegistered: kind ? { action: kind.action, verbs: kind.verbs, hasAct: typeof kind.act } : null,
    approveLowRisk: { result: cardActApprove.ok ? preview(cardActApprove.value, 500) : cardActApprove, recorded: fxC.cards, state: cardStateApproved },
    irreversibleWithoutConfirm: { result: cardUnconfirmed.ok ? preview(cardUnconfirmed.value, 300) : cardUnconfirmed, decisionStatusAfter: cardStateAfterUnconfirmed.decisions.find((d) => d.id === cardDecisionGate.id)?.status },
    irreversibleWithConfirm: { result: cardConfirmed.ok ? preview(cardConfirmed.value, 500) : cardConfirmed, decision: cardStateAfterConfirmed.decisions.find((d) => d.id === cardDecisionGate.id) || null, events: cardStateAfterConfirmed.eventKinds },
    rejectAfterSettled: { result: cardRejected.ok ? preview(cardRejected.value, 300) : cardRejected },
    stateAfterAll: cardStateAfterConfirmed,
  }

  // ======================= C. 控制面 control_decisions =======================
  const fxP = createFixture('plane')
  const plane = mods.controlPlane.controlPlaneFor(fxP.db)
  // C1 正常口径：通过 reconcile 产生 state-contradiction 升级单（唯一公开的自动建单入口）
  const unit = plane.createUnit({ title: '合成异常单元' })
  const storedUnit = plane.repos.deliveryUnits.get(unit.id)
  plane.repos.deliveryUnits.save({ ...storedUnit, state: { ...storedUnit.state, implementation: 'done', verification: 'pending', integration: 'merged', release: 'not_released' }, updatedAt: T0 })
  const reconcileResult = await plane.reconcile()
  const stateAfterReconcile = briefState(fxP.db)
  const recId = 'dec-anomaly-state-contradiction:' + unit.id
  const reconcileDecision = plane.listDecisions().find((d) => d.id === recId) || plane.listDecisions()[0]
  // C1b 裁决 reconcile 产生的单
  const decideReconcileNoConfirm = await attempt(() => plane.decideDecision({ id: reconcileDecision.id, answer: '确认', decidedBy: 'probe-human' }))
  const decideReconcileWithConfirm = await attempt(() => plane.decideDecision({ id: reconcileDecision.id, answer: '确认', decidedBy: 'probe-human', confirmed: true, expectedRevision: reconcileDecision.revision }))
  // C1c 到期扫描对其是否生效：推进时钟 40 天再扫
  fxP.setNow(T0_MS + 40 * DAY)
  const scanAfterReconcile = plane.expireDecisions()
  fxP.setNow(T0_MS)
  const reconcileDecisionAfterScan = plane.getDecision(reconcileDecision.id)

  // C2 显式仓储种子（没有公开 create API，明确标注）：一个带合法期限的低风险 control 决策 → 裁决与到期扫描
  const seeded = mods.domainDecision.makeDecision({ id: 'control-probe-deadline', projectId: fxP.db.projectId, kind: 'risk', question: '是否调整轮询间隔（合成）？', options: ['保持', '调整'], recommended: '保持', evidenceIds: [], defaultAction: 'none', deadline: new Date(T0_MS + 2 * HOUR).toISOString(), createdAt: T0 })
  plane.repos.decisions.save(seeded)
  // 直接构造的 record 没有 revision meta；深拷一份给裁决
  const seededBefore = plane.listDecisions().find((d) => d.id === 'control-probe-deadline')
  const seededView = plane.getDecision('control-probe-deadline')
  // 合法裁决前，先用另一个带期限的样本验证 decide；这个样本留给到期扫描
  const seededDecide = mods.domainDecision.makeDecision({ id: 'control-probe-decide', projectId: fxP.db.projectId, kind: 'risk', question: '是否调整标题字号（合成）？', options: ['保持', '调整'], recommended: '保持', defaultAction: 'none', deadline: new Date(T0_MS + 2 * HOUR).toISOString(), createdAt: T0 })
  plane.repos.decisions.save(seededDecide)
  const controlDecideOk = await attempt(() => plane.decideDecision({ id: 'control-probe-decide', answer: '调整', decidedBy: 'probe-human', expectedRevision: 0 }))
  const controlDecideAgain = await attempt(() => plane.decideDecision({ id: 'control-probe-decide', answer: '保持', decidedBy: 'probe-human' }))
  fxP.setNow(T0_MS + 2 * HOUR)
  const expiredControl = plane.expireDecisions()
  const expiredControlAgain = plane.expireDecisions()
  fxP.setNow(T0_MS)
  const controlState = briefState(fxP.db)
  result.scenarios.C_control_plane = {
    reconcile: { summary: reconcileResult.summary, anomaliesCount: reconcileResult.anomalies.length, decisionsCount: reconcileResult.decisions.length, anomalyIds: reconcileResult.anomalies.map((a) => a.id), escalated: reconcileResult.decisions.map((d) => ({ anomalyId: d.anomaly && d.anomaly.id, kind: d.decision.kind, question: preview(d.decision.question, 160), deadline: d.decision.deadline ?? null, defaultAction: d.decision.defaultAction })) },
    afterReconcileState: stateAfterReconcile,
    reconcileDecisionView: reconcileDecision ? { id: reconcileDecision.id, kind: reconcileDecision.kind, status: reconcileDecision.status, deadline: reconcileDecision.deadline ?? null, revision: reconcileDecision.revision, highImpact: reconcileDecision.highImpact, defaultAction: reconcileDecision.defaultAction, defaultApplied: reconcileDecision.defaultApplied, defaultBlocked: reconcileDecision.defaultBlocked } : null,
    decideReconcileWithoutConfirm: decideReconcileNoConfirm,
    decideReconcileWithConfirm: decideReconcileWithConfirm,
    scanAfterClockPlus40Days: { changed: scanAfterReconcile.length, stillStatus: reconcileDecisionAfterScan && reconcileDecisionAfterScan.status, deadline: reconcileDecisionAfterScan && reconcileDecisionAfterScan.deadline },
    seededLowRiskControl: { note: '仅此样本为直接仓储 save（控制面没有公开 create-decision API）；不用于证明有正常建单入口', before: seededBefore ? { id: seededBefore.id, status: seededBefore.status, deadline: seededBefore.deadline } : null, view: seededView ? { revision: seededView.revision, policyVersion: seededView.policyVersion, deadline: seededView.deadline } : null },
    controlDecideOk: controlDecideOk.ok ? { id: controlDecideOk.value.id, status: controlDecideOk.value.status, answer: controlDecideOk.value.answer, revision: controlDecideOk.value.revision, approvalValidUntil: controlDecideOk.value.approvalValidUntil, approvalSource: controlDecideOk.value.approvalSource } : controlDecideOk,
    controlDecideAgain: controlDecideAgain.ok ? controlDecideAgain.value : { code: controlDecideAgain.code, message: preview(controlDecideAgain.message, 200) },
    expiredControl: expiredControl.map((d) => ({ id: d.id, status: d.status, deadline: d.deadline, revision: d.revision })),
    expiredControlAgainCount: expiredControlAgain.length,
    finalState: controlState,
  }

  // ======================= D. control-http 入口不吃客户端 now =======================
  {
    const fxQ = createFixture('plane-http')
    const planeQ = mods.controlPlane.controlPlaneFor(fxQ.db)
    const q = mods.domainDecision.makeDecision({ id: 'control-http-seed', projectId: fxQ.db.projectId, kind: 'risk', question: '控制面 HTTP 时钟样本？', options: ['保持', '调整'], recommended: '保持', deadline: new Date(T0_MS + HOUR).toISOString(), createdAt: T0 })
    planeQ.repos.decisions.save(q)
    // 客户端 body.now 很晚，但服务端时钟仍在 T0：不应过期
    const r1 = await fxQ.apiCall('POST', '/control', { root: fxQ.root, action: 'expire-decisions', now: new Date(T0_MS + 10 * HOUR).toISOString() })
    const stillPending = planeQ.getDecision('control-http-seed')?.status
    fxQ.setNow(T0_MS + HOUR)
    const r2 = await fxQ.apiCall('POST', '/control', { root: fxQ.root, action: 'expire-decisions' })
    const afterServerClock = planeQ.getDecision('control-http-seed')?.status
    const r3 = await fxQ.apiCall('POST', '/control', { root: fxQ.root, action: 'decide', id: 'control-http-seed', answer: '保持', decidedBy: 'probe-human' })
    result.scenarios.D_control_http = {
      clientBodyNowCannotExpire: { httpStatus: r1.status, ok: r1.body && r1.body.ok, changedCount: r1.body && r1.body.changed ? r1.body.changed.length : null, persistentStatus: stillPending },
      serverClockExpireThenDecide: { expireHttpStatus: r2.status, expireChanged: r2.body && r2.body.changed ? r2.body.changed.map((d) => d.id) : null, statusAfter: afterServerClock, decideHttpStatus: r3.status, decideCode: r3.body && r3.body.code, decideError: preview(r3.body && r3.body.error, 200) },
    }
  }

  result.endedAt = new Date().toISOString()
  result.ok = true
} catch (error) {
  result.ok = false
  result.error = { message: String(error && error.message ? error.message : error), stack: error && error.stack ? String(error.stack).slice(0, 4000) : undefined }
}

for (const fx of fixtures) { try { fx.registry.closeAll() } catch { /* 已关闭 */ } }
const json = JSON.stringify(result, null, 2) + '\n'
if (OUT) { mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, json, 'utf8') }
process.stdout.write('PROBE_RESULT ' + JSON.stringify({ ok: result.ok, out: OUT || null, error: result.error && result.error.message, sourceHashes: result.sourceHashes, scenarios: Object.keys(result.scenarios), summary: Object.fromEntries(Object.entries(result.scenarios).map(([k, v]) => [k, Object.keys(v)])) }) + '\n')
process.exit(result.ok ? 0 : 1)
