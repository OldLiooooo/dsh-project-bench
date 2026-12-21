// 系统提示注入（T4，契约 §8）：L0 每步注入；L1/L2 由 session-hooks 维护的 per-session 状态
// （首步 / 切切片）控制。非项目会话返回空串（= 不注入）。总预算由 host/context.js 硬裁剪。
//
// 注意：context.text 在每次 systemPrompt.assemble() 时重算；这里做 200ms 同一步 memo，
// 避免 L0 与 L1L2 两个 context 重复编译（同一 assemble 调用内两个 provider 会各调一次）。
import * as store from './store.js'
import { resolveActor, isProjectActor } from './orchestration.js'
import { compileContext, pendingFullInjection, markDowngrade } from './context.js'
import * as contextBudget from '../application/context-budget.js'
import { buildBotMemoryInjection } from './bot-memory-prompt.js'
import { estimateTokens } from './util.js'

const SNAPSHOT_TTL_MS = 200
const snapshots = new WeakMap()

/** 降级只在每个 session+切片首次发生时记一条 context/downgrade 事件（不刷时间线）。 */
function recordDowngrade(actor, compiled) {
  const token = actor.kind === 'pm' ? 'pm' : (actor.sliceId || 'task')
  if (!markDowngrade(actor.dshSessionId, { sliceId: token })) return
  try {
    actor.db.tx(function () {
      actor.db.appendEvent({
        kind: 'context/downgrade',
        sliceId: actor.sliceId || undefined,
        subjectType: 'session',
        subjectId: actor.session ? actor.session.id : undefined,
        role: actor.role,
        payload: {
          used: compiled.used,
          hardLimit: compiled.budget ? compiled.budget.hardLimit : undefined,
          l1l2: pendingFullInjection(actor.dshSessionId),
        },
      })
    })
  } catch (error) { /* 降级事件失败不影响提示注入 */ }
}

function computeSnapshot(deps, agent) {
  const actor = resolveActor(deps, agent)
  if (!isProjectActor(actor)) return undefined
  const full = pendingFullInjection(actor.dshSessionId)
  const session = actor.session || {}
  const context = session.context && typeof session.context === 'object' ? session.context : {}
  const compiled = compileContext(actor.db, {
    roleKind: actor.kind,
    role: actor.role,
    sessionId: session.id,
    // ADR-0005 §2.8：L0 的「待交接」提示需要按 DSH 会话匹配请求 target（不是 DB 行 id）。
    sessionDshId: actor.dshSessionId,
    sliceId: actor.sliceId,
    taskId: context.taskId,
    includeL1: full,
    includeL2: full,
    step: undefined,
  })
  if (compiled.degraded && full) recordDowngrade(actor, compiled)
  compiled.full = full
  // ADR-0012 §6：诊断必须使用与真实注入相同的实际文本（含 Bot 常驻记忆），未知块保持 unknown。
  // Bot 记忆由独立 provider 注入（issueRefs:false 这里只规划文本，不提前签发回执）；两边共用同一份规划函数。
  let botMemoryText = ''
  try {
    const injected = buildBotMemoryInjection(actor, { issueRefs: false, dryRun: true })
    botMemoryText = injected && injected.text ? injected.text : ''
  } catch (error) { botMemoryText = '' }
  compiled.botMemory = { text: botMemoryText, tokens: estimateTokens(botMemoryText), estimated: true, source: 'estimate' }
  try {
    const parts = compiled.parts || {}
    const appBudget = contextBudget.defaultBudget()
    const hardLimit = Math.max(appBudget.hardLimit, Number(compiled.budget && compiled.budget.hardLimit) || 0)
    compiled.budgetDiagnostics = contextBudget.diagnose(
      {
        // 语音/系统策略、任务说明、工具历史由宿主持有：这里拿不到就保持 undefined → unknown(null)，绝不填 0。
        systemPolicy: undefined,
        botMemory: botMemoryText,
        l0: parts.l0 || '',
        l1: parts.l1 || '',
        l2: parts.l2 || '',
        taskBrief: undefined,
        toolHistory: undefined,
      },
      {
        ...appBudget,
        l0: compiled.budget ? compiled.budget.l0 : appBudget.l0,
        l1: compiled.budget ? compiled.budget.l1 : appBudget.l1,
        l2: compiled.budget ? compiled.budget.l2 : appBudget.l2,
        hardLimit,
      },
    )
    compiled.budgetDiagnostics.botMemoryText = botMemoryText
  } catch (error) { /* 预算诊断失败不影响提示注入 */ }
  return compiled
}

function snapshotFor(deps, agent) {
  if (!agent || typeof agent !== 'object') return undefined
  const now = Date.now()
  const cached = snapshots.get(agent)
  if (cached && now - cached.at < SNAPSHOT_TTL_MS) return cached.value
  const value = computeSnapshot(deps, agent)
  snapshots.set(agent, { at: now, value: value })
  return value
}

/** 插件入口：注册 L0 与 L1/L2 两个 systemPrompt context。 */
export function registerPrompts(ctx, registry, bus) {
  const deps = { ctx: ctx, registry: registry, bus: bus, store: store }
  const guard = function (fn) {
    return function (context) {
      try {
        return fn(context) || ''
      } catch (error) {
        try { ctx.logger.warn('project-workbench: context provider failed: ' + String(error && error.message ? error.message : error)) } catch (logError) { /* logger 不可用 */ }
        return ''
      }
    }
  }
  // L0：每步注入（项目/阶段/门禁/当前切片/待决策/活跃任务会话）
  ctx.systemPrompt.context({
    name: 'workbench:l0',
    order: 130,
    required: false,
    text: guard(function (context) {
      const snapshot = snapshotFor(deps, context && context.agent)
      if (!snapshot) return ''
      // ADR-0012：必需约束放不下 → 暂停提示，不注入被截断的限定语。
      if (snapshot.paused) return snapshot.text || '【上下文暂停】必需约束在预算内放不下：请缩小范围后再继续。'
      return snapshot.parts.l0
    }),
  })
  // L1/L2：会话启动/切切片时注入（由 session-hooks 的 per-session 状态控制）
  ctx.systemPrompt.context({
    name: 'workbench:l1l2',
    order: 131,
    required: false,
    text: guard(function (context) {
      const snapshot = snapshotFor(deps, context && context.agent)
      if (!snapshot || !snapshot.full || snapshot.paused) return ''
      return [snapshot.parts.l1, snapshot.parts.l2].filter(function (part) { return part && part.length > 0 }).join('\n\n')
    }),
  })
  // 已收工会话的「别再干活」闸（P0-1，2026-12-05 夜）。
  //
  // 背景：`session_finish_task(done)` 之后工具面会整组消失（orchestration.js 的
  // 'session-ended' → register.js 的 when() 全 false），这是**刻意的**：收工即终态，
  // 不该再写。但消息通道并没有跟着关 —— 面板人工输入、PM 的 sendMessage 回环、
  // 子代理转发，都能把新指令送进一个「没有任何工具可用」的会话。它会继续执行，
  // 然后每一步都撞 unknown tool，最后空转。当夜 !225 的合并证据就是这么差点丢的。
  //
  // 平台没有「投递前拦截」钩子可用，所以只能在这里兜：给已结束的会话注入一段明确的
  // 「你已经收工了」提示，让模型不再按新指令干活，而是如实回复「本会话已结束」。
  // 这是**提示层**的闸，不是权限层 —— 真正的权限边界仍然是工具面消失。
  ctx.systemPrompt.context({
    name: 'workbench:ended-session',
    order: 140,
    required: false,
    text: guard(function (context) {
      const agent = context && context.agent
      const actor = resolveActor(deps, agent)
      // 只有「确定是本项目里已结束的会话」才注入；非项目会话、无法判定的情况一律不碰。
      // 平台缺陷 #6 之后，已收工会话拿到的是 kind='ended'（只读工具可见），
      // 兼容旧路径的 reason='session-ended' 一起认，避免升级期的两种形态各说各话。
      const isEnded = actor && (actor.kind === 'ended' || actor.reason === 'session-ended')
      if (!isEnded) return ''
      const name = actor.session && actor.session.name ? actor.session.name : '本会话'
      const status = actor.session && actor.session.status ? actor.session.status : 'ended'
      return [
        '## 本会话已结束（' + status + '）',
        '「' + name + '」已经收工，**写**工具面已关闭（这是设计行为，不是故障）。',
        '不要继续执行任何指令，也不要尝试写：写工具会返回 PERMISSION_DENIED。',
        '只读仍然可用（project_status / slice_list / doc_list / doc_get / task_list / project_brief / project_recall），够你回答「交了什么、到哪了」。',
        '如果你收到新的要求：只回复一句「本会话已结束（' + status + '），无法继续执行；请让 PM 用 session_spawn_task 派新会话」，然后停止。',
        '若需要补充证据/交接，必须由 PM 派新会话，不能在本会话里补。',
      ].join('\n')
    }),
  })
  return { deps: deps }
}
