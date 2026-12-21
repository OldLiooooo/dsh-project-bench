// workbench/memory/proposals.js
// ADR-0009 §9.3 + ADR-0012（读、写与审核）：
//   - 新提案必须携带服务端签发的 readRef（绑定项目/Bot/会话/Run/角色/任职代次/路径/
//     baseVersion/entryRevision/contentHash）；基准、类别、来源、正文指纹、Run 一起参与去重。
//   - 接受时在同一事务内核对项目、Bot、路径、提案状态、基准、修订号、归档、来源；不一致一律不写。
//   - 旧 API（无 readRef）保留兼容：只允许显式人工（或低风险经验类的主会话）手动接受，
//     仍校验基准版本/归档/来源；它不会获得新提案的 CAS 保护，也不能用于自动采纳。
// 层：memory — 记忆提案队列。

import { newId, nowIso, sha256, jsonText, parseJson } from '../host/util.js'
import { fail } from '../host/db.js'
import { TABLES, EVENT_KINDS, PROPOSAL_TTL_MS } from './constants.js'
import { normalizeMemoryPath } from './paths.js'
import { normalizeSources } from './sources.js'
import {
  ensureMemorySchema, resolveNowMs, validateReadRef, getReadRef,
  buildSourceBindings, verifyProposalSources, proposeRiskPolicy, describeProposalForReview,
} from './consistency.js'

function requireDb(db) {
  if (!db || !db.db || !db.projectId) throw fail('INVALID', '记忆提案需要已初始化的 ProjectDb')
  return db
}

function numOrUndef(value) {
  return value === null || value === undefined ? undefined : Number(value)
}

export function rowToProposal(row) {
  if (!row) return undefined
  const policy = proposeRiskPolicy(row.category || 'experience')
  return {
    id: row.id,
    botId: row.bot_id,
    runSessionId: row.run_session_id,
    path: row.path,
    content: row.content,
    summary: row.summary,
    sources: parseJson(row.sources_json, []),
    contentHash: row.content_hash,
    status: row.status,
    category: row.category || 'experience',
    baseVersion: numOrUndef(row.base_version),
    expectedVersion: numOrUndef(row.expected_version),
    conflictStatus: row.conflict_status || 'none',
    supersededBy: row.superseded_by || undefined,
    acceptedVersion: numOrUndef(row.accepted_version),
    decidedBy: row.decided_by || undefined,
    decidedAt: row.decided_at || undefined,
    createdAt: row.created_at,
    // ADR-0012 新字段
    readRef: row.read_ref || undefined,
    legacy: row.read_ref === null || row.read_ref === undefined,
    verifiedBasis: Boolean(row.read_ref),
    entryRevision: numOrUndef(row.entry_revision),
    baseContentHash: row.base_content_hash || undefined,
    actorRole: row.actor_role || undefined,
    actorId: row.actor_id || undefined,
    dshSessionId: row.dsh_session_id || undefined,
    appointmentGeneration: numOrUndef(row.appointment_generation),
    sourceBindings: parseJson(row.source_bindings_json, []),
    invalidatedAt: row.invalidated_at || undefined,
    invalidatedReason: row.invalidated_reason || undefined,
    expiresAt: row.expires_at || undefined,
    risk: policy,
    requiresHuman: Boolean(policy.requiresHuman || row.path === 'soul'),
  }
}

function currentEntryVersion(db, botId, path) {
  const row = db.db.prepare(
    `SELECT current_version FROM ${TABLES.entries} WHERE project_id=? AND bot_id=? AND path=?`
  ).get(db.projectId, botId, path)
  return row ? Number(row.current_version) : 0
}

function readRow(db, id) {
  return db.db.prepare(`SELECT * FROM ${TABLES.proposals} WHERE id=? AND project_id=?`).get(id, db.projectId)
}

/** 读取单条提案（含审查所需的服务端信息）。 */
export function getProposal(db, id, options = {}) {
  requireDb(db)
  ensureMemorySchema(db)
  const row = readRow(db, id)
  if (!row) return undefined
  const proposal = rowToProposal(row)
  return options.review ? { ...proposal, review: describeProposalForReview(db, row, options) } : proposal
}

/**
 * Run 提交候选提案。
 * 新路径必须给 readRef（服务端读取回执）；无 readRef 的调用被标记为 legacy（兼容旧 API）。
 */
export function createProposal(db, input = {}) {
  requireDb(db)
  ensureMemorySchema(db)
  const botId = String(input.botId || '')
  const runSessionId = String(input.runSessionId || '')
  if (!botId || !runSessionId) throw fail('INVALID', 'botId 与 runSessionId 必填')
  const path = normalizeMemoryPath(input.path)
  const content = typeof input.content === 'string' ? input.content : ''
  const summary = String(input.summary || '').trim()
  if (!summary) throw fail('INVALID', '记忆提案必须有 summary')
  const policy = proposeRiskPolicy(input.category)
  const sources = normalizeSources(input.sources)
  const hash = sha256(content)
  const atMs = resolveNowMs(db, input.now)
  const at = new Date(atMs).toISOString()

  const hasRef = input.readRef !== undefined && input.readRef !== null && String(input.readRef).trim() !== ''
  let readRefId = null
  let baseVersion
  let expectedVersion
  let entryRevision = null
  let baseContentHash = null
  let actorRole
  let actorId
  let dshSessionId
  let appointmentGeneration = null
  let expiresAt = null
  let refRow = null

  if (hasRef) {
    readRefId = String(input.readRef).trim()
    const sessionId = input.dshSessionId || input.sessionId || runSessionId
    actorRole = input.actorRole || input.role || 'run'
    const expected = { botId, path, sessionId, role: actorRole }
    if (input.runId !== undefined) expected.runId = input.runId
    const checked = validateReadRef(db, readRefId, expected, { now: atMs })
    if (!checked.ok) {
      throw fail(checked.code, '读取回执不可用于本次提案：' + checked.reason + (checked.field ? '（' + checked.field + ' 不匹配）' : ''), {
        reason: checked.reason, field: checked.field, readRef: readRefId, path, botId,
      })
    }
    refRow = checked.ref
    if (refRow.kind === 'archived') {
      throw fail('MEMORY_ENTRY_ARCHIVED', '目标已归档，不能作为新提案基准；请显式取消归档并重新读取：' + path, { path, readRef: readRefId })
    }
    if (refRow.kind === 'absent') {
      baseVersion = 0
      entryRevision = 0
      baseContentHash = null
    } else {
      baseVersion = refRow.baseVersion === null || refRow.baseVersion === undefined ? 0 : Number(refRow.baseVersion)
      entryRevision = refRow.entryRevision === null || refRow.entryRevision === undefined ? 0 : Number(refRow.entryRevision)
      baseContentHash = refRow.contentHash || null
    }
    expectedVersion = baseVersion
    actorId = String(input.actorId || runSessionId)
    dshSessionId = refRow.dshSessionId || String(sessionId)
    appointmentGeneration = refRow.appointmentGeneration
    const ttl = Number.isFinite(Number(input.proposalTtlMs)) && Number(input.proposalTtlMs) > 0 ? Number(input.proposalTtlMs) : PROPOSAL_TTL_MS
    expiresAt = new Date(atMs + ttl).toISOString()
  } else {
    // 旧 API 兼容：无读取回执，按调用时的当前版本作为基准；显式标记 legacy。
    const currentVersion = currentEntryVersion(db, botId, path)
    baseVersion = input.baseVersion !== undefined && input.baseVersion !== null ? Number(input.baseVersion) : currentVersion
    expectedVersion = input.expectedVersion !== undefined && input.expectedVersion !== null ? Number(input.expectedVersion) : baseVersion
    actorRole = input.actorRole || input.role || (input.actorKind === 'human' ? 'human' : 'run')
    actorId = String(input.actorId || runSessionId)
    dshSessionId = String(input.dshSessionId || runSessionId)
  }

  // 服务端固定来源版本/状态；查不到直接拒绝。
  const bindings = buildSourceBindings(db, sources)
  const sourcesHash = sha256(jsonText(sources))
  const dedupeKey = hasRef
    ? sha256(jsonText({
        v: 2, projectId: db.projectId, botId, runSessionId, path, contentHash: hash, category: policy.category,
        baseVersion, entryRevision, baseContentHash: baseContentHash || null, sourcesHash, readRef: readRefId,
      }))
    : null

  return db.tx(() => {
    let existing
    if (hasRef) {
      existing = db.db.prepare(`SELECT * FROM ${TABLES.proposals} WHERE project_id=? AND dedupe_key=?`).get(db.projectId, dedupeKey)
    } else {
      existing = db.db.prepare(
        `SELECT * FROM ${TABLES.proposals} WHERE project_id=? AND bot_id=? AND run_session_id=? AND path=? AND content_hash=? AND read_ref IS NULL`
      ).get(db.projectId, botId, runSessionId, path, hash)
    }
    if (existing) return { proposal: rowToProposal(existing), deduped: true }

    const id = newId('bmp')
    db.db.prepare(
      `INSERT INTO ${TABLES.proposals}(id,project_id,bot_id,run_session_id,path,content,summary,sources_json,content_hash,status,category,base_version,expected_version,conflict_status,created_at,
         read_ref,entry_revision,base_content_hash,actor_role,actor_id,dsh_session_id,appointment_generation,source_bindings_json,expires_at,dedupe_key)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id, db.projectId, botId, runSessionId, path, content, summary, jsonText(sources), hash, 'pending', policy.category,
      baseVersion, expectedVersion, 'none', at,
      readRefId, entryRevision, baseContentHash, actorRole, actorId, dshSessionId, appointmentGeneration, jsonText(bindings), expiresAt, dedupeKey,
    )
    const event = db.appendEvent({
      kind: EVENT_KINDS.proposalCreate,
      at,
      actorSession: runSessionId,
      role: 'bot-memory',
      subjectType: 'bot_memory_proposal',
      subjectId: id,
      payload: {
        botId, runSessionId, path, contentHash: hash, summary, baseVersion,
        readRef: readRefId || undefined, entryRevision: entryRevision === null ? undefined : entryRevision,
        category: policy.category, risk: policy.risk, requiresHuman: policy.requiresHuman || path === 'soul',
        legacy: !hasRef, sources: sources.length, expiresAt: expiresAt || undefined,
      },
    })
    return { proposal: rowToProposal(readRow(db, id)), deduped: false, event }
  })
}

/** 列出提案（默认全部状态；由调用方按需过滤）。 */
export function listProposals(db, botId, options = {}) {
  requireDb(db)
  ensureMemorySchema(db)
  let sql = `SELECT * FROM ${TABLES.proposals} WHERE project_id=? AND bot_id=?`
  const params = [db.projectId, botId]
  if (options.status) { sql += ' AND status=?'; params.push(options.status) }
  if (options.runSessionId) { sql += ' AND run_session_id=?'; params.push(options.runSessionId) }
  if (options.path) { sql += ' AND path=?'; params.push(options.path) }
  sql += ' ORDER BY created_at DESC'
  return db.db.prepare(sql).all(...params).map(rowToProposal)
}

/**
 * 接受/拒绝提案。冲突不再静默成功：
 *   - 版本/修订/归档冲突：code=MEMORY_VERSION_CONFLICT，details 含 currentVersion + proposalId + 归档/修订信息；
 *   - 来源失效：code=MEMORY_SOURCE_INVALID；读取回执过期/失效：MEMORY_READ_REF_EXPIRED / MEMORY_READ_REF_INVALID；
 *   - 旧提案（无 readRef）只在人工/低风险主会话显式接受时按旧规则核对基准；仍会检查归档与来源。
 * 默认返回 { conflict:true, code, details, ... }（与旧 API 的返回式冲突兼容）；service 层再转成抛出/409。
 */
export function decideProposal(db, input = {}, acceptCallback, options = {}) {
  requireDb(db)
  ensureMemorySchema(db)
  const rawDecision = input.decision === undefined || input.decision === null ? 'accept' : String(input.decision)
  const decision = ['reject', 'rejected'].includes(rawDecision) ? 'rejected' : ['accept', 'accepted'].includes(rawDecision) ? 'accepted' : null
  if (!decision) throw fail('INVALID', '未知的提案裁决：' + rawDecision)
  return db.tx(() => {
    const row = readRow(db, input.id)
    if (!row) throw fail('MEMORY_PROPOSAL_NOT_FOUND', '记忆提案不存在')
    const atMs = resolveNowMs(db, input.now)
    const at = new Date(atMs).toISOString()
    const decidedBy = String(input.decidedBy || input.actorId || 'unknown')
    let writeResult
    let acceptedVersion = null

    if (row.status !== 'pending') {
      if (decision === 'accepted' && row.status === 'invalidated') {
        // 归档/过期/来源失效后的旧提案永远不能复活；保留原状态，只补一条冲突审计。
        const code = row.invalidated_reason === 'source-invalidated' ? 'MEMORY_SOURCE_INVALID' : 'MEMORY_VERSION_CONFLICT'
        const details = {
          proposalId: row.id, status: row.status, invalidatedReason: row.invalidated_reason || 'invalidated',
          archived: row.invalidated_reason === 'entry-archived' || undefined,
          currentVersion: currentEntryVersion(db, row.bot_id, row.path), reason: row.invalidated_reason || 'invalidated',
        }
        return { conflict: true, code, message: '提案已失效（' + (row.invalidated_reason || 'invalidated') + '），不能采纳；请重新读取后重提', details, proposal: rowToProposal(row), writeResult: null }
      }
      throw fail('MEMORY_PROPOSAL_DECIDED', '提案已被处理：' + row.status)
    }

    const entryRow = db.db.prepare(`SELECT * FROM ${TABLES.entries} WHERE project_id=? AND bot_id=? AND path=?`).get(db.projectId, row.bot_id, row.path)
    const currentVersion = entryRow ? Number(entryRow.current_version) : 0
    const currentRevision = entryRow ? Number(entryRow.entry_revision || 0) : 0

    const finishConflict = (code, message, details, mode) => {
      if (mode === 'invalidated') {
        db.db.prepare(
          `UPDATE ${TABLES.proposals} SET status='invalidated', conflict_status='invalidated', invalidated_at=?, invalidated_reason=?,
             decided_by=?, decided_at=? WHERE id=? AND status='pending'`
        ).run(at, details.reason || 'invalidated', 'system:' + (details.reason || 'invalidated'), at, row.id)
      } else if (mode === 'conflict') {
        db.db.prepare(`UPDATE ${TABLES.proposals} SET conflict_status='conflict' WHERE id=? AND status='pending'`).run(row.id)
      }
      const event = db.appendEvent({
        kind: EVENT_KINDS.proposalDecide,
        at,
        actorSession: input.actorKind === 'bot' ? String(input.actorId || '') : null,
        role: 'bot-memory',
        subjectType: 'bot_memory_proposal',
        subjectId: row.id,
        payload: {
          botId: row.bot_id, path: row.path, decision: mode === 'invalidated' ? 'invalidated' : 'conflict',
          code, reason: details.reason, baseVersion: numOrUndef(row.base_version), currentVersion,
          baseEntryRevision: numOrUndef(row.entry_revision), currentEntryRevision: currentRevision,
          proposalId: row.id, readRef: row.read_ref || undefined,
        },
      })
      return {
        conflict: true, code, message,
        details: { ...details, proposalId: row.id, currentVersion },
        proposal: rowToProposal(readRow(db, row.id)), writeResult: null, event,
      }
    }

    if (decision === 'accepted') {
      const isStrict = Boolean(row.read_ref)
      if (isStrict) {
        // 1) 提案本身有效期
        if (row.expires_at && Date.parse(row.expires_at) <= atMs) {
          return finishConflict('MEMORY_PROPOSAL_EXPIRED', '提案已过期，请重新读取当前版本后重提', { reason: 'proposal-expired', currentVersion, archived: Boolean(entryRow && entryRow.archived_at) }, 'invalidated')
        }
        // 2) 读取回执仍然有效（项目/Bot/会话/角色/任职代次/成员/TTL）
        const checked = validateReadRef(db, row.read_ref, {
          botId: row.bot_id, path: row.path, role: row.actor_role || undefined,
          sessionId: row.dsh_session_id || undefined,
        }, { now: atMs })
        if (!checked.ok) {
          return finishConflict(checked.code, '提案的读取回执已失效：' + checked.reason + '，请重新读取当前版本后重提', {
            reason: checked.reason, field: checked.field, readRef: row.read_ref,
            currentVersion, archived: Boolean(entryRow && entryRow.archived_at),
          }, checked.code === 'MEMORY_READ_REF_REQUIRED' ? 'conflict' : 'invalidated')
        }
        const ref = checked.ref
        // 3) 归档：归档旧提案不复活
        if (entryRow && entryRow.archived_at) {
          return finishConflict('MEMORY_VERSION_CONFLICT', '记忆条目已归档，旧提案不能复活它', {
            reason: 'entry-archived', archived: true, currentVersion, currentEntryRevision: currentRevision,
            baseVersion: numOrUndef(row.base_version), baseEntryRevision: numOrUndef(row.entry_revision),
          }, 'invalidated')
        }
        if (ref.kind === 'absent') {
          if (entryRow) {
            return finishConflict('MEMORY_VERSION_CONFLICT', '新建提案的目标路径已存在（含已归档条目不能当新建），请重新读取后重提', {
              reason: 'entry-created', archived: false, currentVersion, currentEntryRevision: currentRevision,
              baseVersion: 0, baseEntryRevision: 0,
            }, 'conflict')
          }
        } else {
          if (!entryRow) {
            return finishConflict('MEMORY_VERSION_CONFLICT', '提案依据的条目已不存在', {
              reason: 'entry-missing', archived: false, currentVersion: 0, currentEntryRevision: 0,
              baseVersion: numOrUndef(row.base_version), baseEntryRevision: numOrUndef(row.entry_revision),
            }, 'conflict')
          }
          const currentHash = (() => {
            try {
              const v = db.db.prepare(`SELECT content_hash FROM ${TABLES.versions} WHERE entry_id=? AND version=?`).get(entryRow.id, currentVersion)
              return v ? v.content_hash : undefined
            } catch { return undefined }
          })()
          const versionMismatch = Number(entryRow.current_version) !== Number(row.base_version)
          const revisionMismatch = row.entry_revision !== null && row.entry_revision !== undefined && Number(entryRow.entry_revision || 0) !== Number(row.entry_revision)
          const hashMismatch = Boolean(row.base_content_hash) && Boolean(currentHash) && row.base_content_hash !== currentHash
          if (versionMismatch || revisionMismatch || hashMismatch) {
            return finishConflict('MEMORY_VERSION_CONFLICT', '记忆版本冲突：提案基于 v' + row.base_version + '（修订 ' + row.entry_revision + '），当前已是 v' + entryRow.current_version + '（修订 ' + currentRevision + '）；请重新读取后重提', {
              reason: versionMismatch ? 'base-version-mismatch' : revisionMismatch ? 'entry-revision-mismatch' : 'content-hash-mismatch',
              baseVersion: numOrUndef(row.base_version), currentVersion, baseEntryRevision: numOrUndef(row.entry_revision),
              currentEntryRevision: currentRevision, archived: false,
            }, 'conflict')
          }
        }
      } else {
        // legacy：无回执的旧提案。仍核对归档与基准版本（旧测试约定返回 conflict:true）。
        if (entryRow && entryRow.archived_at) {
          return finishConflict('MEMORY_VERSION_CONFLICT', '记忆条目已归档，旧提案不能复活它', {
            reason: 'entry-archived', archived: true, currentVersion, currentEntryRevision: currentRevision,
            baseVersion: numOrUndef(row.base_version), baseEntryRevision: null,
          }, 'invalidated')
        }
        const base = numOrUndef(row.base_version)
        if (base !== undefined && base !== null) {
          const effectiveCurrent = entryRow ? Number(entryRow.current_version) : 0
          if (effectiveCurrent !== Number(base)) {
            return finishConflict('MEMORY_VERSION_CONFLICT', 'base_version 冲突：提案基于 v' + base + '，当前已是 v' + effectiveCurrent + '；请重新读取后重提', {
              reason: 'base-version-mismatch', baseVersion: Number(base), currentVersion: effectiveCurrent,
              baseEntryRevision: null, currentEntryRevision: currentRevision, archived: false, legacy: true,
            }, 'conflict')
          }
        }
      }

      // 4) 来源：固定版本/状态必须仍一致，且当前仍有效
      const sources = parseJson(row.sources_json, [])
      const bindings = parseJson(row.source_bindings_json, [])
      const sourceCheck = verifyProposalSources(db, sources, bindings)
      if (!sourceCheck.ok) {
        return finishConflict('MEMORY_SOURCE_INVALID', '提案来源已失效或发生变化，不能采纳：' + sourceCheck.issues.map((it) => (it.kind || '') + ':' + (it.id || '') + '(' + it.reason + ')').join('，'), {
          reason: 'source-invalidated', issues: sourceCheck.issues, currentVersion, archived: false,
        }, 'invalidated')
      }

      if (typeof acceptCallback !== 'function') throw fail('INVALID', '接受提案需要 write 回调')
      writeResult = acceptCallback({
        botId: row.bot_id,
        path: row.path,
        content: row.content,
        summary: row.summary,
        sources,
        category: row.category || 'experience',
        actorKind: input.actorKind || 'bot',
        actorId: input.actorId || 'main',
        causeKind: 'proposal',
        causeId: row.id,
        state: input.state || 'inferred',
        tags: input.tags,
        title: input.title,
        // 供 store/proposal 审计追溯（store.write 忽略未知字段）
        readRef: row.read_ref || undefined,
        entryRevision: row.entry_revision === null || row.entry_revision === undefined ? undefined : Number(row.entry_revision),
      })
      acceptedVersion = writeResult && writeResult.version ? writeResult.version.version : null
      db.db.prepare(
        `UPDATE ${TABLES.proposals} SET status='accepted', decided_by=?, decided_at=?, accepted_version=?, conflict_status='none' WHERE id=? AND status='pending'`
      ).run(decidedBy, at, acceptedVersion, row.id)
      // 接受后：同 bot/path 的其它 pending 提案被 supersede（保留可查，不删除）。
      db.db.prepare(
        `UPDATE ${TABLES.proposals} SET status='rejected', conflict_status='superseded', superseded_by=?, decided_by='system:superseded', decided_at=?
         WHERE project_id=? AND bot_id=? AND path=? AND status='pending' AND id<>?`
      ).run(row.id, at, db.projectId, row.bot_id, row.path, row.id)
    } else {
      db.db.prepare(
        `UPDATE ${TABLES.proposals} SET status='rejected', decided_by=?, decided_at=?, accepted_version=NULL, conflict_status=COALESCE(conflict_status,'none') WHERE id=? AND status='pending'`
      ).run(decidedBy, at, row.id)
    }

    const event = db.appendEvent({
      kind: EVENT_KINDS.proposalDecide,
      at,
      actorSession: input.actorKind === 'bot' ? String(input.actorId || '') : null,
      role: 'bot-memory',
      subjectType: 'bot_memory_proposal',
      subjectId: row.id,
      payload: {
        botId: row.bot_id, runSessionId: row.run_session_id, path: row.path, decision, decidedBy, acceptedVersion,
        readRef: row.read_ref || undefined, baseVersion: numOrUndef(row.base_version),
        baseEntryRevision: numOrUndef(row.entry_revision), legacy: !row.read_ref,
        acceptedEntryRevision: writeResult && writeResult.entry ? writeResult.entry.entryRevision : undefined,
      },
    })
    return { conflict: false, proposal: rowToProposal(readRow(db, row.id)), writeResult, event }
  })
}

export { describeProposalForReview, getReadRef }
