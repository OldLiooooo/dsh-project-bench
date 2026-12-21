// S2–S4 单元测试：Bot 记忆权限门面（application/memory-service）与 HTTP 人入口。
// 运行：node --test --test-isolation=none workbench/tests/unit/bot-memory-service.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { createMemoryService, assertCanWrite, assertCanRead } from '../../application/memory-service.js'
import { handleBotMemoryGet, handleBotMemoryPost } from '../../host/bot-memory-http.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-memsvc-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-svc', projectName: '记忆服务', root })
  return { root, db, cleanup() { try { db.close() } catch { /* closed */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* best */ } } }
}

test('权限矩阵：soul 仅人可写；main 可写 core/notes；run 只读+提案；other 无权', () => {
  assert.equal(assertCanWrite('human', 'soul'), true)
  assert.equal(assertCanWrite('main', 'core'), true)
  assert.equal(assertCanWrite('main', 'notes/x'), true)
  for (const path of ['soul', 'core', 'notes/x']) {
    assert.throws(() => assertCanWrite('run', path), { code: 'PERMISSION_DENIED' })
  }
  assert.throws(() => assertCanWrite('main', 'soul'), { code: 'PERMISSION_DENIED' })
  assert.throws(() => assertCanWrite('other', 'core'), { code: 'PERMISSION_DENIED' })
  assert.equal(assertCanRead('run'), true)
  assert.throws(() => assertCanRead('other'), { code: 'PERMISSION_DENIED' })
})

test('main 会话服务：可写 core，不能写 soul，提案需人接受', () => {
  const { db, cleanup } = newDb()
  try {
    const main = createMemoryService(db, { role: 'main', actorId: 'dsh-main', botId: 'botA' })
    assert.equal(main.write({ path: 'core', content: '核心', summary: 's' }).version.version, 1)
    assert.throws(() => main.write({ path: 'soul', content: '人格', summary: 's' }), { code: 'PERMISSION_DENIED' })
    // run 视角：只读 + 提案
    const run = createMemoryService(db, { role: 'run', actorId: 'run-1', botId: 'botA' })
    assert.equal(run.read('core').content, '核心')
    assert.throws(() => run.write({ path: 'notes/x', content: 'x', summary: 's' }), { code: 'PERMISSION_DENIED' })
    const prop = run.propose({ path: 'notes/lesson', content: '经验', summary: 's' }).proposal
    assert.equal(prop.status, 'pending')
    // run 不能裁决
    assert.throws(() => run.decide({ id: prop.id, decision: 'accept' }), { code: 'PERMISSION_DENIED' })
    // 人接受 soul 提案
    const human = createMemoryService(db, { role: 'human', actorId: 'panel', botId: 'botA' })
    const soulProp = run.propose({ path: 'soul', content: '你是一个严谨的支付专家', summary: 's' }).proposal
    const decided = human.decide({ id: soulProp.id, decision: 'accept' })
    assert.equal(decided.proposal.status, 'accepted')
    assert.equal(human.read('soul').content, '你是一个严谨的支付专家')
  } finally { cleanup() }
})

test('HTTP 人入口：GET 列条目 / POST 写入 / 归档 / 裁决', () => {
  const { db, cleanup } = newDb()
  try {
    let payload = null; let status = null
    const sendJson = (s, p) => { status = s; payload = p }
    const sendError = (e) => { status = e.status; payload = e }
    handleBotMemoryPost(db, { botId: 'botA', action: 'write', path: 'notes/http', content: '来自面板', summary: 's' }, sendJson, sendError)
    assert.equal(status, 200)
    assert.equal(payload.version.version, 1)
    handleBotMemoryGet(db, { botId: 'botA', path: 'notes/http' }, sendJson, sendError)
    assert.equal(status, 200)
    assert.equal(payload.current.content, '来自面板')
    assert.equal(payload.history.length, 1)
    handleBotMemoryPost(db, { botId: 'botA', action: 'archive', path: 'notes/http' }, sendJson, sendError)
    assert.equal(status, 200)
    assert.ok(payload.entry.archivedAt)
    // soul 只能人写（HTTP 是人，所以允许）
    handleBotMemoryPost(db, { botId: 'botA', action: 'write', path: 'soul', content: '人格', summary: 's' }, sendJson, sendError)
    assert.equal(status, 200)
    // 缺 botId 被拒
    handleBotMemoryGet(db, {}, sendJson, sendError)
    assert.equal(status, 400)
  } finally { cleanup() }
})
