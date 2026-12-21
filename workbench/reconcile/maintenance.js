// workbench/reconcile/maintenance.js
// ADR-0009 §10 / v2 评审点 15：低风险自动修复的确定性执行器（白名单内：重建 FTS、重生成投影）。
// 不是状态修改器：不改验收结论/范围/提案/发布，只重建派生数据（可重复执行）。

import { domainError, CODES } from '../domain/errors.js'
import { createMemoryStore } from '../memory/store.js'
import { createRepositories } from '../storage/repositories.js'
import { buildControlProjection } from '../storage/projections.js'

export const MAINTENANCE_KINDS = Object.freeze(['rebuild-fts', 'regenerate-projections'])

/**
 * 执行一项维护型自动修复。
 * @param {string} kind 'rebuild-fts' | 'regenerate-projections'
 * @param {ProjectDb} db
 */
export function runMaintenance(kind, db) {
  if (!db || !db.db || !db.projectId) throw domainError(CODES.INVALID, 'runMaintenance 需要已初始化的 ProjectDb')
  if (!MAINTENANCE_KINDS.includes(kind)) throw domainError(CODES.INVALID, '未知维护修复类型：' + kind)
  if (kind === 'rebuild-fts') {
    const store = createMemoryStore(db)
    const result = store.rebuildFts()
    return { kind, ok: true, indexed: result.indexed }
  }
  // regenerate-projections：从权威表重建只读投影（不写权威状态）
  const repos = createRepositories(db)
  const projection = buildControlProjection({
    goals: [],
    units: repos.deliveryUnits.list(),
    runs: repos.assignments.listRuns(),
    proposals: [],
    anomalies: repos.anomalies.list('open'),
  })
  return { kind, ok: true, projection }
}
