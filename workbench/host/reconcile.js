// 收尾对账（F12 / A5）：把「该写的都写了吗」变成可复核的清单。
//
// 为什么放在插件而不是项目：三条判据（导出漂移 / 证据缺失 / 交付链滞留）都是**过程状态**，
// 换任何项目都成立；它们的算法（什么算漂移、什么算缺失）由项目细化，插件只给最小可判定集。
//
// 边界：只读。不改库、不写文件、不跑 git。
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { requireProjectId } from './db.js'
import { sha256 } from './util.js'

function rows(db, sql, ...args) {
  try { return db.db.prepare(sql).all(...args) } catch (error) { return [] }
}

/**
 * @param {object} db ProjectDb
 * @param {{root?:string, staleDeliveryDays?:number}} [options]
 * @returns {{ok:boolean, findings:Array<object>, counts:object, checkedAt:string}}
 */
export function reconcile(db, options = {}) {
  const projectId = requireProjectId(db)
  const root = options.root || db.root
  const staleDays = Number.isFinite(Number(options.staleDeliveryDays)) ? Number(options.staleDeliveryDays) : 7
  const findings = []

  // ① 导出漂移：exports 行说「我写过这个 hash」，磁盘上的文件却不一致或不见了。
  const exports = rows(db, 'SELECT id, path, content_hash, exported_at FROM exports WHERE project_id = ? AND status = ?', projectId, 'ok')
  let missing = 0
  let drifted = 0
  for (const row of exports) {
    if (!row.path) continue
    const absolute = resolve(root || '.', row.path)
    if (!existsSync(absolute)) { missing += 1; findings.push({ code: 'EXPORT_FILE_MISSING', severity: 'warn', subject: row.path, message: 'exports 里有记录，但文件不存在（重生成或人工删了）' }); continue }
    if (!row.content_hash) continue
    try {
      const actual = sha256(readFileSync(absolute, 'utf8'))
      if (actual !== row.content_hash) {
        drifted += 1
        findings.push({ code: 'EXPORT_DRIFT', severity: 'warn', subject: row.path, message: '导出文件内容与记录 hash 不一致（被手改，或导出物过期）', detail: { expected: row.content_hash, actual: actual } })
      }
    } catch (error) { /* 读不出来不算漂移，交给 missing 那类 */ }
  }

  // ② 证据缺失：verified 切片却没有任何证据 —— 验收结论没有可复核的落点。
  const verifiedWithoutEvidence = rows(db, `SELECT s.id, s.key, s.title FROM slices s
    WHERE s.project_id = ? AND s.status = 'verified'
    AND NOT EXISTS (SELECT 1 FROM evidence e WHERE e.project_id = s.project_id AND e.slice_id = s.id)`, projectId)
  for (const row of verifiedWithoutEvidence) findings.push({ code: 'EVIDENCE_MISSING', severity: 'warn', subject: row.key || row.id, message: '切片已 verified 但没有任何证据（凭什么说它过了？）' })

  // ③ 孤儿证据：指向不存在的切片（多半是切片被归档/删除后的残留）。
  const orphanEvidence = rows(db, `SELECT e.id, e.slice_id FROM evidence e
    WHERE e.project_id = ? AND e.slice_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM slices s WHERE s.id = e.slice_id)`, projectId)
  for (const row of orphanEvidence) findings.push({ code: 'EVIDENCE_ORPHAN', severity: 'info', subject: row.id, message: '证据指向的切片不存在' })

  // ④ 交付链滞留：open 太久的交付链 —— 重复收尾 / 分支滞留的早期信号。
  const staleDeliveries = rows(db, `SELECT id, slice_id, branch, pr_ref, opened_at FROM deliveries
    WHERE project_id = ? AND state = 'open'`, projectId)
    .filter(function (row) { return Date.parse(row.opened_at || '') < Date.now() - staleDays * 24 * 60 * 60 * 1000 })
  for (const row of staleDeliveries) findings.push({ code: 'DELIVERY_STALE', severity: 'warn', subject: row.slice_id, message: '交付链已 open 超过 ' + staleDays + ' 天：合并它或显式失败，别让它一直挂着', detail: { branch: row.branch, prRef: row.pr_ref, openedAt: row.opened_at } })

  // ⑤ 未验收积压（纯统计，不点名）。
  const backlog = rows(db, "SELECT status, COUNT(*) AS n FROM slices WHERE project_id = ? AND status IN ('review','blocked','open') GROUP BY status", projectId)
  const backlogCounts = {}
  for (const row of backlog) backlogCounts[row.status] = Number(row.n)

  const errorFindings = findings.filter(function (item) { return item.severity === 'error' }).length
  return {
    ok: errorFindings === 0,
    checkedAt: new Date().toISOString(),
    findings: findings,
    counts: {
      exportsChecked: exports.length,
      exportMissing: missing,
      exportDrifted: drifted,
      verifiedWithoutEvidence: verifiedWithoutEvidence.length,
      orphanEvidence: orphanEvidence.length,
      staleDeliveries: staleDeliveries.length,
      backlog: backlogCounts,
    },
  }
}
