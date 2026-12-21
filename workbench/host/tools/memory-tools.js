// Bot 记忆工具（ADR-0009 §9.3 + ADR-0012）：只对带 botId 的任务会话（Bot 主会话 / Run / QA / PM）开放。
// 权限由 application/memory-service.js 执行：主会话可写 core/notes、Run/QA 只读+提案、soul 仅人可写。
// 身份统一走 bot-membership.resolveSessionMember（与提示注入、面板一致）；任职变化后重新解析。
// 工具 visibility 为 task；执行时校验 session.context.botId，没有 botId 的普通任务会话明确拒绝。

import { fail } from '../db.js'
import { params, S, N, A, STRING_ARRAY, optionalText, requireText, notifyWrite } from './spec-helpers.js'
import { createMemoryService } from '../../application/memory-service.js'
import { resolveSessionMember } from '../bot-membership.js'

/** 与提示注入/面板共用的成员解析：返回 botId / role / 会话与 Run 绑定。 */
function botIdentityOf(actor) {
  const db = actor && actor.db
  const row = actor && actor.session
  const ctx = row && row.context && typeof row.context === 'object'
    ? row.context
    : (row && row.contextJson ? (() => { try { return JSON.parse(row.contextJson) } catch { return {} } })() : {})
  if (!db || !row) throw fail('NOT_BOT_SESSION', '当前会话不是 Bot 会话（缺少会话绑定）；memory_* 工具不可用。')
  let member
  try { member = resolveSessionMember(db, row) } catch { member = undefined }
  // 撤权/换任/停用后成员解析立刻失败；没有有效成员关系时不回退到 ctx 自报身份。
  if (!member) throw fail('NOT_BOT_SESSION', '当前会话不是有效的 Bot 成员会话；memory_* 工具不可用。')
  if (member.disabled || (row.kind === 'bot' && member.member === false)) {
    throw fail('PERMISSION_DENIED', 'Bot 成员已停用或主会话关系已失效，不能访问记忆。')
  }
  const botId = typeof member.botId === 'string' ? member.botId : ''
  if (!botId) throw fail('NOT_BOT_SESSION', '当前会话不是 Bot 会话（缺少 botId 绑定）；memory_* 工具不可用。')
  const role = member.sessionRole === 'main' ? 'main' : 'run'
  const dshSessionId = actor.dshSessionId || row.dshSessionId || row.dsh_session_id || String(row.id)
  return { botId, role, actorId: dshSessionId, sessionId: dshSessionId, runId: row.id }
}

function serviceOf(actor, options) {
  return createMemoryService(actor.db, botIdentityOf(actor), options)
}

const READ_ACTORS = ['task', 'bot', 'pm', 'qa']

const result = (value, actor, deps, mutating) => {
  if (mutating) { try { notifyWrite(deps, actor) } catch (error) { /* 广播失败不影响写入 */ } }
  return value
}

export const memorySearch = {
  name: 'memory_search',
  description: '检索本 Bot 在本项目的长期记忆，返回 ≤500 token 的片段与出处（path/version），不返回全文，也不签发 readRef。仅作线索；整篇改写前必须 memory_read 完整读取。已失效来源/过期状态不进入检索结果。',
  parameters: params({
    query: S('检索词'),
    limit: N('最大条数，默认 10，最多 10'),
    path: S('限定逻辑路径（可选，如 notes/alipay）'),
  }, ['query']),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    const svc = serviceOf(actor)
    return svc.search(requireText(args.query, 'query'), { limit: args.limit, path: optionalText(args.path) })
  },
}

export const memoryRead = {
  name: 'memory_read',
  description: '完整读取本 Bot 某条记忆（默认当前版本；可指定版本号读历史）。读取成功且未截断时返回服务端签发的 readRef（提交 memory_propose 的基准凭据；绑定 Bot/会话/角色/任职代次/路径/版本/修订/正文指纹，短时有效）。目标不存在时返回 exists:false 与仅用于新建的 readRef。截断预览不含可用 readRef。',
  parameters: params({
    path: S('逻辑路径：soul | core | notes/...'),
    version: N('版本号（可选，默认当前版本）'),
  }, ['path']),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    const svc = serviceOf(actor)
    const version = args.version === undefined || args.version === null ? undefined : Number(args.version)
    // 工具层硬上限 8000 字符（含 JSON 包装）；留出余量，超出则只给截断预览且不签发 readRef。
    return svc.read(requireText(args.path, 'path'), version, { maxOutputChars: 7600, channel: 'tool-read' })
  },
}

export const memoryList = {
  name: 'memory_list',
  description: '列出本 Bot 在本项目的记忆条目（path/title/版本/修订/摘要/复核状态/更新时间）。',
  parameters: params({ kind: S('可选过滤：soul | core | note') }),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    return serviceOf(actor).list({ kind: optionalText(args.kind) })
  },
}

export const memoryHistory = {
  name: 'memory_history',
  description: '查看某条记忆的版本历史（版本号/摘要/作者/来源/时间）。只读历史，不签发 readRef。',
  parameters: params({ path: S('逻辑路径'), limit: N('最多条数，默认 50') }, ['path']),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    return serviceOf(actor).history(requireText(args.path, 'path'), { limit: args.limit })
  },
}

export const memoryWrite = {
  name: 'memory_write',
  description: '写入/更新本 Bot 的长期记忆，生成一个新版本（不可变历史；归档/复核也递增条目修订号）。仅 Bot 主会话可用；soul 只能由人写入。必须给 summary 说明改了什么。并发编辑请带 expected_version。',
  parameters: params({
    path: S('逻辑路径：core | notes/...（soul 仅人可写）'),
    content: S('记忆正文'),
    summary: S('本次修改摘要（必填）'),
    sources: A({ anyOf: [{ type: 'string' }, { type: 'object' }] }, '来源引用（结构化 {kind,id,version?,sha?} 或旧的字符串引用，可空）'),
    tags: STRING_ARRAY('标签（可选）'),
    expected_version: N('乐观并发：期望当前版本号（可选，不匹配拒绝）'),
  }, ['path', 'content', 'summary']),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    const svc = serviceOf(actor)
    const value = svc.write({
      path: requireText(args.path, 'path'),
      content: typeof args.content === 'string' ? args.content : '',
      summary: requireText(args.summary, 'summary'),
      sources: Array.isArray(args.sources) ? args.sources : [],
      tags: Array.isArray(args.tags) ? args.tags : [],
      expectedVersion: args.expected_version,
      state: 'inferred',
    })
    return result(value, actor, deps, true)
  },
}

export const memoryPropose = {
  name: 'memory_propose',
  description: 'Run/QA/任务会话把值得长期保留的内容提交为候选提案（进入待审队列，不直接进入记忆/检索/prompt）。必须先 memory_read 完整读取目标并带上返回的 readRef；新建（目标不存在）用 memory_read 返回的 absent readRef。类别 category 由服务端按风险策略判定：experience 低风险；规范/架构/安全/验收/产品及未知类别必须由人接受。接受时若基准已变返回冲突，需重新读取后重提。',
  parameters: params({
    path: S('目标逻辑路径（core | notes/...）'),
    content: S('候选正文'),
    summary: S('摘要（必填）'),
    readRef: S('服务端 memory_read 返回的 readRef（必需；搜索摘要/截断正文不能代替）'),
    category: S('提案类别：experience | project-convention | architecture | security | acceptance | product-decision；未知类别按高敏处理'),
    sources: A({ anyOf: [{ type: 'string' }, { type: 'object' }] }, '结构化来源 [{kind,id,version?,sha?}]，如 evidence/decision/doc/session/file/url'),
  }, ['path', 'content', 'summary', 'readRef']),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    const identity = botIdentityOf(actor)
    const svc = createMemoryService(actor.db, identity, { requireReadRef: true })
    const value = svc.propose({
      path: requireText(args.path, 'path'),
      content: typeof args.content === 'string' ? args.content : '',
      summary: requireText(args.summary, 'summary'),
      sources: Array.isArray(args.sources) ? args.sources : [],
      category: optionalText(args.category) || 'experience',
      readRef: optionalText(args.readRef),
    })
    return result(value, actor, deps, true)
  },
}

export const memoryProposals = {
  name: 'memory_proposals',
  description: '列出本 Bot 的记忆提案（默认 pending；可用 status=accepted/rejected/invalidated 查历史）。',
  parameters: params({ status: S('pending | accepted | rejected | invalidated（默认 pending）') }),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    return serviceOf(actor).proposals({ status: optionalText(args.status) || 'pending' })
  },
}

export const memoryDecide = {
  name: 'memory_decide',
  description: '接受或拒绝一条待审提案。仅 Bot 主会话/人可用；接受后提案内容成为正式记忆版本并标注来源 Run。soul、规范/架构/安全/验收/产品决策以及未知类别只能由人接受；基准/修订/归档/来源冲突时拒绝（MEMORY_VERSION_CONFLICT 等）且不写入。',
  parameters: params({
    id: S('提案 id'),
    decision: S('accept | reject'),
  }, ['id', 'decision']),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    const svc = serviceOf(actor)
    const value = svc.decide({ id: requireText(args.id, 'id'), decision: optionalText(args.decision) || 'accept' })
    return result(value, actor, deps, true)
  },
}

export const memoryArchive = {
  name: 'memory_archive',
  description: '软归档一条记忆（版本保留，退出检索与 prompt；修订号递增，旧提案被标为 invalidated 不再可采纳）。仅 Bot 主会话/人可用。',
  parameters: params({ path: S('逻辑路径'), reason: S('归档原因（可选）') }, ['path']),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    const svc = serviceOf(actor)
    return result(svc.archive({ path: requireText(args.path, 'path'), reason: optionalText(args.reason) }), actor, deps, true)
  },
}

export const memoryRestore = {
  name: 'memory_restore',
  description: '把某条记忆恢复为历史版本内容（生成一个新版本，不改写历史；修订号递增）。归档条目的恢复是独立显式操作，不会让已失效的旧提案复活。仅 Bot 主会话/人可用。',
  parameters: params({
    path: S('逻辑路径'),
    version: N('要恢复到的版本号'),
    summary: S('恢复摘要（可选）'),
  }, ['path', 'version']),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    const svc = serviceOf(actor)
    const value = svc.restore({
      path: requireText(args.path, 'path'),
      version: Number(args.version),
      summary: optionalText(args.summary),
    })
    return result(value, actor, deps, true)
  },
}

export const memoryReview = {
  name: 'memory_review',
  description: '仅更新一条记忆的复核状态/复核人/原因（正文不变，也生成新版本并递增 entryRevision，用于刷新常驻元数据）。soul 仅人可复核；Run/QA 不可调用。',
  parameters: params({
    path: S('逻辑路径'),
    state: S('verified | inferred | stale | disputed'),
    summary: S('本次复核摘要（可选）'),
    reviewedBy: S('复核人（verified 必填，可由人/主会话提供）'),
    reviewedAt: S('复核时间（可选，ISO）'),
    statusReason: S('状态原因（可选）'),
    confidence: N('置信度 0..1（可选）'),
    expected_version: N('乐观并发：期望当前版本号（可选）'),
  }, ['path', 'state']),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    const svc = serviceOf(actor)
    const value = svc.review({
      path: requireText(args.path, 'path'),
      state: requireText(args.state, 'state'),
      summary: optionalText(args.summary),
      reviewedBy: optionalText(args.reviewedBy),
      reviewedAt: optionalText(args.reviewedAt),
      statusReason: optionalText(args.statusReason),
      confidence: args.confidence,
      expectedVersion: args.expected_version,
    })
    return result(value, actor, deps, true)
  },
}

export const memoryUnarchive = {
  name: 'memory_unarchive',
  description: '显式取消归档一条记忆（独立操作；不复活旧提案/旧读取回执，之后需重新读取）。仅 Bot 主会话/人可用。',
  parameters: params({ path: S('逻辑路径'), reason: S('取消归档原因（可选）') }, ['path']),
  actors: READ_ACTORS,
  execute: async function (args, _exec, actor, deps) {
    const svc = serviceOf(actor)
    return result(svc.unarchive({ path: requireText(args.path, 'path'), reason: optionalText(args.reason) }), actor, deps, true)
  },
}

export const MEMORY_TOOLS = [
  memorySearch, memoryRead, memoryList, memoryHistory,
  memoryWrite, memoryPropose, memoryProposals, memoryDecide,
  memoryArchive, memoryRestore, memoryReview, memoryUnarchive,
]
export const MEMORY_TOOL_NAMES = MEMORY_TOOLS.map((t) => t.name)

/**
 * 单独注册 Bot 记忆工具（从 index.js 调用，不进 createToolSpecs 主清单）。
 * 复用主工具注册同样的 OBJECT_OUTPUT + capToolOutput + 可见性守门口径。
 */
export function registerMemoryTools(ctx, deps) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') return []
  const { OBJECT_OUTPUT, capToolOutput } = deps.toolInternals || {}
  const registered = []
  for (const spec of MEMORY_TOOLS) {
    const definition = {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: OBJECT_OUTPUT || { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
      execute: async function (args, exec) {
        const { resolveActor, isToolVisibleActor } = deps.orchestration || {}
        let actor
        if (resolveActor) {
          actor = resolveActor(deps, exec && exec.agent)
          if (!isToolVisibleActor(actor) || !Array.isArray(spec.actors) || !spec.actors.includes(actor.kind)) {
            throw fail('PERMISSION_DENIED', '工具 ' + spec.name + ' 仅 Bot 任务会话可用；当前是 ' + (actor && actor.kind))
          }
        }
        const value = await spec.execute(args || {}, exec, actor, deps)
        // memory_read 自己保证结果在工具上限内且只有完整正文才签发 readRef；其余工具走统一裁剪。
        if (spec.name === 'memory_read') return value
        return capToolOutput ? capToolOutput(value) : value
      },
    }
    registered.push({ name: spec.name, dispose: ctx.tools.register(definition) })
  }
  return registered
}
