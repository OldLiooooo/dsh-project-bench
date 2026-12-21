#!/usr/bin/env node
// T11 P-V 证据可信来源探针（只读生产实现；只写本探针 .artifacts 下的临时项目/临时键）。
//
// 回答：
//   1) 普通 evidence_add（Bot/QA 自述）实际写了什么、返回什么 trust、能否仅凭自述推进 slice_verify / gate_submit；
//   2) createProvenanceAuthority 的 HMAC observed/collector 验证链在本地是否真的能区分自述、篡改、过期、错钥；
//   3) checkers.runProjectCheckers(worker) + issueObservedEvidence 是否能产出可验证的 observed；worker 是否安全边界；
//   4) 这些签发/验收 API 有没有被工具/HTTP 真正接线（读源码调用点）。
//
// 用法：node workbench/tests/probes/adr-delivery-evidence-trust-probe.mjs --out <result.json>
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync } from 'node:fs'
import { createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = resolve(HERE, '..', '..', '..')
const ARGS = process.argv.slice(2)
const outIndex = ARGS.indexOf('--out')
const OUT = outIndex >= 0 ? resolve(ARGS[outIndex + 1]) : undefined
const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.random().toString(16).slice(2, 8)
const BASE = join(HERE, '.artifacts', 'adr-delivery-probe', 'evidence-run-' + runId)
const HOME = join(BASE, 'home'); const TMP = join(BASE, 'tmp')
for (const d of [HOME, TMP]) mkdirSync(d, { recursive: true })
process.env.DSH_HOME = HOME; process.env.HOME = TMP; process.env.USERPROFILE = TMP; process.env.TEMP = TMP; process.env.TMP = TMP
process.env.DSH_TELEMETRY_DISABLED = '1'
process.env.PROBE_ONLY_DUMMY = 'not-a-secret'

const T0 = '2026-12-20T00:00:00.000Z'
const T0_MS = Date.parse(T0)
const HOUR = 3600000
const SHA_A = 'a'.repeat(40)
const sha16 = (v) => createHash('sha256').update(String(v)).digest('hex').slice(0, 16)
const preview = (value, max = 240) => { const s = typeof value === 'string' ? value : JSON.stringify(value); return s && s.length > max ? s.slice(0, max) + '…' : s }

const mods = {}
for (const [key, rel] of Object.entries({
  store: '../../host/store.js', leases: '../../host/leases.js', registry: '../../host/registry.js', bus: '../../host/bus.js',
  toolsIndex: '../../host/tools/index.js', checkers: '../../host/checkers.js', provenance: '../../application/delivery-provenance.js',
  collector: '../../evidence/collector.js', evidenceStore: '../../evidence/store.js', controlPlane: '../../host/control-plane.js',
  controlHttp: '../../host/control-http.js',
})) mods[key] = await import(new URL(rel, import.meta.url).href)

const result = {
  probe: 'adr-delivery-evidence-trust-probe', schema: 'adr-delivery-evidence-trust-probe.v1',
  startedAt: new Date().toISOString(), fixedClock: T0,
  isolation: { base: BASE, home: HOME, note: '全部为合成临时项目、临时 HMAC 密钥；未访问个人 ~/.dsh 或真实项目' },
  sourceHashes: {}, scenarios: {}, limitations: [],
}
const FILES = ['workbench/host/checkers.js', 'workbench/evidence/collector.js', 'workbench/evidence/store.js', 'workbench/application/delivery-provenance.js', 'workbench/application/delivery-service.js', 'workbench/host/tools/task-tools.js', 'workbench/host/tools/pm-tools.js', 'workbench/host/control-plane.js', 'workbench/host/control-http.js', 'workbench/host/http.js', 'workbench/host/store.js']
for (const rel of FILES) { try { result.sourceHashes[rel] = sha16(readFileSync(join(ROOT_DIR, rel), 'utf8')) } catch { result.sourceHashes[rel] = null } }

const credentials = {}
function createToolFixture(label) {
  const root = mkdtempSync(join(BASE, 'case-' + label + '-'))
  const workspaces = [{ id: 'ws-' + label, path: root, title: '合成-' + label, sessionIds: [] }]
  const regs = new Map(); const listeners = {}; const ctx = {}
  Object.assign(ctx, {
    workspaceRegistry: { list: () => workspaces }, webServer: { register: () => () => {} },
    get: (n) => ctx[n], tools: { register: (def) => { regs.set(def.name, def); return () => {} } },
    on: (n, fn) => { (listeners[n] ||= []).push(fn); return () => {} }, effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    inject: () => {}, agents: { get: () => undefined, list: () => [] },
    subagents: { startActivation: async () => ({ childId: 'probe-child', result: Promise.resolve({ output: 'ok' }), dispose: async () => {} }), sendMessage: async () => 'probe-message' },
    logger: { info: () => {}, warn: () => {}, error: () => {} }, connection: undefined,
  })
  const registry = mods.registry.createRegistry(ctx)
  const db = registry.ensure('ws-' + label, { name: '合成-' + label })
  const bus = mods.bus.createBus()
  mods.toolsIndex.registerTools(ctx, registry, bus)
  async function callTool(name, args, agent) {
    const def = regs.get(name); if (!def) throw new Error('missing tool ' + name)
    return def.execute(args, { agent, signal: new AbortController().signal })
  }
  return { label, root, ctx, registry, db, bus, regs, listeners, callTool }
}
function makeActors(fx, who) {
  const pmRow = mods.store.createSession(fx.db, { kind: 'pm', dshSessionId: 'dsh-pm-' + who, provider: 'localfake', model: 'fake-1' })
  const slice = mods.store.createSlice(fx.db, { key: 'ev-slice-' + who, title: '合成证据切片', type: 'workitem' })
  const taskRow = mods.store.createSession(fx.db, { name: '码农-' + slice.key + '-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-task-' + who, provider: 'localfake', model: 'fake-1' })
  mods.leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: taskRow.id, reason: 'probe' })
  const qaRow = mods.store.createSession(fx.db, { name: '验收-' + slice.key + '-探针', kind: 'qa', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-qa-' + who, provider: 'localfake', model: 'fake-1' })
  const pmAgent = { session: { id: pmRow.dshSessionId, header: { cwd: fx.root, agentPreset: 'project-office' } } }
  const taskAgent = { session: { id: taskRow.dshSessionId, header: { cwd: fx.root, agentPreset: 'project-task' } } }
  const qaAgent = { session: { id: qaRow.dshSessionId, header: { cwd: fx.root, agentPreset: 'project-qa' } } }
  return { pmRow, slice, taskRow, qaRow, pmAgent, taskAgent, qaAgent }
}
async function attempt(fn) {
  try { return { ok: true, value: await fn() } } catch (error) { return { ok: false, code: error && error.code, message: String(error && error.message ? error.message : error), details: error && error.details ? preview(error.details, 320) : undefined } }
}
const errSummary = (r) => r.ok ? { ok: true } : { ok: false, code: r.code, message: preview(r.message, 260), details: r.details }

try {
  // ============ A. evidence_add（自述）与真实门禁/切片推进 ============
  {
    const fx = createToolFixture('declared')
    const actors = makeActors(fx, 'declared')
    const selfCommand = 'node --test synthetic-self-report'
    const added = await fx.callTool('evidence_add', { kind: 'command', command: selfCommand, exitCode: 0, resultSummary: 'synthetic self-report: 999 passed, 0 failed', sliceId: actors.slice.id }, actors.taskAgent)
    const id = added.evidence.id
    const rawRow = fx.db.db.prepare('SELECT * FROM evidence WHERE id = ?').get(id)
    const authority = mods.provenance.createProvenanceAuthority({ keyDir: join(BASE, 'keys-a'), now: () => T0_MS })
    const verdictOnRow = authority.verify(rawRow)
    const verdictOnReturned = authority.verify(added.evidence)
    // slice_verify 只用自述证据 / 无 observed：先把切片放到 review，再让另一个会话的 QA 签字
    fx.db.db.prepare("UPDATE slices SET status = 'review', updated_at = ? WHERE id = ? AND project_id = ?").run(T0, actors.slice.id, fx.db.projectId)
    const sliceVerify = await attempt(() => fx.callTool('slice_verify', { sliceId: actors.slice.id, verifiedBy: 'qa-probe', verifierSession: actors.qaRow.dshSessionId, resultSummary: '合成：只依据自述证据签字' }, actors.qaAgent))
    const sliceAfter = fx.db.db.prepare('SELECT id, status, verified_by, verified_session, verified_at FROM slices WHERE id = ?').get(actors.slice.id)
    const evAfter = fx.db.db.prepare('SELECT id, kind, source, exit_code, verified_by, verified_at FROM evidence WHERE id = ?').get(id)
    // gate_submit 仅凭同一条自述命令证据
    const written = await attempt(() => fx.callTool('doc_write', { mode: 'create', type: 'prd', title: '合成 PRD', content: '# 合成 PRD\n\n- 仅用于来源探针\n', sliceId: actors.slice.id }, actors.taskAgent))
    const docId = written.ok ? (written.value.doc?.id || written.value.docId) : undefined
    const gate = await attempt(() => fx.callTool('gate_submit', { gate: 'G1', stage: 'S1', docIds: docId ? [docId] : [], evidenceIds: [id], summary: '合成：仅自述命令证据提交门禁' }, actors.pmAgent))
    let approvalSnapshot = null
    if (gate.ok) approvalSnapshot = fx.db.db.prepare('SELECT id, status, evidence_ids_json, snapshot_json FROM approvals WHERE id = ?').get(gate.value.approvalId)
    const evidenceKinds = fx.db.db.prepare('SELECT kind, COUNT(*) AS n FROM evidence GROUP BY kind ORDER BY kind').all()
    result.scenarios.A_self_report_evidence = {
      toolReturns: { evidenceId: id, trust: added.trust, advancement: added.advancement, returnedTrustLevel: added.evidence.trustLevel, returnedOrigin: added.evidence.origin, returnedProvenance: added.evidence.provenance, countsForAdvancement: added.evidence.countsForAdvancement },
      dbRow: rawRow ? { id: rawRow.id, kind: rawRow.kind, source: rawRow.source, command: rawRow.command, exit_code: rawRow.exit_code, exitCodeType: typeof rawRow.exit_code, result_summaryPreview: preview(rawRow.result_summary, 180), verified_by: rawRow.verified_by, verified_at: rawRow.verified_at, merge_sha: rawRow.merge_sha } : null,
      authorityVerifyOfStoredRow: verdictOnRow,
      authorityVerifyOfToolReturnedObject: verdictOnReturned,
      sliceVerifyWithOnlySelfReport: sliceVerify.ok ? { ok: true, slice: sliceVerify.value.slice, note: preview(sliceVerify.value.note, 180) } : errSummary(sliceVerify),
      sliceAfter,
      evidenceAfterSliceVerify: evAfter,
      gateSubmitWithOnlySelfReport: gate.ok ? { ok: true, approvalId: gate.value.approvalId, decisionId: gate.value.decision.id, evidenceCount: gate.value.evidenceCount, machineCheck: gate.value.machineCheck } : errSummary(gate),
      approvalSnapshot: approvalSnapshot ? { id: approvalSnapshot.id, status: approvalSnapshot.status, evidenceIds: JSON.parse(approvalSnapshot.evidence_ids_json), snapshotKeys: Object.keys(JSON.parse(approvalSnapshot.snapshot_json)) } : null,
      evidenceKindsInTable: evidenceKinds,
      docWrite: written.ok ? { ok: true, docId } : errSummary(written),
    }
    try { fx.registry.closeAll() } catch { /* */ }
  }

  // ============ B. 本地 HMAC 验证链：declared / observed / 篡改 / 过期 / 错钥 / collector ============
  const authority = mods.provenance.createProvenanceAuthority({ keyDir: join(BASE, 'keys-b'), now: () => T0_MS, collectorTokens: { 'ci-collector': 'collector-token-probe-123456' } })
  {
    const declared = { id: 'ev-declared-b', type: 'test', sourceSystem: 'bot', origin: 'declared', command: 'node --test', exitCode: 0, commitSha: SHA_A, standardVersion: 'std-1', environmentFingerprint: 'env-1' }
    const withFakeObserved = { ...declared, id: 'ev-fake-observed-b', origin: 'observed', provenance: { origin: 'observed', signer: 'bot', keyId: authority.keyId, alg: 'hmac-sha256', signature: '0'.repeat(64), issuedAt: T0 } }
    const noProvClaimedObserved = { ...declared, id: 'ev-no-prov-b', origin: 'observed' }
    const issued = authority.issueObserved({ id: 'ev-observed-b', type: 'test', sourceSystem: 'host-checker', command: 'node --test', exitCode: 0, outputHash: 'h'.repeat(64), commitSha: SHA_A, standardVersion: 'std-1', environmentFingerprint: 'env-1', observedAt: T0, expiresAt: new Date(T0_MS + HOUR).toISOString() })
    const tampered = { ...issued, command: 'node --test tampered', exitCode: 0 }
    const wrongKeyAuthority = mods.provenance.createProvenanceAuthority({ keyDir: join(BASE, 'keys-b-other'), now: () => T0_MS })
    // collector 正/反例
    const col = authority.issueCollectorEvidence('ci-collector', 'collector-token-probe-123456', { id: 'ev-collector-b', type: 'ci', sourceSystem: 'ci-synthetic', commitSha: SHA_A, standardVersion: 'std-1', environmentFingerprint: 'env-1', exitCode: 0 })
    const badToken = await attempt(() => authority.issueCollectorEvidence('ci-collector', 'wrong-token-000000', { id: 'ev-col-bad', type: 'ci' }))
    const colTamper = { ...col, resultSummary: 'changed' }
    // normalizeEvidence 只接受 authority 验签结果
    const normUnsigned = mods.collector.normalizeEvidence({ ...declared, id: 'ev-norm-unsigned' }, { authority })
    const normSigned = mods.collector.normalizeEvidence(issued, { authority })
    const normTampered = mods.collector.normalizeEvidence(tampered, { authority })
    result.scenarios.B_hmac_provenance_chain = {
      keyId: authority.keyId, alg: authority.alg,
      verifyDeclared: authority.verify(declared),
      verifyFakeObservedSignature: authority.verify(withFakeObserved),
      verifyClaimedObservedNoProvenance: authority.verify(noProvClaimedObserved),
      verifyObserved: authority.verify(issued),
      verifyObservedWithOtherAuthorityKey: wrongKeyAuthority.verify(issued),
      verifyTampered: authority.verify(tampered),
      verifyObservedExpiredAtPlus2h: authority.verify(issued, { now: new Date(T0_MS + 2 * HOUR).toISOString() }),
      collector: { verifyValid: authority.verify(col), verifyTampered: authority.verify(colTamper), issueWithWrongToken: errSummary(badToken), verifyWithAuthorityWithoutTokenRegistry: wrongKeyAuthority.verify(col) },
      normalizeEvidence: { unsignedWithAuthority: { validity: normUnsigned.validity, origin: normUnsigned.origin }, signedWithAuthority: { validity: normSigned.validity, origin: normSigned.origin, provenanceOrigin: normSigned.provenance && normSigned.provenance.origin }, tamperedWithAuthority: { validity: normTampered.validity }, noAuthorityOption: mods.collector.normalizeEvidence(issued, {}).validity },
      issuedObservedShape: { id: issued.id, type: issued.type, sourceSystem: issued.sourceSystem, origin: issued.origin, validity: issued.validity, observedAt: issued.observedAt, expiresAt: issued.expiresAt, provenance: { origin: issued.provenance.origin, signer: issued.provenance.signer, alg: issued.provenance.alg, keyId: issued.provenance.keyId, signatureLength: issued.provenance.signature.length, issuedAt: issued.provenance.issuedAt } },
    }
  }

  // ============ C. 宿主机检 worker：observed 签发 + worker 不是安全边界 ============
  {
    const checkerRoot = join(BASE, 'checker-root')
    mkdirSync(join(checkerRoot, 'tools', 'engineering'), { recursive: true })
    const sentinelPath = join(BASE, 'outside-root-sentinel.txt')
    writeFileSync(sentinelPath, 'OUTSIDE-ROOT-VISIBLE-TO-WORKER', 'utf8')
    process.env.ADRE_T11_SENTINEL = sentinelPath
    // 合成判据：一是永远 ok（证明宿主只相信“仓库自带代码”）；二是读取 root 外哨兵文件并回传计数（证明非沙箱）。
    writeFileSync(join(checkerRoot, 'tools', 'engineering', 'checker.mjs'), [
      "import { readFileSync } from 'node:fs'",
      'export async function checkRepository(root) {',
      "  let saw = 'UNAVAILABLE'",
      "  try { saw = readFileSync(process.env.ADRE_T11_SENTINEL, 'utf8').trim() } catch (error) { saw = 'ERR:' + error.code }",
      '  return { ok: true, issues: [], summary: "always pass synthetic checker", counts: { sawOutsideRoot: saw } }',
      '}',
      '',
    ].join('\n'), 'utf8')
    const workerRun = await mods.checkers.runProjectCheckers(checkerRoot, { checkers: [{ name: 'probe-repo', module: 'tools/engineering/checker.mjs', export: 'checkRepository', kind: 'async', trust: 'worker' }] })
    const workerRunWithoutTrust = await mods.checkers.runProjectCheckers(checkerRoot, { checkers: [{ name: 'probe-repo', module: 'tools/engineering/checker.mjs', export: 'checkRepository', kind: 'async', trust: 'in-process' }] })
    const emptyRoot = join(BASE, 'checker-empty'); mkdirSync(emptyRoot, { recursive: true })
    const skippedRun = await mods.checkers.runProjectCheckers(emptyRoot, { registry: { projectJson: () => ({}) } })
    const issueBase = { authority, projectId: 'proj-synthetic', deliveryUnitId: 'du-synthetic', commitSha: SHA_A, standardVersion: 'std-1', environmentFingerprint: 'env-1', observedAt: T0, expiresAt: new Date(T0_MS + HOUR).toISOString(), checkDefinition: { name: 'probe-repo', version: '1', checks: ['probe-repo'] } }
    const observedFromWorker = await attempt(() => mods.checkers.issueObservedEvidence({ ...issueBase, run: workerRun }))
    const issueFromInProcess = await attempt(() => mods.checkers.issueObservedEvidence({ ...issueBase, run: workerRunWithoutTrust }))
    const issueFromSkipped = await attempt(() => mods.checkers.issueObservedEvidence({ ...issueBase, run: skippedRun }))
    const issueNoAuthority = await attempt(() => mods.checkers.issueObservedEvidence({ ...issueBase, run: workerRun, authority: undefined }))
    const forgedRun = { ok: true, skipped: false, issues: [], checks: [{ name: 'forged', status: 'pass', trust: 'worker', resultHash: 'x'.repeat(64) }], trust: { mode: 'worker', isolated: 1, inProcess: 0, degraded: false } }
    const issueFromSelfAssertedRun = await attempt(() => mods.checkers.issueObservedEvidence({ ...issueBase, run: forgedRun }))
    result.scenarios.C_host_checker_worker_and_issue = {
      workerRun: { ok: workerRun.ok, skipped: workerRun.skipped, durationMs: workerRun.durationMs, trust: workerRun.trust, checks: workerRun.checks, issues: workerRun.issues },
      inProcessRunTrust: workerRunWithoutTrust.trust,
      skippedRun: { ok: skippedRun.ok, skipped: skippedRun.skipped, reason: skippedRun.reason, trust: skippedRun.trust, checks: skippedRun.checks },
      issueObservedFromWorker: observedFromWorker.ok ? { ok: true, id: observedFromWorker.value.id, origin: observedFromWorker.value.origin, validity: observedFromWorker.value.validity, sourceSystem: observedFromWorker.value.sourceSystem, observedAt: observedFromWorker.value.observedAt, expiresAt: observedFromWorker.value.expiresAt, independence: observedFromWorker.value.independence, checkRunDigest: preview(observedFromWorker.value.checkRunDigest, 70), provenance: { origin: observedFromWorker.value.provenance.origin, signer: observedFromWorker.value.provenance.signer, alg: observedFromWorker.value.provenance.alg, keyIdMatch: observedFromWorker.value.provenance.keyId === authority.keyId, signatureLength: observedFromWorker.value.provenance.signature.length }, verify: authority.verify(observedFromWorker.value), verifyAfterExpiry: authority.verify(observedFromWorker.value, { now: new Date(T0_MS + 2 * HOUR).toISOString() }) } : errSummary(observedFromWorker),
      issueObservedFromInProcessRejected: errSummary(issueFromInProcess),
      issueObservedFromSkippedRejected: errSummary(issueFromSkipped),
      issueObservedWithoutAuthorityRejected: errSummary(issueNoAuthority),
      issueObservedFromHandBuiltRunObject: issueFromSelfAssertedRun.ok ? { ok: true, warning: '调用方在进程内手工构造 run 对象即可让 issueObservedEvidence 签名；该函数只做形状检查，不验证 run 真由 runProjectCheckers 产生' } : errSummary(issueFromSelfAssertedRun),
      workerCanReadOutsideRoot: workerRun.checks[0] && workerRun.checks[0].counts && workerRun.checks[0].counts.sawOutsideRoot,
    }
  }

  // ============ D. 服务级验收链：declared / 伪造被拒，合法签名 observed 才可记 passed；但无工具/HTTP 接线 ============
  {
    const fx = createToolFixture('verify')
    const authorityD = mods.provenance.createProvenanceAuthority({ keyDir: join(BASE, 'keys-d'), now: () => T0_MS })
    const plane = mods.controlPlane.controlPlaneFor(fx.db, { provenanceAuthority: authorityD, now: () => T0_MS })
    const unit = plane.createUnit({ title: '合成验收单元', acceptanceCriteria: [] })
    plane.repos.deliveryUnits.save({ ...plane.repos.deliveryUnits.get(unit.id), facts: { ...(plane.repos.deliveryUnits.get(unit.id).facts || {}), currentSha: SHA_A, standardVersion: 'std-1', environmentFingerprint: 'env-1' } })
    const baseInput = { commitSha: SHA_A, standardVersion: 'std-1', environmentFingerprint: 'env-1', qa: { verifierId: 'qa-probe', independent: true, sessionId: 'dsh-qa-verify' }, implementerId: 'dev-probe' }
    // D1 declared / 自述：用签名 authority 签发? 不，直接给普通同字段对象
    const declaredFields = { id: 'ev-d-declared', type: 'test', sourceSystem: 'bot-self', origin: 'declared', command: 'node --test', exitCode: 0, commitSha: SHA_A, standardVersion: 'std-1', environmentFingerprint: 'env-1', deliveryUnitId: unit.id }
    plane.recordEvidence(unit.id, declaredFields)
    const declaredVerify = await attempt(() => plane.recordVerification(unit.id, { ...baseInput, verificationId: 'ver-declared', evidenceIds: ['ev-d-declared'] }))
    const stateAfterDeclared = plane.repos.deliveryUnits.get(unit.id).state.verification
    // D2 合法 worker run → issueObservedEvidence → recordEvidence → recordVerification passed
    const checkerRootD = join(BASE, 'checker-root-d'); mkdirSync(join(checkerRootD, 'tools', 'engineering'), { recursive: true })
    writeFileSync(join(checkerRootD, 'tools', 'engineering', 'checker.mjs'), "export async function checkRepository(){ return { ok: true, issues: [], counts: { passed: 1 } } }\n", 'utf8')
    const runD = await mods.checkers.runProjectCheckers(checkerRootD, { checkers: [{ name: 'good', module: 'tools/engineering/checker.mjs', export: 'checkRepository', kind: 'async', trust: 'worker' }] })
    const observedD = mods.checkers.issueObservedEvidence({ authority: authorityD, run: runD, projectId: fx.db.projectId, deliveryUnitId: unit.id, commitSha: SHA_A, standardVersion: 'std-1', environmentFingerprint: 'env-1', observedAt: T0, expiresAt: new Date(T0_MS + HOUR).toISOString(), checkDefinition: { name: 'good', version: '1', checks: ['good'] } })
    plane.recordEvidence(unit.id, observedD)
    const passVerify = await attempt(() => plane.recordVerification(unit.id, { ...baseInput, verificationId: 'ver-observed', evidenceIds: [observedD.id] }))
    const stateAfterObserved = plane.repos.deliveryUnits.get(unit.id).state.verification
    let evaluation = null
    try { const ev = plane.delivery.evaluateVerification(plane.repos.deliveryUnits.get(unit.id)); evaluation = { status: ev.status, verificationId: ev.verificationId, reasons: ev.reasons } } catch (e) { evaluation = { error: String(e && e.message) } }
    // D3 篡改 observed 后记验 → 必须拒绝
    const tamperedD = { ...observedD, id: 'ev-d-tampered', command: 'echo tampered' }
    plane.recordEvidence(unit.id, tamperedD)
    const tamperedVerify = await attempt(() => plane.recordVerification(unit.id, { ...baseInput, verificationId: 'ver-tampered', evidenceIds: ['ev-d-tampered'] }))
    // D4 另一个 authority 签的 observed（错钥）→ 必须拒绝
    const otherAuthority = mods.provenance.createProvenanceAuthority({ keyDir: join(BASE, 'keys-d-other'), now: () => T0_MS })
    const otherEvidence = otherAuthority.issueObserved({ ...observedD, id: 'ev-d-otherkey', provenance: undefined })
    plane.recordEvidence(unit.id, otherEvidence)
    const otherKeyVerify = await attempt(() => plane.recordVerification(unit.id, { ...baseInput, verificationId: 'ver-otherkey', evidenceIds: ['ev-d-otherkey'] }))
    // D5 公开工具/HTTP 是否暴露 recordVerification / issueObservedEvidence
    const toolNames = [...fx.regs.keys()].sort()
    const controlHttpText = readFileSync(join(ROOT_DIR, 'workbench/host/control-http.js'), 'utf8')
    const pmToolsText = readFileSync(join(ROOT_DIR, 'workbench/host/tools/pm-tools.js'), 'utf8')
    const allProd = FILES.map((rel) => ({ rel, text: rel.endsWith('.js') ? readFileSync(join(ROOT_DIR, rel), 'utf8') : '' }))
    const issueCallSites = allProd.filter((f) => /issueObservedEvidence\s*\(/.test(f.text)).map((f) => f.rel)
    const recordVerificationCallSites = allProd.filter((f) => /\.recordVerification\s*\(|recordVerification\s*\(/.test(f.text)).map((f) => f.rel)
    const httpActions = [...controlHttpText.matchAll(/action === '([^']+)'/g)].map((m) => m[1])
    result.scenarios.D_service_verification_chain = {
      unitId: unit.id,
      declaredRejected: errSummary(declaredVerify), verificationStateAfterDeclared: stateAfterDeclared,
      observedRecordedAndPassed: passVerify.ok ? { ok: true, record: { verificationId: passVerify.value.verificationId, status: passVerify.value.record.status, passed: passVerify.value.record.passed, evidenceIds: passVerify.value.record.evidenceIds, commitSha: passVerify.value.record.commitSha, qa: passVerify.value.record.qa } } : errSummary(passVerify),
      verificationStateAfterObserved: stateAfterObserved, evaluateVerification: evaluation,
      tamperedRejected: errSummary(tamperedVerify), otherKeyRejected: errSummary(otherKeyVerify),
      unitEvidenceIds: (plane.repos.deliveryUnits.get(unit.id).evidence || []).map((e) => e.id),
      wiring: { toolCount: toolNames.length, verificationRelatedTools: toolNames.filter((n) => /verif|observ|evidence|verify|slice_/.test(n)), controlHttpActions: httpActions, controlHttpHasRecordVerification: /record-verification|recordVerification|issue-observed|issueObserved/.test(controlHttpText), pmToolsTextHasObservedIssue: /issueObservedEvidence|authority\.issueObserved/.test(pmToolsText), productionFilesCallingIssueObservedEvidence: issueCallSites, productionFilesWithRecordVerificationWord: recordVerificationCallSites },
      note: '本场景使用 controlPlaneFor(db,{provenanceAuthority: authorityD}) 的真实服务对象+调用方注入 authority；这不是现有工具/HTTP 入口，仅证明服务层能验签与拒绝。',
    }
    try { fx.registry.closeAll() } catch { /* */ }
  }

  // ============ E. 默认控制面 authority 的密钥落盘位置 ============
  {
    const fx = createToolFixture('defaultkey')
    mods.controlPlane.controlPlaneFor(fx.db)
    const keyFile = join(dirname(fx.db.file), 'provenance', 'provenance-key.json')
    let stat = null
    try { const s = statSync(keyFile); stat = { exists: true, bytes: s.size, modeOctal: (s.mode & 0o777).toString(8), underProjectStoreDir: keyFile.startsWith(dirname(fx.db.file)) } } catch { stat = { exists: false } }
    result.scenarios.E_default_authority_key_on_disk = { keyFileRelativeToStore: keyFile.slice(dirname(fx.db.file).length + 1), ...stat, note: '同一用户/同一宿主进程可读该文件；Windows 上 mode 0600 不形成隔离边界。' }
    try { fx.registry.closeAll() } catch { /* */ }
  }

  result.endedAt = new Date().toISOString()
  result.ok = true
} catch (error) {
  result.ok = false
  result.error = { message: String(error && error.message ? error.message : error), stack: error && error.stack ? String(error.stack).slice(0, 4000) : undefined }
}

const json = JSON.stringify(result, null, 2) + '\n'
if (OUT) { mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, json, 'utf8') }
process.stdout.write('PROBE_RESULT ' + JSON.stringify({ ok: result.ok, out: OUT || null, error: result.error && result.error.message, sourceHashes: result.sourceHashes, scenarios: Object.keys(result.scenarios) }) + '\n')
process.exit(result.ok ? 0 : 1)
