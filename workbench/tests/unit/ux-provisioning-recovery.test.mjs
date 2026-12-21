// 协议回归：主会话 provisioning 不自动退休；过期后只允许显式人工确认释放，旧 active 始终保留。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import {
  ensureDefaultPmBot, BOT_PROVISIONING_TTL_MS, listPendingBotProvisioning, listBotBindings,
  getActiveBindingForBot, getPendingBotRebuild,
} from '../../host/bot-membership.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb(projectId) {
  const root = mkdtempSync(join(HERE, '.tmp-ux-provision-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId, projectName: projectId, root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}
function firstCreate(plane, botId, dshSessionId) {
  const reserved = plane.reserveBotSession({ botId })
  assert.equal(reserved.created, true)
  return plane.completeBotSession({ botId, credential: reserved.binding.credential, dshSessionId })
}

test('UX 协议: 首次 provisioning 过期仅标记 stale，显式确认后才释放；新尝试可重新创建', () => {
  const { db, cleanup } = newDb('p-prov-abandon')
  try {
    const pm = ensureDefaultPmBot(db)
    const botId = pm.bot.id
    const plane = controlPlaneFor(db)
    const first = plane.reserveBotSession({ botId })
    assert.equal(first.created, true)
    assert.equal(first.stale, false)
    assert.ok(first.expiresAt && Date.parse(first.expiresAt) > Date.now())
    assert.equal(first.binding.createdAt, first.binding.createdAt)
    const second = plane.reserveBotSession({ botId })
    assert.equal(second.created, false)
    assert.equal(second.binding.credential, undefined)
    assert.equal(second.binding.id, first.binding.id)
    assert.equal(second.stale, false)
    const beforeStale = listPendingBotProvisioning(db)
    assert.equal(beforeStale.length, 1)
    assert.equal(beforeStale[0].botId, botId)
    assert.equal(beforeStale[0].credential, undefined, '读模型绝不泄露创建凭据')

    const future = Date.now() + BOT_PROVISIONING_TTL_MS + 1000
    const stale = plane.reserveBotSession({ botId })
    assert.equal(stale.stale, false, 'reserve 以当前时间计算；过期由只读列表/放弃入口按当前时钟判断')
    const listedStale = listPendingBotProvisioning(db, { now: future })
    assert.equal(listedStale.length, 1)
    assert.equal(listedStale[0].stale, true)
    assert.equal(plane.snapshot().pendingBotProvisioning.length, 1)

    assert.throws(() => plane.abandonBotProvisioning({ botId, expectedBindingId: first.binding.id, actor: 'owner-test', now: future }), { code: 'INVALID' }, '缺显式确认不可释放')
    assert.throws(() => plane.abandonBotProvisioning({ botId, expectedBindingId: first.binding.id, confirmedNotCreated: true, now: future }), { code: 'INVALID' }, '缺确认人不可释放')
    assert.throws(() => plane.abandonBotProvisioning({ botId, expectedBindingId: first.binding.id, confirmedNotCreated: true, actor: 'owner-test', now: Date.now() }), { code: 'CONFLICT' }, '未到核对时限不可释放')
    assert.throws(() => plane.abandonBotProvisioning({ botId, expectedBindingId: 'bmb-wrong', confirmedNotCreated: true, actor: 'owner-test', now: future }), { code: 'NOT_FOUND' })
    assert.equal(listBotBindings(db, { botId }).filter((row) => row.status === 'provisioning').length, 1, '拒绝后预留仍保留')

    const abandoned = plane.abandonBotProvisioning({ botId, expectedBindingId: first.binding.id, confirmedNotCreated: true, actor: 'owner-test', reason: '已核对宿主没有该会话', now: future })
    assert.equal(abandoned.abandoned, true)
    assert.ok(abandoned.evidenceRef.startsWith('human-confirmed-not-created:'))
    assert.equal(getActiveBindingForBot(db, botId), undefined)
    assert.equal(listPendingBotProvisioning(db, { now: future }).length, 0)
    assert.equal(plane.snapshot().botSessions.filter((row) => row.botId === botId).length, 0)
    const row = db.db.prepare('SELECT * FROM bot_main_bindings WHERE id=?').get(first.binding.id)
    assert.equal(row.status, 'retired')
    assert.ok(row.retired_at)
    const event = db.db.prepare("SELECT payload_json FROM events WHERE kind='bot/session-provisioning-abandoned' ORDER BY seq DESC LIMIT 1").get()
    assert.ok(event)
    const payload = JSON.parse(event.payload_json)
    assert.equal(payload.confirmedBy, 'owner-test')
    assert.equal(payload.humanConfirmedNotCreated, true)
    assert.equal(payload.bindingId, first.binding.id)

    assert.throws(() => plane.completeBotSession({ botId, credential: first.binding.credential, dshSessionId: 'dsh-late' }), { code: 'CONFLICT' }, '旧凭据不能把已释放预留复活')
    const retry = plane.reserveBotSession({ botId })
    assert.equal(retry.created, true)
    assert.notEqual(retry.binding.id, first.binding.id)
    assert.ok(retry.binding.generation > first.binding.generation)
    const done = plane.completeBotSession({ botId, credential: retry.binding.credential, dshSessionId: 'dsh-new-after-abandon' })
    assert.equal(done.binding.status, 'active')
    assert.ok(done.binding.generation > first.binding.generation, '新绑定代次继续递增，旧预留仍为 retired 可追溯')
    assert.equal(db.db.prepare('SELECT status FROM bot_main_bindings WHERE id=?').get(first.binding.id).status, 'retired')
    assert.equal(listPendingBotProvisioning(db, { now: future }).length, 0)
  } finally { cleanup() }
})

test('UX 协议: 重建 provisioning 过期后显式放弃，旧 active 主会话与绑定原样保留', () => {
  const { db, cleanup } = newDb('p-prov-rebuild')
  try {
    const bot = ensureDefaultPmBot(db)
    const botId = bot.bot.id
    const plane = controlPlaneFor(db)
    const original = firstCreate(plane, botId, 'dsh-old-main')
    const originalBinding = original.binding
    const originalSession = original.session

    const reserved = plane.reserveBotSession({ botId, rebuildExisting: true, expectedDshSessionId: 'dsh-old-main' })
    assert.equal(reserved.created, true)
    assert.equal(reserved.binding.id.includes('bmb'), true)
    assert.equal(getActiveBindingForBot(db, botId).id, originalBinding.id, '重建预留不改变旧 active')
    const pending = listPendingBotProvisioning(db)
    assert.equal(pending.length, 1)
    assert.equal(pending[0].botId, botId)
    assert.equal(pending[0].previousBindingId, originalBinding.id)
    assert.equal(pending[0].credential, undefined)
    const future = Date.now() + BOT_PROVISIONING_TTL_MS + 1000
    assert.equal(listPendingBotProvisioning(db, { now: future })[0].stale, true)

    assert.throws(() => plane.abandonBotProvisioning({ botId, expectedBindingId: reserved.binding.id, confirmedNotCreated: true, actor: 'owner-test', now: Date.now() }), { code: 'CONFLICT' })
    const abandoned = plane.abandonBotProvisioning({ botId, expectedBindingId: reserved.binding.id, confirmedNotCreated: true, actor: 'owner-test', reason: '核对宿主未创建重建会话', now: future })
    assert.equal(abandoned.abandoned, true)
    assert.equal(abandoned.previousBindingPreserved, true)
    assert.equal(getPendingBotRebuild(db, botId), null)
    assert.equal(getActiveBindingForBot(db, botId).id, originalBinding.id)
    assert.equal(getActiveBindingForBot(db, botId).dshSessionId, 'dsh-old-main')
    assert.equal(getActiveBindingForBot(db, botId).status, 'active')
    assert.equal(store.getSession(db, originalSession.id).status, 'active')
    assert.equal(store.listSessions(db, { kind: 'pm', status: 'active' }).length, 1)
    assert.equal(listPendingBotProvisioning(db).length, 0)
    assert.equal(plane.reserveBotSession({ botId }).mode, 'existing', '放弃重建后仍可打开原主会话')
    const events = db.db.prepare("SELECT payload_json FROM events WHERE kind='bot/session-rebuild-abandoned'").all()
    assert.equal(events.length, 1)
    assert.equal(JSON.parse(events[0].payload_json).confirmedBy, 'owner-test')
  } finally { cleanup() }
})
