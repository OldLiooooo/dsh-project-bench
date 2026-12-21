// UX P0 真 host 回归：显式重建主会话不得在预留阶段先退休旧绑定；complete 原子切换并保留历史。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { buildSnapshot, pmEnsure } from '../../host/snapshot.js'
import {
  ensureDefaultPmBot, getActiveBindingForBot, getActiveAppointment, listBotBindings, listBotMainSessions,
  getPendingBotRebuild, findBotMainSessionRow, pmBotIdFor, PM_ROLE,
} from '../../host/bot-membership.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb(projectId) {
  const root = mkdtempSync(join(HERE, '.tmp-main-lifecycle-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId, projectName: projectId, root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}
function firstCreate(plane, botId, dshSessionId) {
  const reserved = plane.reserveBotSession({ botId })
  assert.equal(reserved.mode, 'provisioning')
  assert.equal(reserved.created, true)
  assert.ok(reserved.binding.credential)
  const done = plane.completeBotSession({ botId, credential: reserved.binding.credential, dshSessionId })
  assert.equal(done.binding.status, 'active')
  return done
}

test('UX P0 host: 默认 PM 显式重建原子切换、旧行归档保留、重复回调幂等', () => {
  const { db, cleanup } = newDb('p-pm-rebuild')
  try {
    const pm = ensureDefaultPmBot(db)
    const botId = pm.bot.id
    const plane = controlPlaneFor(db)
    const first = firstCreate(plane, botId, 'dsh-pm-old')
    const oldBinding = first.binding
    const oldRow = first.session

    // 当前真实 bug：先在 reserve 退休旧 active，complete 撞 active PM / 唯一名约束 → 必败。
    const reserved = plane.reserveBotSession({ botId, rebuildExisting: true, expectedDshSessionId: 'dsh-pm-old' })
    assert.equal(reserved.mode, 'provisioning')
    assert.equal(reserved.created, true)
    assert.ok(reserved.binding.credential)
    assert.equal(getActiveBindingForBot(db, botId).id, oldBinding.id, 'reserve 阶段不得动旧 active 绑定')
    assert.equal(getActiveBindingForBot(db, botId).status, 'active')
    assert.ok(getPendingBotRebuild(db, botId), '重建意图独立保存')

    const second = plane.reserveBotSession({ botId, rebuildExisting: true, expectedDshSessionId: 'dsh-pm-old' })
    assert.equal(second.created, false, '并发的第二次重建不得成为创建者')
    assert.equal(second.binding.credential, undefined, '非创建者不得拿到凭据')
    assert.equal(listBotBindings(db, { botId }).filter((row) => row.status === 'active').length, 1, '仍只有一个 active')

    const done = plane.completeBotSession({ botId, credential: reserved.binding.credential, dshSessionId: 'dsh-pm-new' })
    assert.equal(done.reused, false)
    assert.equal(done.binding.status, 'active')
    assert.equal(done.binding.dshSessionId, 'dsh-pm-new')
    assert.equal(done.binding.previousBindingId, oldBinding.id)
    assert.notEqual(done.binding.id, oldBinding.id)
    assert.equal(done.session.kind, 'pm')
    assert.equal(done.session.status, 'active')

    const oldAfter = store.getSession(db, oldRow.id)
    assert.equal(oldAfter.status, 'ended', '旧会话行只归档，不删除')
    assert.equal(oldAfter.dshSessionId, 'dsh-pm-old', '旧 DSH 引用保留')
    assert.equal(oldAfter.context.archived, true)
    assert.equal(oldAfter.context.supersededBySessionId, done.session.id)
    const bindings = listBotBindings(db, { botId })
    assert.equal(bindings.length, 2)
    assert.equal(bindings.find((row) => row.id === oldBinding.id).status, 'retired')
    assert.equal(bindings.find((row) => row.id === oldBinding.id).dshSessionId, 'dsh-pm-old')
    assert.equal(bindings.filter((row) => row.status === 'active').length, 1)

    const activePm = store.listSessions(db, { kind: 'pm', status: 'active' })
    assert.equal(activePm.length, 1)
    assert.equal(activePm[0].dshSessionId, 'dsh-pm-new')
    assert.equal(pmEnsure(db).dshSessionId, 'dsh-pm-new')
    assert.equal(findBotMainSessionRow(db, botId).dshSessionId, 'dsh-pm-new')
    assert.equal(getActiveAppointment(db, PM_ROLE).botId, botId)
    assert.equal(getPendingBotRebuild(db, botId), null)
    const listed = listBotMainSessions(db).filter((row) => row.botId === botId)
    assert.equal(listed.length, 1)
    assert.equal(listed[0].dshSessionId, 'dsh-pm-new')
    assert.equal(buildSnapshot(db, '/tmp', {}).pm.dshSessionId, 'dsh-pm-new')

    const replay = plane.completeBotSession({ botId, credential: reserved.binding.credential, dshSessionId: 'dsh-pm-new' })
    assert.equal(replay.reused, true)
    assert.equal(replay.binding.id, done.binding.id)
    assert.equal(store.listSessions(db, { kind: 'pm' }).length, 2, '重放不再新建行')
  } finally { cleanup() }
})

test('UX P0 host: 普通 Bot 重建失败/取消保留旧绑定，修复后可成功；retired 旧行不被 legacy 回填复活', () => {
  const { db, cleanup } = newDb('p-bot-rebuild')
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'team-bot', displayName: '团队 Bot', capabilities: [{ domain: 'general', taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' }] })
    const first = firstCreate(plane, 'team-bot', 'dsh-team-old')
    const oldBinding = first.binding

    const abortedReserve = plane.reserveBotSession({ botId: 'team-bot', rebuildExisting: true, expectedDshSessionId: 'dsh-team-old' })
    assert.equal(abortedReserve.created, true)
    assert.equal(getActiveBindingForBot(db, 'team-bot').id, oldBinding.id, 'reserve 后旧绑定仍 active')
    const aborted = plane.abortBotSession({ botId: 'team-bot', credential: abortedReserve.binding.credential, reason: 'simulated create failure' })
    assert.equal(aborted.aborted, true)
    assert.equal(aborted.previousBindingPreserved, true)
    assert.equal(getActiveBindingForBot(db, 'team-bot').id, oldBinding.id, '取消重建后旧绑定原样保留')
    assert.equal(getPendingBotRebuild(db, 'team-bot'), null)
    assert.equal(getActiveBindingForBot(db, 'team-bot').status, 'active')
    assert.equal(listBotMainSessions(db).filter((row) => row.botId === 'team-bot').length, 1)
    assert.equal(plane.snapshot().botSessions.find((row) => row.botId === 'team-bot').dshSessionId, 'dsh-team-old')
    assert.equal(plane.reserveBotSession({ botId: 'team-bot' }).mode, 'existing', '旧绑定仍可正常打开，不会被当作从未绑定')

    const reserved = plane.reserveBotSession({ botId: 'team-bot', rebuildExisting: true, expectedDshSessionId: 'dsh-team-old' })
    assert.equal(reserved.created, true)
    // 模拟回写暂时失败（5xx）：意图保留，旧 active 仍在；随后用同一凭据完成。
    const done = plane.completeBotSession({ botId: 'team-bot', credential: reserved.binding.credential, dshSessionId: 'dsh-team-new' })
    assert.equal(done.binding.status, 'active')
    assert.equal(done.binding.previousBindingId, oldBinding.id)
    assert.notEqual(done.binding.id, oldBinding.id)
    assert.equal(done.session.kind, 'bot')
    assert.equal(done.session.name, 'Bot主会话-team-bot')
    assert.equal(store.getSession(db, first.session.id).status, 'ended')
    assert.equal(store.getSession(db, first.session.id).context.archived, true)
    assert.equal(listBotBindings(db, { botId: 'team-bot' }).filter((row) => row.status === 'active').length, 1)
    const listed = listBotMainSessions(db).filter((row) => row.botId === 'team-bot')
    assert.equal(listed.length, 1)
    assert.equal(listed[0].dshSessionId, 'dsh-team-new')
    assert.equal(findBotMainSessionRow(db, 'team-bot').dshSessionId, 'dsh-team-new')
    assert.equal(plane.reserveBotSession({ botId: 'team-bot' }).mode, 'existing')
  } finally { cleanup() }
})

test('UX P0 host: 创建并发第二次预留不拿凭据；旧 PM 换任后当前主会话指向新任且旧行可追溯', () => {
  const { db, cleanup } = newDb('p-pm-switch')
  try {
    const pm = ensureDefaultPmBot(db)
    const plane = controlPlaneFor(db)
    firstCreate(plane, pm.bot.id, 'dsh-default-pm')
    plane.registerBot({ id: 'lead-bot', displayName: '新 PM', capabilities: [{ domain: 'general', taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' }] })
    const lead = firstCreate(plane, 'lead-bot', 'dsh-lead-pm')

    plane.registerBot({ id: 'pair-bot', displayName: '并发 Bot', capabilities: [{ domain: 'general', taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' }] })
    const r1 = plane.reserveBotSession({ botId: 'pair-bot' })
    const r2 = plane.reserveBotSession({ botId: 'pair-bot' })
    assert.equal(r1.created, true)
    assert.equal(r2.created, false)
    assert.equal(r2.binding.credential, undefined, '并发第二次预留不得复用凭据再创建一条宿主会话')
    assert.equal(listBotBindings(db, { botId: 'pair-bot' }).filter((row) => row.status === 'provisioning').length, 1)

    const changed = plane.appointPm({ botId: 'lead-bot' })
    assert.equal(changed.changed, true)
    assert.equal(getActiveAppointment(db, PM_ROLE).botId, 'lead-bot')
    assert.equal(findBotMainSessionRow(db, 'lead-bot').dshSessionId, 'dsh-lead-pm')
    const snap = plane.snapshot()
    assert.equal(snap.botSessions.filter((row) => row.botId === 'lead-bot').length, 1)
    assert.equal(snap.botSessions.find((row) => row.botId === 'lead-bot').dshSessionId, 'dsh-lead-pm')
    // 旧默认 PM 的历史行与引用仍在（允许作为普通成员继续使用自己的会话）。
    const oldPmRows = store.listSessions(db, { kind: 'pm' }).filter((row) => row.dshSessionId === 'dsh-default-pm')
    assert.equal(oldPmRows.length, 1)
    assert.equal(oldPmRows[0].status, 'ended')
    assert.equal(oldPmRows[0].dshSessionId, 'dsh-default-pm')
    assert.equal(lead.session.dshSessionId, 'dsh-lead-pm')
  } finally { cleanup() }
})
