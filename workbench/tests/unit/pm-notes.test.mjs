// 项目指令（ADR-0007）单测：
// - 增 / 改 / 关 + 去重 + 上限
// - L0 注入：PM 四类、任务会话只收禁止/要做、按字符预算裁剪、veto 优先
// - snapshot 透传、HTTP /notes 面板入口
// 运行：node --test --test-isolation=none workbench/tests/unit/pm-notes.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as docs from '../../host/docs.js'
import * as notes from '../../host/pm-notes.js'
import * as project from '../../host/project.js'
import { buildL0, compileContext } from '../../host/context.js'
import { buildSnapshot } from '../../host/snapshot.js'
import { estimateTokens } from '../../host/util.js'
import { projectNotes } from '../../host/tools/note-tools.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function createEnv() {
  const root = mkdtempSync(join(HERE, '.tmp-notes-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-notes', projectName: '指令测试', root })
  const bus = { emit: () => {}, subscribe: () => () => {} }
  const deps = { ctx: {}, registry: {}, bus, store, docs }
  function dispose() {
    try { db.close() } catch (error) { /* closed */ }
    try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* best effort */ }
  }
  return { root, db, deps, dispose }
}

function pmActor(env, dshSessionId) {
  return {
    kind: 'pm', dshSessionId: dshSessionId || 'dsh-pm-n', root: env.root, db: env.db,
    role: 'PM', name: store.PM_SESSION_NAME, session: undefined,
  }
}

test('ADR-0007 指令存储：增/去重/改/关，关闭不删（保留历史）', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const a = notes.addNote(env.db, { text: '派队友优先用 workbuddy', kind: 'preference', createdBy: 'user' })
  assert.equal(a.created, true)
  assert.equal(a.note.kind, 'preference')
  assert.equal(a.note.status, 'active')
  // 同 kind 同文本 → 不重复写
  const again = notes.addNote(env.db, { text: '派队友优先用 workbuddy', kind: 'preference', createdBy: 'user' })
  assert.equal(again.created, false)
  assert.equal(again.note.id, a.note.id)
  // 不同 kind 允许并存（同类合并会改变语义）
  const asVeto = notes.addNote(env.db, { text: '派队友优先用 workbuddy', kind: 'veto', createdBy: 'user' })
  assert.equal(asVeto.created, true)
  // 改
  const updated = notes.updateNote(env.db, { id: a.note.id, text: '派队友优先用 workbuddy，其次 workbuddy-global' })
  assert.match(updated.text, /workbuddy-global/)
  assert.equal(updated.id, a.note.id)
  assert.equal(updated.createdAt, a.note.createdAt, '改文本不改创建时间')
  // 关
  const closed = notes.closeNote(env.db, { id: a.note.id, status: 'done' })
  assert.equal(closed.status, 'done')
  assert.equal(notes.activeNotes(env.db).length, 1, '只剩 veto 那条生效')
  assert.equal(notes.listNotes(env.db).length, 2, '关闭的仍在库里（不物理删除）')
  // 事件
  const kinds = env.db.listEvents({ limit: 50 }).map((event) => event.kind)
  for (const kind of ['note/add', 'note/update', 'note/close']) assert.ok(kinds.includes(kind), '缺事件 ' + kind)
})

test('ADR-0007 指令存储：空文本/超长/超上限都被拒，且给出可读错误码', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  assert.throws(() => notes.addNote(env.db, { text: '   ' }), (error) => error.code === 'INVALID')
  assert.throws(() => notes.addNote(env.db, { text: 'x'.repeat(notes.NOTE_TEXT_MAX + 1) }), (error) => error.code === 'INVALID')
  for (let i = 0; i < notes.NOTES_MAX; i += 1) notes.addNote(env.db, { text: '第' + i + '条', kind: 'directive' })
  assert.throws(() => notes.addNote(env.db, { text: '再来一条' }), (error) => error.code === 'CONFLICT')
  // 关掉一条就能再加
  const first = notes.activeNotes(env.db)[0]
  notes.closeNote(env.db, { id: first.id })
  assert.equal(notes.addNote(env.db, { text: '再来一条' }).created, true)
})

test('ADR-0007 L0 注入：PM 四类、veto 优先、按字符预算裁剪并声明剩余', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  notes.addNote(env.db, { text: '不要动插件目录以外的东西', kind: 'veto' })
  notes.addNote(env.db, { text: '无人值守有限，别一次开太多会话', kind: 'directive' })
  notes.addNote(env.db, { text: '派活优先 workbuddy', kind: 'preference' })
  for (let i = 0; i < 6; i += 1) notes.addNote(env.db, { text: '额外偏好' + i + '：测试预算裁剪是否真的生效', kind: 'preference' })

  const l0 = buildL0(env.db, { roleKind: 'pm' })
  assert.match(l0, /【用户指令】/)
  assert.match(l0, /禁止：不要动插件目录以外的东西/)
  // veto 必须在 directive 之前
  assert.ok(l0.indexOf('禁止：') < l0.indexOf('要做：'), 'veto 要排在 directive 前面')
  // 预算受控：L0 不超 400（这是硬约束，超了会截掉尾部固定红线）
  assert.ok(estimateTokens(l0) <= 400, 'L0 不得超 400 token，实际 ' + estimateTokens(l0))
  // 超出的要声明还剩几条，而不是静默省略
  assert.match(l0, /还有 \d+ 条未列出/)

  // 任务会话只收 veto + directive
  const taskL0 = buildL0(env.db, { roleKind: 'task', role: '码农' })
  assert.match(taskL0, /禁止：/)
  assert.match(taskL0, /要做：/)
  assert.ok(!taskL0.includes('偏好：'), '任务会话不该收偏好（浪费预算且无法执行）')
})

test('ADR-0007 L0 注入：没有指令时不产生空段（不影响既有 L0）', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const l0 = buildL0(env.db, { roleKind: 'pm' })
  assert.ok(!l0.includes('【用户指令】'))
  assert.match(l0, /【工作台 L0】/)
})

test('ADR-0007 指令存活率：写进 meta，压缩/换 PM 后仍在（这是这个功能的意义）', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  project.initProject({ rootForWorkspace: () => ({ workspaceId: 'ws', root: env.root }), open: () => env.db, ensure: () => env.db, listProjects: () => [{ workspaceId: 'ws', root: env.root, exists: true }] }, { workspaceId: 'ws' })
  notes.addNote(env.db, { text: '最近无人值守有限', kind: 'directive' })
  // 换 PM（模拟轮换）
  project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-2' })
  const compiled = compileContext(env.db, { roleKind: 'pm', includeL1: true, includeL2: true })
  assert.match(compiled.parts.l0, /最近无人值守有限/, '换 PM 后指令仍在 L0')
  assert.ok(compiled.used <= 2000)
})

test('ADR-0007 snapshot 透传 notes；project_notes 工具支持 list/add/close 且只有 PM 能调', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const actor = pmActor(env)
  assert.deepEqual(projectNotes.actors, ['pm'])

  const empty = await projectNotes.execute({ action: 'list' }, {}, actor, env.deps)
  assert.equal(empty.active.length, 0)

  const added = await projectNotes.execute({ action: 'add', text: '派队友优先用 workbuddy', kind: 'preference' }, {}, actor, env.deps)
  assert.equal(added.created, true)
  assert.match(added.note_hint, /每一步的 L0/)

  const dup = await projectNotes.execute({ action: 'add', text: '派队友优先用 workbuddy', kind: 'preference' }, {}, actor, env.deps)
  assert.equal(dup.created, false, '重复添加不写第二条')

  const snap = buildSnapshot(env.db, { root: env.root })
  assert.equal(snap.notes.length, 1, '快照要带 notes（面板读它）')
  assert.equal(snap.notes[0].text, '派队友优先用 workbuddy')

  const closed = await projectNotes.execute({ action: 'close', id: added.note.id, status: 'done' }, {}, actor, env.deps)
  assert.equal(closed.note.status, 'done')
  const after = await projectNotes.execute({ action: 'list' }, {}, actor, env.deps)
  assert.equal(after.active.length, 0)
  assert.equal(after.archivedCount, 1)
})

test('ADR-0007 面板路径（createdBy=user）：写进去后下一步 L0 立即带上', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  // 面板走的是同一个 addNote，只是 createdBy='user'；这里验证语义链：
  // 写入 → meta 持久 → buildL0 立刻可见（不依赖任何模型调用）
  const before = buildL0(env.db, { roleKind: 'pm' })
  assert.ok(!before.includes('无人值守有限'))
  const result = notes.addNote(env.db, { text: '无人值守有限', kind: 'directive', createdBy: 'user' })
  assert.equal(result.note.createdBy, 'user')
  const after = buildL0(env.db, { roleKind: 'pm' })
  assert.match(after, /无人值守有限/)
  // 事件里能看出是人写的（不是模型自述）
  const ev = env.db.listEvents({ limit: 20 }).find((event) => event.kind === 'note/add')
  assert.equal(ev.payload.createdBy, 'user')
  // 持久层就是 project_meta 的 JSON（可直接备份/迁移）
  const raw = env.db.getMeta(notes.NOTES_META_KEY)
  assert.ok(raw && raw.includes('无人值守有限'))
})
