// workbench/storage/legacy-migration.js
// ADR-0009 §6.2（旧对象映射）、§6.3（事务边界）、§7.1（四轴状态）
// 层：storage — 把旧表（slices / tasks / sessions）里的存量对象映射到工程控制新表。
// 职责：读旧表 → 生成确定性新 ID → 写 delivery_units / work_items / assignments / control_runs
//       → 增量持久化 project_meta['migration.idmap'] → 追加一条 migration/legacy 事件。
// 边界：只读旧表（不删除、不改写旧行）；不覆盖新表已有行；旧 deliveries 保留为历史、不迁入新表。
//
// 映射规则（§6.2）：
//   - slices(type=workitem) → delivery_units（id=du-<sliceId>）；旧 status 映射到四轴状态，
//     旧 id 等来源信息写进 facts_json，旧验收标准原样保存在 facts_json.legacyAcceptance。
//   - slices(type=module)   → 仅作分组容器，不建 delivery_units，只在 idmap 记 slice-module→container。
//   - tasks                 → work_items（id=wi-<taskId>），挂在所属 workitem slice 的 DeliveryUnit 下；
//     slice 是 module 或不存在时跳过并记录在 skipped.details。
//   - sessions(kind=task|qa)→ assignments（id=asg-<sessionId>）+ control_runs（id=run-<sessionId>）；
//     非 task/qa（pm、bot、subagent…）跳过并计数。
//   - deliveries            → 保留旧表历史，只统计数量（legacyDeliveries）。
//
// 幂等与事件取舍：
//   1) 幂等靠「idmap + 目标主键存在性」双保险：idmap 已映射的跳过；目标行已存在的不覆盖
//      （若属于本项目则补记映射，保证旧 ID 可反查）；重复执行不新增行、不重复累积 idmap。
//   2) 新表行 + idmap + 事件在同一个 IMMEDIATE 事务里（db.tx），失败整体回滚（§6.3）。
//   3) 事件：只要有新映射/新 idmap 条目就写一条 migration/legacy；若本次没有任何新映射且历史上
//      已有 migration/legacy 事件，则不再重复写（避免空跑刷时间线）。首次运行即使零映射也写一条，
//      作为「迁移已执行且结果为空」的可复核事实。

import { emptyState } from '../domain/delivery-unit.js'
import { fail } from '../host/db.js'
import { jsonText, nowIso, parseJson } from '../host/util.js'

/** idmap 持久化位置（project_meta 键，ADR-0009 §6.2）。 */
export const IDMAP_META_KEY = 'migration.idmap'

/** 迁移审计事件 kind。 */
export const LEGACY_MIGRATION_EVENT_KIND = 'migration/legacy'

/** 需要映射到 Assignment/Run 的旧会话类型（pm/bot/subagent 不映射）。 */
export const LEGACY_SESSION_KINDS = Object.freeze(['task', 'qa'])

/** idmap 条目的 oldType / newType 取值。 */
export const IDMAP_TYPES = Object.freeze({
  slice: 'slice',              // 旧 slices 行（type=workitem）
  sliceModule: 'slice-module', // 旧 slices 行（type=module，仅分组容器）
  container: 'container',
  task: 'task',
  workItem: 'work-item',
  session: 'session',
  assignment: 'assignment',
  controlRun: 'control-run',
  deliveryUnit: 'delivery-unit',
})

function requireProjectDb(db) {
  if (!db || !db.db || !db.projectId) throw fail('INVALID', 'legacy-migration 需要已初始化的 ProjectDb')
  return db
}

function metaValue(db, key) {
  if (typeof db.getMeta === 'function') return db.getMeta(key)
  const row = db.db.prepare('SELECT value FROM project_meta WHERE key = ?').get(key)
  return row ? row.value : undefined
}

/**
 * 旧 slice.status → DeliveryUnit 四轴状态（§7.1）。
 * implementation：done/verified→complete；in_progress/review→active；blocked→blocked；其它→pending。
 * verification：verified→passed；其余 pending。integration 恒 not_started；release 恒 not_released。
 */
export function mapSliceState(status) {
  const state = emptyState()
  const s = String(status ?? '')
  if (s === 'done' || s === 'verified') state.implementation = 'complete'
  else if (s === 'in_progress' || s === 'review') state.implementation = 'active'
  else if (s === 'blocked') state.implementation = 'blocked'
  else state.implementation = 'pending'
  if (s === 'verified') state.verification = 'passed'
  return state
}

/** 旧 task.status → work_items.status：pending/in_progress/done/blocked 保持，其余按 pending。 */
export function mapTaskStatus(status) {
  const s = String(status ?? '')
  return ['pending', 'in_progress', 'done', 'blocked'].includes(s) ? s : 'pending'
}

/**
 * 旧 session.status → control_runs.status：
 * active→running；done→succeeded；failed/interrupted→failed；其它（ended 等）→queued。
 */
export function mapSessionRunStatus(status) {
  switch (String(status ?? '')) {
    case 'active': return 'running'
    case 'done': return 'succeeded'
    case 'failed': return 'failed'
    case 'interrupted': return 'failed'
    default: return 'queued'
  }
}

function findMappings(entries, oldType, oldId, newType) {
  return entries.filter((e) => e.oldType === oldType && e.oldId === oldId
    && (newType === undefined || e.newType === newType))
}

function hasMapping(entries, oldType, oldId, newType) {
  return findMappings(entries, oldType, oldId, newType).length > 0
}

/** 追加一条映射；同 (oldType, oldId, newType) 已存在则不动（幂等）。 */
function recordMapping(entries, entry) {
  if (hasMapping(entries, entry.oldType, entry.oldId, entry.newType)) return false
  entries.push({ oldType: entry.oldType, oldId: entry.oldId, newType: entry.newType, newId: entry.newId })
  return true
}

function normalizeIdMap(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const entries = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    if (!['oldType', 'oldId', 'newType', 'newId'].every((f) => typeof item[f] === 'string' && item[f].length > 0)) continue
    const key = [item.oldType, item.oldId, item.newType, item.newId].join('\u0000')
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({ oldType: item.oldType, oldId: item.oldId, newType: item.newType, newId: item.newId })
  }
  return entries
}

/** 读取持久化的旧→新映射数组（损坏条目被丢弃，不抛错）。 */
export function readLegacyIdMap(db) {
  requireProjectDb(db)
  return normalizeIdMap(parseJson(metaValue(db, IDMAP_META_KEY), []))
}

/** 旧 ID → 新对象（1→N 时返回多条；idmap 用完后可反查旧对象去了哪）。 */
export function lookupLegacyMapping(db, oldType, oldId) {
  return findMappings(readLegacyIdMap(db), oldType, oldId)
}

/** 新对象 → 旧 ID 反查（返回第一条匹配）。 */
export function lookupLegacyByNewId(db, newType, newId) {
  return readLegacyIdMap(db).find((e) => e.newType === newType && e.newId === newId)
}

function legacyJson(rawText) {
  const parsed = parseJson(rawText, {})
  return parsed === undefined || parsed === null ? {} : parsed
}

/** 旧验收标准是任意 JSON 对象（常见 {criteria:[...]}）；新表 acceptanceCriteria 只收数组。 */
function acceptanceCriteriaOf(acceptance) {
  if (Array.isArray(acceptance)) return acceptance
  if (acceptance && typeof acceptance === 'object' && Array.isArray(acceptance.criteria)) return acceptance.criteria
  return []
}

/** 按主键取新表行（只取 id + project_id，用于存在性/归属判断）。表名只来自本模块内部常量。 */
function rowById(raw, table, id) {
  if (table === 'delivery_units') return raw.prepare('SELECT id, project_id FROM delivery_units WHERE id=?').get(id)
  if (table === 'work_items') return raw.prepare('SELECT id, project_id FROM work_items WHERE id=?').get(id)
  if (table === 'assignments') return raw.prepare('SELECT id, project_id FROM assignments WHERE id=?').get(id)
  if (table === 'control_runs') return raw.prepare('SELECT id, project_id FROM control_runs WHERE id=?').get(id)
  return undefined
}

/**
 * 把当前项目的旧对象迁移到工程控制新表（可重跑、幂等）。
 * @param {import('../host/db.js').ProjectDb} db 已初始化的 ProjectDb（db.projectId 必填）
 * @param {object} [options] { actorSession?, role? } 仅用于 migration/legacy 事件的审计字段
 * @returns {{
 *   mapped:{deliveryUnits:number, workItems:number, assignments:number, controlRuns:number},
 *   skipped:{deliveryUnits:number, workItems:number, assignments:number, controlRuns:number, modules:number, sessions:number, details:object[]},
 *   idMapCount:number,
 *   legacyDeliveries:number,
 *   eventWritten:boolean,
 * }}
 */
export function migrateLegacyProject(db, options = {}) {
  requireProjectDb(db)
  const raw = db.db
  const pid = db.projectId
  const at = nowIso()

  return db.tx(() => {
    const idMap = readLegacyIdMap(db)
    const idMapBefore = idMap.length
    const mapped = { deliveryUnits: 0, workItems: 0, assignments: 0, controlRuns: 0 }
    const skipped = {
      deliveryUnits: 0, workItems: 0, assignments: 0, controlRuns: 0,
      modules: 0, sessions: 0, details: [],
    }
    const skipDetail = (entry) => { skipped.details.push(entry) }

    const slices = raw.prepare('SELECT * FROM slices WHERE project_id=? ORDER BY created_at ASC, id ASC').all(pid)
    const sliceById = new Map(slices.map((s) => [s.id, s]))
    const workitemSlices = slices.filter((s) => s.type === 'workitem').length
    const moduleSlices = slices.filter((s) => s.type === 'module').length

    // ---- 1) slices → delivery_units（module 仅作容器）----
    for (const slice of slices) {
      if (slice.type === 'module') {
        // 旧 module 切片只作分组容器，不进入产品进度分母（§6.2）；只在 idmap 记容器映射便于反查。
        skipped.modules += 1
        recordMapping(idMap, {
          oldType: IDMAP_TYPES.sliceModule, oldId: slice.id, newType: IDMAP_TYPES.container, newId: slice.id,
        })
        continue
      }
      if (slice.type !== 'workitem') {
        skipped.deliveryUnits += 1
        skipDetail({ oldType: IDMAP_TYPES.slice, oldId: slice.id, reason: 'unsupported-slice-type', sliceType: slice.type ?? null })
        continue
      }
      if (hasMapping(idMap, IDMAP_TYPES.slice, slice.id)) { skipped.deliveryUnits += 1; continue }

      const newId = 'du-' + slice.id
      const existing = rowById(raw, 'delivery_units', newId)
      if (existing) {
        // 新表已有数据：绝不覆盖，只补记映射（旧 ID 仍可反查）。
        skipped.deliveryUnits += 1
        if (existing.project_id === pid) {
          recordMapping(idMap, { oldType: IDMAP_TYPES.slice, oldId: slice.id, newType: IDMAP_TYPES.deliveryUnit, newId })
        } else {
          skipDetail({ oldType: IDMAP_TYPES.slice, oldId: slice.id, reason: 'target-id-conflict', targetTable: 'delivery_units', targetId: newId })
        }
        continue
      }

      const acceptance = legacyJson(slice.acceptance_json)
      const facts = {
        legacySliceId: slice.id,
        legacyKey: slice.key ?? null,
        legacyStatus: slice.status ?? null,
        legacyParentId: slice.parent_id ?? null,
        legacyOwnerRole: slice.owner_role ?? null,
        legacyAcceptance: acceptance,
        legacyVerifiedBy: slice.verified_by ?? null,
        legacyVerifiedAt: slice.verified_at ?? null,
      }
      raw.prepare(
        `INSERT INTO delivery_units(id,project_id,goal_id,title,state_json,facts_json,worktree_json,acceptance_json,status,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ).run(newId, pid, null, slice.title, jsonText(mapSliceState(slice.status)), jsonText(facts), null,
        jsonText(acceptanceCriteriaOf(acceptance)), 'active',
        slice.created_at || at, slice.updated_at || slice.created_at || at)
      recordMapping(idMap, { oldType: IDMAP_TYPES.slice, oldId: slice.id, newType: IDMAP_TYPES.deliveryUnit, newId })
      mapped.deliveryUnits += 1
    }

    // ---- 2) tasks → work_items ----
    const tasks = raw.prepare('SELECT * FROM tasks WHERE project_id=? ORDER BY created_at ASC, id ASC').all(pid)
    for (const task of tasks) {
      if (hasMapping(idMap, IDMAP_TYPES.task, task.id)) { skipped.workItems += 1; continue }

      const slice = sliceById.get(task.slice_id)
      if (!slice) {
        skipped.workItems += 1
        skipDetail({ oldType: IDMAP_TYPES.task, oldId: task.id, reason: 'slice-missing', sliceId: task.slice_id ?? null })
        continue
      }
      if (slice.type === 'module') {
        skipped.workItems += 1
        skipDetail({ oldType: IDMAP_TYPES.task, oldId: task.id, reason: 'slice-is-module', sliceId: task.slice_id })
        continue
      }
      if (slice.type !== 'workitem') {
        skipped.workItems += 1
        skipDetail({ oldType: IDMAP_TYPES.task, oldId: task.id, reason: 'unsupported-slice-type', sliceId: task.slice_id, sliceType: slice.type ?? null })
        continue
      }
      const sliceMap = findMappings(idMap, IDMAP_TYPES.slice, slice.id, IDMAP_TYPES.deliveryUnit)[0]
      const duId = sliceMap ? sliceMap.newId : ('du-' + slice.id)
      const duRow = raw.prepare('SELECT id FROM delivery_units WHERE id=? AND project_id=?').get(duId, pid)
      if (!duRow) {
        skipped.workItems += 1
        skipDetail({ oldType: IDMAP_TYPES.task, oldId: task.id, reason: 'delivery-unit-missing', sliceId: task.slice_id })
        continue
      }

      const newId = 'wi-' + task.id
      const existing = rowById(raw, 'work_items', newId)
      if (existing) {
        skipped.workItems += 1
        if (existing.project_id === pid) {
          recordMapping(idMap, { oldType: IDMAP_TYPES.task, oldId: task.id, newType: IDMAP_TYPES.workItem, newId })
        } else {
          skipDetail({ oldType: IDMAP_TYPES.task, oldId: task.id, reason: 'target-id-conflict', targetTable: 'work_items', targetId: newId })
        }
        continue
      }

      const data = {
        legacyTaskId: task.id,
        legacySliceId: task.slice_id,
        legacySliceKey: slice.key ?? null,
        legacyStatus: task.status ?? null,
        legacyAcceptance: legacyJson(task.acceptance_json),
        legacyAssigneeSession: task.assignee_session ?? null,
      }
      raw.prepare(
        `INSERT INTO work_items(id,project_id,delivery_unit_id,title,type,status,data_json,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      ).run(newId, pid, duId, task.title, 'implement', mapTaskStatus(task.status), jsonText(data),
        task.created_at || at, task.updated_at || task.created_at || at)
      recordMapping(idMap, { oldType: IDMAP_TYPES.task, oldId: task.id, newType: IDMAP_TYPES.workItem, newId })
      mapped.workItems += 1
    }

    // ---- 3) sessions(task/qa) → assignments + control_runs ----
    const sessions = raw.prepare('SELECT * FROM sessions WHERE project_id=? ORDER BY started_at ASC, id ASC').all(pid)
    for (const session of sessions) {
      if (!LEGACY_SESSION_KINDS.includes(session.kind)) {
        // pm / bot / subagent 等旧会话不映射（pm 是项目办公室主会话，没有对应执行 Run 语义）。
        skipped.sessions += 1
        continue
      }
      const context = parseJson(session.context_json, {}) || {}
      const botId = typeof context.botId === 'string' && context.botId ? context.botId : null
      const ownerBotId = botId || ('legacy:' + String(session.role || session.kind || 'unknown'))
      const slice = session.slice_id ? sliceById.get(session.slice_id) : undefined

      // 会话所属 DeliveryUnit：仅当旧 slice 是 workitem 且已成功映射到新表时关联；module/缺失 → null。
      let duId = null
      if (session.slice_id) {
        if (!slice || slice.type === 'workitem') {
          const sliceMap = findMappings(idMap, IDMAP_TYPES.slice, session.slice_id, IDMAP_TYPES.deliveryUnit)[0]
          if (sliceMap && raw.prepare('SELECT id FROM delivery_units WHERE id=? AND project_id=?').get(sliceMap.newId, pid)) {
            duId = sliceMap.newId
          }
        }
      }
      // 会话上下文里的 taskId → 已映射的 WorkItem；没有映射则为 null。
      const legacyTaskId = typeof context.taskId === 'string' && context.taskId ? context.taskId : null
      let wiId = null
      if (legacyTaskId) {
        const taskMap = findMappings(idMap, IDMAP_TYPES.task, legacyTaskId, IDMAP_TYPES.workItem)[0]
        if (taskMap && raw.prepare('SELECT id FROM work_items WHERE id=? AND project_id=?').get(taskMap.newId, pid)) {
          wiId = taskMap.newId
        }
      }

      const baseData = {
        legacySessionId: session.id,
        legacyName: session.name ?? null,
        legacyKind: session.kind ?? null,
        legacyRole: session.role ?? null,
        legacyStatus: session.status ?? null,
        legacySliceId: session.slice_id ?? null,
        legacySliceKey: slice ? (slice.key ?? null) : null,
        legacyTaskId,
        legacyDshSessionId: session.dsh_session_id ?? null,
      }

      // 3a) Assignment（asg-<sessionId>）
      const asgId = 'asg-' + session.id
      if (hasMapping(idMap, IDMAP_TYPES.session, session.id, IDMAP_TYPES.assignment)) {
        skipped.assignments += 1
      } else {
        const existing = rowById(raw, 'assignments', asgId)
        if (existing) {
          skipped.assignments += 1
          if (existing.project_id === pid) {
            recordMapping(idMap, { oldType: IDMAP_TYPES.session, oldId: session.id, newType: IDMAP_TYPES.assignment, newId: asgId })
          } else {
            skipDetail({ oldType: IDMAP_TYPES.session, oldId: session.id, reason: 'target-id-conflict', targetTable: 'assignments', targetId: asgId })
          }
        } else {
          raw.prepare(
            `INSERT INTO assignments(id,project_id,delivery_unit_id,work_item_id,owner_bot_id,data_json,status,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?,?)`
          ).run(asgId, pid, duId, wiId, ownerBotId, jsonText(baseData), 'active',
            session.started_at || at, session.ended_at || session.started_at || at)
          recordMapping(idMap, { oldType: IDMAP_TYPES.session, oldId: session.id, newType: IDMAP_TYPES.assignment, newId: asgId })
          mapped.assignments += 1
        }
      }

      // 3b) ControlRun（run-<sessionId>）；必须指向真实存在的 Assignment 行。
      const runId = 'run-' + session.id
      if (hasMapping(idMap, IDMAP_TYPES.session, session.id, IDMAP_TYPES.controlRun)) { skipped.controlRuns += 1; continue }
      const existingRun = rowById(raw, 'control_runs', runId)
      if (existingRun) {
        skipped.controlRuns += 1
        if (existingRun.project_id === pid) {
          recordMapping(idMap, { oldType: IDMAP_TYPES.session, oldId: session.id, newType: IDMAP_TYPES.controlRun, newId: runId })
        } else {
          skipDetail({ oldType: IDMAP_TYPES.session, oldId: session.id, reason: 'target-id-conflict', targetTable: 'control_runs', targetId: runId })
        }
        continue
      }
      if (!raw.prepare('SELECT id FROM assignments WHERE id=? AND project_id=?').get(asgId, pid)) {
        skipped.controlRuns += 1
        skipDetail({ oldType: IDMAP_TYPES.session, oldId: session.id, reason: 'assignment-missing', assignmentId: asgId })
        continue
      }
      const runStatus = mapSessionRunStatus(session.status)
      const terminal = runStatus === 'succeeded' || runStatus === 'failed' || runStatus === 'cancelled'
      raw.prepare(
        `INSERT INTO control_runs(id,project_id,assignment_id,dsh_session_id,status,idempotency_key,data_json,created_at,updated_at,ended_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).run(runId, pid, asgId, session.dsh_session_id ?? null, runStatus, null, jsonText(baseData),
        session.started_at || at, session.ended_at || session.started_at || at, terminal ? (session.ended_at || null) : null)
      recordMapping(idMap, { oldType: IDMAP_TYPES.session, oldId: session.id, newType: IDMAP_TYPES.controlRun, newId: runId })
      mapped.controlRuns += 1
    }

    // ---- 4) deliveries：旧表保留为历史，不迁入新表，只统计数量 ----
    const legacyDeliveries = Number(raw.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE project_id=?').get(pid)?.n || 0)

    // ---- 5) 持久化 idmap（只在有新增时写，避免无意义改写）----
    const idMapAdded = idMap.length - idMapBefore
    if (idMapAdded > 0) db.setMeta(IDMAP_META_KEY, JSON.stringify(idMap))

    // ---- 6) 审计事件：有新映射/新 idmap 条目，或首次运行（尚无 migration/legacy 事件）时写一条 ----
    const totalMapped = mapped.deliveryUnits + mapped.workItems + mapped.assignments + mapped.controlRuns
    const prior = raw.prepare('SELECT id FROM events WHERE project_id=? AND kind=? LIMIT 1').get(pid, LEGACY_MIGRATION_EVENT_KIND)
    let eventWritten = false
    if (totalMapped > 0 || idMapAdded > 0 || !prior) {
      db.appendEvent({
        kind: LEGACY_MIGRATION_EVENT_KIND,
        subjectType: 'project',
        subjectId: pid,
        actorSession: options.actorSession || undefined,
        role: options.role || undefined,
        payload: {
          mapped: { ...mapped },
          skipped: {
            deliveryUnits: skipped.deliveryUnits,
            workItems: skipped.workItems,
            assignments: skipped.assignments,
            controlRuns: skipped.controlRuns,
            modules: skipped.modules,
            sessions: skipped.sessions,
          },
          idMapAdded,
          idMapCount: idMap.length,
          legacyDeliveries,
          legacyCounts: {
            slices: slices.length,
            workitemSlices,
            moduleSlices,
            tasks: tasks.length,
            sessions: sessions.length,
            deliveries: legacyDeliveries,
          },
        },
      })
      eventWritten = true
    }

    return {
      mapped,
      skipped,
      idMapCount: idMap.length,
      legacyDeliveries,
      eventWritten,
    }
  })
}
