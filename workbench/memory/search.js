// workbench/memory/search.js
// ADR-0009 §9.2（FTS5/标签/精确 ID 优先；词法检索与小片段预算）、§9.4（单条片段建议 ≤500 tokens）
// 层：memory — 记忆检索。

import { TABLES, SEARCH_TOKEN_BUDGET, SEARCH_MAX_RESULTS, SHORT_QUERY_CHARS } from './constants.js'
import { estimateTokens, truncateToTokens } from '../host/util.js'
import { parseJson } from '../host/util.js'
import { normalizeMemoryPath } from './paths.js'
import { checkSourceRefs } from './sources.js'

function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (ch) => '\\' + ch)
}

/**
 * 检索当前项目 + 指定 Bot 的有效记忆（排除归档）。
 * FTS5 优先；查询过短或 FTS 不可用时回退 LIKE 词法检索。
 * @returns {Array<{entryId,path,kind,title,summary,version,snippet,tokens,state}>}
 */
export function searchMemory(db, botId, query, options = {}) {
  if (!db || !db.db || !db.projectId) return []
  const raw = db.db
  const q = String(query || '').trim()
  if (!q) return []
  const limit = Math.max(1, Math.min(Number(options.limit) || SEARCH_MAX_RESULTS, SEARCH_MAX_RESULTS))
  const perBudget = Math.max(80, Math.min(Number(options.tokenBudget) || SEARCH_TOKEN_BUDGET, SEARCH_TOKEN_BUDGET))
  let pathFilter
  try { pathFilter = options.path ? normalizeMemoryPath(options.path) : undefined } catch { return [] }

  // ADR-0012：stale/disputed 或来源已失效/撤销的条目退出有效检索（与常驻注入同一口径）。
  const active = raw.prepare(
    `SELECT e.*, v.content AS content, v.version AS version, v.state AS vstate, v.sources_json AS vsources_json, v.content_hash AS vhash
     FROM ${TABLES.entries} e
     JOIN ${TABLES.versions} v ON v.entry_id=e.id AND v.version=e.current_version
     WHERE e.project_id=? AND e.bot_id=? AND e.archived_at IS NULL`
  ).all(db.projectId, botId).filter((row) => {
    const state = String(row.vstate || row.state || '')
    if (state === 'stale' || state === 'disputed') return false
    try { return checkSourceRefs(db, parseJson(row.vsources_json, [])).ok } catch { return false }
  })

  let candidates = []
  const useFts = q.length >= SHORT_QUERY_CHARS
  if (useFts) {
    try {
      // trigram FTS：用短语匹配，失败（语法/无结果）时回退 LIKE。
      const ftsRows = raw.prepare(
        `SELECT entry_id, snippet(${TABLES.fts}, 5, '[', ']', ' … ', 24) AS snippet
         FROM ${TABLES.fts}
         WHERE ${TABLES.fts} MATCH ? AND project_id=? AND bot_id=?
         LIMIT ?`
      ).all('"' + q.replace(/"/g, '""') + '"', db.projectId, botId, limit)
      const byId = new Map(ftsRows.map((r) => [r.entry_id, r.snippet]))
      candidates = active
        .filter((row) => byId.has(row.id))
        .map((row) => ({ row, snippet: byId.get(row.id) }))
    } catch {
      candidates = []
    }
  }
  if (candidates.length === 0) {
    const needle = '%' + escapeLike(q.toLowerCase()) + '%'
    candidates = active
      .filter((row) => {
        if (pathFilter && row.path !== pathFilter) return false
        const hay = (row.path + ' ' + (row.title || '') + ' ' + row.summary + ' ' + row.content).toLowerCase()
        return hay.includes(q.toLowerCase())
      })
      .map((row) => ({ row, snippet: undefined }))
  }

  const results = []
  for (const { row, snippet } of candidates) {
    if (pathFilter && row.path !== pathFilter) continue
    let text = snippet
    if (!text) {
      const idx = String(row.content || '').toLowerCase().indexOf(q.toLowerCase())
      const start = idx >= 0 ? Math.max(0, idx - 60) : 0
      text = String(row.content || '').slice(start, start + 400)
    }
    const tokenText = '[' + row.path + ' v' + row.version + '] ' + text
    const tokens = estimateTokens(tokenText)
    const truncated = tokens > perBudget
    results.push({
      entryId: row.id,
      path: row.path,
      kind: row.kind,
      title: row.title || undefined,
      summary: row.summary,
      version: Number(row.version),
      state: row.vstate || row.state,
      snippet: truncateToTokens(tokenText, perBudget),
      tokens: truncated ? perBudget : tokens,
      truncated,
      sourcesHint: parseJson(row.sources_json, []).length,
    })
    if (results.length >= limit) break
  }
  return results
}
