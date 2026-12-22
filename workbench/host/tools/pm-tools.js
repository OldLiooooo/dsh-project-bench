// PM（项目办公室）工具（T4）：切片/任务/会话/决策/门禁/导出导入。仅 project-office 会话可见。
import { randomUUID } from 'node:crypto'
import { fail } from '../db.js'
import { newId, nowIso, estimateTokens, sha256 } from '../util.js'
import { TASK_ROLES, ROLE_HELP, isKnownRole, taskSessionName } from '../roles.js'
import { resolveSlice, spawnTaskSession, spawnQaSession, canDeliverToSession } from '../orchestration.js'
import { schedulerMode, executeUnifiedDispatch, workPolicy, setWorkPolicy } from '../unified-dispatch.js'
import { capacityServiceForDb } from '../capacity-bridge.js'

/** T27：容量账本启用后，没有 reserve/attempt/settle 生命周期的旧派单/追加消息入口必须失败关闭。 */
function assertLegacyCapacityGate(actor, path) {
  let service = null
  try { service = capacityServiceForDb(actor.db) } catch { service = { unavailable: true } }
  if (service) {
    throw fail('LEGACY_PATH_UNSUPPORTED_WITH_CAPACITY', '共享容量账本已启用：' + path + ' 没有容量预留/结算生命周期，拒绝绕过；请走统一派单，或先停用容量账本/让现有 Run 收工', {
      path, scheduler: schedulerMode(actor.db), reason: 'CAPACITY_REQUIRES_UNIFIED_DISPATCH',
    })
  }
}
import { controlPlaneFor } from '../control-plane.js'
import { validateGateTarget } from '../project.js'
import * as store from '../store.js'
import { parseDecisionTime } from '../../domain/decision.js'
import { resolveNow, digestJson, evidenceRefsDigest } from '../decision-policy.js'
import { checkDeliverableType } from '../project-defaults.js'
import { runProjectCheckers, summarizeCheckRun } from '../checkers.js'
import { assertSliceHasTrustedEvidence, assertTrustedEvidenceAmong } from '../../evidence/trust.js'
import { reconcile } from '../reconcile.js'
import { processHealth } from '../health.js'
import {
  params, S, N, B, A, STRING_ARRAY, requireProjectActor, requireText, optionalText,
  notifyWrite, currentStageOf, exportMapOf, rootOf,
} from './spec-helpers.js'

/** 规范化截止时间：接受严格 ISO 8601 带时区字符串；非法（含已过期）由服务端策略在写前拒绝，不静默丢。 */
function normalizeDeadline(value) {
  if (value === undefined) return undefined
  const ms = parseDecisionTime(String(value))
  if (ms === null) {
    throw fail('INVALID', 'deadline 必须是合法 ISO 8601 带时区时间（如 2026-12-21T18:00:00+08:00）：' + value, { field: 'deadline', reason: 'DEADLINE_INVALID' })
  }
  return new Date(ms).toISOString()
}

/**
 * 会话存活口径（P0-2）。直接复用 store.sessionLiveness —— 它只吃**纯 session 对象**、
 * 不需要 db，所以这里没有理由再抄一份阈值。
 *
 * 2026-12-09（task-e80713d9）：这里以前写死 `const STALE_MS = 30 * 60 * 1000`，注释却声称
 * 「阈值只有一处定义（store.DEFAULT_STALE_SESSION_MS），口径不会漂」—— 实际就是漂了：
 * store 侧改成可配置 + 在飞豁免之后，这份拷贝仍按 30 分钟硬判，于是 PM 侧（派单/发消息/
 * 派验收的回执与接替判断）会把正在跑 gate 的会话报成 stale 并去接替它。
 * 现在只留一处口径（store.resolveStaleSessionMs），这个函数退化成一行转发。
 */
function livenessOf(session) {
  return store.sessionLiveness(session).state
}

/** 失联阈值的「分钟」文案：不写死数字，避免口径改了而提示还在说 30 分钟。 */
function staleThresholdText() {
  return String(Math.round(store.resolveStaleSessionMs() / 60000)) + ' 分钟'
}

function minimalSession(session) {
  return {
    id: session.id,
    name: session.name,
    kind: session.kind,
    role: session.role,
    sliceId: session.sliceId,
    dshSessionId: session.dshSessionId,
    provider: session.provider,
    model: session.model,
    reasoningEffort: session.reasoningEffort,
    status: session.status,
    // P0-2：派单/发消息回执里也带上存活口径，PM 不必再自己推「它还在不在跑」。
    lastSeenAt: session.lastSeenAt,
    liveness: livenessOf(session),
  }
}

/** project_init：幂等初始化项目（PM）。 */
export const projectInit = {
  name: 'project_init',
  description: '初始化/确认当前工作区项目运行时（建 .project/、DB、7 阶段并把 S1 置为 active）。幂等；PM 会话启动时通常已自动初始化。',
  parameters: params({ name: S('项目名称（可选，默认工作区标题）') }, []),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const workspaceId = actor.rootInfo && actor.rootInfo.workspaceId
    if (!workspaceId) throw fail('INVALID', '无法确定当前工作区 id')
    const result = deps.project.initProject(deps.registry, { workspaceId: workspaceId, name: optionalText(args.name) })
    notifyWrite(deps, actor)
    return { initialized: true, ...result, root: actor.root }
  },
}

/** slice_create：建切片。 */
export const sliceCreate = {
  name: 'slice_create',
  description: '创建切片（工作项 workitem 或模块 module）。key 是全局唯一短标识（会用于任务会话命名 角色-key-动作）。',
  parameters: params({
    key: S('切片唯一 key（如 payment-refund）'),
    title: S('切片标题'),
    type: S('workitem | module，默认 workitem'),
    parentId: S('父切片 id（可选）'),
    acceptance: { type: 'object', additionalProperties: true, description: '切片验收标准（JSON 对象，可选）' },
  }, ['key', 'title']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const slice = deps.store.createSlice(actor.db, {
      key: requireText(args.key, 'key'),
      title: requireText(args.title, 'title'),
      type: optionalText(args.type) || 'workitem',
      parentId: optionalText(args.parentId),
      acceptance: args.acceptance,
    })
    notifyWrite(deps, actor)
    return { slice: slice }
  },
}

/** slice_update：更新切片状态/owner/交接摘要。 */
export const sliceUpdate = {
  name: 'slice_update',
  description: '更新切片状态 / owner 角色 / 交接摘要。PM 可更新任意切片；任务会话只能更新本切片（且不能改 ownerRole）。',
  parameters: params({
    id: S('切片 id'),
    status: S('新状态（如 open/in_progress/review/done/blocked）'),
    ownerRole: S('owner 角色（PM 可用；产品/UX/架构/码农/测试/发布/复盘）'),
    title: S('新标题（可选）'),
    currentHandoff: S('交接摘要（可选，1-3 行）'),
  }, ['id']),
  actors: ['pm', 'task'],
  execute: async function (args, _exec, actor, deps) {
    const id = requireText(args.id, 'id')
    if (actor.kind === 'task') {
      if (id !== actor.sliceId) throw fail('PERMISSION_DENIED', '任务会话只能更新自己绑定的切片：' + (actor.sliceId || '(无)'))
      if (args.ownerRole !== undefined) throw fail('PERMISSION_DENIED', '任务会话不能修改切片 ownerRole')
    }
    const updated = deps.store.updateSliceStatus(actor.db, {
      id: id,
      status: optionalText(args.status),
      ownerRole: optionalText(args.ownerRole),
      title: optionalText(args.title),
      currentHandoff: args.currentHandoff === undefined ? undefined : String(args.currentHandoff),
      role: actor.role,
    })
    notifyWrite(deps, actor)
    return { slice: updated }
  },
}

/**
 * slice_scope：声明/查看/清空切片的写作用域（PM）。
 *
 * 为什么必须有这个工具：没有作用域声明，收工的「片外零改动」校验就永远只能返回
 * verifiable=false（无法区分片内片外）。声明入口缺失会让整套校验形同虚设——
 * 这也是「约束要么在 DB，要么在领域函数」的必然结果：可判定的前提是**有人能声明边界**。
 */
export const sliceScope = {
  name: 'slice_scope',
  description: '声明切片的写作用域（路径模式，如 src/refund/**）。声明后收工时会用真实 git diff 校验改动是否越界；不声明则无法判定（收工会如实标注未校验）。action=list 查看，declare 追加模式，clear 清空。',
  parameters: params({
    action: S('list | declare | clear（默认 list）'),
    sliceId: S('切片 id（与 sliceKey 二选一）'),
    sliceKey: S('切片 key（与 sliceId 二选一）'),
    patterns: STRING_ARRAY('路径模式数组，如 ["src/refund/**","tests/refund/**"]（declare 必填）'),
  }, []),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const action = optionalText(args.action) || 'list'
    if (action !== 'list' && action !== 'declare' && action !== 'clear') throw fail('INVALID', 'action 必须是 list / declare / clear')
    const slice = resolveSlice(deps, actor, { sliceId: optionalText(args.sliceId), sliceKey: optionalText(args.sliceKey) })
    if (action === 'list') {
      return { slice: { id: slice.id, key: slice.key }, scopes: deps.scope.listSliceScopes(actor.db, slice.id), declared: slice.scopeDeclared }
    }
    if (action === 'declare') {
      const patterns = Array.isArray(args.patterns) ? args.patterns : []
      if (patterns.length === 0) throw fail('INVALID', 'declare 需要 patterns（至少 1 个路径模式）')
      const scopes = deps.scope.declareSliceScope(actor.db, { sliceId: slice.id, patterns, addedBy: actor.dshSessionId })
      notifyWrite(deps, actor)
      return { slice: { id: slice.id, key: slice.key }, scopes, declared: true }
    }
    const cleared = deps.scope.clearSliceScope(actor.db, { sliceId: slice.id, addedBy: actor.dshSessionId })
    notifyWrite(deps, actor)
    return { slice: { id: slice.id, key: slice.key }, cleared: cleared.removed, declared: false }
  },
}

// scope_policy：项目级收工作用域策略（v6.3）。
//
// 为什么必须有这个工具：v4 引入了 scopePolicy=declare 与 acceptedOutOfScope，但全仓没有任何写入方
// （project-defaults.createProjectJson 不产出该键，只有 scope.js 在读）。结果是 lumio 真库上
// 「由 PM 显式接受越界」这条通道整体不可达，PM 只能反复 slice_scope 加路径（实测 16 分钟内改了 4 次）。
// 逃生门要么可达、要么不要存在；这里选前者，并把它做成需要写理由的显式动作。
export const scopePolicy = {
  name: 'scope_policy',
  description: '查看/设置项目级收工作用域策略（strict|declare|off）。strict=片外改动一律拒绝（默认）；declare=片外改动需 PM 显式接受（session_finish_task 传 acceptedOutOfScope+outOfScopeReason）；off=只报告不拦。crossScope（改动其它切片已声明的地盘）任何策略下都不默认接受。',
  parameters: params({
    action: S('get | set（默认 get）'),
    policy: S('strict | declare | off（set 必填）'),
    reason: S('改成该策略的理由（set 必填，会落进事件时间线）'),
  }, []),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const action = optionalText(args.action) || 'get'
    if (action !== 'get' && action !== 'set') throw fail('INVALID', 'action 必须是 get / set')
    const registry = deps.registry
    const projectJson = registry && typeof registry.projectJson === 'function' ? registry.projectJson(actor.root) : undefined
    // 缺陷 4：get 用 scopePolicyInfo 带出来源，让「字段缺失 → 默认 strict」显式可见，
    // 不再让 agent 拿着一份缺字段的旧快照静默按 strict 判定。
    const info = deps.scope.scopePolicyInfo(projectJson)
    const current = info.policy
    if (action === 'get') return { policy: current, source: info.source, configPath: info.configPath }
    const next = requireText(args.policy, 'policy')
    if (deps.scope.SCOPE_POLICIES.indexOf(next) < 0) throw fail('INVALID', 'policy 必须是 ' + deps.scope.SCOPE_POLICIES.join(' / '))
    const reason = requireText(args.reason, 'reason')
    if (!registry || typeof registry.updateProjectJson !== 'function') throw fail('UNAVAILABLE', 'registry 不支持写 project.json（配置写入入口未接线）')
    const written = registry.updateProjectJson(actor.root, { scopePolicy: next })
    // 配置变更也是事实：记进时间线，否则「谁把项目放宽到 off」事后无从查起。
    try {
      actor.db.tx(function () {
        actor.db.appendEvent({
          kind: 'project/config',
          subjectType: 'project',
          subjectId: actor.db.projectId,
          actorSession: actor.dshSessionId,
          role: actor.role,
          payload: { key: 'scopePolicy', from: current, to: next, reason: reason.slice(0, 300), jsonPath: written.jsonPath },
        })
        return true
      })
    } catch (error) { /* 事件写失败不阻断配置生效，但调用方会看到 written 为真 */ }
    notifyWrite(deps, actor)
    return { policy: next, previous: current, changed: written.changed, reason: reason }
  },
}

// stage_config：阶段机配置（v6.6，lumio 问题 #8）。
//
// 为什么必须有这个工具：`project.json.stageTemplate` 是阶段与 deliverableTypes 的唯一配置入口，
// 但全仓**没有任何模型可见工具或面板入口**能写它 —— registry 里的 `stageRemapPlan` /
// `applyStageRemap` 只被测试与 e2e 探针调用过（源码内零消费者），HTTP 也没有 stage 路由。
// 结果是「阶段机可配置」只对会手改 JSON 的人成立；而这个项目的 PM 连文件工具都没有。
//
// 三个动作，刻意分开：
//   - get  ：读**实际生效**的模板（含非法模板的回退原因），不是读文件原文；
//   - plan ：只算「换成这份模板会影响什么」，不写任何东西（人要能先看见再决定）；
//   - apply：写。结构化变更（增删改名改门禁）必须 confirmed=true —— 与 registry 的
//            CONFIRM_REQUIRED 同一判据，这里只是把「必须先看 plan」变成工具面的顺序。
//
// 一个必须同时做的事：apply 除了改 stages 行，还要把模板写回 project.json。
// 因为 deliverableTypes **只存在于 project.json**（stages 表没有类型列），只改行不写配置，
// 会出现「阶段换成了 PRD/DEV，但类型约束还按 S1..S7 判」—— 约束静默失效，且没人会发现。
export const stageConfig = {
  name: 'stage_config',
  description: '查看/修改阶段机配置（project.json.stageTemplate + stages 行）。action=get 读生效模板；action=plan 只算影响不落地；action=apply 写入（结构性变更需 confirmed=true；每阶段 deliverableTypes 只能是 prd|ux|adr|design|spec|report|handoff|retro）。旧阶段 retired 保留历史，不删除。',
  parameters: params({
    action: S('get | plan | apply（默认 get）'),
    template: {
      type: 'array',
      description: '目标模板：[{key,name,gate,deliverableTypes:[...]}]，按数组顺序定 position（plan/apply 必填）',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          key: S('阶段 key（唯一，≤24 字符，如 PRD）'),
          name: S('阶段名（≤40 字符）'),
          gate: S('该阶段的门禁 key（可空）'),
          deliverableTypes: STRING_ARRAY('该阶段允许产出的文档类型；空数组 = 该阶段不做类型约束'),
        },
        required: ['key', 'name'],
      },
    },
    confirmed: B('结构性变更（增删阶段/改名/换门禁）必须显式 true：先 plan 看清楚再 apply'),
    reason: S('改模板的理由（apply 必填，写进时间线）'),
  }, []),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const action = optionalText(args.action) || 'get'
    if (action !== 'get' && action !== 'plan' && action !== 'apply') throw fail('INVALID', 'action 必须是 get / plan / apply')
    const registry = deps.registry
    if (!registry || typeof registry.stageRemapPlan !== 'function') throw fail('UNAVAILABLE', 'registry 不支持阶段模板（能力未接线）')
    const root = actor.root
    /** 生效模板 + 非法回退原因（resolveStageTemplate 会把非法配置的 reason 带出来，不静默吞）。 */
    const effective = function () {
      const resolved = deps.projectDefaults && typeof deps.projectDefaults.resolveStageTemplate === 'function'
        ? deps.projectDefaults.resolveStageTemplate(registry.projectJson(root))
        : { template: [], source: 'unknown' }
      const rows = deps.project ? deps.project.listStages(actor.db) : []
      return {
        source: resolved.source,
        error: resolved.error,
        template: (resolved.template || []).map(function (stage) {
          return { key: stage.key, name: stage.name, gate: stage.gate ?? null, deliverableTypes: stage.deliverableTypes || [] }
        }),
        stages: rows.map(function (row) { return { key: row.key, name: row.name, gate: row.gate, status: row.status } }),
        currentStage: (rows.find(function (row) { return row.status === 'active' }) || {}).key,
      }
    }
    if (action === 'get') {
      return {
        ...effective(),
        note: '这是**实际生效**的模板（含非法配置的回退原因）。改模板用 action=plan 先看影响，再 action=apply。',
      }
    }
    // plan / apply 共用同一份校验：把「类型拼错」和「模板非法」都挡在写入之前。
    const template = Array.isArray(args.template) ? args.template : []
    if (template.length === 0) throw fail('INVALID', 'plan/apply 需要 template（非空数组）')
    const normalized = deps.projectDefaults.normalizeStageTemplate(template)
    if (!normalized.ok) throw fail(normalized.code || 'POLICY_INVALID', normalized.message, { issues: [normalized] })
    const documentTypes = deps.docs && Array.isArray(deps.docs.DOCUMENT_TYPES) ? deps.docs.DOCUMENT_TYPES : []
    const badTypes = []
    for (const stage of normalized.template) {
      for (const type of stage.deliverableTypes || []) {
        if (documentTypes.length > 0 && !documentTypes.includes(type)) badTypes.push({ stage: stage.key, type: type })
      }
    }
    if (badTypes.length > 0) {
      throw fail('INVALID', 'deliverableTypes 里有未知文档类型（' + badTypes.map(function (item) { return item.stage + ':' + item.type }).join(', ') + '）；合法值：' + documentTypes.join('|'), {
        issues: badTypes,
      })
    }
    const cleanTemplate = normalized.template.map(function (stage) {
      return { key: stage.key, name: stage.name, gate: stage.gate ?? null, deliverableTypes: (stage.deliverableTypes || []).slice() }
    })
    const before = effective()
    const planResult = registry.stageRemapPlan(root, cleanTemplate)
    if (action === 'plan') {
      return {
        plan: planResult.plan,
        target: cleanTemplate,
        before: before.template,
        needsConfirmation: planResult.plan.needsConfirmation === true,
        note: planResult.plan.needsConfirmation
          ? '这是**只算不改**的影响评估。确认无误后用 action=apply 且传 confirmed=true 落地。'
          : '结构没变（只是名字/门禁/可交付类型之外的内容），apply 会直接写入 project.json。',
        // 只改 deliverableTypes 时结构性计划是空的，但配置仍然要写 —— 说清楚免得人以为没生效。
        deliverableOnly: planResult.plan.needsConfirmation !== true,
      }
    }
    const reason = requireText(args.reason, 'reason')
    if (planResult.plan.needsConfirmation === true && args.confirmed !== true) {
      const error = fail('CONFIRM_REQUIRED', '换阶段模板需要显式确认（confirmed=true），先看 plan 再落地：' + JSON.stringify(planResult.plan), {
        plan: planResult.plan,
      })
      throw error
    }
    const applied = registry.applyStageRemap(root, cleanTemplate, { confirmed: true })
    // 关键：把模板写回 project.json。deliverableTypes 只存在这里，不写等于「换了阶段但类型约束还按老模板判」。
    const written = registry.updateProjectJson(root, { stageTemplate: cleanTemplate })
    let configEvent = true
    try {
      actor.db.tx(function () {
        actor.db.appendEvent({
          kind: 'project/config',
          subjectType: 'project',
          subjectId: actor.db.projectId,
          actorSession: actor.dshSessionId,
          role: actor.role,
          payload: {
            key: 'stageTemplate',
            from: before.template.map(function (stage) { return stage.key }),
            to: cleanTemplate.map(function (stage) { return stage.key }),
            reason: reason.slice(0, 300),
            structural: planResult.plan.needsConfirmation === true,
            jsonPath: written.jsonPath,
          },
        })
        return true
      })
    } catch (error) { configEvent = false }
    notifyWrite(deps, actor)
    return {
      applied: applied.applied === true || written.changed.length > 0,
      configEvent: configEvent,
      structural: planResult.plan.needsConfirmation === true,
      plan: planResult.plan,
      template: cleanTemplate,
      stages: applied.stages,
      configChanged: written.changed,
      reason: reason,
      note: applied.applied === true
        ? '阶段行已更新（旧阶段 retired，历史事件保留），project.json.stageTemplate 已同步。'
        : '阶段行没有结构性变化；project.json.stageTemplate 已更新（deliverableTypes 当场生效）。',
    }
  },
}

/**
 * slice_verify：验收切片（Verified Done）。
 *
 * 为什么是独立工具而不是 slice_update 的一个状态值：
 *   状态更新是「改字段」，验收是「签字」—— 后者要有签名人、要独立于实现者、要落独立事件。
 *   把两者合成一个工具，模型就会把它当状态用（"调一下 slice_update 设成 verified"），
 *   而那正是设计要防的「Verified Done 退化成又一个 done」。
 *
 * 谁能调：PM（代表用户/独立验收者）与 QA 会话（project-qa preset）。
 * 实现该切片的普通任务会话**不能**调（工具层 actors 里没有 task，且领域层还有 SELF_VERIFICATION_DENIED 双保险）。
 */
export const sliceVerify = {
  name: 'slice_verify',
  description: '验收切片（把 review/done 置为 verified，并记录验收人）。这是「唯一进度口径」的写入点：设计 §6.2 的进度、吞吐、一次通过率都只认 verified。硬约束：验收人不能是该切片最近一次实现会话（建造者不验收）；verified 是终态，不可回退。',
  parameters: params({
    sliceId: S('切片 id（与 sliceKey 二选一）'),
    sliceKey: S('切片 key（与 sliceId 二选一）'),
    verifiedBy: S('验收人（人名/身份标识，必填；会写进 verified_by 并计入审批签名）'),
    verifierSession: S('验收会话的 dshSessionId（可选但强烈建议：只有给了它才能做「建造者不验收」的强校验）'),
    resultSummary: S('验收结论摘要（验了什么、怎么验的、有没有遗留问题）'),
    appendSignature: B('切片已 verified 时追加一条复验/复审签字（不改状态，只追加事实；默认 false）'),
    verdict: S('appendSignature 时的结论：passed | rejected（可选）'),
  }, ['verifiedBy']),
  actors: ['pm', 'qa'],
  execute: async function (args, _exec, actor, deps) {
    const slice = resolveSlice(deps, actor, { sliceId: optionalText(args.sliceId), sliceKey: optionalText(args.sliceKey) })
    if (actor.kind === 'task' || actor.kind === 'qa') {
      if (slice.id !== actor.sliceId) throw fail('PERMISSION_DENIED', '验收会话只能验收自己绑定的切片：' + (actor.sliceId || '(无)'))
    }
    const verifiedBy = requireText(args.verifiedBy, 'verifiedBy')
    // verifierSession 默认取当前会话：否则「谁验的」与「哪个会话验的」会脱节，建造者校验失效。
    const verifierSession = optionalText(args.verifierSession) || actor.dshSessionId
    // ADR-0014 / T11·T35：签字推进前必须存在「已验证 provenance」的切片证据。
    // Bot/QA 的 evidence_add 自述为 declared（只展示/留痕），不能推进验收；
    // 唯一可信来源是宿主 checker 在独立 worker 真实执行后签名的 observed 证据或受信 collector 证据。
    // 仅追加「驳回」签字不推进任何状态，因此不要求可信证据（如实记录否定结论）。
    const rejecting = args.appendSignature === true && optionalText(args.verdict) === 'rejected'
    // 只有「会推进/追加通过结论」的调用才要求可信证据；状态非法（open/in_progress/重复验收）仍由领域层先给 INVALID。
    const advancing = !rejecting && (slice.status === 'review' || slice.status === 'done' || (slice.status === 'verified' && args.appendSignature === true))
    let evidenceTrustSummary
    if (advancing) {
      try {
        evidenceTrustSummary = assertSliceHasTrustedEvidence(actor.db, slice.id)
      } catch (error) {
        if (error && error.code === 'UNTRUSTED_EVIDENCE') throw fail('UNTRUSTED_EVIDENCE', error.message, error.details)
        throw error
      }
    }
    const result = deps.store.verifySlice(actor.db, {
      id: slice.id,
      verifiedBy: verifiedBy,
      verifierSession: verifierSession,
      resultSummary: optionalText(args.resultSummary),
      role: actor.role,
      appendSignature: args.appendSignature === true,
      verdict: optionalText(args.verdict),
    })
    notifyWrite(deps, actor)
    const signatures = deps.store.listSliceSignatures(actor.db, { sliceId: slice.id })
    if (result.appended) {
      return {
        appended: true,
        slice: { id: result.slice.id, key: result.slice.key, status: result.slice.status, verifiedBy: result.slice.verifiedBy },
        signatures: signatures.map(function (row) { return { subject: row.subject, kind: row.kind, verdict: row.verdict, signedAt: row.signed_at } }),
        ...(evidenceTrustSummary ? { evidenceTrust: { trusted: evidenceTrustSummary.trusted, total: evidenceTrustSummary.total, declared: evidenceTrustSummary.declaredCount, unknown: evidenceTrustSummary.unknownCount } } : {}),
        note: '已追加一条复验签字：切片仍是 verified（终态不回退），签字是 append-only 的事实流。',
      }
    }
    return {
      signatures: signatures.map(function (row) { return { subject: row.subject, kind: row.kind, verdict: row.verdict, signedAt: row.signed_at } }),
      slice: {
        id: result.slice.id, key: result.slice.key, title: result.slice.title,
        status: result.slice.status, verifiedBy: result.slice.verifiedBy, verifiedAt: result.slice.verifiedAt,
      },
      evidenceTrust: { trusted: evidenceTrustSummary.trusted, total: evidenceTrustSummary.total, declared: evidenceTrustSummary.declaredCount, unknown: evidenceTrustSummary.unknownCount },
      note: '切片已验收（签字依据：已验证 provenance 的 observed/受信 collector 证据）。进度只统计 verified 状态的切片；verified 是终态，返工请开新切片。',
    }
  },
}

/** task_create：建任务（PM）。 */
export const taskCreate = {
  name: 'task_create',
  description: '在切片下创建任务（PM 派活的可验收单元）。返回 task.id，可在 session_spawn_task 里用 taskId 绑定。',
  parameters: params({
    sliceId: S('所属切片 id（也可用 sliceKey）'),
    sliceKey: S('所属切片 key（与 sliceId 二选一）'),
    title: S('任务标题'),
    acceptance: { type: 'object', additionalProperties: true, description: '任务验收标准（JSON 对象，可选）' },
  }, ['title']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const slice = resolveSlice(deps, actor, { sliceId: optionalText(args.sliceId), sliceKey: optionalText(args.sliceKey) })
    const task = deps.store.createTask(actor.db, {
      sliceId: slice.id,
      title: requireText(args.title, 'title'),
      acceptance: args.acceptance,
    })
    notifyWrite(deps, actor)
    return { task: task, slice: { id: slice.id, key: slice.key, title: slice.title } }
  },
}

/** session_spawn_task：PM 拉起任务会话（角色-切片-动作）。 */
export const sessionSpawnTask = {
  name: 'session_spawn_task',
  description: '拉起一个任务会话（角色-切片-动作三段命名，如 产品-支付退款-PRD）。会写 sessions 行、占切片租约、发 session/create 事件，并用 project-task preset 启动子会话；开场自带角色卡+切片简报+验收。同一（切片,角色）只能有一个 active 任务会话；同切片同时只允许一个任务写入（租约）。角色词：' + ROLE_HELP + '。',
  parameters: params({
    role: S('角色：' + ROLE_HELP),
    sliceId: S('切片 id（与 sliceKey 二选一）'),
    sliceKey: S('切片 key（与 sliceId 二选一）'),
    action: S('动作短语（中文，如 支付退款PRD / 会话保持实现），用于会话名'),
    prompt: S('PM 交代：本任务要做什么、边界、已知上下文、验收要求'),
    taskId: S('绑定的任务 id（可选；建议先用 task_create 建任务）'),
    acceptance: S('补充验收标准文本（可选）'),
    provider: S('子会话 provider（可选，默认继承 PM）'),
    model: S('子会话 model（可选，默认继承 PM）'),
    reasoningEffort: S('推理强度（可选）'),
    mode: S('统一派单模式：auto 自动匹配 / direct 指定成员（旧项目未启用 unified 时不可用；旧调用不传=兼容自动）'),
    targetBotId: S('direct 模式必填：指定执行的项目成员 Bot ID；不合格会明确拒绝，不改派'),
    workItemId: S('统一模式可选：已有工作项 id（项目归属与服务端记录一致）'),
    risk: S('统一模式风险档位 quick/standard/strict（默认 standard）'),
    requestKey: S('统一模式请求幂等键（可选；同一键同内容只执行一次，内容变化拒绝）'),
    baselineSha: S('统一模式可选：新方向树的起始提交（完整/短 SHA 或 tag）。不给则从源仓库当前 HEAD 建树；只影响写任务新建的隔离工作树'),
  }, ['role', 'action', 'prompt']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps, ctx) {
    const role = requireText(args.role, 'role')
    if (!isKnownRole(role)) throw fail('INVALID', '未知角色：' + role + '（可用：' + ROLE_HELP + '）')
    const action0 = requireText(args.action, 'action')
    // Project restricted-write mode applies to every entry, including legacy. Never fall back to
    // project-task just because this project has not enabled unified dispatch yet.
    if (actor.db.getMeta('execution.restrictedWrite') === '1') throw fail('RESTRICTED_WRITE_UNAVAILABLE', '受限写能力尚未通过新的隔离真实宿主验收；旧路径也不得退回普通 Worker')
    const unified = schedulerMode(actor.db) === 'unified'
    if (!unified && (args.mode !== undefined || args.targetBotId !== undefined || args.workItemId !== undefined || args.requestKey !== undefined)) {
      throw fail('MISSING_PREREQUISITE', '指定/统一派单需要项目显式启用 unified 调度；旧项目未改动，不能忽略新参数后按旧路径派单')
    }
    if (unified) {
      // session_spawn_task 始终是任务/实现类执行会话（角色“测试”也只是写测试，不是独立 QA preset）。
      const workType = role === '调研' ? 'research' : role === 'UX' ? 'design' : role === '产品' ? 'docs' : 'implement'
      const dispatched = await executeUnifiedDispatch({
        ctx, deps, actor, parentAgent: _exec && _exec.agent, signal: _exec && _exec.signal,
        input: {
          source: 'pm-tool', mode: args.mode || (args.targetBotId ? 'direct' : 'auto'), targetBotId: optionalText(args.targetBotId),
          workItemId: optionalText(args.workItemId), sliceId: optionalText(args.sliceId), sliceKey: optionalText(args.sliceKey), taskId: optionalText(args.taskId),
          taskType: workType === 'research' ? 'research' : workType === 'design' ? 'design' : workType === 'docs' ? 'docs' : 'implement',
          workItemType: workType, risk: optionalText(args.risk) || 'standard', kind: 'implementation',
          role, action: action0, brief: args.prompt, acceptance: optionalText(args.acceptance), provider: optionalText(args.provider), model: optionalText(args.model),
          reasoningEffort: optionalText(args.reasoningEffort),
          // 统一派单默认从源仓库 HEAD 建树；允许钉到指定提交（例如二期的基线 tag），避免把旧主检出的 HEAD 当基线。
          ...(optionalText(args.baselineSha) ? { workspace: { baselineSha: optionalText(args.baselineSha) } } : {}),
          requestKey: optionalText(args.requestKey) || ('legacy-session_spawn_task:' + (optionalText(args.taskId) || optionalText(args.workItemId) || optionalText(args.sliceId) || optionalText(args.sliceKey) || 'none') + ':' + role + ':' + (args.mode || (args.targetBotId ? 'direct:' + args.targetBotId : 'auto')) + ':' + action0),
        },
      })
      notifyWrite(deps, actor)
      const sliceOut = dispatched.session && dispatched.session.sliceId ? store.getSlice(actor.db, dispatched.session.sliceId) : undefined
      return {
        session: minimalSession(dispatched.session), dshSessionId: dispatched.dshSessionId, name: dispatched.session.name,
        slice: sliceOut ? { id: sliceOut.id, key: sliceOut.key, title: sliceOut.title } : undefined,
        lease: dispatched.spawned && dispatched.spawned.lease ? { sliceId: dispatched.spawned.lease.sliceId, expiresAt: dispatched.spawned.lease.expiresAt } : null,
        promptTokens: dispatched.spawned && dispatched.spawned.assignment ? estimateTokens(dispatched.spawned.assignment.text) : undefined,
        assignmentId: dispatched.assignment && dispatched.assignment.id, runId: dispatched.run && dispatched.run.id,
        assignedBotId: dispatched.chosen && dispatched.chosen.botId, mode: dispatched.mode, replayed: dispatched.replayed === true,
      }
    }
    // Legacy path (unified returned above): no capacity reservation/settlement exists here. If the
    // shared ledger is enabled, fail before resolving slices/writing sessions or starting a host.
    assertLegacyCapacityGate(actor, 'legacy-session_spawn_task')
    const slice = resolveSlice(deps, actor, { sliceId: optionalText(args.sliceId), sliceKey: optionalText(args.sliceKey) })
    const action = requireText(args.action, 'action')
    const brief = requireText(args.prompt, 'prompt')
    const name = taskSessionName(role, slice.key, action)
    let task
    if (args.taskId) {
      task = deps.store.getTask(actor.db, args.taskId)
      if (!task) throw fail('NOT_FOUND', '任务不存在：' + args.taskId)
      if (task.sliceId !== slice.id) throw fail('INVALID', '任务不属于该切片：' + task.id)
    }
    const existing = deps.store.listSessions(actor.db, { kind: 'task', status: 'active', sliceId: slice.id, role: role })
    if (existing.length > 0) {
      // 例外：旧会话虽然 active，但在 DSH 侧已经投递不到（PM 重开/换树/进程重启）。
      // 那种情况下拒绝派单等于把 PM 锁死 —— 发不出去也派不进来。交给 spawnTaskSession 接替它。
      // 判定不出来（目录服务不可用）时保持原语义：宁可报明确冲突，也不误杀。
      // P2-10：判据从「能不能投递」升级为「能不能投递 **且** 最近有没有心跳」。
      //
      // 旧判据只看 canDeliverToSession()：DSH 认为可投递、但会话其实已经死了（换树 /
      // 进程重启 / 回合结束但对象没翻转）时，它返回 true，于是这条 active 行永远挡着
      // —— 2026-12-05 夜 feature-map-coverage-audit 就被这样占了几小时，派不进去。
      //
      // 现在多一条：心跳超阈值（stale）也算「不可用」。注意 'unobserved'（v7 之前的存量行、
      // 或刚建还没跑过一步的会话）**不算** —— 那是「不知道」，不是「死了」，据它接替会误杀。
      let unreachableAll = true
      const livenessDetail = []
      for (const row of existing) {
        const deliverable = await canDeliverToSession(ctx, actor.dshSessionId, row.dshSessionId)
        const liveness = livenessOf(row)
        livenessDetail.push({ sessionId: row.id, name: row.name, deliverable: deliverable, liveness: liveness, lastSeenAt: row.lastSeenAt })
        const usable = deliverable !== false && liveness !== 'stale'
        if (usable) { unreachableAll = false; break }
      }
      if (!unreachableAll) {
        const blocker = livenessDetail.find(function (item) { return item.deliverable !== false && item.liveness !== 'stale' }) || livenessDetail[0]
        throw fail('DUPLICATE_ACTIVE_SESSION',
          '同一（切片,角色）已有 **可用的** active 任务会话：' + existing[0].name
          + '（心跳 ' + String(blocker && blocker.liveness) + '，lastSeenAt=' + String(blocker && blocker.lastSeenAt || '从未观测到')
          + '；先收工、换切片/角色，或用 session_send_task 补充要求）。'
          + '若你确认它已经死了，等它心跳超阈值（' + staleThresholdText() + '）后重新派单会自动接替，或直接对这条会话调 session_send_task 触发失联判定。',
          { sessionId: existing[0].id, sessions: livenessDetail })
      }
    }
    const spawned = await spawnTaskSession(ctx, deps, {
      actor: actor,
      role: role,
      slice: slice,
      task: task,
      action: action,
      brief: brief,
      acceptance: optionalText(args.acceptance),
      provider: optionalText(args.provider),
      model: optionalText(args.model),
      reasoningEffort: optionalText(args.reasoningEffort),
      signal: _exec && _exec.signal,
      parentAgent: _exec && _exec.agent,
    })
    notifyWrite(deps, actor)
    return {
      session: minimalSession(spawned.session),
      dshSessionId: spawned.dshSessionId,
      name: name,
      slice: { id: slice.id, key: slice.key, title: slice.title },
      lease: spawned.lease ? { sliceId: spawned.lease.sliceId, expiresAt: spawned.lease.expiresAt } : null,
      promptTokens: estimateTokens(spawned.assignment.text),
      // 接替提示：PM 需要知道「我这次派单顺手清理了一条失联会话」，否则它会困惑为什么重名会话不见了。
      ...(spawned.superseded
        ? { superseded: spawned.superseded, note: '已接替一条失联会话（DB 里 active 但 DSH 侧不可投递），它被标为 interrupted：' + spawned.superseded.name }
        : {}),
    }
  },
}

/** session_send_task：PM 给任务会话发消息。 */
export const sessionSendTask = {
  name: 'session_send_task',
  description: '向任务会话发消息（补充信息、纠偏、追问）。需要任务会话仍 active；已收工的会话不能再发。',
  parameters: params({
    sessionId: S('项目会话 id（可选）'),
    name: S('会话名（可选，如 码农-支付退款-实现 / 验收-支付退款-验收）'),
    dshSessionId: S('DSH 会话 id（可选）'),
    message: S('消息正文'),
  }, ['message']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps, ctx) {
    const message = requireText(args.message, 'message')
    // Every message may trigger another model turn. Until steering is included in a shared-capacity
    // reservation, an enabled ledger must fail closed here instead of silently bypassing limits.
    assertLegacyCapacityGate(actor, 'session_send_task')
    let target
    if (args.sessionId) target = deps.store.getSession(actor.db, args.sessionId)
    else if (args.dshSessionId) target = deps.store.findSessionByDshId(actor.db, args.dshSessionId)
    else if (args.name) {
      const wanted = String(args.name).trim()
      const rows = deps.store.listSessions(actor.db, { kind: 'task' }).concat(deps.store.listSessions(actor.db, { kind: 'qa' }))
      target = rows.find(function (row) { return row.name === wanted && row.status === 'active' }) || rows.find(function (row) { return row.name === wanted })
    } else throw fail('INVALID', '需要 sessionId / name / dshSessionId 之一')
    if (!target) throw fail('NOT_FOUND', '任务/验收会话不存在')
    if (target.kind !== 'task' && target.kind !== 'qa') throw fail('INVALID', '目标不是任务或验收会话：' + target.name)
    if (target.status !== 'active') throw fail('INVALID', '会话已结束（' + target.status + '），不能再发消息：' + target.name)
    // P0-1 的投递闸：active 但长时间没有心跳的会话，多半已经死了。
    // 这里**不拦**（可能是长任务，硬拦会误伤），但把口径写进回执，并提示接替路径 ——
    // 收工后仍能收消息的会话会因此显形，而不是让 PM 继续对着它发指令。
    const targetLiveness = livenessOf(target)
    if (!target.dshSessionId) throw fail('INVALID', '任务会话没有绑定 DSH 会话（可能尚未启动）：' + target.name)
    const sender = _exec && _exec.agent
    if (!sender || !ctx.subagents || typeof ctx.subagents.sendMessage !== 'function') throw fail('UNAVAILABLE', 'subagents 服务不可用')
    // 预检：DSH 只允许在**同一条 activation 树**里投递。PM 会话重开/重启后，
    // 旧任务会话虽然 DB 里还是 active，但已经收不到消息了（真机复验 2026-11-23 实测）。
    // 这里提前判定，给出一个**可操作**的错误（而不是让 PM 反复撞 DELIVERY_FAILED 后空手回答）。
    if (await canDeliverToSession(ctx, (sender && sender.session && sender.session.id) || (actor && actor.dshSessionId), target.dshSessionId) === false) {
      throw fail('SESSION_UNREACHABLE',
        '会话「' + target.name + '」在 DB 里是 active，但 DSH 侧已无法投递（属于另一棵子代理树或已失活）。'
        + '处理办法：重新调 session_spawn_task 派同一(切片,角色)——工作台会自动把这条失联会话标 interrupted 并接替它；'
        + '不要反复 session_send_task。',
        { sessionId: target.id, dshSessionId: target.dshSessionId, name: target.name, hint: 'respown' })
    }
    try {
      await ctx.subagents.sendMessage(sender, target.dshSessionId, [{ type: 'text', text: message }], { signal: _exec && _exec.signal })
    } catch (error) {
      const detail = String(error && error.message ? error.message : error)
      // 兜底：预检说能投递但实际失败（竞态/A2A 规则变化）。同样给可操作提示。
      const unreachable = /another sub-agent tree|not a direct child|adjacency|not.*reachable/i.test(detail)
      throw fail(unreachable ? 'SESSION_UNREACHABLE' : 'DELIVERY_FAILED',
        unreachable
          ? '消息投递失败：' + detail + '。处理办法：重新 session_spawn_task 同一(切片,角色) 以接替这条失联会话。'
          : '消息投递失败：' + detail,
        { sessionId: target.id, dshSessionId: target.dshSessionId, ...(unreachable ? { hint: 'respown' } : {}) })
    }
    return {
      delivered: true,
      session: minimalSession(target),
      messageChars: message.length,
      // P0-1：收工后仍能收消息，是「消息发到了一个没有工具可用的会话」的入口。
      // 收工本身会结束会话（status 变终态），这里守的是 active 但实际已死的那些。
      targetLiveness: targetLiveness,
      ...(targetLiveness === 'stale'
        ? { warning: '这条会话的最近心跳已超过 ' + staleThresholdText() + '（lastSeenAt=' + String(target.lastSeenAt) + '）。'
            + '消息可能投给了一个已经停止执行的会话；若迟迟没有回音，请重新 session_spawn_task 接替它，不要反复 send。' }
        : {}),
    }
  },
}

/**
 * session_spawn_qa：拉起独立验收会话（project-qa preset）。
 *
 * 为什么必须是独立工具而不是 session_spawn_task(role='测试')：
 *   任务会话带租约、能写文件、能改文档 —— 用它做验收，「建造者不验收」就只剩角色卡里一句话。
 *   验收会话应当：不占租约、只读工作区、只能 evidence_add + slice_verify。
 *
 * 一个切片同时只允许一个 active 验收会话（避免同一交付被两个"验收者"给出矛盾结论）。
 */
export const sessionSpawnQa = {
  name: 'session_spawn_qa',
  description: '拉起独立验收会话（project-qa）：不写文件、不占租约、只读工作区，产出验收证据、可调 slice_verify 签字，验完/拒完调 session_finish_qa 自己离场。用于里程碑门禁前的独立验证——「建造者不验收」的机制化落地。同切片同时只允许一个 active 验收会话（复验前需上一个已离场）。',
  parameters: params({
    sliceId: S('切片 id（与 sliceKey 二选一）'),
    sliceKey: S('切片 key（与 sliceId 二选一）'),
    action: S('动作短语（如 退款验收 / 回归复验）'),
    prompt: S('验收交代：验什么、按什么标准、已知风险与重点回归面'),
    provider: S('子会话 provider（可选，默认继承 PM）'),
    model: S('子会话 model（可选，默认继承 PM）'),
    mode: S('统一派单模式：auto / direct（旧项目未启用 unified 时不可用）'),
    targetBotId: S('direct 模式指定验收 Bot；与实现者有独立性冲突时拒绝，不改派'),
    workItemId: S('统一模式：已有 QA 工作项 id（可选）'),
    risk: S('统一模式风险档位（默认 standard）'),
    requestKey: S('统一模式请求幂等键（可选）'),
  }, ['action', 'prompt']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps, ctx) {
    const action = requireText(args.action, 'action')
    const brief = requireText(args.prompt, 'prompt')
    // Restricted-write project mode has no validated QA path yet; fail closed instead of silently
    // launching a normal full-tool QA session when unified is off (or through a non-QA role).
    if (actor.db.getMeta('execution.restrictedWrite') === '1') throw fail('RESTRICTED_WRITE_UNAVAILABLE', '受限写能力尚未通过新的隔离真实宿主验收；旧路径也不得以普通 QA 会话继续')
    const unified = schedulerMode(actor.db) === 'unified'
    if (!unified && (args.mode !== undefined || args.targetBotId !== undefined || args.workItemId !== undefined || args.requestKey !== undefined)) {
      throw fail('MISSING_PREREQUISITE', '指定/统一验收派单需要项目显式启用 unified 调度；旧项目未改动，新参数不会被忽略')
    }
    if (unified) {
      const dispatched = await executeUnifiedDispatch({
        ctx, deps, actor, parentAgent: _exec && _exec.agent, signal: _exec && _exec.signal,
        input: {
          source: 'pm-tool', mode: args.mode || (args.targetBotId ? 'direct' : 'auto'), targetBotId: optionalText(args.targetBotId),
          workItemId: optionalText(args.workItemId), sliceId: optionalText(args.sliceId), sliceKey: optionalText(args.sliceKey),
          taskType: 'qa', workItemType: 'qa', kind: 'qa', qaPreset: true, role: '测试', risk: optionalText(args.risk) || 'standard',
          action, brief, provider: optionalText(args.provider), model: optionalText(args.model),
          requestKey: optionalText(args.requestKey) || ('legacy-session_spawn_qa:' + (optionalText(args.workItemId) || optionalText(args.sliceId) || optionalText(args.sliceKey) || 'none') + ':' + (args.mode || (args.targetBotId ? 'direct:' + args.targetBotId : 'auto')) + ':' + action),
        },
      })
      notifyWrite(deps, actor)
      const sliceOut = store.getSlice(actor.db, dispatched.session.sliceId)
      return {
        session: minimalSession(dispatched.session), dshSessionId: dispatched.dshSessionId, name: dispatched.session.name,
        slice: { id: sliceOut.id, key: sliceOut.key, title: sliceOut.title },
        assignmentId: dispatched.assignment && dispatched.assignment.id, runId: dispatched.run && dispatched.run.id,
        assignedBotId: dispatched.chosen && dispatched.chosen.botId, mode: dispatched.mode, replayed: dispatched.replayed === true,
        note: '验收执行会话属于 Run，不占用 Bot 主会话；只读、不占租约，产出证据并可独立签字。',
      }
    }
    // Legacy QA path (unified returned above) also bypasses the shared capacity reservation/settlement.
    assertLegacyCapacityGate(actor, 'legacy-session_spawn_qa')
    const slice = resolveSlice(deps, actor, { sliceId: optionalText(args.sliceId), sliceKey: optionalText(args.sliceKey) })
    // P2-10：判据与 task 派单一致 —— 心跳超阈值的 active 验收会话视为失联，不再挡复验。
    // 旧实现只看 status='active'，于是一条已经死掉的 QA 行会让该切片**永久**拉不起复验
    // （与 v6.3 修掉的「QA 行永远是终态 active」是同一个坑的第二个入口）。
    const activeQa = deps.store.listSessions(actor.db, { kind: 'qa', status: 'active', sliceId: slice.id })
    for (const stale of activeQa) {
      if (livenessOf(stale) !== 'stale') continue
      // 只判「不再挡路」是不够的：留着一条 active 的死行，面板会一直显示有个验收会话在跑。
      // 顺手标 interrupted 并留原因，让「它为什么没了」在时间线上有答案。
      try {
        deps.store.endSession(actor.db, {
          id: stale.id, status: 'interrupted', failureCode: 'HEARTBEAT_TIMEOUT',
          failureDetail: '派新验收会话时判定失联：lastSeenAt=' + String(stale.lastSeenAt) + '，超过 ' + staleThresholdText() + ' 无心跳',
        })
      } catch (error) { /* 标失败不影响本次派单，唯一性判断已经放行 */ }
    }
    const existing = activeQa.filter(function (row) { return livenessOf(row) !== 'stale' })
    if (existing.length > 0) {
      throw fail('DUPLICATE_ACTIVE_SESSION', '该切片已有 active 验收会话：' + existing[0].name
        + '（心跳 ' + livenessOf(existing[0]) + '，lastSeenAt=' + String(existing[0].lastSeenAt || '从未观测到') + '；先收工或换切片）', {
        sessionId: existing[0].id, name: existing[0].name,
      })
    }
    const name = '验收-' + slice.key + '-' + action
    const dshSessionId = newId('qa')
    const session = deps.store.createSession(actor.db, {
      name: name,
      kind: 'qa',
      role: '测试',
      sliceId: slice.id,
      dshSessionId: dshSessionId,
      parentSessionId: actor.session.id,
      provider: optionalText(args.provider) || undefined,
      model: optionalText(args.model) || undefined,
      context: { action: action, brief: brief.slice(0, 8000), spawnedBy: actor.dshSessionId, qa: true },
    })
    const text = [
      '【独立验收会话】切片「' + slice.title + '」(' + slice.key + ')',
      '你的职责：独立验证这次交付是否达到验收标准。**不要改产品代码、不要改测试把红的改绿**。',
      '验收标准：' + (slice.acceptance && Object.keys(slice.acceptance).length > 0 ? JSON.stringify(slice.acceptance) : '（切片未声明验收标准，请按 PM 交代与文档判断）'),
      '',
      'PM 交代：',
      brief,
      '',
      'available 工具：project_status / project_brief / doc_list / doc_get / task_list / slice_list / evidence_add / slice_verify / session_finish_qa。',
      '做完后：evidence_add 记录可复核证据（原样贴命令与输出摘要），再调 slice_verify（verifiedBy 写人名）。',
      '如果没通过：**不要** slice_verify，用 evidence_add 记录失败证据，并在交接里写清缺陷与复现步骤。',
      // v6.3：离场是必须的一步。没有它，这个切片再也拉不起复验（同切片只允许一个 active 验收会话）。
      '无论过不过，**最后都要调 session_finish_qa(verdict=passed|rejected, summary=...) 离场**：',
      '它只结束你自己，不改切片状态。不调它，这条会话会永久 active，同切片就再也拉不起复验。',
    ].join('\n')
    try {
      await ctx.subagents.startActivation({
        delivery: 'parent',
        provider: 'spawn',
        childId: dshSessionId,
        label: name,
        prompt: [{ type: 'text', text: text }],
        parent: _exec && _exec.agent,
        agentPreset: 'project-qa',
        signal: _exec && _exec.signal,
      })
    } catch (error) {
      const detail = String(error && error.message ? error.message : error)
      try {
        deps.store.endSession(actor.db, { id: session.id, status: 'failed', failureCode: 'SPAWN_FAILED', failureDetail: detail })
      } catch (cleanupError) { /* 保留原始错误 */ }
      throw fail('SPAWN_FAILED', '拉起验收会话失败：' + detail, { sessionId: session.id })
    }
    notifyWrite(deps, actor)
    return {
      session: minimalSession(session),
      dshSessionId: dshSessionId,
      name: name,
      slice: { id: slice.id, key: slice.key, title: slice.title },
      note: '验收会话不占租约、不写文件；它产出证据并可调 slice_verify。',
    }
  },
}

/** decision_create：PM 建决策卡（人不代批）。 */
export const decisionCreate = {
  name: 'decision_create',
  description: '创建决策卡，等待用户拍板（agent 不能代批）。用于方案取舍、范围变更、不可逆动作前的确认；门禁请用 gate_submit。',
  parameters: params({
    title: S('决策标题'),
    question: S('要用户回答的问题'),
    options: A({ type: 'string' }, '可选项（字符串数组）'),
    recommended: S('推荐选项（理由一句话）'),
    consequences: S('不返工/选错的后果'),
    irreversible: B('是否不可逆（不可逆必须用户二次确认）'),
    kind: S('决策类别（可选：risk/product-behavior/scope-change/production/irreversible 等）'),
    impact: S('影响说明（可选；也可由服务端按类别/文本识别高影响）'),
    sliceId: S('关联切片 id（可选）'),
    stage: S('关联阶段 key（可选，默认当前阶段）'),
    gate: S('关联门禁 key（可选）'),
    deadline: S('答复截止（严格 ISO 8601 带时区，可省略由服务端按策略签发；非法或已过期会被拒绝）'),
    defaultOption: S('低风险超时后采用的选项 value（可选；高影响事项禁止；且须另有显式授权才会采用，不算人工批准）'),
    intentId: S('意图 id（可选，绑定批准适用范围）'),
    intentRevision: S('意图版本（可选，批准时核对）'),
    criteriaRevision: S('验收标准版本（可选，批准时核对）'),
    targetRef: S('目标引用（可选，如分支/环境）'),
    subjectId: S('对象 id（可选，默认 gate/slice/decision）'),
    blockingScope: S('阻断范围（可选）'),
  }, ['title', 'question', 'options']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const options = Array.isArray(args.options) ? args.options.map(function (item) { return String(item) }) : []
    if (options.length === 0) throw fail('INVALID', 'options 至少 1 个')
    const stage = optionalText(args.stage) || (currentStageOf(deps, actor.db) || {}).key
    const decision = deps.store.createDecision(actor.db, {
      title: requireText(args.title, 'title'),
      question: requireText(args.question, 'question'),
      options: options,
      recommended: optionalText(args.recommended),
      consequences: optionalText(args.consequences),
      irreversible: args.irreversible === true,
      kind: optionalText(args.kind),
      impact: optionalText(args.impact),
      sliceId: optionalText(args.sliceId),
      stage: stage,
      gate: optionalText(args.gate),
      deadline: normalizeDeadline(optionalText(args.deadline)),
      defaultOption: optionalText(args.defaultOption),
      intentId: optionalText(args.intentId),
      intentRevision: args.intentRevision,
      criteriaRevision: args.criteriaRevision,
      targetRef: optionalText(args.targetRef),
      subjectId: optionalText(args.subjectId),
      blockingScope: optionalText(args.blockingScope),
      createdBy: actor.dshSessionId,
    })
    notifyWrite(deps, actor)
    const notes = ['决策卡已加入待决策；等用户在面板答复，不要代批。']
    if (decision.deadline) notes.push('答复截止 ' + decision.deadline + '（服务端策略签发；now >= deadline 即过期，逾期裁决返回 DECISION_EXPIRED）。')
    if (decision.highImpact) notes.push('高影响决策（不可逆/发布/范围/验收）：到期只标过期，不自动通过；批准须人明确确认。')
    else if (decision.defaultOption) notes.push('低风险默认选项：只有另有显式授权记录时到期才会采用，且不算人工批准；否则到期仅标过期。')
    return { decision: decision, note: notes.join(' ') }
  },
}

/** gate_submit：PM 提交门禁（建 pending approvals + gate 决策卡）。 */
export const gateSubmit = {
  name: 'gate_submit',
  description: '提交阶段门禁：冻结候选文档、汇总证据、生成 pending approval 与 gate 决策卡，等待用户批准。用户批准后由面板执行冻结+导出+阶段推进。',
  parameters: params({
    gate: S('门禁 key（如 G1）'),
    stage: S('阶段 key（可选，默认当前阶段）'),
    docIds: STRING_ARRAY('参与门禁的文档 id 列表'),
    evidenceIds: STRING_ARRAY('证据 id 列表（至少 1 条）'),
    summary: S('门禁摘要：交付了什么、证据在哪、风险'),
  }, ['gate', 'summary']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const gate = requireText(args.gate, 'gate')
    const summary = requireText(args.summary, 'summary')
    const requestedStage = optionalText(args.stage)
    // ① 阶段守卫：只能提交给当前 active 阶段，且 gate 必须与该阶段匹配。
    //    否则会出现「S1 还 active 时批准了 S4 门禁」→ 两个 active 阶段（P1 缺陷）。
    const gateTarget = validateGateTarget(actor.db, { gate: gate, stage: requestedStage })
    if (gateTarget.issues.length > 0) {
      throw fail('GATE_STAGE_INVALID', '门禁提交被拒：' + gateTarget.issues.map(function (issue) { return issue.message }).join('；'), {
        issues: gateTarget.issues,
      })
    }
    const stage = gateTarget.stage
    const docIds = Array.isArray(args.docIds) ? args.docIds.map(String).filter(function (id) { return id !== '' }) : []
    const evidenceIds = Array.isArray(args.evidenceIds) ? args.evidenceIds.map(String) : []
    const docs = []
    // ② 文档快照：提交时把「版本 + 内容 hash」钉住，批准时据此冻结，不再现场重查。
    const docVersions = []
    for (const docId of docIds) {
      const doc = deps.docs.getDocument(actor.db, docId)
      if (!doc) throw fail('NOT_FOUND', '门禁文档不存在：' + docId)
      const version = Number(doc.currentVersion || 0)
      const versionRow = version > 0 ? deps.docs.getDocVersion(actor.db, doc.id, version) : undefined
      if (version <= 0) throw fail('INVALID', '门禁文档还没有任何版本，不能提交：' + docId)
      docVersions.push({ docId: doc.id, version: version, hash: versionRow ? versionRow.contentHash : null })
      docs.push({ id: doc.id, type: doc.type, title: doc.title, version: version, currentVersion: version, hash: versionRow ? versionRow.contentHash : null, sliceId: doc.sliceId || null })
    }
    if (evidenceIds.length === 0) throw fail('NO_EVIDENCE', '门禁提交至少需要 1 条证据（evidenceIds）')
    // ④ 交付物集合守卫（v6.6，lumio 问题 #7）：门禁必须点名文档，且类型要在本阶段白名单内。
    //    旧实现只看「证据非空」，于是 docIds=[] 也能建 pending approval —— 空门禁、批准后阶段照推。
    //    顺序：先证据（缺一条记录、一条命令就能补），再交付物（要回去补文档/改阶段模板）。
    //    这不是「必须交齐所有类型」（那会把合法的部分冻结判成错），只判三件可判定的事：
    //    至少 1 篇、必须已有版本、类型必须在当前阶段的 deliverableTypes 里（阶段没声明则不约束）。
    const deliverable = deps.projectDefaults && typeof deps.projectDefaults.checkGateDeliverables === 'function'
      ? deps.projectDefaults.checkGateDeliverables(deps.registry && typeof deps.registry.projectJson === 'function' ? deps.registry.projectJson(actor.root) : undefined, stage, docs)
      : { ok: true, issues: [], checked: docs.length }
    if (!deliverable.ok) {
      throw fail('GATE_DELIVERABLE_INVALID', '门禁提交被拒：交付物不满足本阶段要求 —— ' + deliverable.issues.map(function (issue) { return issue.message }).join('；'), {
        issues: deliverable.issues,
        stage: stage,
      })
    }
    // ③ 前置机检：门禁判据必须由机器给出，而不是「人点了批准」。
    //    通过 → 落一条 evidence（原文 + hash）；失败 → 直接拒绝提交，把 issues 原文返回给调用方。
    const machineCheck = await runProjectCheckers(rootOf(actor), { registry: deps.registry })
    const checkSummary = summarizeCheckRun(machineCheck)
    if (!machineCheck.ok) {
      throw fail('GATE_PRECHECK_FAILED', '门禁前置机检未通过，拒绝提交：' + checkSummary, {
        issues: machineCheck.issues.slice(0, 20),
        checks: machineCheck.checks,
      })
    }
    const checkEvidence = machineCheck.skipped ? undefined : deps.store.addEvidence(actor.db, {
      kind: 'check',
      uri: 'gate/' + gate + '/' + new Date().toISOString(),
      command: 'gate_submit:runProjectCheckers',
      contentHash: sha256(JSON.stringify(machineCheck.checks)),
      resultSummary: checkSummary,
      createdBy: actor.dshSessionId,
    })
    const evidence = []
    for (const evidenceId of evidenceIds) {
      const item = deps.store.getEvidence(actor.db, evidenceId)
      if (!item) throw fail('NOT_FOUND', '证据不存在：' + evidenceId)
      evidence.push({ id: item.id, kind: item.kind, command: item.command, exitCode: item.exitCode, createdAt: item.createdAt, resultSummary: item.resultSummary })
    }
    // ADR-0014 / T11·T35：门禁提交必须至少有一条「已验证 provenance」的证据（宿主 checker 签名的 observed
    // 或受信 collector）。evidence_add 的 Bot/QA 自述（declared）只展示、只留痕，不推进门禁；旧库中
    // 自填 validity:'valid' / 布尔绿灯没有签名信封，一律 unknown，保守拒绝。
    let gateEvidenceTrust
    try {
      gateEvidenceTrust = assertTrustedEvidenceAmong(actor.db, evidenceIds)
    } catch (error) {
      if (error && error.code === 'UNTRUSTED_EVIDENCE') throw fail('UNTRUSTED_EVIDENCE', error.message, error.details)
      throw error
    }
    // 证据必须属于本次交付的文档切片：别处/无关切片的 trusted 证据不能替本门禁背书。
    const gateSliceIds = new Set(docs.map((d) => d.sliceId).filter(Boolean))
    if (gateSliceIds.size > 0) {
      const scopedTrusted = []
      const rejectedScope = []
      for (const id of gateEvidenceTrust.trusted) {
        let ev
        try { ev = deps.store.getEvidence(actor.db, id) } catch { ev = undefined }
        // 旧项目/项目级证据可能没有 sliceId（历史兼容，保留人工审核）；一旦声明了切片就必须与本次交付文档一致，绝不接受别切片证据。
        if (ev && (!ev.sliceId || gateSliceIds.has(ev.sliceId))) scopedTrusted.push(id)
        else rejectedScope.push({ id, sliceId: ev && ev.sliceId || null, reason: 'evidence-slice-not-in-gate-deliverables' })
      }
      if (scopedTrusted.length === 0) {
        throw fail('UNTRUSTED_EVIDENCE', '受信证据与本次门禁文档的切片不匹配，不能用于提交此门禁', {
          evidenceIds, gateSliceIds: [...gateSliceIds], rejectedScope, items: gateEvidenceTrust.items,
        })
      }
      gateEvidenceTrust = { ...gateEvidenceTrust, trusted: scopedTrusted, trustedCount: scopedTrusted.length, rejectedScope }
    }
    // A1 判据采信：门禁必须至少有一条「跑过命令、且退出码为 0」的证据。
    //
    // 为什么必须硬拦：gate/approve 原先只证明「有人点了按钮」。机检绿了会另记一条 check 证据，
    // 但那证明的是「检查器跑过」，不能替代「这次交付自己的判据跑过」——两者混同就是假绿的来源。
    //
    // 存量兼容：只对 migrateV8 登记时刻之后创建的证据生效（gate/commandEvidenceSince）。
    // 全量追溯会把所有历史门禁永久判红，谁也批不过 —— 那不是严格，是把系统锁死。
    const since = (function () { try { return actor.db.getMeta('gate/commandEvidenceSince') } catch (error) { return undefined } })()
    const fresh = evidence.filter(function (item) { return !since || !item.createdAt || String(item.createdAt) >= String(since) })
    if (fresh.length > 0) {
      // 判据两条：命令原文必须存在（能重跑），退出码必须是 0（真的绿）。kind 只是标签，
      // 真正防假绿的是这两列 —— 所以不按 kind 卡死，避免「换个标签就绕过」。
      const green = fresh.filter(function (item) { return Boolean(item.command) && item.exitCode !== undefined && Number(item.exitCode) === 0 })
      if (green.length === 0) {
        throw fail('NO_COMMAND_EVIDENCE', '门禁提交被拒：至少要有一条「命令证据」——kind=command 且 exitCode=0。'
          + '现有证据里没有满足的组合；「人点了批准」或「测试通过了」的叙述不算判据。'
          + (since ? '（该口径对 ' + since + ' 之后登记的证据生效）' : ''), {
          evidenceIds: evidenceIds,
          commandEvidenceSince: since,
          provided: evidence.map(function (item) { return { id: item.id, kind: item.kind, exitCode: item.exitCode === undefined ? null : item.exitCode } }),
        })
      }
    }
    // ADR-0015：提交时即绑定本次批准的答复期限、意图、标准、证据、对象与阻断范围；批准时逐项复核。
    const allEvidenceIds = checkEvidence ? evidenceIds.concat([checkEvidence.id]) : evidenceIds
    const projectJsonForBinding = deps.registry && typeof deps.registry.projectJson === 'function' ? deps.registry.projectJson(actor.root) : undefined
    const bindingNow = resolveNow(actor.db)
    const intentBinding = {
      subjectId: optionalText(args.subjectId) || gate,
      targetRef: optionalText(args.targetRef) || stage,
      requestedAction: 'gate-approve',
      intentId: optionalText(args.intentId),
      intentRevision: args.intentRevision !== undefined ? args.intentRevision : ((projectJsonForBinding && projectJsonForBinding.intentRevision) ?? 1),
      criteriaRevision: args.criteriaRevision !== undefined ? args.criteriaRevision : ((projectJsonForBinding && projectJsonForBinding.criteriaRevision) ?? 1),
      appointmentGeneration: args.appointmentGeneration,
      blockingScope: optionalText(args.blockingScope) || ('gate:' + gate),
      evidenceRefs: allEvidenceIds,
      evidenceDigest: evidenceRefsDigest(actor.db, allEvidenceIds),
      standardsDigest: projectJsonForBinding !== undefined ? digestJson(projectJsonForBinding) : undefined,
      documentDigest: digestJson(docVersions),
      acceptanceCriteria: args.acceptanceCriteria !== undefined ? args.acceptanceCriteria : (projectJsonForBinding && projectJsonForBinding.acceptanceCriteria),
    }
    const decision = deps.store.createDecision(actor.db, {
      kind: 'gate',
      title: '门禁 ' + gate + ' 提交',
      question: '是否批准 ' + gate + ' 门禁？批准后将冻结相关文档、导出 docs/ 并推进阶段。',
      options: ['批准', '驳回'],
      recommended: '批准',
      consequences: '批准即推进阶段并冻结相关文档（不可逆，需二次确认）；驳回则返工补齐文档/证据后重新提交。',
      irreversible: true,
      sliceId: optionalText(args.sliceId),
      stage: stage,
      gate: gate,
      intent: intentBinding,
      createdBy: actor.dshSessionId,
    })
    let approvalId
    let superseded = []
    let approvalEpoch = 1
    actor.db.tx(function () {
      // 重提交：同门禁的旧 pending 审批必须先作废（保留行），否则「批准哪一条」未定义。
      superseded = deps.project.supersedePendingApprovals(actor.db, decision, { reason: 'resubmitted', supersededBy: decision.id })
      const previous = actor.db.db
        .prepare("SELECT MAX(epoch) AS e FROM approvals WHERE project_id = ? AND gate IS ?")
        .get(actor.db.projectId, gate)
      approvalEpoch = Number(previous && previous.e !== null && previous.e !== undefined ? previous.e : 0) + 1
      approvalId = newId('appr')
      const snapshot = JSON.stringify({
        decisionId: decision.id, gate: gate, stage: stage, summary: summary,
        docIds: docIds, docVersions: docVersions, evidenceIds: allEvidenceIds,
        checks: machineCheck.checks,
        // v4：判据的「信任级别」也是快照的一部分 —— 批准时要能回答「当时是隔离跑的还是一进程内跑的」。
        checkTrust: machineCheck.trust,
        submittedBy: actor.dshSessionId, submittedAt: bindingNow.iso, epoch: approvalEpoch,
        // T16：答复截止与批准可使用期限分开；批准可使用期限在批准时由服务端签发。
        answerDeadline: decision.deadline, policyVersion: decision.policyVersion,
        decisionRevision: decision.revision, intent: decision.binding || intentBinding,
        intentRevision: intentBinding.intentRevision, criteriaRevision: intentBinding.criteriaRevision,
        targetRef: intentBinding.targetRef, subjectId: intentBinding.subjectId, blockingScope: intentBinding.blockingScope,
      })
      actor.db.db.prepare('INSERT INTO approvals(id, project_id, stage, gate, decision_id, status, evidence_ids_json, snapshot_json, approved_by, approved_at, epoch) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(approvalId, actor.db.projectId, stage || null, gate, decision.id, 'pending', JSON.stringify(allEvidenceIds), snapshot, null, null, approvalEpoch)
      actor.db.appendEvent({
        kind: 'gate/submit',
        subjectType: 'gate',
        subjectId: gate,
        sliceId: optionalText(args.sliceId),
        payload: {
          decisionId: decision.id, approvalId: approvalId, gate: gate, stage: stage,
          docIds: docIds, evidenceIds: evidenceIds, summary: summary,
          epoch: approvalEpoch, superseded, trust: machineCheck.trust ? machineCheck.trust.mode : undefined,
        },
      })
    })
    notifyWrite(deps, actor)
    return {
      decision: decision,
      approvalId: approvalId,
      gate: gate,
      stage: stage,
      documents: docs,
      evidenceCount: evidence.length + (checkEvidence ? 1 : 0),
      evidenceTrust: { trusted: gateEvidenceTrust.trusted, total: gateEvidenceTrust.total, declared: gateEvidenceTrust.declaredCount, unknown: gateEvidenceTrust.unknownCount },
      approvalEpoch: approvalEpoch,
      supersededApprovals: superseded,
      machineCheck: {
        ok: machineCheck.ok, skipped: machineCheck.skipped, reason: machineCheck.reason,
        durationMs: machineCheck.durationMs, checks: machineCheck.checks,
        // 信任级别必须回传：门禁判据是「机器给的」还是「一进程内跑的自述脚本」，是两件事。
        trust: machineCheck.trust,
      },
      note: machineCheck.skipped
        ? '未发现可用判据（root/tools/engineering/*.mjs），本次门禁只有人工判据；其余同前。'
        : '机检已通过并存证；等待用户批准，批准后自动冻结/导出/推进阶段。'
          + (machineCheck.trust && machineCheck.trust.degraded ? '⚠ 判据未隔离执行（' + machineCheck.trust.mode + '），仅适用于可信判据。' : ''),
    }
  },
}

/**
 * weekly_report：生成周报（MVP 验收标准 ⑤）。
 *
 * 设计取舍：周报**不是**让模型现写的。它由 host 从项目库渲染，模型只负责转述/摘选。
 * 理由：设计 §6.2 的原则是「指标必须能从项目文件/会话事件自动生成」；
 * 让模型每周编一段「本周完成了…」，等于把唯一进度口径交回给自然语言 —— 那正是要消灭的东西。
 *
 * mode=preview 只返回内容不写盘（PM 想先看一眼再决定要不要发布）；
 * mode=write 写到 <root>/.project/exports/weekly.md（走 outbox，可补偿）。
 */
export const weeklyReport = {
  name: 'weekly_report',
  description: '生成周报（Markdown，可直接贴进 GitHub Issue）。内容全部从项目库自动渲染：进度（唯一口径 = verified）、本期验收数、待决策、阻塞项、本期完成清单。不是模型现写，因此可复核、可重复生成。',
  parameters: params({
    mode: S('preview | write（默认 preview：只返回内容，不写盘）'),
    since: S('本期起始时间（ISO，可选；默认用 period.startedAt，没有则近 7 天）'),
    title: S('标题（可选，默认「<项目名> 周报 · <周期>」）'),
  }, []),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const mode = optionalText(args.mode) || 'preview'
    if (mode !== 'preview' && mode !== 'write') throw fail('INVALID', 'mode 必须是 preview 或 write')
    const options = { since: optionalText(args.since), title: optionalText(args.title) }
    if (mode === 'preview') {
      const content = deps.exporter.renderWeeklyReport(actor.db, options)
      return {
        mode: 'preview',
        content,
        chars: content.length,
        note: '未写盘。确认内容后可调 weekly_report({mode:"write"}) 落到 .project/exports/weekly.md。',
      }
    }
    const root = rootOf(actor)
    const result = deps.exporter.exportWeekly(actor.db, { ...options, root: root })
    notifyWrite(deps, actor)
    return {
      mode: 'write',
      path: result.relativePath,
      written: result.written,
      error: result.error,
      content: result.content,
      note: result.written
        ? '已写入 ' + result.relativePath + '（内容确定性，可重复生成）。可直接复制到 GitHub Issue。'
        : '写盘失败：' + String(result.error || 'unknown') + '（导出意图已记录，可用 exports/replay 补偿）',
    }
  },
}

/**
 * period_roll：推进项目周期（设计 §5.4 的两周周期 + cooldown）。
 *
 * 为什么需要显式工具而不是日历自动滚动：
 *   「这个周期做了什么」是复盘与指标的分母。自动按日历滚动会把「跨零点的提交」
 *   归到哪个周期变成一件靠时钟猜的事；显式推进则是可审计动作（有人按了、写进了时间线）。
 *
 * 记录形态（project_meta）：
 *   period.current  = '2026-W47'（可读标识）
 *   period.index    = 12（自项目初始化起的第几个周期，单调，用于趋势）
 *   period.startedAt / period.endedAt
 *   period.lengthDays（默认 14，来自 project.json.period.lengthDays 或 14）
 */
export const periodRoll = {
  name: 'period_roll',
  description: '推进项目周期：结束当前周期并开启下一个（写 project_meta 与 period/roll 事件）。周期是「每周期验证吞吐」「appetite 偏差」等指标的分母；不自动滚动是刻意的——推进必须是可审计的显式动作。',
  parameters: params({
    label: S('新周期标识（可选，如 2026-W48；不给则按 index 生成）'),
    note: S('本周期结论/复盘摘要（可选，会写进事件）'),
    lengthDays: N('新周期长度（天，可选；默认沿用或 14）'),
  }, []),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const db = actor.db
    const currentIndex = Number(db.getMeta('period.index') || 0)
    const nextIndex = currentIndex + 1
    const at = nowIso()
    const lengthDays = Number.isFinite(Number(args.lengthDays)) && Number(args.lengthDays) > 0
      ? Number(args.lengthDays)
      : Number(db.getMeta('period.lengthDays') || 14)
    const label = optionalText(args.label) || ('P' + String(nextIndex).padStart(2, '0'))
    const previous = {
      current: db.getMeta('period.current') || null,
      index: currentIndex || null,
      startedAt: db.getMeta('period.startedAt') || null,
    }
    // 周期结束时把「这一周期验了多少」定格下来：否则推进后就再也算不出历史吞吐。
    const verifiedInPeriod = Number(db.db.prepare(
      "SELECT COUNT(*) AS n FROM events WHERE project_id = ? AND kind = 'slice/verify' AND at >= ?"
    ).get(db.projectId, previous.startedAt || '0000').n || 0)
    db.tx(function () {
      db.setMeta('period.current', label)
      db.setMeta('period.index', nextIndex)
      db.setMeta('period.startedAt', at)
      db.setMeta('period.lengthDays', lengthDays)
      if (previous.current) db.setMeta('period.lastEndedAt', at)
      db.appendEvent({
        kind: 'period/roll',
        subjectType: 'project',
        subjectId: db.projectId,
        actorSession: actor.dshSessionId,
        role: actor.role,
        payload: {
          from: previous.current, to: label, index: nextIndex,
          lengthDays: lengthDays, verifiedInPreviousPeriod: verifiedInPeriod,
          note: optionalText(args.note),
        },
      })
    })
    notifyWrite(deps, actor)
    return {
      period: { current: label, index: nextIndex, startedAt: at, lengthDays: lengthDays },
      previous: { ...previous, verifiedCount: verifiedInPeriod },
      note: '周期已推进。历史周期的验证吞吐已定格在上一条 period/roll 事件的 payload 里。',
    }
  },
}

/** export_project：PM 导出文档或全量快照。 */
export const exportProject = {
  name: 'export_project',
  description: '导出项目交付物：kind=docs 把指定/全部文档导出到 <root>/docs/（只写不回读）；kind=snapshot 重建 .project/exports/docs 全量快照 + timeline.md。',
  parameters: params({
    kind: S('docs | snapshot'),
    sliceId: S('只导出某切片（可选）'),
  }, ['kind']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const kind = requireText(args.kind, 'kind')
    if (kind !== 'docs' && kind !== 'snapshot') throw fail('INVALID', 'kind 必须是 docs 或 snapshot')
    const root = rootOf(actor)
    if (!root) throw fail('INVALID', '无法确定项目根目录')
    const exportMap = exportMapOf(deps, actor)
    if (kind === 'snapshot') {
      const result = deps.exporter.exportSnapshot(actor.db, { root: root, exportMap: exportMap, sliceId: optionalText(args.sliceId) })
      notifyWrite(deps, actor)
      return { kind: 'snapshot', root: root, count: result.count, documents: result.documents, timeline: result.timeline }
    }
    const docs = deps.docs.listDocuments(actor.db, optionalText(args.sliceId) ? { sliceId: args.sliceId } : {})
    const exported = []
    const failed = []
    // 整批共用一个 batch：部分失败时可以用同一个 batchId 一次性补偿。
    const batchId = newId('batch')
    for (const doc of docs) {
      if (!doc.currentVersion) continue
      const out = deps.exporter.exportDocument(actor.db, { docId: doc.id, version: doc.currentVersion, root: root, exportMap: exportMap, batchId })
      const item = { docId: doc.id, type: doc.type, title: doc.title, version: out.version, path: out.path, hash: out.hash, written: out.written !== false }
      exported.push(item)
      if (out.written === false) failed.push({ docId: doc.id, relativePath: out.relativePath, error: out.error })
    }
    notifyWrite(deps, actor)
    return {
      kind: 'docs', root: root, count: exported.length, documents: exported,
      batchId,
      failed: failed.length,
      failures: failed,
      note: failed.length > 0
        ? '有 ' + failed.length + ' 篇导出失败：意图已记录在 outbox，可补偿重放（不成功的文件不在 docs/ 里）。'
        : 'docs/ 是导出快照，不要回读；项目事实源在 DB。',
    }
  },
}

/** import_inbox：导入 inbox 文件为文档新版本（PM 与任务会话；任务会话限本切片）。 */
export const importInbox = {
  name: 'import_inbox',
  description: '把 inbox 下的外部产物（工作包/回执）导入为文档新版本（受控导入，双向同步不做，会记 imports 行与 contentHash 供溯源）。搜索顺序：项目 store 的 inbox（权威数据所在）→ 工作区 .project/inbox（历史兼容）。任务会话与 PM 都可用。',
  parameters: params({
    path: S('inbox 内相对路径或绝对路径'),
    docId: S('目标文档 id（可选；给出则追加新版本）'),
    type: S('新建文档类型：prd|ux|adr|design|spec|report|handoff|retro（无 docId 时必填）'),
    title: S('文档标题（可选）'),
    logicalKey: S('新建文档逻辑键（可选）'),
    sliceId: S('关联切片 id（可选）'),
  }, ['path']),
  // v6.4（lumio P2-2）：任务会话也要能导入。原先只有 PM 能调，任务会话只能走 doc_write，
  // 于是 imports 表恒空 —— 所有文档都成了「AI 写的正文」，外部材料的来源与 hash 无从溯源。
  // 任务会话受切片约束：只能导入到自己绑定的切片（见 execute 里的校验）。
  actors: ['pm', 'task'],
  execute: async function (args, _exec, actor, deps) {
    const wantsSlice = optionalText(args.sliceId)
    if (actor.kind === 'task') {
      if (!actor.sliceId) throw fail('PERMISSION_DENIED', '任务会话没有绑定切片，不能导入')
      if (wantsSlice && wantsSlice !== actor.sliceId) throw fail('PERMISSION_DENIED', '任务会话只能导入到自己绑定的切片：' + actor.sliceId)
    }
    // 平台缺陷 #14：import_inbox 这条路径原先完全不看阶段可交付类型，于是「S1 只允许 prd」
    // 在 doc_write 上成立、在导入上不成立。两条入口必须共用同一判据，否则绕过成本为零。
    // 只拦「新建文档」：给已有文档追加版本时类型已经定了（与 doc_write 同一条边界）。
    const targetType = optionalText(args.type)
    if (!optionalText(args.docId) && targetType && targetType !== 'handoff') {
      const stageRow = currentStageOf(deps, actor.db)
      const projectJson = deps.registry && typeof deps.registry.projectJson === 'function' ? deps.registry.projectJson(actor.root) : undefined
      const policyCheck = checkDeliverableType(projectJson, stageRow ? stageRow.key : undefined, targetType)
      if (!policyCheck.allowed) {
        throw fail('STAGE_DELIVERABLE_NOT_ALLOWED', policyCheck.reason, {
          stage: policyCheck.stageKey, allowedTypes: policyCheck.allowedTypes, requestedType: targetType, via: 'import_inbox',
        })
      }
    }
    const result = deps.importer.importInboxFile(actor.db, {
      sourcePath: requireText(args.path, 'path'),
      docId: optionalText(args.docId),
      type: optionalText(args.type),
      title: optionalText(args.title),
      logicalKey: optionalText(args.logicalKey),
      // 任务会话不传 sliceId 时默认落到自己的切片：否则导入的文档会变成无归属的孤儿。
      sliceId: wantsSlice || (actor.kind === 'task' ? actor.sliceId : undefined),
      importedBy: actor.dshSessionId,
    })
    notifyWrite(deps, actor)
    return { imported: true, doc: result.doc, version: result.version ? result.version.version : undefined, created: result.created, sourcePath: result.sourcePath, contentHash: result.contentHash }
  },
}

/**
 * delivery_open：登记一条交付链（A4）。
 *
 * 只记引用，不碰 git（R2）：branch / pr / head_sha 由项目侧工具（ai-finish 等）产生，
 * 插件负责的是「一个切片同一时刻只允许一条开放链」——重复收尾 8 次的那类损失就出在这里。
 */
export const deliveryOpen = {
  name: 'delivery_open',
  description: '登记本切片的交付尝试（分支/PR/head sha）。同一时刻每个切片只允许一条 open 交付链；已存在时返回 DELIVERY_ALREADY_OPEN 并带上已有那条。插件不执行 git，只保存引用。',
  parameters: params({
    sliceId: S('切片 id（与 sliceKey 二选一）'),
    sliceKey: S('切片 key（与 sliceId 二选一）'),
    branch: S('交付分支名（可选）'),
    prRef: S('PR 引用（如 !283，可选）'),
    headSha: S('本次交付的 head 提交（可选但建议）'),
  }, []),
  actors: ['pm', 'task'],
  execute: async function (args, _exec, actor, deps) {
    const slice = resolveSlice(deps, actor, { sliceId: optionalText(args.sliceId), sliceKey: optionalText(args.sliceKey) })
    if (actor.kind === 'task' && slice.id !== actor.sliceId) throw fail('PERMISSION_DENIED', '任务会话只能登记自己的切片：' + (actor.sliceId || '(无)'))
    const delivery = deps.store.openDelivery(actor.db, {
      sliceId: slice.id,
      branch: optionalText(args.branch),
      prRef: optionalText(args.prRef),
      headSha: optionalText(args.headSha),
      openedBy: actor.dshSessionId,
    })
    notifyWrite(deps, actor)
    return { delivery: delivery, note: '交付链已登记。合并后调 delivery_mark_merged 回写 merge sha，否则证据与交付物仍然是断开的。' }
  },
}

/** delivery_mark_merged：标记合并并把 merge sha 回写进证据（A6）。 */
export const deliveryMarkMerged = {
  name: 'delivery_mark_merged',
  description: '标记交付链已合并：写 merge sha、生成一条 kind=merge 的证据（带 contentHash=merge sha），并把合并事件落时间线。!72/!69 那类「EV 里查不到 merge sha」就靠这一步消除。',
  parameters: params({
    deliveryId: S('交付链 id（与 sliceId/sliceKey 二选一）'),
    sliceId: S('切片 id（取该切片当前 open 链）'),
    sliceKey: S('切片 key（与 sliceId 二选一）'),
    mergeSha: S('合并后的提交 sha（必填）'),
  }, ['mergeSha']),
  actors: ['pm', 'task'],
  execute: async function (args, _exec, actor, deps) {
    let sliceId = optionalText(args.sliceId)
    if (!sliceId && optionalText(args.sliceKey)) sliceId = resolveSlice(deps, actor, { sliceKey: optionalText(args.sliceKey) }).id
    const result = deps.store.markDeliveryMerged(actor.db, {
      deliveryId: optionalText(args.deliveryId),
      sliceId: sliceId,
      mergeSha: requireText(args.mergeSha, 'mergeSha'),
      mergedBy: actor.dshSessionId,
    })
    notifyWrite(deps, actor)
    return {
      delivery: result.delivery,
      evidenceId: result.evidence ? result.evidence.id : undefined,
      replayed: result.replayed === true,
      note: '合并已回写：证据 → merge sha → 交付链，三者可互相反查。',
    }
  },
}

/**
 * project_reconcile：收尾对账（F12 / A5）。
 *
 * 回答「该写的都写了吗」：导出漂移、证据缺失、孤儿证据、交付链滞留、未验收积压。
 * 只读：不改库、不写文件、不跑 git。
 */
export const projectReconcile = {
  name: 'project_reconcile',
  description: '收尾对账（只读）：导出文件与 exports 记录是否漂移、verified 切片有没有证据、证据是否指向已不存在的切片、交付链是否滞留、未验收积压多少。findings 逐条可下钻。',
  parameters: params({
    staleDeliveryDays: N('交付链滞留阈值（天，默认 7）'),
  }, []),
  actors: ['pm'],
  execute: async function (args, _exec, actor) {
    const result = reconcile(actor.db, { root: actor.root, staleDeliveryDays: args.staleDeliveryDays })
    return result
  },
}

/** process_health：流程健康（F13 / D5）。只读指标，不产生新状态。 */
export const processHealthTool = {
  name: 'process_health',
  description: '流程健康指标（只读）：验收吞吐、会话失败率、重复收尾切片、证据退出码覆盖率、交付链合并率。用于回答「这套治理到底省没省时间」，而不是靠体感。',
  parameters: params({
    windowDays: N('统计窗口（天，默认 14）'),
  }, []),
  actors: ['pm'],
  execute: async function (args, _exec, actor) {
    return processHealth(actor.db, { windowDays: args.windowDays })
  },
}

/** doc_export：PM 导出单篇文档。 */
export const docExport = {
  name: 'doc_export',
  description: '把单篇文档的指定/最新版本导出到 <root>/docs/（只写文件，DB 仍是事实源）。',
  parameters: params({
    docId: S('文档 id'),
    version: N('版本号（可选，默认最新版）'),
  }, ['docId']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const docId = requireText(args.docId, 'docId')
    const doc = deps.docs.getDocument(actor.db, docId)
    if (!doc) throw fail('NOT_FOUND', '文档不存在：' + docId)
    const root = rootOf(actor)
    if (!root) throw fail('INVALID', '无法确定项目根目录')
    const version = args.version === undefined || args.version === null ? doc.currentVersion : Number(args.version)
    const out = deps.exporter.exportDocument(actor.db, { docId: docId, version: version, root: root, exportMap: exportMapOf(deps, actor) })
    notifyWrite(deps, actor)
    // 写盘失败不能被当成「导出成功」：DB 侧意图已提交（outbox 有 failed 行，可补偿），
    // 但调用方必须立刻知道文件没落地，否则它会以为 docs/ 里已经有内容。
    if (out.written === false) {
      throw fail('EXPORT_FAILED', '文档导出失败：' + String(out.error || 'unknown') + '（导出意图已记录，可用 export_replay/exports/replay 补偿）', {
        docId: docId,
        version: out.version,
        relativePath: out.relativePath,
        batchId: out.batchId,
        outboxId: out.outboxId,
        path: out.path,
      })
    }
    return { docId: docId, version: out.version, path: out.path, relativePath: out.relativePath, hash: out.hash, batchId: out.batchId }
  },
}

/** I8：PM 决定是否把全局 Bot 模板加入本项目团队；复制资料后仍独立配置，不自动授 PM。 */
export const joinBotFromTemplate = {
  name: 'join_bot_from_template',
  description: '把已存在的全局 Bot 模板加入当前项目团队（替代重复注册）。只复制模板资料到项目成员，不改全局模板、不自动授 PM；加入后即可被自动/指定派单。',
  parameters: params({ botId: S('全局 Bot 模板的稳定 ID') }, ['botId']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const botId = requireText(args.botId, 'botId')
    const result = controlPlaneFor(actor.db).adoptGlobalBot(botId)
    notifyWrite(deps, actor)
    return { joined: result.joined, alreadyMember: result.alreadyMember, bot: result.bot, note: result.joined ? '已加入当前项目；可继续按项目需要调整配置或任命。' : '该 Bot 已是当前项目成员，未重复加入。' }
  },
}

/** I8：是否允许同一 Bot 在本项目同时接多个不同方向任务，由在任 PM 显式决定。 */
export const configureWorkPolicy = {
  name: 'configure_work_policy',
  description: '由 PM 决定团队工作方式。parallelSameBot=true 允许同一 Bot 在本项目同时处理多个不同 WorkItem/方向（适合多个独立方向并行推进，不限插件）；false 时每个 Bot 在本项目同时只接一个方向。无论开关如何，同一工作项只有一个负责人、同一交付单元不得自建自验，跨项目记忆/运行隔离。默认关闭。',
  parameters: params({ parallelSameBot: B('true 启用同一 Bot 多方向并行；false 关闭'), reason: S('决定理由（可选，写入团队策略审计）') }, ['parallelSameBot']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    if (typeof args.parallelSameBot !== 'boolean') throw fail('INVALID', 'parallelSameBot 必须是 true 或 false')
    const result = setWorkPolicy(actor.db, { parallelSameBot: args.parallelSameBot, by: actor.botId || 'pm', reason: optionalText(args.reason) })
    notifyWrite(deps, actor)
    return {
      changed: result.changed, policy: workPolicy(actor.db), previous: result.previous === undefined ? undefined : result.previous,
      note: args.parallelSameBot ? '已启用同一 Bot 多方向并行：仍受工作项唯一、交付单元独立验收约束。' : '已关闭：每个 Bot 在本项目同时只接一个方向；进行中的 Run 不被中断，新派单将受此策略约束。',
    }
  },
}

/** I2：统一派单入口（PM）。auto 确定性选人；direct 只能由指定成员执行，失败明确拒绝不改派。 */
export const dispatchWorkItem = {
  name: 'dispatch_work_item',
  description: '统一派单：为工作项选择唯一负责人并启动隔离 Run。mode=auto 按项目成员能力/风险/可用性确定性选人；mode=direct 必填 targetBotId，仅该成员可执行，不合格零启动且不改派。同一 requestKey 同内容只执行一次；无需填写 DSH Session ID。',
  parameters: params({
    workItemId: S('工作项 id（统一任务库；属于当前项目）'),
    deliveryUnitId: S('交付单元 id（可选，用于核对归属）'),
    mode: S('auto（自动匹配，默认）或 direct（指定成员）'),
    targetBotId: S('direct 必填：当前项目成员 Bot ID'),
    risk: S('风险档位 quick/standard/strict（默认 standard）'),
    role: S('执行角色（可选，默认按工作项类型推断）'),
    taskType: S('任务类型（可选，implement/qa/design/research/docs 等）'),
    action: S('动作短语（可选）'), prompt: S('任务/验收交代（可选）'),
    acceptance: S('验收补充文本（可选）'), requestKey: S('请求幂等键（可选；建议自动化显式提供）'),
    provider: S('provider（可选）'), model: S('model（可选）'), reasoningEffort: S('推理强度（可选）'),
    goal: S('目标摘要（可选）'),
    baselineSha: S('新方向树的起始提交（完整/短 SHA 或 tag，可选）。不给则用源仓库当前 HEAD'),
  }, ['workItemId']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps, ctx) {
    if (schedulerMode(actor.db) !== 'unified') throw fail('MISSING_PREREQUISITE', '当前项目仍是 legacy 调度；先由用户显式启用 unified，再使用统一派单')
    const result = await executeUnifiedDispatch({
      ctx, deps, actor, parentAgent: _exec && _exec.agent, signal: _exec && _exec.signal,
      input: {
        source: 'pm-tool', workItemId: requireText(args.workItemId, 'workItemId'), deliveryUnitId: optionalText(args.deliveryUnitId),
        mode: args.mode || (args.targetBotId ? 'direct' : 'auto'), targetBotId: optionalText(args.targetBotId),
        risk: optionalText(args.risk) || 'standard', role: optionalText(args.role), taskType: optionalText(args.taskType), workItemType: optionalText(args.taskType),
        action: optionalText(args.action), brief: optionalText(args.prompt), acceptance: optionalText(args.acceptance),
        provider: optionalText(args.provider), model: optionalText(args.model), reasoningEffort: optionalText(args.reasoningEffort), goal: optionalText(args.goal),
        ...(optionalText(args.baselineSha) ? { workspace: { baselineSha: optionalText(args.baselineSha) } } : {}),
        requestKey: optionalText(args.requestKey) || ('pm-dispatch:' + args.workItemId + ':' + (args.mode || (args.targetBotId ? 'direct:' + args.targetBotId : 'auto')) + ':' + (optionalText(args.action) || 'default')),
      },
    })
    notifyWrite(deps, actor)
    return {
      mode: result.mode, assignedBotId: result.chosen && result.chosen.botId, chosen: result.chosen,
      assignmentId: result.assignment && result.assignment.id, runId: result.run && result.run.id,
      session: result.session ? minimalSession(result.session) : null, dshSessionId: result.dshSessionId,
      requestKey: result.request && result.request.requestKey, requestId: result.request && result.request.id,
      replayed: result.replayed === true, candidates: result.request && result.request.result ? result.request.result.candidates : undefined,
    }
  },
}

export function createPmTools(_ctx, _deps) {
  return [projectInit, sliceCreate, sliceUpdate, sliceScope, scopePolicy, stageConfig, sliceVerify, taskCreate, joinBotFromTemplate, configureWorkPolicy, dispatchWorkItem, sessionSpawnTask, sessionSpawnQa, sessionSendTask, deliveryOpen, deliveryMarkMerged, projectReconcile, processHealthTool, decisionCreate, gateSubmit, exportProject, importInbox, docExport, periodRoll, weeklyReport]
}
