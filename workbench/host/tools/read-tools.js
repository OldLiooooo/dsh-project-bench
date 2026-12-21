// 只读工具（T4）：project_status / project_brief / project_recall / doc_list / doc_get /
// task_list / slice_list。PM 与任务会话都可用；子 agent/普通会话不可见。
import { fail } from '../db.js'
import { estimateTokens, truncateToTokens } from '../util.js'
import { compileContext } from '../context.js'
import { resolveSlice } from '../orchestration.js'
import { params, S, N, optionalText, requireProjectActor } from './spec-helpers.js'
import { readBuildInfo } from '../build.js'

const RECALL_BUDGET_DEFAULT = 500

// ADR-0004 §2.1：列表工具的输出预算。
//
// 为什么要有这一节：lumio PM 会话（978 轮）的真实上下文中位数 44 万 token，p90 69 万，
// 其中压缩后仍留在 surface 上的 13 条工具结果合计 41 万字符 —— 单条 slice_list / doc_list
// 就 5 万字符（DSH 的 spill 上限），因为它们一次返回全表 JSON。用户的指令在 60 万 token
// 里占 0.003%，PM 不是「忘了」，是看不见。
//
// 规则：默认 limit 20、最大 50；超限时返回 truncated/total/nextCursor；默认排除终态。
// 要全量的人读视图走面板（snapshot.js），不要走模型工具。
export const LIST_LIMIT_DEFAULT = 20
export const LIST_LIMIT_MAX = 50
// 终态：模型几乎从不需要在「列出在办」时看到它们；要历史就显式传 status。
const TERMINAL_SLICE_STATUS = ['verified', 'abandoned', 'archived', 'cut']
const TERMINAL_TASK_STATUS = ['done', 'cancelled', 'canceled']
const TERMINAL_DOC_STATUS = []

function clampLimit(args) {
  const raw = Number(args && args.limit)
  if (!Number.isFinite(raw) || raw <= 0) return LIST_LIMIT_DEFAULT
  return Math.min(Math.floor(raw), LIST_LIMIT_MAX)
}

/**
 * 按游标切一页。cursor = 上一页最后一条的 cursorOf 值，不是 offset：
 * 列表在两次调用之间会被增删，offset 会跳过或重复条目。
 * 游标找不到（那条已被删/改）时从头发一页 —— 宁可重复，不要漏。
 * @returns {{items:object[], total:number, truncated:boolean, nextCursor?:string}}
 */
function takePage(rows, limit, cursor, cursorOf) {
  const start = cursor ? rows.findIndex((row) => cursorOf(row) === cursor) : -1
  const from = start >= 0 ? start + 1 : 0
  const items = rows.slice(from, from + limit)
  const truncated = from + limit < rows.length
  const last = items[items.length - 1]
  return { items, total: rows.length, truncated, nextCursor: truncated && last ? cursorOf(last) : undefined }
}

function escapeLike(text) {
  return String(text).replace(/[#%_]/g, function (ch) { return '#' + ch })
}

function minimalDocument(doc) {
  return {
    id: doc.id,
    logicalKey: doc.logicalKey,
    type: doc.type,
    title: doc.title,
    status: doc.status,
    version: doc.currentVersion,
    sliceId: doc.sliceId,
    stage: doc.stage,
    updatedAt: doc.updatedAt,
  }
}

function minimalTask(task) {
  // ADR-0004：acceptance 全文（常 1–3k 字）不进列表；要验收用 project_brief。
  return {
    id: task.id,
    sliceId: task.sliceId,
    title: task.title,
    status: task.status,
    assigneeSession: task.assigneeSession,
    hasAcceptance: Boolean(task.acceptance && Object.keys(task.acceptance).length > 0),
    updatedAt: task.updatedAt,
  }
}

function minimalSlice(slice) {
  // ADR-0004：handoff 摘要（200 字 × 200 条 = 4 万字符）不进列表；要交接用 project_brief。
  return {
    id: slice.id,
    key: slice.key,
    title: slice.title,
    type: slice.type,
    status: slice.status,
    ownerRole: slice.ownerRole,
    ownerSession: slice.ownerSession,
    parentId: slice.parentId,
    hasHandoff: Boolean(slice.currentHandoff),
    updatedAt: slice.updatedAt,
  }
}

/** project_status：项目/阶段/切片/待决策/活跃任务会话（读）。 */
export const projectStatus = {
  name: 'project_status',
  description: '查看当前项目状态：项目名、阶段与门禁、在办切片、待决策、活跃任务会话、你的角色身份。任何项目会话可调用，用于每步确认全局状态。',
  parameters: params({}, []),
  actors: ['pm', 'task', 'qa', 'bot', 'ended'],
  execute: async function (_args, _exec, actor, deps) {
    const overview = deps.project.overview(actor.db, actor.root)
    const decisions = deps.store.listDecisions(actor.db, { status: 'pending' }).slice(0, 10).map(function (decision) {
      return {
        id: decision.id,
        title: decision.title,
        question: decision.question,
        options: decision.options,
        recommended: decision.recommended,
        irreversible: decision.irreversible,
        gate: decision.gate,
        stage: decision.stage,
        sliceId: decision.sliceId,
      }
    })
    const sessions = deps.store.listSessions(actor.db, { status: 'active' }).map(function (session) {
      // P0-2：只报 status='active' 是不够的 —— 2026-12-05 夜 PM 就是对着「active」重复派单 6 次。
      // 这里补上 lastSeenAt 与 liveness，让「多久没动静」变成一个能看见的数，而不是靠猜。
      const liveness = deps.store.sessionLiveness(session)
      // ADR-0004 §2.1：PM 用 provider/model/id 都要用不到（派单按名字、回收执按 name），
      // 实测 project_status 最大 7,913 字符、离 8k 硬上限只差 87 —— 这几个字段是先砍的。
      return {
        name: session.name,
        kind: session.kind,
        role: session.role,
        sliceId: session.sliceId,
        status: session.status,
        liveness: liveness.state,
        silentForMs: liveness.ageMs,
      }
    })
    const stages = overview.stages || []
    const activeIndex = stages.findIndex(function (stage) { return stage.status === 'active' })
    const stageWindow = stages.filter(function (stage, index) {
      return stage.status === 'active' || (activeIndex >= 0 && Math.abs(index - activeIndex) === 1)
    })
    return {
      project: overview.project,
      // P0-2：装的是哪版。没有它，「这个修复到底跑没跑」只能靠进程启动时间猜。
      build: readBuildInfo(),
      counts: overview.counts,
      // v5：进度只报 verified 口径。PM 用它回答「到哪了」，而不是数 done。
      progress: overview.progress,
      stages: stageWindow.map(function (stage) { return { key: stage.key, name: stage.name, status: stage.status, gate: stage.gate } }),
      pendingDecisions: decisions,
      activeSessions: sessions,
      self: { actorKind: actor.kind, role: actor.role, name: actor.name, sliceId: actor.sliceId, root: actor.root },
    }
  },
}

/**
 * session_list：列出会话（含已结束/失败的），回答「它是怎么没的」。
 *
 * 为什么必须有：project_status 只列 active —— 队友一挂就从列表里消失，
 * PM 只能看到「它不见了」，看不到 failureCode / 最后一次心跳。
 * 这里把 ended 会话也列出来，并按 (kind, status, sliceId) 过滤。
 */
export const sessionList = {
  name: 'session_list',
  description: '列出项目会话（含已结束/失败/中断的）：状态、是否有心跳、最后一次心跳、失败码与失败原因、绑定切片。默认 20 条、最多 50 条。用来回答「谁挂了、为什么、多久没动静」。',
  parameters: params({
    kind: S('会话种类：pm|task|qa（可选）'),
    status: S('状态：active|done|failed|interrupted|ended（可选；不传=全部）'),
    sliceId: S('只看某个切片的会话（可选）'),
    limit: N('返回条数，默认 20、最多 50'),
  }, []),
  actors: ['pm', 'task', 'qa', 'bot', 'ended'],
  execute: async function (args, _exec, actor, deps) {
    const limit = Math.max(1, Math.min(Number(args.limit) || 20, 50))
    const kind = optionalText(args.kind)
    const status = optionalText(args.status)
    const sliceId = optionalText(args.sliceId)
    const all = deps.store.listSessions(actor.db, {
      kind: kind || undefined,
      status: status || undefined,
      sliceId: sliceId || undefined,
    })
    const total = all.length
    const sessions = all.slice(0, limit).map(function (session) {
      const liveness = deps.store.sessionLiveness(session)
      return {
        id: session.id,
        name: session.name,
        kind: session.kind,
        role: session.role,
        sliceId: session.sliceId,
        status: session.status,
        // active 才有意义的两个字段：null 比编一个 0 更诚实。
        liveness: session.status === 'active' ? liveness.state : null,
        lastSeenAt: session.lastSeenAt ?? null,
        silentForMs: session.status === 'active' ? (liveness.ageMs ?? null) : null,
        // 为什么结束的：这三个字段是「挂了要能查」的全部依据。
        failureCode: session.failureCode ?? null,
        failureDetail: session.failureDetail ?? null,
        failureAt: session.failureAt ?? null,
        attempt: session.attempt ?? null,
        startedAt: session.startedAt ?? null,
        endedAt: session.endedAt ?? null,
        dshSessionId: session.dshSessionId ?? null,
      }
    })
    return {
      sessions: sessions,
      total: total,
      truncated: total > sessions.length,
      // 直接把「下一步」写进回执：PM 看到一堆 interrupted 时不用再去猜怎么办。
      nextStep: sessions.some(function (row) { return row.status === 'interrupted' || row.status === 'failed' })
        ? '有失败/中断的会话：看 failureCode + failureDetail；要重来就重新 session_spawn_task（同切片同角色会自动接替）。'
        : undefined,
    }
  },
}

/** project_brief：当前切片 L2 简报（PM 可指定 sliceId/sliceKey）。 */
export const projectBrief = {
  name: 'project_brief',
  description: '获取切片简报（L2）：切片状态、验收、交接摘要、相关文档标题与摘要、待决策、最近事件。任务会话默认本切片；PM 可传 sliceId/sliceKey。',
  parameters: params({
    sliceId: S('切片 id（可选；任务会话默认本切片）'),
    sliceKey: S('切片 key（可选，PM 用）'),
  }, []),
  actors: ['pm', 'task', 'qa', 'bot', 'ended'],
  execute: async function (args, _exec, actor, deps) {
    let sliceId = args.sliceId
    if (!sliceId && args.sliceKey) sliceId = resolveSlice(deps, actor, { sliceKey: args.sliceKey }).id
    if (!sliceId && actor.kind === 'task') sliceId = actor.sliceId
    const compiled = compileContext(actor.db, {
      roleKind: actor.kind,
      role: actor.role,
      sessionId: actor.session ? actor.session.id : undefined,
      sliceId: sliceId,
      taskId: actor.session && actor.session.context ? actor.session.context.taskId : undefined,
      includeL1: false,
      includeL2: true,
    })
    return { sliceId: sliceId || null, brief: compiled.parts.l2 || compiled.text, used: compiled.used, degraded: compiled.degraded }
  },
}

/** project_recall：≤500 token 片段检索（文档章节/决策/事件）。 */
export const projectRecall = {
  name: 'project_recall',
  description: '按需检索项目记忆，返回 ≤500 token 的片段与出处（文档章节/决策/事件），不返回全文。用于 2k 注入不够时补充上下文。',
  parameters: params({
    query: S('检索词（中文两字也可，走 LIKE 兜底）'),
    hint: S('检索方向提示：doc/decision/event（可选）'),
    limit: N('最大命中数，默认 5，最多 10'),
  }, ['query']),
  actors: ['pm', 'task', 'qa', 'bot', 'ended'],
  execute: async function (args, _exec, actor, deps) {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) throw fail('INVALID', 'query 必须是非空字符串')
    const limit = Math.max(1, Math.min(Number(args.limit) || 5, 10))
    const hint = typeof args.hint === 'string' ? args.hint.trim().toLowerCase() : ''
    const lines = []
    let hits = 0
    const addLine = function (line) {
      if (lines.length >= limit) return
      lines.push(line)
      hits += 1
    }
    if (hint === '' || hint.indexOf('doc') >= 0) {
      let sections = []
      try { sections = deps.docs.searchDocSections(actor.db, { query: query, limit: limit }) } catch (error) { sections = [] }
      for (const section of sections) {
        if (lines.length >= limit) break
        addLine('[doc] ' + section.title + '｜' + section.heading + '｜v' + section.version + '｜' + section.snippet + '｜ref:doc:' + section.documentId + '@' + section.version)
      }
    }
    if (hint === '' || hint.indexOf('decision') >= 0) {
      try {
        const like = '%' + escapeLike(query) + '%'
        const rows = actor.db.db.prepare("SELECT * FROM decisions WHERE project_id = ? AND (title LIKE ? ESCAPE '#' OR question LIKE ? ESCAPE '#') ORDER BY created_at DESC LIMIT 3").all(actor.db.projectId, like, like)
        for (const row of rows) {
          if (lines.length >= limit) break
          addLine('[decision] ' + row.title + '｜' + String(row.question || '').slice(0, 120) + '｜status=' + row.status + '｜ref:decision:' + row.id)
        }
      } catch (error) { /* 检索失败跳过该来源 */ }
    }
    if (hint === '' || hint.indexOf('event') >= 0) {
      try {
        const events = actor.db.listEvents({ limit: 200 })
        const found = events.filter(function (event) {
          const text = (event.kind || '') + ' ' + (event.payload ? JSON.stringify(event.payload) : '')
          return text.indexOf(query) >= 0
        })
        for (const event of found.slice(0, 3)) {
          if (lines.length >= limit) break
          addLine('[event] #' + event.seq + ' ' + event.kind + '｜' + String(event.at || '') + '｜' + JSON.stringify(event.payload || {}).slice(0, 120))
        }
      } catch (error) { /* 检索失败跳过该来源 */ }
    }
    if (lines.length === 0) return { query: query, results: '', hits: 0, used: 0, note: '没有命中；可换关键词或直接用 doc_list/doc_get。' }
    const body = lines.join('\n')
    const results = truncateToTokens(body, RECALL_BUDGET_DEFAULT)
    return { query: query, results: results, hits: hits, used: estimateTokens(results), truncated: results !== body }
  },
}

/** doc_list：文档列表（可按切片/类型/状态过滤）。ADR-0004：默认 20 条、必须带过滤条件。 */
export const docList = {
  name: 'doc_list',
  description: '列出项目文档（id/类型/logicalKey/标题/状态/当前版本），默认 20 条、最多 50 条，超限返回 truncated/total/nextCursor。必须给 sliceId 或 type 之一（全量列表请用面板）。要正文用 doc_get。',
  parameters: params({
    sliceId: S('切片 id（与 type 至少一个）'),
    type: S('文档类型：prd|ux|adr|design|spec|report|handoff|retro（与 sliceId 至少一个）'),
    status: S('文档状态：draft|review|approved|frozen（可选）'),
    limit: N('最多返回条数，默认 20，最大 50（可选）'),
    cursor: S('上一页返回的 nextCursor（可选）'),
  }, []),
  actors: ['pm', 'task', 'qa', 'bot', 'ended'],
  execute: async function (args, _exec, actor, deps) {
    const filter = {}
    if (args.sliceId) filter.sliceId = args.sliceId
    if (args.type) filter.type = args.type
    if (args.status) filter.status = args.status
    if (!filter.sliceId && !filter.type) {
      throw fail('INVALID', 'doc_list 需要 sliceId 或 type 之一：全量列表会一次返回几百篇文档把上下文撑爆（ADR-0004）。要找特定文档请用 project_recall。')
    }
    const limit = clampLimit(args)
    const documents = deps.docs.listDocuments(actor.db, filter)
    const cursorOf = (doc) => doc.logicalKey
    const page = takePage(documents, limit, args.cursor, cursorOf)
    return {
      count: page.items.length,
      documents: page.items.map(minimalDocument),
      total: page.total,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    }
  },
}

/** doc_get：按 id 或 logicalKey 读取指定版本（默认最新版），内容超长会截断。 */
export const docGet = {
  name: 'doc_get',
  description: '读取文档指定版本（默认最新版）。返回正文但会截断到约 1500 token；需要更细请用 project_recall 检索章节。',
  parameters: params({
    id: S('文档 id（与 logicalKey 二选一）'),
    logicalKey: S('文档逻辑键，如 prd/payment-refund（与 id 二选一）'),
    version: N('版本号（可选，默认最新版）'),
  }, []),
  actors: ['pm', 'task', 'qa', 'bot', 'ended'],
  execute: async function (args, _exec, actor, deps) {
    let doc
    if (args.id) doc = deps.docs.getDocument(actor.db, args.id)
    else if (args.logicalKey) doc = deps.docs.findDocumentByLogicalKey(actor.db, args.logicalKey)
    else throw fail('INVALID', '需要 id 或 logicalKey')
    if (!doc) throw fail('NOT_FOUND', '文档不存在：' + (args.id || args.logicalKey))
    const versionNumber = args.version === undefined || args.version === null ? doc.currentVersion : Number(args.version)
    const version = deps.docs.getDocVersion(actor.db, doc.id, versionNumber)
    if (!version) throw fail('NOT_FOUND', '文档版本不存在：' + doc.id + ' v' + versionNumber)
    const capped = truncateToTokens(version.content || '', 1500)
    return {
      doc: minimalDocument(doc),
      version: { version: version.version, contentHash: version.contentHash, frozen: version.frozen, createdAt: version.createdAt },
      content: capped,
      truncated: capped !== (version.content || ''),
      used: estimateTokens(capped),
    }
  },
}

/** task_list：任务列表。ADR-0004：默认 20 条、默认不含终态、不再回 acceptance 全文。 */
export const taskList = {
  name: 'task_list',
  description: '列出任务（id/切片/标题/状态/负责人），默认 20 条、最多 50 条、默认不含 done/cancelled；超限返回 truncated/total/nextCursor。验收全文请用 project_brief。',
  parameters: params({
    sliceId: S('切片 id（可选）'),
    status: S('任务状态（可选；显式传入时不再自动排除终态）'),
    limit: N('最多返回条数，默认 20，最大 50（可选）'),
    cursor: S('上一页返回的 nextCursor（可选）'),
  }, []),
  actors: ['pm', 'task', 'qa', 'bot', 'ended'],
  execute: async function (args, _exec, actor, deps) {
    const filter = {}
    if (args.sliceId) filter.sliceId = args.sliceId
    if (args.status) filter.status = args.status
    const limit = clampLimit(args)
    let tasks = deps.store.listTasks(actor.db, filter)
    if (!args.status) tasks = tasks.filter((task) => !TERMINAL_TASK_STATUS.includes(task.status))
    const cursorOf = (task) => task.id
    const page = takePage(tasks, limit, args.cursor, cursorOf)
    return {
      count: page.items.length,
      tasks: page.items.map(minimalTask),
      total: page.total,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    }
  },
}

/** slice_list：切片列表。ADR-0004：默认 20 条、默认只回在办切片、不再回 handoff。 */
export const sliceList = {
  name: 'slice_list',
  description: '列出项目切片（id/key/标题/类型/状态/owner），默认 20 条、最多 50 条、默认只回在办（open/in_progress/review/blocked）；超限返回 truncated/total/nextCursor。已验收的历史切片请显式传 status=verified。交接正文请用 project_brief。',
  parameters: params({
    status: S('切片状态（可选；显式传入时不再自动排除终态）'),
    limit: N('最多返回条数，默认 20，最大 50（可选）'),
    cursor: S('上一页返回的 nextCursor（可选）'),
  }, []),
  actors: ['pm', 'task', 'qa', 'bot', 'ended'],
  execute: async function (args, _exec, actor, deps) {
    const limit = clampLimit(args)
    let slices = deps.store.listSlices(actor.db, { status: args.status || undefined })
    if (!args.status) slices = slices.filter((slice) => !TERMINAL_SLICE_STATUS.includes(slice.status))
    const cursorOf = (slice) => slice.key
    const page = takePage(slices, limit, args.cursor, cursorOf)
    return {
      count: page.items.length,
      slices: page.items.map(minimalSlice),
      total: page.total,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    }
  },
}

export function createReadTools(_ctx, _deps) {
  return [projectStatus, projectBrief, projectRecall, docList, docGet, taskList, sliceList, sessionList]
}
