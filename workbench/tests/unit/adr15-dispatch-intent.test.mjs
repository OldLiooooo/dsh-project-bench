// ADR-0015 T14/T17：意图 revision/依赖版本/影响范围/任职边界，以及实存全字段派单摘要与幂等。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as leases from '../../host/leases.js'
import * as projectApi from '../../host/project.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { executeUnifiedDispatch, getDispatchRequest, normalizeDispatchPayload, dispatchPayloadHash } from '../../host/unified-dispatch.js'
import { addIntent, replaceIntent, cancelIntent, recordIntent, getIntent, listIntents, getAffectedDownstream, assertIntentRunnable, reviewIntent, captureAuthority, assertCurrentAuthority, currentAppointmentGeneration } from '../../application/intent-service.js'
import { resetLeases } from '../../workspaces/lease.js'
import { createDispatchGitRepo } from '../fixtures/dispatch-git-sandbox.mjs'
import { sha256 } from '../../host/util.js'

function intentEnv(id = 'p-intent') {
  const base = mkdtempSync(join(tmpdir(), 'wb-intent-'))
  const db = new ProjectDb(join(base, 'project.db'), { projectId: id, projectName: id, root: base })
  return { base, db, cleanup() { try { db.close() } catch { /* */ } rmSync(base, { recursive: true, force: true }) } }
}
const P = (db) => db.projectId
const add = (db, extra) => addIntent(db, { projectId: P(db), workItemId: 'wi-root', requestedAction: '实现', ...extra })

test('ADR15/T14 意图新增/替换/取消：不可变 revision、显式 expectedRevision、变更只暂停受影响下游，复核重新锁版', () => {
  const env = intentEnv()
  try {
    const a = add(env.db, { intentId: 'intent-a', scope: { files: ['src/a.js'] }, requestedAction: '新增 A', criteriaRevision: 'crit-1', targetRef: 'refs/heads/dsh/a' })
    assert.equal(a.currentRevision, 1); assert.equal(a.projectId, 'p-intent'); assert.equal(a.revisions.length, 1)
    assert.equal(a.revisions[0].action, 'add'); assert.equal(a.revisions[0].scope.files[0], 'src/a.js')
    const b = add(env.db, { intentId: 'intent-b', workItemId: 'wi-b', dependencies: [{ intentId: 'intent-a', revision: 1 }] })
    const c = add(env.db, { intentId: 'intent-c', workItemId: 'wi-c', dependencies: [{ intentId: 'intent-b', revision: 1 }] })
    const independent = add(env.db, { intentId: 'intent-d', workItemId: 'wi-d' })
    assert.deepEqual(b.dependencies, [{ intentId: 'intent-a', revision: 1 }], '依赖锁定到具体上游 revision')
    assert.equal(listIntents(env.db, { paused: true }).length, 0)
    assert.doesNotThrow(() => assertIntentRunnable(env.db, 'intent-a', 1))
    assert.doesNotThrow(() => assertIntentRunnable(env.db, 'intent-c', 1))
    const a2 = replaceIntent(env.db, { projectId: 'p-intent', intentId: 'intent-a', expectedRevision: 1, requestedAction: '替换 A', targetRef: 'refs/heads/dsh/a2', scope: { files: ['src/a2.js'] }, criteriaRevision: 'crit-2' })
    assert.equal(a2.currentRevision, 2); assert.equal(a2.revisions.length, 2)
    assert.equal(a2.revisions[0].revision, 1); assert.equal(a2.revisions[0].requestedAction, '新增 A', '历史 revision 不可变')
    assert.equal(a2.revisions[1].action, 'replace'); assert.equal(a2.revisions[1].replacesRevision, 1); assert.equal(a2.requestedAction, '替换 A')
    assert.deepEqual(getAffectedDownstream(env.db, 'intent-a').sort(), ['intent-b', 'intent-c'])
    const b1 = getIntent(env.db, 'intent-b'); const c1 = getIntent(env.db, 'intent-c'); const d1 = getIntent(env.db, 'intent-d')
    assert.equal(b1.paused, true); assert.equal(c1.paused, true); assert.equal(d1.paused, false, '影响范围外不暂停')
    assert.equal(b1.currentRevision, 1, '仅标记受影响，不伪造下游内容版本')
    assert.ok(b1.pauseReasons.includes('UPSTREAM_CHANGED')); assert.equal(b1.affectedBy[0].intentId, 'intent-a'); assert.equal(b1.affectedBy[0].toRevision, 2)
    assert.equal(c1.affectedBy[0].via, 'intent-b', '传递影响保留直接上游')
    assert.throws(() => assertIntentRunnable(env.db, 'intent-b', 1), (e) => e.code === 'INTENT_PAUSED')
    assert.throws(() => assertIntentRunnable(env.db, 'intent-c', 1), (e) => e.code === 'INTENT_PAUSED')
    assert.doesNotThrow(() => assertIntentRunnable(env.db, 'intent-d', 1), '无关下游继续运行')
    assert.doesNotThrow(() => assertIntentRunnable(env.db, 'intent-a', 2), '上游新版本可执行')
    assert.equal(env.db.listEvents({ kinds: ['intent/affected'] }).length, 2)
    // 新 PM 复核 B：显式重新锁定 A 的当前 v2；B 自己解除暂停，C 仍待复核（除非再次复核）。
    const b2 = reviewIntent(env.db, { intentId: 'intent-b', expectedRevision: 1, reviewedBy: 'new-pm', botId: 'new-pm', appointmentGeneration: 1 })
    assert.equal(b2.currentRevision, 2); assert.equal(b2.paused, false); assert.equal(b2.revisions[1].action, 'replace'); assert.equal(b2.revisions[1].source, 'review')
    assert.deepEqual(b2.dependencies, [{ intentId: 'intent-a', revision: 2 }])
    assert.equal(getIntent(env.db, 'intent-c').paused, true, 'B 的重新确认不能自动替 C 复核')
    assert.equal(getIntent(env.db, 'intent-c').dependencies[0].revision, 1)
    assert.throws(() => assertIntentRunnable(env.db, 'intent-c', 1), (e) => e.code === 'INTENT_PAUSED')
    const c2 = reviewIntent(env.db, { intentId: 'intent-c', expectedRevision: 1, reviewedBy: 'new-pm', botId: 'new-pm', appointmentGeneration: 1 })
    assert.deepEqual(c2.dependencies, [{ intentId: 'intent-b', revision: 2 }]); assert.equal(c2.paused, false)
    assert.doesNotThrow(() => assertIntentRunnable(env.db, 'intent-c', 2))
    // 上游取消：新 revision；依赖者全部再暂停，且不能通过确认把已取消上游当作可用依赖。
    const a3 = cancelIntent(env.db, { intentId: 'intent-a', expectedRevision: 2, reason: '用户撤销' })
    assert.equal(a3.currentRevision, 3); assert.equal(a3.status, 'cancelled'); assert.equal(a3.revisions[2].action, 'cancel'); assert.equal(a3.revisions[2].replacesRevision, 2)
    assert.throws(() => assertIntentRunnable(env.db, 'intent-a', 2), (e) => e.code === 'INTENT_CANCELLED')
    assert.equal(getIntent(env.db, 'intent-b').paused, true); assert.equal(getIntent(env.db, 'intent-c').paused, true); assert.equal(getIntent(env.db, 'intent-d').paused, false)
    assert.throws(() => reviewIntent(env.db, { intentId: 'intent-b', expectedRevision: 2 }), (e) => e.code === 'UPSTREAM_CANCELLED')
    assert.throws(() => replaceIntent(env.db, { intentId: 'intent-a', expectedRevision: 3, requestedAction: '复活' }), (e) => e.code === 'CONFLICT')
    assert.throws(() => add(env.db, { intentId: 'intent-x', dependencies: [{ intentId: 'intent-a', revision: 3 }] }), (e) => e.code === 'UPSTREAM_CANCELLED')
    // 显式版本校验：缺 expectedRevision / 过期修订都不能静默覆盖。
    assert.throws(() => replaceIntent(env.db, { intentId: 'intent-d', requestedAction: '偷偷改' }), (e) => e.code === 'MISSING_PREREQUISITE')
    assert.throws(() => replaceIntent(env.db, { intentId: 'intent-d', expectedRevision: 9, requestedAction: '错版本' }), (e) => e.code === 'CONFLICT' && e.details.code === 'INTENT_REVISION_CONFLICT')
    assert.throws(() => cancelIntent(env.db, { intentId: 'intent-d', expectedRevision: 0 }), (e) => e.code === 'CONFLICT')
    assert.equal(getIntent(env.db, 'intent-d').currentRevision, 1, '被拒操作不改 revision')
    assert.deepEqual(getIntent(env.db, 'intent-a').revisions.map((r) => r.action), ['add', 'replace', 'cancel'])
    assert.throws(() => recordIntent(env.db, { action: 'guess', intentId: 'intent-d' }), { code: 'INVALID' })
    assert.throws(() => recordIntent(env.db, { intentId: 'intent-d', expectedRevision: 1 }), { code: 'INVALID' })
  } finally { env.cleanup() }
})

test('ADR15/T14 依赖无环与项目隔离：自环/两节点/多节点环拒绝且零写入；未知项目/跨项目/缺依赖拒绝', () => {
  const env = intentEnv('p-cycle')
  try {
    const before = env.db.revision()
    assert.throws(() => add(env.db, { intentId: 'self', dependencies: [{ intentId: 'self', revision: 1 }] }), (e) => e.code === 'DEPENDENCY_CYCLE' && e.details.cycle.length >= 2)
    add(env.db, { intentId: 'base', requestedAction: '根' })
    add(env.db, { intentId: 'left', dependencies: [{ intentId: 'base', revision: 1 }] })
    add(env.db, { intentId: 'right', dependencies: [{ intentId: 'left', revision: 1 }] })
    const revBefore = env.db.revision()
    assert.throws(() => replaceIntent(env.db, { intentId: 'base', expectedRevision: 1, dependencies: [{ intentId: 'right', revision: 1 }] }), (e) => e.code === 'DEPENDENCY_CYCLE' && e.details.cycle.includes('base') && e.details.cycle.includes('right'))
    assert.equal(env.db.revision(), revBefore, '拒绝依赖环时不留部分变更/事件')
    assert.equal(getIntent(env.db, 'base').currentRevision, 1); assert.deepEqual(getIntent(env.db, 'base').dependencies, [])
    assert.throws(() => add(env.db, { intentId: 'left2', dependencies: [{ intentId: 'missing', revision: 1 }] }), (e) => e.code === 'NOT_FOUND')
    assert.throws(() => add(env.db, { intentId: 'badrev', dependencies: [{ intentId: 'base', revision: 99 }] }), (e) => e.code === 'NOT_FOUND')
    assert.throws(() => add(env.db, { intentId: 'noproj', projectId: undefined }), (e) => e.code === 'UNKNOWN_PROJECT')
    assert.throws(() => add(env.db, { intentId: 'noproj2', projectId: 'project-other' }), (e) => e.code === 'CROSS_PROJECT_INTENT')
    assert.throws(() => add(env.db, { intentId: 'unknown', projectId: 'p-not-exist' }), (e) => e.code === 'CROSS_PROJECT_INTENT')
    assert.equal(getIntent(env.db, 'noproj2'), undefined); assert.equal(getIntent(env.db, 'noproj'), undefined)
    assert.equal(listIntents(env.db, { projectId: 'project-other' }).length, 0)
  } finally { env.cleanup() }
})

test('ADR15/T14 PM 轮换：冻结任职代次与主会话；旧任职/旧会话命令 DECISION_STALE，新 PM 可复核未变工作', async () => {
  const env = intentEnv('p-rotation')
  const at = new Date().toISOString()
  try {
    env.db.db.prepare("INSERT INTO project_appointments(project_id,role,bot_id,generation,status,appointed_by,appointed_at) VALUES (?, 'PM', ?, 1, 'active', 'test', ?)").run('p-rotation', 'old-pm', at)
    env.db.db.prepare("INSERT INTO bot_main_bindings(id,project_id,bot_id,session_id,dsh_session_id,status,generation,created_at,updated_at,activated_at) VALUES ('bind-old','p-rotation','old-pm','sess-old','dsh-old','active',1,?,?,?)").run(at, at, at)
    const oldAuthority = captureAuthority(env.db, { botId: 'old-pm', dshSessionId: 'dsh-old', session: { id: 'sess-old', dshSessionId: 'dsh-old' } })
    assert.equal(oldAuthority.appointmentGeneration, 1)
    assert.equal(assertCurrentAuthority(env.db, oldAuthority), true)
    const envOld = env.db.db.prepare("UPDATE project_appointments SET status='ended', ended_at=? WHERE project_id=? AND generation=1").run(at, 'p-rotation')
    assert.equal(Number(envOld.changes), 1)
    env.db.db.prepare("INSERT INTO project_appointments(project_id,role,bot_id,generation,status,appointed_by,appointed_at) VALUES (?, 'PM', ?, 2, 'active', 'test', ?)").run('p-rotation', 'new-pm', at)
    env.db.db.prepare("UPDATE bot_main_bindings SET status='retired', retired_at=? WHERE id='bind-old'").run(at)
    env.db.db.prepare("INSERT INTO bot_main_bindings(id,project_id,bot_id,session_id,dsh_session_id,status,generation,created_at,updated_at,activated_at) VALUES ('bind-new','p-rotation','new-pm','sess-new','dsh-new','active',1,?,?,?)").run(at, at, at)
    assert.equal(currentAppointmentGeneration(env.db).generation, 2)
    assert.throws(() => assertCurrentAuthority(env.db, oldAuthority), (e) => e.code === 'DECISION_STALE' && e.details.reason === 'APPOINTMENT_STALE')
    assert.throws(() => assertCurrentAuthority(env.db, { ...oldAuthority, appointmentGeneration: 2 }), (e) => e.code === 'DECISION_STALE' && e.details.reason === 'APPOINTMENT_BOT_CHANGED')
    assert.throws(() => assertCurrentAuthority(env.db, { ...oldAuthority, appointmentGeneration: 2, botId: 'new-pm' }), (e) => e.code === 'DECISION_STALE' && e.details.reason === 'PM_SESSION_CHANGED')
    assert.equal(assertCurrentAuthority(env.db, { appointmentGeneration: 2, botId: 'new-pm', dshSessionId: 'dsh-new' }), true, '新 PM 在任时可继续未变化工作')
    // 派单入口同样在写意图/启动前拒绝旧任职命令：零启动、零派单记录。
    const starts = []
    const fakeDb = env.db
    const actorOld = { kind: 'pm', db: fakeDb, root: env.base, cwd: env.base, dshSessionId: 'dsh-old', session: { id: 'sess-old', dshSessionId: 'dsh-old' }, botId: 'old-pm', appointmentGeneration: 1 }
    const ctx = { logger: { warn() {}, info() {} }, subagents: { startActivation: async (s) => { starts.push(s); return { id: s.childId } } } }
    await assert.rejects(executeUnifiedDispatch({ ctx, deps: { ctx, store, leases, project: projectApi }, actor: actorOld, parentAgent: { session: { id: 'dsh-old' } }, input: { source: 'pm-tool', requestKey: 'old-pm-command', mode: 'auto', workItemId: 'wi-x', risk: 'quick', action: '继续旧命令', brief: 'x' } }), (e) => e.code === 'DECISION_STALE' && e.details.reason === 'APPOINTMENT_STALE')
    assert.equal(starts.length, 0)
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n, 0)
    // 人的历史决定/意图不被换任抹掉：仍然可查，且新 PM 可按新代次记录后续意图。
    const kept = add(env.db, { intentId: 'historic', source: 'human', appointmentGeneration: 1, botId: 'old-pm' })
    assert.equal(getIntent(env.db, 'historic').revisions[0].requestedAction, '实现')
    const next = add(env.db, { intentId: 'after-rotation', botId: 'new-pm', appointmentGeneration: 2, requestedAction: '新 PM 复核后的下一步' })
    assert.equal(next.revisions[0].appointmentGeneration, 2)
  } finally { env.cleanup() }
})

test('ADR15/T17 dispatchPayloadHash：覆盖全部实存字段/嵌套约束，键序与 Set 规范化，任一字段变化摘要不同', () => {
  const base = {
    mode: 'auto', targetBotId: null, workItemId: 'wi-1', deliveryUnitId: 'du-1', taskType: 'implement', risk: 'standard', kind: 'implementation', role: '码农',
    provider: 'p', model: 'm', reasoningEffort: 'high', action: '实现', brief: '实现并自测', acceptance: '全部测试通过', prefer: ['bot-a', 'bot-b'], preferSet: new Set(['b', 'a']),
    domain: 'payment', goal: '目标', tools: ['read', 'write'], paths: ['src/**'], availability: { 'bot-a': true }, busyBots: ['bot-z'], conflictBots: ['bot-q'],
    grantedPaths: ['src/**'], dependencies: [{ intentId: 'i-1', revision: 2 }], exitCriteria: [{ id: 'AC1', text: '测试通过' }], constraints: { noForcePush: true, maxFiles: 3 },
    workItemType: 'implement', qaPreset: false, inputSnapshot: { doc: 'v3' }, workspace: { repoRoot: '/r', grantedPaths: ['a/**'] }, directionId: 'dir-1', roots: ['a', 'b'], flags: new Set(['x', 'y']),
  }
  const hash = dispatchPayloadHash(base)
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.equal(hash, dispatchPayloadHash(Object.fromEntries(Object.entries(base).reverse())), '键序不影响摘要')
  assert.equal(hash, dispatchPayloadHash({ ...base, preferSet: new Set(['a', 'b']), flags: new Set(['y', 'x']) }), 'Set 规范化排序')
  assert.notEqual(hash, dispatchPayloadHash({ ...base, prefer: ['bot-b', 'bot-a'] }), '有序列表的顺序是内容')
  for (const key of Object.keys(base)) {
    if (key === 'preferSet' || key === 'flags') continue
    const changed = { ...base, [key]: typeof base[key] === 'object' && base[key] !== null ? { ...base[key], zChanged: true } : (typeof base[key] === 'number' ? base[key] + 1 : String(base[key]) + '-changed') }
    if (Array.isArray(base[key])) changed[key] = [...base[key], { changed: true }]
    if (key === 'qaPreset') changed[key] = true
    if (key === 'directionId') changed[key] = 'dir-2'
    assert.notEqual(dispatchPayloadHash(changed), hash, '改字段 ' + key + ' 必须改变摘要')
  }
  // 以前未进入比较的执行字段，现在全部有区别。
  for (const [k, v] of Object.entries({ grantedPaths: ['src/other/**'], dependencies: [{ intentId: 'i-1', revision: 3 }], exitCriteria: [{ id: 'AC2' }], constraints: { noForcePush: false }, acceptance: '另一个验收', paths: ['docs/**'], tools: ['read'], domain: 'other', workItemType: 'qa', inputSnapshot: { doc: 'v4' }, workspace: { repoRoot: '/other' }, prefer: ['bot-c'], model: 'm2', provider: 'p2', reasoningEffort: 'low', risk: 'strict', role: '测试', kind: 'qa', action: '另一动作', brief: '另一说明' })) {
    assert.notEqual(dispatchPayloadHash({ ...base, [k]: v }), hash, k)
  }
  assert.equal(dispatchPayloadHash({ brief: 'x', requestKey: 'a' }), dispatchPayloadHash({ requestKey: 'b', brief: 'x' }), '幂等键本身不进入内容')
  assert.equal(dispatchPayloadHash(normalizeDispatchPayload({ brief: 'x', requestKey: 'a', ignoredUndefined: undefined })), dispatchPayloadHash({ brief: 'x' }), '规范化省略未提交的 undefined 字段')
})

function gitDispatchEnv(projectId, prefix) {
  const repo = createDispatchGitRepo(prefix)
  const db = new ProjectDb(join(repo.base, 'project', 'project.db'), { projectId, projectName: projectId, root: join(repo.base, 'project') })
  const pm = projectApi.bindPmSession(db, { dshSessionId: 'dsh-pm-' + projectId })
  const plane = controlPlaneFor(db)
  const starts = []
  const ctx = { logger: { warn() {}, info() {} }, subagents: { startActivation: async (spec) => { starts.push(spec); return { id: spec.childId, status: 'running', cwd: spec.cwd } } } }
  const deps = { ctx, store, leases, project: projectApi, registry: { open: () => db, rootForWorkspace: () => ({ root: repo.root, workspaceId: 'ws' }) } }
  const actor = { kind: 'pm', db, root: repo.root, cwd: repo.root, dshSessionId: pm.dshSessionId, rootInfo: { root: repo.root }, session: pm, botId: 'pm:' + projectId }
  plane.registerBot({ id: 'coder-a', displayName: 'A', capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] })
  const unit = plane.createUnit({ title: '方向 ' + projectId })
  const wi = plane.createWorkItem({ deliveryUnitId: unit.id, title: '实现 ' + projectId })
  const run = (input) => executeUnifiedDispatch({ ctx, deps, actor, parentAgent: { session: { id: pm.dshSessionId } }, input })
  return { repo, db, plane, unit, wi, starts, actor, run, cleanup() { resetLeases(); try { db.close() } catch { /* */ } repo.cleanup() } }
}

test('ADR15/T17 统一派单：同键同内容返当前状态不重启；改 grantedPaths/dependencies/exitCriteria/acceptance → REQUEST_CONTENT_CHANGED 且新增启动为零', async () => {
  const env = gitDispatchEnv('p-dispatch-hash', 'wb-adr15-hash-')
  try {
    const input = { source: 'pm-tool', requestKey: 'order-1', mode: 'auto', workItemId: env.wi.id, risk: 'quick', action: '实现订单', brief: '最小改动', acceptance: 'unit tests 通过', grantedPaths: ['README.md'], dependencies: [{ intentId: 'i-1', revision: 1 }], exitCriteria: [{ id: 'AC1', text: '测试通过' }], constraints: { noForcePush: true }, targetRef: 'refs/heads/dsh/order' }
    const first = await env.run(input)
    assert.equal(env.starts.length, 1)
    assert.equal(first.request.status, 'succeeded')
    // 摘要按完整请求（含 brief 原文）计算；持久化结果只保留 brief 的脱敏摘要，不接受从脱敏副本重算出原文哈希。
    const auditRequest = first.request.result.normalizedRequest
    assert.equal(first.request.payloadHash, dispatchPayloadHash(normalizeDispatchPayload({ ...auditRequest, brief: input.brief })), '原始完整请求（含 brief）的摘要可由原请求复核；落库副本已脱敏')
    assert.equal(auditRequest.brief.redacted, true)
    assert.equal(first.request.result.normalizedRequest.brief.digest, sha256(JSON.stringify(input.brief)))
    assert.equal(JSON.stringify(first.request.result).includes('最小改动'), false, '调度审计不落 brief 原文')
    assert.equal(first.request.result.normalizedRequest.exitCriteria[0].text, '测试通过', '约束/退出条件/路径/依赖均进入实存请求摘要')
    assert.equal(first.request.result.normalizedRequest.acceptance, 'unit tests 通过')
    const replay = await env.run({ ...input, prefer: undefined })
    assert.equal(replay.replayed, true); assert.equal(replay.created, false); assert.equal(replay.run.id, first.run.id)
    assert.equal(env.starts.length, 1, '同键同内容只返回当前记录，不重启宿主')
    // 宿主后来进入终态：重放返回的是当前状态，不是把历史启动成功解释成执行成功。
    store.endSession(env.db, { id: first.session.id, status: 'done' })
    const current = await env.run(input)
    assert.equal(current.run.status, 'succeeded'); assert.equal(current.session.status, 'done'); assert.equal(current.replayed, true); assert.equal(current.current, true)
    const changes = [
      { grantedPaths: ['src/other/**'] },
      { dependencies: [{ intentId: 'i-1', revision: 2 }] },
      { exitCriteria: [{ id: 'AC2', text: '还须 e2e' }] },
      { acceptance: '还须 e2e 通过' },
      { constraints: { noForcePush: true, maxFiles: 1 } },
      { targetRef: 'refs/heads/dsh/order-v2' },
      { paths: ['src/**'] },
      { workspace: { repoRoot: env.repo.root, grantedPaths: ['docs/**'] } },
    ]
    for (const patch of changes) {
      await assert.rejects(env.run({ ...input, ...patch }), (e) => e.code === 'REQUEST_CONTENT_CHANGED' && e.details.code === 'REQUEST_CONTENT_CHANGED' && e.details.requestKey === 'order-1' && e.details.existingHash === first.request.payloadHash && e.details.newHash !== first.request.payloadHash, JSON.stringify(Object.keys(patch)))
    }
    assert.equal(env.starts.length, 1, '任一派单字段变化均不重启（新增启动为零）')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n, 1)
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, 1)
    assert.equal(getDispatchRequest(env.db, 'order-1').payloadHash, first.request.payloadHash)
  } finally { env.cleanup() }
})

test('ADR15/T17 跨项目隔离与未知回执：同名键不合并、各自归属；unknown 同内容只报未知不重派，改字段内容冲突优先', async () => {
  const a = gitDispatchEnv('p-proj-a', 'wb-adr15-a-'); const b = gitDispatchEnv('p-proj-b', 'wb-adr15-b-')
  try {
    const base = { source: 'pm-tool', requestKey: 'same-key', mode: 'auto', risk: 'quick', action: '实现同名任务', brief: '同内容也不得跨项目合并', acceptance: 'ok', grantedPaths: ['README.md'] }
    const ra = await a.run({ ...base, workItemId: a.wi.id }); const rb = await b.run({ ...base, workItemId: b.wi.id })
    assert.equal(a.starts.length, 1); assert.equal(b.starts.length, 1)
    assert.notEqual(ra.request.id, rb.request.id); assert.notEqual(ra.run.id, rb.run.id)
    assert.equal(ra.request.result.projectId || ra.request.result.normalizedRequest.projectId, 'p-proj-a'); assert.equal(rb.request.result.normalizedRequest.projectId, 'p-proj-b')
    assert.equal(a.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n, 1)
    assert.equal(b.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n, 1)
    // unknown 回执：来自真实同键请求的规范化摘要与授权，状态未知时保持预占、不新启动。
    const b2 = b.plane.createWorkItem({ deliveryUnitId: b.unit.id, title: '回执丢失' })
    const lostInput = { source: 'pm-tool', requestKey: 'lost-receipt', mode: 'auto', workItemId: b2.id, risk: 'quick', action: '发布', brief: '发一次', acceptance: '回执未知', grantedPaths: ['README.md'], exitCriteria: [{ id: 'E1' }] }
    const authority = captureAuthority(b.db, b.actor)
    const normalized = normalizeDispatchPayload({ ...lostInput, requestKey: undefined, projectId: 'p-proj-b', workItemId: b2.id, deliveryUnitId: b.unit.id, mode: 'auto', taskType: 'implement', risk: 'quick', kind: 'implementation', role: '码农', source: 'pm-tool', authority })
    const lostHash = dispatchPayloadHash(normalized)
    const at = new Date().toISOString()
    b.db.db.prepare("INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,work_item_id,delivery_unit_id,status,chosen_bot_id,result_json,created_at,updated_at) VALUES (?,?,?,?, 'auto',?,?,'unknown','coder-a',?,?,?)").run('dr-lost', 'p-proj-b', 'lost-receipt', lostHash, b2.id, b.unit.id, JSON.stringify({ taskType: 'implement', risk: 'quick', kind: 'implementation', role: '码农', normalizedRequest: normalized, payloadVersion: 2 }), at, at)
    await assert.rejects(b.run(lostInput), (e) => e.code === 'HOST_START_UNKNOWN' && e.details.requestId === 'dr-lost' && e.details.status === 'unknown' && e.details.reservationHeld === true)
    assert.equal(b.starts.length, 1, '回执未知绝不重派')
    assert.equal(getDispatchRequest(b.db, 'lost-receipt').status, 'unknown')
    await assert.rejects(b.run({ ...lostInput, exitCriteria: [{ id: 'E2' }] }), (e) => e.code === 'REQUEST_CONTENT_CHANGED')
    assert.equal(b.starts.length, 1)
    await assert.rejects(b.run({ ...lostInput, requestKey: 'another-key', workItemId: b2.id }), (e) => e.code === 'CONFLICT' && e.details.inFlightStatus === 'unknown')
    assert.equal(b.starts.length, 1)
    assert.equal(a.db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests WHERE request_key=?').get('lost-receipt').n, 0, '另一项目仍完全隔离')
  } finally { a.cleanup(); b.cleanup() }
})
