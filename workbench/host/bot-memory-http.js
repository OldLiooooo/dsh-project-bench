// ADR-0009 §9.3 / §11 + ADR-0012：Bot 记忆面板 HTTP 接口（人操作，role=human）。
// 面板通过它列条目/读内容（含原文、现文、来源、提议差异与影响）/编辑/恢复/归档/取消归档/复核/
// 接受或拒绝提案；所有写操作以 human 身份走 application/memory-service.js 的权限门。
// 冲突返回 409 + 顶层 currentVersion / proposalId（同时保留 details），绝不报成功。
//
// client.js 对接建议（由 client.js 负责人接入）：
//   - GET /bot-memory?botId=..&path=..&proposalStatus=pending|all：
//       proposals[] 每项带 review{baseContent,currentContent,proposedContent,sources,sourceIssues,
//       risk,needsHuman,stale,expired,reasons,canAccept,proposer,impact}；
//       current 带 readRef/entryRevision/archived/sourceIssues/truncated。
//   - POST /bot-memory action=decide 冲突时 status=409，payload={ok:false,code:'MEMORY_VERSION_CONFLICT',
//       currentVersion, proposalId, details}；界面据此提示“已被他人修改，请重新读取后再提”。
//   - POST action=review {path,state,reviewedBy,summary,statusReason,confidence}；action=unarchive {path}。

import { createMemoryService } from '../application/memory-service.js'

/** 从查询/请求体取 botId（面板显式传入）。 */
function botIdOf(source) {
  return typeof source.botId === 'string' && source.botId ? source.botId : ''
}

const CONFLICT_CODES = new Set([
  'MEMORY_VERSION_CONFLICT', 'MEMORY_SOURCE_INVALID', 'MEMORY_READ_REF_INVALID', 'MEMORY_READ_REF_EXPIRED',
  'MEMORY_READ_REF_REQUIRED', 'MEMORY_PROPOSAL_EXPIRED', 'MEMORY_PROPOSAL_INVALIDATED', 'MEMORY_ENTRY_ARCHIVED',
  'MEMORY_PROPOSAL_DECIDED', 'MEMORY_SOURCE_UNKNOWN',
])

function statusOf(error) {
  const code = error && error.code ? String(error.code) : 'INVALID'
  if (code === 'PERMISSION_DENIED') return 403
  if (code === 'MEMORY_PROPOSAL_NOT_FOUND' || code === 'MEMORY_NOT_FOUND' || code === 'MEMORY_VERSION_NOT_FOUND') return 404
  if (CONFLICT_CODES.has(code)) return 409
  return 400
}

function sendFailure(sendJson, error) {
  const code = error && error.code ? String(error.code) : 'INVALID'
  const message = String(error && error.message ? error.message : error)
  const status = statusOf(error)
  const details = error && error.details && typeof error.details === 'object' ? error.details : {}
  const failure = { code, message, status, details }
  return sendJson(status, {
    ok: false, code, message, status, details,
    currentVersion: details.currentVersion !== undefined ? details.currentVersion : (error && error.currentVersion),
    proposalId: details.proposalId !== undefined ? details.proposalId : (error && error.proposalId),
    error: failure,
  })
}

function proposalsFor(db, svc, params) {
  const requested = params && params.proposalStatus !== undefined ? String(params.proposalStatus) : 'pending'
  if (requested === 'all' || requested === '*') return svc.proposals({ review: true })
  return svc.proposals({ status: requested || 'pending', review: true })
}

/** GET /bot-memory：返回某 Bot 的条目、可选某条的内容与版本历史、提案（含审查信息）。 */
export function handleBotMemoryGet(db, params, sendJson, sendError) {
  try {
    const botId = botIdOf(params)
    if (!botId) return sendError({ code: 'INVALID', message: 'botId 必填', status: 400 })
    const svc = createMemoryService(db, { role: 'human', actorId: 'panel', sessionId: 'panel', botId })
    const path = typeof params.path === 'string' && params.path ? params.path : undefined
    const result = {
      botId,
      entries: svc.list({ includeArchived: params.includeArchived === 'true' }),
      proposals: proposalsFor(db, svc, params),
    }
    if (path) {
      try {
        const read = svc.read(path)
        result.current = read.exists === false ? null : read
        result.missing = read.exists === false
        if (read.exists === false) result.absentReadRef = read.readRef
        result.history = svc.history(path, { limit: Number(params.limit) || 50 })
      } catch (error) {
        result.current = null
        result.history = []
        result.error = String(error && error.message ? error.message : error)
      }
    }
    return sendJson(200, result)
  } catch (error) {
    return sendFailure(sendJson, error)
  }
}

/** POST /bot-memory：action = write | restore | archive | unarchive | review | decide。 */
export function handleBotMemoryPost(db, body, sendJson, sendError) {
  const input = body && typeof body === 'object' ? body : {}
  const botId = botIdOf(input)
  if (!botId) return sendError({ code: 'INVALID', message: 'botId 必填', status: 400 })
  const svc = createMemoryService(db, { role: 'human', actorId: String(input.actorId || 'panel'), sessionId: String(input.actorId || 'panel'), botId })
  const action = String(input.action || '')
  const now = input.now !== undefined ? input.now : undefined
  try {
    if (action === 'write') {
      const result = svc.write({
        path: String(input.path || ''),
        content: typeof input.content === 'string' ? input.content : '',
        summary: String(input.summary || ''),
        sources: Array.isArray(input.sources) ? input.sources : [],
        tags: Array.isArray(input.tags) ? input.tags : [],
        state: input.state || 'inferred',
        confidence: input.confidence,
        reviewedBy: input.reviewedBy,
        reviewedAt: input.reviewedAt,
        statusReason: input.statusReason,
        title: input.title,
        expectedVersion: input.expectedVersion,
        now,
      })
      return sendJson(200, { ok: true, entry: result.entry, version: result.version })
    }
    if (action === 'restore') {
      const result = svc.restore({ path: String(input.path || ''), version: Number(input.version), summary: input.summary, expectedVersion: input.expectedVersion })
      return sendJson(200, { ok: true, entry: result.entry, version: result.version })
    }
    if (action === 'archive') {
      const result = svc.archive({ path: String(input.path || ''), reason: input.reason })
      return sendJson(200, { ok: true, entry: result.entry, invalidatedProposalIds: result.invalidatedProposalIds || [] })
    }
    if (action === 'unarchive') {
      const result = svc.unarchive({ path: String(input.path || ''), reason: input.reason })
      return sendJson(200, { ok: true, entry: result.entry, changed: Boolean(result.changed) })
    }
    if (action === 'review') {
      const result = svc.review({
        path: String(input.path || ''),
        state: input.state,
        summary: input.summary,
        reviewedBy: input.reviewedBy,
        reviewedAt: input.reviewedAt,
        statusReason: input.statusReason,
        confidence: input.confidence,
        expectedVersion: input.expectedVersion,
        now,
      })
      return sendJson(200, { ok: true, entry: result.entry, version: result.version })
    }
    if (action === 'decide') {
      const result = svc.decide({ id: String(input.id || ''), decision: String(input.decision || 'accept'), decidedBy: input.decidedBy, now })
      return sendJson(200, { ok: true, conflict: false, proposal: result.proposal, version: result.writeResult && result.writeResult.version })
    }
    return sendError({ code: 'INVALID', message: '未知 action: ' + action, status: 400 })
  } catch (error) {
    return sendFailure(sendJson, error)
  }
}
