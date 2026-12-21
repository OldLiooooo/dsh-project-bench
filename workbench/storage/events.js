// workbench/storage/events.js
// ADR-0009 §5（Append-only Events）、§10（对账）、§14、§15
// 层：storage — 追加式事件读写（委托 ProjectDb，事件只追加不原地修改）。

import { fail, mapEvent } from '../host/db.js'

function requireDb(db) {
  if (!db || !db.db || !db.projectId) throw fail('INVALID', 'events 需要已初始化的 ProjectDb')
  return db
}

/** 追加事件（应在事务内调用）。 */
export function appendEvent(db, input) {
  return requireDb(db).appendEvent(input)
}

/** 按 kind/subject 查询事件（新→旧）。 */
export function queryEvents(db, options = {}) {
  return requireDb(db).listEvents(options)
}

/** 事件投影：按 subject 聚合最新一条（用于重建读模型）。 */
export function latestBySubject(db, subjectType, options = {}) {
  const events = queryEvents(db, { subjectType, limit: options.limit || 500, kinds: options.kinds })
  const latest = new Map()
  for (const e of events) { // listEvents 按 seq DESC
    const key = e.subjectId || ''
    if (!latest.has(key)) latest.set(key, e)
  }
  return latest
}

/** 投影消费游标（存 project_meta：`projection.cursor.<name>`），支持增量重放。 */
export function getProjectionCursor(db, name) {
  const value = requireDb(db).getMeta('projection.cursor.' + String(name))
  return value === undefined ? 0 : Number(value)
}

export function setProjectionCursor(db, name, seq) {
  requireDb(db).setMeta('projection.cursor.' + String(name), String(Number(seq) || 0))
  return Number(seq) || 0
}

/**
 * ADR-0018 T13/T43：按 projectId + traceId 只读回放事件（traceId 存于 correlation_id；也匹配 causation_id）。
 * 追踪键只用于关联，不作幂等键；本函数不写库、不触发任何外部动作。
 */
export function queryTrace(db, traceId, options = {}) {
  requireDb(db)
  const id = String(traceId || '')
  if (!id) return []
  const limit = Math.max(1, Math.min(Number(options.limit) || 500, 1000))
  return db.db.prepare(
    'SELECT * FROM events WHERE project_id = ? AND (correlation_id = ? OR causation_id = ?) ORDER BY seq ASC LIMIT ?'
  ).all(db.projectId, id, id, limit).map(mapEvent)
}

/** 按 seq 升序重放事件（从 afterSeq 之后，最多 limit 条）。 */
export function replayEvents(db, options = {}) {
  requireDb(db)
  const afterSeq = Number(options.afterSeq) || 0
  const limit = Math.max(1, Math.min(Number(options.limit) || 500, 500))
  const rows = db.db.prepare(
    'SELECT * FROM events WHERE project_id=? AND seq>? ORDER BY seq ASC LIMIT ?'
  ).all(db.projectId, afterSeq, limit)
  return rows.map(mapEvent)
}
