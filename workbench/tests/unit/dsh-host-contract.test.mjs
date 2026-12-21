// 假宿主合同测试（#1）：模拟 DSH 的 systemPrompt / session/event / 面板 HTTP 契约。
// 真机验收步骤见 docs/workbench-dsh-e2e-checklist.zh.md。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { createMemoryStore } from '../../memory/store.js'
import { getSnapshot } from '../../memory/snapshot.js'
import { registerBotMemoryPrompt } from '../../host/bot-memory-prompt.js'
import { resetActorCache } from '../../host/orchestration.js'
import { handleControlRoomGet } from '../../host/control-http.js'
import * as storeApi from '../../host/store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-host-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'hx', projectName: 'host-contract', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}

test('DSH 合同：systemPrompt 上下文注入 Bot 常驻记忆 + compaction/end 刷新快照', () => {
  const { root, db, cleanup } = newDb()
  try {
    resetActorCache()
    const store = createMemoryStore(db)
    store.write({ botId: 'fake-bot', path: 'soul', content: 'SOUL-FAKE-HOST', summary: 's', actorKind: 'human', actorId: 'h' })
    storeApi.createSession(db, {
      kind: 'bot', name: 'Bot主会话-fake-bot', role: 'bot-main', dshSessionId: 'dsh-fake-host-1',
      context: { botId: 'fake-bot', botRole: 'main' },
    })
    const promptSpecs = []
    const handlers = {}
    const fakeCtx = {
      systemPrompt: { context: (spec) => { promptSpecs.push(spec) } },
      on: (event, handler) => { handlers[event] = handler },
      logger: { warn: () => {} },
    }
    const fakeRegistry = { rootForWorkspace: () => ({ root, workspaceId: 'ws-fake' }), open: () => db }
    registerBotMemoryPrompt(fakeCtx, fakeRegistry, null, storeApi)

    const spec = promptSpecs.find((s) => s.name === 'workbench:bot-memory')
    assert.ok(spec, '应注册 workbench:bot-memory systemPrompt 上下文')
    const agent = { session: { id: 'dsh-fake-host-1', header: { cwd: root, agentPreset: 'project-task' } } }
    const text = spec.text({ agent })
    assert.match(text, /Bot 长期记忆/)
    assert.match(text, /SOUL-FAKE-HOST/)
    assert.ok(getSnapshot(db, 'dsh-fake-host-1'), '首次注入应冻结快照')

    // 改写记忆后，无关事件不刷新；compaction/end 刷新到新版本
    store.write({ botId: 'fake-bot', path: 'soul', content: 'SOUL-V2-FAKE-HOST', summary: 's', actorKind: 'human', actorId: 'h' })
    assert.equal(typeof handlers['session/event'], 'function')
    handlers['session/event']({ id: 'dsh-fake-host-1', header: { cwd: root, agentPreset: 'project-task' } }, { type: 'step/start' })
    assert.equal(getSnapshot(db, 'dsh-fake-host-1').soulVersion, 1, '无关事件不刷新快照')
    handlers['session/event']({ id: 'dsh-fake-host-1', header: { cwd: root, agentPreset: 'project-task' } }, { type: 'compaction/end' })
    const after = getSnapshot(db, 'dsh-fake-host-1')
    assert.equal(after.soulVersion, 2, 'compaction/end 后应刷新到新版本')
    assert.match(after.renderedText, /SOUL-V2-FAKE-HOST/)
  } finally {
    resetActorCache()
    cleanup()
  }
})

test('DSH 合同：Control Room GET 返回面板所需的完整字段', () => {
  const { db, cleanup } = newDb()
  try {
    let captured = null
    handleControlRoomGet(db, (status, payload) => { captured = { status, payload } })
    assert.equal(captured.status, 200)
    const p = captured.payload
    assert.equal(p.ok, true)
    for (const key of ['projection', 'view', 'units', 'bots', 'goals', 'workItems', 'decisions', 'anomalies', 'metrics', 'cursor']) {
      assert.ok(key in p, 'Control Room 响应缺少字段：' + key)
    }
    assert.ok(Array.isArray(p.units))
  } finally { cleanup() }
})
