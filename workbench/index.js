// Host entry for the project workbench bundle.
// Composition root only: all behavior lives in host/* modules owned by module leads.
//
// Service split (DSH plugin rule 「可选服务放 inject」): only the services every target profile
// (web / headless / CLI) actually mounts are hard-required. Everything else is acquired lazily:
// - 核心运行时：tools / systemPrompt / agents / sessions / subagents / skills
// - workspaceRegistry：GUI profile 有（用于 workspace→项目准入）；headless/CLI 没有时，
//   registry 退化为「目录里已有 .project 运行时的才准入」（仍拒绝任意路径）。
// - webServer + connection：只有 web profile 有；有则注册面板数据/SSE 通道（先 requestRejection 鉴权）。
// - actionCards：实验服务，未挂载时决策卡 kind 安全跳过（面板/PM 对话里仍可拍板）。
import { createBus } from './host/bus.js'
import * as store from './host/store.js'
import { createRegistry } from './host/registry.js'
import { registerSessionHooks } from './host/session-hooks.js'
import { registerPrompts } from './host/prompts.js'
import { registerTools, registerBotMemoryTools } from './host/tools/index.js'
import { registerBotMemoryPrompt } from './host/bot-memory-prompt.js'
import { registerControlHooks } from './host/control-hooks.js'
import { registerWakeHooks } from './host/wake-adapters.js'
import { registerHttp } from './host/http.js'
import { registerSkills } from './host/skills.js'
import { registerActionCards } from './host/cards.js'
import { createToolDeps } from './host/tools/index.js'
import { registerUnifiedDispatchHost, registerUnifiedHostProbe, executeUnifiedDispatch, buildPanelDispatchInput } from './host/unified-dispatch.js'
import { findPmMainSessionRow } from './host/bot-membership.js'
import { pmBotIdFor } from './host/bot-membership.js'

export const name = 'project-workbench'
export const inject = ['tools', 'systemPrompt', 'agents', 'sessions', 'subagents', 'skills']

export const TRUSTED_ACCEPTANCE_AUTHORITY_ENV = 'DSH_WORKBENCH_TRUST_ACCEPTANCE_AUTHORITY'

/**
 * ADR-0014：受保护验收权威的显式宿主 opt-in。
 * 只接受严格字符串 '1'；未设置、空串、'true'/'yes'/'0'、带空白等一律视为未启用（fail-closed）。
 */
export function trustedAcceptanceAuthorityOptIn(env = process.env) {
  return Boolean(env) && env[TRUSTED_ACCEPTANCE_AUTHORITY_ENV] === '1'
}

/**
 * 宿主组合根配置入口（由 apply 调用；测试也通过它覆盖真实组合路径）。
 * 未启用时完全不触碰 registry / 验收权威；启用时登记 registry 已打开和后续打开的每个 ProjectDb。
 * 日志只记录配置状态与数量，不记录任何密钥、keyId、签名或路径。
 */
export function configureTrustedAcceptanceAuthority(registry, options = {}) {
  const env = options.env === undefined ? process.env : options.env
  const logger = options.logger
  const enabled = trustedAcceptanceAuthorityOptIn(env)
  let registered = 0
  if (enabled) {
    if (!registry || typeof registry.enableTrustedAcceptanceAuthority !== 'function') {
      throw new Error('project-workbench: registry 不支持启用受信验收权威（需要 enableTrustedAcceptanceAuthority）')
    }
    const result = registry.enableTrustedAcceptanceAuthority()
    registered = Number(result && result.registered) || 0
  }
  const rawValue = env && typeof env === 'object' ? env[TRUSTED_ACCEPTANCE_AUTHORITY_ENV] : undefined
  const nonStrict = !enabled && rawValue !== undefined && rawValue !== ''
  const message = enabled
    ? 'project-workbench: trusted acceptance authority enabled (host opt-in ' + TRUSTED_ACCEPTANCE_AUTHORITY_ENV + '=1; already-open projects registered=' + registered + ')'
    : 'project-workbench: trusted acceptance authority disabled (fail-closed; ' + TRUSTED_ACCEPTANCE_AUTHORITY_ENV + ' must be exactly "1" on the host' + (nonStrict ? '; non-strict value ignored' : '') + ')'
  try {
    if (logger && typeof logger.info === 'function') logger.info(message)
    else if (logger && typeof logger.warn === 'function') logger.warn(message)
  } catch (error) { /* 日志失败不影响安全决策 */ }
  return { enabled, registered }
}

export function apply(ctx) {
  const bus = createBus()
  const registry = createRegistry(ctx)
  configureTrustedAcceptanceAuthority(registry, { logger: ctx.logger })
  // The runtime close is registered at the END of apply: cleanup is ordered, and tool/sessions
  // effects (notably restrictedWorker.dispose) must still be able to reconcile a live restricted
  // Agent while the project DB is open. Closing DBs first caused an unloaded worker to leave its
  // session active and its workspace lock held (P1 real-unload finding).
  // 返回值带一个 reconcile()：apply 这一刻 registry 多半还没就绪（见 session-hooks.js 的说明），
  // 真正的对账要在 workspaceRegistry 注入后补跑一次，否则重启清不掉 active 幽灵。
  const sessionHooks = registerSessionHooks(ctx, registry, bus)
  registerPrompts(ctx, registry, bus)
  registerSkills(ctx, registry)
  // 第三个触发点：第一次真的调用项目工具时补跑对账（见 register.js 的 onFirstUse 说明）。
  // 幂等且只跑一次；失败只记警告，不拦工具调用。
  registerTools(ctx, registry, bus, {
    onFirstUse: function () {
      if (typeof sessionHooks.reconcile === 'function') sessionHooks.reconcile()
    },
  })
  // I2：面板通过 HTTP 触发统一派单时，由宿主适配器从在任 PM 主会话取 live parent Agent。
  registerUnifiedDispatchHost(async function (db, body) {
    const pm = findPmMainSessionRow(db)
    if (!pm || !pm.dshSessionId) throw Object.assign(new Error('项目当前没有在任 PM 主会话可用于启动执行'), { code: 'NO_LIVE_PM' })
    let agents = ctx.agents
    try { if (!agents && typeof ctx.get === 'function') agents = ctx.get('agents') } catch (e) { agents = undefined }
    const agent = agents && typeof agents.get === 'function' ? agents.get(pm.dshSessionId) : undefined
    if (!agent) throw Object.assign(new Error('在任 PM 当前没有 live Agent；未写派单意图、未启动会话'), { code: 'PM_AGENT_UNAVAILABLE' })
    const root = db.root || (db.project() && db.project().root) || ''
    const actor = {
      kind: 'pm', db, root, cwd: root, dshSessionId: pm.dshSessionId, rootInfo: { root },
      botId: pmBotIdFor(db.projectId), botSessionRole: 'main', session: pm,
    }
    const input = buildPanelDispatchInput(body, body && body.requestKey)
    return executeUnifiedDispatch({
      ctx, deps: createToolDeps(ctx, registry, bus), actor, parentAgent: agent,
      input: Object.assign({}, input, { trustedAutomation: true, source: 'panel' }),
    })
  })

  // P1：异常派单的人工「重新核对宿主」只读探测：报告关联 DSH 会话当前是否有 live Agent；不重发、不改状态。
  registerUnifiedHostProbe(async function (db, request, session) {
    const dshSessionId = request.dshSessionId || (session && session.dshSessionId) || null
    if (!dshSessionId) return { state: 'unknown', reason: 'no-dsh-session-id', live: false, found: false, dshSessionId: null }
    let agents
    try { agents = ctx.agents || (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) } catch { agents = undefined }
    let liveAgent
    try {
      if (agents && typeof agents.get === 'function') liveAgent = agents.get(dshSessionId)
      if (!liveAgent && agents && typeof agents.list === 'function') {
        const list = agents.list() || []
        liveAgent = list.find((agent) => agent && agent.session && agent.session.id === dshSessionId)
      }
    } catch { liveAgent = undefined }
    if (liveAgent) {
      return { state: 'live', found: true, live: true, dshSessionId, agentStatus: liveAgent.status || null }
    }
    return { state: 'not-live', found: false, live: false, dshSessionId, note: '宿主当前没有该 DSH 会话的 live Agent；不能仅凭此断定从未启动，请结合关联会话与宿主记录人工确认' }
  })

  // ADR-0009 §9：Bot 记忆工具 + 常驻记忆 prompt 注入（独立于主工具清单/预算）。
  try { registerBotMemoryTools(ctx, registry, bus) } catch (error) {
    try { ctx.logger.warn('project-workbench: registerBotMemoryTools 失败：' + String((error && error.message) || error)) } catch (e) { /* logger 不可用 */ }
  }
  try { registerBotMemoryPrompt(ctx, registry, bus, store) } catch (error) {
    try { ctx.logger.warn('project-workbench: registerBotMemoryPrompt 失败：' + String((error && error.message) || error)) } catch (e) { /* logger 不可用 */ }
  }
  // ADR-0010 §8：频道唤醒 → 投递到 Bot 主会话（宿主 Agent；无活 Agent 时记失败原因不阻断聊天）。
  // T24：生产核对授权只认宿主已准入的本机所有者请求；HTTP 传输层注入 authenticatedOwner；
  // 缺失/直接伪造 body、非 owner、operator 不匹配都拒绝。测试/嵌入方可用自己的严格 authorizer 覆盖。
  const ownerReviewAuthorizer = (input) => Boolean(input && typeof input.operator === 'string' && input.operator.trim() !== ''
    && input.request && input.request.authenticatedOwner === true && input.request.requestedOperator === input.operator)
  try { registerWakeHooks(ctx, registry, { reviewAuthorizer: ownerReviewAuthorizer }) } catch (error) {
    try { ctx.logger.warn('project-workbench: registerWakeHooks 失败：' + String((error && error.message) || error)) } catch (e) { /* logger 不可用 */ }
  }
  // ADR-0009 §10/§12：对账器定时/事件触发（低频 + 关键写入后合并触发）。
  try { registerControlHooks(ctx, registry, {}) } catch (error) {
    try { ctx.logger.warn('project-workbench: registerControlHooks 失败：' + String((error && error.message) || error)) } catch (e) { /* logger 不可用 */ }
  }
  registerActionCards(ctx, registry, bus)

  const state = { panel: false, workspaceRegistry: false }
  if (typeof ctx.inject === 'function') {
    // 面板数据通道：web profile 才有 webServer/connection。
    ctx.inject(['webServer', 'connection'], function (webCtx) {
      try {
        registerHttp(webCtx, registry, bus)
        state.panel = true
      } catch (error) {
        try { ctx.logger.warn('project-workbench: 面板数据通道注册失败：' + String((error && error.message) || error)) } catch (logError) { /* logger 不可用 */ }
      }
    })
    // workspaceRegistry：GUI（web/desktop）profile 有；headless/CLI 里 registry 走 .project 回退。
    ctx.inject(['workspaceRegistry'], function (guiCtx) {
      state.workspaceRegistry = true
      try { guiCtx.logger?.debug?.('project-workbench: workspace registry available') } catch (logError) { /* logger 不可用 */ }
      // v6.5：这才是重启对账**真正生效**的地方 —— apply() 那一刻这个服务还没就绪，
      // 那时跑对账是静默空转（listProjects() 返回 []，一条会话都不处理，也不报错）。
      // 实测代价：lumio 真库里 5 条 qa 会话重启后原样留着，且全库没有一条 HOST_RESTART 记录。
      try {
        if (sessionHooks && typeof sessionHooks.reconcile === 'function') sessionHooks.reconcile()
      } catch (error) {
        try { ctx.logger.warn('project-workbench: 就绪后对账失败：' + String((error && error.message) || error)) } catch (logError) { /* logger 不可用 */ }
      }
    })
    ctx.effect(() => () => { state.panel = false }, 'workbench: panel channel lifecycle')
  }
  // Registered last so cleanup runs after earlier effects (including restricted-surface dispose,
  // whose returned Promise waits for live restricted Agents to leave the host registry).
  ctx.effect(() => () => { bus.close(); registry.closeAll() }, 'workbench: dispose runtime final')
  ctx.logger?.info?.('project-workbench: project runtime loaded')
}
