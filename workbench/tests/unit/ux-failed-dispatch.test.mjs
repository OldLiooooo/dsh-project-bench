// UX 失败派单：失败持久读模型 + 显式 retryOf 新尝试（backend only；真实 SQLite 控制面 + fake host）。
// 覆盖：真实失败落库可由 listFailedDispatches 只读列出；同键只重放旧失败不重发；
// 新键 + retryOf 生成独立尝试（失败重试 / 启动中 / 成功）且持久关联旧失败；非法 retryOf 以 INVALID 零副作用拒绝；limit 边界。
import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as leases from '../../host/leases.js'
import * as projectApi from '../../host/project.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { executeUnifiedDispatch, getDispatchRequest, listDispatchExceptions, listFailedDispatches, buildPanelDispatchInput } from '../../host/unified-dispatch.js'
import { createDispatchGitRepo } from '../fixtures/dispatch-git-sandbox.mjs'
import * as workspaceLease from '../../workspaces/lease.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function makeEnv(projectId) {
  // 与 bot-unification-i2 / reliability 相同：临时 Git 主树 + 真实 ProjectDb/control plane + 可控 fake host。
  const repo = createDispatchGitRepo('wb-ux-failed-')
  const root = repo.root
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId, projectName: projectId, root })
  db.setMeta('scheduler.mode', 'unified')
  const pm = projectApi.bindPmSession(db, { dshSessionId: 'dsh-pm-' + projectId })
  const plane = controlPlaneFor(db)
  const starts = []
  let hostFails = false
  let gate = null
  const ctx = {
    logger: { warn: () => {}, info: () => {} },
    subagents: {
      startActivation: async (spec) => {
        starts.push(spec)
        const current = gate
        if (current) { gate = null; await new Promise((resolve) => { current.resolve = resolve }) }
        if (hostFails) throw new Error('host boom')
        return { id: spec.childId, status: 'running' }
      },
    },
  }
  const registry = { open: () => db, rootForWorkspace: () => ({ root, workspaceId: 'ws' }), listProjects: () => [{ workspaceId: 'ws', root, exists: true }] }
  const deps = { ctx, registry, store, leases, project: projectApi }
  const actor = {
    kind: 'pm', db, root, cwd: root, dshSessionId: pm.dshSessionId, rootInfo: { root, workspaceId: 'ws' }, session: pm,
    botId: 'pm:' + projectId, mainSession: true, appointmentRoles: ['PM'],
  }
  const parentAgent = { session: { id: pm.dshSessionId }, status: 'idle' }
  function addBot(id, displayName) {
    return plane.registerBot({ id, displayName, capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] })
  }
  function work(title, type = 'implement') {
    const unit = plane.createUnit({ title: title + ' 单元' }).id
    return { unitId: unit, item: plane.createWorkItem({ deliveryUnitId: unit, title, type }) }
  }
  return {
    root, db, plane, pm, starts, ctx, deps, actor, parentAgent, addBot, work,
    failHost() { hostFails = true },
    healHost() { hostFails = false },
    armGate() { const next = {}; gate = next; return next },
    cleanup() { workspaceLease.resetLeases(); try { db.close() } catch { /* */ } repo.cleanup() },
  }
}

function run(env, input) {
  return executeUnifiedDispatch({ ctx: env.ctx, deps: env.deps, actor: env.actor, parentAgent: env.parentAgent, input })
}

function countRows(db, table) { return Number(db.db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n) }
function rawRequest(db, requestKey) {
  return db.db.prepare('SELECT * FROM bot_dispatch_requests WHERE project_id=? AND request_key=?').get(db.projectId, requestKey)
}
function rawResult(db, requestKey) { return JSON.parse(rawRequest(db, requestKey).result_json) }

/** 直接落 SQLite 的辅助夹具（只用于 limit/异常目标等边界；主流程走真实 executeUnifiedDispatch）。 */
function seedRequest(db, options) {
  const {
    id, requestKey, status = 'failed', workItemId, deliveryUnitId, updatedAt, createdAt,
    result = {}, errorCode = 'SPAWN_FAILED', errorMessage = 'seed failure',
    projectId = db.projectId, mode = 'direct', targetBotId = 'seed-bot', chosenBotId = 'seed-bot',
  } = options
  db.db.prepare("INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,target_bot_id,work_item_id,delivery_unit_id,status,chosen_bot_id,result_json,error_code,error_message,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, projectId, requestKey, 'hash-' + id, mode, targetBotId, workItemId, deliveryUnitId, status, chosenBotId, JSON.stringify(result), errorCode, errorMessage, createdAt || updatedAt, updatedAt)
}

test('失败派单持久读模型：真实宿主失败可从 SQLite 只读列出（原因/标题/时间/关联），同键只重放不重发', async () => {
  const env = makeEnv('p-ux-fail-read')
  try {
    env.addBot('a-bot', '小林')
    const w = env.work('失败派单读模型')
    env.failHost()
    const input = { source: 'pm-tool', requestKey: 'ux-fail-key', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '实现失败读模型', brief: 'x' }
    await assert.rejects(run(env, input), (error) => error.code === 'SPAWN_FAILED' && /host boom/.test(error.message))
    assert.equal(env.starts.length, 1, '真实调用宿主一次并失败')
    const rawBefore = rawRequest(env.db, 'ux-fail-key')
    assert.equal(rawBefore.status, 'failed')
    assert.equal(rawResult(env.db, 'ux-fail-key').retryOf, undefined)
    const eventsBefore = countRows(env.db, 'events')

    const failed = listFailedDispatches(env.db)
    assert.ok(Array.isArray(failed))
    assert.equal(failed.length, 1)
    const item = failed[0]
    assert.equal(item.id, rawBefore.id)
    assert.equal(item.requestKey, 'ux-fail-key')
    assert.equal(item.status, 'failed')
    assert.equal(item.workItemId, w.item.id)
    assert.equal(item.deliveryUnitId, w.unitId)
    assert.equal(item.workItemTitle, '失败派单读模型')
    assert.equal(item.mode, 'direct')
    assert.equal(item.targetBotId, 'a-bot')
    assert.equal(item.chosenBotId, 'a-bot')
    assert.equal(item.errorCode, 'SPAWN_FAILED')
    assert.match(item.errorMessage, /host boom/)
    assert.equal(item.createdAt, rawBefore.created_at)
    assert.equal(item.updatedAt, rawBefore.updated_at)
    assert.equal(item.retryOf, undefined)
    assert.equal(item.result.retryOf, undefined)
    assert.ok(Object.prototype.hasOwnProperty.call(item, 'session'))
    assert.ok(item.session === null || typeof item.session === 'object')
    if (item.session) assert.equal(item.session.status, 'failed', '失败关联会话若存在应反映真实失败状态')
    assert.deepEqual(item.attempts.map((attempt) => [attempt.requestKey, attempt.status, attempt.retryOf]), [['ux-fail-key', 'failed', undefined]])
    // 只读：不改目标行、不写事件、不改状态
    assert.deepEqual(rawRequest(env.db, 'ux-fail-key'), rawBefore)
    assert.equal(countRows(env.db, 'events'), eventsBefore)
    assert.equal(countRows(env.db, 'bot_dispatch_requests'), 1)
    // failed 不进 unknown/host_confirmed 的异常任务列表
    assert.equal(listDispatchExceptions(env.db).some((row) => row.requestKey === 'ux-fail-key'), false)
    // 面板入口透传 retryOf（供 Control Room 显式新尝试使用）
    assert.equal(buildPanelDispatchInput({ workItemId: w.item.id, retryOf: 'ux-fail-key', prompt: '重试' }, 'panel-key').retryOf, 'ux-fail-key')

    // 同键同内容重提：仍然只重放持久失败，不新增请求、不重发宿主、不推进状态
    await assert.rejects(run(env, input), (error) => error.code === 'SPAWN_FAILED' && /host boom/.test(error.message)
      && error.details && error.details.replayed === true && error.details.requestId === rawBefore.id && error.details.status === 'failed')
    assert.equal(env.starts.length, 1, '同键重放不再次调用宿主 startActivation')
    assert.equal(countRows(env.db, 'bot_dispatch_requests'), 1, '同键重放不新增请求')
    assert.deepEqual(rawRequest(env.db, 'ux-fail-key'), rawBefore, '重放不得改写旧失败记录（updated_at/result_json 均不变）')
    assert.equal(countRows(env.db, 'events'), eventsBefore)
    assert.equal(countRows(env.db, 'assignments'), 0)

    // 同一旧键额外带 retryOf = 内容变化：REQUEST_CONTENT_CHANGED，不能被当作新尝试或自动重试
    await assert.rejects(run(env, { ...input, retryOf: 'ux-fail-key' }), (error) => error.code === 'REQUEST_CONTENT_CHANGED' && error.details.requestKey === 'ux-fail-key')
    assert.equal(env.starts.length, 1)
    assert.equal(countRows(env.db, 'bot_dispatch_requests'), 1)
  } finally { env.cleanup() }
})

test('显式 retryOf：新 key 生成独立尝试（失败重试/启动中/成功），旧失败原样保留，retryOf 持久且参与摘要', async () => {
  const env = makeEnv('p-ux-fail-retry')
  try {
    env.addBot('a-bot', '小林')
    const w = env.work('显式重试工作项')
    env.failHost()
    const base = { source: 'pm-tool', mode: 'direct', targetBotId: 'a-bot', workItemId: w.item.id, risk: 'quick', action: '显式重试实现', brief: 'x' }
    await assert.rejects(run(env, { ...base, requestKey: 'old-failed' }), (error) => error.code === 'SPAWN_FAILED')
    assert.equal(env.starts.length, 1)
    const oldRaw = rawRequest(env.db, 'old-failed')
    const oldResult = JSON.parse(oldRaw.result_json)
    assert.equal(oldRaw.status, 'failed')
    assert.equal(oldResult.retryOf, undefined)
    assert.equal(getDispatchRequest(env.db, 'old-failed').retryOf, undefined)

    // 第一次显式新尝试：仍然失败；retryOf 在 initialResult 持久化，旧失败不被覆盖
    await assert.rejects(run(env, { ...base, requestKey: 'retry-failed-1', retryOf: 'old-failed' }), (error) => error.code === 'SPAWN_FAILED')
    assert.equal(env.starts.length, 2)
    const failedRetryRaw = rawRequest(env.db, 'retry-failed-1')
    const failedRetry = getDispatchRequest(env.db, 'retry-failed-1')
    assert.equal(failedRetry.status, 'failed')
    assert.equal(failedRetry.errorCode, 'SPAWN_FAILED')
    assert.equal(failedRetry.retryOf, 'old-failed')
    assert.equal(failedRetry.result.retryOf, 'old-failed')
    assert.equal(failedRetry.result.normalizedRequest.retryOf, 'old-failed', 'retryOf 进入 normalizedRequest 审计')
    assert.notEqual(failedRetry.id, oldRaw.id)
    assert.notEqual(failedRetry.payloadHash, oldRaw.payload_hash, 'retryOf 参与 normalized payload hash')
    assert.deepEqual(rawRequest(env.db, 'old-failed'), oldRaw, '旧失败记录不因新尝试改变')

    let listed = listFailedDispatches(env.db)
    assert.deepEqual(listed.map((row) => row.requestKey), ['retry-failed-1', 'old-failed'], '按 updated_at DESC')
    assert.equal(listed[0].retryOf, 'old-failed')
    assert.equal(listed[1].retryOf, undefined)
    assert.equal(listed[1].errorMessage, oldRaw.error_message)
    assert.equal(listed[1].updatedAt, oldRaw.updated_at)
    assert.deepEqual(listed[0].attempts.map((attempt) => [attempt.requestKey, attempt.status, attempt.retryOf]), [
      ['old-failed', 'failed', undefined], ['retry-failed-1', 'failed', 'old-failed'],
    ], 'attempts 谱系按创建顺序且保留 retryOf 关联')

    // 第二次显式新尝试：宿主恢复成功；用 gate 停在宿主确认前，核对未决记录与旧失败并存
    env.healHost()
    const gate = env.armGate()
    const retryInput = { ...base, requestKey: 'attempt-2', retryOf: 'retry-failed-1' }
    const pending = run(env, retryInput)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(env.starts.length, 3)
    const during = getDispatchRequest(env.db, 'attempt-2')
    assert.ok(during, '新尝试的独立记录在宿主返回前已存在')
    assert.ok(during.status === 'pending_host' || during.status === 'starting_host', '新尝试处于未决状态：' + during.status)
    assert.equal(during.retryOf, 'retry-failed-1')
    assert.equal(during.result.retryOf, 'retry-failed-1')
    assert.equal(during.result.normalizedRequest.retryOf, 'retry-failed-1')
    assert.notEqual(during.id, failedRetry.id)
    assert.notEqual(during.id, oldRaw.id)
    assert.notEqual(during.payloadHash, failedRetryRaw.payload_hash)
    listed = listFailedDispatches(env.db)
    assert.deepEqual(listed.map((row) => row.requestKey), ['retry-failed-1', 'old-failed'], '未决新尝试不出现在失败列表，也不把旧失败挤掉')
    assert.deepEqual(listed[0].attempts.map((attempt) => [attempt.requestKey, attempt.status]), [
      ['old-failed', 'failed'], ['retry-failed-1', 'failed'], ['attempt-2', during.status],
    ])
    // 启动确认中的同键重放仍是 pending，不会再次调用宿主
    await assert.rejects(run(env, retryInput), (error) => error.code === 'DISPATCH_START_PENDING' && error.details.status === 'starting_host')
    assert.equal(env.starts.length, 3)

    gate.resolve()
    const done = await pending
    assert.equal(done.created, true)
    assert.equal(done.replayed, false)
    assert.equal(done.request.status, 'succeeded')
    assert.equal(done.request.retryOf, 'retry-failed-1')
    assert.equal(env.starts.length, 3)

    const fresh = getDispatchRequest(env.db, 'attempt-2')
    assert.equal(fresh.status, 'succeeded')
    assert.equal(fresh.retryOf, 'retry-failed-1')
    assert.equal(fresh.result.retryOf, 'retry-failed-1', 'succeeded 回填 result_json 后 retryOf 仍在')
    assert.equal(fresh.result.normalizedRequest.retryOf, 'retry-failed-1')
    assert.equal(rawResult(env.db, 'attempt-2').retryOf, 'retry-failed-1')
    assert.equal(fresh.result.runId, done.run.id)
    // 旧失败（含第一次失败的显式重试）原样保留
    assert.deepEqual(rawRequest(env.db, 'old-failed'), oldRaw, '旧失败记录/结果不得被新尝试覆盖')
    assert.deepEqual(rawRequest(env.db, 'retry-failed-1'), failedRetryRaw, '失败的显式重试记录也不被后续成功尝试改写')
    assert.equal(countRows(env.db, 'bot_dispatch_requests'), 3)
    assert.equal(env.db.db.prepare("SELECT COUNT(*) AS n FROM bot_dispatch_requests WHERE work_item_id=? AND status='failed'").get(w.item.id).n, 2)
    listed = listFailedDispatches(env.db)
    assert.deepEqual(listed.map((row) => row.requestKey), ['retry-failed-1', 'old-failed'])
    assert.deepEqual(listed[0].attempts.map((attempt) => [attempt.requestKey, attempt.status, attempt.retryOf]), [
      ['old-failed', 'failed', undefined], ['retry-failed-1', 'failed', 'old-failed'], ['attempt-2', 'succeeded', 'retry-failed-1'],
    ])
    const requestedEvents = env.db.listEvents({ kinds: ['dispatch/requested'] })
    assert.equal(requestedEvents.find((event) => event.payload.requestKey === 'attempt-2').payload.retryOf, 'retry-failed-1', 'dispatch/requested 审计带 retryOf')
    assert.equal(requestedEvents.find((event) => event.payload.requestKey === 'old-failed').payload.retryOf, undefined, '旧记录审计不凭空出现 retryOf')

    // 新键同内容重放：返回同一 Run，不新增宿主调用
    const replay = await run(env, retryInput)
    assert.equal(replay.replayed, true)
    assert.equal(replay.created, false)
    assert.equal(replay.run.id, done.run.id)
    assert.equal(replay.request.retryOf, 'retry-failed-1')
    assert.equal(env.starts.length, 3)

    // retryOf 参与同键内容比对：新键去掉或改动 retryOf 都是 REQUEST_CONTENT_CHANGED，不误当重放
    const { retryOf: _dropped, ...withoutRetryOf } = retryInput
    await assert.rejects(run(env, withoutRetryOf), (error) => error.code === 'REQUEST_CONTENT_CHANGED' && error.details.requestKey === 'attempt-2')
    await assert.rejects(run(env, { ...retryInput, retryOf: 'old-failed' }), (error) => error.code === 'REQUEST_CONTENT_CHANGED' && error.details.requestKey === 'attempt-2')
    assert.equal(env.starts.length, 3)
    assert.equal(countRows(env.db, 'bot_dispatch_requests'), 3)

    // 旧失败键无 retryOf 原样重提：仍是同一失败重放，不因该键现在“已有后续尝试”而自动重试
    await assert.rejects(run(env, { ...base, requestKey: 'old-failed' }), (error) => error.code === 'SPAWN_FAILED' && error.details.replayed === true && error.details.requestId === oldRaw.id)
    assert.equal(env.starts.length, 3)
    assert.deepEqual(rawRequest(env.db, 'old-failed'), oldRaw)

    // 非法 retryOf：INVALID，且不新增任何派单/事件/宿主启动
    const w2 = env.work('另一个工作项')
    seedRequest(env.db, { id: 'dr-unknown-other', requestKey: 'unknown-other', status: 'unknown', workItemId: w2.item.id, deliveryUnitId: w2.unitId, updatedAt: '2026-12-20T00:00:00.000Z', errorCode: 'HOST_START_UNKNOWN', errorMessage: '未知' })
    seedRequest(env.db, { id: 'dr-foreign-failed', requestKey: 'foreign-failed', status: 'failed', projectId: 'p-ux-fail-other', workItemId: w.item.id, deliveryUnitId: w.unitId, updatedAt: '2026-12-20T00:00:01.000Z' })
    const rowsBefore = countRows(env.db, 'bot_dispatch_requests')
    const eventsBefore = countRows(env.db, 'events')
    const startsBefore = env.starts.length
    const badCases = [
      ['ghost', { retryOf: 'no-such-key' }, 'RETRY_TARGET_NOT_FOUND'],
      ['succeeded-target', { retryOf: 'attempt-2' }, 'RETRY_TARGET_NOT_FAILED'],
      ['unknown-target', { workItemId: w2.item.id, retryOf: 'unknown-other' }, 'RETRY_TARGET_NOT_FAILED'],
      ['cross-work-item', { workItemId: w2.item.id, retryOf: 'old-failed' }, 'RETRY_TARGET_WORK_ITEM_MISMATCH'],
      ['cross-project', { retryOf: 'foreign-failed' }, 'RETRY_TARGET_NOT_FOUND'],
      ['empty', { retryOf: '' }, undefined],
      ['blank', { retryOf: '   ' }, undefined],
      ['too-long', { retryOf: 'x'.repeat(201) }, undefined],
      ['number', { retryOf: 123 }, undefined],
      ['array', { retryOf: ['old-failed'] }, undefined],
      ['object', { retryOf: { key: 'old-failed' } }, undefined],
    ]
    for (const [label, patch, reason] of badCases) {
      await assert.rejects(run(env, { ...base, requestKey: 'bad-retry-' + label, ...patch }), (error) => (
        error.code === 'INVALID' && (reason === undefined || (error.details && error.details.reason === reason))
      ), '非法 retryOf 应以 INVALID 拒绝：' + label)
    }
    assert.equal(countRows(env.db, 'bot_dispatch_requests'), rowsBefore, '非法 retryOf 零新增派单')
    assert.equal(countRows(env.db, 'events'), eventsBefore, '非法 retryOf 零事件（无审计/状态写入）')
    assert.equal(countRows(env.db, 'control_runs'), 1, '非法 retryOf 不新建 Run')
    assert.equal(env.starts.length, startsBefore, '非法 retryOf 零宿主启动')
    assert.equal(env.plane.repos.workItems.get(w2.item.id).status, 'pending', '其他工作项未被误派')
    // 跨项目同键的失败记录不会出现在本项目的失败读模型
    assert.equal(listFailedDispatches(env.db).some((row) => row.requestKey === 'foreign-failed'), false)
    assert.equal(listFailedDispatches(env.db).length, 2)

    // null 等价于未提供：不因格式被拒，后续业务校验照常（当前工作项已被 active 负责人占用 → CONFLICT）
    await assert.rejects(run(env, { ...base, requestKey: 'null-retry', retryOf: null }), (error) => error.code === 'CONFLICT' && error.details.code === 'WORK_ITEM_ALREADY_ASSIGNED')
    assert.equal(env.starts.length, startsBefore)
    assert.equal(countRows(env.db, 'bot_dispatch_requests'), rowsBefore)
    assert.equal(countRows(env.db, 'events'), eventsBefore)
  } finally { env.cleanup() }
})

test('listFailedDispatches limit 边界：默认 20、上限 100、非法值回落；只读且按 updated_at DESC、项目隔离', () => {
  const env = makeEnv('p-ux-fail-limits')
  try {
    assert.deepEqual(listFailedDispatches(env.db), [], '空库返回空数组')
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0)
    for (let i = 0; i < 105; i += 1) {
      const iso = new Date(baseMs + i * 1000).toISOString()
      seedRequest(env.db, { id: 'dr-seed-' + String(i).padStart(3, '0'), requestKey: 'seed-' + String(i).padStart(3, '0'), workItemId: 'wi-seed-' + i, deliveryUnitId: 'du-seed', updatedAt: iso, errorMessage: 'seed failure #' + i })
    }
    // 非 failed 与其它项目记录绝不能混入
    seedRequest(env.db, { id: 'dr-seed-succeeded', requestKey: 'seed-succeeded', status: 'succeeded', workItemId: 'wi-succeeded', deliveryUnitId: 'du-seed', updatedAt: new Date(baseMs + 999000).toISOString(), errorCode: null, errorMessage: null })
    seedRequest(env.db, { id: 'dr-seed-unknown', requestKey: 'seed-unknown', status: 'unknown', workItemId: 'wi-unknown', deliveryUnitId: 'du-seed', updatedAt: new Date(baseMs + 999000).toISOString(), errorCode: 'HOST_START_UNKNOWN', errorMessage: 'unknown' })
    seedRequest(env.db, { id: 'dr-seed-foreign', requestKey: 'seed-foreign', status: 'failed', projectId: 'p-ux-fail-other', workItemId: 'wi-foreign', deliveryUnitId: 'du-seed', updatedAt: new Date(baseMs + 999000).toISOString() })
    const snapshot = () => {
      const row = env.db.db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(result_json)),0) AS size, MAX(updated_at) AS newest FROM bot_dispatch_requests').get()
      return JSON.stringify({ ...row, events: countRows(env.db, 'events') })
    }
    const before = snapshot()
    const keys = (rows) => rows.map((row) => row.requestKey)

    const defaults = listFailedDispatches(env.db)
    assert.equal(defaults.length, 20, '默认 limit 20')
    assert.deepEqual(keys(defaults), Array.from({ length: 20 }, (_, n) => 'seed-' + String(104 - n).padStart(3, '0')))
    assert.equal(defaults[0].updatedAt, new Date(baseMs + 104000).toISOString())
    assert.equal(defaults[0].errorMessage, 'seed failure #104')
    assert.equal(defaults[0].status, 'failed')
    assert.equal(defaults[0].workItemId, 'wi-seed-104')
    assert.equal(defaults[0].deliveryUnitId, 'du-seed')
    for (let i = 1; i < defaults.length; i += 1) assert.ok(defaults[i - 1].updatedAt >= defaults[i].updatedAt, 'updated_at DESC')
    assert.equal(defaults.some((row) => row.requestKey === 'seed-succeeded' || row.requestKey === 'seed-unknown' || row.requestKey === 'seed-foreign'), false)
    assert.equal(defaults.every((row) => row.status === 'failed'), true)

    assert.equal(listFailedDispatches(env.db, {}).length, 20)
    assert.deepEqual(keys(listFailedDispatches(env.db, { limit: 1 })), ['seed-104'])
    assert.deepEqual(keys(listFailedDispatches(env.db, { limit: 3 })), ['seed-104', 'seed-103', 'seed-102'])
    assert.deepEqual(keys(listFailedDispatches(env.db, { limit: '7' })), ['seed-104', 'seed-103', 'seed-102', 'seed-101', 'seed-100', 'seed-099', 'seed-098'])
    assert.equal(listFailedDispatches(env.db, { limit: 2.9 }).length, 2, '小数向下取整')
    const hundred = listFailedDispatches(env.db, { limit: 100 })
    assert.equal(hundred.length, 100)
    assert.equal(hundred[0].requestKey, 'seed-104')
    assert.equal(hundred[99].requestKey, 'seed-005')
    assert.equal(listFailedDispatches(env.db, { limit: 500 }).length, 100, '超过上限截为 100')
    assert.equal(listFailedDispatches(env.db, { limit: 0 }).length, 20, 'limit=0 回落默认 20')
    assert.equal(listFailedDispatches(env.db, { limit: -5 }).length, 20, '负数回落默认 20')
    assert.equal(listFailedDispatches(env.db, { limit: 'abc' }).length, 20, '非数字回落默认 20')
    assert.equal(listFailedDispatches(env.db, null).length, 20)
    assert.equal(listFailedDispatches(env.db, { limit: Number.MAX_SAFE_INTEGER }).length, 100)
    // 可选精确过滤仍受 limit 约束
    assert.deepEqual(keys(listFailedDispatches(env.db, { workItemId: 'wi-seed-50' })), ['seed-050'])
    assert.equal(listFailedDispatches(env.db, { deliveryUnitId: 'du-seed', limit: 2 }).length, 2)
    assert.deepEqual(listFailedDispatches(env.db, { workItemId: 'wi-not-exist' }), [])
    // 全部读取均为只读：数据、事件均未变化
    assert.equal(snapshot(), before, '读模型不写库、不追加事件、不改 updated_at')
  } finally { env.cleanup() }
})
