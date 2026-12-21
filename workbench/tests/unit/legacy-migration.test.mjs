// ADR-0009 §6.2 旧对象迁移映射 单元测试。
// 运行：node --test --test-isolation=none workbench/tests/unit/legacy-migration.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import {
  migrateLegacyProject, mapSliceState, mapTaskStatus, mapSessionRunStatus,
  readLegacyIdMap, lookupLegacyMapping, lookupLegacyByNewId,
  IDMAP_META_KEY, LEGACY_MIGRATION_EVENT_KIND,
} from '../../storage/legacy-migration.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PID = 'proj-legacy'
const T = '2026-11-01T00:00:00.000Z'

function withDb(fn) {
  const root = mkdtempSync(join(HERE, '.tmp-legacy-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: PID, projectName: '旧对象迁移', root })
  try {
    return fn(db)
  } finally {
    try { db.close() } catch { /* closed */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* best */ }
  }
}

// ---- 旧表数据插入（列名以 host/schema.js 为准）----

function insertSlice(db, s) {
  db.db.prepare(
    `INSERT INTO slices(id, project_id, type, key, title, parent_id, status, owner_role, acceptance_json, verified_by, verified_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(s.id, PID, s.type ?? 'workitem', s.key ?? s.id, s.title ?? s.id, s.parentId ?? null, s.status ?? 'open',
    s.ownerRole ?? null, JSON.stringify(s.acceptance ?? {}), s.verifiedBy ?? null, s.verifiedAt ?? null,
    s.createdAt ?? T, s.updatedAt ?? s.createdAt ?? T)
}

function insertTask(db, t) {
  db.db.prepare(
    `INSERT INTO tasks(id, project_id, slice_id, title, status, assignee_session, acceptance_json, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(t.id, PID, t.sliceId, t.title ?? t.id, t.status ?? 'pending', t.assigneeSession ?? null,
    JSON.stringify(t.acceptance ?? {}), t.createdAt ?? T, t.updatedAt ?? t.createdAt ?? T)
}

function insertSession(db, s) {
  db.db.prepare(
    `INSERT INTO sessions(id, project_id, name, kind, role, slice_id, dsh_session_id, parent_session_id, provider, model, reasoning_effort, status, started_at, ended_at, handoff_id, context_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(s.id, PID, s.name ?? s.id, s.kind ?? 'task', s.role ?? null, s.sliceId ?? null, s.dshSessionId ?? null,
    null, null, null, null, s.status ?? 'active', s.startedAt ?? T, s.endedAt ?? null, null,
    JSON.stringify(s.context ?? {}))
}

function insertDelivery(db, d) {
  db.db.prepare(
    `INSERT INTO deliveries(id, project_id, slice_id, branch, pr_ref, head_sha, merge_sha, state, opened_by, opened_at, merged_at, last_error)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(d.id, PID, d.sliceId, d.branch ?? null, d.prRef ?? null, d.headSha ?? null, d.mergeSha ?? null,
    d.state ?? 'open', d.openedBy ?? null, d.openedAt ?? T, d.mergedAt ?? null, null)
}

/** 一套覆盖各旧状态/类型的最小旧库数据。 */
function seedLegacy(db) {
  // slices：1 个 module 容器 + 7 个 workitem（覆盖 done/verified/in_progress/review/blocked/open/abandoned）
  insertSlice(db, { id: 's-mod-1', type: 'module', key: 'pay', title: '支付模块', status: 'in_progress', createdAt: '2026-10-01T00:00:00.000Z' })
  insertSlice(db, {
    id: 's-wi-done', type: 'workitem', key: 'pay-refund', title: '支付退款', parentId: 's-mod-1', status: 'done',
    ownerRole: '码农', acceptance: { criteria: ['可退款', '幂等'] },
    createdAt: '2026-10-02T00:00:00.000Z', updatedAt: '2026-10-09T00:00:00.000Z',
  })
  insertSlice(db, {
    id: 's-wi-verified', type: 'workitem', key: 'pay-recharge', title: '充值', status: 'verified',
    verifiedBy: 'QA-1', verifiedAt: '2026-11-05T00:00:00.000Z', createdAt: '2026-10-03T00:00:00.000Z',
  })
  insertSlice(db, { id: 's-wi-active', type: 'workitem', key: 'pay-active', title: '进行中', status: 'in_progress', createdAt: '2026-10-04T00:00:00.000Z' })
  insertSlice(db, { id: 's-wi-review', type: 'workitem', key: 'pay-review', title: '评审中', status: 'review', createdAt: '2026-10-05T00:00:00.000Z' })
  insertSlice(db, { id: 's-wi-blocked', type: 'workitem', key: 'pay-blocked', title: '阻塞项', status: 'blocked', createdAt: '2026-10-06T00:00:00.000Z' })
  insertSlice(db, { id: 's-wi-open', type: 'workitem', key: 'pay-open', title: '未开始', status: 'open', createdAt: '2026-10-07T00:00:00.000Z' })
  insertSlice(db, { id: 's-wi-abandoned', type: 'workitem', key: 'pay-abandoned', title: '已废弃', status: 'abandoned', createdAt: '2026-10-08T00:00:00.000Z' })

  // tasks：6 个可映射（覆盖 pending/in_progress/done/blocked/review/failed）+ 2 个应跳过（module 下、孤儿）
  insertTask(db, { id: 't-done', sliceId: 's-wi-done', title: '实现退款', status: 'done', assigneeSession: 'sess-task-done', acceptance: { done: ['用例通过'] }, createdAt: '2026-10-02T00:01:00.000Z' })
  insertTask(db, { id: 't-pending', sliceId: 's-wi-verified', title: '验收准备', status: 'pending', createdAt: '2026-10-03T00:01:00.000Z' })
  insertTask(db, { id: 't-active', sliceId: 's-wi-active', title: '进行中任务', status: 'in_progress', createdAt: '2026-10-04T00:01:00.000Z' })
  insertTask(db, { id: 't-review', sliceId: 's-wi-review', title: '评审任务', status: 'review', createdAt: '2026-10-05T00:01:00.000Z' })
  insertTask(db, { id: 't-blocked', sliceId: 's-wi-blocked', title: '阻塞任务', status: 'blocked', createdAt: '2026-10-06T00:01:00.000Z' })
  insertTask(db, { id: 't-failed', sliceId: 's-wi-open', title: '失败任务', status: 'failed', createdAt: '2026-10-07T00:01:00.000Z' })
  insertTask(db, { id: 't-module', sliceId: 's-mod-1', title: '模块下任务', status: 'pending', createdAt: '2026-10-08T00:01:00.000Z' })
  insertTask(db, { id: 't-missing', sliceId: 's-nonexistent', title: '孤儿任务', status: 'pending', createdAt: '2026-10-09T00:01:00.000Z' })

  // sessions：6 个 task/qa 可映射 + 2 个非映射类型（pm、subagent）
  insertSession(db, { id: 'sess-pm', kind: 'pm', name: '项目办公室', role: null, dshSessionId: 'dsh-pm', status: 'active', startedAt: '2026-10-01T00:00:01.000Z' })
  insertSession(db, {
    id: 'sess-task-done', kind: 'task', name: '码农-支付退款-实现', role: '码农', sliceId: 's-wi-done', dshSessionId: 'dsh-task-1',
    status: 'done', startedAt: '2026-11-02T00:00:00.000Z', endedAt: '2026-11-02T01:00:00.000Z',
    context: { botId: 'bot-pay', taskId: 't-done' },
  })
  insertSession(db, {
    id: 'sess-qa', kind: 'qa', name: '验收-充值-验收', role: '测试', sliceId: 's-wi-verified', dshSessionId: 'dsh-qa-1',
    status: 'active', startedAt: '2026-11-03T00:00:00.000Z', endedAt: null, context: {},
  })
  insertSession(db, {
    id: 'sess-task-failed', kind: 'task', name: '码农-进行中-实现', role: '码农', sliceId: 's-wi-active', dshSessionId: 'dsh-task-2',
    status: 'failed', startedAt: '2026-11-04T00:00:00.000Z', endedAt: '2026-11-04T00:10:00.000Z', context: {},
  })
  insertSession(db, {
    id: 'sess-task-int', kind: 'task', name: '产品-支付退款-PRD', role: '产品', sliceId: 's-wi-done', dshSessionId: 'dsh-task-3',
    status: 'interrupted', startedAt: '2026-11-04T02:00:00.000Z', endedAt: '2026-11-04T02:30:00.000Z',
    context: { botId: 'bot-pay' },
  })
  insertSession(db, {
    id: 'sess-ended', kind: 'task', name: '发布-未开始-发布', role: '发布', sliceId: 's-wi-open', dshSessionId: 'dsh-task-4',
    status: 'ended', startedAt: '2026-11-05T00:00:00.000Z', endedAt: '2026-11-05T00:30:00.000Z', context: {},
  })
  insertSession(db, {
    id: 'sess-module', kind: 'task', name: '码农-支付模块-实现', role: '码农', sliceId: 's-mod-1', dshSessionId: 'dsh-task-5',
    status: 'done', startedAt: '2026-11-05T01:00:00.000Z', endedAt: '2026-11-05T01:30:00.000Z', context: {},
  })
  insertSession(db, {
    id: 'sess-sub', kind: 'subagent', name: '子代理-1', role: null, dshSessionId: 'dsh-sub', status: 'done',
    startedAt: '2026-11-05T02:00:00.000Z', endedAt: '2026-11-05T02:10:00.000Z', context: {},
  })

  // deliveries：旧表保留为历史，不迁入新表
  insertDelivery(db, {
    id: 'del-1', sliceId: 's-wi-done', branch: 'feat/refund', headSha: 'sha-head-1', mergeSha: 'sha-merge-1',
    state: 'merged', openedBy: '码农-sess', openedAt: '2026-11-06T00:00:00.000Z', mergedAt: '2026-11-07T00:00:00.000Z',
  })
  insertDelivery(db, {
    id: 'del-2', sliceId: 's-wi-verified', branch: 'feat/recharge', headSha: 'sha-head-2', state: 'open',
    openedAt: '2026-11-08T00:00:00.000Z',
  })
}

const countOf = (db, table) => Number(db.db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n)

// ---------------------------------------------------------------------------

test('首次迁移：slices→delivery_units、tasks→work_items、sessions→assignments+control_runs，state/status 映射正确', () => {
  withDb((db) => {
    seedLegacy(db)
    const first = migrateLegacyProject(db)

    // ---- 返回值 ----
    assert.deepEqual(first.mapped, { deliveryUnits: 7, workItems: 6, assignments: 6, controlRuns: 6 })
    assert.equal(first.skipped.deliveryUnits, 0)
    assert.equal(first.skipped.workItems, 2)
    assert.equal(first.skipped.assignments, 0)
    assert.equal(first.skipped.controlRuns, 0)
    assert.equal(first.skipped.modules, 1)
    assert.equal(first.skipped.sessions, 2)
    assert.equal(first.skipped.details.length, 2)
    assert.deepEqual(
      first.skipped.details.map((d) => [d.oldId, d.reason]).sort(),
      [['t-missing', 'slice-missing'], ['t-module', 'slice-is-module']],
    )
    assert.equal(first.idMapCount, 26)
    assert.equal(first.legacyDeliveries, 2)
    assert.equal(first.eventWritten, true)

    // ---- delivery_units ----
    const du = (id) => db.db.prepare('SELECT * FROM delivery_units WHERE id=?').get(id)
    const stateOf = (id) => JSON.parse(du(id).state_json)
    const factsOf = (id) => JSON.parse(du(id).facts_json)

    assert.equal(du('du-s-wi-done').title, '支付退款')
    assert.equal(du('du-s-wi-done').project_id, PID)
    assert.equal(du('du-s-wi-done').status, 'active')
    assert.equal(du('du-s-wi-done').created_at, '2026-10-02T00:00:00.000Z')
    assert.equal(du('du-s-wi-done').updated_at, '2026-10-09T00:00:00.000Z')
    assert.deepEqual(stateOf('du-s-wi-done'), {
      implementation: 'complete', verification: 'pending', integration: 'not_started', release: 'not_released',
    })
    assert.deepEqual(factsOf('du-s-wi-done'), {
      legacySliceId: 's-wi-done', legacyKey: 'pay-refund', legacyStatus: 'done', legacyParentId: 's-mod-1',
      legacyOwnerRole: '码农', legacyAcceptance: { criteria: ['可退款', '幂等'] },
      legacyVerifiedBy: null, legacyVerifiedAt: null,
    })
    assert.deepEqual(JSON.parse(du('du-s-wi-done').acceptance_json), ['可退款', '幂等'])

    // verified → implementation=complete + verification=passed
    assert.deepEqual(stateOf('du-s-wi-verified'), {
      implementation: 'complete', verification: 'passed', integration: 'not_started', release: 'not_released',
    })
    assert.equal(factsOf('du-s-wi-verified').legacyVerifiedBy, 'QA-1')
    assert.equal(factsOf('du-s-wi-verified').legacyVerifiedAt, '2026-11-05T00:00:00.000Z')
    assert.deepEqual(JSON.parse(du('du-s-wi-verified').acceptance_json), [])

    assert.deepEqual(stateOf('du-s-wi-active'), {
      implementation: 'active', verification: 'pending', integration: 'not_started', release: 'not_released',
    })
    assert.equal(stateOf('du-s-wi-review').implementation, 'active')
    assert.equal(stateOf('du-s-wi-review').verification, 'pending')
    assert.equal(stateOf('du-s-wi-blocked').implementation, 'blocked')
    assert.equal(stateOf('du-s-wi-blocked').verification, 'pending')
    assert.equal(stateOf('du-s-wi-open').implementation, 'pending')
    assert.equal(stateOf('du-s-wi-abandoned').implementation, 'pending')
    assert.equal(stateOf('du-s-wi-abandoned').verification, 'pending')

    // module 切片不建 DeliveryUnit
    assert.equal(du('du-s-mod-1'), undefined)
    assert.equal(countOf(db, 'delivery_units'), 7)

    // ---- work_items ----
    const wi = (id) => db.db.prepare('SELECT * FROM work_items WHERE id=?').get(id)
    const wiData = (id) => JSON.parse(wi(id).data_json)

    assert.equal(wi('wi-t-done').delivery_unit_id, 'du-s-wi-done')
    assert.equal(wi('wi-t-done').title, '实现退款')
    assert.equal(wi('wi-t-done').type, 'implement')
    assert.equal(wi('wi-t-done').status, 'done')
    assert.equal(wi('wi-t-done').created_at, '2026-10-02T00:01:00.000Z')
    assert.equal(wiData('wi-t-done').legacyTaskId, 't-done')
    assert.equal(wiData('wi-t-done').legacySliceId, 's-wi-done')
    assert.equal(wiData('wi-t-done').legacySliceKey, 'pay-refund')
    assert.equal(wiData('wi-t-done').legacyStatus, 'done')
    assert.equal(wiData('wi-t-done').legacyAssigneeSession, 'sess-task-done')
    assert.deepEqual(wiData('wi-t-done').legacyAcceptance, { done: ['用例通过'] })

    assert.equal(wi('wi-t-pending').status, 'pending')
    assert.equal(wi('wi-t-pending').delivery_unit_id, 'du-s-wi-verified')
    assert.equal(wi('wi-t-active').status, 'in_progress')
    assert.equal(wi('wi-t-blocked').status, 'blocked')
    // 旧枚举里不属于新合法集合的值 → pending
    assert.equal(wi('wi-t-review').status, 'pending')
    assert.equal(wi('wi-t-failed').status, 'pending')
    assert.equal(wiData('wi-t-review').legacyStatus, 'review')
    assert.equal(wiData('wi-t-failed').legacyStatus, 'failed')
    // module 下 / 孤儿 slice 的 task 不映射
    assert.equal(wi('wi-t-module'), undefined)
    assert.equal(wi('wi-t-missing'), undefined)
    assert.equal(countOf(db, 'work_items'), 6)

    // ---- assignments / control_runs ----
    const asg = (id) => db.db.prepare('SELECT * FROM assignments WHERE id=?').get(id)
    const run = (id) => db.db.prepare('SELECT * FROM control_runs WHERE id=?').get(id)
    const asgData = (id) => JSON.parse(asg(id).data_json)
    const runData = (id) => JSON.parse(run(id).data_json)

    // task 会话（带 botId + context.taskId）
    assert.equal(asg('asg-sess-task-done').owner_bot_id, 'bot-pay')
    assert.equal(asg('asg-sess-task-done').delivery_unit_id, 'du-s-wi-done')
    assert.equal(asg('asg-sess-task-done').work_item_id, 'wi-t-done')
    assert.equal(asg('asg-sess-task-done').status, 'active')
    assert.equal(asg('asg-sess-task-done').created_at, '2026-11-02T00:00:00.000Z')
    assert.equal(asg('asg-sess-task-done').updated_at, '2026-11-02T01:00:00.000Z')
    assert.equal(asgData('asg-sess-task-done').legacySessionId, 'sess-task-done')
    assert.equal(asgData('asg-sess-task-done').legacyRole, '码农')
    assert.equal(asgData('asg-sess-task-done').legacyKind, 'task')
    assert.equal(asgData('asg-sess-task-done').legacySliceId, 's-wi-done')
    assert.equal(asgData('asg-sess-task-done').legacyTaskId, 't-done')

    assert.equal(run('run-sess-task-done').assignment_id, 'asg-sess-task-done')
    assert.equal(run('run-sess-task-done').dsh_session_id, 'dsh-task-1')
    assert.equal(run('run-sess-task-done').status, 'succeeded')
    assert.equal(run('run-sess-task-done').ended_at, '2026-11-02T01:00:00.000Z')
    assert.equal(run('run-sess-task-done').idempotency_key, null)
    assert.equal(runData('run-sess-task-done').legacyRole, '码农')
    assert.equal(runData('run-sess-task-done').legacyKind, 'task')
    assert.equal(runData('run-sess-task-done').legacySliceId, 's-wi-done')

    // qa 会话：无 botId → owner 缺省 'legacy:'+role；active → running
    assert.equal(asg('asg-sess-qa').owner_bot_id, 'legacy:测试')
    assert.equal(asg('asg-sess-qa').delivery_unit_id, 'du-s-wi-verified')
    assert.equal(asg('asg-sess-qa').work_item_id, null)
    assert.equal(asgData('asg-sess-qa').legacyKind, 'qa')
    assert.equal(run('run-sess-qa').assignment_id, 'asg-sess-qa')
    assert.equal(run('run-sess-qa').dsh_session_id, 'dsh-qa-1')
    assert.equal(run('run-sess-qa').status, 'running')
    assert.equal(run('run-sess-qa').ended_at, null)

    // failed / interrupted → failed
    assert.equal(asg('asg-sess-task-failed').owner_bot_id, 'legacy:码农')
    assert.equal(asg('asg-sess-task-failed').delivery_unit_id, 'du-s-wi-active')
    assert.equal(run('run-sess-task-failed').status, 'failed')
    assert.equal(run('run-sess-task-failed').ended_at, '2026-11-04T00:10:00.000Z')
    assert.equal(asg('asg-sess-task-int').owner_bot_id, 'bot-pay')
    assert.equal(asg('asg-sess-task-int').work_item_id, null)
    assert.equal(run('run-sess-task-int').status, 'failed')
    assert.equal(run('run-sess-task-int').ended_at, '2026-11-04T02:30:00.000Z')

    // ended（其它）→ queued，且 ended_at 不写（非终态）
    assert.equal(asg('asg-sess-ended').delivery_unit_id, 'du-s-wi-open')
    assert.equal(asg('asg-sess-ended').updated_at, '2026-11-05T00:30:00.000Z')
    assert.equal(run('run-sess-ended').status, 'queued')
    assert.equal(run('run-sess-ended').ended_at, null)

    // 会话挂在 module 容器下 → DeliveryUnit/WorkItem 均为 null
    assert.equal(asg('asg-sess-module').delivery_unit_id, null)
    assert.equal(asg('asg-sess-module').work_item_id, null)
    assert.equal(asgData('asg-sess-module').legacySliceKey, 'pay')
    assert.equal(run('run-sess-module').status, 'succeeded')

    // pm / subagent 不映射
    assert.equal(asg('asg-sess-pm'), undefined)
    assert.equal(asg('asg-sess-sub'), undefined)
    assert.equal(run('run-sess-pm'), undefined)
    assert.equal(countOf(db, 'assignments'), 6)
    assert.equal(countOf(db, 'control_runs'), 6)

    // ---- 事件 ----
    const events = db.listEvents({ kinds: [LEGACY_MIGRATION_EVENT_KIND], limit: 10 })
    assert.equal(events.length, 1)
    assert.equal(events[0].kind, 'migration/legacy')
    assert.equal(events[0].subjectType, 'project')
    assert.equal(events[0].subjectId, PID)
    assert.deepEqual(events[0].payload.mapped, first.mapped)
    assert.deepEqual(events[0].payload.skipped, {
      deliveryUnits: 0, workItems: 2, assignments: 0, controlRuns: 0, modules: 1, sessions: 2,
    })
    assert.equal(events[0].payload.idMapAdded, 26)
    assert.equal(events[0].payload.idMapCount, 26)
    assert.equal(events[0].payload.legacyDeliveries, 2)
    assert.deepEqual(events[0].payload.legacyCounts, {
      slices: 8, workitemSlices: 7, moduleSlices: 1, tasks: 8, sessions: 8, deliveries: 2,
    })

    // ---- idmap 持久化 + 反查 ----
    const idMap = readLegacyIdMap(db)
    assert.equal(idMap.length, 26)
    assert.deepEqual(JSON.parse(db.getMeta(IDMAP_META_KEY)), idMap)
    assert.equal(new Set(idMap.map((e) => [e.oldType, e.oldId, e.newType].join(':'))).size, 26)
    for (const e of idMap) {
      assert.deepEqual(Object.keys(e).sort(), ['newId', 'newType', 'oldId', 'oldType'])
    }
    assert.ok(idMap.some((e) => e.oldType === 'slice' && e.oldId === 's-wi-done' && e.newType === 'delivery-unit' && e.newId === 'du-s-wi-done'))
    assert.ok(idMap.some((e) => e.oldType === 'slice-module' && e.oldId === 's-mod-1' && e.newType === 'container' && e.newId === 's-mod-1'))
    assert.ok(idMap.some((e) => e.oldType === 'task' && e.oldId === 't-done' && e.newType === 'work-item' && e.newId === 'wi-t-done'))
    assert.ok(idMap.some((e) => e.oldType === 'session' && e.oldId === 'sess-task-done' && e.newType === 'assignment' && e.newId === 'asg-sess-task-done'))
    assert.ok(idMap.some((e) => e.oldType === 'session' && e.oldId === 'sess-task-done' && e.newType === 'control-run' && e.newId === 'run-sess-task-done'))
    // 被跳过的旧对象不进 idmap
    for (const oldId of ['t-module', 't-missing', 'sess-pm', 'sess-sub']) {
      assert.equal(idMap.some((e) => e.oldId === oldId), false, oldId + ' 不应进 idmap')
    }

    assert.deepEqual(lookupLegacyMapping(db, 'task', 't-done'), [
      { oldType: 'task', oldId: 't-done', newType: 'work-item', newId: 'wi-t-done' },
    ])
    assert.deepEqual(lookupLegacyMapping(db, 'session', 'sess-task-done').map((e) => e.newType).sort(), ['assignment', 'control-run'])
    assert.equal(lookupLegacyMapping(db, 'slice', 's-mod-1').length, 0)
    assert.equal(lookupLegacyByNewId(db, 'delivery-unit', 'du-s-wi-done').oldId, 's-wi-done')
    assert.equal(lookupLegacyByNewId(db, 'control-run', 'run-sess-qa').oldId, 'sess-qa')
    assert.equal(lookupLegacyByNewId(db, 'container', 's-mod-1').oldType, 'slice-module')
    assert.equal(lookupLegacyByNewId(db, 'work-item', 'wi-t-done').oldId, 't-done')

    // ---- 旧表保持原样（含 deliveries 历史）----
    assert.equal(countOf(db, 'slices'), 8)
    assert.equal(countOf(db, 'tasks'), 8)
    assert.equal(countOf(db, 'sessions'), 8)
    assert.equal(countOf(db, 'deliveries'), 2)
    assert.equal(db.db.prepare("SELECT state, merge_sha FROM deliveries WHERE id='del-1'").get().state, 'merged')
    assert.equal(db.db.prepare("SELECT state, merge_sha FROM deliveries WHERE id='del-1'").get().merge_sha, 'sha-merge-1')
  })
})

test('幂等：第二次迁移不新增行、不覆盖已有新表数据、不累积 idmap、不重复写事件', () => {
  withDb((db) => {
    seedLegacy(db)
    const first = migrateLegacyProject(db)
    assert.equal(first.mapped.deliveryUnits, 7)
    assert.equal(first.idMapCount, 26)

    const snapshot = {
      idMapText: db.getMeta(IDMAP_META_KEY),
      eventCount: db.listEvents({ kinds: [LEGACY_MIGRATION_EVENT_KIND], limit: 10 }).length,
      revision: db.revision(),
      units: db.db.prepare('SELECT * FROM delivery_units ORDER BY id').all(),
      workItems: db.db.prepare('SELECT * FROM work_items ORDER BY id').all(),
      assignments: db.db.prepare('SELECT * FROM assignments ORDER BY id').all(),
      runs: db.db.prepare('SELECT * FROM control_runs ORDER BY id').all(),
    }

    // 模拟迁移后新表被正常推进：重跑迁移绝不能覆盖它。
    db.db.prepare('UPDATE delivery_units SET state_json=?, title=? WHERE id=?').run(
      JSON.stringify({ implementation: 'active', verification: 'passed', integration: 'pr_open', release: 'not_released' }),
      '已被推进的标题', 'du-s-wi-done',
    )
    const progressed = db.db.prepare('SELECT * FROM delivery_units WHERE id=?').get('du-s-wi-done')

    const second = migrateLegacyProject(db)
    assert.deepEqual(second.mapped, { deliveryUnits: 0, workItems: 0, assignments: 0, controlRuns: 0 })
    assert.equal(second.skipped.deliveryUnits, 7)
    assert.equal(second.skipped.workItems, 8) // 6 已映射 + 2 仍被跳过
    assert.equal(second.skipped.assignments, 6)
    assert.equal(second.skipped.controlRuns, 6)
    assert.equal(second.skipped.modules, 1)
    assert.equal(second.skipped.sessions, 2)
    assert.equal(second.skipped.details.length, 2)
    assert.equal(second.idMapCount, 26)
    assert.equal(second.legacyDeliveries, 2)
    assert.equal(second.eventWritten, false)

    // 行数不变
    assert.equal(countOf(db, 'delivery_units'), 7)
    assert.equal(countOf(db, 'work_items'), 6)
    assert.equal(countOf(db, 'assignments'), 6)
    assert.equal(countOf(db, 'control_runs'), 6)
    // idmap 文本逐字节不变、不重复累积
    assert.equal(db.getMeta(IDMAP_META_KEY), snapshot.idMapText)
    // 事件不被重复追加，revision 不推进
    assert.equal(db.listEvents({ kinds: [LEGACY_MIGRATION_EVENT_KIND], limit: 10 }).length, snapshot.eventCount)
    assert.equal(db.revision(), snapshot.revision)
    // 已有新表数据不被覆盖（人工推进的行保持推进后的值）
    assert.equal(progressed.title, '已被推进的标题')
    assert.equal(JSON.parse(progressed.state_json).integration, 'pr_open')
    assert.equal(JSON.parse(progressed.state_json).verification, 'passed')
    assert.deepEqual(db.db.prepare('SELECT * FROM delivery_units WHERE id=?').get('du-s-wi-done'), progressed)
    // 其余行逐字段不变
    assert.deepEqual(
      db.db.prepare('SELECT * FROM delivery_units WHERE id<>? ORDER BY id').all('du-s-wi-done'),
      snapshot.units.filter((u) => u.id !== 'du-s-wi-done'),
    )
    assert.deepEqual(db.db.prepare('SELECT * FROM work_items ORDER BY id').all(), snapshot.workItems)
    assert.deepEqual(db.db.prepare('SELECT * FROM assignments ORDER BY id').all(), snapshot.assignments)
    assert.deepEqual(db.db.prepare('SELECT * FROM control_runs ORDER BY id').all(), snapshot.runs)
  })
})

test('目标行已存在：不覆盖新表数据，只补记 idmap；跳过已存在的 assignment 仍补建 control_run', () => {
  withDb((db) => {
    insertSlice(db, { id: 's-pre', key: 'pre', title: '旧切片', status: 'done', createdAt: '2026-10-02T00:00:00.000Z' })
    insertTask(db, { id: 't-pre', sliceId: 's-pre', title: '旧任务', status: 'done', createdAt: '2026-10-02T00:01:00.000Z' })
    insertSession(db, {
      id: 'sess-pre', kind: 'task', name: '码农-pre-实现', role: '码农', sliceId: 's-pre', dshSessionId: 'dsh-pre',
      status: 'done', startedAt: '2026-10-02T00:02:00.000Z', endedAt: '2026-10-02T00:30:00.000Z',
      context: { taskId: 't-pre' },
    })
    // 预置新表行（模拟已有数据，但 idmap 尚未记录）
    db.db.prepare(
      `INSERT INTO delivery_units(id,project_id,goal_id,title,state_json,facts_json,worktree_json,acceptance_json,status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).run('du-s-pre', PID, null, '手工新建的交付单元',
      JSON.stringify({ implementation: 'active', verification: 'pending', integration: 'not_started', release: 'not_released' }),
      JSON.stringify({ manual: true }), null, '[]', 'active', '2026-10-03T00:00:00.000Z', '2026-10-03T00:00:00.000Z')
    db.db.prepare(
      `INSERT INTO assignments(id,project_id,delivery_unit_id,work_item_id,owner_bot_id,data_json,status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run('asg-sess-pre', PID, 'du-s-pre', null, 'human-bot', '{"manual":true}', 'active',
      '2026-10-03T00:00:00.000Z', '2026-10-03T00:00:00.000Z')

    const r = migrateLegacyProject(db)
    assert.deepEqual(r.mapped, { deliveryUnits: 0, workItems: 1, assignments: 0, controlRuns: 1 })
    assert.equal(r.skipped.deliveryUnits, 1)
    assert.equal(r.skipped.workItems, 0)
    assert.equal(r.skipped.assignments, 1)
    assert.equal(r.skipped.controlRuns, 0)
    assert.equal(r.idMapCount, 4)

    // 预置行原样保留
    const unit = db.db.prepare('SELECT * FROM delivery_units WHERE id=?').get('du-s-pre')
    assert.equal(unit.title, '手工新建的交付单元')
    assert.deepEqual(JSON.parse(unit.facts_json), { manual: true })
    assert.equal(JSON.parse(unit.state_json).implementation, 'active')
    assert.equal(db.db.prepare('SELECT owner_bot_id, data_json FROM assignments WHERE id=?').get('asg-sess-pre').owner_bot_id, 'human-bot')

    // task 与 session 仍正确挂到已有 DeliveryUnit/Assignment
    assert.equal(db.db.prepare('SELECT delivery_unit_id FROM work_items WHERE id=?').get('wi-t-pre').delivery_unit_id, 'du-s-pre')
    const run = db.db.prepare('SELECT * FROM control_runs WHERE id=?').get('run-sess-pre')
    assert.equal(run.assignment_id, 'asg-sess-pre')
    assert.equal(run.status, 'succeeded')
    assert.equal(JSON.parse(run.data_json).legacyTaskId, 't-pre')

    // 已有行的旧 ID 依然补记进 idmap，可反查
    assert.equal(lookupLegacyByNewId(db, 'delivery-unit', 'du-s-pre').oldId, 's-pre')
    assert.equal(lookupLegacyByNewId(db, 'assignment', 'asg-sess-pre').oldId, 'sess-pre')
    assert.equal(readLegacyIdMap(db).length, 4)

    // 再跑一次：全部跳过，idmap 与行数不变
    const r2 = migrateLegacyProject(db)
    assert.deepEqual(r2.mapped, { deliveryUnits: 0, workItems: 0, assignments: 0, controlRuns: 0 })
    assert.equal(r2.skipped.deliveryUnits, 1)
    assert.equal(r2.skipped.workItems, 1)
    assert.equal(r2.skipped.assignments, 1)
    assert.equal(r2.skipped.controlRuns, 1)
    assert.equal(r2.idMapCount, 4)
    assert.equal(r2.eventWritten, false)
    assert.equal(countOf(db, 'delivery_units'), 1)
    assert.equal(countOf(db, 'work_items'), 1)
    assert.equal(countOf(db, 'assignments'), 1)
    assert.equal(countOf(db, 'control_runs'), 1)
  })
})

test('首次零映射也写一条 migration/legacy 作为可复核事实；再次空跑不重复写', () => {
  withDb((db) => {
    const r1 = migrateLegacyProject(db)
    assert.deepEqual(r1.mapped, { deliveryUnits: 0, workItems: 0, assignments: 0, controlRuns: 0 })
    assert.equal(r1.idMapCount, 0)
    assert.equal(r1.legacyDeliveries, 0)
    assert.equal(r1.eventWritten, true)
    assert.equal(db.getMeta(IDMAP_META_KEY), undefined)
    const events1 = db.listEvents({ kinds: [LEGACY_MIGRATION_EVENT_KIND], limit: 10 })
    assert.equal(events1.length, 1)
    assert.equal(events1[0].payload.idMapCount, 0)
    assert.equal(events1[0].payload.idMapAdded, 0)
    assert.deepEqual(events1[0].payload.mapped, { deliveryUnits: 0, workItems: 0, assignments: 0, controlRuns: 0 })
    assert.equal(events1[0].payload.legacyCounts.slices, 0)

    const r2 = migrateLegacyProject(db)
    assert.equal(r2.eventWritten, false)
    assert.equal(r2.idMapCount, 0)
    assert.equal(db.listEvents({ kinds: [LEGACY_MIGRATION_EVENT_KIND], limit: 10 }).length, 1)
    assert.equal(db.revision(), 1)
  })
})

test('状态映射纯函数：覆盖全部旧枚举值', () => {
  const state = (s) => mapSliceState(s)
  assert.deepEqual(state('done'), { implementation: 'complete', verification: 'pending', integration: 'not_started', release: 'not_released' })
  assert.deepEqual(state('verified'), { implementation: 'complete', verification: 'passed', integration: 'not_started', release: 'not_released' })
  assert.deepEqual(state('in_progress'), { implementation: 'active', verification: 'pending', integration: 'not_started', release: 'not_released' })
  assert.deepEqual(state('review'), { implementation: 'active', verification: 'pending', integration: 'not_started', release: 'not_released' })
  assert.deepEqual(state('blocked'), { implementation: 'blocked', verification: 'pending', integration: 'not_started', release: 'not_released' })
  for (const other of ['open', 'archived', 'cut', 'abandoned', 'unknown', '', null, undefined]) {
    assert.deepEqual(state(other), { implementation: 'pending', verification: 'pending', integration: 'not_started', release: 'not_released' }, String(other))
  }
  // 每次返回新对象，不共享引用
  const a = state('open')
  a.implementation = 'complete'
  assert.equal(state('open').implementation, 'pending')

  for (const keep of ['pending', 'in_progress', 'done', 'blocked']) assert.equal(mapTaskStatus(keep), keep)
  for (const other of ['review', 'failed', 'verified', 'weird', '', null, undefined]) assert.equal(mapTaskStatus(other), 'pending')

  assert.equal(mapSessionRunStatus('active'), 'running')
  assert.equal(mapSessionRunStatus('done'), 'succeeded')
  assert.equal(mapSessionRunStatus('failed'), 'failed')
  assert.equal(mapSessionRunStatus('interrupted'), 'failed')
  for (const other of ['ended', 'queued', 'weird', '', null, undefined]) assert.equal(mapSessionRunStatus(other), 'queued')
})
