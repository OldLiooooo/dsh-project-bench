// ADR-0016 T24/T26 管理 API 定向回归：POST /control 的 wake 管理必须由权限层明确放行，
// 无授权器默认拒绝；响应只含脱敏可见候选/来源/原因/时间/队列，不泄露 reasoning、工具原文、未知来源原文。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { handleControlPost } from '../../host/control-http.js'
import { registerWakeHooks, resetWakeDispatcher, handleWakeSessionEvent, sweepWakeTimeouts } from '../../host/wake-adapters.js'
import { createChatRepositories } from '../../storage/chat-repositories.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const T0 = Date.parse('2026-12-20T00:00:00Z')
const cap = () => ({ domain: 'payment', taskTypes: ['implement'], tools: ['*'] })
let hooksCleanup = () => {}

function newDb() {
  resetWakeDispatcher()
  const root = mkdtempSync(join(HERE, '.tmp-wake-admin-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'wake-admin', root })
  const plane = controlPlaneFor(db)
  return { root, db, plane, cleanup() { resetWakeDispatcher(); try { hooksCleanup() } catch { /* */ } try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}

async function call(db, body, requestContext) {
  let last = null
  const sendJson = (status, payload) => { last = { status, payload } }
  const sendError = (error) => { last = { status: error.status || 400, payload: error } }
  await handleControlPost(db, body, sendJson, sendError, requestContext)
  return last
}
function dumpAll(db) {
  const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
  const out = []
  for (const name of tables) { try { out.push(JSON.stringify(db.db.prepare(`SELECT * FROM "${name}"`).all())) } catch { /* ignore shadow tables */ } }
  return out.join('\n')
}

test('管理 API 权限：无 reviewAuthorizer 默认拒绝；只接受严格 true；错的操作者/请求主体被拒', async () => {
  const { db, plane, cleanup } = newDb()
  try {
    plane.registerBot({ id: 'b1', displayName: '支付专家', capabilities: [cap()] })
    // 完全未注册运行时 → 即使 operator 非空也 403，不再把“非空字符串”当权限。
    let res = await call(db, { action: 'list-wake-deliveries', operator: 'alice' })
    assert.equal(res.status, 403)
    assert.equal(res.payload.code, 'PERMISSION_DENIED')
    // 运行时存在但没有授权器 → 默认拒绝（读/处理/恢复全部拒绝）。
    let hooks = registerWakeHooks({ agents: { get: () => undefined }, effect: () => {} }, null, { mode: 'safe' })
    for (const body of [
      { action: 'list-wake-deliveries', operator: 'alice' },
      { action: 'list-wake-reviews', operator: 'alice' },
      { action: 'get-wake-review', id: 'any', operator: 'alice' },
      { action: 'resolve-wake-review', reviewId: 'any', resolution: 'abandon', operator: 'alice', reason: 'x' },
      { action: 'resume-wake', dshSessionId: 'dsh-x', operator: 'alice', reason: 'x', oldTurn: 'ended' },
    ]) {
      res = await call(db, body)
      assert.equal(res.status, 403, body.action + ' 无授权器必须拒绝')
      assert.equal(res.payload.code, 'PERMISSION_DENIED')
    }
    assert.throws(() => plane.chat.listWakeReviews({ operator: 'alice' }), { code: 'PERMISSION_DENIED' })
    hooks.unregister()
    // 授权器返回 truthy 非 true、或抛错，都按拒绝处理。
    const authorizer = ({ operator }) => {
      if (operator === 'truthy') return 'yes'
      if (operator === 'boom') throw new Error('policy down')
      if (operator === 'alice') return true
      if (operator === 'bob') return 1
      return false
    }
    hooks = registerWakeHooks({ agents: { get: () => undefined }, effect: () => {} }, null, { mode: 'safe', reviewAuthorizer: authorizer })
    hooksCleanup = hooks.unregister
    for (const operator of ['truthy', 'boom', 'bob', 'mallory', '', undefined]) {
      res = await call(db, { action: 'list-wake-reviews', operator })
      assert.equal(res.status, 403, 'operator=' + String(operator) + ' 必须拒绝')
    }
    res = await call(db, { action: 'list-wake-reviews', operator: 'alice' })
    assert.equal(res.status, 200)
    assert.deepEqual(res.payload.reviews, [])
    // 传输层注入的已认证主体优先于 body.operator：body 冒名无效，body 自带名字也不能越过授权器。
    res = await call(db, { action: 'list-wake-deliveries', operator: 'mallory' }, { operator: 'alice', request: { remote: '127.0.0.1' } })
    assert.equal(res.status, 200)
    assert.equal(res.payload.operator, 'alice')
    res = await call(db, { action: 'list-wake-deliveries', operator: 'alice' }, { operator: 'mallory' })
    assert.equal(res.status, 403)
    res = await call(db, { action: 'get-wake-review', operator: 'alice' })
    assert.equal(res.status, 400)
    res = await call(db, { action: 'get-wake-review', id: 'missing-id', operator: 'alice' })
    assert.equal(res.status, 404)
    assert.equal(res.payload.code, 'NOT_FOUND')
  } finally { cleanup() }
})

test('管理 API 全链路：脱敏列表/详情 → 核对确认原消息 → 显式恢复；不泄露 reasoning/工具/未知来源原文', async () => {
  const { db, plane, cleanup } = newDb()
  try {
    plane.registerBot({ id: 'b1', displayName: '支付专家', capabilities: [cap()] })
    plane.bindBotSession({ botId: 'b1', dshSessionId: 'dsh-admin-1' })
    const ch = plane.chat.createChannel({ name: '管理群', kind: 'group', members: [{ memberType: 'bot', memberId: 'b1' }] })
    const state = { now: T0 }
    const inbox = []
    const ctx = { agents: { get: (id) => id === 'dsh-admin-1' ? { followup: (m) => inbox.push(m) } : undefined }, effect: () => {} }
    const hooks = registerWakeHooks(ctx, null, { mode: 'safe', now: () => state.now, reviewAuthorizer: ({ operator }) => operator === 'alice', inFlightTimeoutMs: 60000, timeoutScanIntervalMs: 600000 })
    hooksCleanup = hooks.unregister
    const posted = plane.chat.postMessage({ channelId: ch.id, senderType: 'human', senderId: 'panel', content: '请回答原问题', mentions: ['b1'] })
    assert.equal(inbox.length, 1)
    const repos = createChatRepositories(db)
    const delivery = repos.wakePending.listBySource(ch.id, posted.message.id)[0]
    const emit = (event) => handleWakeSessionEvent(db, { id: 'dsh-admin-1' }, event, ctx)
    const am = (seq, step, content, id) => ({ type: 'assistant/message', seq, time: new Date(T0 + seq).toISOString(), surfaceOp: 'append', data: { turn: 1, step, message: { id, role: 'assistant', content } } })
    emit({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    emit({ type: 'user/message', seq: 2, data: { id: inbox[0].id, role: 'user', content: [{ type: 'text', text: 'INPUT-TEXT-NOT-STORED' }], source: { kind: 'project-workbench' } } })
    emit({ type: 'step/start', seq: 3, data: { turn: 1, step: 1 } })
    emit(am(4, 1, [{ type: 'reasoning', text: 'ADMIN-REASONING-SECRET-X' }, { type: 'tool-call', id: 'tc', name: 'bash', arguments: 'ADMIN-TOOL-ARGS-SECRET-X' }, { type: 'text', text: 'ADMIN-TOOL-STEP-SECRET-TEXT' }], 'admin-step1'))
    emit({ type: 'step/end', seq: 5, data: { turn: 1, step: 1 } })
    emit({ type: 'step/start', seq: 6, data: { turn: 1, step: 2 } })
    emit(am(7, 2, [{ type: 'reasoning', text: 'ADMIN-REASONING-FINAL-SECRET-X' }, { type: 'text', text: '可确认的最终答复：一切正常' }], 'admin-step2'))
    emit({ type: 'step/end', seq: 8, data: { turn: 1, step: 2 } })
    // 第一道防线：工具步/推理正文从未落库（入站输入正文也不落库）。
    const storedCandidates = repos.wakeCandidates.listForTurn('dsh-admin-1', 1)
    assert.deepEqual(storedCandidates.map((c) => [c.step, c.eligible, c.visibleText]), [[1, false, ''], [2, true, '可确认的最终答复：一切正常']])
    const rawBefore = dumpAll(db)
    for (const secret of ['ADMIN-REASONING-SECRET-X', 'ADMIN-TOOL-ARGS-SECRET-X', 'ADMIN-TOOL-STEP-SECRET-TEXT', 'ADMIN-REASONING-FINAL-SECRET-X', 'INPUT-TEXT-NOT-STORED']) {
      assert.equal(rawBefore.includes(secret), false, '不应落库：' + secret)
    }
    // 人工/旧版本可能留下的非法可见文本与原始未知来源标签：视图层必须再次脱敏，只能显示 unknown 或空串。
    db.db.prepare("UPDATE bot_wake_candidates SET visible_text='LEGACY-INELIGIBLE-RAW-SECRET-X' WHERE turn=1 AND step=1").run()
    db.db.prepare("UPDATE bot_wake_turn_inputs SET source_kind='EXTERNAL-RAW-SOURCE-SECRET-XYZ', source_form='RAW-FORM-SECRET-XYZ' WHERE turn=1 AND is_ours=1").run()
    // 无新消息，仅主动超时扫描 → 待核对并冻结，未回写未消费。
    state.now = T0 + 61000
    const swept = sweepWakeTimeouts(db, ctx)
    assert.deepEqual(swept.quarantined, [delivery.id])
    // 迟到但真实的成功 turn/end 只留下“旧轮已结束”的最终性证据；冻结项仍不自动回写/消费。
    emit({ type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'completed' } } })
    const review = repos.wakeReviews.getByDelivery(delivery.id)
    assert.equal(review.status, 'open')
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 1)
    const secrets = ['ADMIN-REASONING-SECRET-X', 'ADMIN-TOOL-ARGS-SECRET-X', 'ADMIN-TOOL-STEP-SECRET-TEXT', 'ADMIN-REASONING-FINAL-SECRET-X', 'LEGACY-INELIGIBLE-RAW-SECRET-X', 'EXTERNAL-RAW-SOURCE-SECRET-XYZ', 'RAW-FORM-SECRET-XYZ', 'INPUT-TEXT-NOT-STORED']

    let res = await call(db, { action: 'list-wake-reviews', operator: 'alice' })
    assert.equal(res.status, 200)
    assert.equal(res.payload.reviews.length, 1)
    let rv = res.payload.reviews[0]
    assert.equal(rv.id, review.id)
    assert.equal(rv.reason, 'timeout')
    assert.ok(rv.createdAt)
    assert.equal(rv.candidates.length, 2)
    assert.deepEqual(rv.candidates.map((c) => [c.step, c.eligible, c.eligibleAsFinal, c.visibleText]), [[1, false, false, ''], [2, true, true, '可确认的最终答复：一切正常']])
    assert.equal(rv.finalReply.available, true)
    assert.equal(rv.finalReply.text, '可确认的最终答复：一切正常')
    assert.equal(rv.canConfirmOriginal, true)
    assert.deepEqual(rv.inputs.map((i) => [i.isOurs, i.sourceKind, i.sourceForm]), [[true, 'unknown', 'unknown']], '未知来源原文不得回显')
    assert.equal(rv.queue.length, 1)
    assert.deepEqual([rv.queue[0].deliveryId, rv.queue[0].state, rv.queue[0].position], [delivery.id, 'review', 1])
    assert.equal(rv.outbox.state, 'needs_review')
    assert.equal(rv.freeze.status, 'active')
    assert.equal(rv.freeze.reason, 'timeout')
    let json = JSON.stringify(res.payload)
    for (const secret of secrets) assert.equal(json.includes(secret), false, 'list-wake-reviews 不得泄露：' + secret)

    res = await call(db, { action: 'get-wake-review', reviewId: review.id, operator: 'alice' })
    assert.equal(res.status, 200)
    assert.equal(res.payload.review.finalReply.text, '可确认的最终答复：一切正常')
    json = JSON.stringify(res.payload)
    for (const secret of secrets) assert.equal(json.includes(secret), false, 'get-wake-review 不得泄露：' + secret)

    res = await call(db, { action: 'list-wake-deliveries', operator: 'alice', sessionId: 'dsh-admin-1' })
    assert.equal(res.status, 200)
    assert.equal(res.payload.deliveries.length, 1)
    const dv = res.payload.deliveries[0]
    assert.deepEqual([dv.deliveryId, dv.state, dv.stage, dv.reviewReason, dv.queuePosition], [delivery.id, 'review', 'needs_review', 'timeout', 1])
    assert.equal(dv.review.status, 'open')
    assert.equal(dv.outbox.state, 'needs_review')
    assert.equal(dv.createdAt.length > 0, true)
    assert.equal(res.payload.queue.length, 1)
    assert.equal(res.payload.freezes.length, 1)
    assert.equal(res.payload.freezes[0].details, undefined, '冻结详情不透传')
    json = JSON.stringify(res.payload)
    for (const secret of secrets) assert.equal(json.includes(secret), false, 'list-wake-deliveries 不得泄露：' + secret)

    res = await call(db, { action: 'resolve-wake-review', reviewId: review.id, resolution: 'confirm_original', operator: 'mallory', reason: '越权' })
    assert.equal(res.status, 403)
    res = await call(db, { action: 'resolve-wake-review', reviewId: review.id, resolution: 'confirm_original', operator: 'alice', reason: '   ' })
    assert.equal(res.status, 400)
    assert.equal(res.payload.code, 'INVALID')
    res = await call(db, { action: 'resolve-wake-review', reviewId: review.id, resolution: 'delete_everything', operator: 'alice', reason: 'x' })
    assert.equal(res.status, 400)
    assert.equal(repos.wakePending.get(delivery.id).state, 'review', '被拒请求不得改变核对状态')

    res = await call(db, { action: 'resolve-wake-review', reviewId: review.id, resolution: 'confirm_original', operator: 'alice', reason: '核对来源后确认是原消息的最终答复' })
    assert.equal(res.status, 200)
    assert.equal(res.payload.ok, true)
    assert.equal(res.payload.message.content, '可确认的最终答复：一切正常')
    assert.equal(res.payload.message.replyTo, posted.message.id)
    assert.deepEqual(res.payload.message.mentions, [])
    assert.equal(res.payload.review.status, 'resolved')
    assert.equal(res.payload.freeze.status, 'active', '确认后仍冻结，等待显式恢复')
    assert.equal(repos.wakeCommits.getByDelivery(delivery.id).operator, 'alice')
    assert.equal(plane.chat.listMessages({ channelId: ch.id }).length, 2)
    assert.equal(repos.wakePending.get(delivery.id).state, 'consumed')
    json = JSON.stringify(res.payload)
    for (const secret of secrets) assert.equal(json.includes(secret), false, 'resolve 响应不得泄露：' + secret)
    res = await call(db, { action: 'list-wake-reviews', operator: 'alice' })
    assert.equal(res.payload.reviews.length, 0, '默认只列 open')

    res = await call(db, { action: 'resume-wake', dshSessionId: 'dsh-admin-1', operator: 'mallory', reason: '越权恢复', oldTurn: 'ended' })
    assert.equal(res.status, 403)
    res = await call(db, { action: 'resume-wake', dshSessionId: 'dsh-admin-1', operator: 'alice', reason: '' })
    assert.equal(res.status, 400)
    res = await call(db, { action: 'resume-wake', dshSessionId: 'dsh-admin-1', operator: 'alice', reason: '旧轮已结束并核对，恢复下一轮' })
    assert.equal(res.status, 200)
    assert.equal(res.payload.resumed, true)
    assert.equal(res.payload.operator, 'alice')
    assert.equal(res.payload.evidence, 'ended')
    assert.equal(repos.wakeFreezes.active('dsh-admin-1'), undefined)
    assert.equal(db.listEvents({ kinds: ['channel/wake-session-resumed'] }).length, 1)
    res = await call(db, { action: 'resume-wake', dshSessionId: 'dsh-admin-1', operator: 'alice', reason: '重复恢复' })
    assert.equal(res.status, 400)
    assert.equal(res.payload.code, 'NOT_FROZEN')
  } finally { cleanup() }
})
