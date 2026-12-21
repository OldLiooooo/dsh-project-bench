// workbench/storage/migrations.js
// ADR-0009 §5（旧对象迁移不静默丢弃、可重跑并保留旧 ID 映射）、§14、§15
// 层：storage — 版本化迁移与备份约定的辅助接口。

import { SCHEMA_VERSION, verifyMigration } from '../host/schema.js'

/** 当前 schema 版本与自检（委托 host/schema.js 的权威实现）。 */
export function schemaState(db) {
  const check = verifyMigration(db.db || db)
  return { version: SCHEMA_VERSION, ok: check.ok, issues: check.issues }
}

/**
 * 旧 ID 映射：把旧对象（slice/task/session）映射到新对象（DeliveryUnit/WorkItem/Run）。
 * 内存实现；生产可持久化到 project_meta。迁移必须可重跑、保留映射，不静默丢弃。
 */
export function createIdMap() {
  const map = new Map()
  return {
    record(oldType, oldId, newType, newId) {
      map.set(oldType + ':' + oldId, { oldType, oldId, newType, newId })
      return map.get(oldType + ':' + oldId)
    },
    lookup(oldType, oldId) { return map.get(oldType + ':' + oldId) },
    all() { return [...map.values()] },
  }
}
