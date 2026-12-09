// 流程健康（F13 / D5）：把「这套治理到底省没省时间」变成可算的数。
//
// 为什么之前没有：process_health 一直是个未实现的规划项，于是「接管到底有没有收益」
// 只能靠体感。这里只出三类能直接从库里算出来的量（算不出的返回 null，不猜）：
//   - 验收吞吐：verified 切片的验收时刻分布；
//   - 重复收尾：同一切片 scope/finish 次数 > 1（重复收尾/返工的信号）；
//   - 判据覆盖率：带 exit_code 的证据占比（门禁新口径的直接指标）。
import { requireProjectId } from './db.js'

function scalar(db, sql, ...args) {
  try { const row = db.db.prepare(sql).get(...args); return row ? Number(Object.values(row)[0]) : 0 } catch (error) { return null }
}

export function processHealth(db, options = {}) {
  const projectId = requireProjectId(db)
  const windowDays = Number.isFinite(Number(options.windowDays)) ? Math.max(1, Number(options.windowDays)) : 14
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString()

  const slices = scalar(db, 'SELECT COUNT(*) FROM slices WHERE project_id = ?', projectId)
  const verified = scalar(db, "SELECT COUNT(*) FROM slices WHERE project_id = ? AND status = 'verified'", projectId)
  const verifiedInWindow = scalar(db, 'SELECT COUNT(*) FROM slices WHERE project_id = ? AND verified_at IS NOT NULL AND verified_at >= ?', projectId, since)

  const sessions = scalar(db, 'SELECT COUNT(*) FROM sessions WHERE project_id = ?', projectId)
  const failedSessions = scalar(db, "SELECT COUNT(*) FROM sessions WHERE project_id = ? AND status IN ('failed','interrupted')", projectId)
  const duplicateCloseouts = (function () {
    try {
      return db.db.prepare(`SELECT slice_id, COUNT(*) AS n FROM events
        WHERE project_id = ? AND kind = 'scope/finish' AND slice_id IS NOT NULL
        GROUP BY slice_id HAVING COUNT(*) > 1 ORDER BY n DESC LIMIT 20`).all(projectId)
        .map(function (row) { return { sliceId: row.slice_id, closeouts: Number(row.n) } })
    } catch (error) { return [] }
  })()
  const evidenceTotal = scalar(db, 'SELECT COUNT(*) FROM evidence WHERE project_id = ?', projectId)
  const evidenceWithExit = scalar(db, 'SELECT COUNT(*) FROM evidence WHERE project_id = ? AND exit_code IS NOT NULL', projectId)
  const deliveries = scalar(db, 'SELECT COUNT(*) FROM deliveries WHERE project_id = ?', projectId)
  const mergedDeliveries = scalar(db, "SELECT COUNT(*) FROM deliveries WHERE project_id = ? AND state = 'merged'", projectId)

  return {
    windowDays: windowDays,
    generatedAt: new Date().toISOString(),
    progress: {
      slices: slices,
      verified: verified,
      verifiedInWindow: verifiedInWindow,
      verifiedRate: slices && slices > 0 ? Math.round((verified / slices) * 1000) / 1000 : null,
    },
    sessions: {
      total: sessions,
      failedOrInterrupted: failedSessions,
      failureRate: sessions && sessions > 0 ? Math.round((failedSessions / sessions) * 1000) / 1000 : null,
    },
    governance: {
      duplicateCloseouts: duplicateCloseouts,
      duplicateCloseoutSlices: duplicateCloseouts.length,
    },
    evidence: {
      total: evidenceTotal,
      withExitCode: evidenceWithExit,
      exitCodeCoverage: evidenceTotal && evidenceTotal > 0 ? Math.round((evidenceWithExit / evidenceTotal) * 1000) / 1000 : null,
    },
    delivery: {
      total: deliveries,
      merged: mergedDeliveries,
      mergeRate: deliveries && deliveries > 0 ? Math.round((mergedDeliveries / deliveries) * 1000) / 1000 : null,
    },
    notes: [
      'exitCodeCoverage 只统计 v8 之后新记的证据；存量证据按设计不追溯。',
      'duplicateCloseouts 的口径是「同一切片 scope/finish 次数」，含合法的失败重试。',
    ],
  }
}
