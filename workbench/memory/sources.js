// workbench/memory/sources.js
// ADR-0009 v2 §9.2（评审点 10）：来源引用结构化。
// 规范：每条来源是 { kind, id, version?, sha? }；kind ∈ evidence|decision|doc|session|file|url|legacy。
// 旧写法（纯字符串）按 legacy 规范化保存，不为新写入推荐；结构校验失败直接拒绝。

export const SOURCE_KINDS = Object.freeze(['evidence', 'decision', 'doc', 'session', 'file', 'url', 'legacy'])

/** 规范化单条来源；字符串按 legacy 处理（兼容旧数据）。 */
export function normalizeSource(item) {
  if (typeof item === 'string') {
    const id = item.trim()
    if (!id) throw sourceError('MEMORY_SOURCE_INVALID', '来源不能为空字符串')
    return { kind: 'legacy', id }
  }
  if (!item || typeof item !== 'object') throw sourceError('MEMORY_SOURCE_INVALID', '来源必须是对象或字符串')
  const kind = String(item.kind || '')
  if (!SOURCE_KINDS.includes(kind)) throw sourceError('MEMORY_SOURCE_INVALID', '来源 kind 非法：' + kind)
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  if (!id) throw sourceError('MEMORY_SOURCE_INVALID', '来源必须带非空 id')
  const out = { kind, id }
  if (item.version !== undefined && item.version !== null) out.version = item.version
  if (item.sha !== undefined && item.sha !== null) out.sha = String(item.sha)
  if (item.url !== undefined && item.url !== null) out.url = String(item.url)
  return out
}

/** 规范化来源数组（无效则抛错）。 */
export function normalizeSources(list) {
  if (list === undefined || list === null) return []
  if (!Array.isArray(list)) throw sourceError('MEMORY_SOURCE_INVALID', 'sources 必须是数组')
  return list.map(normalizeSource)
}

/** 结构化校验：带引用类型的来源必须满足最小必填（id 已保证）。 */
export function validateSources(list) {
  const normalized = normalizeSources(list)
  return { ok: true, sources: normalized }
}

/**
 * 存在性校验（ADR-0009 v2 §9.2）：结构化来源必须指向本项目真实存在的对象。
 * legacy/file/url 只做结构校验；其余 kind 查项目库，查不到直接拒绝（不能只存一段 JSON 装作有来源）。
 */
export function assertSourceRefs(db, list) {
  const normalized = normalizeSources(list)
  if (!db || !db.db || !db.projectId) return normalized
  const projectId = db.projectId
  const exists = (sql, ...params) => {
    try { return Boolean(db.db.prepare(sql).get(...params)) } catch { return false }
  }
  for (const s of normalized) {
    if (s.kind === 'evidence' && !exists('SELECT 1 FROM evidence WHERE id=? AND project_id=?', s.id, projectId)) {
      throw sourceError('MEMORY_SOURCE_UNKNOWN', '来源 evidence 不存在：' + s.id)
    }
    if (s.kind === 'decision' && !exists('SELECT 1 FROM decisions WHERE id=? AND project_id=?', s.id, projectId)) {
      throw sourceError('MEMORY_SOURCE_UNKNOWN', '来源 decision 不存在：' + s.id)
    }
    if (s.kind === 'doc' && !exists('SELECT 1 FROM documents WHERE (id=? OR logical_key=?) AND project_id=?', s.id, s.id, projectId)) {
      throw sourceError('MEMORY_SOURCE_UNKNOWN', '来源 doc 不存在：' + s.id)
    }
    if (s.kind === 'session' && !exists('SELECT 1 FROM sessions WHERE project_id=? AND (id=? OR dsh_session_id=?)', projectId, s.id, s.id)) {
      throw sourceError('MEMORY_SOURCE_UNKNOWN', '来源 session 不存在：' + s.id)
    }
  }
  return normalized
}

/**
 * 来源撤销/失效复查（读路径用，不抛错）：返回 { ok, issues[] }。
 * 检查 evidence 被 revoked/superseded、decision 被 withdrawn/cancelled/rejected、对象已删除。
 */
export function checkSourceRefs(db, list) {
  const normalized = normalizeSources(list)
  const issues = []
  if (!db || !db.db || !db.projectId) return { ok: true, issues }
  const projectId = db.projectId
  const query = (sql, ...params) => { try { return db.db.prepare(sql).get(...params) } catch { return undefined } }
  for (const s of normalized) {
    if (s.kind === 'evidence') {
      const row = query('SELECT result_summary FROM evidence WHERE id=? AND project_id=?', s.id, projectId)
      if (!row) { issues.push({ kind: s.kind, id: s.id, reason: 'missing' }); continue }
      let env = {}
      try { env = JSON.parse(row.result_summary || '{}') } catch { env = {} }
      // ADR-0012：证据被撤销/替代/标为失效/过期，都退出常驻并以原因示人。
      if (env && (env.revoked === true || ['revoked', 'invalid', 'expired', 'stale', 'disputed'].includes(String(env.validity || '')))) {
        issues.push({ kind: s.kind, id: s.id, reason: 'revoked', validity: env.validity })
      } else if (env && env.supersededBy) issues.push({ kind: s.kind, id: s.id, reason: 'superseded', supersededBy: env.supersededBy })
      else if (env && env.invalidated === true) issues.push({ kind: s.kind, id: s.id, reason: 'revoked' })
    } else if (s.kind === 'decision') {
      const row = query('SELECT status FROM decisions WHERE id=? AND project_id=?', s.id, projectId)
      if (!row) issues.push({ kind: s.kind, id: s.id, reason: 'missing' })
      else if (['withdrawn', 'cancelled', 'rejected', 'superseded', 'expired', 'revoked'].includes(String(row.status))) issues.push({ kind: s.kind, id: s.id, reason: 'withdrawn', status: row.status })
    } else if (s.kind === 'doc') {
      const row = query('SELECT id, current_version FROM documents WHERE (id=? OR logical_key=?) AND project_id=?', s.id, s.id, projectId)
      if (!row) issues.push({ kind: s.kind, id: s.id, reason: 'missing' })
      else if (s.version !== undefined && s.version !== null) {
        // 固定版本的来源：该版本被删/不存在即失效；未固定版本时跟随文档存在性。
        const versionRow = query('SELECT 1 AS ok FROM doc_versions WHERE document_id=? AND version=?', row.id, Number(s.version))
        if (!versionRow) issues.push({ kind: s.kind, id: s.id, reason: 'version-missing', version: s.version })
      }
    } else if (s.kind === 'session') {
      const row = query('SELECT id FROM sessions WHERE project_id=? AND (id=? OR dsh_session_id=?)', projectId, s.id, s.id)
      if (!row) issues.push({ kind: s.kind, id: s.id, reason: 'missing' })
    }
  }
  return { ok: issues.length === 0, issues }
}

function sourceError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}
