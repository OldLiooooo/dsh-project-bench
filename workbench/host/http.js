// 客户端数据通道（T2 host-api）：/project-workbench/api 前缀路由 + SSE 变更推送。
//
// 安全（DSH ≥0.2.2-rc.3 的模型，别再自己调鉴权）：
//   路由以 `auth: 'required'` 注册，Host/Origin 围栏与登录凭据由 WebServer + Connection 在**调用 handler 之前**
//   完成；准入通过的调用方身份以 handler 末尾的 `peer` 参数传进来（PeerScope，principal 固定于创建时）。
//   旧写法 `ctx.connection.requestRejection(req)` 与 `ctx.connection.identity(req)` 已被官方删除
//   （upgrade-guide/v0.2.2-rc.2/connection-page-peer），继续调用只会让每个请求 401。
//   这里仍然 fail-closed：拿不到 peer 就 401，不因为「宿主没给」而放行。
// POST 只接受人的面板操作（初始化/决策拍板/PM 绑定），agent 没有写入口。
import fs from 'node:fs'
import path from 'node:path'
import { projectError } from './registry.js'
import { initProject, resolveDecisionAction, bindPmSession, replayExports, pmEnsure, wakePm } from './project.js'
import { resolveIdentity, listIdentities } from './identity.js'
import { buildSnapshot, sliceDetail, docPreview, timelinePage } from './snapshot.js'
import { writeHandover, rotationCounter, latestHandover, requestRotation, clearRotationRequest } from './pm-rotation.js'
import { addNote, updateNote, closeNote } from './pm-notes.js'
import { completePmRotation } from './session-hooks.js'
import { markSessionStartInjection } from './context.js'
import { invalidateActorCache } from './orchestration.js'
import * as storeApi from './store.js'
import * as docsApi from './docs.js'
import { handleBotMemoryGet, handleBotMemoryPost } from './bot-memory-http.js'
import { handleControlRoomGet, handleAnomaliesGet, handleDeliveriesGet, handleControlPost } from './control-http.js'

export const API_PREFIX = '/project-workbench/api'
export const HEARTBEAT_MS = 25000
const MAX_BODY_BYTES = 64 * 1024

const GET_ROUTES = new Set(['/', '/projects', '/snapshot', '/slice', '/doc', '/timeline', '/events', '/identities', '/bot-memory', '/control-room', '/anomalies', '/deliveries'])
const POST_ROUTES = new Set(['/init', '/decision', '/pm', '/rotate-pm', '/notes', '/exports/replay', '/bot-memory', '/control'])

const STATUS_BY_CODE = {
  INVALID: 400,
  ANSWER_REQUIRED: 400,
  INVALID_ROOT: 400,
  MISSING_WORKSPACE: 400,
  MISSING_ROOT: 400,
  POLICY_INVALID: 400,
  UNAUTHORIZED: 401,
  NOT_REGISTERED_WORKSPACE: 403,
  FORBIDDEN: 403,
  NOT_PROJECT_SESSION: 403,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  CONFIRM_REQUIRED: 409,
  NOT_INITIALIZED: 409,
  DOC_FROZEN: 409,
  LEASE_HELD: 409,
  LEASE_FENCED: 409,
  DUPLICATE_ACTIVE_SESSION: 409,
  DUPLICATE_SLICE: 409,
  DUPLICATE_DOCUMENT: 409,
  DUPLICATE_EVIDENCE: 409,
  DUPLICATE_ARTIFACT: 409,
  OUT_OF_SCOPE_CHANGES: 409,
  GATE_STAGE_INVALID: 409,
  GATE_DELIVERABLE_INVALID: 409,
  GATE_PRECHECK_FAILED: 409,
  STALE_PRECHECK: 409,
  STALE_APPROVAL: 409,
  STALE_GATE_STAGE: 409,
  STALE_STAGE: 409,
  NO_EVIDENCE: 409,
  STAGE_DELIVERABLE_NOT_ALLOWED: 409,
  SELF_VERIFICATION_DENIED: 403,
  SLICE_VERIFIED_TERMINAL: 409,
  VERIFY_REQUIRES_SIGNER: 409,
  EXPORT_FAILED: 502,
  EXPORT_COLLISION: 409,
  MODEL_PAIRING_INVALID: 400,
  NO_COMMAND_EVIDENCE: 409,
  DELIVERY_ALREADY_OPEN: 409,
  SPAWN_FAILED: 502,
  DELIVERY_FAILED: 502,
  SESSION_UNREACHABLE: 409,
  PAYLOAD_TOO_LARGE: 413,
  PROJECT_DB_ERROR: 500,
  DATA_LAYER_UNAVAILABLE: 503,
  WORKSPACE_REGISTRY_UNAVAILABLE: 503,
  UNAVAILABLE: 503,
}

function statusOf(error) {
  if (error && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) return error.status
  const mapped = STATUS_BY_CODE[error?.code]
  return mapped || 500
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * 错误详情（v4）：旧实现只回 {code, message}，把「真正能修问题的东西」全丢了 ——
 * 门禁失败看不到 issues 原文、租约冲突看不到持有者、栅栏失效看不到 epoch 差、
 * 作用域越界看不到文件清单。于是面板只能显示一句看不懂的话，人只能去翻日志。
 *
 * 现在统一补三块：
 *   - details：领域错误自带的结构化明细（白名单字段，避免把内部对象/大数组丢给浏览器）；
 *   - issues：门禁/判据的逐条问题（原样，含 code/path/message/check）；
 *   - hints：把「下一步该做什么」变成机器可读的动作建议（replay_exports / resubmit_gate / …）。
 * 同时限制体积：宁可截断，也不让一个 5MB 的 issues 把响应撑爆。
 */
const MAX_ISSUES = 40
const MAX_DETAILS_CHARS = 6000
const DETAIL_KEYS = [
  'sliceId', 'sessionId', 'dshSessionId', 'docId', 'decisionId', 'approvalId', 'taskId',
  'holder', 'expiresAt', 'epoch', 'presented', 'gate', 'stage', 'currentStage', 'requestedStage',
  'submittedVersion', 'currentVersion', 'submittedHash', 'currentHash', 'files', 'batchId', 'allowedTypes',
  'attempt', 'failureCode', 'taskRolledBack', 'path', 'kind', 'uri', 'evidenceId', 'artifactId',
  // Bot 统一派单/成员管理：拒绝原因、可选替代者、停用影响等结构化说明。
  'reason', 'alternatives', 'supportedModes', 'targetBotId', 'mode', 'impact', 'pending', 'unifiedRuns',
  'requestId', 'requestKey', 'replayed', 'expectedRevision', 'currentRevision', 'botId', 'role',
  'ownerBotId', 'assignmentId', 'unifiedRuns', 'ready', 'blocked',
]

function trimIssues(issues) {
  if (!Array.isArray(issues)) return undefined
  return issues.slice(0, MAX_ISSUES).map(function (issue) {
    if (!issue || typeof issue !== 'object') return { message: String(issue) }
    const out = {}
    for (const key of ['code', 'path', 'message', 'check']) {
      if (issue[key] !== undefined && issue[key] !== null) out[key] = issue[key]
    }
    return out
  })
}

function pickDetails(error) {
  const details = error && error.details
  if (!details || typeof details !== 'object') return undefined
  const out = {}
  for (const key of DETAIL_KEYS) {
    if (details[key] !== undefined && details[key] !== null) out[key] = details[key]
  }
  if (Object.keys(out).length === 0) return undefined
  try {
    const text = JSON.stringify(out)
    if (text.length > MAX_DETAILS_CHARS) {
      return { truncated: true, chars: text.length, preview: text.slice(0, 400) + '…' }
    }
    return out
  } catch (serializeError) {
    return undefined
  }
}

/** 错误码 → 机器可读的下一步建议（面板可直接渲染成按钮）。 */
const HINTS_BY_CODE = {
  STALE_PRECHECK: [{ action: 'resubmit_gate', hint: '判据在提交后变了：重新 gate_submit 后再批准' }],
  STALE_APPROVAL: [{ action: 'resubmit_gate', hint: '提交内容已过期：重新 gate_submit 后再批准' }],
  STALE_GATE_STAGE: [{ action: 'resubmit_gate', hint: '门禁与当前阶段不再匹配：按当前阶段重新提交' }],
  STALE_STAGE: [{ action: 'inspect_stages', hint: '阶段表不合法（active 阶段数≠1）：先修复阶段表' }],
  GATE_PRECHECK_FAILED: [{ action: 'fix_issues', hint: '先修判据问题，再重新 gate_submit' }],
  LEASE_HELD: [{ action: 'wait_or_takeover', hint: '切片由其它会话持有：等其收工，或等租约过期后重新派活' }],
  LEASE_FENCED: [{ action: 'release_and_respawn', hint: '写作用域已换代（被抢占）：本会话不能再写，请释放并重新派活' }],
  OUT_OF_SCOPE_CHANGES: [{ action: 'review_diff', hint: '存在片外/跨切片改动：由 PM 决定接受（declare 策略）或回滚' }],
  SPAWN_FAILED: [{ action: 'retry_spawn', hint: '派活失败：任务已回滚为 pending，可直接重试或换切片' }],
  EXPORT_FAILED: [{ action: 'replay_exports', hint: '文件没落地：阶段/数据未回滚，用「重新生成导出」补偿' }],
  EXPORT_COLLISION: [{ action: 'move_target', hint: '导出目标上有一篇人工维护的正文：改 exportMap 路径或先移走，绝不覆盖' }],
  MODEL_PAIRING_INVALID: [{ action: 'fix_model', hint: 'provider 与 model 必须成对且匹配：缺一半或配对错误会让会话建得起来却跑不起来' }],
  NO_COMMAND_EVIDENCE: [{ action: 'add_command_evidence', hint: '用 evidence_add 记一条 kind=command 且 exitCode=0 的证据（命令原文 + 退出码），再重新 gate_submit' }],
  DELIVERY_ALREADY_OPEN: [{ action: 'reuse_delivery', hint: '该切片已有一条开放交付链：合并它或先关掉，不要重复收尾' }],
  CONFIRM_REQUIRED: [{ action: 'confirm', hint: '不可逆操作：需要二次确认（confirmed=true）' }],
  NO_EVIDENCE: [{ action: 'add_evidence', hint: '先 evidence_add 记录可复核证据' }],
  STAGE_DELIVERABLE_NOT_ALLOWED: [{ action: 'change_doc_type', hint: '当前阶段只允许特定交付类型：换正确类型，或按流程推进阶段后再写' }],
  SELF_VERIFICATION_DENIED: [{ action: 'use_qa_session', hint: '建造者不验收：请用 session_spawn_qa 拉起独立验收会话' }],
  SLICE_VERIFIED_TERMINAL: [{ action: 'new_slice', hint: '已验收是终态：返工请开新切片（验收记录不可撤回）' }],
  VERIFY_REQUIRES_SIGNER: [{ action: 'provide_verifier', hint: '验收必须记录验收人（verifiedBy）' }],
  DOC_FROZEN: [{ action: 'new_version_flow', hint: '文档已冻结：返工需新决策并新开文档' }],
  NOT_INITIALIZED: [{ action: 'init_project', hint: '先在面板初始化项目' }],
}

function hintsOf(error) {
  const code = error && error.code
  const mapped = HINTS_BY_CODE[code]
  if (mapped) return mapped
  // Epoch 冲突统一给「重新提交」的建议；其它错误不猜。
  return undefined
}

function sendError(res, error) {
  const payload = {
    error: {
      code: error?.code || 'INTERNAL',
      message: error?.message || 'internal error',
    },
  }
  const issues = trimIssues(error && error.issues)
  if (issues && issues.length > 0) payload.error.issues = issues
  const details = pickDetails(error)
  if (details) payload.error.details = details
  const hints = hintsOf(error)
  if (hints) payload.error.hints = hints
  if (error && error.plan) payload.error.plan = error.plan
  sendJson(res, statusOf(error), payload)
}

function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed; allowed: ' + allow } }))
}

/** 前缀路由匹配：只接受 /project-workbench/api 与 /project-workbench/api/...。 */
function normalizeRoute(pathname) {
  if (pathname === API_PREFIX) return '/'
  if (pathname === API_PREFIX + '/') return '/'
  if (!pathname.startsWith(API_PREFIX + '/')) return null
  return pathname.slice(API_PREFIX.length)
}

/**
 * 鉴权（fail-closed）：等宿主把 Peer 传进来。
 *
 * 0.3.0-rc.1 的 WebServer 只会把**已准入**的调用交给 handler（路由 `auth` 默认就是 'required'），
 * 所以这里只需要确认 peer 存在；peer 不存在 = 这次调用没有通过准入，一律 401，绝不「宿主没给就放行」。
 */
function rejectRequest(res, peer) {
  if (peer) return false
  sendJson(res, 401, {
    error: {
      code: 'UNAUTHORIZED',
      message: 'admitted peer is missing; refusing unauthenticated access',
    },
  })
  return true
}

/** 读取有上限的请求体（超过上限直接 413，不把 body 读进内存）。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const onData = (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        settled = true
        reject(projectError('PAYLOAD_TOO_LARGE', 'request body is too large', 413))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks, size).toString('utf8')) } }
    const onError = (error) => { if (!settled) { settled = true; reject(error) } }
    if (typeof req.on !== 'function') { onEnd(); return }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })
}

async function readJsonBody(req) {
  const contentType = String(req.headers?.['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
  if (contentType && contentType !== 'application/json') {
    throw projectError('INVALID', 'content-type must be application/json', 415)
  }
  const text = await readBody(req)
  if (!text || !text.trim()) throw projectError('INVALID', 'request body must be a JSON object')
  let parsed
  try { parsed = JSON.parse(text) } catch { throw projectError('INVALID', 'request body must be valid JSON') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw projectError('INVALID', 'request body must be a JSON object')
  return parsed
}

function referenceOf(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * 宿主注入的登录主体：从已准入的 Peer 上读，**不猜**。
 *
 * 0.3.0-rc.1 里 `ctx.connection.identity(req)` 已不存在；唯一可信来源是 `peer.principal`
 * （PeerScope，见 docs/subsystems/typert.md）：它由宿主在创建 Peer 时固定，任何 wire 字段都改不了。
 *
 * 但**本版本的 Principal 只有 `{ kind: 'owner' }`**——它说明「这是本机所有者」，不说明「是谁」。
 * 所以：
 *   · principal 里真的带了标识（subject / id / user）才认作 host 身份；
 *   · 只有一个 kind 时**不编造 subject** —— 编一个 'owner' 会把所有人合并成同一主体，
 *     还会盖掉面板上人自己填的 actingAs。这种情况交给 resolveIdentity 退到 declared/local，
 *     并在身份记录里如实标注来源。
 * 为什么不退回请求头：请求头客户端可伪造，那属于 'declared'，由 resolveIdentity 单独处理。
 */
function hostIdentity(peer) {
  try {
    const principal = peer && peer.principal
    if (!principal || typeof principal !== 'object') return undefined
    const subject = [principal.subject, principal.id, principal.user]
      .find((value) => typeof value === 'string' && value.trim())
    if (!subject) return undefined
    return {
      subject: subject.trim(),
      displayName: typeof principal.displayName === 'string' ? principal.displayName : undefined,
      source: 'host',
    }
  } catch (error) { /* 宿主未提供身份能力：退到 declared/local */ }
  return undefined
}

function queryReference(query) {
  return referenceOf(query.get('root')) ?? referenceOf(query.get('workspaceId'))
}

function revisionOf(payload) {
  if (typeof payload === 'number' && Number.isFinite(payload)) return payload
  if (payload && typeof payload.revision === 'number' && Number.isFinite(payload.revision)) return payload.revision
  return undefined
}

/**
 * 创建 API 实例（测试可直接调用 handler / 替换 ctx）。
 * @param {object} ctx 宿主 ctx（connection/webServer/agents/logger/effect）
 * @param {object} registry createRegistry(ctx) 的返回
 * @param {object} [bus] createBus() 的返回（SSE 订阅）
 */
export function createApi(ctx, registry, bus) {
  const streams = new Set()

  function emitChange(root, revision) {
    try { bus?.emit?.(root, { revision }) } catch (error) {
      try { ctx?.logger?.warn?.('project-workbench: bus emit failed: ' + error.message) } catch { /* logger 不可用 */ }
    }
  }

  function resolveProject(query) {
    const workspace = registry.rootForWorkspace(queryReference(query))
    return { workspace, db: registry.open(workspace.root) }
  }

  function requireProject(query) {
    const resolved = resolveProject(query)
    if (!resolved.db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + resolved.workspace.root, 409)
    return resolved
  }

  // -------------------------------------------------------------------------
  // GET
  // -------------------------------------------------------------------------

  function handleProjects(res) {
    const projects = registry.listProjects().map((item) => ({
      workspaceId: item.workspaceId,
      root: item.root,
      title: item.title,
      exists: Boolean(item.exists),
      initialized: item.initialized === true || Boolean(item.project),
      projectId: item.project?.id ?? null,
      name: item.project?.name ?? item.title,
      stage: item.project?.stage ?? null,
      pendingDecisions: item.project?.pendingDecisions ?? 0,
      revision: item.project?.revision ?? 0,
      error: item.error ?? null,
    }))
    sendJson(res, 200, { projects })
  }

  /** 交接摘要（面板用它判断「PM 写完了没有」）。 */
  function snapshotHandover(db) {
    try {
      const h = latestHandover(db, { store: storeApi, docs: docsApi })
      return h ? { docId: h.docId, version: h.version, updatedAt: h.updatedAt } : null
    } catch (error) {
      return null
    }
  }

  function handleSnapshot(url, res) {
    const { workspace, db } = resolveProject(url.searchParams)
    if (!db) {
      sendJson(res, 200, {
        initialized: false, revision: 0, project: null, stages: [], tree: [], truncated: false,
        sessions: [], pm: null, pendingDecisions: [], recentTimeline: [],
        root: workspace.root, workspaceId: workspace.workspaceId,
      })
      return
    }
    const limit = Number(url.searchParams.get('limit'))
    // 2026-12-10：渠道速率上限来自 project.json 的 rateLimits（可选）。
    // 插件读不到 provider 配额，这里只接受「用户自己填的上限」，没填就只报观测值。
    const rateLimits = readRateLimits(registry, workspace.root)
    const snapshot = buildSnapshot(db, { root: workspace.root, rateLimits: rateLimits, timelineLimit: Number.isFinite(limit) && limit > 0 ? limit : undefined })
    sendJson(res, 200, { ...snapshot, root: workspace.root, workspaceId: workspace.workspaceId })
  }

  function handleSlice(url, res) {
    const { workspace, db } = requireProject(url.searchParams)
    const detail = sliceDetail(db, url.searchParams.get('id'))
    sendJson(res, 200, { ...detail, root: workspace.root, workspaceId: workspace.workspaceId })
  }

  function handleDoc(url, res) {
    const { workspace, db } = requireProject(url.searchParams)
    const version = url.searchParams.get('version')
    const preview = docPreview(db, url.searchParams.get('id'), { version: version === null ? undefined : version })
    sendJson(res, 200, { ...preview, root: workspace.root, workspaceId: workspace.workspaceId })
  }

  function handleIdentities(url, res) {
    const { workspace, db } = requireProject(url.searchParams)
    sendJson(res, 200, { identities: listIdentities(db), root: workspace.root, workspaceId: workspace.workspaceId })
  }

  function handleTimeline(url, res) {
    const { workspace, db } = requireProject(url.searchParams)
    const after = Number(url.searchParams.get('after'))
    const limit = Number(url.searchParams.get('limit'))
    const kindsParam = url.searchParams.get('kinds')
    const kinds = kindsParam ? kindsParam.split(',').map((kind) => kind.trim()).filter(Boolean) : undefined
    const page = timelinePage(db, {
      afterSeq: Number.isFinite(after) && after > 0 ? after : 0,
      limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      kinds,
      sliceId: referenceOf(url.searchParams.get('sliceId')) ?? referenceOf(url.searchParams.get('slice')),
    })
    sendJson(res, 200, { ...page, root: workspace.root, workspaceId: workspace.workspaceId })
  }

  /** SSE：event: change / data:{revision}，25s 心跳，断连清理订阅。 */
  function handleEvents(req, res, url) {
    const { workspace, db } = resolveProject(url.searchParams)
    const after = Number(url.searchParams.get('after'))
    let lastSent = Number.isFinite(after) && after > 0 ? after : 0
    res.statusCode = 200
    res.setHeader('content-type', 'text/event-stream; charset=utf-8')
    res.setHeader('cache-control', 'no-cache, no-transform')
    res.setHeader('connection', 'keep-alive')
    res.setHeader('x-accel-buffering', 'no')
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    res.write('retry: 3000\n\n')
    const initial = db ? db.revision() : 0
    if (initial > lastSent) {
      lastSent = initial
      res.write('event: change\ndata: ' + JSON.stringify({ revision: initial }) + '\n\n')
    }
    const listener = (payload) => {
      if (res.writableEnded) return
      let revision = revisionOf(payload)
      if (revision === undefined) {
        try { revision = db ? db.revision() : lastSent + 1 } catch { revision = lastSent + 1 }
      }
      if (revision <= lastSent) return
      lastSent = revision
      res.write('event: change\ndata: ' + JSON.stringify({ revision }) + '\n\n')
    }
    // 订阅规范化根的多种等价写法，容忍 emitter 使用 realpath/大小写不同的 root。
    const roots = new Set([workspace.root])
    if (process.platform === 'win32') roots.add(workspace.root.toLowerCase())
    const unsubscribers = []
    for (const root of roots) {
      try {
        const off = bus?.subscribe?.(root, listener)
        if (typeof off === 'function') unsubscribers.push(off)
      } catch (error) {
        try { ctx?.logger?.warn?.('project-workbench: bus subscribe failed: ' + error.message) } catch { /* logger 不可用 */ }
      }
    }
    const heartbeat = setInterval(() => {
      if (res.writableEnded) return
      try { res.write(': heartbeat\n\n') } catch { /* 连接已断 */ }
    }, HEARTBEAT_MS)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()
    const entry = { close() {} }
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      streams.delete(entry)
      for (const off of unsubscribers) { try { off() } catch { /* 已移除 */ } }
      try { if (!res.writableEnded) res.end() } catch { /* 已断开 */ }
    }
    entry.close = close
    streams.add(entry)
    if (typeof res.on === 'function') {
      res.on('close', close)
      res.on('error', close)
    }
    if (typeof req.on === 'function') {
      req.on('close', close)
      req.on('aborted', close)
    }
  }

  async function handleGet(route, url, req, res) {
    switch (route) {
      case '/':
        sendJson(res, 200, { ok: true, name: 'project-workbench', api: API_PREFIX, version: 1 })
        return
      case '/projects': handleProjects(res); return
      case '/snapshot': handleSnapshot(url, res); return
      case '/slice': handleSlice(url, res); return
      case '/identities': handleIdentities(url, res); return
      case '/doc': handleDoc(url, res); return
      case '/timeline': handleTimeline(url, res); return
      case '/events': handleEvents(req, res, url); return
      case '/bot-memory': {
        const { db } = requireProject(url.searchParams)
        const params = Object.fromEntries(url.searchParams.entries())
        handleBotMemoryGet(db, params,
          (status, payload) => sendJson(res, status, payload),
          (error) => {
            const mapped = projectError(error.code || 'INVALID', error.message, error.status || 400)
            if (error && error.details !== undefined) mapped.details = error.details
            return sendError(res, mapped)
          })
        return
      }
      case '/control-room': {
        const { db } = requireProject(url.searchParams)
        handleControlRoomGet(db, (status, payload) => sendJson(res, status, payload))
        return
      }
      case '/anomalies': {
        const { db } = requireProject(url.searchParams)
        const status = url.searchParams.get('status') || undefined
        handleAnomaliesGet(db, { status }, (s, payload) => sendJson(res, s, payload))
        return
      }
      case '/deliveries': {
        const { db } = requireProject(url.searchParams)
        handleDeliveriesGet(db, (s, payload) => sendJson(res, s, payload))
        return
      }
      default:
        sendError(res, projectError('NOT_FOUND', 'unknown route: ' + route, 404))
    }
  }

  // -------------------------------------------------------------------------
  // POST（人操作）
  // -------------------------------------------------------------------------

  async function handlePost(route, req, res, peer) {
    const body = await readJsonBody(req)
    const reference = referenceOf(body.root) ?? referenceOf(body.workspaceId)
    const workspace = registry.rootForWorkspace(reference)
    switch (route) {
      case '/init': {
        const overview = initProject(registry, { root: workspace.root, name: body.name })
        const db = registry.open(workspace.root)
        const revision = db ? db.revision() : 0
        emitChange(workspace.root, revision)
        sendJson(res, 200, { ok: true, initialized: true, root: workspace.root, workspaceId: workspace.workspaceId, overview, revision })
        return
      }
      case '/decision': {
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        const json = registry.projectJson(workspace.root)
        // 身份（v4）：优先宿主注入的主体，其次面板显式 actingAs，最后 decidedBy 字符串/local。
        // 来源会随审批一起落库（approval_signers.source），不再是一个没有出处的 'user'。
        const identity = resolveIdentity({
          identity: hostIdentity(peer),
          decidedBy: body.decidedBy,
          actingAs: body.actingAs,
          clientHint: req.headers?.['user-agent'],
        })
        // 批准门禁会先复跑判据（async），因此这里必须 await。
        const result = await resolveDecisionAction(ctx, db, {
          id: body.id,
          status: body.status,
          rationale: body.rationale,
          answer: body.answer === undefined || body.answer === null ? undefined : String(body.answer),
          confirmed: body.confirmed === true,
          identity: { subject: identity.subject, displayName: identity.displayName, source: identity.source },
          clientHint: identity.clientHint,
        }, { root: workspace.root, exportMap: json?.exportMap, projectJson: json, registry, identityObj: identity })
        emitChange(workspace.root, result.revision)
        sendJson(res, 200, {
          ok: true, root: workspace.root, workspaceId: workspace.workspaceId,
          decision: result.decision, actions: result.actions, exportResult: result.exportResult,
          separation: result.separation, wake: result.wake, revision: result.revision,
        })
        return
      }
      case '/notes': {
        // ADR-0007：项目指令的**人**入口（面板）。与 PM 的 project_notes 工具读写同一份数据。
        //
        // 为什么面板也要有：用户在 PM 会话里顺口说一句，PM 不一定记得记；
        // 而「无人值守有限」「优先 workbuddy」这类约定丢了要重说一遍。所以给一条不依赖模型的路。
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        const action = typeof body.action === 'string' ? body.action : 'add'
        let result
        if (action === 'add') {
          result = { note: addNote(db, {
            text: body.text,
            kind: body.kind,
            createdBy: 'user',
            authorSession: typeof body.dshSessionId === 'string' ? body.dshSessionId : undefined,
          }) }
        } else if (action === 'update') {
          result = { note: updateNote(db, { id: body.id, text: body.text, kind: body.kind }) }
        } else if (action === 'close') {
          result = { note: closeNote(db, { id: body.id, status: body.status, reason: body.reason, closedBy: 'user' }) }
        } else {
          throw projectError('INVALID', 'unknown action: ' + action + '（add | update | close）', 400)
        }
        const notesRevision = db.revision()
        emitChange(workspace.root, notesRevision)
        sendJson(res, 200, { ok: true, root: workspace.root, workspaceId: workspace.workspaceId, note: result.note, revision: notesRevision })
        return
      }
      case '/bot-memory': {
        // ADR-0009 §9 / §11：Bot 记忆的人入口（面板）。与 Bot 工具共用 memory-service 权限门。
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        handleBotMemoryPost(db, body,
          (status, payload) => sendJson(res, status, payload),
          (error) => {
            const mapped = projectError(error.code || 'INVALID', error.message, error.status || 400)
            if (error && error.details !== undefined) mapped.details = error.details
            return sendError(res, mapped)
          })
        emitChange(workspace.root, db.revision())
        return
      }
      case '/control': {
        // ADR-0009 §11/§14：工程控制平面人入口（对账/决策/派单/晋级）。
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        // 仅从这里可信传输层注入已准入主体；wake 管理动作另需组合根 reviewAuthorizer 对 owner 明确放行。
        const controlContext = { operator: body.operator, request: { authenticatedOwner: Boolean(peer && peer.principal && peer.principal.kind === 'owner'), requestedOperator: body.operator } }
        await handleControlPost(db, body,
          (status, payload) => sendJson(res, status, payload),
          (error) => {
            const mapped = projectError(error.code || 'INVALID', error.message, error.status || 400)
            if (error && error.details !== undefined) mapped.details = error.details
            return sendError(res, mapped)
          }, controlContext)
        emitChange(workspace.root, db.revision())
        return
      }
      case '/exports/replay': {
        // 导出补偿（v4）：把 pending/failed 的导出意图重新落地。
        // 与「重新批准」解耦：阶段推进是人签的字，文件是可再生的派生物。
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        const result = replayExports(db, {
          root: workspace.root,
          batchId: typeof body.batchId === 'string' && body.batchId.trim() ? body.batchId.trim() : undefined,
        })
        emitChange(workspace.root, result.revision)
        sendJson(res, 200, { ok: true, root: workspace.root, workspaceId: workspace.workspaceId, ...result })
        return
      }
      case '/pm': {
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        const session = bindPmSession(db, {
          dshSessionId: body.dshSessionId,
          name: body.name,
          provider: body.provider,
          model: body.model,
          reasoningEffort: body.reasoningEffort,
        })
        // ADR-0005 §2.6：绑定后必须重新标记「首步注入」。
        // 否则若 session/created 钩子没跑（或已消费过），开场那一轮就拿不到 L1/L2，
        // 交接等于没带过来 —— 这正是用户第一次报的那个现象。
        try { markSessionStartInjection(session.dshSessionId, undefined) } catch (error) { /* 标记失败不阻断绑定 */ }
        try { invalidateActorCache(session.dshSessionId) } catch (error) { /* 同上 */ }
        // ADR-0005 §2.6：轮换收尾（归档上一任 + 新 PM 开场消息）。
        // 为什么 HTTP 也要调：面板的一键换人里，POST /pm 可能与 session/created 钩子竞争；
        // 只挂在钩子上时，后跑的那一步会拿到空的 archivedPrevious，于是旧会话不归档、
        // 新会话也没有开场消息（实测：用户点完换人，看到空白会话 + 旧会话仍在侧边栏）。
        // archiveSession 幂等，两条路都调无副作用。
        try { completePmRotation(ctx, db, session, body.dshSessionId) } catch (error) { /* 收尾失败不影响绑定结果 */ }
        const revision = db.revision()
        emitChange(workspace.root, revision)
        sendJson(res, 200, { ok: true, root: workspace.root, workspaceId: workspace.workspaceId, session, revision })
        return
      }
      case '/rotate-pm': {
        // ADR-0005 §2.7：轮换改成**两阶段**，因为交接必须由 PM 自己写。
        //
        //   action='request'（面板按钮默认）：给**当前 PM** 发一条消息，让它用 session_rotate_pm
        //     按 10 节模板写交接。交接里 §1 用户硬约束 / §2 未兑现承诺 / §4 依赖链 / §5 已作废结论 /
        //     §7 决策史 / §8 已知坑 / §10 不要做 —— 这些项目库推不出来，只有 PM 有上下文。
        //     服务端自动生成的那版实测「太简陋」（用户原话），已降级为兜底。
        //   客户端随后轮询 snapshot.handover.version，看到涨了就建新会话并绑定（旧 PM 在绑定那刻归档）。
        //   action='handover'（兜底）：PM 已经死了/拿不到 live agent 时，服务端直接写一份确定性交接，
        //     至少保证新 PM 不是完全失忆。
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        const pm = pmEnsure(db)
        if (!pm) throw projectError('NOT_FOUND', '这个项目还没有 PM 会话，无法交接', 409)
        const action = typeof body.action === 'string' ? body.action : 'request'

        if (action === 'request') {
          const text = typeof body.note === 'string' && body.note.trim()
            ? body.note.trim()
            : [
                '【交接请求】用户要换 PM。请**现在**用 session_rotate_pm 写一份 10 节交接，写完就停手，不要再派新会话。',
                '模板要点（缺哪节都要补，写不全等于没交接）：',
                '0 一句话判断题；1 用户的硬约束（★逐条抄原话）；2 未兑现的承诺；3 在飞会话（写清你交代了什么，清单会自动附上）；',
                '4 依赖链（谁欠谁）；5 已作废的结论（旧数字不要再用）；6 判据与口径；7 决策史（为什么这么定、被否了什么）；',
                '8 已知坑（会重复咬人）；9 下一步（按边际价值，写清 resume 条件）；10 不要做。',
                '写完我会自动拉起新 PM 并归档你，不用你操心。',
              ].join('')
          const req = requestRotation(db, pm.dshSessionId)
          const wake = wakePm(ctx, db, text
            + '（请求 ' + String(req.at || '') + '；如果 L0 里没有「待交接」这一行，说明这次请求已作废，请忽略本条。）')
          try {
            db.setMeta('pm.rotate.requestedAt', new Date().toISOString())
            db.appendEvent({
              kind: 'session/rotate/request',
              subjectType: 'session',
              subjectId: pm.id,
              actorSession: pm.dshSessionId,
              role: 'PM',
              payload: { delivered: wake && wake.woke === true, reason: wake && wake.reason ? String(wake.reason) : undefined },
            })
          } catch (error) { /* 留痕失败不影响请求 */ }
          const revision = db.revision()
          emitChange(workspace.root, revision)
          sendJson(res, 200, {
            ok: true, root: workspace.root, workspaceId: workspace.workspaceId,
            requested: true, delivered: wake && wake.woke === true,
            reason: wake && wake.reason ? String(wake.reason) : undefined,
            pm: { id: pm.id, dshSessionId: pm.dshSessionId },
            handover: snapshotHandover(db),
            revision,
          })
          return
        }

        // action === 'handover'：服务端兜底写一版
        clearRotationRequest(db)
        let result
        db.tx(() => {
          result = writeHandover(db, { store: storeApi, docs: docsApi }, {
            text: typeof body.note === 'string' ? body.note : '',
            reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'PM 无响应，服务端兜底生成',
            fromName: pm.name,
            rotation: rotationCounter(db) + 1,
            authorSession: pm.dshSessionId,
          })
          db.appendEvent({
            kind: 'session/rotate',
            subjectType: 'session',
            subjectId: pm.id,
            actorSession: pm.dshSessionId,
            role: 'PM',
            payload: { handoverDocId: result.docId, handoverVersion: result.version, source: 'server-fallback' },
          })
        })
        const revision = db.revision()
        emitChange(workspace.root, revision)
        sendJson(res, 200, {
          ok: true, root: workspace.root, workspaceId: workspace.workspaceId,
          handover: { docId: result.docId, version: result.version, created: result.created },
          pm: { id: pm.id, dshSessionId: pm.dshSessionId },
          revision,
        })
        return
      }
      case '/notes': {
        // ADR-0007：项目指令的**人**入口（面板）。与 PM 的 project_notes 工具读写同一份数据。
        //
        // 为什么面板也要有：用户在 PM 会话里顺口说一句，PM 不一定记得记；
        // 而「无人值守有限」「优先 workbuddy」这类约定丢了要重说一遍。所以给一条不依赖模型的路。
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        const action = typeof body.action === 'string' ? body.action : 'add'
        let result
        if (action === 'add') {
          result = { note: addNote(db, {
            text: body.text,
            kind: body.kind,
            createdBy: 'user',
            authorSession: typeof body.dshSessionId === 'string' ? body.dshSessionId : undefined,
          }) }
        } else if (action === 'update') {
          result = { note: updateNote(db, { id: body.id, text: body.text, kind: body.kind }) }
        } else if (action === 'close') {
          result = { note: closeNote(db, { id: body.id, status: body.status, reason: body.reason, closedBy: 'user' }) }
        } else {
          throw projectError('INVALID', 'unknown action: ' + action + '（add | update | close）', 400)
        }
        const notesRevision = db.revision()
        emitChange(workspace.root, notesRevision)
        sendJson(res, 200, { ok: true, root: workspace.root, workspaceId: workspace.workspaceId, note: result.note, revision: notesRevision })
        return
      }
      case '/bot-memory': {
        // ADR-0009 §9 / §11：Bot 记忆的人入口（面板）。与 Bot 工具共用 memory-service 权限门。
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        handleBotMemoryPost(db, body,
          (status, payload) => sendJson(res, status, payload),
          (error) => {
            const mapped = projectError(error.code || 'INVALID', error.message, error.status || 400)
            if (error && error.details !== undefined) mapped.details = error.details
            return sendError(res, mapped)
          })
        emitChange(workspace.root, db.revision())
        return
      }
      case '/control': {
        // ADR-0009 §11/§14：工程控制平面人入口（对账/决策/派单/晋级）。
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        // 仅从这里可信传输层注入已准入主体；wake 管理动作另需组合根 reviewAuthorizer 对 owner 明确放行。
        const controlContext = { operator: body.operator, request: { authenticatedOwner: Boolean(peer && peer.principal && peer.principal.kind === 'owner'), requestedOperator: body.operator } }
        await handleControlPost(db, body,
          (status, payload) => sendJson(res, status, payload),
          (error) => {
            const mapped = projectError(error.code || 'INVALID', error.message, error.status || 400)
            if (error && error.details !== undefined) mapped.details = error.details
            return sendError(res, mapped)
          }, controlContext)
        emitChange(workspace.root, db.revision())
        return
      }
      case '/exports/replay': {
        // 导出补偿（v4）：把 pending/failed 的导出意图重新落地。
        // 与「重新批准」解耦：阶段推进是人签的字，文件是可再生的派生物。
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        const result = replayExports(db, {
          root: workspace.root,
          batchId: typeof body.batchId === 'string' && body.batchId.trim() ? body.batchId.trim() : undefined,
        })
        emitChange(workspace.root, result.revision)
        sendJson(res, 200, { ok: true, root: workspace.root, workspaceId: workspace.workspaceId, ...result })
        return
      }
      case '/pm': {
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        const session = bindPmSession(db, {
          dshSessionId: body.dshSessionId,
          name: body.name,
          provider: body.provider,
          model: body.model,
          reasoningEffort: body.reasoningEffort,
        })
        // ADR-0005 §2.6：绑定后必须重新标记「首步注入」。
        // 否则若 session/created 钩子没跑（或已消费过），开场那一轮就拿不到 L1/L2，
        // 交接等于没带过来 —— 这正是用户第一次报的那个现象。
        try { markSessionStartInjection(session.dshSessionId, undefined) } catch (error) { /* 标记失败不阻断绑定 */ }
        try { invalidateActorCache(session.dshSessionId) } catch (error) { /* 同上 */ }
        // ADR-0005 §2.6：轮换收尾（归档上一任 + 新 PM 开场消息）。
        // 为什么 HTTP 也要调：面板的一键换人里，POST /pm 可能与 session/created 钩子竞争；
        // 只挂在钩子上时，后跑的那一步会拿到空的 archivedPrevious，于是旧会话不归档、
        // 新会话也没有开场消息（实测：用户点完换人，看到空白会话 + 旧会话仍在侧边栏）。
        // archiveSession 幂等，两条路都调无副作用。
        try { completePmRotation(ctx, db, session, body.dshSessionId) } catch (error) { /* 收尾失败不影响绑定结果 */ }
        const revision = db.revision()
        emitChange(workspace.root, revision)
        sendJson(res, 200, { ok: true, root: workspace.root, workspaceId: workspace.workspaceId, session, revision })
        return
      }
      case '/rotate-pm': {
        // ADR-0005 §2.5：面板「交接换人」按钮的服务端一半。
        //
        // 只做一件事：**把交接写好**（当前状态由项目库确定性推导，note 是用户可选的一句话）。
        // 故意**不**在这里归档当前 PM —— 归档发生在新 PM 绑定时（bindPmSession），
        // 这样「写交接」和「换人」之间失败也不会留下「没有 PM」的空窗（wakePm 会找不到人）。
        // 客户端的顺序是：POST /rotate-pm → 建新会话 → POST /pm（此时才归档）→ 打开新会话。
        const db = registry.open(workspace.root)
        if (!db) throw projectError('NOT_INITIALIZED', 'project is not initialized: ' + workspace.root, 409)
        const pm = pmEnsure(db)
        if (!pm) throw projectError('NOT_FOUND', '这个项目还没有 PM 会话，无法交接', 409)
        let result
        db.tx(() => {
          result = writeHandover(db, { store: storeApi, docs: docsApi }, {
            text: typeof body.note === 'string' ? body.note : '',
            reason: typeof body.reason === 'string' && body.reason.trim()
              ? body.reason.trim()
              : '用户从面板点「交接换人」',
            fromName: pm.name,
            rotation: rotationCounter(db) + 1,
            authorSession: pm.dshSessionId,
          })
          db.appendEvent({
            kind: 'session/rotate',
            subjectType: 'session',
            subjectId: pm.id,
            actorSession: pm.dshSessionId,
            role: 'PM',
            payload: {
              handoverDocId: result.docId,
              handoverVersion: result.version,
              source: 'panel-button',
              noteChars: typeof body.note === 'string' ? body.note.length : 0,
            },
          })
        })
        const revision = db.revision()
        emitChange(workspace.root, revision)
        sendJson(res, 200, {
          ok: true,
          root: workspace.root,
          workspaceId: workspace.workspaceId,
          handover: { docId: result.docId, version: result.version, created: result.created },
          pm: { id: pm.id, dshSessionId: pm.dshSessionId },
          revision,
        })
        return
      }
      default:
        sendError(res, projectError('NOT_FOUND', 'unknown route: ' + route, 404))
    }
  }

  /**
 * 读渠道速率上限（2026-12-10）。
 *
 * 两个来源，按优先级：
 *   1) project.json 的 rateLimits —— 项目级配置，随项目走；
 *   2) <工作区>/.project/rate-limits.json —— **本机**配置，给「不想改项目配置」的人用。
 *
 * 为什么要有第二个：权威库搬出工作区后 project.json 在 agent 写不到的地方（EPERM by design），
 * 而速率上限本质上是**本机/本账号**的事实（换台机器配额就不同），放工作区更合理，
 * 且 .project/ 已被各类项目 gitignore，不会误提交。
 *
 * 合并语义：两个都有时按渠道**浅合并**，文件里的覆盖 project.json 的 —— 本机优先。
 */
function readRateLimits(registry, root) {
  const merged = {}
  const apply = function (source) {
    const channels = source && source.channels
    if (!channels || typeof channels !== 'object') return
    for (const [id, limit] of Object.entries(channels)) {
      if (!limit || typeof limit !== 'object') continue
      merged[id] = Object.assign({}, merged[id], limit)
    }
  }
  try {
    const config = registry && typeof registry.projectJson === 'function' ? registry.projectJson(root) : undefined
    apply(config && config.rateLimits)
  } catch (error) { /* 读不到就当没配 */ }
  try {
    const file = root ? path.join(root, '.project', 'rate-limits.json') : null
    if (file && fs.existsSync(file)) apply(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch (error) { /* 解析失败不阻断快照：上限只是展示用 */ }
  return Object.keys(merged).length > 0 ? { channels: merged } : undefined
}

async function handler(req, res, peer) {
    if (rejectRequest(res, peer)) return
    try {
      const url = new URL(String(req.url || '/'), 'http://localhost')
      const route = normalizeRoute(url.pathname)
      if (route === null) { sendError(res, projectError('NOT_FOUND', 'unknown route: ' + url.pathname, 404)); return }
      const method = String(req.method || 'GET').toUpperCase()
      const knownGet = GET_ROUTES.has(route)
      const knownPost = POST_ROUTES.has(route)
      if (!knownGet && !knownPost) {
        sendError(res, projectError('NOT_FOUND', 'unknown route: ' + route, 404))
        return
      }
      if (method === 'GET' || method === 'HEAD') {
        if (!knownGet) { sendMethodNotAllowed(res, knownPost ? 'POST' : 'GET'); return }
        await handleGet(route, url, req, res)
        return
      }
      if (method === 'POST') {
        if (!knownPost) { sendMethodNotAllowed(res, knownGet ? 'GET' : 'GET, POST'); return }
        await handlePost(route, req, res, peer)
        return
      }
      sendMethodNotAllowed(res, 'GET, POST')
    } catch (error) {
      if (res.headersSent) {
        try { res.destroy?.() } catch { /* 已断开 */ }
        return
      }
      try { ctx?.logger?.warn?.('project-workbench: api error: ' + (error?.stack || error?.message || String(error))) } catch { /* logger 不可用 */ }
      sendError(res, error)
    }
  }

  function dispose() {
    for (const entry of [...streams]) {
      try { entry.close() } catch { /* 已关闭 */ }
    }
    streams.clear()
  }

  return { handler, dispose, streams }
}

/** 注册 /project-workbench/api 前缀路由（kind:'prefix'）。 */
export function registerHttp(ctx, registry, bus) {
  const api = createApi(ctx, registry, bus)
  if (ctx?.webServer && typeof ctx.webServer.register === 'function') {
    // auth 显式写死 'required'（不依赖官方默认值）：这条路由承载面板数据与人操作，
    // 必须由 Host/Origin 围栏 + 登录凭据准入，准入通过的 Peer 会作为 handler 的第三个参数传进来。
    const route = { kind: 'prefix', path: API_PREFIX, auth: 'required', handler: api.handler }
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => {
        const disposeRoute = ctx.webServer.register(route)
        return () => {
          try { disposeRoute?.() } catch { /* 路由已移除 */ }
          api.dispose()
        }
      }, 'project-workbench: ' + API_PREFIX + ' routes')
    } else {
      ctx.webServer.register(route)
    }
  }
  return api
}
