// ADR-0016/T26 反向审查加固：联动预算参数沿 HTTP 入口贯通；HTTP 不能冒充 Bot；Bot 不能自造新根/新预算。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { handleControlPost } from '../../host/control-http.js'
import { registerWakeHooks, resetWakeDispatcher } from '../../host/wake-adapters.js'

test('T26 显式联动：HTTP 透传上限且只作人类入口；Bot 自定 root/新预算被拒且零消息副作用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adr16-link-hard-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'p-link', projectName: 'link', root })
  try {
    resetWakeDispatcher()
    const plane = controlPlaneFor(db)
    const cap = { domain: 'payment', taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' }
    for (const id of ['b1', 'b2']) plane.registerBot({ id, displayName: id, capabilities: [cap] })
    registerWakeHooks({ agents: { get: () => undefined } }, null, { mode: 'off' })
    const ch = plane.chat.createChannel({ name: '联动加固', kind: 'group', members: [{ memberType: 'bot', memberId: 'b1' }, { memberType: 'bot', memberId: 'b2' }] })
    let last = null
    const sendJson = (status, payload) => { last = { status, payload } }
    const sendError = (e) => { last = { status: e.status || 400, payload: e } }
    await handleControlPost(db, { action: 'post-message', channelId: ch.id, senderType: 'bot', senderId: 'b1', content: '根问题 @b1', mentions: ['b1'], linkage: { maxHops: 1, maxBudget: 2 } }, sendJson, sendError)
    assert.equal(last.status, 200, JSON.stringify(last.payload))
    assert.equal(last.payload.message.senderType, 'human', 'HTTP 请求体不能冒充 Bot 发言')
    assert.equal(last.payload.message.senderId, 'b1', '可用显示名，但身份类型仍为已准入人类入口')
    const linkage = plane.chat.getWakeLinkage(last.payload.message.id)
    assert.equal(linkage.maxHops, 1)
    assert.equal(linkage.maxBudget, 2)
    assert.equal(linkage.usedBudget, 1, '人类根消息自身的唤醒也计预算')
    assert.equal(last.payload.linkage.rootEventId, last.payload.message.id)

    const count = () => db.db.prepare('SELECT COUNT(*) n FROM bot_messages WHERE project_id=?').get('p-link').n
    const before = count()
    assert.throws(() => plane.chat.postMessage({ channelId: ch.id, senderType: 'bot', senderId: 'b1', content: '@b2 自定根', mentions: ['b2'], rootEventId: 'forged-root', maxHops: 2, maxBudget: 5 }), (error) => error && error.code === 'INVALID' && /不能自定新根/.test(error.message))
    assert.throws(() => plane.chat.postMessage({ channelId: ch.id, senderType: 'bot', senderId: 'b1', content: '@b2 超大预算', mentions: ['b2'], rootEventId: last.payload.message.id, maxHops: 99, maxBudget: 99 }), (error) => error && error.code === 'INVALID' && /maxHops|maxBudget/.test(error.message))
    assert.equal(count(), before, '被拒前不得写入消息/预算账本')
    assert.equal(plane.chat.listWakeLinkages('active').every((l) => l.rootEventId === last.payload.message.id), true, '没有伪造新链')

    // 合法续跳：使用服务端已有根，真实 POST 入口无法指定 bot 发送者，因此直接调用受控服务验证预算。
    const hop = plane.chat.postMessage({ channelId: ch.id, senderType: 'bot', senderId: 'b1', content: '@b2 请核对', mentions: ['b2'], rootEventId: last.payload.message.id })
    assert.equal(hop.wakeTargets.length, 1, '根预算 1 内允许一跳')
    const exhausted = plane.chat.postMessage({ channelId: ch.id, senderType: 'bot', senderId: 'b2', content: '@b1 再确认', mentions: ['b1'], rootEventId: last.payload.message.id })
    assert.equal(exhausted.wakeTargets.length, 0)
    assert.ok(['max_hops_exceeded', 'budget_exhausted', 'linkage_paused'].includes(exhausted.wakeSuppressed.reason), '超预算应被抑制：' + JSON.stringify(exhausted.wakeSuppressed))
    assert.equal(plane.chat.getWakeLinkage(last.payload.message.id).status, 'paused')
    assert.equal(plane.chat.getWakeLinkage(last.payload.message.id).usedBudget, 2, '已耗预算不因后续被抑制请求增加')
  } finally {
    resetWakeDispatcher()
    try { db.close() } catch { /* closed */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* */ }
  }
})
