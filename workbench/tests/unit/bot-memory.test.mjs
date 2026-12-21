// S1 单元测试：Bot 记忆存储层（ADR-0009 §9）。
// 覆盖：项目/Bot 隔离、版本追加、恢复生成新版本、软归档、FTS/词法检索、常驻渲染与冻结快照、提案流程。
// 运行：node --test --test-isolation=none workbench/tests/unit/bot-memory.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { createMemoryStore } from '../../memory/store.js'
import { searchMemory } from '../../memory/search.js'
import { renderStandingPrompt } from '../../memory/render.js'
import { ensureSnapshot, getSnapshot, refreshSnapshot, changeNotice } from '../../memory/snapshot.js'
import { createProposal, listProposals, decideProposal } from '../../memory/proposals.js'
import { normalizeMemoryPath } from '../../memory/paths.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function newDb(projectId = 'proj-mem') {
  const root = mkdtempSync(join(HERE, '.tmp-mem-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId, projectName: '记忆测试', root })
  return { root, db, store: createMemoryStore(db), cleanup() {
    try { db.close() } catch { /* closed */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
  } }
}

const HUMAN = { actorKind: 'human', actorId: 'tester' }
const BOT = { actorKind: 'bot', actorId: 'dsh-main-1' }

test('路径校验：soul/core 保留，notes/ 合法，绝对路径与 .. 被拒', () => {
  assert.equal(normalizeMemoryPath('soul'), 'soul')
  assert.equal(normalizeMemoryPath('core'), 'core')
  assert.equal(normalizeMemoryPath('notes/a/b.md'), 'notes/a/b.md')
  for (const bad of ['/abs', 'a\\b', '../x', 'notes/../x', 'notes//x', 'random', 'notes/', '']) {
    assert.throws(() => normalizeMemoryPath(bad), { code: /MEMORY_PATH/ }, bad)
  }
})

test('写入产生不可变版本；恢复生成新版本而非改写历史', () => {
  const { db, store, cleanup } = newDb()
  try {
    const w1 = store.write({ botId: 'botA', path: 'notes/pay', content: '充值要注意资金守恒', summary: '首版', ...HUMAN })
    assert.equal(w1.version.version, 1)
    assert.equal(w1.entry.currentVersion, 1)

    const w2 = store.write({ botId: 'botA', path: 'notes/pay', content: '充值要注意资金守恒与退款预留', summary: '补充退款', ...HUMAN })
    assert.equal(w2.version.version, 2)
    assert.equal(w2.entry.currentVersion, 2)

    const versions = store.listVersions('botA', 'notes/pay')
    assert.deepEqual(versions.map((v) => v.version).sort((a, b) => a - b), [1, 2])
    assert.equal(store.readVersion('botA', 'notes/pay', 1).content, '充值要注意资金守恒')

    const restored = store.restore({ botId: 'botA', path: 'notes/pay', version: 1, summary: '回到首版', ...HUMAN })
    assert.equal(restored.version.version, 3)
    assert.equal(restored.version.causeKind, 'restore')
    assert.equal(restored.version.causeId, w1.version.id)
    assert.equal(store.readVersion('botA', 'notes/pay').content, '充值要注意资金守恒')
    assert.equal(store.listVersions('botA', 'notes/pay').length, 3)

    // 事件审计
    const events = db.listEvents({ kinds: ['bot/memory-write', 'bot/memory-restore'], limit: 20 })
    assert.ok(events.length >= 3)
  } finally { cleanup() }
})

test('项目与 Bot 隔离：不同 bot/项目互不可见', () => {
  const { db, store, cleanup } = newDb('proj-A')
  const other = new ProjectDb(':memory:', { projectId: 'proj-B', projectName: 'B' })
  const otherStore = createMemoryStore(other)
  try {
    store.write({ botId: 'botA', path: 'core', content: 'A 的核心记忆', summary: 's', ...HUMAN })
    otherStore.write({ botId: 'botA', path: 'core', content: 'B 项目的记忆', summary: 's', ...HUMAN })
    assert.equal(store.readVersion('botA', 'core').content, 'A 的核心记忆')
    assert.equal(otherStore.readVersion('botA', 'core').content, 'B 项目的记忆')
    assert.equal(store.readVersion('botB', 'core'), undefined)
    const w2 = store.write({ botId: 'botB', path: 'core', content: 'B 的核心', summary: 's', ...HUMAN })
    assert.equal(w2.version.version, 1)
    assert.equal(db.db.prepare('select count(*) n from bot_memory_entries').get().n, 2)
  } finally { cleanup(); other.close() }
})

test('乐观并发：expectedVersion 不匹配被拒', () => {
  const { store, cleanup } = newDb()
  try {
    store.write({ botId: 'botA', path: 'core', content: 'v1', summary: 's', ...HUMAN })
    assert.throws(() => store.write({ botId: 'botA', path: 'core', content: '抢写', summary: 's', expectedVersion: 99, ...HUMAN }),
      { code: 'MEMORY_VERSION_CONFLICT' })
  } finally { cleanup() }
})

test('软归档：版本保留但检索不可见，FTS 可重建', () => {
  const { db, store, cleanup } = newDb()
  try {
    store.write({ botId: 'botA', path: 'notes/tips', content: '特殊字符串xyzzy', summary: '技巧', ...HUMAN })
    assert.ok(searchMemory(db, 'botA', 'xyzzy').length >= 1)
    const archived = store.archive({ botId: 'botA', path: 'notes/tips', ...HUMAN })
    assert.ok(archived.entry.archivedAt)
    assert.equal(searchMemory(db, 'botA', 'xyzzy').length, 0)
    // 版本仍在
    assert.equal(store.listVersions('botA', 'notes/tips').length, 1)
    // FTS 重建不把归档条目放回
    const rebuilt = store.rebuildFts()
    assert.equal(rebuilt.indexed, 0)
  } finally { cleanup() }
})

test('检索：FTS 与词法回退都能命中，带预算与出处', () => {
  const { db, store, cleanup } = newDb()
  try {
    store.write({ botId: 'botA', path: 'notes/alipay', content: '支付宝充值资金守恒退款预留渠道调用', summary: '支付', ...HUMAN })
    store.write({ botId: 'botA', path: 'notes/button', content: '按钮颜色改成蓝色', summary: 'UI', ...HUMAN })
    const hits = searchMemory(db, 'botA', '支付宝')
    assert.ok(hits.length >= 1)
    assert.equal(hits[0].path, 'notes/alipay')
    assert.ok(hits[0].snippet && hits[0].tokens > 0)
    assert.equal(searchMemory(db, 'botA', '按钮颜色').length, 1)
    assert.equal(searchMemory(db, 'botA', '不存在的关键词zzzz').length, 0)
  } finally { cleanup() }
})

test('常驻渲染：字符上限、占比、截断提示', () => {
  const short = renderStandingPrompt({ soul: { content: '你是一个支付专家' }, core: { content: '见 notes/alipay' } }, {})
  assert.match(short.text, /## Soul/)
  assert.match(short.text, /## Core Memory/)
  assert.equal(short.truncated, false)

  const long = renderStandingPrompt({ soul: { content: '字'.repeat(6000) } }, { soul: 5000, coreMemory: 3000 })
  assert.equal(long.truncated, true)
  assert.match(long.text, /已截断/)
})

test('快照：会话内冻结、冷恢复一致、压缩边界刷新、变更提示', () => {
  const { db, store, cleanup } = newDb()
  try {
    store.write({ botId: 'botA', path: 'soul', content: '你是支付专家', summary: 's', ...BOT })
    store.write({ botId: 'botA', path: 'core', content: '常记资金守恒', summary: 's', ...BOT })
    const s1 = ensureSnapshot(db, store, { dshSessionId: 'session-1', botId: 'botA', sessionRole: 'main' })
    assert.equal(s1.sessionRole, 'main')
    // 第二次读取同一会话，字节一致
    const again = ensureSnapshot(db, store, { dshSessionId: 'session-1', botId: 'botA', sessionRole: 'main' })
    assert.equal(again.renderedHash, s1.renderedHash)
    assert.equal(getSnapshot(db, 'session-1').renderedText, s1.renderedText)

    // 人改了 core，但会话内不变；变更提示出现
    store.write({ botId: 'botA', path: 'core', content: '常记资金守恒与退款预留', summary: 's', ...HUMAN })
    assert.equal(getSnapshot(db, 'session-1').renderedText, s1.renderedText)
    const notice = changeNotice(db, store, 'session-1')
    assert.equal(notice.changes.length, 1)
    assert.deepEqual(notice.changes[0].path, 'core')
    assert.ok(!JSON.stringify(notice).includes('退款预留')) // 提示不含正文

    // 压缩边界刷新后 hash 变化
    const refreshed = refreshSnapshot(db, store, { dshSessionId: 'session-1' })
    assert.equal(refreshed.refreshed, true)
    assert.notEqual(refreshed.renderedHash, s1.renderedHash)
    assert.equal(refreshSnapshot(db, store, { dshSessionId: 'session-1' }).refreshed, false)
  } finally { cleanup() }
})

test('提案：Run 提交，主会话接受后进入有效记忆；拒绝不污染检索', () => {
  const { db, store, cleanup } = newDb()
  try {
    const r1 = createProposal(db, { botId: 'botA', runSessionId: 'run-1', path: 'notes/lesson', content: '跑测试要先起 PG', summary: '测试经验', sources: ['evt-1'] })
    assert.equal(r1.proposal.status, 'pending')
    // 提案期不进入检索
    assert.equal(searchMemory(db, 'botA', '先起 PG').length, 0)
    // 去重
    const r1b = createProposal(db, { botId: 'botA', runSessionId: 'run-1', path: 'notes/lesson', content: '跑测试要先起 PG', summary: '测试经验' })
    assert.equal(r1b.deduped, true)
    assert.equal(listProposals(db, 'botA', { status: 'pending' }).length, 1)

    const accepted = decideProposal(db, { id: r1.proposal.id, decision: 'accept', actorKind: 'bot', actorId: 'dsh-main-1' }, (input) => store.write(input))
    assert.equal(accepted.proposal.status, 'accepted')
    assert.equal(accepted.writeResult.version.causeKind, 'proposal')
    assert.ok(searchMemory(db, 'botA', '先起 PG').length >= 1)

    const r2 = createProposal(db, { botId: 'botA', runSessionId: 'run-2', path: 'notes/bad', content: '无证据断言xyz', summary: 's' })
    const rejected = decideProposal(db, { id: r2.proposal.id, decision: 'reject', actorKind: 'human', actorId: 'tester' })
    assert.equal(rejected.proposal.status, 'rejected')
    assert.equal(searchMemory(db, 'botA', '无证据断言xyz').length, 0)
    assert.throws(() => decideProposal(db, { id: r2.proposal.id, decision: 'accept' }, () => {}), { code: 'MEMORY_PROPOSAL_DECIDED' })
  } finally { cleanup() }
})
