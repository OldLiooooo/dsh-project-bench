// 快照查询（T2 host-api）：把项目库投影成客户端驾驶舱需要的只读形状。
// 树默认只展开「阶段 → 切片」，子对象按 counts 汇总（点击切片再走 /slice 取全量）；
// 节点总量超过上限时截断切片并返回 truncated 标记。
// 行映射直接复用 T1 的 store/docs 映射函数，保证工具层与面板字段一致。
import {
  mapSlice as mapSliceRow,
  mapTask as mapTaskRow,
  mapSession as mapSessionRow,
  mapDecision as mapDecisionRow,
  mapEvidence as mapEvidenceRow,
  sessionLiveness,
} from './store.js'
import { ratesSnapshot as usageRatesSnapshot, aggregateByChannel, METER_WINDOW_MS } from './usage-meter.js'
import { readDecisionMeta, enrichDecision } from './decision-policy.js'
import { isHighImpactDecision } from '../domain/decision.js'
import {
  mapDocument as mapDocumentRow,
  getDocument,
  getDocVersion,
  listDocVersions,
  findDocumentByLogicalKey,
} from './docs.js'
import { readPressure, latestHandover } from './pm-rotation.js'
import { listNotes } from './pm-notes.js'
import { findPmMainSessionRow } from './bot-membership.js'

const TREE_NODE_LIMIT = 200
const TREE_TIMELINE_LIMIT = 8
const SESSION_LIMIT = 500
const EVENT_LIMIT = 200

export { mapSliceRow, mapTaskRow, mapSessionRow, mapDecisionRow, mapEvidenceRow, mapDocumentRow }

export function mapStageRow(row) {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    status: row.status,
    gate: row.gate ?? null,
    position: Number(row.position ?? 0),
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null,
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function countRows(db, table, where = '', params = []) {
  const row = db.db.prepare('SELECT COUNT(*) AS n FROM ' + table + ' WHERE project_id = ?' + (where ? ' AND ' + where : '')).get(db.projectId, ...params)
  return Number(row?.n ?? 0)
}

function groupCounts(db, table) {
  const rows = db.db.prepare('SELECT slice_id AS sliceId, COUNT(*) AS n FROM ' + table + ' WHERE project_id = ? GROUP BY slice_id').all(db.projectId)
  const map = new Map()
  for (const row of rows) if (row.sliceId) map.set(row.sliceId, Number(row.n))
  return map
}

// ---------------------------------------------------------------------------
// 基础查询
// ---------------------------------------------------------------------------

/**
 * 阶段行。默认只返回**活阶段机**（status != 'retired'）：
 * 换过模板的项目里旧阶段会被 retire 但仍留在表里（保留历史事件），
 * 如果把它们混进 active 判定，currentStage/advanceStage 会选错阶段（实测会推进到已退役的 S1）。
 * 需要完整历史时显式传 { includeRetired: true }。
 */
export function listStages(db, options = {}) {
  const rows = db.db
    .prepare('SELECT * FROM stages WHERE project_id = ? ORDER BY position ASC, rowid ASC')
    .all(db.projectId)
  const filtered = options && options.includeRetired === true ? rows : rows.filter((row) => row.status !== 'retired')
  return filtered.map(mapStageRow)
}

export function currentStage(db) {
  const stages = listStages(db)
  return stages.find((stage) => stage.status === 'active') || stages[stages.length - 1] || null
}

export function listSessions(db, options = {}) {
  const limit = clamp(Number(options.limit) || SESSION_LIMIT, 1, SESSION_LIMIT)
  return db.db
    .prepare('SELECT * FROM sessions WHERE project_id = ? ORDER BY started_at DESC LIMIT ?')
    .all(db.projectId, limit)
    .map(mapSessionRow)
}

/**
 * ADR-0015 控制面账本的待决策（文档级 legacy decisions 之外）。投影给项目决策收件箱只读展示，
 * 并带 _ledger 标记让前端把裁决请求路由到 /control decide；不把两套账本混写成同一张表。
 */
export function listPendingControlDecisions(db) {
  let rows = []
  try { rows = db.db.prepare("SELECT * FROM control_decisions WHERE project_id = ? AND status = 'pending' ORDER BY created_at DESC").all(db.projectId) } catch { return [] }
  return rows.map((row) => {
    let data = {}
    try { data = JSON.parse(row.data_json || '{}') || {} } catch { data = {} }
    const raw = {
      ...data, id: row.id, kind: row.kind || data.kind || 'product-behavior', question: data.question || row.question,
      status: row.status, irreversible: Boolean(row.irreversible) || data.irreversible === true, createdAt: data.createdAt || row.created_at,
      title: data.title || data.question || row.question,
    }
    return { ...enrichDecision(raw, readDecisionMeta(db, 'control', row.id)), _ledger: 'control' }
  })
}

/** 控制面账本已离开 pending 的决策（已批准/过期/取消），供收件箱“已拍板”列表只读展示；不混入 legacy decisions。 */
export function listResolvedControlDecisions(db) {
  let rows = []
  try { rows = db.db.prepare("SELECT * FROM control_decisions WHERE project_id = ? AND status != 'pending' ORDER BY decided_at DESC, created_at DESC").all(db.projectId) } catch { return [] }
  return rows.map((row) => {
    let data = {}
    try { data = JSON.parse(row.data_json || '{}') || {} } catch { data = {} }
    const raw = {
      ...data, id: row.id, kind: row.kind || data.kind || 'product-behavior', question: data.question || row.question,
      status: row.status, irreversible: Boolean(row.irreversible) || data.irreversible === true,
      createdAt: data.createdAt || row.created_at, title: data.title || data.question || row.question,
      decidedBy: data.decidedBy || null, decidedAt: data.decidedAt || row.decided_at || null,
    }
    const enriched = enrichDecision(raw, readDecisionMeta(db, 'control', row.id))
    return { ...enriched, _ledger: 'control', sourceStatus: row.status, status: row.status === 'decided' ? 'approved' : row.status }
  })
}

export function listPendingDecisions(db) {
  const legacy = db.db
    .prepare("SELECT * FROM decisions WHERE project_id = ? AND status = 'pending' ORDER BY created_at DESC")
    .all(db.projectId)
    .map((row) => {
      const mapped = mapDecisionRow(row)
      const enriched = enrichDecision(mapped, readDecisionMeta(db, 'main', row.id))
      // 旧收件箱只按 irreversible 画确认框，但主账本守卫对「高影响（含文本判定）」也要求 confirmed=true。
      // 透传服务端同一判定的 highImpact，否则可逆高影响决策在 UI 永远只能发 confirmed=false → 409 死循环。
      return { ...enriched, highImpact: isHighImpactDecision(mapped), _ledger: 'legacy' }
    })
  // 项目收件箱是统一人工入口：同时展示两套真实账本各自的 pending 行；裁决仍走各自带守卫的路径。
  return [...legacy, ...listPendingControlDecisions(db)].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
}

export function pmEnsure(db) {
  // 统一成员解析：在任 PM Bot 的主会话（仍优先保留旧 kind=pm 行，不复制历史）。
  return findPmMainSessionRow(db) || undefined
}

/** slices 表没有 stage 列：按最近文档/决策的 stage 归组，缺省归到当前阶段。 */
export function sliceStageKey(db, sliceId) {
  if (!sliceId) return currentStage(db)?.key ?? null
  const doc = db.db.prepare('SELECT stage FROM documents WHERE project_id = ? AND slice_id = ? AND stage IS NOT NULL ORDER BY updated_at DESC LIMIT 1').get(db.projectId, sliceId)
  if (doc && doc.stage) return doc.stage
  const decision = db.db.prepare('SELECT stage FROM decisions WHERE project_id = ? AND slice_id = ? AND stage IS NOT NULL ORDER BY created_at DESC LIMIT 1').get(db.projectId, sliceId)
  if (decision && decision.stage) return decision.stage
  return currentStage(db)?.key ?? null
}

// ---------------------------------------------------------------------------
// 驾驶舱投影
// ---------------------------------------------------------------------------

/**
 * 项目进度（v5）：唯一口径 = 已验证完成（Verified Done）。
 *
 * 设计 §6.2 的 13 个指标都建在这一个分母上，所以它必须是**可解释的**：
 * 只给一个百分比没有意义，必须能回答「差的那些卡在哪个状态」。
 *
 * 口径约定：
 *   - total：参与统计的切片 = 排除 archived / cut（它们是有意不做的，算进分母会永久拉低进度）；
 *   - verified：status='verified'；
 *   - inFlight：in_progress / review（正在做或等待验收）；
 *   - blocked：blocked（阻塞，PM 该去解的）；
 *   - abandoned：archived / cut（裁剪掉的，单独报，不进分母）。
 * @returns {{total:number, verified:number, inFlight:number, blocked:number, notStarted:number,
 *            abandoned:number, percent:number, basis:string}}
 */
export function projectProgress(db) {
  const rows = db.db.prepare("SELECT status, COUNT(*) AS n FROM slices WHERE project_id = ? GROUP BY status").all(db.projectId)
  const byStatus = new Map()
  for (const row of rows) byStatus.set(String(row.status), Number(row.n))
  const num = (key) => Number(byStatus.get(key) || 0)
  const verified = num('verified')
  const inFlight = num('in_progress') + num('review')
  const blocked = num('blocked')
  const notStarted = num('open')
  const doneUnverified = num('done')
  const abandoned = num('archived') + num('cut')
  const total = verified + inFlight + blocked + notStarted + doneUnverified
  const percent = total === 0 ? 0 : Math.round((verified / total) * 100)
  return {
    total, verified, inFlight, blocked, notStarted,
    /** done 但未验收：这是最容易自我欺骗的一档，单独报出来。 */
    doneUnverified,
    abandoned,
    percent,
    basis: 'verified-only',
  }
}

export function overview(db, root) {
  const project = db.project() || {}
  const stages = listStages(db)
  const stage = stages.find((item) => item.status === 'active') || stages[stages.length - 1] || null
  const pendingDecisions = countRows(db, 'decisions', "status = 'pending'")
  const blockedSlices = countRows(db, 'slices', "status = 'blocked'")
  const documents = countRows(db, 'documents')
  const createdAt = project.created_at || null
  // v5：period 由 period_roll 显式写入（此前只在读侧存在、无人写 → 周期永远是当月）。
  const period = db.getMeta('period.current') || (createdAt ? String(createdAt).slice(0, 7) : new Date().toISOString().slice(0, 7))
  const periodIndex = Number(db.getMeta('period.index') || 0)
  const periodStartedAt = db.getMeta('period.startedAt') || null
  // v5：进度只认 verified。设计 §6.2「唯一原子 = 已验证完成」——done 是交付方自认完成，
  // verified 才是独立验收通过。这里给出分母/分子/百分比，以及可解释的「为什么没满」。
  const progress = projectProgress(db)
  // 健康度：有阻塞 → blocked；有待决策 → attention；有活但没做完 → on_track；
  // 全部验收完（且不是空项目）→ done。
  const health = blockedSlices > 0 ? 'blocked'
    : pendingDecisions > 0 ? 'attention'
    : (progress.total > 0 && progress.verified === progress.total) ? 'done'
    : 'on_track'
  // N5：`sessions` 是 DB 行数（active），`sessionsLive` 是其中还有心跳的。
  // 两者混用会让 PM 对着死会话重复派单——这正是 2026-12-05 夜 6 次误派的直接原因。
  const livenessOf = db.db.prepare("SELECT * FROM sessions WHERE project_id = ? AND status = 'active'").all(db.projectId)
    .map(function (row) { return sessionLiveness(mapSessionRow(row)).state })
  const liveSessions = livenessOf.filter(function (state) { return state === 'alive' }).length
  // active = live + stale + unobserved：三个数放在一起，PM 才能看出差额是什么而不是瞎猜。
  const staleSessions = livenessOf.filter(function (state) { return state === 'stale' }).length
  return {
    project: {
      id: db.projectId,
      name: project.name || '',
      root: root || db.root || project.root || '.',
      stage,
      period,
      periodIndex,
      periodStartedAt,
      health,
      createdAt,
    },
    counts: {
      slices: countRows(db, 'slices'),
      tasks: countRows(db, 'tasks'),
      sessions: countRows(db, 'sessions', "status = 'active'"),
      sessionsLive: liveSessions,
      sessionsStale: staleSessions,
      // 契约 §4 用 docs；面板/工具读 documents，两个键保持同值。
      docs: documents,
      documents,
      decisions: countRows(db, 'decisions'),
      evidence: countRows(db, 'evidence'),
      pendingDecisions,
    },
    /** v5：进度（唯一口径 = verified）。面板/工具/PM 都读这一个字段，不各算各的。 */
    progress,
    stage,
    stages,
  }
}

/** 树投影：阶段 → 切片（子对象只给 counts，全量走 sliceDetail）。 */
export function treeGroups(db, options = {}) {
  const maxNodes = clamp(Number(options.maxNodes) || TREE_NODE_LIMIT, 8, 2000)
  const stages = listStages(db)
  const current = stages.find((item) => item.status === 'active') || null
  const slices = db.db.prepare('SELECT * FROM slices WHERE project_id = ? ORDER BY created_at ASC, key ASC').all(db.projectId).map(mapSliceRow)
  const taskCounts = groupCounts(db, 'tasks')
  const sessionCounts = groupCounts(db, 'sessions')
  const docCounts = groupCounts(db, 'documents')
  const decisionCounts = groupCounts(db, 'decisions')
  const evidenceCounts = groupCounts(db, 'evidence')

  const buckets = new Map()
  for (const stage of stages) buckets.set(stage.key, { stage, slices: [] })
  const orphan = { stage: { id: null, key: null, name: '未分阶段', status: 'pending', gate: null, position: stages.length, startedAt: null, endedAt: null }, slices: [] }
  for (const slice of slices) {
    const bucket = buckets.get(sliceStageKey(db, slice.id)) || orphan
    bucket.slices.push(slice)
  }

  const groups = [...buckets.values()]
  if (orphan.slices.length > 0) groups.push(orphan)

  const stageNodes = groups.length
  const maxSlices = Math.max(0, maxNodes - stageNodes)
  let kept = 0
  let truncated = false
  for (const group of groups) {
    const allowed = Math.max(0, maxSlices - kept)
    if (group.slices.length > allowed) truncated = true
    group.slices = group.slices.slice(0, allowed)
    kept += group.slices.length
  }

  const recent = db.listEvents({ limit: 60 })
  const result = groups.map((group) => {
    const ids = new Set(group.slices.map((slice) => slice.id))
    const timeline = recent.filter((event) =>
      (event.sliceId && ids.has(event.sliceId)) ||
      (event.subjectType === 'stage' && event.subjectId === group.stage.key)).slice(0, TREE_TIMELINE_LIMIT)
    return {
      stage: group.stage,
      slices: group.slices.map((slice) => ({
        slice,
        stageKey: group.stage.key,
        counts: {
          tasks: taskCounts.get(slice.id) || 0,
          sessions: sessionCounts.get(slice.id) || 0,
          documents: docCounts.get(slice.id) || 0,
          decisions: decisionCounts.get(slice.id) || 0,
          evidence: evidenceCounts.get(slice.id) || 0,
        },
        tasks: [],
        sessions: [],
        documents: [],
        decisions: [],
        evidence: [],
      })),
      timeline,
    }
  })
  return { groups: result, truncated, nodes: stageNodes + kept, totalSlices: slices.length, currentStageKey: current?.key ?? null }
}

/** 契约 §4 的 tree(db) 形状：阶段分组数组。 */
export function tree(db, options = {}) {
  return treeGroups(db, options).groups
}

function sliceTitleMap(db) {
  const rows = db.db.prepare('SELECT id, key, title FROM slices WHERE project_id = ?').all(db.projectId)
  return new Map(rows.map((row) => [row.id, { id: row.id, key: row.key, title: row.title }]))
}

export function sliceDetail(db, sliceId) {
  if (!sliceId) throw notFound('slice id is required')
  const row = db.db.prepare('SELECT * FROM slices WHERE project_id = ? AND id = ?').get(db.projectId, sliceId)
  if (!row) throw notFound('slice not found: ' + sliceId)
  const slice = mapSliceRow(row)
  const tasks = db.db.prepare('SELECT * FROM tasks WHERE project_id = ? AND slice_id = ? ORDER BY created_at ASC').all(db.projectId, sliceId).map(mapTaskRow)
  const sessions = db.db.prepare('SELECT * FROM sessions WHERE project_id = ? AND slice_id = ? ORDER BY started_at ASC').all(db.projectId, sliceId).map(mapSessionRow)
  const documents = db.db.prepare('SELECT * FROM documents WHERE project_id = ? AND slice_id = ? ORDER BY created_at ASC').all(db.projectId, sliceId).map(mapDocumentRow)
  const decisions = db.db.prepare('SELECT * FROM decisions WHERE project_id = ? AND slice_id = ? ORDER BY created_at ASC').all(db.projectId, sliceId).map(mapDecisionRow)
  const evidence = db.db.prepare('SELECT * FROM evidence WHERE project_id = ? AND slice_id = ? ORDER BY created_at DESC').all(db.projectId, sliceId).map(mapEvidenceRow)
  const artifacts = db.db.prepare('SELECT * FROM artifacts WHERE project_id = ? AND slice_id = ? ORDER BY created_at DESC').all(db.projectId, sliceId).map((artifact) => ({
    id: artifact.id,
    kind: artifact.kind,
    path: artifact.path,
    contentHash: artifact.content_hash ?? null,
    bytes: artifact.bytes ?? null,
    createdAt: artifact.created_at,
  }))
  return {
    slice,
    stageKey: sliceStageKey(db, sliceId),
    tasks,
    sessions,
    documents,
    decisions,
    evidence,
    artifacts,
    recentTimeline: db.listEvents({ sliceId, limit: 20 }),
  }
}

export function docPreview(db, docId, options = {}) {
  if (!docId) throw notFound('document id is required')
  const doc = getDocument(db, docId)
  if (!doc) throw notFound('document not found: ' + docId)
  const versions = listDocVersions(db, docId)
  const requested = options.version !== undefined && options.version !== null && options.version !== '' ? Number(options.version) : undefined
  if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) throw notFound('invalid document version: ' + options.version)
  if (requested === undefined && versions.length === 0) {
    return { doc: { ...doc, frozen: Boolean(doc.frozen) }, versions, version: 0, content: '', contentHash: null, frozen: Boolean(doc.frozen) }
  }
  const version = requested === undefined ? doc.currentVersion : requested
  const row = getDocVersion(db, docId, version)
  if (!row) throw notFound('document version not found: ' + docId + ' v' + version)
  const frozen = Boolean(doc.frozen) || Boolean(row.frozen)
  return {
    doc: { ...doc, frozen },
    versions,
    version: Number(row.version),
    content: row.content,
    contentHash: row.contentHash,
    frozen,
  }
}

export function timelinePage(db, options = {}) {
  const afterSeq = Number(options.afterSeq) || 0
  const limit = clamp(Number(options.limit) || 50, 1, EVENT_LIMIT)
  const events = db.listEvents({
    afterSeq,
    limit,
    kinds: options.kinds,
    sliceId: options.sliceId,
  })
  const newest = events.length > 0 ? Math.max(...events.map((event) => event.seq)) : afterSeq
  return { events, revision: db.revision(), afterSeq: newest }
}

/** 面板一次拉取的完整快照（客户端收到 SSE change 后重新 GET 本接口）。 */
export function buildSnapshot(db, options = {}) {
  const root = options.root
  const timelineLimit = clamp(Number(options.timelineLimit) || 20, 1, 100)
  const treeResult = treeGroups(db, { maxNodes: options.maxNodes })
  const slices = sliceTitleMap(db)
  const sessions = listSessions(db).map((session) => ({
    ...session,
    sliceTitle: session.sliceId ? (slices.get(session.sliceId)?.title ?? null) : null,
    // P0-2：面板 sessions tab 必须能看出「这条 active 是不是已经很久没动静了」。
    // 只显示 active 等于把「活着」和「行还是 active」混为一谈 —— 2026-12-05 夜
    // PM 就是照着这个列表重复派单 6 次的。口径与 store.sessionLiveness 完全一致
    // （同一个函数，不另写一份，避免面板和工具各说各话）。
    liveness: sessionLiveness(session).state,
    lastSeenAt: session.lastSeenAt ?? null,
  }))
  // 2026-12-10：会话速率（RPM/TPM）与「用什么渠道/模型」放进同一份快照。
  // 面板 composer 上要显示它们，否则用户只能看到「上下文 17%」这种单一数字，
  // 想知道「现在几个会话在跑、各自多快」只能去翻会话列表甚至猜。
  //
  // 只列**还活着**且有 dshSessionId 的会话：已结束的会话谈速率没有意义（RPM 恒 0）。
  const usageRates = usageRatesSnapshot()
  const sessionUsage = sessions
    .filter(function (session) { return session.status === 'active' && session.dshSessionId })
    .map(function (session) {
      const rate = usageRates[session.dshSessionId] || null
      return {
        sessionId: session.id,
        dshSessionId: session.dshSessionId,
        name: session.name,
        kind: session.kind,
        role: session.role ?? null,
        sliceId: session.sliceId ?? null,
        provider: session.provider ?? null,
        model: session.model ?? null,
        rpm: rate ? rate.rpm : 0,
        tpm: rate ? rate.tpm : 0,
        lastAt: rate ? rate.lastAt : null,
        liveness: session.liveness,
      }
    })
  // 2026-12-10：按**渠道**聚合 —— 限速是上游按渠道/账号算的，不是按会话算的。
  // 用户要看的是「workbuddy 现在 3 个会话共 12 RPM，会不会撞顶」，逐个会话反而看不出危险。
  //
  // 上限从 project.json 的 rateLimits 读（可选）：
  //   { "rateLimits": { "channels": { "workbuddy": { "rpm": 60, "tpm": 200000 } } } }
  // 读不到就只报观测值 —— 配额由 provider 决定，插件不会假装知道。
  // 上限由调用方注入（http.js 有 registry，能读 project.json）；本函数保持纯投影，
  // 不 import registry（那会绕成 registry ↔ snapshot 的环）。
  const channelLimits = (function () {
    const channels = options.rateLimits && options.rateLimits.channels
    return channels && typeof channels === 'object' ? channels : {}
  })()
  const channelUsage = aggregateByChannel(sessionUsage, function (channelId) { return channelLimits[channelId] })
  const pendingDecisions = listPendingDecisions(db).map((decision) => ({
    ...decision,
    sliceTitle: decision.sliceId ? (slices.get(decision.sliceId)?.title ?? null) : null,
  }))
  const ov = overview(db, root)
  // ADR-0007：项目指令（用户口头约定的持久化）。随快照回传，面板直接增删改；
  // 与 L0 注入读的是同一份数据，不会出现「面板改了但 PM 没变」。
  let notes = []
  try { notes = listNotes(db) } catch (error) { notes = [] }
  // ADR-0005 §2.7：交接版本。面板「交接换人」靠它判断 PM 写完了没有
  // （点击时记下版本，轮询/SSE 看到 version 变大就继续建新会话）。
  let handover = null
  try {
    // latestHandover 只用 docs 的两个函数（不碰 store），这里直接传最小依赖，避免在这个热路径引入整包。
    const h = latestHandover(db, { docs: { findDocumentByLogicalKey: findDocumentByLogicalKey, getDocVersion: getDocVersion } })
    handover = h ? { docId: h.docId, version: h.version, updatedAt: h.updatedAt } : null
  } catch (error) { handover = null }
  // ADR-0005 §2.5：PM 的上下文压力（内存观测值，重启后第一步重算）。
  // 面板用它在 composer 上把「交接换人」按钮点亮成警告色 —— 用户不需要自己盯 token 数。
  const pmRowRaw = pmEnsure(db) ?? null
  const pmRow = pmRowRaw ? { ...pmRowRaw, botId: (pmRowRaw.context && pmRowRaw.context.botId) || ('pm:' + db.projectId) } : null
  const pmPressure = pmRow && pmRow.dshSessionId ? (() => {
    try { return readPressure(pmRow.dshSessionId) } catch (error) { return null }
  })() : null
  return {
    initialized: true,
    revision: db.revision(),
    project: { ...ov.project, counts: ov.counts, progress: ov.progress },
    progress: ov.progress,
    stages: ov.stages,
    tree: treeResult.groups,
    truncated: treeResult.truncated,
    sessions,
    // 2026-12-10：会话速率与「用什么渠道/模型」。RPM/TPM 是**观测值**（最近 60 秒），
    // 不是配额 —— 配额由账号/provider 决定，插件读不到。
    sessionUsage,
    channelUsage,
    usageWindowSeconds: Math.round(METER_WINDOW_MS / 1000),
    pm: pmRow,
    pmPressure: pmPressure,
    notes: notes,
    handover: handover,
    pendingDecisions,
    resolvedControlDecisions: listResolvedControlDecisions(db),
    recentTimeline: db.listEvents({ limit: timelineLimit }),
  }
}

export function notFound(message) {
  const error = new Error(message)
  error.code = 'NOT_FOUND'
  error.status = 404
  return error
}
