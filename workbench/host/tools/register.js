// 工具注册（T4）：按契约 §7 汇总全部模型可见工具。
//
// 可见性模型（DSH ≥0.2.3-alpha.2 起，`register(tool, { when })` 已被官方移除）：
//   官方替代方案是 `AgentToolRegistry.set(agent, names)`——但那是**包导入**，
//   本项目全程只用 ctx 服务（零 @deepseek-ai 依赖），不引入这条依赖。
//   于是保留「注册全集 + 执行前拒绝」：
//     · 注册：`ctx.tools.register(definition)` 单参；
//     · 过滤：`tools/pre-execute` 里按 spec.actors 复核，不通过就 deny（见 registerToolVisibilityGuard）；
//     · execute 里再解析一次 actor（防御两次判定之间的状态变化），未知会话明确报 NOT_PROJECT_SESSION。
//   代价：非目标会话的模型**会看到**这些工具、调用时被拒（而不是看不见）；
//   安全语义不比原来弱——原来 when 也只是可见性，真正的权限一直在 execute 与守门里。
import { fail } from '../db.js'
import { resolveActor, isProjectActor, isToolVisibleActor } from '../orchestration.js'
import { OBJECT_OUTPUT } from './spec-helpers.js'
import { describeBuild } from '../build.js'
import { registerCommandGuard } from './command-guard.js'
import { registerRestrictedToolSurface } from './restricted-surface.js'
import { botToolDecision } from '../bot-membership.js'

/**
 * 工具输出必须是 lossless JSON（DSH 会校验；undefined/函数/循环引用都会让调用失败）。
 * 领域对象里常见 handoff/assignee 之类的 undefined，这里统一清洗：
 * - 去掉 undefined / 函数 / symbol；
 * - Date → ISO 字符串；
 * - 循环引用置为 "[circular]"；
 * - 其它非 JSON 原始值转字符串。
 */
export function toLosslessJson(value, seen) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value instanceof Date) return value.toISOString()
  const visited = seen || new Set()
  if (visited.has(value)) return '[circular]'
  visited.add(value)
  try {
    if (Array.isArray(value)) {
      const list = []
      for (const item of value) {
        const clean = toLosslessJson(item, visited)
        list.push(clean === undefined ? null : clean)
      }
      return list
    }
    const out = {}
    for (const key of Object.keys(value)) {
      const clean = toLosslessJson(value[key], visited)
      if (clean !== undefined) out[key] = clean
    }
    return out
  } finally {
    visited.delete(value)
  }
}

/**
 * 工具输出硬上限（ADR-0004 §2.1）。
 *
 * 8,000 字符：DSH 的 tool-result pruner 阈值是 8,192，超过才裁头尾；spill 上限 5 万。
 * 我们主动压到 8k 以下 —— 既不触发 spill（「结果在临时文件里」这种路径模型不会去读，
 * lumio 会话里 0 次），也让单条结果 ≤ ~5k token。
 *
 * 超限处理：整体换成一条说明 + 原对象的键名清单，让模型知道「有什么、该用什么参数缩小范围」，
 * 而不是给它半截 JSON 让它以为看全了。
 */
export const TOOL_OUTPUT_MAX_CHARS = 8000

/**
 * 超限处理：**保留结构、裁数组**，而不是整体省略。
 * 第一版是整体换成 {truncated, note, keys}，结果 limit=50 的 slice_list 被整个吞掉 ——
 * 模型拿到一个没有 slices 字段的结果，只能再调一次。现在：顶层键原样保留，最长的数组字段
 * 按比例裁到装得下，并在同级加 truncated/omitted 说明；没有数组可裁时才整体省略。
 */
export function capToolOutput(value) {
  const clean = toLosslessJson(value)
  let text
  try { text = JSON.stringify(clean) } catch (error) { return clean }
  if (text.length <= TOOL_OUTPUT_MAX_CHARS) return clean
  const note = '工具输出超 ' + TOOL_OUTPUT_MAX_CHARS + ' 字符上限，已裁剪；请用更窄的过滤条件或更小的 limit 重新调用。'
  const isPlainObject = clean && typeof clean === 'object' && !Array.isArray(clean)
  if (isPlainObject) {
    const arrayKey = Object.keys(clean)
      .filter((key) => Array.isArray(clean[key]) && clean[key].length > 0)
      .sort((a, b) => JSON.stringify(clean[b]).length - JSON.stringify(clean[a]).length)[0]
    if (arrayKey) {
      const items = clean[arrayKey]
      const perItem = Math.max(1, Math.ceil(JSON.stringify(items).length / items.length))
      const headroom = TOOL_OUTPUT_MAX_CHARS - (text.length - JSON.stringify(items).length) - note.length - 80
      const keep = Math.max(1, Math.min(items.length - 1, Math.floor(headroom / perItem)))
      const trimmed = { ...clean, [arrayKey]: items.slice(0, keep) }
      // 只有显式叫 count 的键才跟随裁剪（它语义上就是「本页条数」）；total 等不动。
      if (typeof trimmed.count === 'number' && trimmed.count === items.length) trimmed.count = keep
      trimmed.truncated = true
      trimmed.omitted = items.length - keep
      trimmed.note = note
      return trimmed
    }
  }
  return { truncated: true, note, keys: isPlainObject ? Object.keys(clean) : [] }
}

// ---------------------------------------------------------------------------
// PM 角色边界：tools/pre-execute 守门（ADR-0004 §2.2）
// ---------------------------------------------------------------------------

/**
 * PM 不该亲自用的工具。命中即 deny，reason 直接给模型看（DSH 把 reason 作为 tool error 返回）。
 *
 * 为什么需要这道闸：cordis.patch.yml 的 project-office preset 已经不挂 terminal/fs 工具，
 * 但 lumio 真机会话在 11-30 崩溃后 PM 的工具面从 49 个变成 61 个（混进 terminal_*），
 * 此后 573 次自己上终端。preset 为什么被绕过是 DSH 侧的问题；插件能做的是：
 * **就算工具面被污染，调用也在执行前被拒**，并且拒绝理由告诉它该派会话。
 *
 * 只认「名字前缀」，因为非工作台工具的定义不在我们手里：
 *   terminal_* / bash / ops_bash / write / edit / apply_patch / read / glob / grep / wpm
 */
export const PM_FORBIDDEN_TOOL_PREFIXES = [
  'terminal_', 'bash', 'ops_bash', 'write', 'edit', 'apply_patch', 'read', 'glob', 'grep', 'wpm', 'create_worktree',
]

export function isPmForbiddenTool(name) {
  const value = String(name || '')
  return PM_FORBIDDEN_TOOL_PREFIXES.some(function (prefix) {
    return value === prefix || value.startsWith(prefix)
  })
}

/**
 * 注册守门。返回 disposer。
 * @param {object} ctx  需 ctx.on（waterfall：返回值非 undefined 即为决策）
 */
export function registerPmBoundaryGuard(ctx, deps) {
  if (!ctx || typeof ctx.on !== 'function') return function () {}
  const handler = async function (exec, next) {
    try {
      if (exec && typeof exec.name === 'string' && isPmForbiddenTool(exec.name)) {
        const actor = resolveActor(deps, exec.agent)
        if (actor && actor.kind === 'pm') {
          const reason = 'PM 不亲自执行（' + exec.name + '）：这是角色边界，不是能力限制。'
            + '要执行命令/读写文件/查仓库，用 session_spawn_task(role:"码农"|"调研", action, prompt) 派一个任务会话去做，等它用 session_task_report 回执。'
          try {
            if (actor.db && typeof actor.db.appendEvent === 'function') {
              actor.db.appendEvent({
                kind: 'pm/boundary-deny',
                subjectType: 'session',
                subjectId: actor.session ? actor.session.id : undefined,
                role: 'PM',
                payload: { tool: exec.name, dshSessionId: actor.dshSessionId },
              })
            }
          } catch (error) { /* 事件写失败不影响拒绝 */
          }
          try { ctx.logger?.warn?.('project-workbench: PM 越界工具已拒绝：' + exec.name + '（session ' + actor.dshSessionId + '）') } catch (error) { /* logger 不可用 */ }
          return { kind: 'deny', reason }
        }
      }
    } catch (error) { /* 解析失败不拦截：宁可放过，不可误杀 */ }
    return next()
  }
  ctx.on('tools/pre-execute', handler)
  return function () { try { ctx.off?.('tools/pre-execute', handler) } catch (error) { /* ignore */ } }
}
import { createReadTools } from './read-tools.js'
import { createPmTools } from './pm-tools.js'
import { createTaskTools } from './task-tools.js'
import { createSharedTools } from './shared-tools.js'
import { createPmRotationTools } from './pm-rotation-tools.js'
import { createNoteTools } from './note-tools.js'
import { createCriteriaTools } from './criteria-tools.js'

/** 全部工具 spec（不注册，测试/清单用）。 */
export function createToolSpecs(ctx, deps) {
  return [
    ...createReadTools(ctx, deps),
    ...createPmTools(ctx, deps),
    ...createPmRotationTools(ctx, deps),
    ...createNoteTools(ctx, deps),
    ...createTaskTools(ctx, deps),
    ...createSharedTools(ctx, deps),
    ...createCriteriaTools(ctx, deps),
  ]
}

/** 模型可见工具全集（名字 → 可见 actor 种类），供测试/文档校验。 */
export function toolCatalog(ctx, deps) {
  return createToolSpecs(ctx, deps).map(function (spec) {
    return { name: spec.name, actors: spec.actors.slice() }
  })
}

function actorAllowed(spec, actor) {
  // 已结束会话（kind='ended'）只在这里与 execute 守门里被放行；spec.actors 不含 'ended' 的工具对它一律不可见。
  return isToolVisibleActor(actor) && Array.isArray(spec.actors) && spec.actors.includes(actor.kind)
}

/**
 * 工具可见性守门：`when` 的替代品（官方 0.2.3-alpha.2 起移除了步时工具条件）。
 *
 * 只对我们自己注册的工具生效（按名字查表），命中时按 spec.actors 复核：
 *   · 不是项目会话 → DENY，理由与 execute 里 NOT_PROJECT_SESSION 保持一致，模型能据此换路子；
 *   · 是项目会话但角色不符 → DENY，理由写明「本工具仅 xxx 可用」。
 * 解析失败一律放过（宁可让它走到 execute 再报，也不能误杀）。
 *
 * @returns {Function} disposer
 */
export function registerToolVisibilityGuard(ctx, deps, specs) {
  if (!ctx || typeof ctx.on !== 'function') return function () {}
  const byName = new Map()
  for (const spec of specs) byName.set(spec.name, spec)
  const handler = async function (exec, next) {
    try {
      const name = exec && typeof exec.name === 'string' ? exec.name : ''
      const spec = name ? byName.get(name) : undefined
      if (spec) {
        const actor = resolveActor(deps, exec.agent)
        if (!actorAllowed(spec, actor)) {
          if (!isToolVisibleActor(actor)) {
            return { kind: 'deny', reason: '当前会话不是项目会话（PM/任务会话）或项目尚未初始化；项目工具不可用。' }
          }
          const kind = actor && typeof actor.kind === 'string' ? actor.kind : '未知'
          return { kind: 'deny', reason: '工具 ' + spec.name + ' 仅 ' + spec.actors.join('/') + ' 可用；当前是 ' + kind + '。' }
        }
        // I3：Bot 配置的显式禁用/能力工具范围优先于角色工具面；撤权立即生效。
        const decision = botToolDecision(actor, name)
        if (!decision.allowed) return { kind: 'deny', reason: decision.reason }
      }
    } catch (error) { /* 解析失败不拦截：宁可放过，不可误杀 */ }
    return next()
  }
  ctx.on('tools/pre-execute', handler)
  return function () { try { ctx.off?.('tools/pre-execute', handler) } catch (error) { /* ignore */ } }
}

/**
 * 注册全部项目工具。
 * @param {object} ctx Cordis 上下文（需 ctx.tools）
 * @param {object} deps {ctx, registry, bus, store, docs, leases, exporter, importer, project, projectDefaults}
 * @returns {{name:string, dispose:Function}[]}
 */
export function registerToolDefinitions(ctx, deps, options = {}) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new Error('project-workbench: ctx.tools 不可用，无法注册项目工具')
  }
  // 「首次真正用到项目工具时补跑一次重启对账」（v6.5）。
  //
  // 为什么需要第三个触发点：apply() 太早（registry 未就绪），就绪回调理论上够用，
  // 但服务注册顺序不是我们能假定的 —— 如果 inject 回调比 workspaceRegistry 真正可查更早，
  // 对账依然空转。第一次有人**真的调项目工具**时，服务必然已经可用，这时补跑最可靠。
  // 只跑一次：跑过就置位，之后每个工具调用不再付这个开销。
  let reconcilePending = typeof options.onFirstUse === 'function'
  // P0-2：启动时把「装的是哪版」写进日志。junction 安装下改文件立刻生效，
  // 没有这一行，事后只能靠进程启动时间去猜这份修复跑没跑。
  try { ctx.logger?.info?.('project-workbench: ' + describeBuild()) } catch (error) { /* logger 不可用 */ }
  const specs = createToolSpecs(ctx, deps)
  const registered = []
  for (const spec of specs) {
    const definition = {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: OBJECT_OUTPUT,
      execute: async function (args, exec) {
        if (reconcilePending) {
          reconcilePending = false
          try { options.onFirstUse() } catch (error) { /* 对账失败不能拦住工具调用 */ }
        }
        const actor = resolveActor(deps, exec && exec.agent)
        if (!isToolVisibleActor(actor)) {
          throw fail('NOT_PROJECT_SESSION', '当前会话不是项目会话（PM/任务会话）或项目尚未初始化；项目工具不可用。')
        }
        if (!Array.isArray(spec.actors) || !spec.actors.includes(actor.kind)) {
          throw fail('PERMISSION_DENIED', '工具 ' + spec.name + ' 仅 ' + spec.actors.join('/') + ' 可用；当前是 ' + actor.kind + '。')
        }
        const botDecision = botToolDecision(actor, spec.name)
        if (!botDecision.allowed) throw fail('PERMISSION_DENIED', botDecision.reason)
        return capToolOutput(await spec.execute(args || {}, exec, actor, deps, deps.ctx))
      },
    }
    // 官方 0.2.3-alpha.2 起 `register(tool, { when })` 的第二参已移除：可见性改由
    // registerToolVisibilityGuard 在执行前复核（见文件头「可见性模型」）。
    const dispose = ctx.tools.register(definition)
    registered.push({ name: spec.name, dispose: dispose })
  }
  // 可见性守门：when 的替代品。注册在 PM 边界之前，先按「这个会话能不能用这个工具」裁决。
  const visibilityDispose = registerToolVisibilityGuard(ctx, deps, specs)
  if (typeof visibilityDispose === 'function') {
    ctx.effect?.(() => () => visibilityDispose(), 'workbench: tool visibility guard')
  }
  // ADR-0004 §2.2：PM 越界工具的执行前守门（与工具注册同生命周期）。
  const guardDispose = registerPmBoundaryGuard(ctx, deps)
  if (typeof guardDispose === 'function') {
    ctx.effect?.(() => () => guardDispose(), 'workbench: pm boundary guard')
  }
  // 平台缺陷：QA 只读会话过宽 `git worktree remove` 事故的止血闸门。
  // G1 对所有项目会话的破坏性 git 命令留痕；G2 只对 QA/调研按「目标是否可静态确认 + 是否属于本会话」裁决。
  // 注册顺序在 PM 边界之后：PM 越界调用先被拒，不会重复写审计事件。
  const commandGuardDispose = registerCommandGuard(ctx, deps)
  if (typeof commandGuardDispose === 'function') {
    ctx.effect?.(() => () => commandGuardDispose(), 'workbench: destructive git command guard')
  }
  // T32：受限 worker 预置仍会被宿主注入 cua_run_code 等全局工具。用 DSH 0.3.0-rc.4 的
  // 每 Agent allow-list mask 隐藏未授权工具，并加单调 guard + 路径/租约复核兜底。
  // 在真实隔离宿主重新验证前，派单入口仍保留失败关闭（这里只安装防线，不代表 T32 已通过）。
  const restrictedSurface = registerRestrictedToolSurface(ctx, deps)
  if (restrictedSurface && typeof restrictedSurface.dispose === 'function') {
    ctx.effect?.(() => () => restrictedSurface.dispose(), 'workbench: restricted worker tool surface')
  }
  return registered
}
