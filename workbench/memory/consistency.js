// workbench/memory/consistency.js
// ADR-0012（以实际读取版本审核记忆）：服务端读取回执 readRef、修订号、
// 风险策略输出、来源固定版本绑定、可控时钟。
//
// 设计要点：
//   - readRef 是不可预测的随机 ID，回执本体只存在项目库 bot_memory_read_refs；
//     客户端/模型无法伪造，也不能把别的项目、Bot、会话、角色、任职代次或路径的回执拿来用。
//   - 回执绑定 projectId + botId + sessionId + runId/sessionRowId + role + appointmentGeneration
//     + path + baseVersion + entryRevision + contentHash，带 TTL；失效原因落库可审计。
//   - 本模块自带幂等增量迁移（ensureMemorySchema）。schema.js 的负责人可以随后把这些列并进
//     BOT_MEMORY_DDL / migrateVxx；在此之前每次记忆入口先调用本模块，旧库自动补齐。
//   - 不改写任何既有历史版本；迁移只追加列/扩宽提案状态枚举，保留旧行。

import { randomBytes } from 'node:crypto'
import { nowIso, parseJson, jsonText } from '../host/util.js'
import { fail } from '../host/db.js'
import { TABLES, READ_REF_TTL_MS, MEMORY_STATES, proposeRiskPolicy } from './constants.js'
import { normalizeSources, checkSourceRefs } from './sources.js'

const ensured = new WeakMap()

function rawOf(db) {
  if (!db || !db.db || !db.projectId) throw fail('INVALID', '记忆一致性模块需要已初始化的 ProjectDb')
  return db.db
}

function columnsOf(raw, table) {
  try { return raw.prepare('PRAGMA table_info(' + table + ')').all().map((row) => String(row.name)) } catch { return [] }
}

function addColumn(raw, table, name, ddl, added) {
  if (columnsOf(raw, table).includes(name)) return false
  raw.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + ddl)
  if (added) added.push(table + '.' + name)
  return true
}

const PROPOSALS_V2_DDL = `CREATE TABLE ${TABLES.proposals}__v2 (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  run_session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  summary TEXT NOT NULL,
  sources_json TEXT NOT NULL DEFAULT '[]',
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','invalidated')),
  category TEXT NOT NULL DEFAULT 'experience',
  base_version INTEGER,
  expected_version INTEGER,
  conflict_status TEXT NOT NULL DEFAULT 'none' CHECK (conflict_status IN ('none','conflict','superseded','invalidated')),
  superseded_by TEXT,
  accepted_version INTEGER,
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL,
  read_ref TEXT,
  entry_revision INTEGER,
  base_content_hash TEXT,
  actor_role TEXT,
  actor_id TEXT,
  dsh_session_id TEXT,
  appointment_generation INTEGER,
  source_bindings_json TEXT,
  invalidated_at TEXT,
  invalidated_reason TEXT,
  expires_at TEXT,
  dedupe_key TEXT
)`

/** 幂等增量迁移：只增列/扩宽 CHECK，不删除任何历史行。返回新增项（首次执行时有内容）。 */
export function ensureMemorySchema(db) {
  const raw = rawOf(db)
  if (ensured.get(raw)) return { added: [] }
  const added = []
  db.tx(() => {
    raw.exec(`CREATE TABLE IF NOT EXISTS ${TABLES.readRefs} (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      dsh_session_id TEXT NOT NULL DEFAULT '',
      run_id TEXT,
      session_row_id TEXT,
      role TEXT NOT NULL DEFAULT 'run',
      appointment_generation INTEGER NOT NULL DEFAULT 0,
      path TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'base' CHECK (kind IN ('base','absent','archived')),
      entry_id TEXT,
      base_version INTEGER,
      entry_revision INTEGER,
      content_hash TEXT,
      channel TEXT NOT NULL DEFAULT 'read',
      truncated INTEGER NOT NULL DEFAULT 0,
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      invalidated_at TEXT,
      invalidated_reason TEXT
    )`)
    raw.exec(`CREATE INDEX IF NOT EXISTS ix_bot_memory_read_refs_binding ON ${TABLES.readRefs}(project_id, bot_id, path, issued_at DESC)`)
    raw.exec(`CREATE INDEX IF NOT EXISTS ix_bot_memory_read_refs_session ON ${TABLES.readRefs}(project_id, dsh_session_id, issued_at DESC)`)

    // entries：单调修订号（写入/恢复/复核/归档/取消归档都递增）。
    addColumn(raw, TABLES.entries, 'entry_revision', 'INTEGER NOT NULL DEFAULT 0', added)
    // 提案：ADR-0012 读取依据与来源绑定。
    addColumn(raw, TABLES.proposals, 'read_ref', 'TEXT', added)
    addColumn(raw, TABLES.proposals, 'entry_revision', 'INTEGER', added)
    addColumn(raw, TABLES.proposals, 'base_content_hash', 'TEXT', added)
    addColumn(raw, TABLES.proposals, 'actor_role', 'TEXT', added)
    addColumn(raw, TABLES.proposals, 'actor_id', 'TEXT', added)
    addColumn(raw, TABLES.proposals, 'dsh_session_id', 'TEXT', added)
    addColumn(raw, TABLES.proposals, 'appointment_generation', 'INTEGER', added)
    addColumn(raw, TABLES.proposals, 'source_bindings_json', 'TEXT', added)
    addColumn(raw, TABLES.proposals, 'invalidated_at', 'TEXT', added)
    addColumn(raw, TABLES.proposals, 'invalidated_reason', 'TEXT', added)
    addColumn(raw, TABLES.proposals, 'expires_at', 'TEXT', added)
    addColumn(raw, TABLES.proposals, 'dedupe_key', 'TEXT', added)
    // 快照：条目清单 / 已通知签名 / 待通知变更（M3/M4）。
    addColumn(raw, TABLES.sessionMemory, 'manifest_json', 'TEXT', added)
    addColumn(raw, TABLES.sessionMemory, 'notified_json', 'TEXT', added)
    addColumn(raw, TABLES.sessionMemory, 'pending_json', 'TEXT', added)

    // 旧 CHECK 不允许 invalidated / conflict_status=invalidated，且旧 UNIQUE(run_session_id,path,content_hash)
    // 会阻止“同正文不同基准/来源/类别”的合法重提。一次性重建表（保留全部旧行，旧行 read_ref 为 NULL → 旧依据）。
    const sqlRow = raw.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(TABLES.proposals)
    const ddl = sqlRow && sqlRow.sql ? String(sqlRow.sql) : ''
    const needsRebuild = ddl && (!ddl.includes("'invalidated'") || /UNIQUE\s*\(\s*run_session_id\s*,\s*path\s*,\s*content_hash\s*\)/i.test(ddl))
    if (needsRebuild) {
      const target = TABLES.proposals + '__v2'
      raw.exec('DROP TABLE IF EXISTS ' + target)
      raw.exec(PROPOSALS_V2_DDL)
      const oldCols = columnsOf(raw, TABLES.proposals)
      const shared = [
        'id', 'project_id', 'bot_id', 'run_session_id', 'path', 'content', 'summary', 'sources_json',
        'content_hash', 'status', 'category', 'base_version', 'expected_version', 'conflict_status',
        'superseded_by', 'accepted_version', 'decided_by', 'decided_at', 'created_at',
        'read_ref', 'entry_revision', 'base_content_hash', 'actor_role', 'actor_id', 'dsh_session_id',
        'appointment_generation', 'source_bindings_json', 'invalidated_at', 'invalidated_reason', 'expires_at', 'dedupe_key',
      ].filter((name) => oldCols.includes(name))
      raw.exec('INSERT INTO ' + target + ' (' + shared.join(',') + ') SELECT ' + shared.join(',') + ' FROM ' + TABLES.proposals)
      raw.exec('DROP TABLE ' + TABLES.proposals)
      raw.exec('ALTER TABLE ' + target + ' RENAME TO ' + TABLES.proposals)
      added.push('rebuilt:' + TABLES.proposals)
    }
    raw.exec(`CREATE INDEX IF NOT EXISTS ix_bot_memory_proposals_status ON ${TABLES.proposals}(project_id, bot_id, status, created_at DESC)`)
    raw.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_bot_memory_proposals_dedupe ON ${TABLES.proposals}(project_id, dedupe_key) WHERE dedupe_key IS NOT NULL`)
  })
  ensured.set(raw, true)
  return { added }
}

// ---------------------------------------------------------------------------
// 可控时钟
// ---------------------------------------------------------------------------

/** 解析“现在”：显式 now > db.memoryClock（函数/Date/数字/ISO）> 系统时钟。返回毫秒。 */
export function resolveNowMs(db, explicit) {
  const parse = (value) => {
    if (typeof value === 'function') return Number(value())
    if (value instanceof Date) return value.getTime()
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value) { const ms = Date.parse(value); return Number.isFinite(ms) ? ms : Date.now() }
    return undefined
  }
  if (explicit !== undefined && explicit !== null) { const ms = parse(explicit); if (Number.isFinite(ms)) return ms }
  if (db && db.memoryClock !== undefined) { const ms = parse(db.memoryClock); if (Number.isFinite(ms)) return ms }
  return Date.now()
}

// ---------------------------------------------------------------------------
// 身份 / 任职代次
// ---------------------------------------------------------------------------

/** 当前 PM 任职代次：仅当在任 PM 就是该 Bot 时返回 generation，否则 0。 */
export function currentAppointmentGeneration(db, botId) {
  const raw = rawOf(db)
  try {
    const row = raw.prepare("SELECT bot_id, generation FROM project_appointments WHERE project_id=? AND role='PM' AND status='active' ORDER BY generation DESC LIMIT 1").get(db.projectId)
    return row && row.bot_id === String(botId || '') ? Number(row.generation) : 0
  } catch { return 0 }
}

/** Bot 当前是否仍是 active 项目成员（旧库没有 project_bots 行时返回 true 保持兼容）。 */
export function botMemberActive(db, botId) {
  try {
    const row = db.db.prepare('SELECT status FROM project_bots WHERE project_id=? AND bot_id=?').get(db.projectId, String(botId || ''))
    return !row || row.status === 'active'
  } catch { return true }
}

/** Bot 的当前 active 主绑定（可能不存在）。 */
function activeMainBinding(db, botId) {
  try {
    return db.db.prepare("SELECT * FROM bot_main_bindings WHERE project_id=? AND bot_id=? AND status IN ('provisioning','active') ORDER BY generation DESC LIMIT 1").get(db.projectId, String(botId || ''))
  } catch { return undefined }
}

// ---------------------------------------------------------------------------
// readRef：签发、校验、失效
// ---------------------------------------------------------------------------

export function rowToReadRef(row) {
  if (!row) return undefined
  return {
    readRef: row.id,
    id: row.id,
    projectId: row.project_id,
    botId: row.bot_id,
    dshSessionId: row.dsh_session_id || '',
    sessionId: row.dsh_session_id || '',
    runId: row.run_id || undefined,
    sessionRowId: row.session_row_id || undefined,
    role: row.role,
    appointmentGeneration: Number(row.appointment_generation || 0),
    path: row.path,
    kind: row.kind,
    entryId: row.entry_id || undefined,
    baseVersion: row.base_version === null || row.base_version === undefined ? null : Number(row.base_version),
    entryRevision: row.entry_revision === null || row.entry_revision === undefined ? null : Number(row.entry_revision),
    contentHash: row.content_hash || undefined,
    channel: row.channel || 'read',
    truncated: Boolean(row.truncated),
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    invalidatedAt: row.invalidated_at || undefined,
    invalidatedReason: row.invalidated_reason || undefined,
  }
}

export function getReadRef(db, id) {
  ensureMemorySchema(db)
  if (!id || typeof id !== 'string') return undefined
  return rowToReadRef(db.db.prepare(`SELECT * FROM ${TABLES.readRefs} WHERE id=? AND project_id=?`).get(id, db.projectId))
}

/**
 * 服务端签发读取回执。只有实际完整读取/注入的调用方才能调用它（工具层/提示注入层/服务层）。
 * input: { botId, sessionId, runId, sessionRowId, role, path, kind, entryId, baseVersion, entryRevision, contentHash, channel, ttlMs, now }
 */
export function issueReadRef(db, input = {}) {
  ensureMemorySchema(db)
  const raw = db.db
  const nowMs = resolveNowMs(db, input.now)
  const issuedAt = new Date(nowMs).toISOString()
  const ttlMs = Number.isFinite(Number(input.ttlMs)) && Number(input.ttlMs) > 0 ? Number(input.ttlMs) : READ_REF_TTL_MS
  const expiresAt = new Date(nowMs + ttlMs).toISOString()
  const kind = ['base', 'absent', 'archived'].includes(input.kind) ? input.kind : 'base'
  const role = ['main', 'run', 'human'].includes(input.role) ? input.role : 'run'
  const botId = String(input.botId || '')
  if (!botId) throw fail('INVALID', '签发 readRef 需要 botId')
  const sessionId = String(input.sessionId || input.dshSessionId || '')
  if (!sessionId) throw fail('INVALID', '签发 readRef 需要会话标识')
  const generation = currentAppointmentGeneration(db, botId)
  const id = 'bmr_' + randomBytes(24).toString('base64url')
  raw.prepare(
    `INSERT INTO ${TABLES.readRefs}(id,project_id,bot_id,dsh_session_id,run_id,session_row_id,role,appointment_generation,path,kind,entry_id,base_version,entry_revision,content_hash,channel,truncated,issued_at,expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    id, db.projectId, botId, sessionId,
    input.runId ? String(input.runId) : null,
    input.sessionRowId ? String(input.sessionRowId) : null,
    role, generation, String(input.path || ''), kind,
    input.entryId ? String(input.entryId) : null,
    input.baseVersion === undefined || input.baseVersion === null ? null : Number(input.baseVersion),
    input.entryRevision === undefined || input.entryRevision === null ? null : Number(input.entryRevision),
    input.contentHash ? String(input.contentHash) : null,
    String(input.channel || 'read'), input.truncated ? 1 : 0, issuedAt, expiresAt,
  )
  return getReadRef(db, id)
}

/** 幂等签发：同一绑定/版本/修订/渠道且仍有效的回执复用，避免每次提示组装堆积新行。 */
export function ensureReadRef(db, input = {}) {
  ensureMemorySchema(db)
  const nowMs = resolveNowMs(db, input.now)
  const botId = String(input.botId || '')
  const sessionId = String(input.sessionId || input.dshSessionId || '')
  if (botId && sessionId) {
    const rows = db.db.prepare(
      `SELECT * FROM ${TABLES.readRefs} WHERE project_id=? AND bot_id=? AND dsh_session_id=? AND path=? AND kind=? AND channel=?
         AND base_version IS ? AND entry_revision IS ? AND content_hash IS ? AND role=? AND invalidated_at IS NULL AND expires_at>? ORDER BY issued_at DESC LIMIT 1`
    ).all(
      db.projectId, botId, sessionId, String(input.path || ''), String(input.kind || 'base'), String(input.channel || 'injection'),
      input.baseVersion === undefined ? null : input.baseVersion, input.entryRevision === undefined ? null : input.entryRevision,
      input.contentHash || null, ['main', 'run', 'human'].includes(input.role) ? input.role : 'run', new Date(nowMs).toISOString(),
    )
    const hit = rows && rows[0]
    if (hit && Number(hit.appointment_generation) === currentAppointmentGeneration(db, botId) && (hit.run_id || null) === (input.runId || null) && botMemberActive(db, botId)) {
      return rowToReadRef(hit)
    }
  }
  return issueReadRef(db, { ...input, now: nowMs })
}

export function invalidateReadRefs(db, filter = {}, reason = 'invalidated') {
  ensureMemorySchema(db)
  const raw = db.db
  const sets = ["invalidated_at=COALESCE(invalidated_at, ?)", "invalidated_reason=COALESCE(invalidated_reason, ?)"]
  const params = [String(filter.nowIso || nowIso()), String(reason)]
  let where = 'project_id=? AND invalidated_at IS NULL'
  params.push(db.projectId)
  if (filter.id) { where += ' AND id=?'; params.push(String(filter.id)) }
  if (filter.botId) { where += ' AND bot_id=?'; params.push(String(filter.botId)) }
  if (filter.path) { where += ' AND path=?'; params.push(String(filter.path)) }
  if (filter.sessionId) { where += ' AND dsh_session_id=?'; params.push(String(filter.sessionId)) }
  if (filter.botId && filter.notSessionId) { where += ' AND dsh_session_id<>?'; params.push(String(filter.notSessionId)) }
  const info = raw.prepare(`UPDATE ${TABLES.readRefs} SET ${sets.join(', ')} WHERE ${where}`).run(...params)
  return Number(info && info.changes ? info.changes : 0)
}

/**
 * 校验读取回执：随机 ID 查库 + TTL + 失效标记 + 绑定（项目/Bot/会话/角色/任职代次/路径）。
 * 返回 { ok, code?, reason?, ref? }。不抛错，便于 propose / decide 复用。
 * expected 可给：{ botId, sessionId, runId, role, path, projectId }
 */
export function validateReadRef(db, refId, expected = {}, options = {}) {
  ensureMemorySchema(db)
  if (!refId || typeof refId !== 'string') return { ok: false, code: 'MEMORY_READ_REF_REQUIRED', reason: 'missing' }
  const row = db.db.prepare(`SELECT * FROM ${TABLES.readRefs} WHERE id=? AND project_id=?`).get(refId, db.projectId)
  if (!row) return { ok: false, code: 'MEMORY_READ_REF_INVALID', reason: 'unknown-or-forged' }
  const ref = rowToReadRef(row)
  const nowMs = resolveNowMs(db, options.now)
  if (ref.invalidatedAt) {
    const expiredCode = ref.invalidatedReason === 'expired' ? 'MEMORY_READ_REF_EXPIRED' : 'MEMORY_READ_REF_INVALID'
    return { ok: false, code: expiredCode, reason: ref.invalidatedReason || 'invalidated', ref }
  }
  if (Date.parse(ref.expiresAt) <= nowMs) {
    db.db.prepare(`UPDATE ${TABLES.readRefs} SET invalidated_at=COALESCE(invalidated_at,?), invalidated_reason=COALESCE(invalidated_reason,'expired') WHERE id=?`).run(new Date(nowMs).toISOString(), ref.id)
    return { ok: false, code: 'MEMORY_READ_REF_EXPIRED', reason: 'expired', ref: { ...ref, invalidatedAt: new Date(nowMs).toISOString(), invalidatedReason: 'expired' } }
  }
  const mismatch = (field, expectedValue, actual) => ({ ok: false, code: 'MEMORY_READ_REF_INVALID', reason: 'binding-mismatch', field, expected: expectedValue, actual, ref })
  if (expected.projectId !== undefined && expected.projectId !== ref.projectId) return mismatch('projectId', expected.projectId, ref.projectId)
  if (expected.botId !== undefined && String(expected.botId) !== ref.botId) return mismatch('botId', expected.botId, ref.botId)
  if (expected.path !== undefined && String(expected.path) !== ref.path) return mismatch('path', expected.path, ref.path)
  if (expected.role !== undefined && expected.role !== null && String(expected.role) !== ref.role) return mismatch('role', expected.role, ref.role)
  if (expected.sessionId !== undefined && expected.sessionId !== null && String(expected.sessionId) !== ref.dshSessionId) return mismatch('sessionId', expected.sessionId, ref.dshSessionId)
  if (expected.runId !== undefined && (expected.runId || null) !== (ref.runId || null)) return mismatch('runId', expected.runId || null, ref.runId || null)
  if (!botMemberActive(db, ref.botId)) return { ok: false, code: 'MEMORY_READ_REF_INVALID', reason: 'bot-disabled', ref }
  // 任职代次：任命/撤任/换任后旧回执全部失效；重新解析成员后需重新读取。
  const generation = currentAppointmentGeneration(db, ref.botId)
  if (generation !== ref.appointmentGeneration) return { ok: false, code: 'MEMORY_READ_REF_INVALID', reason: 'appointment-changed', ref }
  // 主会话绑定换了（例如 A 的慢请求 vs B 的新编辑器）：旧 main 回执失效。
  if (ref.role === 'main') {
    const binding = activeMainBinding(db, ref.botId)
    if (binding && binding.dsh_session_id && binding.dsh_session_id !== ref.dshSessionId) {
      return { ok: false, code: 'MEMORY_READ_REF_INVALID', reason: 'main-binding-changed', ref }
    }
  }
  // 原会话已结束/归档：回执不再有效。
  if (ref.dshSessionId) {
    try {
      const srow = db.db.prepare('SELECT status FROM sessions WHERE project_id=? AND dsh_session_id=?').get(db.projectId, ref.dshSessionId)
      if (srow && srow.status !== 'active') return { ok: false, code: 'MEMORY_READ_REF_INVALID', reason: 'session-inactive', ref }
    } catch { /* 旧库无会话表时忽略 */ }
  }
  return { ok: true, ref }
}

// ---------------------------------------------------------------------------
// 来源固定版本绑定
// ---------------------------------------------------------------------------

function safeGet(raw, sql, ...params) {
  try { return raw.prepare(sql).get(...params) } catch { return undefined }
}

/** 取某条来源在提案时的服务端状态（固定版本）；来源不存在返回 { missing:true }。 */
export function captureSourceState(db, source, projectId = db.projectId) {
  const raw = db.db
  const s = source || {}
  if (s.kind === 'evidence') {
    const row = safeGet(raw, 'SELECT * FROM evidence WHERE id=? AND project_id=?', s.id, projectId)
    if (!row) return { missing: true }
    return { type: row.kind || null, validity: row.result_summary || '', contentHash: row.content_hash || null, uri: row.uri || null, createdAt: row.created_at || null }
  }
  if (s.kind === 'decision') {
    const row = safeGet(raw, 'SELECT status, decided_at FROM decisions WHERE id=? AND project_id=?', s.id, projectId)
    if (!row) return { missing: true }
    return { status: row.status || null, decidedAt: row.decided_at || null }
  }
  if (s.kind === 'doc') {
    const row = safeGet(raw, 'SELECT id, logical_key, current_version, status FROM documents WHERE (id=? OR logical_key=?) AND project_id=?', s.id, s.id, projectId)
    if (!row) return { missing: true }
    const version = s.version !== undefined && s.version !== null ? Number(s.version) : Number(row.current_version)
    const vrow = safeGet(raw, 'SELECT content_hash, frozen FROM doc_versions WHERE document_id=? AND version=?', row.id, version)
    if (!vrow) return { missing: true, reason: 'doc-version-missing' }
    return { docId: row.id, version, contentHash: vrow.content_hash || null, status: row.status || null }
  }
  if (s.kind === 'session') {
    const row = safeGet(raw, 'SELECT id, status FROM sessions WHERE project_id=? AND (id=? OR dsh_session_id=?)', projectId, s.id, s.id)
    if (!row) return { missing: true }
    return { sessionId: row.id, status: row.status === 'active' ? 'active' : 'inactive' }
  }
  // legacy/file/url：无可查库事实，只固定调用方给的 version/sha/url（如有）。
  return { declared: { version: s.version ?? null, sha: s.sha ?? null, url: s.url ?? null } }
}

/** 为提案里的每条来源生成固定版本绑定；任何来源查不到直接拒绝（fail-closed）。 */
export function buildSourceBindings(db, sources) {
  const normalized = normalizeSources(sources)
  return normalized.map((source) => {
    const state = captureSourceState(db, source)
    if (state && state.missing) throw fail('MEMORY_SOURCE_UNKNOWN', '来源不存在或版本缺失：' + source.kind + ':' + source.id, { source })
    return { kind: source.kind, id: source.id, state }
  })
}

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
}

/** 接受前核对来源：失效/撤销/版本变化都算冲突。返回 { ok, issues[] }。 */
export function verifyProposalSources(db, sources, bindings) {
  const issues = []
  let normalized = []
  try { normalized = normalizeSources(sources) } catch (error) { return { ok: false, issues: [{ reason: 'malformed', message: String(error && error.message ? error.message : error) }] } }
  const live = checkSourceRefs(db, normalized)
  if (live.issues.length > 0) issues.push(...live.issues)
  if (Array.isArray(bindings) && bindings.length > 0) {
    for (const binding of bindings) {
      const source = normalized.find((item) => item.kind === binding.kind && item.id === binding.id)
      if (!source) { issues.push({ kind: binding.kind, id: binding.id, reason: 'missing-from-proposal' }); continue }
      const current = captureSourceState(db, source)
      if (current && current.missing) { if (!issues.some((it) => it.kind === binding.kind && it.id === binding.id)) issues.push({ kind: binding.kind, id: binding.id, reason: 'missing' }); continue }
      if (stable(current) !== stable(binding.state)) {
        if (!issues.some((it) => it.kind === binding.kind && it.id === binding.id)) issues.push({ kind: binding.kind, id: binding.id, reason: 'changed', expected: binding.state, actual: current })
      }
    }
  }
  return { ok: issues.length === 0, issues }
}

/** 审查面板展示用：来源、原文、现文、差异、影响范围、风险策略。 */
export function describeProposalForReview(db, row, options = {}) {
  if (!row) return undefined
  const raw = db.db
  const sources = parseJson(row.sources_json, [])
  const bindings = parseJson(row.source_bindings_json, [])
  const sourceCheck = verifyProposalSources(db, sources, bindings)
  const liveIssues = checkSourceRefs(db, sources).issues
  const entry = raw.prepare(`SELECT * FROM ${TABLES.entries} WHERE project_id=? AND bot_id=? AND path=?`).get(db.projectId, row.bot_id, row.path)
  const currentVersion = entry ? Number(entry.current_version) : 0
  const currentVer = entry ? raw.prepare(`SELECT * FROM ${TABLES.versions} WHERE entry_id=? AND version=?`).get(entry.id, currentVersion) : undefined
  const baseVer = entry && row.base_version !== null && row.base_version !== undefined
    ? raw.prepare(`SELECT * FROM ${TABLES.versions} WHERE entry_id=? AND version=?`).get(entry.id, Number(row.base_version)) : undefined
  const policy = proposeRiskPolicy(row.category)
  const nowMs = resolveNowMs(db, options.now)
  const expired = Boolean(row.expires_at && Date.parse(row.expires_at) <= nowMs) || Boolean(row.invalidated_reason === 'proposal-expired')
  const reasons = []
  let stale = false
  if (row.read_ref === null || row.read_ref === undefined) reasons.push('legacy-no-read-ref')
  if (row.status === 'invalidated') reasons.push(row.invalidated_reason || 'invalidated')
  if (entry && entry.archived_at) reasons.push('entry-archived')
  if (row.read_ref) {
    if (!entry) { if (row.base_version !== null && row.base_version !== undefined) { stale = true; reasons.push('base-version-mismatch') } }
    else {
      if (Number(entry.current_version) !== Number(row.base_version)) { stale = true; reasons.push('base-version-mismatch') }
      if (row.entry_revision !== null && row.entry_revision !== undefined && Number(entry.entry_revision) !== Number(row.entry_revision)) { stale = true; reasons.push('entry-revision-mismatch') }
    }
  }
  if (!sourceCheck.ok) reasons.push('source-invalid')
  if (expired) reasons.push('proposal-expired')
  return {
    proposalId: row.id,
    path: row.path,
    botId: row.bot_id,
    status: row.status,
    conflictStatus: row.conflict_status || 'none',
    category: row.category || 'experience',
    risk: policy,
    needsHuman: Boolean(policy.requiresHuman || row.path === 'soul'),
    legacy: row.read_ref === null || row.read_ref === undefined,
    readRef: row.read_ref || undefined,
    baseVersion: row.base_version === null || row.base_version === undefined ? undefined : Number(row.base_version),
    entryRevision: row.entry_revision === null || row.entry_revision === undefined ? undefined : Number(row.entry_revision),
    currentVersion: entry ? Number(entry.current_version) : 0,
    currentArchived: Boolean(entry && entry.archived_at),
    currentRevision: entry ? Number(entry.entry_revision) : 0,
    stale,
    expired,
    conflict: stale || expired || !sourceCheck.ok || Boolean(entry && entry.archived_at),
    reasons: Array.from(new Set(reasons)),
    baseContent: baseVer ? baseVer.content : null,
    currentContent: currentVer ? currentVer.content : null,
    proposedContent: row.content,
    sources,
    sourceBindings: bindings,
    sourcesValid: sourceCheck.ok,
    sourceIssues: sourceCheck.issues.length ? sourceCheck.issues : liveIssues,
    proposer: { role: row.actor_role || undefined, actorId: row.actor_id || row.run_session_id, sessionId: row.dsh_session_id || row.run_session_id, runId: row.run_session_id },
    impact: { botId: row.bot_id, path: row.path, appendOnly: true, currentVersion: entry ? Number(entry.current_version) : 0, nextVersion: (entry ? Number(entry.current_version) : 0) + 1 },
    createdAt: row.created_at,
    expiresAt: row.expires_at || undefined,
    invalidatedAt: row.invalidated_at || undefined,
    invalidatedReason: row.invalidated_reason || undefined,
    canAccept: row.status === 'pending' && !expired && sourceCheck.ok && !(entry && entry.archived_at) && (row.read_ref ? (!stale || false) : true),
  }
}

export { proposeRiskPolicy }
export const MEMORY_STATE_VALUES = MEMORY_STATES
