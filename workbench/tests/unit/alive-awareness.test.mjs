// 2026-12-09：PM 能不能知道队友死活的三件修复。
//   session_list —— 列出已结束/失败的会话（含 failureCode / 上次心跳）
//   formatDeathNotice —— 失联通知的合并与措辞
//   livenessOfSession —— 面板上的存活标签
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import { createToolDeps } from '../../host/tools/index.js'
import { createToolSpecs } from '../../host/tools/register.js'
import { formatDeathNotice, createDeathNotifier } from '../../host/session-notice.js'
import { resolveStageTemplate } from '../../host/project-defaults.js'
import { newId, nowIso } from '../../host/util.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function env() {
  const root = mkdtempSync(join(HERE, '.tmp-alive-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-alive', projectName: 'alive', root })
  const template = resolveStageTemplate(undefined).template
  const insertStage = db.db.prepare('INSERT INTO stages(id, project_id, key, name, status, gate, started_at, ended_at, position) VALUES (?,?,?,?,?,?,?,?,?)')
  template.forEach(function (stage, index) {
    insertStage.run(newId('stage'), db.projectId, stage.key, stage.name, index === 0 ? 'active' : 'pending', stage.gate || null, nowIso(), null, index)
  })
  const ctx = { tools: { register: () => () => {} }, logger: { info: () => {}, warn: () => {} }, on: () => {}, get: () => undefined, services: {} }
  const registry = { rootForWorkspace: () => ({ workspaceId: 'ws-alive', root }), open: () => db, ensure: () => db, projectJson: () => ({}), closeAll: () => {} }
  return {
    root, db, ctx, registry, deps: createToolDeps(ctx, registry, { emit: () => {}, subscribe: () => () => {} }),
    dispose() { try { db.close() } catch (error) { /* closed */ } try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* best effort */ } },
  }
}

function pm(fx) {
  const row = store.createSession(fx.db, { kind: 'pm', dshSessionId: 'dsh-pm-alive', name: '项目办公室' })
  return { kind: 'pm', db: fx.db, root: fx.root, session: row, dshSessionId: 'dsh-pm-alive', rootInfo: { workspaceId: 'ws-alive', root: fx.root } }
}

function toolOf(fx, name) {
  const spec = createToolSpecs(fx.ctx, fx.deps).find((item) => item.name === name)
  assert.ok(spec, '工具应存在：' + name)
  return spec
}

test('session_list：已结束的会话能被列出来，且带 failureCode/心跳', async function () {
  const fx = env()
  try {
    const actor = pm(fx)
    const slice = store.createSlice(fx.db, { key: 'alive', title: '生死' })
    const died = store.createSession(fx.db, { kind: 'task', name: '码农-alive-实现', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-dead' })
    store.endSession(fx.db, { id: died.id, status: 'interrupted', failureCode: 'HOST_RESTART', failureDetail: '重启对账：进程内已无该会话' })
    const live = store.createSession(fx.db, { kind: 'qa', name: '验收-alive-验收', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-live' })
    store.touchSession(fx.db, live.id)

    const spec = toolOf(fx, 'session_list')
    const all = await spec.execute({}, {}, actor, fx.deps)
    assert.equal(all.total, 3, 'PM + task + qa 都该在列表里')
    const deadRow = all.sessions.find((row) => row.id === died.id)
    assert.equal(deadRow.status, 'interrupted')
    assert.equal(deadRow.failureCode, 'HOST_RESTART', '必须能看到失败码')
    assert.match(String(deadRow.failureDetail), /重启对账/, '必须能看到失败原因')
    assert.equal(deadRow.liveness, null, '已结束的会话不再谈心跳')
    assert.ok(/session_spawn_task/.test(String(all.nextStep)), '回执里要给出下一步（重派路径）：' + all.nextStep)

    const onlyDead = await spec.execute({ status: 'interrupted' }, {}, actor, fx.deps)
    assert.equal(onlyDead.sessions.length, 1)
    assert.equal(onlyDead.sessions[0].id, died.id)

    const qaOnly = await spec.execute({ kind: 'qa' }, {}, actor, fx.deps)
    assert.equal(qaOnly.sessions.length, 1)
    assert.equal(qaOnly.sessions[0].liveness, 'alive', '刚打过心跳的会话应报 alive')
  } finally { fx.dispose() }
})

test('formatDeathNotice：单条/多条措辞，且带下一步', function () {
  assert.equal(formatDeathNotice([]), '', '空列表不产生消息（不打扰 PM）')
  const one = formatDeathNotice([{ name: '码农-x-实现', failureCode: 'INTERRUPTED' }])
  assert.match(one, /【会话失联】/)
  assert.match(one, /码农-x-实现/)
  assert.match(one, /INTERRUPTED/)
  assert.match(one, /session_spawn_task/, '必须给出重派路径')
  const many = formatDeathNotice([
    { name: 'a', failureCode: 'HOST_RESTART' }, { name: 'b' }, { name: 'c' },
  ])
  assert.match(many, /3 个会话/, '多条要合成一条，不能刷屏：' + many.split('\n')[0])
})

test('createDeathNotifier：窗口内合并，只唤醒 PM 一次', async function () {
  const sent = []
  // notifyPm 无 sender 时走 project.wakePm；这里用最小替身，不碰真 DSH。
  const deps = {
    store: { listSessions: () => [{ id: 'pm-1', dshSessionId: 'dsh-pm', status: 'active' }] },
    project: { wakePm: (ctx, db, text) => { sent.push(text); return { woke: true } } },
  }
  const notifier = createDeathNotifier({}, deps)
  const fakeDb = { projectId: 'proj-x' }
  notifier.queue(fakeDb, { name: 'a', failureCode: 'INTERRUPTED' })
  notifier.queue(fakeDb, { name: 'b', failureCode: 'HOST_RESTART' })
  assert.equal(notifier.pendingCount(), 2, '两条都应先进队列')
  assert.equal(sent.length, 0, '窗口没到之前不许发（否则就是刷屏）')
  await notifier.flushAll()
  assert.equal(sent.length, 1, '两个会话合并成一条消息')
  assert.ok(sent[0].indexOf('a') >= 0 && sent[0].indexOf('b') >= 0, '合并消息里两条都要出现')
  assert.equal(notifier.pendingCount(), 0, '发完清空')
  await notifier.flushAll()
  assert.equal(sent.length, 1, '空队列再 flush 不产生消息')
})
