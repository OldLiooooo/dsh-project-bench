// runtime/dsh 适配器单元测试（ADR-0009 §14 最后一公里）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { bindRunSession, projectSessionOf } from '../../runtime/dsh/session-adapter.js'
import { onCompactionEnd } from '../../runtime/dsh/compaction.js'
import { pendingMemoryNotice, renderNotice } from '../../runtime/dsh/inbox.js'
import { isWorkbenchPreset, presetForRole, presetBoundaryNote } from '../../runtime/dsh/agent-presets.js'
import { toolGuard, registrationNote } from '../../runtime/dsh/tool-bridge.js'
import { createMemoryStore } from '../../memory/store.js'
import { createBotRegistry } from '../../bots/registry.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-rt-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'rt', projectName: 'runtime', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}

test('session-adapter：Run 绑定 DSH 会话 + 项目会话查询', () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'b1', capabilities: [{ domain: 'x', taskTypes: ['implement'], tools: ['*'] }] })
    const d = plane.dispatch.dispatch({ projectId: 'rt', deliveryUnitId: 'du', workItemId: 'wi', taskType: 'implement', risk: 'quick', dshSessionId: 'dsh-initial' })
    const updated = bindRunSession(plane, d.run.id, 'dsh-bound')
    assert.equal(updated.dshSessionId, 'dsh-bound')
    assert.equal(plane.repos.assignments.getRun(d.run.id).dshSessionId, 'dsh-bound')
    assert.equal(projectSessionOf(db, 'dsh-none'), undefined)
  } finally { cleanup() }
})

test('compaction + inbox：Bot 记忆快照刷新与变更提示渲染', () => {
  const { db, cleanup } = newDb()
  try {
    const store = createMemoryStore(db)
    store.write({ botId: 'b1', path: 'soul', content: '你是一个支付专家', summary: 's', actorKind: 'bot', actorId: 'main' })
    const r1 = onCompactionEnd(db, 'dsh-1', JSON.stringify({ botId: 'b1' }))
    assert.equal(r1.refreshed, true)
    assert.ok(r1.hash)
    const r2 = onCompactionEnd(db, 'dsh-1', JSON.stringify({ botId: 'b1' }))
    assert.equal(r2.refreshed, false)
    // 人改了 core 后产生变更提示
    store.write({ botId: 'b1', path: 'core', content: '核心记忆', summary: 's', actorKind: 'human', actorId: 'panel' })
    const notice = pendingMemoryNotice(db, 'dsh-1')
    assert.ok(notice)
    const text = renderNotice(notice)
    assert.ok(text.includes('core'))
    assert.ok(!text.includes('核心记忆')) // 提示不含正文
    assert.equal(renderNotice(undefined), '')
    assert.equal(onCompactionEnd(db, 'dsh-2', JSON.stringify({})).reason, 'not-bot-session')
  } finally { cleanup() }
})

test('agent-presets + tool-bridge：preset 边界与权限桥接', () => {
  assert.equal(isWorkbenchPreset('project-office'), true)
  assert.equal(isWorkbenchPreset('standard'), false)
  assert.equal(presetForRole('调研'), 'project-research')
  assert.ok(presetBoundaryNote().includes('permission-service'))
  const reg = createBotRegistry()
  reg.register({ id: 'b1', capabilities: [{ domain: 'x', taskTypes: ['implement'], tools: ['memory_*'] }] })
  const guard = toolGuard(reg)
  assert.equal(guard.check({ botId: 'b1', tool: 'memory_read', workspaceVerified: true }).allowed, true)
  assert.equal(guard.check({ botId: 'b1', tool: 'bash', workspaceVerified: true }).allowed, false)
  assert.ok(registrationNote().includes('registerTools'))
})

