// workbench/memory/store.js
// ADR-0009 §9.2（entries/versions 只追加；单事务内版本递增、当前指针、FTS 更新和审计事件）
// 层：memory — Bot 记忆的 SQLite 存储与版本管理。
// 职责：项目 + Bot 隔离的 entries 读写；append-only versions；恢复旧版 = 写入新版本；
//       归档为软删除；每次写入带 actor/cause/sources/summary/content_hash 并写审计事件。
// 边界：不判断调用者权限（application/memory-service.js）；FTS 更新仅作为可重建索引。

import { newId, nowIso, sha256, jsonText, parseJson } from '../host/util.js'
import { fail } from '../host/db.js'
import { TABLES, EVENT_KINDS, ACTOR_KINDS, CAUSE_KINDS, MEMORY_STATES } from './constants.js'
import { normalizeMemoryPath, kindOfPath } from './paths.js'
import { normalizeSources, assertSourceRefs, checkSourceRefs } from './sources.js'
import { ensureMemorySchema, invalidateReadRefs, resolveNowMs } from './consistency.js'

function nowAt(db) { return new Date(resolveNowMs(db)).toISOString() }

function requireDb(db) {
  if (!db || !db.db || !db.projectId) throw fail('INVALID', 'bot memory store 需要已初始化的 ProjectDb')
  return db
}

function assertEnum(value, allowed, label) {
  if (!allowed.includes(value)) throw fail('INVALID', label + ' 非法：' + String(value))
}

function rowToEntry(row) {
  if (!row) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    botId: row.bot_id,
    path: row.path,
    kind: row.kind,
    title: row.title || undefined,
    summary: row.summary,
    tags: parseJson(row.tags_json, []),
    state: row.state,
    confidence: row.confidence === null || row.confidence === undefined ? undefined : Number(row.confidence),
    reviewedBy: row.reviewed_by || undefined,
    reviewedAt: row.reviewed_at || undefined,
    statusReason: row.status_reason || undefined,
    currentVersion: Number(row.current_version),
    // ADR-0012：单调修订号。写入/恢复/复核/归档/取消归档都 +1，用于接受事务的 CAS。
    entryRevision: Number(row.entry_revision || 0),
    archivedAt: row.archived_at || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToVersion(row) {
  if (!row) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    entryId: row.entry_id,
    version: Number(row.version),
    content: row.content,
    summary: row.summary,
    sources: parseJson(row.sources_json, []),
    actorKind: row.actor_kind,
    actorId: row.actor_id,
    causeKind: row.cause_kind,
    causeId: row.cause_id || undefined,
    label: row.label || undefined,
    state: row.state,
    confidence: row.confidence === null || row.confidence === undefined ? undefined : Number(row.confidence),
    reviewedBy: row.reviewed_by || undefined,
    reviewedAt: row.reviewed_at || undefined,
    statusReason: row.status_reason || undefined,
    contentHash: row.content_hash,
    createdAt: row.created_at,
  }
}

/**
 * 创建 Bot 记忆 store。所有写方法都要求调用方在 db.tx() 内（store 自己也会包一层，
 * 但 ProjectDb.tx 可重入，嵌套安全）。
 */
export function createMemoryStore(db) {
  requireDb(db)
  ensureMemorySchema(db)
  const raw = db.db

  const entryRow = (botId, path) => raw.prepare(
    `SELECT * FROM ${TABLES.entries} WHERE project_id=? AND bot_id=? AND path=?`
  ).get(db.projectId, botId, path)

  const listEntries = (botId, options = {}) => {
    let sql = `SELECT * FROM ${TABLES.entries} WHERE project_id=? AND bot_id=?`
    const params = [db.projectId, botId]
    if (!options.includeArchived) sql += ' AND archived_at IS NULL'
    if (options.kind) { sql += ' AND kind=?'; params.push(options.kind) }
    sql += ' ORDER BY path ASC'
    return raw.prepare(sql).all(...params).map(rowToEntry)
  }

  const getEntry = (botId, path) => rowToEntry(entryRow(botId, path))

  const versionRow = (entryId, version) => raw.prepare(
    `SELECT * FROM ${TABLES.versions} WHERE entry_id=? AND version=?`
  ).get(entryId, version)

  const readVersion = (botId, path, version) => {
    const entry = entryRow(botId, path)
    if (!entry) return undefined
    const v = version === undefined || version === null ? Number(entry.current_version) : Number(version)
    const row = versionRow(entry.id, v)
    if (!row) return undefined
    const result = rowToVersion(row)
    result.path = entry.path
    result.kind = entry.kind
    result.entryId = entry.id
    result.entryRevision = Number(entry.entry_revision || 0)
    result.currentVersion = Number(entry.current_version)
    result.archivedAt = entry.archived_at || undefined
    return result
  }

  const listVersions = (botId, path, options = {}) => {
    const entry = entryRow(botId, path)
    if (!entry) return []
    const limit = Math.max(1, Math.min(Number(options.limit) || 50, 500))
    return raw.prepare(
      `SELECT * FROM ${TABLES.versions} WHERE entry_id=? ORDER BY version DESC LIMIT ?`
    ).all(entry.id, limit).map(rowToVersion)
  }

  /**
   * 追加一次写入：生成新版本（version+1），更新 entries 当前指针与摘要，
   * 刷新 FTS，并写审计事件。全部在一个 IMMEDIATE 事务里。
   * @param {object} input {botId, path, content, summary, sources?, actorKind, actorId, causeKind?, causeId?, state?, title?, tags?, label?, expectedVersion?}
   */
  const write = (input) => db.tx(() => {
    const botId = String(input.botId || '')
    if (!botId) throw fail('INVALID', 'botId 必填')
    const path = normalizeMemoryPath(input.path)
    const kind = kindOfPath(path)
    const content = typeof input.content === 'string' ? input.content : ''
    const summary = String(input.summary || '').trim()
    if (!summary) throw fail('INVALID', '记忆写入必须有 summary')
    assertEnum(input.actorKind, ACTOR_KINDS, 'actorKind')
    const causeKind = input.causeKind || 'write'
    assertEnum(causeKind, CAUSE_KINDS, 'causeKind')
    const state = input.state || 'inferred'
    assertEnum(state, MEMORY_STATES, 'state')
    // 来源结构化（ADR-0009 v2 §9.2）：字符串兼容旧格式并规范成 {kind:'legacy',id}；非法结构直接拒绝。
    const sources = normalizeSources(input.sources)
    // 存在性校验：evidence/decision/doc/session 必须指向本项目真实对象，否则拒绝（不能只存 JSON）。
    assertSourceRefs(db, sources)
    const tags = Array.isArray(input.tags) ? input.tags : []
    const confidence = input.confidence === undefined || input.confidence === null ? null
      : Math.min(1, Math.max(0, Number(input.confidence)))
    const reviewedBy = input.reviewedBy ? String(input.reviewedBy) : null
    const reviewedAt = input.reviewedAt ? String(input.reviewedAt) : null
    const statusReason = input.statusReason ? String(input.statusReason) : null
    // ADR-0009 §10：verified 记忆必须有审核人；没审核人的只能停在 inferred/observed。
    if (state === 'verified' && !reviewedBy) {
      throw fail('INVALID', 'verified 记忆必须提供 reviewedBy（审核人）')
    }
    const at = nowAt(db)
    const hash = sha256(content)

    let entry = entryRow(botId, path)
    if (input.expectedVersion !== undefined && input.expectedVersion !== null) {
      if (!entry || Number(entry.current_version) !== Number(input.expectedVersion)) {
        throw fail('MEMORY_VERSION_CONFLICT', '记忆版本冲突：期望 v' + input.expectedVersion
          + '，实际 v' + (entry ? entry.current_version : 0), {
            path, expected: Number(input.expectedVersion), actual: entry ? Number(entry.current_version) : 0,
          })
      }
    }
    if (!entry) {
      const id = newId('bme')
      raw.prepare(
        `INSERT INTO ${TABLES.entries}(id,project_id,bot_id,path,kind,title,summary,tags_json,current_version,state,confidence,reviewed_by,reviewed_at,status_reason,archived_at,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(id, db.projectId, botId, path, kind, input.title || null, summary, jsonText(tags), 0, state,
        confidence, reviewedBy, reviewedAt, statusReason, null, at, at)
      entry = entryRow(botId, path)
    }

    const nextVersion = Number(entry.current_version) + 1
    const versionId = newId('bmv')
    raw.prepare(
      `INSERT INTO ${TABLES.versions}(id,project_id,entry_id,version,content,summary,sources_json,actor_kind,actor_id,cause_kind,cause_id,label,content_hash,state,confidence,reviewed_by,reviewed_at,status_reason,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(versionId, db.projectId, entry.id, nextVersion, content, summary, jsonText(sources),
      input.actorKind, String(input.actorId || 'unknown'), causeKind, input.causeId || null,
      input.label || null, hash, state, confidence, reviewedBy, reviewedAt, statusReason, at)

    raw.prepare(
      `UPDATE ${TABLES.entries}
       SET current_version=?, summary=?, tags_json=?, state=?, confidence=?, reviewed_by=?, reviewed_at=?, status_reason=?,
           updated_at=?, archived_at=NULL, entry_revision=COALESCE(entry_revision,0)+1
       WHERE id=?`
    ).run(nextVersion, summary, jsonText(tags), state, confidence, reviewedBy, reviewedAt, statusReason, at, entry.id)

    // FTS 是可重建索引：删旧行再插新行，保持一个 entry 一条索引。
    raw.prepare(`DELETE FROM ${TABLES.fts} WHERE entry_id=?`).run(entry.id)
    raw.prepare(
      `INSERT INTO ${TABLES.fts}(entry_id,project_id,bot_id,path,title,content) VALUES (?,?,?,?,?,?)`
    ).run(entry.id, db.projectId, botId, path, input.title || '', content)

    const nextEntry = entryRow(botId, path)
    const eventKind = causeKind === 'restore' ? EVENT_KINDS.restore : causeKind === 'review' ? EVENT_KINDS.review : EVENT_KINDS.write
    const event = db.appendEvent({
      kind: eventKind,
      actorSession: input.actorKind === 'bot' ? String(input.actorId) : null,
      role: 'bot-memory',
      subjectType: 'bot_memory_entry',
      subjectId: entry.id,
      payload: {
        botId, path, kind, version: nextVersion, contentHash: hash,
        entryRevision: Number(nextEntry.entry_revision || 0),
        actorKind: input.actorKind, actorId: input.actorId, causeKind,
        causeId: input.causeId || null, summary, state,
      },
    })
    return { entry: rowToEntry(entryRow(botId, path)), version: rowToVersion(versionRow(entry.id, nextVersion)), event }
  })

  /** 恢复旧版本 = 以旧正文写入一个新版本（不改历史）。 */
  const restore = (input) => {
    const from = readVersion(input.botId, input.path, input.version)
    if (!from) throw fail('MEMORY_VERSION_NOT_FOUND', '要恢复的记忆版本不存在：' + input.path + ' v' + input.version)
    return write({
      botId: input.botId,
      path: input.path,
      content: from.content,
      summary: input.summary || ('restore from v' + from.version),
      sources: input.sources || from.sources,
      actorKind: input.actorKind,
      actorId: input.actorId,
      causeKind: 'restore',
      causeId: from.id,
      state: input.state || from.state,
      title: input.title,
      tags: input.tags,
      label: input.label,
      expectedVersion: input.expectedVersion,
    })
  }

  /**
   * 软归档：保留所有版本，从有效检索与注入中移除；entryRevision +1；
   * ADR-0012：同一路径的待审提案立即 invalidated（不删除，不自动恢复），已有读取回执失效。
   */
  const archive = (input) => db.tx(() => {
    const path = normalizeMemoryPath(input.path)
    const entry = entryRow(input.botId, path)
    if (!entry) throw fail('MEMORY_NOT_FOUND', '记忆条目不存在：' + path)
    const at = nowAt(db)
    const nextRevision = Number(entry.entry_revision || 0) + 1
    raw.prepare(`UPDATE ${TABLES.entries} SET archived_at=?, updated_at=?, entry_revision=? WHERE id=?`).run(at, at, nextRevision, entry.id)
    raw.prepare(`DELETE FROM ${TABLES.fts} WHERE entry_id=?`).run(entry.id)
    const pendingRows = raw.prepare(`SELECT id FROM ${TABLES.proposals} WHERE project_id=? AND bot_id=? AND path=? AND status='pending'`).all(db.projectId, input.botId, path)
    raw.prepare(
      `UPDATE ${TABLES.proposals} SET status='invalidated', conflict_status='invalidated', invalidated_at=?, invalidated_reason='entry-archived',
         decided_by='system:archived', decided_at=? WHERE project_id=? AND bot_id=? AND path=? AND status='pending'`
    ).run(at, at, db.projectId, input.botId, path)
    const invalidatedProposalIds = pendingRows.map((row) => row.id)
    invalidateReadRefs(db, { botId: input.botId, path, nowIso: at }, 'entry-archived')
    const event = db.appendEvent({
      kind: EVENT_KINDS.archive,
      at,
      role: 'bot-memory',
      subjectType: 'bot_memory_entry',
      subjectId: entry.id,
      payload: {
        botId: input.botId, path, actorKind: input.actorKind, actorId: input.actorId, reason: input.reason || '',
        entryRevision: nextRevision, invalidatedProposalIds,
      },
    })
    for (const id of invalidatedProposalIds) {
      db.appendEvent({
        kind: EVENT_KINDS.proposalInvalidate,
        at,
        role: 'bot-memory',
        subjectType: 'bot_memory_proposal',
        subjectId: id,
        payload: { botId: input.botId, path, reason: 'entry-archived', entryRevision: nextRevision },
      })
    }
    return { entry: rowToEntry(entryRow(input.botId, path)), event, invalidatedProposalIds }
  })

  /** ADR-0012：显式取消归档（独立操作）。只清 archived_at 并递增修订号；旧提案与旧回执不复活。 */
  const unarchive = (input) => db.tx(() => {
    const path = normalizeMemoryPath(input.path)
    const entry = entryRow(input.botId, path)
    if (!entry) throw fail('MEMORY_NOT_FOUND', '记忆条目不存在：' + path)
    if (!entry.archived_at) return { entry: rowToEntry(entry), changed: false }
    const at = nowAt(db)
    const nextRevision = Number(entry.entry_revision || 0) + 1
    raw.prepare(`UPDATE ${TABLES.entries} SET archived_at=NULL, updated_at=?, entry_revision=? WHERE id=?`).run(at, nextRevision, entry.id)
    const current = versionRow(entry.id, Number(entry.current_version))
    if (current) {
      raw.prepare(`DELETE FROM ${TABLES.fts} WHERE entry_id=?`).run(entry.id)
      raw.prepare(`INSERT INTO ${TABLES.fts}(entry_id,project_id,bot_id,path,title,content) VALUES (?,?,?,?,?,?)`)
        .run(entry.id, db.projectId, input.botId, path, entry.title || '', current.content)
    }
    const event = db.appendEvent({
      kind: EVENT_KINDS.unarchive,
      at,
      role: 'bot-memory',
      subjectType: 'bot_memory_entry',
      subjectId: entry.id,
      payload: { botId: input.botId, path, actorKind: input.actorKind, actorId: input.actorId, reason: input.reason || '', entryRevision: nextRevision },
    })
    return { entry: rowToEntry(entryRow(input.botId, path)), changed: true, event }
  })

  /**
   * ADR-0012：仅变更复核信息也生成新版本（同正文），递增 entryRevision；
   * 渲染器按版本/复核元数据刷新，因此 v7→v8 仅复核变化也必须能被发现。
   */
  const review = (input) => db.tx(() => {
    const path = normalizeMemoryPath(input.path)
    const entry = entryRow(input.botId, path)
    if (!entry) throw fail('MEMORY_NOT_FOUND', '记忆条目不存在：' + path)
    if (entry.archived_at) throw fail('MEMORY_ENTRY_ARCHIVED', '已归档条目不能复核；先显式取消归档：' + path, { path })
    const current = readVersion(input.botId, path)
    if (!current) throw fail('MEMORY_VERSION_NOT_FOUND', '当前版本不存在：' + path)
    const state = input.state || current.state
    assertEnum(state, MEMORY_STATES, 'state')
    const at = nowAt(db)
    return write({
      botId: input.botId,
      path,
      content: current.content,
      summary: input.summary || ('复核状态更新：' + state),
      sources: input.sources !== undefined ? input.sources : current.sources,
      tags: input.tags !== undefined ? input.tags : (entry.tags_json ? parseJson(entry.tags_json, []) : []),
      title: input.title !== undefined ? input.title : entry.title,
      state,
      confidence: input.confidence !== undefined ? input.confidence : current.confidence,
      reviewedBy: input.reviewedBy !== undefined ? input.reviewedBy : current.reviewedBy,
      reviewedAt: input.reviewedAt !== undefined ? input.reviewedAt : (input.reviewedBy !== undefined ? at : current.reviewedAt),
      statusReason: input.statusReason !== undefined ? input.statusReason : current.statusReason,
      actorKind: input.actorKind,
      actorId: input.actorId,
      causeKind: 'review',
      causeId: current.id,
      label: input.label,
      expectedVersion: input.expectedVersion,
    })
  })

  /** 重建 FTS（可重建索引，不是权威内容）。 */
  const rebuildFts = () => db.tx(() => {
    raw.prepare(`DELETE FROM ${TABLES.fts}`).run()
    const entries = raw.prepare(`SELECT * FROM ${TABLES.entries} WHERE project_id=? AND archived_at IS NULL`).all(db.projectId)
    let count = 0
    for (const entry of entries) {
      const current = versionRow(entry.id, Number(entry.current_version))
      if (!current) continue
      raw.prepare(
        `INSERT INTO ${TABLES.fts}(entry_id,project_id,bot_id,path,title,content) VALUES (?,?,?,?,?,?)`
      ).run(entry.id, db.projectId, entry.bot_id, entry.path, entry.title || '', current.content)
      count += 1
    }
    return { indexed: count }
  })

  /** 读路径来源复查：来源对象被删除/撤销/supersede 时返回 issues（不抛错，不改库）。 */
  const sourceIssues = (botId, path, version) => {
    const entry = entryRow(botId, path)
    if (!entry) return []
    const v = version === undefined || version === null ? Number(entry.current_version) : Number(version)
    const row = versionRow(entry.id, v)
    if (!row) return []
    const sources = parseJson(row.sources_json, [])
    return checkSourceRefs(db, sources).issues
  }

  return {
    listEntries,
    getEntry,
    readVersion,
    listVersions,
    write,
    restore,
    archive,
    unarchive,
    review,
    rebuildFts,
    sourceIssues,
  }
}
