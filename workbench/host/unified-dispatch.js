// workbench/host/unified-dispatch.js
// Bot 统一架构 I2/I4：一个服务决定负责人、先持久化意图、再调用宿主启动隔离 Run。
// 旧 session_spawn_task / session_spawn_qa 在 unified 模式只做参数转换并转发到这里，绝不双派。
import { randomUUID } from 'node:crypto'
import { controlPlaneFor } from './control-plane.js'
import * as store from './store.js'
import * as orchestration from './orchestration.js'
import { getProjectBot, pmBotIdFor, botExecutionConfig } from './bot-membership.js'
import { routeCandidates } from '../bots/routing.js'
import { makeWorkItem } from '../domain/work-item.js'
import { domainError, CODES } from '../domain/errors.js'
import { findProjectRoot, newId, nowIso, parseJson, sha256 } from './util.js'
import { isReadonlyRole, isKnownRole, taskSessionName } from './roles.js'
import { syncUnifiedRunOnSessionEnd } from './run-lifecycle.js'
import * as leases from './leases.js'
import { admitWorkspace, verifyWorkspace, releaseWorkspace, listWorkspaceBindings } from '../application/workspace-admission.js'
import { captureAuthority, assertCurrentAuthority, addIntent, getIntent, assertIntentRunnable } from '../application/intent-service.js'
import { reserveDispatchCapacity, beginDispatchCapacity, abandonDispatchCapacity } from './capacity-bridge.js'
import { restrictedSurfaceStatus } from './restricted-readiness.js'

const SCHEDULER_META = 'scheduler.mode'
const PARALLEL_WORK_META = 'execution.parallelSameBot'
const MODES = ['auto', 'direct']
// 未决派单占用：预留/宿主启动中/宿主已确认待回填/结果未知。它们都先于 Assignment 存在，必须参与去重与独立性检查。
export const INFLIGHT_DISPATCH_STATUSES = Object.freeze(['pending_host', 'starting_host', 'host_confirmed', 'unknown'])
const INFLIGHT_SQL = INFLIGHT_DISPATCH_STATUSES.map((status) => "'" + status + "'").join(',')
let hostStarter = null
// 仅本进程内：同一请求键的宿主启动正在进行。重启后该表为空，绝不能凭本地预建的 active 会话推断成功。
const inflightStarts = new Map()
const inflightKey = (db, requestKey) => String(db.projectId) + ':' + String(requestKey)

/** PM 可决定是否允许同一 Bot 在本项目同时承担多个不同工作项/方向。默认关闭，由在任 PM 显式启用。 */
export function workPolicy(db) {
  return { parallelSameBot: db.getMeta(PARALLEL_WORK_META) === 'true' }
}

export function setWorkPolicy(db, input = {}) {
  const enabled = input.parallelSameBot === true
  const before = workPolicy(db).parallelSameBot
  if (before === enabled) return { changed: false, parallelSameBot: enabled }
  db.tx(() => {
    db.setMeta(PARALLEL_WORK_META, enabled ? 'true' : 'false')
    db.appendEvent({
      kind: 'team/work-policy-changed', subjectType: 'project', subjectId: db.projectId,
      payload: { parallelSameBot: enabled, previous: before, changedBy: input.by || 'pm', reason: input.reason ? String(input.reason).slice(0, 300) : undefined },
    })
  })
  return { changed: true, parallelSameBot: enabled, previous: before }
}

export function schedulerMode(db) {
  const value = db.getMeta(SCHEDULER_META)
  return value === 'unified' ? 'unified' : 'legacy'
}

/** 新项目默认 unified；旧项目缺省 legacy，只有显式切换才改变。 */
export function initializeSchedulerMode(db) {
  if (db.getMeta(SCHEDULER_META) === undefined) db.setMeta(SCHEDULER_META, 'unified')
  return schedulerMode(db)
}

export function setSchedulerMode(db, input = {}) {
  const from = schedulerMode(db)
  const to = input.mode === 'legacy' || input.mode === 'unified' ? input.mode : null
  if (!to) throw domainError(CODES.INVALID, 'scheduler mode 只能是 legacy 或 unified')
  if (input.expectedMode && input.expectedMode !== from) throw domainError(CODES.CONFLICT, '调度模式已变化，请刷新后再切换', { from, to, expectedMode: input.expectedMode })
  if (from === to) return { changed: false, mode: to }
  if (to === 'legacy') {
    // P1：所有未决状态（含 host_confirmed / unknown）都必须阻止切回旧调度，不能只覆盖最早的两种。
    const pendingRows = db.db.prepare("SELECT status, COUNT(*) AS n FROM bot_dispatch_requests WHERE project_id=? AND status IN (" + INFLIGHT_SQL + ") GROUP BY status").all(db.projectId)
    const pending = pendingRows.reduce((sum, row) => sum + Number(row.n || 0), 0)
    const byStatus = Object.fromEntries(pendingRows.map((row) => [row.status, Number(row.n || 0)]))
    if (pending > 0) throw domainError(CODES.CONFLICT, '仍有未决的统一派单意图，不能切回旧调度', { pending, byStatus, statuses: INFLIGHT_DISPATCH_STATUSES.slice() })
    const written = Number(db.db.prepare("SELECT COUNT(*) AS n FROM bot_dispatch_requests WHERE project_id=? AND status='succeeded'").get(db.projectId).n)
    if (written > 0) {
      throw domainError(CODES.CONFLICT, '项目已有统一派单产生的新 Run/Assignment。先冻结新写入，核对会话、租约、权限与投递记录；不能直接切回旧库覆盖新事实', {
        code: 'UNIFIED_HISTORY_EXISTS', unifiedRuns: written,
      })
    }
    if (input.confirmed !== true) throw domainError(CODES.MISSING_PREREQUISITE, '切回 legacy 前必须显式确认（confirmed:true）并核对在飞 Run', { from, to })
  }
  db.tx(() => {
    db.setMeta(SCHEDULER_META, to)
    db.appendEvent({
      kind: 'scheduler/mode-changed', subjectType: 'project', subjectId: db.projectId,
      payload: { from, to, confirmed: input.confirmed === true, reason: input.reason || undefined, at: nowIso() },
    })
  })
  return { changed: true, mode: to, from }
}

function getPlane(db) { return controlPlaneFor(db) }

/**
 * I4 可复核审计读数：不推测「旧直接启动为零」，只报真实落库的计数；
 * 统一模式对旧入口的双派阻断由控制面/工具测试证明。
 */
export function schedulerAudit(db) {
  const mode = schedulerMode(db)
  const rows = db.db.prepare('SELECT status, COUNT(*) AS n FROM bot_dispatch_requests WHERE project_id=? GROUP BY status').all(db.projectId)
  const requests = { succeeded: 0, failed: 0, pending_host: 0, starting_host: 0, host_confirmed: 0, unknown: 0 }
  for (const row of rows) requests[row.status] = Number(row.n)
  const totalAssignments = Number(db.db.prepare('SELECT COUNT(*) AS n FROM assignments WHERE project_id=?').get(db.projectId).n)
  return {
    mode, legacyDirectEntryOpen: mode === 'legacy', unifiedEntryOpen: mode === 'unified',
    requests: { ...requests, total: Object.values(requests).reduce((a, b) => a + b, 0) },
    totalAssignments,
    // 旧入口在 unified 下的直接启动行为：可为 0（旧工具经转发后落统一意图），不在此虚构遥测。
    enforcement: mode === 'unified'
      ? ['legacy-tools-forward-to-unified', 'legacy-control-dispatch-disabled', 'legacy-new-mode-parameters-rejected']
      : ['legacy-tools-direct', 'unified-tools-rejected', 'unified-control-dispatch-rejected'],
  }
}

function readIdMap(db) {
  const raw = db.getMeta('migration.idmap')
  const list = parseJson(raw, [])
  return Array.isArray(list) ? list : []
}

function mappedId(map, oldType, oldId, newType) {
  const hit = map.find((entry) => entry && entry.oldType === oldType && entry.oldId === oldId && entry.newType === newType)
  return hit ? hit.newId : undefined
}

function recordIdMap(db, entry) {
  const list = readIdMap(db)
  if (list.some((item) => item.oldType === entry.oldType && item.oldId === entry.oldId && item.newType === entry.newType)) return
  list.push(entry)
  db.setMeta('migration.idmap', JSON.stringify(list))
}

/**
 * 旧工具参数 → 持久映射后的 WorkItem / DeliveryUnit。明确 id 优先；按标题猜归属一律不做。
 * 返回的对象来自持久仓储，重放/重启后仍落到同一记录。
 */
export function resolveDispatchTarget(db, plane, input = {}) {
  const repos = plane.repos
  if (input.workItemId) {
    const item = repos.workItems.get(String(input.workItemId))
    if (!item) throw domainError(CODES.NOT_FOUND, '工作项不存在：' + input.workItemId, { workItemId: input.workItemId })
    const unit = repos.deliveryUnits.get(item.deliveryUnitId)
    if (!unit) throw domainError(CODES.NOT_FOUND, '工作项所属交付单元不存在：' + item.deliveryUnitId, { workItemId: item.id })
    if (input.deliveryUnitId && String(input.deliveryUnitId) !== unit.id) {
      throw domainError(CODES.INVALID, '工作项不属于指定交付单元', { workItemId: item.id, deliveryUnitId: input.deliveryUnitId, actualUnitId: unit.id })
    }
    return { workItem: item, unit, mapped: false }
  }
  let slice
  if (input.sliceId) slice = store.getSlice(db, String(input.sliceId))
  else if (input.sliceKey) slice = store.listSlices(db, {}).find((row) => row.key === input.sliceKey)
  if (!slice) throw domainError(CODES.NOT_FOUND, '找不到要派单的切片（旧工具转换需要明确 sliceId/sliceKey）')
  const map = readIdMap(db)
  let unitId = mappedId(map, 'slice', slice.id, 'delivery-unit')
  let unit = unitId ? repos.deliveryUnits.get(unitId) : undefined
  if (!unit) {
    unitId = 'du-' + slice.id
    unit = repos.deliveryUnits.get(unitId)
    if (!unit) {
      unit = plane.delivery.createUnit({
        id: unitId, projectId: db.projectId, title: slice.title || slice.key,
        acceptanceCriteria: slice.acceptance && typeof slice.acceptance === 'object' ? [slice.acceptance] : [],
      })
    }
    recordIdMap(db, { oldType: 'slice', oldId: slice.id, newType: 'delivery-unit', newId: unitId })
  }
  let task
  if (input.taskId) {
    task = store.getTask(db, String(input.taskId))
    if (!task) throw domainError(CODES.NOT_FOUND, '任务不存在：' + input.taskId)
    if (task.sliceId !== slice.id) throw domainError(CODES.INVALID, '任务不属于该切片：' + task.id)
  }
  let workItemId = task ? mappedId(map, 'task', task.id, 'work-item') : undefined
  let workItem = workItemId ? repos.workItems.get(workItemId) : undefined
  if (!workItem) {
    workItemId = task ? 'wi-' + task.id : 'wi-legacy-' + slice.id + '-' + sha256(String(input.action || 'work')).slice(0, 10)
    workItem = repos.workItems.get(workItemId)
    if (!workItem) {
      workItem = makeWorkItem({
        id: workItemId, deliveryUnitId: unit.id,
        title: task ? task.title : (String(input.action || '').trim() || slice.title || '执行工作项'),
        type: input.workItemType || 'implement',
      })
      workItem.legacySliceId = slice.id
      if (task) workItem.legacyTaskId = task.id
      repos.workItems.save({ ...workItem, projectId: db.projectId })
    }
    if (task) recordIdMap(db, { oldType: 'task', oldId: task.id, newType: 'work-item', newId: workItemId })
  }
  return { workItem, unit, slice, task, mapped: true }
}

function ensureExecutionSlice(db, repos, workItem) {
  // 旧执行链仍以切片承载租约/角色工具面。明确关联的旧切片优先；并为纯新 WorkItem 建桥接切片。
  const candidate = workItem.legacySliceId || workItem.sliceId
  if (candidate) {
    const found = store.getSlice(db, candidate)
    if (found) return found
  }
  const key = 'run-' + String(workItem.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(-32)
  const existing = store.listSlices(db, {}).find((slice) => slice.key === key)
  if (existing) return existing
  const slice = store.createSlice(db, { key, title: workItem.title || key, acceptance: workItem.acceptanceCriteria ? { criteria: workItem.acceptanceCriteria } : {} })
  try {
    const stored = repos.workItems.get(workItem.id) || workItem
    stored.sliceId = slice.id
    repos.workItems.save(stored)
    workItem.sliceId = slice.id
  } catch (error) { /* 映射失败仍保留可定位切片，本次运行不受影响 */ }
  return slice
}

function assignmentHistory(db, unitId) {
  return db.db.prepare('SELECT id, owner_bot_id, status, data_json FROM assignments WHERE project_id=? AND delivery_unit_id=? ORDER BY created_at ASC').all(db.projectId, unitId)
    .map((row) => ({ id: row.id, ownerBotId: row.owner_bot_id, status: row.status, ...(parseJson(row.data_json, {}) || {}) }))
}

function assertIndependent(db, chosenBotId, unitId, kind) {
  const history = assignmentHistory(db, unitId)
  // I6：尚未回填成 Assignment 的未决派单意图同样占用角色关系；否则实现与 QA 同时启动会绕过独立性。
  const inFlight = db.db.prepare("SELECT id, status, result_json FROM bot_dispatch_requests WHERE project_id=? AND delivery_unit_id=? AND chosen_bot_id=? AND status IN ('pending_host','starting_host','host_confirmed','unknown')").all(db.projectId, unitId, chosenBotId)
    .map((row) => {
      const result = parseJson(row.result_json, {}) || {}
      return { id: 'intent:' + row.id, kind: result.kind === 'qa' ? 'qa' : 'implementation', inFlightStatus: row.status }
    })
  const all = history.map((row) => ({ id: row.id, kind: row.kind === 'qa' ? 'qa' : 'implementation', ownerBotId: row.ownerBotId }))
    .concat(inFlight.map((row) => ({ ...row, ownerBotId: chosenBotId })))
  if (kind === 'qa') {
    const built = all.filter((row) => row.kind !== 'qa' && row.ownerBotId === chosenBotId)
    if (built.length > 0) throw domainError('INDEPENDENCE_CONFLICT', '指定 Bot ' + chosenBotId + ' 已在该交付单元承担实现/其他工作，不能对自己的交付做独立验收', {
      code: 'INDEPENDENCE_CONFLICT', targetBotId: chosenBotId, conflictingAssignmentIds: built.map((row) => row.id), inFlight: built.some((row) => row.inFlightStatus),
    })
  } else {
    const qaed = all.filter((row) => row.kind === 'qa' && row.ownerBotId === chosenBotId)
    if (qaed.length > 0) throw domainError('INDEPENDENCE_CONFLICT', '指定 Bot ' + chosenBotId + ' 已对该交付单元做过独立验收，不能再接实现任务', {
      code: 'INDEPENDENCE_CONFLICT', targetBotId: chosenBotId, conflictingAssignmentIds: qaed.map((row) => row.id), inFlight: qaed.some((row) => row.inFlightStatus),
    })
  }
}

/** 单方向模式下，已持有活动执行或未决派单的 Bot 集合（按项目隔离）。 */
function policyBusyBotIds(db) {
  const busy = new Set()
  if (workPolicy(db).parallelSameBot) return busy
  for (const row of db.db.prepare("SELECT chosen_bot_id FROM bot_dispatch_requests WHERE project_id=? AND chosen_bot_id IS NOT NULL AND status IN ('pending_host','starting_host','host_confirmed','unknown')").all(db.projectId)) busy.add(row.chosen_bot_id)
  for (const row of db.db.prepare("SELECT owner_bot_id FROM assignments WHERE project_id=? AND owner_bot_id IS NOT NULL AND status='active'").all(db.projectId)) busy.add(row.owner_bot_id)
  return busy
}

/** 工作项占用者：活动 Assignment 优先，其次是未决派单预占。返回 undefined 表示空闲。 */
function workItemOccupant(db, workItemId) {
  const activeItem = db.db.prepare("SELECT id, owner_bot_id FROM assignments WHERE project_id=? AND work_item_id=? AND status='active' LIMIT 1").get(db.projectId, workItemId)
  if (activeItem) return { assignmentId: activeItem.id, ownerBotId: activeItem.owner_bot_id, status: 'assigned' }
  const pendingItem = db.db.prepare("SELECT id, request_key, status, chosen_bot_id FROM bot_dispatch_requests WHERE project_id=? AND work_item_id=? AND status IN ('pending_host','starting_host','host_confirmed','unknown') LIMIT 1").get(db.projectId, workItemId)
  if (pendingItem) return { assignmentId: undefined, ownerBotId: pendingItem.chosen_bot_id, requestId: pendingItem.id, requestKey: pendingItem.request_key, inFlightStatus: pendingItem.status }
  return undefined
}

function workItemOccupiedError(workItemId, occupant) {
  if (occupant.inFlightStatus) {
    return domainError(CODES.CONFLICT, '工作项 ' + workItemId + ' 已被未决派单预占（' + occupant.inFlightStatus + '）；不会重复启动或再指派负责人', {
      code: 'WORK_ITEM_ALREADY_ASSIGNED', workItemId, ownerBotId: occupant.ownerBotId, requestId: occupant.requestId, requestKey: occupant.requestKey, inFlightStatus: occupant.inFlightStatus,
    })
  }
  return domainError(CODES.CONFLICT, '工作项 ' + workItemId + ' 已有活动负责人 ' + occupant.ownerBotId + '；改派前先停止旧执行并解除授权', {
    code: 'WORK_ITEM_ALREADY_ASSIGNED', workItemId, ownerBotId: occupant.ownerBotId, assignmentId: occupant.assignmentId,
  })
}

/** 原子预占校验（在 BEGIN IMMEDIATE 事务内）：工作项唯一、同单位角色独立、PM 并行策略。 */
function assertReservable(db, input) {
  const occupant = workItemOccupant(db, input.workItemId)
  if (occupant) throw workItemOccupiedError(input.workItemId, occupant)
  assertIndependent(db, input.chosenBotId, input.deliveryUnitId, input.kind)
  if (!workPolicy(db).parallelSameBot) {
    const busy = policyBusyBotIds(db)
    if (busy.has(input.chosenBotId)) {
      throw domainError('PARALLEL_WORK_DISABLED', '项目当前未启用同一 Bot 多方向并行：' + input.chosenBotId + ' 仍有进行中的工作或未决派单。由在任 PM 显式启用后才能并行接多个不同方向的任务', {
        code: 'PARALLEL_WORK_DISABLED', reason: 'PARALLEL_SAME_BOT_DISABLED', targetBotId: input.chosenBotId, policyEnabled: false,
      })
    }
  }
}

/**
 * 选择唯一负责人。direct 只检查目标本人；auto 才在项目成员中按确定性排序选第一。
 * 任何失败都在写意图/调用宿主之前返回或抛错。
 */
export function chooseDispatchOwner(db, task) {
  const plane = getPlane(db)
  const registry = plane.botRegistry
  // 同一工作项的占用优先报出：不能因为负责人忙于另一方向，就把它误报成“并行策略不允许”。
  if (task.workItemId) {
    const occupant = workItemOccupant(db, task.workItemId)
    if (occupant) throw workItemOccupiedError(task.workItemId, occupant)
  }
  const mode = task.mode === 'direct' ? 'direct' : task.mode === 'auto' || task.mode === undefined || task.mode === null ? 'auto' : null
  if (!mode) throw domainError(CODES.INVALID, '未知派单模式：' + String(task.mode))
  if (mode === 'direct' && (!task.targetBotId || typeof task.targetBotId !== 'string')) {
    throw domainError(CODES.MISSING_PREREQUISITE, 'direct 模式必须提供 targetBotId')
  }
  if (mode === 'auto' && task.targetBotId !== undefined && task.targetBotId !== null && task.targetBotId !== '') {
    throw domainError(CODES.INVALID, 'auto 模式禁止携带 targetBotId')
  }
  const memberRegistry = {
    listActive: () => registry.listActive().filter((bot) => {
      const member = getProjectBot(db, bot.id)
      return Boolean(member && member.status === 'active')
    }),
    canPerform: (botId, requirement) => {
      const member = getProjectBot(db, botId)
      return Boolean(member && member.status === 'active' && registry.canPerform(botId, requirement))
    },
  }
  const policyBusy = policyBusyBotIds(db)
  const suppliedBusy = task.busyBots instanceof Set ? [...task.busyBots] : Array.isArray(task.busyBots) ? task.busyBots : []
  const routeInput = {
    registry: memberRegistry, taskType: task.taskType, risk: task.risk, domain: task.domain,
    tools: task.tools, paths: task.paths, availability: task.availability,
    busyBots: new Set([...suppliedBusy, ...policyBusy]), conflictBots: task.conflictBots, prefer: task.prefer,
  }
  const candidates = routeCandidates(routeInput)
  const kind = task.kind === 'qa' ? 'qa' : 'implementation'
  const eligible = candidates.filter((candidate) => {
    try { assertIndependent(db, candidate.botId, task.deliveryUnitId, kind); return true } catch { return false }
  })
  // 拒绝点名的替代者建议：按能力/风险/独立性能承担者给出，即使当前正忙也列作参考（真正改派仍需 PM 另行确认/等其空闲）。
  const capableAlternatives = routeCandidates({ ...routeInput, busyBots: new Set(suppliedBusy) }).filter((candidate) => {
    try { assertIndependent(db, candidate.botId, task.deliveryUnitId, kind); return true } catch { return false }
  }).map((candidate) => candidate.botId)
  const alternativesFor = (target) => capableAlternatives.filter((id) => id !== target).slice(0, 5)
  if (mode === 'direct') {
    const target = String(task.targetBotId)
    const member = getProjectBot(db, target)
    if (!member) throw domainError(CODES.NOT_FOUND, '指定 Bot ' + target + ' 不是当前项目成员；不会改派给其他人', { reason: 'TARGET_NOT_MEMBER', targetBotId: target })
    const bot = registry.get(target)
    if (!bot || bot.status !== 'active') throw domainError('TARGET_NOT_ELIGIBLE', '指定 Bot ' + target + ' 已停用或不在 Registry；不会改派', { reason: 'TARGET_INACTIVE', targetBotId: target })
    try { assertIndependent(db, target, task.deliveryUnitId, kind) } catch (error) { throw error }
    if (policyBusy.has(target) && !(task.availability && task.availability[target] === false)) {
      throw domainError('PARALLEL_WORK_DISABLED', '项目当前未启用同一 Bot 多方向并行：指定 Bot ' + target + ' 仍有进行中的工作或未决派单。由在任 PM 显式启用后才能并行接多个不同方向的任务', {
        code: 'PARALLEL_WORK_DISABLED', reason: 'PARALLEL_SAME_BOT_DISABLED', targetBotId: target, policyEnabled: false,
      })
    }
    if (!memberRegistry.canPerform(target, { taskType: task.taskType, risk: task.risk, domain: task.domain, tools: task.tools, paths: task.paths })) {
      throw domainError('TARGET_NOT_ELIGIBLE', '指定 Bot ' + target + ' 不具备该任务要求的能力/风险资格；不会降级成自动匹配或 prefer', {
        reason: 'CAPABILITY_OR_RISK', targetBotId: target, taskType: task.taskType, risk: task.risk,
        alternatives: alternativesFor(target),
      })
    }
    const unavailable = task.availability && task.availability[target] === false
    const conflicting = task.conflictBots instanceof Set ? task.conflictBots.has(target) : Array.isArray(task.conflictBots) && task.conflictBots.includes(target)
    if (unavailable || conflicting) {
      throw domainError('TARGET_NOT_ELIGIBLE', '指定 Bot ' + target + (unavailable ? ' 当前不可用' : ' 与已有工作存在文件/资源冲突') + '；不会改派', {
        reason: unavailable ? 'UNAVAILABLE' : 'RESOURCE_CONFLICT', targetBotId: target,
        alternatives: alternativesFor(target),
      })
    }
    const hit = candidates.find((candidate) => candidate.botId === target)
    if (!hit) throw domainError('TARGET_NOT_ELIGIBLE', '指定 Bot ' + target + ' 被可用性/冲突/独立性规则排除；不会改派', { targetBotId: target })
    return { mode, chosen: hit, candidates, alternatives: [] }
  }
  if (eligible.length === 0) {
    throw domainError(CODES.NOT_FOUND, '没有满足能力、风险、可用性与独立验收约束的可用 Bot；未写派单意图、未启动会话', {
      taskType: task.taskType, risk: task.risk, candidatesConsidered: candidates.length, kind,
    })
  }
  return { mode, chosen: eligible[0], candidates: eligible, alternatives: eligible.slice(1, 5).map((row) => row.botId) }
}

/**
 * 规范化请求对象：覆盖所有提交/落库字段及嵌套结构，稳定排序；Set 去重排序，undefined 键省略。
 * 排除的只有幂等键本身（它定位记录，不属于内容）与传输层 AbortSignal。
 */
export function normalizeDispatchPayload(input, seen = new Set()) {
  if (input === undefined) return undefined
  if (input === null || typeof input === 'string' || typeof input === 'boolean') return input
  if (typeof input === 'number') return Number.isFinite(input) ? input : null
  if (input instanceof Date) return input.toISOString()
  if (typeof input !== 'object') return undefined
  if (seen.has(input)) throw domainError(CODES.INVALID, '派单内容不能包含循环引用')
  seen.add(input)
  try {
    if (input instanceof Set) {
      const items = [...input].map((item) => normalizeDispatchPayload(item, seen)).filter((item) => item !== undefined)
      items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      return items
    }
    if (Array.isArray(input)) return input.map((item) => normalizeDispatchPayload(item, seen) ?? null)
    if (typeof input.then === 'function' || typeof input.abort === 'function') return undefined
    const out = {}
    for (const key of Object.keys(input).sort()) {
      if (key === 'requestKey' || key === 'signal') continue
      const value = normalizeDispatchPayload(input[key], seen)
      if (value !== undefined) out[key] = value
    }
    return out
  } finally { seen.delete(input) }
}

export function dispatchPayloadHash(input) {
  return sha256(JSON.stringify(normalizeDispatchPayload(input)))
}

// 兼容旧内部调用名；新实现不再使用白名单，任何实际提交字段变化都会改变摘要。
function canonicalPayload(input) { return dispatchPayloadHash(input) }

function mapRequest(row) {
  if (!row) return undefined
  const result = parseJson(row.result_json, {}) || {}
  return {
    id: row.id, requestKey: row.request_key, payloadHash: row.payload_hash, mode: row.mode, targetBotId: row.target_bot_id || undefined,
    workItemId: row.work_item_id, deliveryUnitId: row.delivery_unit_id, status: row.status, chosenBotId: row.chosen_bot_id || undefined,
    sessionId: row.session_id || undefined, dshSessionId: row.dsh_session_id || undefined, result,
    errorCode: row.error_code || undefined, errorMessage: row.error_message || undefined,
    // retryOf 只来自持久化的 result_json（initialResult.retryOf / finalizeFromSession 回填）；旧记录没有该字段时为 undefined。
    retryOf: result.retryOf || undefined,
    hostConfirmedAt: row.host_confirmed_at || undefined, hostSessionRowId: row.host_session_row_id || undefined,
    createdAt: row.created_at, updatedAt: row.updated_at,
  }
}

export function getDispatchRequest(db, requestKey) {
  const row = db.db.prepare('SELECT * FROM bot_dispatch_requests WHERE project_id=? AND request_key=?').get(db.projectId, String(requestKey || ''))
  return mapRequest(row)
}

/** 找到异常派单的关联执行会话：优先显式 session/DSH ID，其次统一 run_key 预建行。 */
export function findDispatchSession(db, request) {
  if (!request) return undefined
  let row
  if (request.sessionId) { try { row = store.getSession(db, request.sessionId) } catch { row = undefined } }
  if (!row && request.hostSessionRowId) { try { row = store.getSession(db, request.hostSessionRowId) } catch { row = undefined } }
  if (!row && request.dshSessionId) { try { row = store.findSessionByDshId(db, request.dshSessionId) } catch { row = undefined } }
  if (!row) {
    try {
      const hit = db.db.prepare('SELECT id FROM sessions WHERE project_id=? AND run_key=? ORDER BY started_at DESC LIMIT 1').get(db.projectId, 'unified:' + request.id)
      if (hit) row = store.getSession(db, hit.id)
    } catch { row = undefined }
  }
  return row || undefined
}

function projectDispatchException(db, row) {
  const request = mapRequest(row)
  const session = findDispatchSession(db, request)
  let workItemTitle
  try { workItemTitle = getPlane(db).repos.workItems.get(request.workItemId)?.title } catch { workItemTitle = undefined }
  return {
    ...request, workItemTitle,
    session: session ? {
      id: session.id, name: session.name, status: session.status, kind: session.kind, role: session.role || undefined,
      dshSessionId: session.dshSessionId, sliceId: session.sliceId || undefined,
      failureCode: session.failureCode || undefined, failureDetail: session.failureDetail || undefined,
    } : null,
    occupancyReason: request.errorMessage || (request.status === 'host_confirmed' ? '宿主已确认启动，但关联回填尚未完成' : request.status === 'failed' ? '派单失败' : '宿主启动结果未知，占用保留'),
  }
}

/** 异常任务：只列需要人工判断的 unknown / host_confirmed；进行中的 starting/pending 不算异常。 */
export function listDispatchExceptions(db) {
  try {
    return db.db.prepare("SELECT * FROM bot_dispatch_requests WHERE project_id=? AND status IN ('unknown','host_confirmed') ORDER BY updated_at DESC").all(db.projectId)
      .map((row) => projectDispatchException(db, row))
  } catch { return [] }
}

const FAILED_DISPATCH_DEFAULT_LIMIT = 20
const FAILED_DISPATCH_MAX_LIMIT = 100
const RETRY_OF_MAX_LENGTH = 200

/** 同一工作项内由 retryOf 边连通的尝试谱系（含自身），按既有创建顺序返回。 */
function retryLineage(attempts, requestKey) {
  const included = new Set([requestKey])
  let expanded = true
  while (expanded) {
    expanded = false
    for (const attempt of attempts) {
      if (included.has(attempt.requestKey)) continue
      if (attempt.retryOf && included.has(attempt.retryOf)) { included.add(attempt.requestKey); expanded = true }
    }
    for (const attempt of attempts) {
      if (!included.has(attempt.requestKey) || !attempt.retryOf || included.has(attempt.retryOf)) continue
      if (attempts.some((other) => other.requestKey === attempt.retryOf)) { included.add(attempt.retryOf); expanded = true }
    }
  }
  return attempts.filter((attempt) => included.has(attempt.requestKey))
}

/**
 * Control Room 失败派单持久读模型（只读：不写库、不改状态、不追加事件）。
 * 只投影 bot_dispatch_requests.status='failed' 的真实记录，供面板在刷新/重启后默认展示失败历史。
 *
 * @param {object} db ProjectDb
 * @param {{ limit?: number|string, workItemId?: string, deliveryUnitId?: string }} [options]
 *   limit 默认 20、上限 100：非数字或小于 1 回落到 20，超过 100 截为 100，小数向下取整。
 *   workItemId / deliveryUnitId 可选，精确过滤。
 * @returns {Array<object>} projectDispatchException 形状（含 mapRequest 全字段、workItemTitle、session、occupancyReason），
 *   按 updated_at DESC（同刻按 created_at DESC、id DESC）。每条额外带 retryOf（result_json.retryOf，旧记录为 undefined）与
 *   attempts（同一工作项内由 retryOf 连通的尝试谱系摘要，按创建顺序升序、含自身：
 *   { id, requestKey, status, retryOf, errorCode, errorMessage, createdAt, updatedAt }）。读失败时返回 []。
 */
export function listFailedDispatches(db, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const requested = typeof opts.limit === 'number' || typeof opts.limit === 'string' ? Number(opts.limit) : NaN
  const limit = Number.isFinite(requested) && requested >= 1 ? Math.min(Math.floor(requested), FAILED_DISPATCH_MAX_LIMIT) : FAILED_DISPATCH_DEFAULT_LIMIT
  try {
    const where = ["project_id=?", "status='failed'"]
    const params = [db.projectId]
    if (typeof opts.workItemId === 'string' && opts.workItemId) { where.push('work_item_id=?'); params.push(opts.workItemId) }
    if (typeof opts.deliveryUnitId === 'string' && opts.deliveryUnitId) { where.push('delivery_unit_id=?'); params.push(opts.deliveryUnitId) }
    const rows = db.db.prepare('SELECT * FROM bot_dispatch_requests WHERE ' + where.join(' AND ') + ' ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ?').all(...params, limit)
    if (rows.length === 0) return []
    const lineages = new Map()
    for (const workItemId of new Set(rows.map((row) => row.work_item_id))) {
      const attempts = db.db.prepare('SELECT id, request_key, status, error_code, error_message, result_json, created_at, updated_at FROM bot_dispatch_requests WHERE project_id=? AND work_item_id=? ORDER BY created_at ASC, rowid ASC').all(db.projectId, workItemId)
        .map((row) => {
          const result = parseJson(row.result_json, {}) || {}
          return {
            id: row.id, requestKey: row.request_key, status: row.status, retryOf: result.retryOf || undefined,
            errorCode: row.error_code || undefined, errorMessage: row.error_message || undefined,
            createdAt: row.created_at, updatedAt: row.updated_at,
          }
        })
      lineages.set(workItemId, attempts)
    }
    return rows.map((row) => {
      const projected = projectDispatchException(db, row)
      return {
        ...projected,
        status: 'failed',
        errorCode: projected.errorCode || 'DISPATCH_FAILED',
        errorMessage: projected.errorMessage || '派单失败',
        retryOf: projected.retryOf || undefined,
        attempts: retryLineage(lineages.get(row.work_item_id) || [], row.request_key),
      }
    })
  } catch { return [] }
}

let hostProbe = null
export function registerUnifiedHostProbe(probe) { hostProbe = typeof probe === 'function' ? probe : null }

/** 只读重新核对宿主运行情况：不改状态、不重发宿主；返回 DB 关联与宿主 live 检查结果。 */
export async function recheckUnifiedDispatch(db, requestKey) {
  const request = getDispatchRequest(db, requestKey)
  if (!request) throw domainError(CODES.NOT_FOUND, '派单记录不存在：' + String(requestKey || ''), { requestKey })
  const session = findDispatchSession(db, request)
  let probe = { state: 'unavailable', reason: 'no-host-probe', live: false, dshSessionId: request.dshSessionId || (session && session.dshSessionId) || null }
  if (typeof hostProbe === 'function') {
    try {
      probe = (await hostProbe(db, request, session)) || probe
    } catch (error) {
      probe = { state: 'error', live: false, dshSessionId: request.dshSessionId || (session && session.dshSessionId) || null, reason: String(error && error.message ? error.message : error).slice(0, 300) }
    }
  }
  db.tx(() => {
    db.appendEvent({
      kind: 'dispatch/recheck', subjectType: 'work_item', subjectId: request.workItemId,
      payload: { requestId: request.id, requestKey, status: request.status, probeState: probe.state, live: Boolean(probe.live), dshSessionId: probe.dshSessionId || undefined },
    })
  })
  return { request: getDispatchRequest(db, requestKey), session: session ? projectDispatchException(db, db.db.prepare('SELECT * FROM bot_dispatch_requests WHERE project_id=? AND id=?').get(db.projectId, request.id)).session : null, probe }
}

function setWorkItemPendingIfNoActive(db, workItemId, at) {
  if (!workItemId) return
  const active = Number(db.db.prepare("SELECT COUNT(*) AS n FROM assignments WHERE project_id=? AND work_item_id=? AND status='active'").get(db.projectId, workItemId).n || 0)
  if (active > 0) return
  const raw = db.db.prepare('SELECT * FROM work_items WHERE project_id=? AND id=?').get(db.projectId, workItemId)
  if (!raw) return
  const data = parseJson(raw.data_json, {}) || {}
  Object.assign(data, { status: 'pending', updatedAt: at })
  db.db.prepare("UPDATE work_items SET status='pending', data_json=?, updated_at=? WHERE id=? AND project_id=?").run(JSON.stringify(data), at, workItemId, db.projectId)
}

/**
 * P1 人工恢复入口：
 * - decision='not_started'：仅 unknown 且无已生成 Run；结束预建会话、释放租约、把意图标失败并释放占用。
 * - decision='started'：确认宿主已启动；用关联会话恢复绑定（若是已提前收工的终态会话，绑定后按真实终态同步）。
 */
export function resolveUnknownDispatch(db, input = {}) {
  const requestKey = String(input.requestKey || '')
  const decision = String(input.decision || '')
  if (decision !== 'not_started' && decision !== 'started') throw domainError(CODES.INVALID, 'decision 只能是 not_started 或 started')
  const request = getDispatchRequest(db, requestKey)
  if (!request) throw domainError(CODES.NOT_FOUND, '派单记录不存在：' + requestKey, { requestKey })
  if (request.status !== 'unknown' && request.status !== 'host_confirmed') {
    throw domainError(CODES.CONFLICT, '只有 unknown / host_confirmed 的异常派单可以人工处置；当前状态 ' + request.status, { requestKey, status: request.status })
  }
  const session = findDispatchSession(db, request)
  if (decision === 'not_started') {
    if (request.status !== 'unknown') throw domainError(CODES.CONFLICT, '宿主已确认启动，不能标记为未启动；请恢复关联', { requestKey, status: request.status })
    if (db.db.prepare('SELECT id FROM control_runs WHERE project_id=? AND id=?').get(db.projectId, 'run-' + request.id)) {
      throw domainError(CODES.CONFLICT, '该意图已有 Run 记录，不能释放；请恢复关联并核对运行', { requestKey })
    }
    const at = nowIso()
    db.tx(() => {
      if (session && session.status === 'active') {
        store.endSession(db, { id: session.id, status: 'ended', failureCode: 'RELEASED_NOT_STARTED', failureDetail: '人工确认宿主未启动，释放预占' })
      }
      if (session && session.sliceId) {
        try { leases.releaseLeasesOfSession(db, { sliceId: session.sliceId, sessionId: session.id }) } catch { /* 无租约或已释放 */ }
      }
      db.db.prepare("UPDATE bot_dispatch_requests SET status='failed', error_code='RELEASED_NOT_STARTED', error_message=?, updated_at=? WHERE id=? AND status='unknown'")
        .run('人工确认宿主未启动，已释放占用', at, request.id)
      setWorkItemPendingIfNoActive(db, request.workItemId, at)
      db.appendEvent({
        kind: 'dispatch/occupancy-released', subjectType: 'work_item', subjectId: request.workItemId,
        payload: { requestId: request.id, requestKey, botId: request.chosenBotId, decision, by: input.by || 'human', sessionId: session ? session.id : undefined, dshSessionId: session ? session.dshSessionId : undefined },
      })
    })
    return { released: true, decision, request: getDispatchRequest(db, requestKey) }
  }
  // decision === 'started'
  if (!session) {
    throw domainError(CODES.MISSING_PREREQUISITE, '找不到关联执行会话，无法恢复关联；若确认宿主从未启动，请释放占用', { requestKey, requestId: request.id })
  }
  if (session.context && session.context.unifiedRequestId && session.context.unifiedRequestId !== request.id) {
    throw domainError(CODES.CONFLICT, '关联会话不属于该派单，拒绝恢复', { requestKey, sessionId: session.id })
  }
  const at = nowIso()
  return db.tx(() => {
    db.db.prepare('UPDATE bot_dispatch_requests SET host_confirmed_at=COALESCE(host_confirmed_at,?), host_session_row_id=COALESCE(host_session_row_id,?), updated_at=? WHERE id=?')
      .run(at, session.id, at, request.id)
    const fresh = getDispatchRequest(db, requestKey)
    const recovered = finalizeFromSession(db, fresh, session)
    db.appendEvent({
      kind: 'dispatch/manual-recovered', subjectType: 'work_item', subjectId: request.workItemId,
      actorSession: session.dshSessionId,
      payload: { requestId: request.id, requestKey, decision, by: input.by || 'human', sessionId: session.id, dshSessionId: session.dshSessionId, runId: 'run-' + request.id },
    })
    return { ...recovered, recoveredManually: true, decision }
  })
}

function failureFromStored(request) {
  return domainError(request.errorCode || 'DISPATCH_FAILED', request.errorMessage || '派单失败', {
    requestId: request.id, requestKey: request.requestKey, replayed: true, status: request.status,
  })
}

function loadRunBundle(db, request) {
  const plane = getPlane(db)
  const runId = request.result && request.result.runId
  const assignmentId = request.result && request.result.assignmentId
  return {
    request, mode: request.mode, chosen: request.chosenBotId ? { botId: request.chosenBotId, reason: request.result.winnerReason || 'replay' } : undefined,
    assignment: assignmentId ? plane.repos.assignments.getAssignment(assignmentId) : undefined,
    run: runId ? plane.repos.assignments.getRun(runId) : undefined,
    session: request.sessionId ? store.getSession(db, request.sessionId) : undefined,
    dshSessionId: request.dshSessionId || undefined,
    created: false, replayed: true,
  }
}

function markFailure(db, request, error) {
  const code = String(error && error.code ? error.code : 'SPAWN_FAILED')
  const message = String(error && error.message ? error.message : error).slice(0, 1000)
  db.tx(() => {
    db.db.prepare("UPDATE bot_dispatch_requests SET status='failed', error_code=?, error_message=?, updated_at=? WHERE id=?")
      .run(code, message, nowIso(), request.id)
    db.appendEvent({
      kind: 'dispatch/failed', subjectType: 'work_item', subjectId: request.workItemId,
      payload: { requestId: request.id, requestKey: request.requestKey, botId: request.chosenBotId, errorCode: code, errorMessage: message },
    })
  })
}

/** 宿主 startActivation 明确返回后才写：这是「已确认启动」的证据，不是本地预建的 sessions 行。 */
function markHostConfirmed(db, request, sessionRow) {
  const at = nowIso()
  const dshSessionId = sessionRow.dshSessionId || sessionRow.dsh_session_id
  if (!dshSessionId) throw domainError(CODES.NEEDS_RECONCILIATION, '宿主已返回但缺少真实 DSH Session ID', { requestId: request.id })
  db.tx(() => {
    const info = db.db.prepare("UPDATE bot_dispatch_requests SET status='host_confirmed', session_id=?, dsh_session_id=?, host_confirmed_at=?, host_session_row_id=?, updated_at=? WHERE id=? AND status='starting_host'")
      .run(sessionRow.id, dshSessionId, at, sessionRow.id, at, request.id)
    if (Number(info.changes) !== 1) throw domainError(CODES.CONFLICT, '派单意图状态已变化，不能写入启动确认', { requestId: request.id, expected: 'starting_host' })
    db.appendEvent({
      kind: 'dispatch/host-confirmed', subjectType: 'work_item', subjectId: request.workItemId,
      actorSession: dshSessionId,
      payload: { requestId: request.id, requestKey: request.requestKey, botId: request.chosenBotId, sessionRowId: sessionRow.id, dshSessionId },
    })
  })
  request.status = 'host_confirmed'
  request.hostConfirmedAt = at
  request.hostSessionRowId = sessionRow.id
  request.sessionId = sessionRow.id
  request.dshSessionId = dshSessionId
}

/** 无法确认宿主是否已启动：保留预占，禁止自动重发或新请求抢同一工作项，等待人工对账处置。 */
function markUnknown(db, request) {
  const at = nowIso()
  const message = '宿主启动结果未知：本地只有预留/预建会话，没有宿主确认证据；保留占用，不自动重发'
  db.tx(() => {
    db.db.prepare("UPDATE bot_dispatch_requests SET status='unknown', error_code='HOST_START_UNKNOWN', error_message=?, updated_at=? WHERE id=? AND status IN ('pending_host','starting_host')")
      .run(message, at, request.id)
    db.appendEvent({
      kind: 'dispatch/start-unknown', subjectType: 'work_item', subjectId: request.workItemId,
      payload: { requestId: request.id, requestKey: request.requestKey, botId: request.chosenBotId, reservationHeld: true, reason: 'no-durable-host-confirmation' },
    })
  })
  request.status = 'unknown'
  request.errorCode = 'HOST_START_UNKNOWN'
  request.errorMessage = message
}

function finalizeFromSession(db, request, session) {
  const plane = getPlane(db)
  const repos = plane.repos
  const dshSessionId = session.dshSessionId || session.dsh_session_id
  if (!dshSessionId) throw domainError(CODES.NEEDS_RECONCILIATION, '派单会话尚未拿到真实 DSH ID，不能伪造绑定', { requestId: request.id })
  const assignmentId = 'asg-' + request.id
  const runId = 'run-' + request.id
  let assignment = repos.assignments.getAssignment(assignmentId)
  if (!assignment) {
    assignment = plane.assignment.createAssignment({
      id: assignmentId, projectId: db.projectId, deliveryUnitId: request.deliveryUnitId, workItemId: request.workItemId,
      botId: request.chosenBotId, goal: request.result.goal,
      inputSnapshot: { requestId: request.id, requestKey: request.requestKey, mode: request.mode, targetBotId: request.targetBotId || null, payloadHash: request.payloadHash },
      grantedPaths: request.result.grantedPaths || [], dependencies: request.result.dependencies || [], exitCriteria: request.result.exitCriteria || [],
    })
    assignment.kind = request.result.kind || 'implementation'
    assignment.requestKey = request.requestKey
    assignment.createdBy = request.result.source || 'unified-dispatch'
    repos.assignments.saveAssignment(assignment)
  }
  let run = repos.assignments.getRun(runId)
  if (!run) {
    const created = plane.assignment.createRun({
      id: runId, assignmentId, dshSessionId, worktree: session.context && session.context.worktree ? session.context.worktree : undefined,
      context: {
        taskType: request.result.taskType, risk: request.result.risk, domain: request.result.domain, botId: request.chosenBotId, requestId: request.id, role: request.result.role,
        provider: request.result.provider || undefined, model: request.result.model || undefined, configVersion: request.result.configVersion,
        // ADR-0013：Run 与启动会话使用同一绑定目录/分支/基线；只读 QA 快照也持久化取证。
        ...(request.result.workspace ? { worktree: request.result.workspace.canonicalRoot, workspaceId: request.result.workspace.id, workspace: request.result.workspace, baselineSha: request.result.workspace.baselineSha, branchRef: request.result.workspace.branchRef || null } : {}),
        ...(request.result.readonlyResearch ? { readonlyResearch: true } : {}),
      },
      idempotencyKey: 'dispatch:' + request.requestKey,
    })
    run = created.run
    try {
      plane.assignment.transitionTo(run.id, 'claimed')
      plane.assignment.transitionTo(run.id, 'running')
      run = repos.assignments.getRun(runId)
    } catch (error) { run = repos.assignments.getRun(runId) || run }
  }
  // 把 Run 归属写回执行会话上下文（不占用 Bot 主会话；成员列表不会出现它）。
  const current = store.getSession(db, session.id)
  const context = { ...(current && current.context || {}), botId: request.chosenBotId, botRole: 'run', unifiedRequestId: request.id, unifiedRequestKey: request.requestKey, assignmentId, runId, assignmentKind: assignment.kind }
  try { store.updateSession(db, { id: session.id, context }) } catch (error) { /* 回写失败由统一请求状态继续承载追溯 */ }
  // P0：收工工具可能早于宿主启动确认/Run 绑定完成。以会话真实终态为准，不能一律建一个 running Run 覆盖它。
  const latest = store.getSession(db, session.id) || current || session
  const lifecycleRow = { ...latest, context: { ...(latest.context || {}), ...context } }
  const terminalEarly = latest.status !== 'active'
  const item = repos.workItems.get(request.workItemId)
  if (!terminalEarly && item && item.status !== 'in_progress') {
    item.status = 'in_progress'
    item.assignmentId = assignmentId
    repos.workItems.save(item)
  }
  const result = {
    assignmentId, runId, sessionId: session.id, dshSessionId, botId: request.chosenBotId, taskType: request.result.taskType || item && item.type || 'implement',
    risk: request.result.risk, domain: request.result.domain || undefined, kind: assignment.kind,
    role: request.result.role || undefined, name: session.name, winnerReason: request.result.winnerReason,
    candidates: request.result.candidates || [], alternatives: request.result.alternatives || [], source: request.result.source || undefined,
    // 绑定证据必须随最终回执保留：重放仍能定位同一工作树/基线，不回落到 PM 根。
    workspaceId: request.result.workspaceId || null, workspace: request.result.workspace || null, readonlyResearch: Boolean(request.result.readonlyResearch),
    baselineSha: request.result.workspace && request.result.workspace.baselineSha || null, branchRef: request.result.workspace && request.result.workspace.branchRef || null,
    payloadVersion: request.result.payloadVersion || 2, normalizedRequest: request.result.normalizedRequest || null,
    exitCriteria: request.result.exitCriteria || [], constraints: request.result.constraints || null, grantedPaths: request.result.grantedPaths || [], dependencies: request.result.dependencies || [],
    acceptance: request.result.acceptance || null, brief: request.result.brief || null, action: request.result.action || null,
    capacity: request.result.capacity || null, intent: request.result.intent || null,
    // 显式新尝试的关联必须跨过 succeeded 回填继续保留在 result_json；旧记录没有 retryOf 时为 undefined（序列化省略）。
    retryOf: request.result.retryOf || undefined,
  }
  const at = nowIso()
  db.tx(() => {
    db.db.prepare("UPDATE bot_dispatch_requests SET status='succeeded', session_id=?, dsh_session_id=?, result_json=?, error_code=NULL, error_message=NULL, updated_at=? WHERE id=?")
      .run(session.id, dshSessionId, JSON.stringify(result), at, request.id)
    db.appendEvent({
      kind: 'dispatch/bound', subjectType: 'work_item', subjectId: request.workItemId,
      actorSession: dshSessionId,
      payload: { requestId: request.id, requestKey: request.requestKey, botId: request.chosenBotId, assignmentId, runId, sessionId: session.id, dshSessionId, mode: request.mode, role: result.role },
    })
    if (terminalEarly) {
      // 绑定完成后再按会话实际终态补一次生命周期同步（正常收工/失败/取消/中断）。
      syncUnifiedRunOnSessionEnd(db, lifecycleRow, {
        status: latest.status, failureCode: latest.failureCode, failureDetail: latest.failureDetail, at: latest.endedAt || at,
      })
    }
  })
  request.status = 'succeeded'
  request.sessionId = session.id
  request.dshSessionId = dshSessionId
  request.result = result
  return Object.assign({}, loadRunBundle(db, request), { replayed: false, created: true, dshSessionId })
}

/**
 * 对账一个未决意图：绝不重新调用宿主。
 * - 只有持久化的 host_confirmed_at（宿主 startActivation 已返回）才可补建 Assignment/Run；
 * - pending_host / starting_host 若还在本进程启动中，返回 pending；若重启后遗留，没有宿主确认证据 → unknown 并保留预占；
 * - 失败意图重放原失败；unknown 保持 unknown，等待人工对账，不自动释放也不新派。
 */
export function reconcileUnifiedDispatch(db, requestKey) {
  const request = getDispatchRequest(db, requestKey)
  if (!request) return { reconciled: false, reason: 'not-found' }
  if (request.status === 'succeeded') return Object.assign({ reconciled: true }, loadRunBundle(db, request))
  if (request.status === 'failed') return { reconciled: true, failed: true, error: failureFromStored(request) }
  if (request.status === 'unknown') {
    return { reconciled: true, unknown: true, request, error: domainError('HOST_START_UNKNOWN', '该派单的宿主启动结果未知；预占仍保留，未自动重发', { requestId: request.id, requestKey, status: 'unknown', reservationHeld: true, replayed: true }) }
  }
  if (request.status === 'host_confirmed') {
    const rows = db.db.prepare('SELECT id FROM sessions WHERE project_id=? AND run_key=? ORDER BY started_at DESC').all(db.projectId, 'unified:' + request.id)
    const active = rows.map((row) => store.getSession(db, row.id)).find((row) => row && row.status === 'active')
    if (active) {
      try { return Object.assign({ reconciled: true, recovered: true }, finalizeFromSession(db, request, active), { replayed: true, created: false }) } catch (error) {
        db.appendEvent({ kind: 'dispatch/reconcile-blocked', subjectType: 'work_item', subjectId: request.workItemId, payload: { requestId: request.id, reason: String(error.message || error) } })
        return { reconciled: false, request: getDispatchRequest(db, requestKey), reason: 'binding-incomplete', error: domainError(CODES.NEEDS_RECONCILIATION, '宿主已确认但绑定回填未完成；预占保留，可重试对账', { requestId: request.id, status: 'host_confirmed' }) }
      }
    }
    const failedRow = rows.map((row) => store.getSession(db, row.id)).find((row) => row && (row.status === 'failed' || row.status === 'interrupted'))
    if (failedRow) {
      markFailure(db, request, domainError(failedRow.failureCode || 'SPAWN_FAILED', failedRow.failureDetail || '宿主确认后执行会话失败'))
      return { reconciled: true, failed: true, error: failureFromStored(getDispatchRequest(db, requestKey)) }
    }
  }
  if (request.status === 'pending_host' || request.status === 'starting_host' || request.status === 'host_confirmed') {
    if (inflightStarts.has(inflightKey(db, requestKey))) {
      return { reconciled: false, pending: true, request, error: domainError('DISPATCH_START_PENDING', '宿主启动确认中，当前没有成功证据；不会重复启动，也不会提前返回成功', { requestId: request.id, requestKey, status: request.status }) }
    }
    // 重启/崩溃后遗留：本地预建的 active 会话行只是预留，不是宿主确认，不能当成功。
    if (request.status !== 'host_confirmed') markUnknown(db, request)
    const updated = getDispatchRequest(db, requestKey)
    return { reconciled: true, unknown: request.status !== 'host_confirmed', request: updated, error: domainError('HOST_START_UNKNOWN', updated.status === 'host_confirmed' ? '宿主已确认但无法定位执行会话，需要人工对账；预占保留' : '宿主启动结果未知，预占保留，未自动重发', { requestId: request.id, requestKey, status: updated.status, reservationHeld: true }) }
  }
  return { reconciled: false, reason: 'not-inflight', request }
}

function chooseRole(input, workItem) {
  const explicit = input.role ? String(input.role) : ''
  if (explicit) {
    if (!isKnownRole(explicit)) throw domainError(CODES.INVALID, '未知角色：' + explicit)
    return explicit
  }
  if (input.kind === 'qa' || workItem.type === 'qa') return '测试'
  if (workItem.type === 'design') return 'UX'
  if (workItem.type === 'docs') return '产品'
  if (workItem.type === 'research') return '调研'
  if (workItem.type === 'review') return '测试'
  return '码农'
}

/**
 * 宿主是否明确声明支持为子会话指定 cwd。没有声明时不能乐观地假定 startActivation 会
 * 尊重路径；真实宿主适配器应显式提供 workspaceHost.supportsChildCwd=true，并在返回中回报实际 cwd。
 */
export function hostSupportsChildCwd(ctx, deps) {
  if (deps && deps.workspaceHost && deps.workspaceHost.supportsChildCwd === false) return false
  if (deps && deps.hostSupportsChildCwd === false) return false
  // Cordis 的插件 ctx 只允许读取 inject 中声明的服务；workingDirectory 不在 inject 里，
  // 直接读属性会抛 "cannot get property ... without inject"。真实宿主统一用 ctx.get 取可选服务；
  // 纯单元替身是普通对象（无 get），保留属性读取。
  const service = (name) => {
    if (!ctx) return undefined
    if (typeof ctx.get === 'function') {
      try { const found = ctx.get(name); if (found !== undefined) return found } catch { /* 回退到测试替身的显式属性 */ }
    }
    try { return ctx[name] } catch { return undefined }
  }
  const subagents = service('subagents')
  const workingDirectory = service('workingDirectory')
  const agents = service('agents')
  // DSH 0.3.0-rc.4 实测：startActivation 接受 cwd，实际 cwd 由 workingDirectory.get(session) 投影证明（header.cwd 仍是父项目）。
  // 没有 workingDirectory 的纯单元替身（也无真实 agents.create）才允许沿用返回对象中的显式 cwd。
  const realWorkingDirectory = Boolean(workingDirectory && typeof workingDirectory.get === 'function')
  const unitDouble = !ctx || (!workingDirectory && !(agents && typeof agents.create === 'function'))
  let workspaceCwdSupported = false
  try { workspaceCwdSupported = Boolean(ctx && ctx.workspaceCwdSupported === true) } catch { workspaceCwdSupported = false }
  return Boolean(
    (deps && deps.workspaceHost && deps.workspaceHost.supportsChildCwd === true)
    || (deps && deps.hostSupportsChildCwd === true)
    || workspaceCwdSupported
    || (subagents && typeof subagents.startActivation === 'function' && (realWorkingDirectory || unitDouble))
    || (subagents && (subagents.supportsChildCwd === true || subagents.supportsCwd === true || (subagents.capabilities && (subagents.capabilities.cwd === true || subagents.capabilities.childCwd === true)))),
  )
}

/**
 * retryOf 是可选的新尝试来源标记：undefined/null 视为未提供（不影响旧调用与旧摘要）；
 * 其余必须是非空且不超过 200 字符的字符串，否则在写任何数据前以 INVALID 拒绝。
 */
function normalizeRetryOfInput(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !value.trim() || value.length > RETRY_OF_MAX_LENGTH) {
    throw domainError(CODES.INVALID, 'retryOf 必须是非空字符串（最长 ' + RETRY_OF_MAX_LENGTH + ' 字符），指向同项目同工作项已失败的派单请求键', { field: 'retryOf' })
  }
  return value
}

/**
 * 显式新尝试只能引用同项目、同工作项、状态为 failed 的既有派单。只读校验，不改旧记录、不改状态机。
 * 任何不满足都以 INVALID 拒绝（不是 NOT_FOUND，也不触发自动重试）。
 */
function assertRetryTarget(db, retryOf, workItemId) {
  const targetRow = db.db.prepare('SELECT id, project_id, request_key, work_item_id, status FROM bot_dispatch_requests WHERE project_id=? AND request_key=?').get(db.projectId, retryOf)
  if (!targetRow) {
    throw domainError(CODES.INVALID, 'retryOf 指向的失败派单不存在于当前项目：' + retryOf, { field: 'retryOf', retryOf, reason: 'RETRY_TARGET_NOT_FOUND' })
  }
  if (targetRow.work_item_id !== workItemId) {
    throw domainError(CODES.INVALID, 'retryOf 必须指向同一工作项的失败派单；不能用其他工作项的失败记录作为新尝试来源', {
      field: 'retryOf', retryOf, reason: 'RETRY_TARGET_WORK_ITEM_MISMATCH', targetWorkItemId: targetRow.work_item_id, workItemId,
    })
  }
  if (targetRow.status !== 'failed') {
    throw domainError(CODES.INVALID, 'retryOf 只能指向已失败的派单；目标当前状态为 ' + targetRow.status, { field: 'retryOf', retryOf, reason: 'RETRY_TARGET_NOT_FAILED', status: targetRow.status })
  }
  return targetRow
}

/**
 * 统一派单执行入口（PM 工具 / 面板 / 获权自动化共用）。
 * 选择 → 持久意图 → 调用现有 spawnTaskSession（工作树租约/基线/证据门禁仍复用）→ 回填真实 DSH ID → Assignment/Run。
 * input.retryOf（可选）：显式声明本次是同一工作项某条 failed 派单的新尝试；仍必须使用新的 requestKey，
 * 旧失败记录/结果保持原样。未提供 retryOf 时行为与摘要完全不变；同一 requestKey 的失败仍只重放，不自动重试。
 */
export async function executeUnifiedDispatch(options = {}) {
  const { ctx, deps, actor, parentAgent, input } = options
  // 宿主 startActivation 需要真实的 AbortSignal（面板/HTTP 入口没有工具 exec.signal，之前传 undefined 会真实报错）。
  const signal = options.signal || new AbortController().signal
  if (!actor || !actor.db) throw domainError(CODES.PERMISSION_DENIED, '统一派单需要已鉴权的项目调用方上下文')
  if (!parentAgent) throw domainError(CODES.MISSING_PREREQUISITE, '宿主没有可用的父 Agent，无法启动隔离执行会话（未写派单意图）')
  const db = actor.db
  if (actor.kind !== 'pm' && !(options.trustedAutomation === true && input.source === 'panel')) {
    throw domainError(CODES.PERMISSION_DENIED, '只有当前项目在任 PM 或经授权的面板入口可以派单')
  }
  const plane = getPlane(db)
  // T14：命令发起时冻结任职代次/会话；轮换后旧任职、旧 PM 会话的命令不得继承或自动发出。
  const authority = captureAuthority(db, actor)
  assertCurrentAuthority(db, authority)
  const target = resolveDispatchTarget(db, plane, input)
  const workItem = target.workItem
  const unit = target.unit
  const role = chooseRole(input, workItem)
  const taskType = input.taskType || (workItem.type === 'qa' ? 'qa' : workItem.type === 'design' ? 'design' : workItem.type === 'research' ? 'research' : 'implement')
  const risk = input.risk || 'standard'
  const kind = input.kind === 'qa' || taskType === 'qa' || (role === '测试' && input.qaPreset === true) ? 'qa' : 'implementation'
  const requestKey = String(input.requestKey || ('unified:' + workItem.id + ':' + kind + ':' + (input.targetBotId || 'auto') + ':' + (input.action || actor.dshSessionId || 'caller')))
  if (!requestKey.trim()) throw domainError(CODES.INVALID, '派单需要请求幂等键')
  // 显式新尝试来源（可选）：这里只校验格式；目标合法性在幂等重放判断之后、任何写库/准入之前核对。
  const retryOf = normalizeRetryOfInput(input.retryOf)
  const source = input.source || (options.trustedAutomation ? 'panel' : 'pm-tool')
  // T32：受限写只在正式 workbench 限制层与执行守卫已注册时允许进入统一派单；在容量、意图、
  // 工作树准入和宿主调用前失败关闭。原生 root allowlist + pre-step/执行 guard 才是实际边界。
  const restrictedRequested = options.restrictedWrite === true || input.restrictedWrite === true || db.getMeta('execution.restrictedWrite') === '1'
  if (restrictedRequested) {
    if (kind === 'qa' || role === '调研') {
      throw domainError('RESTRICTED_WRITE_UNAVAILABLE', '受限写模式只支持实现类任务；QA/调研不能冒用受限 Worker', { reason: 'RESTRICTED_ROLE_UNSUPPORTED' })
    }
    const surface = restrictedSurfaceStatus(ctx)
    if (!surface.registered || !surface.guardInstalled) {
      throw domainError('RESTRICTED_WRITE_UNAVAILABLE', '受限写宿主能力不可用：正式限制层或执行守卫未注册；不会退回普通 Worker', {
        reason: 'RESTRICTED_TOOL_SURFACE_NOT_CONFIRMED', surfaceReason: surface.reason, surface,
      })
    }
    if (!hostSupportsChildCwd(ctx, deps)) {
      throw domainError('RESTRICTED_WRITE_UNAVAILABLE', '受限写宿主无法确认子会话实际 cwd；不会退回普通 Worker', { reason: 'RESTRICTED_HOST_CWD_UNAVAILABLE' })
    }
  }
  // retryOf 是派单内容的一部分：随 normalizedRequest 进入 payloadHash、intent scope 与 initialResult 审计。
  // 未提供（undefined/null）时归一为 undefined，normalize 会省略该键，旧请求的摘要保持不变。
  const normalizedRequest = normalizeDispatchPayload({
    ...input, requestKey: undefined, retryOf, projectId: db.projectId, workItemId: workItem.id, deliveryUnitId: unit.id,
    mode: input.mode === undefined ? 'auto' : input.mode, taskType, risk, kind, role, source, authority,
  })
  const payloadHash = dispatchPayloadHash(normalizedRequest)
  const semantic = {
    mode: input.mode === undefined ? 'auto' : input.mode, targetBotId: input.targetBotId, workItemId: workItem.id, deliveryUnitId: unit.id,
    taskType, risk, kind, role, provider: input.provider, model: input.model, reasoningEffort: input.reasoningEffort,
    action: input.action, brief: input.brief, acceptance: input.acceptance, prefer: input.prefer,
  }
  const existingRow = db.db.prepare('SELECT * FROM bot_dispatch_requests WHERE project_id=? AND request_key=?').get(db.projectId, requestKey)
  if (existingRow) {
    const previous = mapRequest(existingRow)
    if (previous.payloadHash !== payloadHash) {
      throw domainError('REQUEST_CONTENT_CHANGED', '同一请求键对应了不同的派单内容（含路径、依赖、约束、退出条件或授权来源），拒绝复用首次结果且未重新启动', { code: 'REQUEST_CONTENT_CHANGED', requestKey, existingHash: previous.payloadHash, newHash: payloadHash })
    }
    if (previous.status === 'succeeded') {
      // 返回数据库里的当前 Assignment/Run/Session 状态，不把历史启动成功当执行成功。
      return Object.assign({ status: 'succeeded', requestStatus: previous.status, current: true }, loadRunBundle(db, previous))
    }
    if (previous.status === 'failed') throw failureFromStored(previous)
    if (previous.status === 'unknown') {
      throw domainError('HOST_START_UNKNOWN', '该派单的宿主启动结果未知；预占仍保留，不自动重发', { requestId: previous.id, requestKey, status: 'unknown', reservationHeld: true })
    }
    if (previous.status === 'pending_host' || previous.status === 'starting_host' || previous.status === 'host_confirmed') {
      if ((previous.status === 'pending_host' || previous.status === 'starting_host') && inflightStarts.has(inflightKey(db, requestKey))) {
        throw domainError('DISPATCH_START_PENDING', '该派单正在等待宿主启动确认；重复点击不会再次启动，也尚未成功', { requestId: previous.id, requestKey, status: previous.status })
      }
      const reconciled = reconcileUnifiedDispatch(db, requestKey)
      if (reconciled.error) throw reconciled.error
      if (reconciled.request && reconciled.request.status === 'succeeded') return reconciled
      throw domainError('HOST_START_UNKNOWN', '该派单尚未获得可用结果；不会重复启动', { requestId: previous.id, requestKey })
    }
  }
  // 显式新尝试：retryOf 必须指向同项目、同工作项、已失败的既有派单。只读核对，失败时零新增、零宿主启动；
  // 不修改旧记录，也不做任何自动重试（新尝试的 requestKey 始终由调用方显式给出且必须不同于旧键）。
  if (retryOf !== undefined) assertRetryTarget(db, retryOf, workItem.id)
  // 同一工作项只允许一个活动负责人；不同工作项可并行（即使同一 Bot）。显式改派必须先停旧执行。
  const active = db.db.prepare("SELECT id, owner_bot_id, data_json FROM assignments WHERE project_id=? AND work_item_id=? AND status='active'").all(db.projectId, workItem.id)
  if (active.length > 0) {
    throw domainError(CODES.CONFLICT, '工作项 ' + workItem.id + ' 已有活动负责人 ' + active[0].owner_bot_id + '；改派前先停止旧执行并解除授权', {
      code: 'WORK_ITEM_ALREADY_ASSIGNED', workItemId: workItem.id, ownerBotId: active[0].owner_bot_id, assignmentId: active[0].id,
    })
  }
  const selection = chooseDispatchOwner(db, { ...semantic, taskType, risk, kind, domain: input.domain, tools: input.tools, paths: input.paths, availability: input.availability, busyBots: input.busyBots, conflictBots: input.conflictBots })
  const chosen = selection.chosen
  const requestId = newId('dr')
  const assignmentId = 'asg-' + requestId
  const runId = 'run-' + requestId
  const at = nowIso()
  // T32：写 Run 在落任何 Run/Session 前核实真实目录/仓库/分支/基线并拿带代次的物理锁。
  // 只读调研是唯一不要求写边界的例外；QA 需要干净的只读提交快照。
  const readonlyResearch = isReadonlyRole(role)
  let workspaceAdmission = null
  if (!readonlyResearch) {
    if (!hostSupportsChildCwd(ctx, deps)) {
      throw domainError('WORKSPACE_UNCONFIRMED', '宿主无法声明/核实子会话 cwd，写入可能落回 PM 根目录；拒绝自动启动写 Run（未写意图、未启动宿主）', {
        reason: 'HOST_CHILD_CWD_UNSUPPORTED', requestedRoot: (input.workspace && (input.workspace.worktreePath || input.workspace.repoRoot)) || actor.root || null,
      })
    }
    const wsInput = input.workspace && typeof input.workspace === 'object' ? { ...input.workspace } : {}
    const base = {
      ...wsInput, projectId: db.projectId, workItemId: workItem.id, unitId: unit.id,
      directionId: wsInput.directionId || input.directionId || workItem.id, runId, owner: runId,
      createdBy: authority.botId || 'dispatch', source,
    }
    try {
      if (kind === 'qa') {
        const explicitTree = wsInput.worktreePath || wsInput.absolutePath
        const sourceRepo = wsInput.repoRoot || wsInput.sourceRoot || input.repoRoot || actor.root || db.root
        if (!explicitTree && !sourceRepo) throw domainError('WORKSPACE_UNCONFIRMED', 'QA 只读快照缺少可派生提交快照的仓库路径', { reason: 'QA_SNAPSHOT_REQUIRED' })
        // 默认从提交对象派生独立 detached 干净快照；即使源树有未提交改动也不影响 QA，不读取源树未提交内容。
        workspaceAdmission = admitWorkspace(db, explicitTree
          ? { ...base, worktreePath: explicitTree, mode: 'readonly-snapshot', readonly: true, grantedPaths: [] }
          : { ...base, repoRoot: sourceRepo, baselineSha: wsInput.baselineSha || wsInput.commit || input.baselineSha, mode: 'readonly-snapshot', readonly: true, grantedPaths: [] })
      } else {
        const repoRoot = wsInput.repoRoot || wsInput.sourceRoot || input.repoRoot || actor.root || db.root || db.project()?.root
        const wsForAdmission = { ...base, grantedPaths: wsInput.grantedPaths || input.grantedPaths || input.paths || [] }
        if (wsInput.worktreePath || wsInput.absolutePath) wsForAdmission.worktreePath = wsInput.worktreePath || wsInput.absolutePath
        else if (repoRoot) wsForAdmission.repoRoot = repoRoot
        else throw domainError('WORKSPACE_UNCONFIRMED', '写任务缺少独立方向树或源仓库，禁止回落到 PM 根目录', { reason: 'NO_WORKSPACE_TARGET' })
        workspaceAdmission = admitWorkspace(db, wsForAdmission)
      }
    } catch (error) {
      if (!error || !error.code) throw domainError('WORKSPACE_UNCONFIRMED', '工作树未确认：' + String(error && error.message || error), { reason: 'ADMISSION_FAILED' })
      throw error
    }
    // 准入函数返回结构化结果：drifted/未确认绝不是可用对象；没有 confirmed 就不允许落到意图或宿主。
    if (!workspaceAdmission || workspaceAdmission.ok === false || workspaceAdmission.status !== 'confirmed' || !workspaceAdmission.verified || !workspaceAdmission.id) {
      throw domainError('WORKSPACE_UNCONFIRMED', '工作树准入未返回 confirmed 绑定，拒绝启动写 Run', {
        reason: workspaceAdmission && workspaceAdmission.reasons ? workspaceAdmission.reasons : ['ADMISSION_NOT_CONFIRMED'], workspaceId: workspaceAdmission && workspaceAdmission.id || null,
      })
    }
  }
  // I3：模型/人格在提交时冻结进本次意图；之后改配置只影响下一次安全边界，不静默改变本 Run。
  const chosenConfig = botExecutionConfig(db, chosen.botId)
  const plan = chosenConfig.modelPlan || {}
  const configuredProvider = plan.provider || plan.providerId || (plan.default && (plan.default.provider || plan.default.providerId)) || undefined
  const configuredModel = plan.model || plan.modelId || (plan.default && (plan.default.model || plan.default.modelId)) || undefined
  const effectiveProvider = input.provider || configuredProvider
  const effectiveModel = input.model || configuredModel
  const personaPrefix = chosenConfig.rolePrompt ? ('【Bot 人格与角色】\n' + chosenConfig.rolePrompt + '\n\n') : ''
  // T44/隐私：brief 是给模型的交代/聊天正文，只用于本次启动参数，不写入调度审计/请求结果。
  // 为保留幂等比对能力，仅保存盐化后的摘要；完整规范化请求只在本次调用内存中计算 payloadHash。
  const auditRequest = { ...normalizedRequest }
  let briefAudit = null
  if (Object.prototype.hasOwnProperty.call(auditRequest, 'brief') && auditRequest.brief !== undefined) {
    briefAudit = { redacted: true, digest: sha256(JSON.stringify(auditRequest.brief ?? null)) }
    auditRequest.brief = briefAudit
  }
  // T14：自动 intent 必须携带足够完整的派单事实，而不是只记 action/workItemId/有限 scope 摘要。
  // 明文 brief 仍只给模型；intent 内只记脱敏摘要。intentId/intentRevision 是绑定选择，不是派单内容，不进快照。
  const intentRequest = (() => {
    const { intentId: _intentId, intentRevision: _intentRevision, brief: _brief, ...rest } = normalizedRequest
    const next = { ...rest }
    if (Object.prototype.hasOwnProperty.call(normalizedRequest, 'brief')) next.brief = briefAudit
    return normalizeDispatchPayload(next)
  })()
  const intentRequestDigest = sha256(JSON.stringify(intentRequest))
  const criteriaDigest = sha256(JSON.stringify(normalizeDispatchPayload({
    acceptance: normalizedRequest.acceptance ?? null,
    exitCriteria: normalizedRequest.exitCriteria ?? [],
    constraints: normalizedRequest.constraints ?? null,
  })))
  let projectCriteriaRevision
  try { projectCriteriaRevision = db.project()?.criteriaRevision } catch { projectCriteriaRevision = undefined }
  const intentCriteriaRevision = normalizedRequest.criteriaRevision !== undefined && normalizedRequest.criteriaRevision !== null
    ? String(normalizedRequest.criteriaRevision)
    : (projectCriteriaRevision !== undefined && projectCriteriaRevision !== null ? String(projectCriteriaRevision) : 'sha256:' + criteriaDigest)
  const intentDirectionId = (workspaceAdmission && workspaceAdmission.directionId) || input.directionId || workItem.id
  // 调用方显式给的 targetRef 是意图内容；未给时才回落到本次准入确认的分支/树标识，不能再把 chosenBot 冒充 ref。
  const intentTargetRef = input.targetRef !== undefined && input.targetRef !== null && input.targetRef !== ''
    ? input.targetRef
    : ((workspaceAdmission && (workspaceAdmission.branchRef || workspaceAdmission.worktreeId)) || null)
  const intentRequestedAction = input.action || ('dispatch:' + kind + ':' + workItem.id)
  const intentScope = {
    source: 'unified-dispatch', taskType, risk, kind, role, deliveryUnitId: unit.id,
    criteriaDigest, requestDigest: intentRequestDigest, boundRequest: intentRequest,
  }
  const initialResult = {
    taskType, risk, kind, role, domain: input.domain || null, goal: input.goal || undefined,
    provider: effectiveProvider || null, model: effectiveModel || null, configVersion: chosenConfig.configVersion, personaApplied: Boolean(personaPrefix),
    grantedPaths: input.grantedPaths || [], dependencies: input.dependencies || [], exitCriteria: input.exitCriteria || [],
    constraints: input.constraints || null, prefer: input.prefer || null, paths: input.paths || null, tools: input.tools || null,
    action: input.action || null, brief: briefAudit, acceptance: input.acceptance || null,
    authority, normalizedRequest: auditRequest, source,
    workspaceId: workspaceAdmission ? workspaceAdmission.id : null, readonlyResearch,
    workspace: workspaceAdmission ? { id: workspaceAdmission.id, canonicalRoot: workspaceAdmission.canonicalRoot, repoId: workspaceAdmission.repoId, worktreeId: workspaceAdmission.worktreeId, branchRef: workspaceAdmission.branchRef || null, baselineSha: workspaceAdmission.baselineSha, mode: workspaceAdmission.mode, detached: Boolean(workspaceAdmission.detached) } : null,
    payloadVersion: 2,
    // 只在调用方显式给出 retryOf 时写入；失败时 initialResult 原样保留（markFailure 只改状态/错误列）。
    retryOf: retryOf || undefined,
    winnerReason: chosen.reason, candidates: selection.candidates.map((row) => ({ botId: row.botId, score: row.score, reason: row.reason })),
    alternatives: selection.alternatives,
  }
  // I7：首轮身份/记忆必须在调用宿主前已经是持久会话事实；不是等启动确认后才写 botId。
  const runContext = {
    ...(workspaceAdmission ? { workspaceId: workspaceAdmission.id, workspace: { id: workspaceAdmission.id, canonicalRoot: workspaceAdmission.canonicalRoot, repoId: workspaceAdmission.repoId, worktreeId: workspaceAdmission.worktreeId, branchRef: workspaceAdmission.branchRef, baselineSha: workspaceAdmission.baselineSha, mode: workspaceAdmission.mode, owner: workspaceAdmission.owner || null, epoch: workspaceAdmission.lease && workspaceAdmission.lease.epoch || null } } : { readonlyResearch }),
    botId: chosen.botId, botRole: 'run', unifiedRequestId: requestId, unifiedRequestKey: requestKey,
    assignmentId, runId, assignmentKind: kind, configVersion: chosenConfig.configVersion,
    provider: effectiveProvider || undefined, model: effectiveModel || undefined,
    reasoningEffort: input.reasoningEffort || plan.reasoningEffort || undefined,
    standingLimits: chosenConfig.limits || undefined,
    // I7：本轮启动时冻结的配置快照（不含密钥；旧 Run 不受后续编辑影响）。
    configSnapshot: {
      configVersion: chosenConfig.configVersion, modelPlan: chosenConfig.modelPlan || {},
      rolePrompt: chosenConfig.rolePrompt || '', personaApplied: Boolean(personaPrefix),
      capabilities: chosenConfig.capabilities || [], globalPolicy: chosenConfig.globalPolicy || {},
    },
  }
  // T27：共享容量准入必须先于派单意图/宿主调用；未配置容量账本时返回 null（灰度兼容），配置但不满足则拒绝且无副作用。
  let capacityReservation = null
  try {
    capacityReservation = reserveDispatchCapacity(db, {
      ...options, requestKey, runId, direction: workspaceAdmission ? workspaceAdmission.directionId : workItem.id,
      ownerRef: chosen.botId, requestDigest: payloadHash,
      estimateTokens: input.estimateTokens, estimateCost: input.estimateCost,
    })
  } catch (error) {
    if (workspaceAdmission && workspaceAdmission.mode === 'read-write' && workspaceAdmission.owner) {
      try { releaseWorkspace(db, workspaceAdmission.id, { owner: workspaceAdmission.owner, epoch: workspaceAdmission.lease.epoch }) } catch { /* 保守留锁 */ }
    }
    if (error && error.code) throw domainError(error.code, error.message, error.details || {})
    throw domainError('CAPACITY_UNAVAILABLE', String(error && error.message || error))
  }
  if (capacityReservation) {
    try { capacityReservation = beginDispatchCapacity(capacityReservation, 'att-' + requestId) || capacityReservation } catch (error) {
      try { abandonDispatchCapacity(capacityReservation, 'capacity-begin-failed') } catch { /* 保留原错误 */ }
      if (workspaceAdmission && workspaceAdmission.mode === 'read-write' && workspaceAdmission.owner) {
        try { releaseWorkspace(db, workspaceAdmission.id, { owner: workspaceAdmission.owner, epoch: workspaceAdmission.lease.epoch }) } catch { /* 保守留锁 */ }
      }
      throw domainError(error && error.code || 'CAPACITY_UNAVAILABLE', '共享容量无法开始尝试：' + String(error && error.message || error), error && error.details || {})
    }
  }
  if (capacityReservation) {
    initialResult.capacity = { requestId: capacityReservation.requestId, ownerEpoch: capacityReservation.ownerEpoch, attemptId: capacityReservation.attemptId || null, pools: capacityReservation.pools }
    runContext.capacityRequestId = capacityReservation.requestId
    runContext.capacityOwnerEpoch = capacityReservation.ownerEpoch
    runContext.capacityAttemptId = capacityReservation.attemptId || null
  }
  let intentBinding = null
  try {
    db.tx(() => {
      // I6：在写意图的同一 IMMEDIATE 事务内做原子预占与独立性/并行策略检查，先于任何宿主调用。
      assertReservable(db, { workItemId: workItem.id, deliveryUnitId: unit.id, chosenBotId: chosen.botId, kind })
      // T14：每条新派单必须绑定一条不可变 intent revision；自动 v1 与显式绑定都必须覆盖派单事实，
      // 不能只核对工作项和 revision 后把同工作项下不同的 action/标准/约束/路径说成同一个意图。
      const hasIntentRef = input.intentId !== undefined || input.intentRevision !== undefined
      if (hasIntentRef) {
        if (typeof input.intentId !== 'string' || !input.intentId.trim() || input.intentRevision === undefined || input.intentRevision === null) {
          throw domainError(CODES.INVALID, '显式意图绑定必须同时提供 intentId 与 intentRevision', { intentId: input.intentId ?? null, intentRevision: input.intentRevision ?? null })
        }
        const doc = getIntent(db, input.intentId.trim())
        if (!doc) throw domainError(CODES.NOT_FOUND, '要绑定的意图不存在：' + input.intentId, { intentId: input.intentId })
        if (doc.workItemId !== workItem.id) throw domainError('INTENT_SCOPE_MISMATCH', '意图绑定的工作项与本次派单不一致，不能借用别的工作项意图', { intentId: doc.intentId, intentWorkItemId: doc.workItemId, workItemId: workItem.id })
        if (Number(input.intentRevision) !== Number(doc.currentRevision)) throw domainError('INTENT_REVISION_CONFLICT', '意图已变化：必须先复核/替换并显式绑定当前 revision，旧版批准不能静默复用', { intentId: doc.intentId, expectedRevision: Number(input.intentRevision), currentRevision: doc.currentRevision })
        assertIntentRunnable(db, doc.intentId, Number(input.intentRevision))
        const rev = doc.revisions.find((row) => row.revision === Number(doc.currentRevision))
        const same = (a, b) => JSON.stringify(normalizeDispatchPayload(a ?? null)) === JSON.stringify(normalizeDispatchPayload(b ?? null))
        const mismatched = []
        if (!same(rev.directionId, intentDirectionId)) mismatched.push('directionId')
        if (!same(rev.requestedAction, intentRequestedAction)) mismatched.push('requestedAction')
        if (!same(rev.targetRef, intentTargetRef)) mismatched.push('targetRef')
        if (!same(rev.criteriaRevision === undefined || rev.criteriaRevision === null ? null : String(rev.criteriaRevision), intentCriteriaRevision)) mismatched.push('criteriaRevision')
        if (!same(rev.scope && rev.scope.criteriaDigest, criteriaDigest)) mismatched.push('scope.criteriaDigest')
        if (!same(rev.scope && rev.scope.requestDigest, intentRequestDigest)) mismatched.push('scope.requestDigest')
        let storedRequestDigest = null
        try { storedRequestDigest = rev.scope && rev.scope.boundRequest ? sha256(JSON.stringify(normalizeDispatchPayload(rev.scope.boundRequest))) : null } catch { storedRequestDigest = null }
        if (storedRequestDigest !== intentRequestDigest) mismatched.push('scope.boundRequest')
        if (mismatched.length > 0) {
          throw domainError('INTENT_SCOPE_MISMATCH', '显式意图的版本/内容与本次派单不一致，不能借用同工作项的另一份意图：' + mismatched.join(','), {
            intentId: doc.intentId, revision: doc.currentRevision, mismatchedFields: [...new Set(mismatched)], requestDigest: intentRequestDigest,
          })
        }
        intentBinding = { intentId: doc.intentId, revision: doc.currentRevision, criteriaRevision: doc.criteriaRevision ?? null, requestDigest: intentRequestDigest }
      } else {
        const doc = addIntent(db, {
          projectId: db.projectId, workItemId: workItem.id, directionId: intentDirectionId,
          requestedAction: intentRequestedAction, targetRef: intentTargetRef,
          criteriaRevision: intentCriteriaRevision, scope: intentScope,
          botId: chosen.botId, dshSessionId: actor.dshSessionId || null, appointmentGeneration: authority.appointmentGeneration,
          source: 'unified-dispatch', idempotencyKey: 'dispatch-intent:' + requestId,
        })
        intentBinding = { intentId: doc.intentId, revision: doc.currentRevision, criteriaRevision: doc.criteriaRevision ?? null, requestDigest: intentRequestDigest }
      }
      initialResult.intent = intentBinding
      runContext.intentId = intentBinding.intentId
      runContext.intentRevision = intentBinding.revision
      db.db.prepare("INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,target_bot_id,work_item_id,delivery_unit_id,status,chosen_bot_id,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,'pending_host',?,?,?,?)")
        .run(requestId, db.projectId, requestKey, payloadHash, selection.mode, input.targetBotId || null, workItem.id, unit.id, chosen.botId, JSON.stringify(initialResult), at, at)
      db.appendEvent({
        kind: 'dispatch/requested', subjectType: 'work_item', subjectId: workItem.id,
        payload: { requestId, requestKey, mode: selection.mode, targetBotId: input.targetBotId || undefined, chosenBotId: chosen.botId, winnerReason: chosen.reason, payloadHash, source: initialResult.source, retryOf: retryOf || undefined },
      })
    })
  } catch (error) {
    if (capacityReservation) { try { abandonDispatchCapacity(capacityReservation, 'dispatch-intent-write-failed') } catch { /* 保留原错误 */ } }
    if (workspaceAdmission && workspaceAdmission.mode === 'read-write' && workspaceAdmission.owner) {
      try { releaseWorkspace(db, workspaceAdmission.id, { owner: workspaceAdmission.owner, epoch: workspaceAdmission.lease.epoch }) } catch { /* 保留原错误；租约保守留锁 */ }
    }
    if (error && /bot_dispatch_requests/.test(String(error.message || '')) && /UNIQUE|constraint/i.test(String(error.message || ''))) {
      throw domainError(CODES.CONFLICT, '该工作项已有未决派单或其他请求键正在抢占；不会重复启动', { code: 'WORK_ITEM_ALREADY_ASSIGNED', workItemId: workItem.id, cause: String(error.message) })
    }
    throw error
  }
  inflightStarts.set(inflightKey(db, requestKey), requestId)
  let request = getDispatchRequest(db, requestKey)
  let slice
  try { slice = ensureExecutionSlice(db, plane.repos, workItem) } catch (error) { if (capacityReservation) { try { abandonDispatchCapacity(capacityReservation, 'execution-slice-failed') } catch { /* */ } } inflightStarts.delete(inflightKey(db, requestKey)); markFailure(db, request, error); throw error }
  try {
    db.tx(() => {
      const info = db.db.prepare("UPDATE bot_dispatch_requests SET status='starting_host', updated_at=? WHERE id=? AND status='pending_host'").run(nowIso(), requestId)
      if (Number(info.changes) !== 1) throw domainError(CODES.CONFLICT, '派单预占状态已变化，不能启动宿主', { requestId })
      db.appendEvent({ kind: 'dispatch/host-starting', subjectType: 'work_item', subjectId: workItem.id, payload: { requestId, botId: chosen.botId, role, sliceId: slice.id } })
    })
  } catch (error) { if (capacityReservation) { try { abandonDispatchCapacity(capacityReservation, 'host-starting-write-failed') } catch { /* */ } } inflightStarts.delete(inflightKey(db, requestKey)); markFailure(db, request, error); throw error }
  request = getDispatchRequest(db, requestKey)
  // 启动前再次核对任职：等待/选区期间换任，旧会话命令不能继续发出。
  try {
    assertCurrentAuthority(db, authority)
    // 读取意图与派单之间的最后写前复核：取消、暂停待复核、依赖锁版本漂移或新 revision 都不得继续启动旧动作。
    assertIntentRunnable(db, intentBinding.intentId, intentBinding.revision)
    if (Number(getIntent(db, intentBinding.intentId).currentRevision) !== Number(intentBinding.revision)) throw domainError('INTENT_REVISION_CONFLICT', '派单绑定的意图 revision 已变化，停止启动旧动作', { intentId: intentBinding.intentId, boundRevision: intentBinding.revision })
  } catch (error) { if (capacityReservation) { try { abandonDispatchCapacity(capacityReservation, 'authority-or-intent-changed-before-host') } catch { /* */ } } inflightStarts.delete(inflightKey(db, requestKey)); markFailure(db, request, error); throw error }
  let spawned
  let spawnAttempted = false
  try {
    spawnAttempted = true
    if (kind === 'qa') {
      spawned = await orchestration.spawnQaSession(ctx, deps, {
        actor, slice, action: input.action || ('验收 ' + workItem.title),
        brief: personaPrefix + (input.brief || ('独立验收工作项「' + workItem.title + '」：' + workItem.id)),
        provider: effectiveProvider, model: effectiveModel, signal, parentAgent, runKey: 'unified:' + requestId, runContext,
        workspaceId: workspaceAdmission ? workspaceAdmission.id : undefined,
      })
    } else {
      spawned = await orchestration.spawnTaskSession(ctx, deps, {
        actor, role, slice, task: target.task || null, action: input.action || ('执行 ' + workItem.title),
        brief: personaPrefix + (input.brief || ('执行工作项「' + workItem.title + '」：' + workItem.id)), acceptance: input.acceptance,
        provider: effectiveProvider, model: effectiveModel, reasoningEffort: input.reasoningEffort || plan.reasoningEffort,
        signal, parentAgent, runKey: 'unified:' + requestId, runContext,
        workspaceId: workspaceAdmission ? workspaceAdmission.id : undefined,
        // ADR-0013/T32：仅显式启用（调用参数优先，其次项目配置 execution.restrictedWrite=1）时选受限工具面；
        // 默认保持原 project-task，避免历史项目无迁移地切换工具能力。真实工具面仍需宿主投影核实。
        restrictedWrite: restrictedRequested,
      })
    }
  } catch (error) {
    inflightStarts.delete(inflightKey(db, requestKey))
    markFailure(db, request, error)
    // 只有宿主明确未开始（预校验失败）才释放本次刚获得的锁；回执不明/已接受启动一律保留给停写对账。
    if (error && error.details && error.details.preHostStart === true && workspaceAdmission && workspaceAdmission.mode === 'read-write' && workspaceAdmission.owner) {
      try { releaseWorkspace(db, workspaceAdmission.id, { owner: workspaceAdmission.owner, epoch: workspaceAdmission.lease.epoch }) } catch { /* 保守留锁 */ }
    }
    // 只有宿主明确未启动才释放容量；回执不明/已接受启动则保留 attempt 占用等待对账，不能按失败归还。
    if (error && error.details && error.details.preHostStart === true && capacityReservation) {
      try { abandonDispatchCapacity(capacityReservation, 'host-preflight-failed') } catch { /* 原错误优先 */ }
    }
    throw error
  }
  // 宿主 startActivation 已明确返回：先持久化确认证据，再回填 Assignment/Run。网络/进程失败于 await 期间只会留下 starting_host + 预建会话，不会伪成功。
  try { markHostConfirmed(db, request, spawned.session) } catch (error) { inflightStarts.delete(inflightKey(db, requestKey)); throw error }
  request = getDispatchRequest(db, requestKey)
  try {
    return Object.assign(finalizeFromSession(db, request, store.getSession(db, spawned.session.id)), { spawned })
  } catch (error) {
    db.appendEvent({ kind: 'dispatch/bind-pending', subjectType: 'work_item', subjectId: workItem.id, payload: { requestId, errorCode: error.code || 'BIND_FAILED', message: String(error.message || error) } })
    throw error
  } finally { inflightStarts.delete(inflightKey(db, requestKey)) }
}

/** 宿主适配器：HTTP 面板没有工具 exec.agent，从在任 PM 主会话取 live parent Agent。 */
export function registerUnifiedDispatchHost(starterOrNull) { hostStarter = typeof starterOrNull === 'function' ? starterOrNull : null }

export async function dispatchFromControlApi(db, input) {
  if (schedulerMode(db) !== 'unified') {
    // 旧项目旧路径：仍由既有 control-plane 同步接口处理，不在此偷偷双派。
    return { delegated: 'legacy' }
  }
  if (typeof hostStarter !== 'function') throw domainError('HOST_UNAVAILABLE', '统一派单宿主适配器未注册，未写意图、未启动会话')
  try {
    const result = await hostStarter(db, input || {})
    return { delegated: 'unified', result }
  } catch (error) {
    if (error && error.code) throw error
    throw domainError('DISPATCH_FAILED', String(error && error.message ? error.message : error))
  }
}

export function buildPanelDispatchInput(body, requestKey) {
  const task = body || {}
  return {
    source: 'panel', requestKey: requestKey || task.requestKey || newId('panel-req'), retryOf: task.retryOf,
    mode: task.mode || 'auto', targetBotId: task.targetBotId,
    workItemId: task.workItemId, deliveryUnitId: task.deliveryUnitId,
    risk: task.risk || 'standard', taskType: task.taskType, domain: task.domain,
    brief: task.brief || task.prompt || undefined, action: task.action, acceptance: task.acceptance,
    provider: task.provider, model: task.model, reasoningEffort: task.reasoningEffort,
    prefer: Array.isArray(task.prefer) ? task.prefer : undefined,
  }
}

export { MODES }
