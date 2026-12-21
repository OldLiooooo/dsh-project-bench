// workbench/application/intent-service.js
// ADR-0015 §1/§4（T14）：显式意图账本。新增/替换/取消都生成不可变 revision；
// 依赖锁定到上游具体 revision，拒绝环与不明项目；上游变化只暂停受影响下游。
// 人の历史决定保留；旧 PM 会话未发出的命令不能由新 PM 继承（authority 由任职代次+会话边界核对）。

import { domainError, CODES } from '../domain/errors.js'
import { newId, nowIso, parseJson } from '../host/util.js'

const STORE_KEY = 'intent.store.v1'
const ACTIONS = Object.freeze(['add', 'replace', 'cancel'])

function err(code, message, details) { return domainError(code, message, details) }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }
function text(v) { return typeof v === 'string' ? v.trim() : '' }
function required(v, field) {
  if (typeof v !== 'string' || !v.trim()) throw err(CODES.INVALID, field + ' 必须是非空字符串')
  return v.trim()
}
function load(db) {
  const parsed = parseJson(db.getMeta(STORE_KEY), null)
  return parsed && typeof parsed === 'object' && parsed.intents && typeof parsed.intents === 'object' ? parsed : { version: 1, intents: {}, commands: {} }
}
function save(db, store) { db.setMeta(STORE_KEY, JSON.stringify(store)) }

function assertProject(db, projectId) {
  if (typeof projectId !== 'string' || !projectId.trim()) throw err('UNKNOWN_PROJECT', '意图必须显式提供 projectId；不从聊天上下文猜测项目', { projectId: projectId ?? null })
  if (projectId !== db.projectId) throw err('CROSS_PROJECT_INTENT', '意图项目与当前项目库不一致；不同项目绝不合并', { projectId, actualProjectId: db.projectId })
  let row
  try { row = db.db.prepare('SELECT id FROM projects WHERE id=?').get(projectId) } catch { row = undefined }
  if (!row) throw err('UNKNOWN_PROJECT', '不明项目：' + projectId, { projectId })
}

/** 当前在任 PM 的任职代次；无任职记录（纯库单测）返回 0。 */
export function currentAppointmentGeneration(db) {
  try {
    const row = db.db.prepare("SELECT * FROM project_appointments WHERE project_id=? AND role='PM' AND status='active' ORDER BY generation DESC LIMIT 1").get(db.projectId)
    return row ? { generation: Number(row.generation), botId: row.bot_id, appointedAt: row.appointed_at || undefined } : { generation: 0, botId: null }
  } catch { return { generation: 0, botId: null } }
}

/** 当前在任 PM 的 live 主会话（用于核对命令发起者是不是旧会话）。 */
export function currentPmMainContext(db) {
  const active = currentAppointmentGeneration(db)
  if (!active.botId) return { ...active, sessionId: null, dshSessionId: null }
  try {
    let binding
    try { binding = db.db.prepare("SELECT * FROM bot_main_bindings WHERE project_id=? AND bot_id=? AND status='active' ORDER BY generation DESC LIMIT 1").get(db.projectId, active.botId) } catch { binding = undefined }
    if (binding) return { ...active, sessionId: binding.session_id || null, dshSessionId: binding.dsh_session_id || null, bindingGeneration: Number(binding.generation) }
    const rows = db.db.prepare("SELECT * FROM sessions WHERE project_id=? AND kind='bot' AND status='active'").all(db.projectId)
    const main = rows.find((row) => { const c = parseJson(row.context_json, {}) || {}; return c.botId === active.botId && c.botRole === 'main' })
    if (main) return { ...active, sessionId: main.id, dshSessionId: main.dsh_session_id || null }
  } catch { /* 老库没有任职绑定表 */ }
  return { ...active, sessionId: null, dshSessionId: null }
}

/**
 * 命令发起时冻结授权来源（PM 任职代次 + 会话）。启动前再次调用 assertCurrentAuthority。
 * 新 PM 可复核未变化的工作；旧任职/旧会话的命令返回 DECISION_STALE。
 */
export function captureAuthority(db, actor = {}) {
  const active = currentPmMainContext(db)
  const generation = Number(actor.appointmentGeneration ?? active.generation ?? 0)
  const dshSessionId = actor.dshSessionId || actor.session?.dshSessionId || null
  return { projectId: db.projectId, appointmentGeneration: generation, botId: actor.botId || active.botId || null, dshSessionId, sessionId: actor.session?.id || actor.sessionId || null }
}

export function assertCurrentAuthority(db, authority, options = {}) {
  const active = currentPmMainContext(db)
  if (options.requireAppointment !== false && active.generation > 0) {
    if (!authority || Number(authority.appointmentGeneration) !== Number(active.generation)) {
      throw err('DECISION_STALE', 'PM 任职已轮换：旧任职的命令/批准不能自动继承，请由新 PM 复核后重新提交', {
        reason: 'APPOINTMENT_STALE', commandGeneration: authority?.appointmentGeneration ?? null, currentGeneration: active.generation,
      })
    }
    if (authority.botId && active.botId && authority.botId !== active.botId) {
      throw err('DECISION_STALE', '命令发起人不是在任 PM；旧 Bot 会话不继承发令权', { reason: 'APPOINTMENT_BOT_CHANGED', commandBotId: authority.botId, currentBotId: active.botId })
    }
    // 任职代次一致但会话不同样拒绝：新 PM 未绑定可用主会话时，也不能沿用旧 main 的会话凭证发令。
    if (authority.dshSessionId && authority.dshSessionId !== (active.dshSessionId || null)) {
      throw err('DECISION_STALE', '该命令不是当前在任 PM 的主会话发出（旧会话不继承发令权）；由新 PM 重新确认', { reason: 'PM_SESSION_CHANGED', commandDshSessionId: authority.dshSessionId, currentDshSessionId: active.dshSessionId || null })
    }
  }
  return true
}

function listDocs(store) { return Object.values(store.intents).map(clone) }

export function getIntent(db, intentId) {
  const store = load(db)
  return store.intents[String(intentId || '')] ? clone(store.intents[String(intentId)]) : undefined
}

export function listIntents(db, filter = {}) {
  return listDocs(load(db)).filter((doc) => (!filter.projectId || doc.projectId === filter.projectId)
    && (!filter.status || doc.status === filter.status) && (!filter.workItemId || doc.workItemId === filter.workItemId)
    && (filter.paused === undefined || Boolean(doc.paused) === Boolean(filter.paused))
    && (filter.directionId === undefined || doc.directionId === filter.directionId))
}

export function getIntentRevision(db, intentId, revision) {
  const doc = getIntent(db, intentId)
  if (!doc) return undefined
  const rev = revision === undefined || revision === null ? doc.currentRevision : Number(revision)
  return doc.revisions.find((r) => r.revision === rev) ? clone(doc.revisions.find((r) => r.revision === rev)) : undefined
}

function normalizeScope(scope) {
  if (scope === undefined || scope === null) return null
  return clone(scope)
}

function normalizeDependencies(store, ownerId, raw, { selfRevision } = {}) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw err(CODES.INVALID, 'dependencies 必须是 [{ intentId, revision? }]')
  const seen = new Set()
  const deps = []
  for (const item of raw) {
    const depId = typeof item === 'string' ? item : text(item && (item.intentId || item.id))
    if (!depId) throw err(CODES.INVALID, '依赖项缺少 intentId')
    if (depId === ownerId) throw err('DEPENDENCY_CYCLE', '意图不能依赖自己', { intentId: ownerId, cycle: [ownerId, depId] })
    if (seen.has(depId)) throw err(CODES.INVALID, '重复依赖同一意图：' + depId)
    seen.add(depId)
    const target = store.intents[depId]
    if (!target) throw err(CODES.NOT_FOUND, '依赖的意图不存在：' + depId, { dependencyId: depId })
    const revNo = typeof item === 'object' && item.revision !== undefined && item.revision !== null ? Number(item.revision) : target.currentRevision
    if (!Number.isInteger(revNo) || revNo < 1) throw err(CODES.INVALID, '依赖 revision 必须是正整数', { dependencyId: depId, revision: item.revision })
    const targetRev = target.revisions.find((r) => r.revision === revNo)
    if (!targetRev) throw err(CODES.NOT_FOUND, '依赖的上游版本不存在：' + depId + '@' + revNo, { dependencyId: depId, revision: revNo })
    if (targetRev.action === 'cancel' || target.status === 'cancelled') throw err('UPSTREAM_CANCELLED', '不能锁定到一个已取消的上游版本：' + depId + '@' + revNo, { dependencyId: depId, revision: revNo })
    deps.push({ intentId: depId, revision: revNo })
  }
  return deps.sort((a, b) => a.intentId.localeCompare(b.intentId))
}

/** 全图 DFS：节点是其当前 revision 的 dependencies；检测到环返回具体路径。 */
function detectCycle(store, proposed) {
  const graph = {}
  for (const [id, doc] of Object.entries(store.intents)) {
    const active = doc.status !== 'cancelled'
    if (active) graph[id] = (doc.dependencies || []).map((d) => d.intentId)
  }
  for (const [id, deps] of Object.entries(proposed || {})) graph[id] = deps.map((d) => d.intentId)
  const state = new Map()
  const stack = []
  const visit = (id) => {
    if (state.get(id) === 1) { const at = stack.indexOf(id); return [...stack.slice(at), id] }
    if (state.get(id) === 2) return null
    state.set(id, 1); stack.push(id)
    for (const next of graph[id] || []) { const cycle = visit(next); if (cycle) return cycle }
    stack.pop(); state.set(id, 2); return null
  }
  for (const id of Object.keys(graph)) { const cycle = visit(id); if (cycle) return cycle }
  return null
}

function directDependents(store, targetId) {
  return Object.values(store.intents).filter((doc) => doc.status !== 'cancelled' && (doc.dependencies || []).some((dep) => dep.intentId === targetId)).map((doc) => doc.intentId)
}

/** 传递闭包：所有受该意图变化影响的下游（不含自身）。 */
export function getAffectedDownstream(db, intentId) {
  const store = load(db)
  if (!store.intents[intentId]) return []
  const seen = new Set(); const queue = [...directDependents(store, intentId)]
  while (queue.length > 0) {
    const id = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    for (const next of directDependents(store, id)) if (!seen.has(next)) queue.push(next)
  }
  return [...seen]
}

function appendRevision(doc, revision, at) { doc.revisions.push(revision); doc.currentRevision = revision.revision; doc.updatedAt = at; if (revision.action === 'cancel') doc.status = 'cancelled'; else doc.status = 'active' }

function applyImpact(store, sourceId, sourceRevision, action, at) {
  const affected = []
  const queue = directDependents(store, sourceId).map((id) => ({ id, via: sourceId }))
  const seen = new Set()
  while (queue.length > 0) {
    const { id, via } = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    const doc = store.intents[id]
    const reason = action === 'cancel' ? 'UPSTREAM_CANCELLED' : 'UPSTREAM_CHANGED'
    doc.paused = true
    doc.pauseReasons = [...new Set([...(doc.pauseReasons || []), reason])]
    const prior = (doc.affectedBy || []).filter((x) => !(x.intentId === sourceId && x.toRevision === sourceRevision))
    prior.push({ intentId: sourceId, via, fromRevision: sourceRevision - 1, toRevision: sourceRevision, change: action, reason, recordedAt: at, requiredReview: true })
    doc.affectedBy = prior
    doc.updatedAt = at
    affected.push({ intentId: id, via, reason, revision: doc.currentRevision })
    for (const next of directDependents(store, id)) queue.push({ id: next, via: id })
  }
  return affected
}

function recordEvent(db, kind, doc, payload) {
  db.appendEvent({ kind, subjectType: 'intent', subjectId: doc.intentId, payload: { intentId: doc.intentId, projectId: doc.projectId, workItemId: doc.workItemId, directionId: doc.directionId || null, revision: doc.currentRevision, ...payload } })
}

function newDocBase(db, input, at) {
  const intentId = input.intentId ? required(input.intentId, 'intentId') : newId('intent')
  return {
    intentId, projectId: db.projectId, workItemId: required(input.workItemId, 'workItemId'), directionId: input.directionId ?? null,
    scope: normalizeScope(input.scope), criteriaRevision: input.criteriaRevision ?? null, targetRef: input.targetRef ?? null,
    requestedAction: required(input.requestedAction, 'requestedAction'), dependencies: [], status: 'active', paused: false, pauseReasons: [], affectedBy: [],
    currentRevision: 0, revisions: [], createdAt: at, updatedAt: at,
  }
}

function revisionFields(doc) {
  return { workItemId: doc.workItemId, directionId: doc.directionId, scope: clone(doc.scope), criteriaRevision: doc.criteriaRevision, targetRef: doc.targetRef, requestedAction: doc.requestedAction, dependencies: clone(doc.dependencies) }
}

function authorityOf(db, input) {
  const active = currentAppointmentGeneration(db)
  return {
    appointmentGeneration: input.appointmentGeneration !== undefined ? Number(input.appointmentGeneration) : active.generation,
    botId: input.botId || active.botId || null, dshSessionId: input.dshSessionId || input.actorSessionId || null,
  }
}

/**
 * 追加意图：action=add 新建。返回意图文档（含 revision 历史）。
 * 同一 intentId 重复 add 不覆盖历史：必须 replace 或返回现有？默认冲突，幂等键相同才返回。
 */
export function addIntent(db, input = {}) {
  const projectId = input.projectId
  assertProject(db, projectId)
  return db.tx(() => {
    const store = load(db)
    const at = nowIso()
    const doc = newDocBase(db, input, at)
    if (store.intents[doc.intentId]) {
      const existing = store.intents[doc.intentId]
      if (input.idempotencyKey && existing.revisions[0] && existing.revisions[0].idempotencyKey === input.idempotencyKey) return clone(existing)
      throw err(CODES.CONFLICT, '意图已存在，不能用 add 覆盖历史；请用 replace 并给 expectedRevision', { intentId: doc.intentId, currentRevision: existing.currentRevision })
    }
    doc.dependencies = normalizeDependencies(store, doc.intentId, input.dependencies)
    const cycle = detectCycle(store, { [doc.intentId]: doc.dependencies })
    if (cycle) throw err('DEPENDENCY_CYCLE', '意图依赖形成环：' + cycle.join(' → '), { cycle, intentId: doc.intentId })
    const revision = { revision: 1, action: 'add', ...revisionFields(doc), recordedAt: at, ...authorityOf(db, input), idempotencyKey: input.idempotencyKey || null, source: input.source || null }
    appendRevision(doc, revision, at)
    store.intents[doc.intentId] = doc
    save(db, store)
    recordEvent(db, 'intent/added', doc, { action: 'add', appointmentGeneration: revision.appointmentGeneration, dependencies: revision.dependencies, affectedDownstream: [] })
    return clone(doc)
  })
}

function requireRevision(doc, input) {
  const expected = input.expectedRevision
  if (expected === undefined || expected === null) throw err(CODES.MISSING_PREREQUISITE, '替换/取消必须提供 expectedRevision，不能对未知版本静默覆盖', { intentId: doc.intentId, currentRevision: doc.currentRevision })
  if (!Number.isInteger(Number(expected)) || Number(expected) !== doc.currentRevision) {
    throw err(CODES.CONFLICT, '意图版本冲突：当前 revision=' + doc.currentRevision + '，请求 expectedRevision=' + String(expected), { code: 'INTENT_REVISION_CONFLICT', intentId: doc.intentId, currentRevision: doc.currentRevision, expectedRevision: expected })
  }
  return doc.currentRevision
}

export function replaceIntent(db, input = {}) {
  assertProject(db, input.projectId || db.projectId)
  if (input.projectId && input.projectId !== db.projectId) throw err('CROSS_PROJECT_INTENT', '不能跨项目替换意图')
  return db.tx(() => {
    const store = load(db)
    const intentId = required(input.intentId, 'intentId')
    const doc = store.intents[intentId]
    if (!doc) throw err(CODES.NOT_FOUND, '意图不存在：' + intentId, { intentId })
    if (doc.status === 'cancelled') throw err(CODES.CONFLICT, '已取消的意图不能替换；需新建意图', { intentId, currentRevision: doc.currentRevision })
    const baseRevision = requireRevision(doc, input)
    const at = nowIso()
    const next = clone(doc)
    // 仅显式提供才替换字段；不能把 undefined 当成清空。requestedAction/workItemId 不可为空。
    for (const key of ['workItemId', 'requestedAction']) if (input[key] !== undefined) next[key] = required(input[key], key)
    for (const key of ['directionId', 'criteriaRevision', 'targetRef']) if (input[key] !== undefined) next[key] = input[key]
    if (input.scope !== undefined) next.scope = normalizeScope(input.scope)
    next.dependencies = normalizeDependencies(store, intentId, input.dependencies !== undefined ? input.dependencies : next.dependencies)
    const cycle = detectCycle(store, { [intentId]: next.dependencies })
    if (cycle) throw err('DEPENDENCY_CYCLE', '替换后依赖形成环：' + cycle.join(' → '), { cycle, intentId })
    const revisionNo = doc.currentRevision + 1
    const revision = { revision: revisionNo, action: 'replace', replacesRevision: baseRevision, ...revisionFields(next), recordedAt: at, ...authorityOf(db, input), source: input.source || null }
    next.paused = false; next.pauseReasons = []; next.affectedBy = []
    appendRevision(next, revision, at)
    store.intents[intentId] = next
    const affected = applyImpact(store, intentId, revisionNo, 'replace', at)
    revision.affectedDownstream = affected
    save(db, store)
    recordEvent(db, 'intent/replaced', next, { action: 'replace', replacesRevision: baseRevision, changedFields: Object.keys(input).filter((k) => !['intentId', 'projectId', 'expectedRevision', 'appointmentGeneration', 'botId', 'dshSessionId', 'source'].includes(k)), dependencies: revision.dependencies, affectedDownstream: affected })
    for (const item of affected) {
      const d = store.intents[item.intentId]
      db.appendEvent({ kind: 'intent/affected', subjectType: 'intent', subjectId: item.intentId, payload: { intentId: item.intentId, projectId: doc.projectId, revision: d.currentRevision, upstreamIntentId: intentId, upstreamRevision: revisionNo, reason: item.reason, via: item.via, paused: true, requiredReview: true } })
    }
    return clone(next)
  })
}

export function cancelIntent(db, input = {}) {
  assertProject(db, input.projectId || db.projectId)
  return db.tx(() => {
    const store = load(db)
    const intentId = required(input.intentId, 'intentId')
    const doc = store.intents[intentId]
    if (!doc) throw err(CODES.NOT_FOUND, '意图不存在：' + intentId, { intentId })
    const baseRevision = requireRevision(doc, input)
    if (doc.status === 'cancelled') return clone(doc)
    const at = nowIso()
    const next = clone(doc)
    const revisionNo = doc.currentRevision + 1
    const revision = { revision: revisionNo, action: 'cancel', replacesRevision: baseRevision, ...revisionFields(next), reason: input.reason ? String(input.reason) : null, recordedAt: at, ...authorityOf(db, input), source: input.source || null }
    appendRevision(next, revision, at)
    next.paused = false; next.pauseReasons = []
    store.intents[intentId] = next
    const affected = applyImpact(store, intentId, revisionNo, 'cancel', at)
    revision.affectedDownstream = affected
    save(db, store)
    recordEvent(db, 'intent/cancelled', next, { action: 'cancel', replacesRevision: baseRevision, reason: revision.reason, dependencies: revision.dependencies, affectedDownstream: affected })
    for (const item of affected) {
      const d = store.intents[item.intentId]
      db.appendEvent({ kind: 'intent/affected', subjectType: 'intent', subjectId: item.intentId, payload: { intentId: item.intentId, projectId: doc.projectId, revision: d.currentRevision, upstreamIntentId: intentId, upstreamRevision: revisionNo, reason: item.reason, via: item.via, paused: true, requiredReview: true } })
    }
    return clone(next)
  })
}

/** 统一入口：显式 action=add|replace|cancel；不接受猜测或未声明动作。 */
export function recordIntent(db, input = {}) {
  const action = input.action
  if (!ACTIONS.includes(action)) throw err(CODES.INVALID, '意图动作必须是 add / replace / cancel（新增、替换、取消分离）', { action: action ?? null })
  if (action === 'add') return addIntent(db, input)
  if (action === 'replace') return replaceIntent(db, input)
  return cancelIntent(db, input)
}

/** 意图/版本是否可执行：已取消、暂停待复核、依赖版本不再是当前版本或上游已取消都拒绝。 */
export function assertIntentRunnable(db, intentId, revision) {
  const doc = getIntent(db, intentId)
  if (!doc) throw err(CODES.NOT_FOUND, '意图不存在：' + intentId)
  const rev = revision === undefined || revision === null ? doc.currentRevision : Number(revision)
  const row = doc.revisions.find((r) => r.revision === rev)
  if (!row || row.action === 'cancel' || doc.status === 'cancelled') throw err('INTENT_CANCELLED', '意图已取消，不能启动/继续动作', { intentId, revision: rev })
  if (doc.paused) throw err('INTENT_PAUSED', '意图因上游变更被暂停，需复核后才能执行', { intentId, revision: doc.currentRevision, pauseReasons: doc.pauseReasons || [], affectedBy: doc.affectedBy || [] })
  for (const dep of row.dependencies || []) {
    const upstream = getIntent(db, dep.intentId)
    if (!upstream || upstream.status === 'cancelled') throw err('INTENT_PAUSED', '依赖的上游已取消：' + dep.intentId, { intentId, dependency: dep })
    if (upstream.currentRevision !== dep.revision) throw err('INTENT_PAUSED', '依赖版本已变化：' + dep.intentId + ' 锁定 v' + dep.revision + '，当前 v' + upstream.currentRevision, { intentId, dependency: dep, currentDependencyRevision: upstream.currentRevision })
    if (upstream.paused) throw err('INTENT_PAUSED', '上游意图本身待复核：' + dep.intentId, { intentId, dependency: dep })
  }
  return { ok: true, intentId, revision: rev }
}

/**
 * 新 PM 复核受影响下游。仅清被复核意图的暂停，不自动恢复其他下游；可重新锁定上游当前版本。
 * 上游已取消时不能恢复；必须替换依赖或取消本意图。
 */
export function reviewIntent(db, input = {}) {
  assertProject(db, input.projectId || db.projectId)
  return db.tx(() => {
    const store = load(db)
    const intentId = required(input.intentId, 'intentId')
    const doc = store.intents[intentId]
    if (!doc) throw err(CODES.NOT_FOUND, '意图不存在：' + intentId)
    requireRevision(doc, input)
    if (doc.status === 'cancelled') return { ...clone(doc), reviewed: false, reason: 'already-cancelled' }
    if (!doc.paused) return { ...clone(doc), reviewed: false, reason: 'not-paused' }
    const at = nowIso()
    const next = clone(doc)
    if (input.decision === 'cancel') {
      const rev = { revision: doc.currentRevision + 1, action: 'cancel', replacesRevision: doc.currentRevision, ...revisionFields(next), reason: input.reason || '下游复核后取消', recordedAt: at, ...authorityOf(db, input), source: 'review' }
      next.paused = false; next.pauseReasons = []
      appendRevision(next, rev, at)
      store.intents[intentId] = next
      const affected = applyImpact(store, intentId, rev.revision, 'cancel', at); rev.affectedDownstream = affected
      save(db, store); recordEvent(db, 'intent/cancelled', next, { action: 'cancel', afterReview: true, affectedDownstream: affected })
      return clone(next)
    }
    // 默认 confirm：显式重新锁定（未给出则读取各上游当前 revision）；上游取消/依赖环拒绝。
    const rawDeps = input.dependencies !== undefined ? input.dependencies : doc.dependencies.map((dep) => ({ intentId: dep.intentId, revision: store.intents[dep.intentId]?.currentRevision }))
    next.dependencies = normalizeDependencies(store, intentId, rawDeps)
    const cycle = detectCycle(store, { [intentId]: next.dependencies })
    if (cycle) throw err('DEPENDENCY_CYCLE', '复核后依赖形成环：' + cycle.join(' → '), { cycle })
    const rev = { revision: doc.currentRevision + 1, action: 'replace', replacesRevision: doc.currentRevision, ...revisionFields(next), recordedAt: at, ...authorityOf(db, input), source: 'review', reviewOf: [...(doc.affectedBy || [])] }
    next.paused = false; next.pauseReasons = []; next.affectedBy = []; next.lastReviewedAt = at; next.lastReviewedBy = input.reviewedBy || input.botId || null
    appendRevision(next, rev, at)
    store.intents[intentId] = next
    const affected = applyImpact(store, intentId, rev.revision, 'replace', at); rev.affectedDownstream = affected
    save(db, store)
    recordEvent(db, 'intent/reviewed', next, { action: 'confirm', reviewedBy: next.lastReviewedBy, appointmentGeneration: rev.appointmentGeneration, dependenciesLocked: rev.dependencies, affectedDownstream: affected })
    return clone(next)
  })
}

export const resumeIntent = reviewIntent

/** 给派单/批准比较用的规范化内容（稳定键序由 JSON 字符串化决定）。 */
export function intentSnapshot(db, intentId) {
  const doc = getIntent(db, intentId)
  if (!doc) return null
  const rev = getIntentRevision(db, intentId, doc.currentRevision)
  return { intentId: doc.intentId, projectId: doc.projectId, revision: doc.currentRevision, workItemId: rev.workItemId, directionId: rev.directionId,
    scope: rev.scope, criteriaRevision: rev.criteriaRevision, dependencies: rev.dependencies, targetRef: rev.targetRef, requestedAction: rev.requestedAction,
    paused: doc.paused, status: doc.status, appointmentGeneration: rev.appointmentGeneration }
}

export function createIntentService(db) {
  return {
    add: (input) => addIntent(db, input), addIntent: (input) => addIntent(db, input),
    replace: (input) => replaceIntent(db, input), replaceIntent: (input) => replaceIntent(db, input),
    cancel: (input) => cancelIntent(db, input), cancelIntent: (input) => cancelIntent(db, input),
    record: (input) => recordIntent(db, input), recordIntent: (input) => recordIntent(db, input),
    get: (id) => getIntent(db, id), getIntent: (id) => getIntent(db, id), list: (filter) => listIntents(db, filter), listIntents: (filter) => listIntents(db, filter),
    getRevision: (id, rev) => getIntentRevision(db, id, rev), affectedDownstream: (id) => getAffectedDownstream(db, id),
    assertRunnable: (id, rev) => assertIntentRunnable(db, id, rev), review: (input) => reviewIntent(db, input), resume: (input) => reviewIntent(db, input),
    snapshot: (id) => intentSnapshot(db, id), captureAuthority: (actor) => captureAuthority(db, actor), assertAuthority: (authority, options) => assertCurrentAuthority(db, authority, options),
  }
}
