// Bot 统一迭代 I1：旧 PM → 成员/任职映射、版本化绑定、统一 actor 与撤权（2026-12-20）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import * as project from '../../host/project.js'
import { handleControlPost } from '../../host/control-http.js'
import { pmEnsure, buildSnapshot } from '../../host/snapshot.js'
import { resolveActor, resetActorCache, findPmSession } from '../../host/orchestration.js'
import {
  PM_ROLE, pmBotIdFor, ensureDefaultPmBot, getActiveAppointment, getActiveBindingForBot, listBotBindings, listAppointments,
  listProjectBots, resolveSessionMember, findBotMainSessionRow, findPmMainSessionRow, preflightBotUnification,
  applyBotUnification,
} from '../../host/bot-membership.js'
import { createMemoryStore } from '../../memory/store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb(projectId = 'p1') {
  const root = mkdtempSync(join(HERE, '.tmp-i1-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId, projectName: projectId, root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}
function responders() {
  return {
    sendJson: (status, payload) => { responders.last = { status, payload } },
    sendError: (error) => { responders.last = { status: error.status || 400, payload: error } },
  }
}
function actorDeps(db, root) {
  return {
    ctx: {}, store,
    registry: { rootForWorkspace: () => ({ root, workspaceId: 'ws' }), open: () => db },
  }
}
function agentOf(dshSessionId, preset, cwd) {
  return { session: { id: dshSessionId, header: { cwd, agentPreset: preset, origin: 'project' } } }
}

test('I1 新项目默认成员：PM Bot 身份稳定，服务端预留唯一创建权，回调幂等且保留单会话', () => {
  const { db, cleanup } = newDb('p-new')
  try {
    const defaultPm = ensureDefaultPmBot(db)
    assert.equal(defaultPm.bot.id, pmBotIdFor('p-new'))
    assert.equal(defaultPm.bot.displayName, '项目经理')
    assert.equal(defaultPm.appointment.role, PM_ROLE)
    assert.equal(defaultPm.appointment.botId, defaultPm.bot.id)
    assert.equal(getActiveBindingForBot(db, defaultPm.bot.id), undefined, '新项目允许零主会话')
    const plane = controlPlaneFor(db)
    assert.ok(plane.botRegistry.get(defaultPm.bot.id), '默认 PM 出现在项目 Bot Registry 中')

    const r1 = plane.reserveBotSession({ botId: defaultPm.bot.id })
    assert.equal(r1.mode, 'provisioning')
    assert.equal(r1.created, true)
    assert.ok(r1.binding.credential)
    const revAfterReserve = db.revision()
    const r2 = plane.reserveBotSession({ botId: defaultPm.bot.id })
    assert.equal(r2.mode, 'provisioning')
    assert.equal(r2.created, false, '第二次预留不得成为创建者')
    assert.equal(r2.binding.id, r1.binding.id)
    assert.equal(r2.binding.credential, undefined, '非创建者不得拿到创建凭据')
    assert.equal(db.revision(), revAfterReserve, '重复预留不新增事件')

    // 回写必须带创建时拿到的 credential，且不能伪造其他 Bot。
    assert.throws(() => plane.completeBotSession({ botId: defaultPm.bot.id, credential: 'wrong', dshSessionId: 'dsh-pm-new' }), { code: 'NOT_FOUND' })
    assert.throws(() => plane.completeBotSession({ botId: 'someone-else', credential: r1.binding.credential, dshSessionId: 'dsh-pm-new' }), { code: 'INVALID' })
    const done = plane.completeBotSession({ botId: defaultPm.bot.id, credential: r1.binding.credential, dshSessionId: 'dsh-pm-new' })
    assert.equal(done.reused, false)
    assert.equal(done.binding.status, 'active')
    assert.equal(done.session.kind, 'pm', '默认 PM Bot 的首个主会话仍是一条 kind=pm 行，不另建 kind=bot 副本')
    assert.equal(done.session.name, '项目办公室')
    assert.equal(done.session.dshSessionId, 'dsh-pm-new')
    assert.equal(JSON.parse(db.db.prepare('SELECT context_json FROM sessions WHERE id=?').get(done.session.id).context_json).botId, defaultPm.bot.id)
    assert.equal(store.listSessions(db, { kind: 'pm', status: 'active' }).length, 1)
    assert.equal(store.listSessions(db, { kind: 'bot' }).length, 0)
    const revAfterComplete = db.revision()
    const replay = plane.completeBotSession({ botId: defaultPm.bot.id, credential: r1.binding.credential, dshSessionId: 'dsh-pm-new' })
    assert.equal(replay.reused, true)
    assert.equal(replay.session.id, done.session.id)
    assert.equal(db.revision(), revAfterComplete, '重复回调只确认已有结果，不再写事件/会话')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM bot_main_bindings WHERE bot_id=?').get(defaultPm.bot.id).n, 1)
    assert.equal(pmEnsure(db).dshSessionId, 'dsh-pm-new')
    assert.equal(findPmMainSessionRow(db).id, done.session.id)
    assert.equal(plane.snapshot().botSessions.find((row) => row.botId === defaultPm.bot.id).dshSessionId, 'dsh-pm-new')
    assert.equal(plane.snapshot().bots.find((bot) => bot.id === defaultPm.bot.id).projectMember, true)
    assert.deepEqual(plane.snapshot().appointments.filter((a) => a.status === 'active').map((a) => a.botId), [defaultPm.bot.id])
  } finally { cleanup() }
})

test('I1 旧 PM 映射：预检零写入、冲突阻断、版本校验、显式提交幂等且不改旧行/不复制消息', () => {
  const { db, cleanup } = newDb('p-legacy')
  try {
    const old = store.createSession(db, { kind: 'pm', role: 'PM', dshSessionId: 'dsh-legacy-pm', context: { source: 'project-workbench' } })
    const rawBefore = db.db.prepare('SELECT * FROM sessions WHERE id=?').get(old.id)
    const rev0 = db.revision()
    const pre = preflightBotUnification(db)
    assert.equal(pre.ok, true)
    assert.equal(pre.actions.length, 1)
    assert.equal(pre.actions[0].kind, 'map-legacy-pm')
    assert.equal(pre.actions[0].botId, pmBotIdFor('p-legacy'))
    assert.equal(pre.actions[0].sessionId, old.id)
    assert.equal(db.revision(), rev0, '预检无事件')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM project_bots').get().n, 0, '预检不分配身份')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM project_appointments').get().n, 0)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM bot_main_bindings').get().n, 0)

    assert.throws(() => applyBotUnification(db, { apply: true }), { code: 'MISSING_PREREQUISITE' })
    assert.throws(() => applyBotUnification(db, { apply: true, expectedRevision: rev0 + 99 }), { code: 'CONFLICT' })
    assert.equal(db.revision(), rev0)

    const applied = applyBotUnification(db, { apply: true, expectedRevision: rev0 })
    assert.equal(applied.applied, true)
    assert.equal(applied.changed, 1)
    const rawAfter = db.db.prepare('SELECT * FROM sessions WHERE id=?').get(old.id)
    assert.deepEqual(rawAfter, rawBefore, '旧 PM 行（id/名称/DSH ID/kind/状态/上下文）原样保留')
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM sessions WHERE kind='pm'").get().n, 1, '没有为同一个会话插入 kind=bot 副本')
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM sessions WHERE kind='bot'").get().n, 0)
    const bot = listProjectBots(db).find((item) => item.id === pmBotIdFor('p-legacy'))
    assert.equal(bot.legacyPmSessionId, old.id)
    const binding = getActiveBindingForBot(db, bot.id)
    assert.equal(binding.sessionId, old.id)
    assert.equal(binding.dshSessionId, 'dsh-legacy-pm')
    assert.equal(getActiveAppointment(db, PM_ROLE).botId, bot.id)
    assert.ok(db.listEvents({ kinds: ['project/bot-appointed', 'bot/session-bound', 'bot/unification-migrated'] }).length >= 3)

    const revisionAfter = db.revision()
    const again = preflightBotUnification(db)
    assert.equal(again.actions.length, 0, '第二次盘点无待办')
    assert.ok(again.info.some((item) => item.code === 'ALREADY_MAPPED'))
    const noop = applyBotUnification(db, { apply: true, expectedRevision: revisionAfter })
    assert.equal(noop.applied, false)
    assert.equal(noop.changed, 0)
    assert.equal(db.revision(), revisionAfter, '重复提交零事件、零增量')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM project_bots').get().n, 1)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM project_appointments').get().n, 1)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM bot_main_bindings').get().n, 1)

    const plane = controlPlaneFor(db)
    assert.ok(plane.snapshot().bots.some((item) => item.id === bot.id && item.appointments.includes(PM_ROLE)))
    assert.deepEqual(plane.snapshot().botSessions.map((row) => [row.botId, row.dshSessionId]), [[bot.id, 'dsh-legacy-pm']])
  } finally { cleanup() }
})

test('I1 冲突阻断：多个 active 旧 PM / 旧 PM 与另一任职并存 / 普通 Bot 多主会话，均不授予权限也不写映射', () => {
  const { db, cleanup } = newDb('p-conflict')
  try {
    const first = store.createSession(db, { kind: 'pm', role: 'PM', dshSessionId: 'dsh-pm-a' })
    db.db.prepare("INSERT INTO sessions(id, project_id, name, kind, role, dsh_session_id, status, started_at, context_json) VALUES ('sess-pm-b',?, '旧PM二', 'pm', 'PM', 'dsh-pm-b', 'active', ?, '{}')")
      .run(db.projectId, new Date(Date.now() + 1000).toISOString())
    const rev = db.revision()
    const pre = preflightBotUnification(db)
    assert.equal(pre.ok, false)
    assert.ok(pre.conflicts.some((c) => c.code === 'MULTIPLE_ACTIVE_PM'))
    assert.equal(pre.actions.length, 0)
    assert.throws(() => applyBotUnification(db, { apply: true, expectedRevision: rev }), { code: 'CONFLICT' })
    assert.equal(db.revision(), rev)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM project_bots').get().n, 0)
    // 两个旧 PM 都不会被解析成在任 PM 工具 actor。
    const deps = actorDeps(db, '/legacy-conflict')
    resetActorCache()
    assert.notEqual(resolveActor(deps, agentOf('dsh-pm-a', 'project-office', '/legacy-conflict')).kind, 'pm')
    assert.equal(findPmMainSessionRow(db), undefined)
    // 清掉第二个坏行，换成「旧 PM 仍 active，但任职已指给另一个 Bot」。
    db.db.prepare("DELETE FROM sessions WHERE id='sess-pm-b'").run()
    ensureDefaultPmBot(db)
    store.createSession(db, { kind: 'bot', name: 'Bot主会话-other', role: 'bot-main', dshSessionId: 'dsh-other', context: { botId: 'other-bot', botRole: 'main' } })
    db.db.prepare("UPDATE project_appointments SET status='ended', ended_at=? WHERE status='active'").run(new Date().toISOString())
    db.db.prepare("INSERT INTO project_appointments(project_id,role,bot_id,generation,status,appointed_by,appointed_at) VALUES (?,'PM','other-bot',2,'active','test',?)").run(db.projectId, new Date().toISOString())
    const pre2 = preflightBotUnification(db)
    assert.ok(pre2.conflicts.some((c) => c.code === 'LEGACY_PM_WITH_OTHER_APPOINTMENT'))
    assert.equal(resolveSessionMember(db, store.getSession(db, first.id)), undefined, '关系冲突的旧 PM 行不授予 PM')
    assert.throws(() => applyBotUnification(db, { apply: true, expectedRevision: db.revision() }), { code: 'CONFLICT' })

    // 新库中普通 Bot 的两条 active 主会话：预检报冲突，客户端也应阻断。
    const b = newDb('p-chat-conflict')
    try {
      const one = store.createSession(b.db, { kind: 'bot', name: 'Bot主会话-x1', role: 'bot-main', dshSessionId: 'dsh-x1', context: { botId: 'x-bot', botRole: 'main' } })
      store.createSession(b.db, { kind: 'bot', name: 'Bot主会话-x2', role: 'bot-main', dshSessionId: 'dsh-x2', context: { botId: 'x-bot', botRole: 'main' } })
      const preX = preflightBotUnification(b.db)
      assert.ok(preX.conflicts.some((c) => c.code === 'MULTIPLE_ACTIVE_BOT_SESSIONS'))
      assert.equal(one.kind, 'bot')
    } finally { b.cleanup() }
  } finally { cleanup() }
})

test('I1 统一 actor 与最小权限：旧 PM、被任命 Bot 主会话、普通 Bot、任务/QA 各自解析；撤权/结束后不能续命', () => {
  const { db, cleanup } = newDb('p-actor')
  try {
    const deps = actorDeps(db, '/p-actor')
    resetActorCache()
    // 旧 PM 未迁移：兼容解析绑定到项目默认 PM Bot，工具面仍是 PM（不因缺新表而断历史项目）。
    const legacy = store.createSession(db, { kind: 'pm', role: 'PM', dshSessionId: 'dsh-legacy', context: { source: 'project-workbench' } })
    const oldActor = resolveActor(deps, agentOf('dsh-legacy', 'project-office', '/p-actor'))
    assert.equal(oldActor.kind, 'pm')
    assert.equal(oldActor.originKind, 'pm')
    assert.equal(oldActor.botId, pmBotIdFor('p-actor'))
    assert.deepEqual(oldActor.appointmentRoles, [PM_ROLE])
    assert.equal(oldActor.mainSession, true)
    assert.equal(oldActor.session.id, legacy.id)

    // 普通 Bot 主会话不会被显示名/preset 提权。
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'team-bot', displayName: '项目经理', capabilities: [{ domain: 'general', taskTypes: ['implement'], tools: ['*'] }] })
    const bound = plane.bindBotSession({ botId: 'team-bot', dshSessionId: 'dsh-team' })
    const plain = resolveActor(deps, agentOf('dsh-team', 'project-task', '/p-actor'))
    assert.equal(plain.kind, 'bot', '未任命的同名 Bot 没有 PM 工具面')
    assert.equal(plain.botId, 'team-bot')
    assert.deepEqual(plain.appointmentRoles, [])
    assert.equal(plain.mainSession, true)

    // 任务/QA 的 Run 哪怕使用同一个 Bot identity，也只是执行会话，不带主会话任职。
    const task = store.createSession(db, { kind: 'task', name: '码农-refund-实现', role: '码农', sliceId: (() => {
      db.db.prepare('INSERT INTO slices(id,project_id,type,key,title,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
        .run('sl-i1', db.projectId, 'workitem', 'refund', '退款', 'in_progress', new Date().toISOString(), new Date().toISOString())
      return 'sl-i1'
    })(), dshSessionId: 'dsh-task', context: { botId: 'team-bot', botRole: 'run' } })
    const taskActor = resolveActor(deps, agentOf('dsh-task', 'project-task', '/p-actor'))
    assert.equal(taskActor.kind, 'task')
    assert.equal(taskActor.botId, 'team-bot')
    assert.equal(taskActor.mainSession, false)
    assert.deepEqual(taskActor.appointmentRoles, [])
    const qa = store.createSession(db, { kind: 'qa', name: '验收-refund-复验', role: '测试', sliceId: 'sl-i1', dshSessionId: 'dsh-qa', context: { botId: 'team-bot', botRole: 'run' } })
    const qaActor = resolveActor(deps, agentOf('dsh-qa', 'project-qa', '/p-actor'))
    assert.equal(qaActor.kind, 'qa')
    assert.equal(qaActor.mainSession, false)
    assert.equal(qaActor.appointmentRoles.includes(PM_ROLE), false)
    assert.equal(task.id !== qa.id, true)

    // 正式把任职切到 team-bot（旧 PM 必须先让位，实际路径由下方交接验证）；普通 Bot 主会话成为 PM。
    db.db.prepare("UPDATE project_appointments SET status='ended', ended_at=? WHERE status='active'").run(new Date().toISOString())
    db.db.prepare("INSERT INTO project_appointments(project_id,role,bot_id,generation,status,appointed_by,appointed_at) VALUES (?,'PM','team-bot',2,'active','test',?)").run(db.projectId, new Date().toISOString())
    store.endSession(db, { id: legacy.id, status: 'ended' })
    const appointed = resolveActor(deps, agentOf('dsh-team', 'project-task', '/p-actor'))
    assert.equal(appointed.kind, 'pm', '服务端任职把该 Bot 主会话提升为 PM actor')
    assert.equal(appointed.botId, 'team-bot')
    assert.deepEqual(appointed.appointmentRoles, [PM_ROLE])
    assert.equal(findBotMainSessionRow(db, 'team-bot').id, bound.id)
    assert.equal(findPmMainSessionRow(db).id, bound.id)
    // 旧会话结束即降为只读 ended，即使旧缓存还在也不能继续管理操作。
    const dead = resolveActor(deps, agentOf('dsh-legacy', 'project-office', '/p-actor'))
    assert.equal(dead.kind, 'ended')
    assert.equal(dead.appointmentRoles, undefined)
    // 撤权立即生效（同一缓存键重新解析，不需要等 TTL）。
    db.db.prepare("UPDATE project_appointments SET status='ended', ended_at=? WHERE status='active'").run(new Date().toISOString())
    const revoked = resolveActor(deps, agentOf('dsh-team', 'project-task', '/p-actor'))
    assert.equal(revoked.kind, 'bot')
    assert.deepEqual(revoked.appointmentRoles, [])
    assert.equal(findPmSession(deps, db), undefined)
  } finally { cleanup() }
})

test('I1 PM 会话轮换 ≠ 更换 PM 身份：同 Bot 新绑定替代旧会话，旧行/旧绑定保留', () => {
  const { db, cleanup } = newDb('p-rotate')
  try {
    const a = project.bindPmSession(db, { dshSessionId: 'dsh-pm-a' })
    const botId = pmBotIdFor('p-rotate')
    const appt1 = getActiveAppointment(db, PM_ROLE)
    const b1 = getActiveBindingForBot(db, botId)
    assert.equal(b1.sessionId, a.id)
    const b = project.bindPmSession(db, { dshSessionId: 'dsh-pm-b' })
    assert.notEqual(b.id, a.id)
    assert.equal(getActiveAppointment(db, PM_ROLE).generation, appt1.generation, '任职仍是同一 Bot，不新增/不更换任命')
    const b2 = getActiveBindingForBot(db, botId)
    assert.equal(b2.sessionId, b.id)
    assert.equal(b2.generation, b1.generation + 1)
    assert.equal(b2.previousBindingId, b1.id)
    const all = listBotBindings(db, { botId })
    const oldBinding = all.find((item) => item.id === b1.id)
    assert.equal(oldBinding.status, 'retired')
    assert.equal(oldBinding.sessionId, a.id, '旧绑定保留旧会话引用')
    assert.equal(store.getSession(db, a.id).status, 'ended')
    assert.equal(store.getSession(db, a.id).dshSessionId, 'dsh-pm-a')
    assert.equal(listBotMainSessionsFor(db, botId).length, 1)
    function listBotMainSessionsFor(targetDb, id) { return controlPlaneFor(targetDb).snapshot().botSessions.filter((row) => row.botId === id) }
  } finally { cleanup() }
})

test('I1 控制面 HTTP 迁移入口：默认干跑；显式版本提交可审计；旧快照入口仍返回原 PM', async () => {
  const { db, cleanup } = newDb('p-http')
  try {
    store.createSession(db, { kind: 'pm', role: 'PM', dshSessionId: 'dsh-http-old' })
    const { sendJson, sendError } = responders()
    await handleControlPost(db, { action: 'bot-unification-preflight' }, sendJson, sendError)
    assert.equal(responders.last.status, 200)
    assert.equal(responders.last.payload.preflight.actions.length, 1)
    assert.equal(db.revision(), 1)
    await handleControlPost(db, { action: 'migrate-bot-unification' }, sendJson, sendError)
    assert.equal(responders.last.payload.result.applied, undefined)
    assert.equal(responders.last.payload.result.dryRun, true)
    assert.equal(db.revision(), 1, '未显式 apply 不写入')
    const rev = responders.last.payload.result.revision
    await handleControlPost(db, { action: 'migrate-bot-unification', apply: true, expectedRevision: rev }, sendJson, sendError)
    assert.equal(responders.last.status, 200, JSON.stringify(responders.last.payload))
    assert.equal(responders.last.payload.result.applied, true)
    assert.ok(db.revision() > rev)
    assert.equal(pmEnsure(db).dshSessionId, 'dsh-http-old')
    const snap = buildSnapshot(db, { root: '/p-http' })
    assert.equal(snap.pm.dshSessionId, 'dsh-http-old')
    assert.ok(Array.isArray(snap.sessions))
    const room = controlPlaneFor(db).snapshot()
    assert.equal(room.botSessions.length, 1)
    assert.equal(room.botSessions[0].botId, pmBotIdFor('p-http'))
  } finally { cleanup() }
})

test('I1 旧项目注册的普通 Bot 随迁移成为项目成员，保留能力但不获得 PM 任职', () => {
  const { db, cleanup } = newDb('p-legacy-bot')
  try {
    // 旧库只有 meta 里的项目级 BotProfile，没有 project_bots 行。
    db.setMeta('bots.profiles', JSON.stringify([{ id: 'ui-bot', displayName: '界面专家', status: 'active', capabilities: [{ domain: 'ui', taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' }] }]))
    const old = store.createSession(db, { kind: 'pm', role: 'PM', dshSessionId: 'dsh-old-pm' })
    const pre = preflightBotUnification(db)
    assert.equal(pre.ok, true)
    assert.ok(pre.actions.some((a) => a.kind === 'map-legacy-pm' && a.sessionId === old.id))
    assert.ok(pre.actions.some((a) => a.kind === 'adopt-legacy-bot' && a.botId === 'ui-bot' && a.status === 'active'))
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM project_bots').get().n, 0, '预检仍零写入')
    const applied = applyBotUnification(db, { apply: true, expectedRevision: pre.revision })
    assert.equal(applied.changed, 2)
    const ui = listProjectBots(db).find((b) => b.id === 'ui-bot')
    assert.equal(ui.source, 'legacy-project')
    assert.equal(ui.displayName, '界面专家')
    assert.equal(ui.config.capabilities[0].domain, 'ui')
    const appts = listAppointments(db).filter((a) => a.status === 'active')
    assert.equal(appts.length, 1)
    assert.equal(appts[0].botId, pmBotIdFor('p-legacy-bot'))
    assert.equal(appts.some((a) => a.botId === 'ui-bot'), false, '普通 Bot 不因迁移获得 PM')
    assert.ok(db.listEvents({ kinds: ['bot/member-adopted'] }).some((e) => e.subjectId === 'ui-bot'))
    const plane = controlPlaneFor(db)
    assert.ok(plane.snapshot().bots.some((b) => b.id === 'ui-bot' && b.projectMember === true && !b.appointments.includes('PM')))
    const rev = db.revision()
    assert.equal(applyBotUnification(db, { apply: true, expectedRevision: rev }).applied, false, '采纳后重跑零增量')
  } finally { cleanup() }
})

test('I1 项目隔离：两个项目复用同一 botId 时，记忆条目与统一成员解析互不串库', () => {
  const a = newDb('project-a')
  const b = newDb('project-b')
  try {
    const sa = createMemoryStore(a.db)
    const sb = createMemoryStore(b.db)
    sa.write({ botId: 'same-bot', path: 'notes/private-a', content: 'PROJECT-A-ONLY', summary: 'a', actorKind: 'human', actorId: 'human' })
    assert.equal(sa.listEntries('same-bot').length, 1)
    assert.equal(sb.listEntries('same-bot').length, 0, '项目 B 看不到 A 的记忆')
    store.createSession(a.db, { kind: 'bot', name: 'Bot主会话-same', role: 'bot-main', dshSessionId: 'dsh-a', context: { botId: 'same-bot', botRole: 'main' } })
    store.createSession(b.db, { kind: 'bot', name: 'Bot主会话-same', role: 'bot-main', dshSessionId: 'dsh-b', context: { botId: 'same-bot', botRole: 'main' } })
    assert.equal(resolveSessionMember(a.db, store.findSessionByDshId(a.db, 'dsh-a')).botId, 'same-bot')
    assert.equal(resolveSessionMember(b.db, store.findSessionByDshId(b.db, 'dsh-b')).botId, 'same-bot')
    assert.equal(findBotMainSessionRow(a.db, 'same-bot').dshSessionId, 'dsh-a')
    assert.equal(findBotMainSessionRow(b.db, 'same-bot').dshSessionId, 'dsh-b')
    assert.equal(listBotMainSessionsFor(a.db).length, 1)
    assert.equal(listBotMainSessionsFor(b.db).length, 1)
    function listBotMainSessionsFor(db) { return controlPlaneFor(db).snapshot().botSessions }
  } finally { a.cleanup(); b.cleanup() }
})
