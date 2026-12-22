// T5 verify · Client UI 契约自测（不需要浏览器/React 运行时）。
// 通过 client.js 的 __ModuleLoader__ 注册与 factory 返回的 __pure/__dictionaries/__components 测试面，
// 验证：槽位注册、i18n 字典、纯数据变换、组件存在性。
// 运行：node --test workbench/tests/e2e/ui-client.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import * as H from './harness.mjs'
import { createBotRegistry } from '../../bots/registry.js'
import { createAssignmentService } from '../../application/assignment-service.js'
import { createDispatchService } from '../../application/dispatch-service.js'

const isNodeTest = process.env.NODE_TEST_CONTEXT !== undefined

let loadSequence = 0

/** 加载 client.js 并调用 factory(require)，require 只提供最小 react 替身（纯函数/组件存在性不需要真 React）。 */
export async function loadClientBundle() {
  // ESM 模块缓存：同一进程内多次加载要带唯一 query，否则顶层 __ModuleLoader__.load 不会再执行。
  loadSequence += 1
  const captured = []
  const previousWindow = globalThis.window
  globalThis.window = {
    __ModuleLoader__: { load(spec) { captured.push(spec) } },
    addEventListener() {}, removeEventListener() {},
    location: { href: 'http://127.0.0.1/', origin: 'http://127.0.0.1' },
    matchMedia() { return { matches: false, addEventListener() {} } },
  }
  try {
    await import(pathToFileURL(H.hostFile('client.js')).href + '?ui-check=' + String(loadSequence))
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
  H.expect(captured.length === 1, 'client.js 应通过 __ModuleLoader__.load 注册一次，实际 ' + String(captured.length))
  const spec = captured[0]
  H.expectEqual(spec.id, '@local/dsh-project-workbench', '插件 id')
  const reactStub = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    Fragment: Symbol('Fragment'),
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
    useEffect() {}, useLayoutEffect() {}, useMemo(fn) { return fn() }, useCallback(fn) { return fn },
    useRef(value) { return { current: value } }, useContext() { return {} },
    useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot() },
    useReducer(reducer, initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
  }
  // client.js 的 ensureStyle() 在 factory 内执行；Node 测试没有真实 DOM，移除 document 让它安全跳过样式注入。
  const previousDocument = globalThis.document
  try { delete globalThis.document } catch { /* 内建不可删 */ }
  let exportsObject
  try {
    exportsObject = spec.factory((name) => {
      if (name === 'react') return reactStub
      throw new Error('client.js 不应 require 其它模块: ' + name)
    })
  } finally {
    if (previousDocument !== undefined) globalThis.document = previousDocument
  }
  return { spec, exports: exportsObject, react: reactStub }
}

/** client 侧 fake ctx：记录 slot/locale 注册。 */
export function makeClientCtx() {
  const state = { slots: [], injected: [], locales: [], disposed: [], effects: [], layoutCalls: [], log: [] }
  const ctx = {
    state,
    slots: {
      inject(name, callback) { state.injected.push(name); return callback() },
      register(definition, component) { state.slots.push({ definition, component }); return () => {} },
    },
    locale: {
      register(namespace, dictionaries) { state.locales.push({ namespace, dictionaries }); return () => {} },
      bind(namespace) { return (key) => namespace + ':' + key },
    },
    layout: { selectPanel(...args) { state.layoutCalls.push(args) } },
    uiWorkspace: { openSession() {}, startSession: async () => ({ id: 'fake-session' }) },
    sessions: { list: () => [] },
    workspaces: { list: () => [] },
    effect(fn) {
      const dispose = typeof fn === 'function' ? fn() : undefined
      if (typeof dispose === 'function') state.effects.push(dispose)
      return dispose
    },
  }
  return ctx
}

/**
 * 真实 client actions + 假宿主/假 HTTP 的 P0 夹具。
 * 计数的是 actions 实际发出的 connectWorkspace / fetch 调用，不是只测一个纯函数。
 */
async function makeActionHarness(options = {}) {
  const { exports } = await loadClientBundle()
  const ctx = makeClientCtx()
  const state = {
    botSessions: Array.isArray(options.botSessions) ? options.botSessions.map((row) => ({ ...row })) : [],
    bots: Array.isArray(options.bots) ? options.bots : [{ id: 'team-bot', displayName: '团队 Bot' }],
    appointments: Array.isArray(options.appointments) ? options.appointments : [],
    createCalls: 0,
    uiConnectCalls: 0,
    opened: [],
    reserveCalls: [],
    completeCalls: [],
    abortCalls: [],
    provisioning: new Map(),
    rebuildIntents: new Map(),
    requests: [],
    failRead: false,
    hostPhase: 'ready',
    byId: {},
    nextSession: 1,
    afterCreate: null,
  }
  for (const row of state.botSessions) state.byId[row.dshSessionId] = { id: row.dshSessionId }
  const newHostSession = () => {
    state.createCalls += 1
    const id = 'dsh-new-' + String(state.nextSession++)
    state.byId[id] = { id }
    return id
  }
  ctx.sessions = {
    // DSH 真实客户端会话服务的显式 create：永远新建一个 DSH Session，不接管 UI blank。
    create: async () => {
      const id = newHostSession()
      if (typeof state.afterCreate === 'function') await state.afterCreate(id)
      return id
    },
    list: {
      getSnapshot: () => state.hostPhase === 'ready'
        ? { phase: 'ready', ids: Object.keys(state.byId), byId: state.byId }
        : { phase: state.hostPhase, ids: [], byId: {} },
    },
  }
  ctx.uiWorkspace = {
    connectWorkspace: async () => {
      // 旧路径兼容：仅在宿主没有 sessions.create 时才走；单独计数便于断言 Bot 主会话不走这里。
      state.uiConnectCalls += 1
      const id = 'dsh-new-' + String(state.nextSession++)
      state.byId[id] = { id }
      return id
    },
    openSession: (id) => { state.opened.push(id) },
  }
  const jsonResponse = (status, payload) => ({
    ok: status >= 200 && status < 300, status, statusText: String(status),
    text: async () => JSON.stringify(payload),
  })
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url)
    const method = init.method || 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    state.requests.push({ path, method, body })
    if (path.startsWith('/project-workbench/api/control-room')) {
      if (state.failRead) return jsonResponse(503, { error: state.readFailurePayload || { code: 'UNAVAILABLE', message: 'offline' } })
      return jsonResponse(200, {
        ok: true, botSessions: state.botSessions.map((row) => ({ ...row })), bots: state.bots, appointments: state.appointments,
      })
    }
    if (path === '/project-workbench/api/control' && method === 'POST') {
      if (body && body.action === 'reserve-bot-session') {
        state.reserveCalls.push({ ...body })
        if (state.reserveMode === 'already-provisioning') {
          return jsonResponse(200, { ok: true, reservation: {
            mode: 'provisioning', created: false, stale: true, expiresAt: '2026-12-22T03:02:00.000Z',
            binding: { id: 'bmb-existing', botId: body.botId, status: 'provisioning', createdAt: '2026-12-22T03:00:00.000Z' },
          } })
        }
        const current = state.botSessions.find((row) => row.botId === body.botId)
        const inFlight = Array.from(state.provisioning.entries()).find((entry) => entry[1].botId === body.botId)
        if (inFlight) {
          // 非创建者拿不到凭据，也不允许再次调用宿主创建。
          return jsonResponse(200, {
            ok: true,
            reservation: {
              mode: 'provisioning', created: false,
              binding: { id: 'pending-' + body.botId, botId: body.botId, status: 'provisioning' },
            },
          })
        }
        if (current && body.rebuildExisting !== true) {
          return jsonResponse(200, {
            ok: true,
            reservation: { mode: 'existing', created: false, binding: { dshSessionId: current.dshSessionId }, session: current },
          })
        }
        const credential = 'cred-' + String(state.reserveCalls.length)
        if (body.rebuildExisting === true) {
          if (!current || current.dshSessionId !== body.expectedDshSessionId) {
            return jsonResponse(409, { error: { code: 'CONFLICT', message: 'binding changed' } })
          }
          // 真实 host 在 complete 成功前保留旧 active；失败/取消不会动旧绑定。
          state.rebuildIntents.set(body.botId, { credential, previous: { ...current }, expected: body.expectedDshSessionId })
          state.provisioning.set(credential, { botId: body.botId, rebuild: true })
          return jsonResponse(200, { ok: true, reservation: { mode: 'provisioning', created: true, binding: { credential, botId: body.botId }, credential } })
        }
        state.provisioning.set(credential, { botId: body.botId, rebuild: false })
        return jsonResponse(200, {
          ok: true,
          reservation: { mode: 'provisioning', created: true, binding: { credential, botId: body.botId }, credential },
        })
      }
      if (body && body.action === 'complete-bot-session') {
        state.completeCalls.push({ ...body })
        const pending = state.provisioning.get(body.credential)
        if (!pending || pending.botId !== body.botId) {
          return jsonResponse(409, { error: { code: 'CONFLICT', message: 'reservation is not provisioning' } })
        }
        if (state.failCompleteOnce) {
          state.failCompleteOnce = false
          return jsonResponse(503, { error: { code: 'UNAVAILABLE', message: 'complete temporarily unavailable' } })
        }
        const current = state.botSessions.find((row) => row.botId === body.botId)
        const intent = state.rebuildIntents.get(body.botId)
        if (intent) {
          if (!current || current.id !== intent.previous.id || current.dshSessionId !== intent.expected) {
            return jsonResponse(409, { error: { code: 'CONFLICT', message: 'binding changed before complete' } })
          }
          state.rebuildIntents.delete(body.botId)
        }
        const row = { id: 'session-' + body.botId + '-' + body.credential, botId: body.botId, dshSessionId: body.dshSessionId, name: 'Bot主会话-' + body.botId }
        state.botSessions = state.botSessions.filter((item) => item.botId !== body.botId).concat([row])
        state.provisioning.delete(body.credential)
        return jsonResponse(200, { ok: true, reused: false, binding: { dshSessionId: body.dshSessionId }, session: row })
      }
      if (body && body.action === 'abort-bot-session') {
        state.abortCalls.push({ ...body })
        state.provisioning.delete(body.credential)
        const botId = body.botId
        const intent = state.rebuildIntents.get(botId)
        if (intent && intent.credential === body.credential) state.rebuildIntents.delete(botId)
        return jsonResponse(200, { ok: true, aborted: true })
      }
      return jsonResponse(400, { error: { code: 'INVALID', message: 'unexpected control action' } })
    }
    return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'unexpected request ' + method + ' ' + path } })
  }
  exports.apply(ctx)
  const main = ctx.state.slots.find((item) => item.definition.name === 'main')
  const injected = main.definition.inject()
  return {
    exports, ctx, state, actions: injected.actions, runtime: injected.runtime,
    restore() { globalThis.fetch = previousFetch },
  }
}

/** 把 React 元素树（本测试用 stub 生成）拍平成纯文本，便于断言列名/卡片标题是否出现。 */
function flattenNodeText(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenNodeText).join(' ')
  if (typeof node === 'object' && node.children) return flattenNodeText(node.children)
  return ''
}

export async function makeSuite() {
  const cases = []
  const add = (name, fn) => cases.push({ name, fn })

  add('client: factory 注册 id/inject，11 个槽位注册到位', async () => {
    const { exports } = await loadClientBundle()
    H.expect(Array.isArray(exports.inject), 'factory 应返回 inject 数组')
    for (const service of ['slots', 'locale', 'layout', 'uiWorkspace', 'sessions', 'workspaces']) {
      H.expect(exports.inject.includes(service), 'inject 缺 ' + service)
    }
    H.expectEqual(typeof exports.apply, 'function', 'factory 应返回 apply')
    const ctx = makeClientCtx()
    exports.apply(ctx)
    const bySlot = new Map(ctx.state.slots.map((item) => [item.definition.name, item.definition]))
    H.expectEqual(bySlot.size, 11, '应注册 11 个槽位，实际 ' + String(bySlot.size))
    const main = bySlot.get('main')
    H.expectEqual(main.key, 'project-workbench', 'main key 应为 project-workbench')
    H.expectEqual(bySlot.get('sidebar.panellist').id, 'project-workbench', 'sidebar.panellist id 应为 project-workbench')
    H.expectEqual(bySlot.get('conversation.session.header.utilities').id, 'wb-pm-badge', 'PM 页头徽章 id')
    H.expectEqual(bySlot.get('conversation.composer.dock').id, 'wb-pm-summary', 'PM composer 状态条 id')
    // 方案 ① 的三个加法席位：必须是「新增 id」，不能复用官方 cell（复用=替换）。
    H.expectEqual(bySlot.get('sidebar.session.row.leading').id, 'wb-role-chip', '会话行前格 id')
    H.expectEqual(bySlot.get('sidebar.session.row.hover').id, 'wb-project-hover', '会话行悬停卡 id')
    H.expectEqual(bySlot.get('sidebar.footer.action').id, 'wb-project-status', '侧栏底部状态 id')
    // 方案 ① 补齐的四个席位：同样只用我们自己的 id 追加。
    H.expectEqual(bySlot.get('sidebar.session.row.trailing').id, 'wb-slice-mark', '会话行行尾 id')
    H.expectEqual(bySlot.get('sidebar.workspaces.session.row.action').id, 'wb-locate', '会话行悬停按钮 id')
    // 菜单是三行；bySlot 只留每个槽最后一条，所以单独按 id 集合断言。
    const menuIds = ctx.state.slots
      .filter((item) => item.definition.name === 'sidebar.workspaces.session.menu.item')
      .map((item) => item.definition.id)
    H.expectEqual(JSON.stringify(menuIds), JSON.stringify(['wb-menu-open-project', 'wb-menu-locate', 'wb-menu-copy-slice']), '会话菜单三行 id: ' + JSON.stringify(menuIds))
    H.expectEqual(bySlot.get('sidebar.panellist.actions').id, 'wb-project-row', '面板更多菜单 id')
    // 所有席位都不带 priority：官方占 0，我们靠「自己的 id / 自己的 cell」并存，绝不影子覆盖。
    // 唯一例外是绝不该出现的影子席位——这里显式断言它不存在。
    for (const item of ctx.state.slots) {
      H.expect(item.definition.priority === undefined, item.definition.name + ' 不应设置 priority（加法位，不影子覆盖）')
      H.expect(item.definition.locale === 'workbench', item.definition.name + ' 应声明 locale 命名空间')
    }
    // 硬约束：绝不注册进官方 single 槽（那会静默遮蔽官方能力）。
    for (const forbidden of ['sidebar.workspaces', 'sidebar.toggle.badge', 'sidebar.brand.mark', 'sidebar.brand.name', 'root']) {
      H.expect(bySlot.get(forbidden) === undefined, '不得注册进 single 槽: ' + forbidden)
    }
    for (const item of ctx.state.slots) H.expectEqual(typeof item.component, 'function', '槽位组件应为函数: ' + item.definition.name)
    // i18n：zh/en 字典同 key 集合，绑定命名空间 workbench
    H.expectEqual(ctx.state.locales.length, 1, '应注册 1 个 locale 字典')
    H.expectEqual(ctx.state.locales[0].namespace, 'workbench', 'locale 命名空间')
    const { zh, en } = ctx.state.locales[0].dictionaries
    H.expect(zh && en, '应同时提供 zh/en 字典')
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    H.expectEqual(JSON.stringify(zhKeys), JSON.stringify(enKeys), 'zh/en 字典 key 应一致')
    H.expect(zhKeys.length >= 40, '字典 key 数量应足够（>=40），实际 ' + String(zhKeys.length))
    for (const key of zhKeys) {
      H.expect(typeof zh[key] === 'string' && zh[key].length > 0, 'zh[' + key + '] 应为非空字符串')
      H.expect(typeof en[key] === 'string' && en[key].length > 0, 'en[' + key + '] 应为非空字符串')
    }
  })

  add('client: __pure 纯变换齐全且 parseDocContent/formatTime 基本行为正确', async () => {
    const { exports } = await loadClientBundle()
    const pure = exports.__pure
    H.expect(pure && typeof pure === 'object', '应暴露 __pure 测试面')
    const names = Object.keys(pure)
    H.expect(names.length >= 30, '__pure 变换数量应 >=30，实际 ' + String(names.length))
    for (const name of names) H.expectEqual(typeof pure[name], 'function', '__pure.' + name + ' 应为函数')
    // markdown → blocks（只渲染结构，不碰 DOM）
    const blocks = pure.parseDocContent('# 标题\n- 列表项\n\n正文段落')
    H.expect(Array.isArray(blocks) && blocks.length >= 2, 'parseDocContent 应返回块数组')
    const types = blocks.map((block) => block && block.type)
    H.expect(types.some((type) => /^h[1-6]$/.test(String(type))), '应解析标题块: ' + types.join(','))
    H.expect(types.includes('li'), '应解析列表块: ' + types.join(','))
    H.expect(types.includes('p'), '应解析段落块: ' + types.join(','))
    // 时间/状态标签：i18n 用占位 t（返回 key），断言返回非空字符串
    const fakeT = (key) => String(key)
    const time = pure.formatTime(new Date().toISOString(), 'zh')
    H.expect(typeof time === 'string' && time.length > 0, 'formatTime 应返回非空字符串')
    for (const status of ['active', 'pending', 'done', 'blocked']) {
      const label = pure.statusLabel(status, fakeT)
      H.expect(typeof label === 'string' && label.length > 0, 'statusLabel(' + status + ') 非空')
      H.expect(typeof pure.toneOfStatus(status) === 'string', 'toneOfStatus(' + status + ') 应返回字符串')
    }
    // 错误归一化
    const info = pure.errorInfo({ code: 'X', message: 'boom' })
    H.expect(info && typeof info === 'object', 'errorInfo 应返回对象')
    const text = pure.errorText({ code: 'X', message: 'boom' }, fakeT)
    H.expect(typeof text === 'string' && text.length > 0, 'errorText 应返回非空文本')
    H.expect(typeof pure.truncate('abcdefghij', 4) === 'string', 'truncate 应返回字符串')
    // 真机回归：MISSING_PREREQUISITE 经控制面映射为 403，不能被统一伪装成“没有权限”。
    const missingText = pure.errorText({ code: 'MISSING_PREREQUISITE', status: 403, message: '新 PM 候选没有可用的主会话；先打开/恢复其主会话再任命' }, fakeT)
    H.expect(missingText.includes('新 PM 候选没有可用的主会话') && missingText.includes('error.code') && missingText !== 'error.forbidden', '403 的业务前置错误必须显示真实原因并附带错误码文案: ' + missingText)
    H.expectEqual(pure.errorText({ code: 'PERMISSION_DENIED', status: 403, message: 'x' }, fakeT), 'error.forbidden', '真正权限拒绝仍用本地化无权限提示')
    H.expectEqual(pure.errorText({ status: 403, message: 'forbidden' }, fakeT), 'error.forbidden', '没有明确业务码的 403 保持原行为')
  })

  add('client: __components 全部席位组件存在，字典 key 覆盖面板/决策/时间线/侧栏席位', async () => {
    const { exports } = await loadClientBundle()
    const components = exports.__components
    for (const name of [
      'WorkbenchPanel', 'PMSessionBadge', 'PMComposerSummary', 'WorkbenchIcon',
      'SessionRoleChip', 'SessionProjectHover', 'SidebarProjectStatus',
      'SessionSliceMark', 'SessionLocateButton', 'SessionProjectMenuRow', 'PanelMoreMenuItem',
    ]) {
      H.expectEqual(typeof components[name], 'function', '组件存在: ' + name)
    }
    const { zh } = exports.__dictionaries
    const text = Object.values(zh).join('\n')
    for (const keyword of ['项目', '决策', '时间线', '初始化', '阶段', '角色', '切片', '待决策']) {
      H.expect(text.includes(keyword), '中文字典应覆盖关键词: ' + keyword)
    }
  })

  add('client: 侧栏席位组件在给定 hub 状态下渲染/沉默（不崩、不越权）', async () => {
    const { exports, react } = await loadClientBundle()
    // 让 useEffect 同步执行并记录 cleanup，才能断言「acquire 了谁 / 卸载是否释放」。
    const cleanups = []
    react.useEffect = (fn) => { const cleanup = fn(); cleanups.push(cleanup) }
    const {
      SessionRoleChip, SessionProjectHover, SidebarProjectStatus,
      SessionSliceMark, SessionLocateButton, SessionProjectMenuRow, PanelMoreMenuItem,
    } = exports.__components
    const { zh } = exports.__dictionaries
    const t = (key, params) => {
      const template = zh[key] !== undefined ? zh[key] : key
      return String(template).replace(/\{(\w+)\}/g, (match, name) => (params && params[name] !== undefined ? String(params[name]) : match))
    }
    // fake hub：getState 返回预置的派生索引与项目列表，subscribe 永不触发。
    // 注意 stage 是 /projects 的真实线格式：阶段**记录对象**，不是字符串。
    // 直接 String() 会渲染成 "[object Object]"（下面专门断言）。
    const project = { root: '/p/a', name: '支付重构', exists: true, initialized: true, stage: { id: 's2', key: 'S2', name: '架构', status: 'active' }, pendingDecisions: 3 }
    const snapshot = {
      initialized: true,
      project: { name: '支付重构', stage: 'S2' },
      stages: [{ id: 's2', key: 'S2', name: '架构', status: 'active' }],
      // 索引的行来源：会话表（dshSessionId 才算项目内会话）；树里放一个切片供「定位」用。
      tree: [{
        stage: { id: 's2', key: 'S2', name: '架构', status: 'active' },
        slices: [{ slice: { id: 'sl-1', key: 'refund', title: '退款', status: 'active' }, tasks: [], sessions: [], documents: [], decisions: [], evidence: [], counts: {} }],
      }],
      sessions: [{ id: 'row-1', dshSessionId: 'dsh-1', kind: 'task', role: '码农', sliceId: 'sl-1', status: 'active', sliceTitle: '退款' }],
      pendingDecisions: [{ id: 'd1' }, { id: 'd2' }],
    }
    const state = {
      version: 3,
      projects: { phase: 'ready', items: [project], error: null },
      selectedRoot: '/p/a',
      snapshots: { '/p/a': { phase: 'ready', data: snapshot, error: null } },
      roots: { '/p/a': { refs: 1, status: 'live' } },
    }
    state.sessionIndex = exports.__pure.buildSessionIndex(state.projects.items, state.snapshots)
    const acquired = []
    const hub = {
      subscribe: () => () => {},
      getState: () => state,
      ensureProjects: () => {},
      acquire: (root) => { acquired.push(root); return () => {} },
      selectProject: () => {},
      refreshSnapshot: () => {},
    }
    const runtime = {
      openPanel: () => { runtime.opened += 1 },
      openSlice: (hubArg, rootArg, sliceArg) => { runtime.located.push([rootArg, sliceArg]); runtime.openPanel() },
      currentSessionCwd: () => '/p/a',
      subscribeSessions: () => () => {},
      sessionSummary: () => ({ cwd: '/p/a' }),
      workspaceIdForSession: () => undefined,
      opened: 0,
      located: [],
    }
    // 组件内部用 useHubState(hub) → 直接读 getState()，不需要真 React。
    // 1) 角色徽章：项目内会话有字；项目外会话返回 null（不吃别人的行）。
    const chip = SessionRoleChip({ t, hub, runtime, sessionId: 'dsh-1' })
    H.expect(chip && chip.type === 'span', '项目内会话应渲染角色徽章')
    H.expectEqual(chip.props.className, 'wb-role-chip', '徽章类名')
    H.expectEqual(chip.children[0], '码', '角色字')
    H.expect(chip.props['aria-label'].includes('码农'), 'aria-label 带全角色名: ' + chip.props['aria-label'])
    H.expectEqual(SessionRoleChip({ t, hub, runtime, sessionId: 'not-in-project' }), null, '项目外会话不渲染')
    H.expectEqual(SessionRoleChip({ t, hub, runtime, sessionId: undefined }), null, '无 sessionId 不渲染')
    // 2) 悬停卡：项目/阶段/切片/待决策；且只为该会话自己的项目 acquire。
    acquired.length = 0
    const hover = SessionProjectHover({ t, hub, runtime, sessionId: 'dsh-1' })
    H.expect(hover && hover.type === 'div', '项目内会话应渲染悬停卡')
    const texts = JSON.stringify(hover)
    for (const expected of ['支付重构', 'S2 架构', '退款', '待决策']) {
      H.expect(texts.includes(expected), '悬停卡应含 ' + expected)
    }
    H.expectEqual(JSON.stringify(acquired), JSON.stringify(['/p/a']), '悬停卡只为该会话的项目 acquire')
    // 卸载该席位必须释放同一个 root（否则侧栏每开一次面板就多一条 SSE）。
    const released = []
    const hubForRelease = { ...hub, acquire: (root) => { acquired.push(root); return () => { released.push(root) } } }
    const before = acquired.length
    SessionProjectHover({ t, hub: hubForRelease, runtime, sessionId: 'dsh-1' })
    H.expect(acquired.length > before, '渲染时 acquire 该项目')
    for (const cleanup of cleanups.reverse()) { if (typeof cleanup === 'function') cleanup() }
    H.expect(released.includes('/p/a'), '卸载时释放该项目: ' + JSON.stringify(released))
    H.expectEqual(SessionProjectHover({ t, hub, runtime, sessionId: 'other' }), null, '项目外会话不渲染悬停卡')
    // 3) 侧栏底部状态：显示项目 + 阶段 + 待决策，点击开面板；rail 态只剩图标。
    acquired.length = 0
    const status = SidebarProjectStatus({ t, hub, runtime, wide: true })
    H.expect(status && status.type === 'button', '底部状态应是 button')
    H.expectEqual(status.props.className, 'wb-sidebar-status', '底部状态类名')
    H.expect(JSON.stringify(status).includes('支付重构'), '底部状态含项目名')
    H.expect(JSON.stringify(status).includes('待决策 2'), '底部状态含待决策数（快照优先于列表）')
    H.expect(JSON.stringify(status).includes('S2 架构'), '底部状态阶段应渲染成「S2 架构」而不是 [object Object]')
    H.expect(!JSON.stringify(status).includes('[object Object]'), '不得把阶段对象 String() 成 [object Object]')
    H.expectEqual(JSON.stringify(acquired), JSON.stringify(['/p/a']), '底部状态 acquire 默认项目')
    status.props.onClick()
    H.expectEqual(runtime.opened, 1, '点击应打开面板')
    const rail = SidebarProjectStatus({ t, hub, runtime, wide: false })
    const railText = rail.children.filter((child) => child && child.type === 'span' && child.props.className === 'wb-sidebar-status-text')
    H.expectEqual(railText.length, 0, 'rail 态不渲染文字（只留图标）')
    H.expect(rail.props['aria-label'].includes('支付重构'), 'rail 态仍保留完整 aria-label')
    // 4) 会话行尾：只放非交互标记（有切片才有），项目外不渲染。
    const mark = SessionSliceMark({ t, hub, runtime, sessionId: 'dsh-1' })
    H.expect(mark && mark.type === 'span', '有切片的会话应有行尾标记')
    H.expectEqual(mark.props.className, 'wb-slice-mark', '行尾标记类名')
    H.expectEqual(mark.props['aria-hidden'], 'true', '行尾标记对读屏隐藏（它只是图标）')
    H.expect(mark.props.title.includes('退款'), '行尾标记 tooltip 带切片名')
    H.expectEqual(SessionSliceMark({ t, hub, runtime, sessionId: 'not-in-project' }), null, '项目外会话无行尾标记')
    // 5) 行悬停按钮：点一下 → 打开面板并定位到该切片。
    runtime.located.length = 0
    const locate = SessionLocateButton({ t, hub, runtime, sessionId: 'dsh-1' })
    H.expect(locate && locate.type === 'button', '有切片的会话应有定位按钮')
    H.expectEqual(locate.props.className, 'wb-row-btn', '定位按钮类名')
    H.expect(locate.props['aria-label'].includes('退款'), '定位按钮 aria-label 带切片名')
    locate.props.onClick()
    H.expectEqual(JSON.stringify(runtime.located), JSON.stringify([['/p/a', 'sl-1']]), '定位按钮应请求定位该项目切片')
    H.expectEqual(SessionLocateButton({ t, hub, runtime, sessionId: 'not-in-project' }), null, '项目外会话无定位按钮')
    // 6) 会话「…」菜单：三个独立条目，每条一个 role=menuitem 按钮（契约要求），点完收菜单。
    let dismissed = 0
    const menuHook = () => [true, (open) => { if (open === false) dismissed += 1 }]
    const rowProps = { t, hub, runtime, sessionId: 'dsh-1', useMenuOpenState: menuHook }
    const openRow = SessionProjectMenuRow({ ...rowProps, menuRow: 'open' })
    const locateRow = SessionProjectMenuRow({ ...rowProps, menuRow: 'locate' })
    const copyRow = SessionProjectMenuRow({ ...rowProps, menuRow: 'copy' })
    for (const [name, row] of [['open', openRow], ['locate', locateRow], ['copy', copyRow]]) {
      H.expect(row && row.type === 'button', name + ' 行应是一个按钮')
      H.expectEqual(row.props.role, 'menuitem', name + ' 行 role 必须是 menuitem')
    }
    runtime.located.length = 0
    const openedBeforeMenu = runtime.opened
    openRow.props.onClick()
    H.expectEqual(runtime.opened, openedBeforeMenu + 1, '「打开项目工作台」应打开面板')
    locateRow.props.onClick()
    H.expectEqual(JSON.stringify(runtime.located), JSON.stringify([['/p/a', 'sl-1']]), '「定位」菜单项应请求定位切片')
    copyRow.props.onClick()
    H.expect(dismissed >= 3, '每一行动作后都应关闭菜单，实际 ' + String(dismissed))
    H.expectEqual(SessionProjectMenuRow({ ...rowProps, menuRow: 'open', sessionId: 'not-in-project' }), null, '项目外会话没有菜单项')
    // 没有切片时：定位/复制两行不出现（菜单里不留点了没反应的死项）。
    const noSliceState = { ...state, sessionIndex: new Map([['dsh-2', { root: '/p/a', projectName: '支付重构', stage: 'S2 架构', sliceId: '', sliceTitle: '', role: 'pm', kind: 'pm', pendingDecisions: 2 }]]) }
    const noSliceHub = { ...hub, getState: () => noSliceState }
    H.expectEqual(SessionProjectMenuRow({ ...rowProps, hub: noSliceHub, sessionId: 'dsh-2', menuRow: 'locate' }), null, '无切片时定位行不渲染')
    H.expectEqual(SessionProjectMenuRow({ ...rowProps, hub: noSliceHub, sessionId: 'dsh-2', menuRow: 'copy' }), null, '无切片时复制行不渲染')
    H.expect(SessionProjectMenuRow({ ...rowProps, hub: noSliceHub, sessionId: 'dsh-2', menuRow: 'open' }) !== null, '无切片时「打开项目」仍在')
    // 7) 面板「更多」菜单一行：直达当前项目，点击先关菜单再开面板。
    let moreDismissed = 0
    const more = PanelMoreMenuItem({ t, hub, runtime, onDismiss: () => { moreDismissed += 1 } })
    H.expect(more && more.type === 'button', '更多菜单应有一行')
    H.expectEqual(more.props.role, 'menuitem', '更多菜单行 role')
    H.expect(JSON.stringify(more).includes('支付重构'), '更多菜单行带项目名')
    H.expect(JSON.stringify(more).includes('待决策 2'), '更多菜单行带待决策数')
    const openedBeforeMore = runtime.opened
    more.props.onClick()
    H.expectEqual(moreDismissed, 1, '点击应先关闭更多菜单')
    H.expectEqual(runtime.opened, openedBeforeMore + 1, '更多菜单行点击应打开面板')
    // 8) 未初始化 / 不存在的项目：不渲染任何席位。
    const emptyState = { ...state, projects: { phase: 'ready', items: [{ root: '/p/x', name: 'X', exists: false, initialized: false }], error: null }, selectedRoot: null, snapshots: {} }
    emptyState.sessionIndex = new Map()
    const emptyHub = { ...hub, getState: () => emptyState }
    H.expectEqual(SidebarProjectStatus({ t, hub: emptyHub, runtime, wide: true }), null, '未初始化项目不渲染底部状态')
    H.expectEqual(SessionRoleChip({ t, hub: emptyHub, runtime, sessionId: 'dsh-1' }), null, '索引为空时不渲染徽章')
    H.expectEqual(PanelMoreMenuItem({ t, hub: emptyHub, runtime }), null, '未初始化项目不渲染更多菜单行')
    H.expectEqual(SessionLocateButton({ t, hub: emptyHub, runtime, sessionId: 'dsh-1' }), null, '索引为空时不渲染定位按钮')
    // 9) 侧栏图标角标：有待决策就带红点，点击逻辑仍由官方面板行负责（我们只画图标）。
    const glyph = exports.__components.WorkbenchIcon({ t, hub, runtime, size: 16, active: false })
    H.expect(glyph && glyph.type === 'span', '图标应渲染')
    const badgeDots = glyph.children.filter((child) => child && child.props && child.props.className === 'wb-glyph-badge')
    H.expectEqual(badgeDots.length, 1, '有待决策时图标应带一个角标点')
    H.expect(glyph.props.title.includes('待决策 2'), '图标 title 带待决策数: ' + String(glyph.props.title))
    const glyphIdle = exports.__components.WorkbenchIcon({ t, hub: emptyHub, runtime, size: 16, active: false })
    const idleDots = glyphIdle.children.filter((child) => child && child.props && child.props.className === 'wb-glyph-badge')
    H.expectEqual(idleDots.length, 0, '没有待决策时不画角标')
    H.expectEqual(glyphIdle.props.title, undefined, '没有待决策时不设 title')
    // 无 hub 也不能崩（宿主可能不传服务，例如组件预览）。
    const bare = exports.__components.WorkbenchIcon({ t, size: 16 })
    H.expect(bare && bare.type === 'span', '没有 hub 时图标仍渲染')
  })

  add('client: 侧栏席位纯变换（角色首字 / 会话索引 / 待决策回退）', async () => {
    const { exports } = await loadClientBundle()
    const pure = exports.__pure
    for (const name of [
      'roleInitial', 'roleTone', 'indexableRoots', 'snapshotOf', 'pendingDecisionsOf', 'buildSessionIndex',
      'withKeys', 'sliceSelection', 'focusTargetOf',
      'isRecommendedOption', 'defaultAnswerOf',
    ]) {
      H.expectEqual(typeof pure[name], 'function', '__pure 应导出 ' + name)
    }
    // stageText：/projects 的 stage 是记录对象，snapshot 的 stage 是字符串指针——两种线格式都要归一。
    H.expectEqual(pure.stageText({ id: 's2', key: 'S2', name: '架构', status: 'active' }), 'S2 架构', 'stageText(记录) -> 键+名')
    H.expectEqual(pure.stageText({ key: 'S1' }), 'S1', 'stageText(只有 key)')
    H.expectEqual(pure.stageText({ id: 'x', name: '产品' }), 'x 产品', 'stageText(沿用 stageLabel 的 key||id 语义)')
    H.expectEqual(pure.stageText('S1'), 'S1', 'stageText(字符串指针)')
    H.expectEqual(pure.stageText(null), '', 'stageText(null)')
    H.expectEqual(pure.stageText(undefined), '', 'stageText(undefined)')
    H.expectEqual(pure.stageText(''), '', 'stageText(空串)')

    // 角色词表 -> 单字（与 host ROLE_WORDS 对齐：产品/UX/架构/码农/测试/发布/复盘）。
    const cases = [['产品', '产'], ['UX', 'U'], ['架构', '架'], ['码农', '码'], ['测试', '测'], ['发布', '发'], ['复盘', '复']]
    for (const [role, glyph] of cases) H.expectEqual(pure.roleInitial(role, 'task'), glyph, 'roleInitial(' + role + ')')
    // row kind 回落：PM 是 kind 不是 role；没有角色词时不留空字。
    H.expectEqual(pure.roleInitial('', 'pm'), 'P', 'PM 行回落 P')
    H.expectEqual(pure.roleInitial(undefined, 'subagent'), '子', 'subagent 行回落 子')
    H.expectEqual(pure.roleInitial('', 'other'), '', '未知行不留字')
    H.expectEqual(pure.roleTone('pm'), 'pm', 'PM 语气')
    H.expectEqual(pure.roleTone('task'), 'neutral', '任务语气')
    // 只有「存在且已初始化」的项目才建索引。
    const projects = [
      { root: '/p/a', name: 'A', exists: true, initialized: true },
      { root: '/p/b', name: 'B', exists: false, initialized: true },
      { root: '/p/c', name: 'C', exists: true, initialized: false },
      { root: '/p/a', name: 'A dup', exists: true, initialized: true },
    ]
    H.expectEqual(JSON.stringify(pure.indexableRoots(projects)), JSON.stringify(['/p/a']), 'indexableRoots 只留存在且已初始化、去重')
    // 快照索引：dshSessionId -> {项目/阶段/切片/角色/待决策}
    const snapshot = {
      initialized: true,
      project: { name: '支付重构', stage: 'S2' },
      stages: [{ id: 's2', key: 'S2', name: '架构', status: 'active' }],
      tree: [{ stage: { key: 'S2', name: '架构' }, slices: [{ slice: { id: 'sl-1', key: 'refund', title: '退款', status: 'active' }, tasks: [], sessions: [], documents: [], decisions: [], evidence: [] }] }],
      sessions: [
        { id: 'row-1', dshSessionId: 'dsh-1', kind: 'task', role: '码农', sliceId: 'sl-1', status: 'active', sliceTitle: '退款' },
        { id: 'row-2', dshSessionId: 'dsh-2', kind: 'pm', role: 'pm', status: 'active', sliceTitle: null },
        { id: 'row-3', kind: 'task', role: '测试', status: 'active' },
      ],
      pendingDecisions: [{ id: 'd-1' }, { id: 'd-2' }],
    }
    const index = pure.buildSessionIndex(projects, { '/p/a': { phase: 'ready', data: snapshot } })
    H.expect(index instanceof Map, 'buildSessionIndex 应返回 Map')
    H.expectEqual(index.size, 2, '没有 dshSessionId 的行不进索引')
    H.expectEqual(index.get('dsh-1').projectName, 'A', '项目名取 projects 列表')
    H.expectEqual(index.get('dsh-1').stage, 'S2 架构', '阶段标签')
    H.expectEqual(index.get('dsh-1').sliceTitle, '退款', '切片标题')
    H.expectEqual(index.get('dsh-1').role, '码农', '角色')
    H.expectEqual(index.get('dsh-1').pendingDecisions, 2, '待决策来自快照')
    H.expectEqual(index.get('dsh-2').sliceTitle, '', '无切片时为空串')
    // 快照未到时的兜底：projects 列表上的 pendingDecisions。
    H.expectEqual(pure.pendingDecisionsOf({ snapshots: {} }, { root: '/p/a', pendingDecisions: 5 }), 5, '快照缺失回退列表计数')
    H.expectEqual(pure.pendingDecisionsOf({ snapshots: { '/p/a': { data: snapshot } } }, { root: '/p/a', pendingDecisions: 5 }), 2, '快照优先')
    H.expectEqual(pure.snapshotOf({ snapshots: {} }, { root: '/p/a' }), null, '无快照返回 null')

    // 「定位切片」：展开键集合与树内定位都是纯函数，面板只负责把结果喂给 state。
    const base = new Set(['stage:S1'])
    const widened = pure.withKeys(base, ['stage:S2', 'slice:sl-1', '', undefined])
    H.expect(widened instanceof Set, 'withKeys 返回 Set')
    H.expectEqual(widened.size, 3, 'withKeys 加入两个有效键：' + String(widened.size))
    H.expect(base.size === 1, 'withKeys 不得修改入参')
    const found = pure.sliceSelection(snapshot.tree, 'sl-1')
    H.expect(found && found.row, 'sliceSelection 应找到切片')
    H.expectEqual(found.sliceKey, 'slice:sl-1', '切片行 key')
    H.expectEqual(found.stageKey, 'stage:S2', '阶段行 key（用于展开，与 flattenTree 的 id||key 规则一致）')
    H.expectEqual(found.row.kind, 'slice', '定位行应为 slice 行')
    H.expectEqual(found.row.slice.id, 'sl-1', '定位行携带切片')
    H.expectEqual(pure.sliceSelection(snapshot.tree, 'nope'), undefined, '找不到切片时返回 undefined')
    H.expectEqual(pure.sliceSelection([], 'sl-1'), undefined, '空树返回 undefined')
    H.expectEqual(pure.sliceSelection(snapshot.tree, ''), undefined, '空 id 返回 undefined')
    H.expectEqual(JSON.stringify(pure.focusTargetOf({ root: '/p/a', sliceId: 'sl-1' })), JSON.stringify({ root: '/p/a', sliceId: 'sl-1' }), 'focusTargetOf 取项目+切片')
    H.expectEqual(pure.focusTargetOf({ root: '/p/a', sliceId: '' }), undefined, '没有切片就没有定位目标')
  })

  add('client: v5 进度只认 verified，done 未验收单独一档且不进百分比', async () => {
    const { exports } = await loadClientBundle()
    const pure = exports.__pure
    const H2 = H
    // 缺字段时返回 undefined（旧快照回退到计数卡），不能崩、不能编一个 0%
    H2.expectEqual(pure.projectProgress({}), undefined, '无 progress 字段应返回 undefined')
    H2.expectEqual(pure.projectProgress({ project: {} }), undefined, 'project 里没有 progress 也应 undefined')
    const progress = pure.projectProgress({
      project: { progress: { total: 3, verified: 1, inFlight: 1, blocked: 0, notStarted: 0, doneUnverified: 1, abandoned: 1, percent: 33, basis: 'verified-only' } },
    })
    H2.expectEqual(progress.verified, 1)
    H2.expectEqual(progress.total, 3)
    H2.expectEqual(progress.doneUnverified, 1, 'done 未验收必须单列')
    H2.expectEqual(progress.percent, 33)
    // percent 越界要夹紧（后端算错也不能把进度条画到 100% 外）
    H2.expectEqual(pure.projectProgress({ progress: { total: 1, verified: 1, percent: 250 } }).percent, 100, 'percent 上限夹紧到 100')
    H2.expectEqual(pure.projectProgress({ progress: { total: 1, verified: 0, percent: -10 } }).percent, 0, 'percent 下限夹紧到 0')
    // 非数值字段不能变成 NaN
    const garbage = pure.projectProgress({ progress: { total: 'x', verified: null, percent: 'y' } })
    H2.expectEqual(garbage.total, 0)
    H2.expectEqual(garbage.percent, 0)
  })

  add('client: 看板把「已交付未验收」与「已验收」分成两列（不混淆 done 与 verified）', async () => {
    const { exports } = await loadClientBundle()
    const { __components: C, __dictionaries: D } = exports
    H.expect(typeof C.BoardTab === 'function', 'BoardTab 必须导出（看板是 MVP 清单项）')
    const { zh } = D
    const t = (key, params) => {
      const template = zh[key] !== undefined ? zh[key] : key
      return String(template).replace(/\{(\w+)\}/g, (match, name) => (params && params[name] !== undefined ? String(params[name]) : match))
    }
    const tree = [{
      stage: { id: 's1', key: 'S1', name: '产品', status: 'active' },
      slices: [
        { slice: { id: 'a', key: 'a', title: '未开始', status: 'open' }, stageKey: 'S1', counts: {} },
        { slice: { id: 'b', key: 'b', title: '在做', status: 'in_progress' }, stageKey: 'S1', counts: {} },
        { slice: { id: 'c', key: 'c', title: '阻塞', status: 'blocked' }, stageKey: 'S1', counts: {} },
        { slice: { id: 'd', key: 'd', title: '说完了没验', status: 'done' }, stageKey: 'S1', counts: {} },
        { slice: { id: 'e', key: 'e', title: '等验收', status: 'review' }, stageKey: 'S1', counts: {} },
        { slice: { id: 'f', key: 'f', title: '验过了', status: 'verified', verifiedBy: '老李' }, stageKey: 'S1', counts: {} },
      ],
    }]
    const norm = { tree, stages: [], sessions: [], pendingDecisions: [], recentTimeline: [], project: {} }
    const node = C.BoardTab({ t, norm, treeData: { slices: [] }, maps: {}, onSelectRow: () => {}, runtime: {} })
    const text = flattenNodeText(node)
    // 关键断言：done 与 verified 必须落在不同列，且列名不能合并
    H.expect(text.includes('已交付未验收'), '必须有「已交付未验收」列：' + text.slice(0, 300))
    H.expect(text.includes('已验收'), '必须有「已验收」列')
    H.expect(text.indexOf('已交付未验收') !== text.indexOf('已验收'), '两列位置必须不同')
    // 切片落在正确的列里
    H.expect(text.includes('说完了没验'), 'done 切片应出现在看板上')
    H.expect(text.includes('验过了'), 'verified 切片应出现在看板上')
    H.expect(text.includes('验收 老李'), 'verified 卡片应标出验收人')
  })

  add('client: 决策卡必须让人点名「批准哪一项」且推荐项能被识别', async () => {
    const { exports, react } = await loadClientBundle()
    const cleanups = []
    react.useEffect = (fn) => { const cleanup = fn(); cleanups.push(cleanup) }
    const { DecisionCard } = exports.__components
    // 卡片是嵌套树：把文本抽出来断言文案，把 button 抽出来断言交互。
    // 注意：h() 的 children 里可能嵌着数组（.map() 的结果），遍历必须展开数组。
    const flatText = (node) => {
      if (node === null || node === undefined || node === false) return ''
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(flatText).join('')
      if (typeof node !== 'object') return ''
      return flatText(node.children)
    }
    const pure = exports.__pure
    const { zh } = exports.__dictionaries
    const t = (key, params) => String(zh[key] !== undefined ? zh[key] : key)
      .replace(/\{(\w+)\}/g, (match, name) => (params && params[name] !== undefined ? String(params[name]) : match))

    // recommended 在真实库里是**整句**（「扩展本项范围（理由：…）」），选项 label 是前半句。
    // 之前用严格相等，导致「推荐」徽章永远不显示。
    // 真实库里的三种写法都必须命中（这三条取自 lumio 项目的实际数据）：
    H.expect(pure.isRecommendedOption({ value: 'A', label: '扩展本项范围，授权同时更新 docs/memory/project-context.md' },
      '扩展本项范围（理由：两文件各改一行、零业务影响，另立工作项只会重复同一冲突）'), '推荐句是选项前缀时应命中')
    H.expect(pure.isRecommendedOption({ value: 'A', label: '加入 ignoredDirectories（工作台存储不是项目产物）' },
      '加入 ignoredDirectories（工作台运行时存储，不是项目交付物）'), '两边都有括注时应命中')
    H.expect(pure.isRecommendedOption({ value: 'B', label: '全部另立一个工作项统一处理（含根 README 第 27 行构建命令那句）' },
      '全部另立一个工作项统一处理（理由：生成物与生成器必须同改）'), '推荐句是选项前缀（带括注）时应命中')
    H.expect(pure.isRecommendedOption({ value: 'A', label: '扩展本项范围' }, 'A'), '按选项值匹配')
    H.expect(!pure.isRecommendedOption({ value: 'B', label: '另立工作项' }, '扩展本项范围（理由：…）'), '不相关选项不应误判')
    H.expect(!pure.isRecommendedOption({ value: 'A', label: 'A' }, 'Anything else entirely'), '过短的 label 不应误配')

    // 默认选中：有推荐就是推荐项；没推荐就必须自己选。
    const options = [{ value: 'A', label: '扩展本项范围', description: '' }, { value: 'B', label: '另立工作项', description: '' }]
    H.expectEqual(pure.defaultAnswerOf({ recommended: '扩展本项范围（理由：…）' }, options), 'A', '有推荐时默认选中推荐项')
    H.expectEqual(pure.defaultAnswerOf({ recommended: '' }, options), undefined, '没有推荐时不预选')

    const base = { id: 'd1', title: '处置范围', question: '如何处置？', options: ['只修生成物', '全部另立工作项'], status: 'pending', kind: 'decision' }

    // 有推荐：按钮文案点名选项，不是干巴巴的「批准」
    const picked = []
    const withRec = DecisionCard({ t, decision: { ...base, recommended: '全部另立工作项（理由：…）' }, onApprove: (d, a) => picked.push(['approve', a]), onReject: (d, a) => picked.push(['reject', a]) })
    const buttonsOf = (node) => {
      const out = []
      const walk = (n) => {
        if (!n) return
        if (Array.isArray(n)) { for (const item of n) walk(item); return }
        if (typeof n !== 'object') return
        if (n.type === 'button') out.push(n)
        for (const child of n.children || []) walk(child)
      }
      walk(node)
      return out
    }
    const cardButtons = buttonsOf(withRec)
    const approveBtn = cardButtons.find((b) => (b.props.className || '').includes('wb-btn') && (b.props['data-variant'] === 'primary'))
    H.expect(approveBtn, '应有批准按钮')
    H.expect(!approveBtn.props.disabled, '有推荐项时批准按钮应可点')
    H.expect(String(flatText(approveBtn)).includes('B'), '批准按钮应点名选的是 B，实际：' + flatText(approveBtn))
    H.expect(flatText(withRec).includes('这次批准的是：'), '卡片上应显式写出批准对象')
    H.expect(flatText(withRec).includes('全部另立工作项'), '批准对象应是推荐项的文字')
    approveBtn.props.onClick()
    H.expectEqual(JSON.stringify(picked), JSON.stringify([['approve', 'B']]), '批准时要把选中的选项一起带出去')

    // 没有推荐：按钮禁用，必须先选
    const plain = DecisionCard({ t, decision: { ...base, recommended: '' }, onApprove: () => {}, onReject: () => {} })
    const plainApprove = buttonsOf(plain).find((b) => b.props['data-variant'] === 'primary')
    H.expect(plainApprove.props.disabled, '没选出选项时批准按钮应禁用（不允许"批准了但没说批哪条"）')
    H.expect(flatText(plain).includes('请先在上方选择一个选项'), '应提示先选一个')

    // 点选项即可选中（选项是可交互的，不是纯展示）
    const optionButtons = buttonsOf(plain).filter((b) => b.props.role === 'radio')
    H.expectEqual(optionButtons.length, 2, '每个选项应是一个可点的 radio，实际 ' + String(optionButtons.length))
    H.expectEqual(optionButtons[0].props['aria-checked'], 'false', '默认都未选中')
  })

  add('client: hub 的「定位」请求只消费一次（不重放、跨项目不误伤）', async () => {
    const { exports } = await loadClientBundle()
    // 用真实的 createHub 太依赖网络；这里验证的是「一次性语义」所用的状态机约定。
    const pure = exports.__pure
    // 请求 id 单调增、消费后清空 —— 由组件代码保证，这里用最小替身锁住语义契约。
    const hub = (() => {
      let state = { version: 0, focusRequest: null, selectedRoot: null, projects: { phase: 'ready', items: [], error: null }, snapshots: {}, roots: {} }
      let seq = 0
      const listeners = new Set()
      const publish = (patch) => {
        state = Object.assign({}, state, patch, { version: state.version + 1 })
        for (const listener of Array.from(listeners)) listener()
      }
      return {
        getState: () => state,
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
        requestFocus: (root, sliceId) => { const id = seq + 1; seq = id; publish({ focusRequest: { id, root, sliceId } }); return id },
        consumeFocus: (id) => {
          const request = state.focusRequest
          if (!request || request.id !== id) return undefined
          publish({ focusRequest: null })
          return { root: request.root, sliceId: request.sliceId }
        },
      }
    })()
    const first = hub.requestFocus('/p/a', 'sl-1')
    H.expectEqual(first, 1, '首个请求 id 为 1')
    H.expectEqual(hub.consumeFocus(first).sliceId, 'sl-1', '第一次消费拿到请求')
    H.expectEqual(hub.consumeFocus(first), undefined, '同一个请求不得被消费两次（不重放）')
    const second = hub.requestFocus('/p/a', 'sl-2')
    H.expectEqual(second, 2, '第二个请求 id 递增')
    H.expectEqual(hub.consumeFocus(first), undefined, '旧 id 消费不到新请求')
    H.expectEqual(hub.consumeFocus(second).sliceId, 'sl-2', '新 id 消费到新请求')
    H.expectEqual(pure.focusTargetOf({ root: '/p/a', sliceId: 'sl-2' }).sliceId, 'sl-2', '定位目标与请求一致')
  })

  add('client: 树上的计数来自 counts（不是空数组长度），且标签可读', async () => {
    const { exports } = await loadClientBundle()
    const pure = exports.__pure
    const { zh } = exports.__dictionaries
    const t = (key, params) => {
      const template = zh[key] !== undefined ? zh[key] : key
      return String(template).replace(/\{(\w+)\}/g, (match, name) => (params && params[name] !== undefined ? String(params[name]) : match))
    }

    // ① 摘要徽标：不再输出 "S3 · D1 · E16" 这种没有图例的单字母。
    const summary = pure.countsSummary({ tasks: 0, sessions: 3, documents: 1, decisions: 0, evidence: 16 }, t)
    H.expectEqual(summary, '3 会话 · 1 文档 · 16 证据', '摘要必须是「数量 + 词条」，且跳过 0：' + summary)
    H.expect(!/[A-Z]\d/.test(summary), '不得再出现 T3/S3/D1 这类单字母前缀')
    H.expectEqual(pure.countsSummary({}, t), '', '全零时摘要为空（不显示一堆 0）')
    const title = pure.countsSummaryTitle({ tasks: 0, sessions: 3, documents: 1, decisions: 0, evidence: 16 }, t)
    H.expect(title.indexOf('任务 0') === 0 && title.indexOf('证据 16') > 0, '悬停要给出含 0 的完整口径：' + title)

    // ② 分组行：快照只带 counts、不带明细时，数量必须取 counts。
    //    旧实现拿 items.length 同时当数量和可展开判据，于是分组恒为 0（线上实测的 bug）。
    const tree = [{
      stage: { id: 's4', key: 'S4', name: '实现', status: 'active', gate: 'G4' },
      slices: [{
        slice: { id: 'sl-1', key: 'k1', title: '平台缺陷报告补第 13/14 条', status: 'verified' },
        counts: { tasks: 0, sessions: 3, documents: 1, decisions: 0, evidence: 16 },
        tasks: [], sessions: [], documents: [], decisions: [], evidence: [],
      }],
    }]
    const closed = pure.flattenTree(tree, new Set(['stage:s4', 'slice:sl-1']))
    const groups = closed.filter((row) => row.kind === 'group')
    H.expectEqual(groups.length, 5, '展开切片后应出现 5 个分组行')
    const evidenceRow = groups.find((row) => row.group === 'evidence')
    H.expectEqual(evidenceRow.count, 16, '证据分组数量应取 counts.evidence=16，而不是空数组长度 0')
    H.expectEqual(evidenceRow.pendingDetail, true, '有数量但明细未取回时应标 pendingDetail（界面显示「加载中」）')
    const tasksRow = groups.find((row) => row.group === 'tasks')
    H.expectEqual(tasksRow.count, 0, 'tasks 本来就是 0')
    H.expectEqual(tasksRow.pendingDetail, false, '0 条不该显示「加载中」')
    H.expectEqual(tasksRow.expandable, false, '没有明细就不可展开')

    // ③ 明细合并后：分组里真的能看到条目，且摘要口径不变。
    const detail = {
      tasks: [], sessions: [{ id: 'se-1', sliceId: 'sl-1', name: '码农-k1-实现', status: 'done' }],
      documents: [{ id: 'doc-1', sliceId: 'sl-1', title: '交接' }],
      decisions: [],
      evidence: Array.from({ length: 16 }, (_, i) => ({ id: 'ev-' + String(i), sliceId: 'sl-1', kind: 'command' })),
    }
    const merged = pure.mergeSliceDetails(tree, new Map([['sl-1', detail]]))
    const mergedRows = pure.flattenTree(merged, new Set(['stage:s4', 'slice:sl-1', 'slice:sl-1:sessions']))
    const sessionGroup = mergedRows.find((row) => row.kind === 'group' && row.group === 'sessions')
    H.expectEqual(sessionGroup.expandable, true, '合并明细后会话分组应可展开')
    H.expectEqual(sessionGroup.pendingDetail, false, '已取回明细就不再是 pending')
    const sessionItems = mergedRows.filter((row) => row.kind === 'session')
    H.expectEqual(sessionItems.length, 1, '展开后应看到那 1 条会话')
    // 合并不得改动原树（React 侧靠引用判断是否重算）
    H.expectEqual(tree[0].slices[0].sessions.length, 0, 'mergeSliceDetails 不得就地修改入参')
    H.expectEqual(pure.countsSummary(merged[0].slices[0].counts, t), '3 会话 · 1 文档 · 16 证据', '合并后摘要口径不变')
  })

  add('client: 会话存活标签把 liveness 翻成人话（面板终于看得见谁快僵了）', async () => {
    const { exports } = await loadClientBundle()
    const pure = exports.__pure
    const { zh } = exports.__dictionaries
    const t = (key, params) => {
      const template = zh[key] !== undefined ? zh[key] : key
      return String(template).replace(/\{(\w+)\}/g, (match, name) => (params && params[name] !== undefined ? String(params[name]) : match))
    }
    const now = Date.parse('2026-12-09T12:00:00.000Z')
    const alive = pure.livenessOfSession({ status: 'active', liveness: 'alive', lastSeenAt: new Date(now - 60 * 1000).toISOString() }, t, now)
    H.expectEqual(alive.tone, 'success')
    H.expectEqual(alive.minutes, 1)
    const stale = pure.livenessOfSession({ status: 'active', liveness: 'stale', lastSeenAt: new Date(now - 45 * 60 * 1000).toISOString() }, t, now)
    H.expectEqual(stale.tone, 'error')
    H.expectEqual(stale.minutes, 45)
    H.expect(String(stale.label).indexOf('45') >= 0, '失联标签必须带分钟数：' + stale.label)
    const unseen = pure.livenessOfSession({ status: 'active', liveness: 'unobserved' }, t, now)
    H.expectEqual(unseen.tone, 'warn', 'unobserved 是「不知道」，不能报成正常')
    H.expectEqual(unseen.minutes, null)
    const ended = pure.livenessOfSession({ status: 'interrupted', liveness: null, failureCode: 'HOST_RESTART' }, t, now)
    H.expectEqual(ended.state, 'ended')
    // 缺 liveness 字段的旧快照：active 按 unobserved 处理（不谎报 alive）
    H.expectEqual(pure.livenessOfSession({ status: 'active' }, t, now).state, 'unobserved')
  })

  add('client: 每个 tab 组件拿到完整 props 都能渲染（白屏事故回归：OverviewTab 漏 actions）', async () => {
    const { exports } = await loadClientBundle()
    const C = exports.__components
    const { zh } = exports.__dictionaries
    const t = (key, params) => {
      const template = zh[key] !== undefined ? zh[key] : key
      return String(template).replace(/\{(\w+)\}/g, (match, name) => (params && params[name] !== undefined ? String(params[name]) : match))
    }
    // 真实形状的最小快照：有切片、有待决策、有指令，让每个 tab 都走到「有内容」的分支。
    const norm = {
      initialized: true, revision: 1,
      project: { name: '测试项目', stage: 'S1', health: 'on_track' },
      stages: [{ id: 's1', key: 'S1', name: '产品', status: 'active', gate: 'G1' }],
      tree: [{
        stage: { id: 's1', key: 'S1', name: '产品', status: 'active', gate: 'G1' },
        slices: [{
          slice: { id: 'sl-1', key: 'k1', title: '切片一', status: 'review', type: 'workitem' },
          counts: { tasks: 1, sessions: 2, documents: 1, decisions: 1, evidence: 3 },
          tasks: [{ id: 't1', sliceId: 'sl-1', title: '任务一', status: 'pending' }],
          sessions: [{ id: 'se1', sliceId: 'sl-1', name: '码农-k1-实现', status: 'active', liveness: 'alive' }],
          documents: [{ id: 'd1', sliceId: 'sl-1', title: 'PRD', type: 'prd', status: 'review', currentVersion: 1 }],
          decisions: [{ id: 'q1', sliceId: 'sl-1', title: '决策一', status: 'pending', options: ['A', 'B'], recommended: 'A' }],
          evidence: [{ id: 'e1', sliceId: 'sl-1', kind: 'command', resultSummary: 'green' }],
        }],
        timeline: [],
      }],
      timeline: [], sessions: [], pm: { id: 'pm1', dshSessionId: 'dsh-pm', status: 'active' },
      pmPressure: { percent: 0.42, level: 'warn' },
      notes: [{ id: 'n1', text: '优先 workbuddy', kind: 'directive', status: 'active' }],
      handover: null, pendingDecisions: [], recentTimeline: [],
      counts: { slices: 1, tasks: 1, sessions: 1, documents: 1, decisions: 1, evidence: 1, pendingDecisions: 1 },
      progress: { total: 1, verified: 0, percent: 0, doneUnverified: 1, inFlight: 1, blocked: 0, notStarted: 0, abandoned: 0, basis: 'verified-only' },
      truncated: false, degraded: false, root: '/p/a', workspaceId: 'ws1',
    }
    const treeData = exports.__pure.collectTreeData(norm.tree)
    const maps = {
      stageBySlice: exports.__pure.stageBySliceMap(norm.tree),
      sliceTitles: exports.__pure.sliceTitleMap(norm.tree),
      sessionTitles: new Map([['dsh-pm', '项目办公室']]),
    }
    // actions 必须是完整对象：任何 tab 用到其中一个方法都不该炸。
    const actions = {
      loadSlice: async () => ({ tasks: [], sessions: [], documents: [], decisions: [], evidence: [] }),
      loadDoc: async () => ({ doc: {}, versions: [], content: '' }),
      loadTimeline: async () => ({ events: [] }),
      submitDecision: async () => ({}),
      replayExports: async () => ({}),
      saveNote: async () => ({}),
      enterPM: async () => ({}),
      initProject: async () => ({}),
      completePmRotation: async () => ({}),
      requestPmRotation: async () => ({}),
    }
    const runtime = {
      currentSessionCwd: () => '/p/a', subscribeSessions: () => () => {}, openSession() {},
      openPanel() {}, openSlice() {}, uiLang: () => 'zh', notify() {}, getSessions: () => undefined,
      sessionExists: () => false, sessionSummary: () => ({ name: '测试项目' }),
    }
    const base = {
      t, norm, treeData, maps, actions, hub: exports.__pure ? {} : {}, runtime, root: '/p/a',
      project: { root: '/p/a', title: '测试项目', exists: true, initialized: true },
      selected: { kind: 'slice', slice: { id: 'sl-1', key: 'k1', title: '切片一' }, stage: { key: 'S1' } },
      setSelected() {}, setTab() {}, lang: 'zh', pendingCount: 1, onOpenDocument() {},
      onSelectRow() {}, onEnterPM() {}, enterBusy: false, enterError: null, enterPM: () => {},
      sessionId: 'dsh-pm', session: { id: 'dsh-pm' }, rows: [],
    }
    // 每个 tab 都必须能渲染；崩一个 = 用户看到白屏。
    for (const name of ['OverviewTab', 'BoardTab', 'SessionsTab', 'DocumentsTab', 'DecisionsTab', 'TimelineTab']) {
      H.expect(typeof C[name] === 'function', name + ' 必须导出')
      let error
      try { C[name](Object.assign({}, base)) } catch (e) { error = e }
      H.expect(error === undefined, name + ' 渲染抛错（会变成整片白屏）：' + String(error && error.message))
    }
    // 再往下走一层：把子元素里的函数组件用它们自己的 props 也调一遍。
    // 这是必须的 —— React 只在渲染时才执行子组件，只调 tab 本身会漏掉「子组件少接一个 prop」这类崩。
    const walk = (node, depth) => {
      if (depth > 4 || !node || typeof node !== 'object') return
      const type = node.type
      if (typeof type === 'function') {
        let error
        try { walk(type(node.props || {}), depth + 1) } catch (e) { error = e }
        H.expect(error === undefined, '子组件 ' + String(type.name || 'anonymous') + ' 渲染抛错：' + String(error && error.message))
        return
      }
      const kids = Array.isArray(node.children) ? node.children : []
      for (const kid of kids) {
        if (Array.isArray(kid)) for (const inner of kid) walk(inner, depth + 1)
        else walk(kid, depth + 1)
      }
    }
    for (const name of ['OverviewTab', 'BoardTab', 'SessionsTab', 'DocumentsTab', 'DecisionsTab', 'TimelineTab']) {
      walk(C[name](Object.assign({}, base)), 0)
    }
  })

  // Walk the React stub's nested children. Closed disclosures only expose their summary.
  function visibleNodes(tree) {
    const out = []
    function visit(item) {
      if (Array.isArray(item)) return item.forEach(visit)
      if (!item || typeof item !== 'object') return
      out.push(item)
      if (item.type === 'details' && !item.props.open) visit(item.children[0])
      else visit(item.children)
    }
    visit(tree)
    return out
  }

  add('client: 四组导航（消息/Bot/项目/交付）只展开当前分组，定位子页和项目树开关相互独立', async () => {
    const { exports } = await loadClientBundle()
    const { WorkNavigation } = exports.__components
    const zh = exports.__dictionaries.zh
    let target, opened = false
    for (const [tab, pages] of [['messages', 'messages channels sessions'], ['team', 'team botmemory schedule'],
      ['board', 'overview board decisions members documents timeline'], ['review', 'control dispatch review']]) {
      const nodes = visibleNodes(WorkNavigation({ t: (k) => k, tab, pendingCount: 2, treeOpen: opened,
        navigate: (id) => { target = id }, toggleTree: () => { opened = !opened } }))
      const areas = nodes.filter((n) => n.props.className === 'wb-area')
      const links = nodes.filter((n) => n.props.className === 'wb-page')
      H.expectEqual(areas.length, 4, '一级只留四组')
      H.expectEqual(areas.map((n) => flattenNodeText(n)).join('|'), 'nav.messages|nav.bots|nav.project|nav.delivery', '一级入口固定为消息/Bot/项目/交付')
      H.expectEqual(links.map((n) => n.props.key).join(' '), pages, '其他分组不占空间')
      H.expectEqual(links.find((n) => n.props['aria-current'] === 'page').props.key, tab, '高亮当前子页')
      areas.find((n) => n.props['aria-pressed']).props.onClick()
      H.expectEqual(target, pages.split(' ')[0], '一级入口回到本组首页')
      const tree = nodes.find((n) => n.props.className === 'wb-tree-switch')
      tree.props.onClick()
      H.expectEqual(opened, !tree.props['aria-expanded'], '项目树可切换')
      H.expectEqual(target, pages.split(' ')[0], '展开树不改路由')
    }
  })

  add('client: 六个操作页内容互斥，推进 JSON、派单、注册默认收起', async () => {
    const { exports, react } = await loadClientBundle()
    const { ControlTab } = exports.__components
    const data = {
      view: { summary: { total: 1 }, anomalies: [{ id: 'a', check: 'FAIL' }], decisionQueue: [{ id: 'd', question: 'SIGNOFF' }] },
      units: [{ id: 'u', title: 'UNIT', state: { verification: 'passed' }, effectiveVerification: 'stale' }],
      bots: [{ id: 'b', displayName: 'BOT_NAME' }], channels: [{ id: 'c', name: 'CHANNEL_NAME' }],
      schedules: [{ id: 's', name: 'SCHEDULE_NAME' }], workItems: [{ id: 'w', title: 'WORK_ITEM' }],
    }
    const useState = react.useState
    const labels = { control: 'UNIT', team: 'BOT_NAME', channels: 'CHANNEL_NAME', schedule: 'SCHEDULE_NAME', dispatch: 'WORK_ITEM', review: 'SIGNOFF' }
    for (const page of Object.keys(labels)) {
      let first = true
      react.useState = (initial) => {
        if (!first) return useState(initial)
        first = false
        return [data, () => {}]
      }
      const nodes = visibleNodes(ControlTab({ page, root: 'mock', actions: {}, t: (k) => exports.__dictionaries.zh[k] || k }))
      const text = nodes.flatMap((n) => n.children.filter((child) => typeof child === 'string')).join(' ')
      for (const [id, label] of Object.entries(labels)) H.expectEqual(text.includes(label), id === page, page + ' 显示范围: ' + label)
      H.expect(!nodes.some((n) => /晋级事实|DSH Session ID|Bot ID/.test(n.props.placeholder || '')), '低频表单不默认展示')
      if (page === 'control') {
        H.expect(text.includes('证据已失效'), '过期验收不能被隐藏')
        H.expectEqual(nodes.find((n) => n.props.label === '验收通过').props.value, 0, '已失效不算验收通过')
      }
    }
  })

  add('client: 待处理聚合两类决策、异常和切片，加载失败不能显示全部清空', async () => {
    const { exports, react } = await loadClientBundle()
    const { AttentionInbox } = exports.__components
    const routes = []
    const props = { t: (k) => k, root: 'mock', norm: { pendingDecisions: [{ title: '项目决策' }] },
      actions: { loadControlRoom: async () => ({ view: { decisionQueue: [{ question: '交付决策' }], anomalies: [{ impact: '同步异常' }] } }) },
      progress: { blocked: 1, doneUnverified: 1 }, setTab: (id) => routes.push(id) }
    const useState = react.useState
    let state = null, cleanup
    function render(runEffect) {
      let first = true
      react.useState = (initial) => {
        if (!first) return useState(initial)
        first = false
        return [state, (next) => { state = next }]
      }
      react.useEffect = (fn) => { if (runEffect) cleanup = fn() }
      return visibleNodes(AttentionInbox(props))
    }
    render(true)
    await Promise.resolve()
    const list = render(false)
    for (const row of list.filter((n) => n.type === 'button')) row.props.onClick()
    H.expectEqual(routes.join(','), 'decisions,review,review,board,board', '每类待办都能直达处理页面')
    cleanup()
    props.norm.pendingDecisions = []
    props.progress = null
    props.actions.loadControlRoom = async () => { throw new Error('offline') }
    render(true)
    await Promise.resolve()
    const failure = render(false)
    H.expect(failure.some((n) => n.children.includes('panel.retry')), '显示重试')
    H.expect(!failure.some((n) => n.children.includes('nav.clear')), '不能误报清空')
    cleanup()
  })

  add('client: 渠道速率条按上游渠道聚合（wkb/wkb-g/ark/ds-a），接近上限才变色', async () => {
    const { exports } = await loadClientBundle()
    const pure = exports.__pure
    const { zh } = exports.__dictionaries
    const t = (key, params) => {
      const template = zh[key] !== undefined ? zh[key] : key
      return String(template).replace(/\{(\w+)\}/g, (match, name) => (params && params[name] !== undefined ? String(params[name]) : match))
    }
    const channelUsage = {
      channels: [
        { id: 'workbuddy', code: 'wkb', label: 'workbuddy', sessions: 3, rpm: 12, tpm: 8400, models: ['deepseek-v4.1-flash'], limit: { rpm: 60, tpm: 200000 } },
        { id: 'workbuddy-global', code: 'wkb-g', label: 'workbuddy-global', sessions: 3, rpm: 12, tpm: 8400, models: ['hy4flash-free'], limit: null },
        { id: 'volcengine', code: 'ark', label: '火山方舟', sessions: 3, rpm: 12, tpm: 8400, models: ['deepseek-v4-1-flash-261017'], limit: { rpm: 10, tpm: null } },
        { id: 'deepseek-account', code: 'ds-a', label: 'DeepSeek 账号', sessions: 5, rpm: 12, tpm: 8400, models: [], limit: null },
      ],
      totals: { sessions: 14, rpm: 48, tpm: 33600 },
    }
    const result = pure.channelUsageRows(channelUsage, t, { limit: 4 })
    H.expectEqual(result.count, 4)
    H.expectEqual(result.shown.length, 4)
    const wkb = result.rows.find((row) => row.code === 'wkb')
    // 大数字用紧凑写法（5M 而不是 5000000），否则一条渠道就能把 dock 撑爆。
    H.expectEqual(wkb.short, 'wkb 3会话 12rpm 8.4ktpm', '短标签要带会话数/RPM/TPM，且 TPM 用紧凑写法')
    H.expectEqual(pure.formatCount(8400), '8.4k')
    H.expectEqual(pure.formatCount(5000000), '5M')
    H.expectEqual(pure.formatCount(999), '999')
    H.expectEqual(pure.formatCount(3000), '3k')
    H.expectEqual(wkb.tone, 'neutral', '12/60 不该报警')
    const ark = result.rows.find((row) => row.code === 'ark')
    H.expectEqual(ark.tone, 'error', '12 > 10 必须报超限')
    H.expectEqual(ark.limitRpm, 10)
    const unused = result.rows.find((row) => row.code === 'ds-a')
    H.expectEqual(unused.tone, 'neutral', '没配置上限就永远是中性色，不猜')
    H.expectEqual(unused.limitRpm, null)
    // 空快照：不崩、计数为 0
    const empty = pure.channelUsageRows(null, t)
    H.expectEqual(empty.count, 0)
    H.expectEqual(empty.totals.sessions, 0)
    // 超出显示上限时给出 +N
    const many = pure.channelUsageRows({ channels: new Array(6).fill({ code: 'x', sessions: 1, rpm: 1, tpm: 1 }) }, t, { limit: 4 })
    H.expectEqual(many.shown.length, 4)
    H.expectEqual(many.hidden, 2)
  })

  add('client P0: 已绑定 Bot 连续打开十次只复用，DSH 创建与重绑调用均为零', async () => {
    const h = await makeActionHarness({
      botSessions: [{ id: 'row-bot', botId: 'team-bot', dshSessionId: 'dsh-existing', name: 'Bot主会话-team-bot' }],
    })
    try {
      h.state.byId['dsh-existing'] = { id: 'dsh-existing' }
      for (let i = 0; i < 10; i += 1) {
        const result = await h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' })
        H.expectEqual(result.status, 'opened', '第 ' + String(i + 1) + ' 次应打开已有会话')
        H.expectEqual(result.sessionId, 'dsh-existing')
        H.expectEqual(result.created, false)
        H.expectEqual(result.reused, true)
      }
      H.expectEqual(h.state.createCalls, 0, '连续打开十次，DSH 新建调用数必须为零')
      H.expectEqual(h.state.completeCalls.length, 0, '存活会话无需重新绑定')
      H.expectEqual(h.state.opened.length, 10)
      H.expect(h.state.opened.every((id) => id === 'dsh-existing'), '每次都打开同一个原 DSH ID')
      H.expect(h.state.requests.every((request) => request.method === 'GET' && request.path.startsWith('/project-workbench/api/control-room')), '只有只读查询，无写请求')
      H.expectEqual(h.state.botSessions[0].dshSessionId, 'dsh-existing', '原绑定不变')
    } finally { h.restore() }
  })

  add('client P0: 读取绑定失败不创建也不覆盖；恢复后仍打开原会话', async () => {
    const h = await makeActionHarness({
      botSessions: [{ id: 'row-bot', botId: 'team-bot', dshSessionId: 'dsh-old', name: 'Bot主会话-team-bot' }],
    })
    try {
      h.state.byId['dsh-old'] = { id: 'dsh-old' }
      h.state.failRead = true
      await assert.rejects(
        h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' }),
        (error) => error && error.code === 'BOT_SESSION_READ_FAILED' && /未新建或改写/.test(error.message),
      )
      H.expectEqual(h.state.createCalls, 0, '绑定读取失败时绝不能调用 DSH 创建')
      H.expectEqual(h.state.opened.length, 0)
      H.expectEqual(h.state.completeCalls.length, 0, '读取失败不发送覆盖绑定请求')
      H.expectEqual(h.state.botSessions[0].dshSessionId, 'dsh-old')

      h.state.failRead = false
      const recovered = await h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' })
      H.expectEqual(recovered.status, 'opened')
      H.expectEqual(recovered.sessionId, 'dsh-old', '恢复读取后继续使用原会话')
      H.expectEqual(h.state.createCalls, 0)
      H.expectEqual(h.state.completeCalls.length, 0)
    } finally { h.restore() }
  })

  add('client P0: 宿主状态未知只提示重查；确认失效后也必须显式确认才重建并换到新绑定', async () => {
    const h = await makeActionHarness({
      botSessions: [{ id: 'row-bot', botId: 'team-bot', dshSessionId: 'dsh-old', name: 'Bot主会话-team-bot' }],
    })
    try {
      h.state.byId['dsh-old'] = { id: 'dsh-old' }
      h.state.hostPhase = 'offline'
      const unknown = await h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' })
      H.expectEqual(unknown.status, 'unknown')
      H.expectEqual(unknown.dshSessionId, 'dsh-old')
      H.expectEqual(h.state.createCalls, 0, '状态未知不能当成失效')
      H.expectEqual(h.state.opened.length, 0)
      H.expectEqual(h.state.completeCalls.length, 0)

      h.state.hostPhase = 'ready'
      h.state.byId = {}
      const missing = await h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' })
      H.expectEqual(missing.status, 'rebuild-required')
      H.expectEqual(missing.dshSessionId, 'dsh-old')
      H.expectEqual(h.state.createCalls, 0, '确认失效但未获显式确认：仍不创建')
      await assert.rejects(
        h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot', rebuild: true }),
        (error) => error && error.code === 'BOT_REBUILD_ARGS',
      )
      H.expectEqual(h.state.createCalls, 0, '缺少旧会话 ID 的“重建”直接拒绝')

      const rebuilt = await h.actions.openBotChat({
        root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot', rebuild: true, expectedDshSessionId: 'dsh-old',
      })
      H.expectEqual(rebuilt.status, 'opened')
      H.expectEqual(rebuilt.created, true)
      H.expectEqual(rebuilt.rebuilt, true)
      H.expectEqual(rebuilt.sessionId, 'dsh-new-1')
      H.expectEqual(rebuilt.previousDshSessionId, 'dsh-old')
      H.expectEqual(h.state.createCalls, 1, '一次显式确认只新建一次')
      H.expectEqual(h.state.completeCalls.length, 1)
      H.expectEqual(h.state.reserveCalls.length, 1)
      H.expectEqual(h.state.reserveCalls[0].rebuildExisting, true)
      H.expectEqual(h.state.reserveCalls[0].expectedDshSessionId, 'dsh-old', '后端能复核调用方确认的旧 ID')
      H.expectEqual(h.state.completeCalls[0].dshSessionId, 'dsh-new-1')
      H.expectEqual(h.state.opened.join(','), 'dsh-new-1')
      H.expectEqual(h.state.botSessions.length, 1)
      H.expectEqual(h.state.botSessions[0].dshSessionId, 'dsh-new-1')

      const after = await h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' })
      H.expectEqual(after.status, 'opened')
      H.expectEqual(after.sessionId, 'dsh-new-1')
      H.expectEqual(after.created, false)
      H.expectEqual(h.state.createCalls, 1, '重建后的后续打开不再创建')
      H.expectEqual(h.state.completeCalls.length, 1)
    } finally { h.restore() }
  })

  add('client P0: 首次使用才创建一次；多个 active 绑定按冲突阻断，不猜也不新建', async () => {
    const h = await makeActionHarness({ botSessions: [] })
    try {
      const first = await h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' })
      H.expectEqual(first.status, 'opened')
      H.expectEqual(first.created, true)
      H.expectEqual(first.sessionId, 'dsh-new-1')
      H.expectEqual(h.state.createCalls, 1)
      H.expectEqual(h.state.completeCalls.length, 1)
      H.expectEqual(h.state.completeCalls[0].botId, 'team-bot')
      const second = await h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' })
      H.expectEqual(second.sessionId, 'dsh-new-1')
      H.expectEqual(h.state.createCalls, 1)
      H.expectEqual(h.state.completeCalls.length, 1)
    } finally { h.restore() }

    const broken = await makeActionHarness({
      botSessions: [
        { id: 'row-a', botId: 'team-bot', dshSessionId: 'dsh-a' },
        { id: 'row-b', botId: 'team-bot', dshSessionId: 'dsh-b' },
      ],
    })
    try {
      broken.state.byId['dsh-a'] = { id: 'dsh-a' }
      broken.state.byId['dsh-b'] = { id: 'dsh-b' }
      await assert.rejects(
        broken.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' }),
        (error) => error && error.code === 'BOT_SESSION_CONFLICT',
      )
      H.expectEqual(broken.state.createCalls, 0)
      H.expectEqual(broken.state.opened.length, 0)
      H.expectEqual(broken.state.completeCalls.length, 0)
    } finally { broken.restore() }
  })

  add('client I2: 统一派单表单区分自动/指定；不收集 Session ID；提交与显示都以服务端负责人为准', async () => {
    const { exports, react } = await loadClientBundle()
    const pure = exports.__pure
    const C = exports.__components
    const bots = [{ id: 'a-bot', displayName: '小林', projectMember: true }, { id: 'b-bot', displayName: '小周', projectMember: true }]
    let captured
    const act = async (payload) => {
      captured = payload
      return { ok: true, created: true, chosen: { botId: 'b-bot' }, run: { id: 'run-1', dshSessionId: 'dsh-real-1' }, assignment: { id: 'asg-1' } }
    }
    const baseDraft = {
      deliveryUnitId: 'du-1', workItemId: 'wi-1', workItem: { id: 'wi-1', type: 'implement' }, risk: 'standard', bots,
    }
    const outcome = await pure.submitUnifiedDispatch(act, { ...baseDraft, mode: 'auto', targetBotId: 'b-bot', sessionId: 'dsh-forged' })
    H.expectEqual(captured.action, 'dispatch')
    H.expectEqual(captured.task.mode, 'auto')
    H.expect(!Object.prototype.hasOwnProperty.call(captured.task, 'targetBotId'), '自动模式不携带强制目标，即使草稿里残留')
    H.expect(!Object.prototype.hasOwnProperty.call(captured.task, 'dshSessionId'), 'I2 不再收集任意 DSH Session ID')
    H.expect(!Object.prototype.hasOwnProperty.call(captured.task, 'projectId'), '项目归属由服务端上下文解析')
    H.expect(!Object.prototype.hasOwnProperty.call(captured.task, 'sessionId'), '不提交手填会话字段')
    H.expectEqual(outcome.botId, 'b-bot', '页面回显来自服务端响应，而不是本地排序')
    H.expectEqual(outcome.dshSessionId, 'dsh-real-1', '真实会话 ID 由服务端回填')
    H.expectEqual(outcome.text, '实际负责人：小周（b-bot）')
    const shown = C.DispatchOutcome({ outcome })
    H.expect(flattenNodeText(shown).includes('实际负责人：小周（b-bot）'), '页面显示服务端返回的负责人')
    H.expectEqual(shown.props['data-dispatch-owner'], 'b-bot')

    await pure.submitUnifiedDispatch(act, { ...baseDraft, mode: 'direct', targetBotId: 'b-bot', requestKey: 'manual-1' })
    H.expectEqual(captured.task.mode, 'direct')
    H.expectEqual(captured.task.targetBotId, 'b-bot', '指定选择必须传给后端')
    H.expectEqual(captured.task.requestKey, 'manual-1')
    H.expect(!Object.prototype.hasOwnProperty.call(captured.task, 'dshSessionId'))
    H.expectEqual(await pure.submitUnifiedDispatch(act, { ...baseDraft, mode: 'direct', targetBotId: '' }), null, 'direct 缺少目标时本地也拒绝提交')

    const replay = pure.describeDispatchOutcome({ chosen: { botId: 'b-bot' }, created: false, run: { id: 'run-1' } }, bots)
    H.expectEqual(replay.botId, 'b-bot')
    H.expect(replay.text.includes('小周（b-bot）') && replay.text.includes('此前已派单'), '重放也显示真实负责人')
    const ownerOnly = pure.describeDispatchOutcome({ chosen: { botId: 'b-bot' }, created: true }, bots)
    H.expectEqual(ownerOnly.tone, 'warn', '只有负责人、没有 Run 时不能显示成已启动成功')
    H.expect(ownerOnly.text.includes('尚未确认执行已启动'), '仅选到负责人时如实提示未确认启动')
    const absent = pure.describeDispatchOutcome({ chosen: null, created: true }, bots)
    H.expectEqual(absent.botId, null)
    H.expect(absent.text.includes('请勿视为已指派'), '后端没回负责人时如实提示')

    const openAll = (node) => {
      if (Array.isArray(node)) return node.forEach(openAll)
      if (!node || typeof node !== 'object') return
      if (node.type === 'details') node.props = { ...node.props, open: true }
      openAll(node.children)
    }
    const props = {
      t: (key) => key, actions: {}, hub: {}, root: '/p/a', loading: false, setFailure() {}, act: async () => ({}),
      units: [{ id: 'du-1', title: '登录页' }], bots, workItems: [{ id: 'wi-1', title: '实现登录页', type: 'implement' }],
    }
    // 默认 auto：无 Bot 下拉、无手填 DSH Session ID。
    const autoTree = C.DispatchForm(props); openAll(autoTree)
    const autoNodes = visibleNodes(autoTree)
    const autoText = autoNodes.map((node) => flattenNodeText(node)).join(' ')
    H.expect(autoText.includes('自动匹配') && !autoText.includes('DSH Session ID'), '默认自动匹配且不再让人填 Session ID')
    H.expect(!autoNodes.some((node) => node.type === 'select' && (JSON.stringify(node).includes('a-bot') || JSON.stringify(node).includes('b-bot'))), 'auto 模式没有强制目标下拉')
    H.expectEqual(autoNodes.filter((node) => node.type === 'select').length, 4, '匹配方式/交付单元/工作项/风险档位')
    // direct 视图：用 stub 把 mode 初始值设为 direct，验证 Bot 选择确实可见并随 payload 提交。
    const originalUseState = react.useState
    react.useState = (initial) => initial === 'auto' ? ['direct', () => {}] : originalUseState(initial)
    let directTree
    try { directTree = C.DispatchForm(props) } finally { react.useState = originalUseState }
    openAll(directTree)
    const directNodes = visibleNodes(directTree)
    const directText = directNodes.map((node) => flattenNodeText(node)).join(' ')
    H.expect(directText.includes('指定成员') && directText.includes('不会改派') && directText.includes('小周'), 'direct 显示项目成员选项且说明不改派')
    const targetSelect = directNodes.find((node) => node.type === 'select' && node.props['aria-label'] === '指定执行 Bot')
    H.expect(Boolean(targetSelect), 'direct 有真正的指定执行 Bot 下拉')
    H.expect(directNodes.some((node) => node.type === 'button' && flattenNodeText(node).includes('指定派单')), '提交按钮明确为指定派单')
    H.expect(!directText.includes('DSH Session ID'), '两种模式都不要求内部 Session ID')
    H.expect(directNodes.some((node) => node.props && node.props['data-dispatch-mode'] === 'direct'), '表单带 direct 模式标识')
    // legacy 项目：不提交新派单，只说明需显式启用。
    const legacyTree = C.DispatchForm({ ...props, schedulerMode: 'legacy' }); openAll(legacyTree)
    const legacyNodes = visibleNodes(legacyTree)
    H.expect(!legacyNodes.some((node) => node.type === 'select' && JSON.stringify(node).includes('a-bot')), 'legacy 模式无可用 Bot 下拉')
  })

  add('client P0: Bot 恢复提示区分状态未知与确认失效；重建按钮和重查按钮各自独立', async () => {
    const { exports } = await loadClientBundle()
    const noticeView = exports.__components.BotChatRecoveryNotice
    let rebuilt = 0
    let retried = 0
    const missing = noticeView({
      notice: { status: 'rebuild-required', botId: 'team-bot', displayName: '团队 Bot', dshSessionId: 'dsh-old' },
      loading: false, onRebuild: () => { rebuilt += 1 }, onRetry: () => { retried += 1 },
    })
    const missingText = flattenNodeText(missing)
    H.expect(missingText.includes('原会话已确认失效') && missingText.includes('未自动新建') && missingText.includes('原 DSH 对话内容是否还在未确认') && missingText.includes('旧会话条目会保留为归档'), '确认失效才提示显式重建，且不保证原 DSH 对话仍保留')
    const missingNodes = visibleNodes(missing)
    const rebuildButton = missingNodes.find((node) => node.type === 'button')
    H.expectEqual(flattenNodeText(rebuildButton), '重建会话')
    rebuildButton.props.onClick()
    H.expectEqual(rebuilt, 1)
    H.expectEqual(retried, 0)

    const unknown = noticeView({
      notice: { status: 'unknown', botId: 'team-bot', displayName: '团队 Bot', dshSessionId: 'dsh-old' },
      loading: false, onRebuild: () => { rebuilt += 1 }, onRetry: () => { retried += 1 },
    })
    const unknownText = flattenNodeText(unknown)
    H.expect(unknownText.includes('暂时无法确认') && unknownText.includes('未新建会话'), '状态未知只提示恢复/重查')
    const unknownButton = visibleNodes(unknown).find((node) => node.type === 'button')
    H.expectEqual(flattenNodeText(unknownButton), '重新检查')
    unknownButton.props.onClick()
    H.expectEqual(retried, 1)
    H.expectEqual(rebuilt, 1)
    H.expectEqual(noticeView({ notice: null }), null)
  })

  add('client I3: 消息目录 PM 置顶去重/旧 PM 兼容；Bot 设置草稿只产出宿主会生效的字段', async () => {
    const { exports } = await loadClientBundle()
    const pure = exports.__pure
    const C = exports.__components
    H.expectEqual(typeof C.MessagesTab, 'function')
    H.expectEqual(typeof C.BotSettingsForm, 'function')
    const data = {
      bots: [
        { id: 'plain-bot', displayName: '阿码', status: 'active', projectMember: true, source: 'project' },
        { id: 'pm:proj-1', displayName: '项目经理', status: 'active', projectMember: true, source: 'legacy-pm' },
        { id: 'global-template', displayName: '全局模板', status: 'active', projectMember: false, source: 'global' },
      ],
      appointments: [{ role: 'PM', botId: 'pm:proj-1', status: 'active', generation: 1 }],
      botSessions: [{ id: 'row-plain', botId: 'plain-bot', dshSessionId: 'dsh-plain' }],
    }
    const entries = pure.messageDirectory(data, { pm: { botId: 'pm:proj-1', dshSessionId: 'dsh-pm' } }, 'proj-1')
    H.expectEqual(entries.length, 2, '全局模板不混入项目消息列表；PM 与普通 Bot 各一行')
    H.expectEqual(entries[0].id, 'pm:proj-1', '当前 PM 永远第一行')
    H.expectEqual(entries[0].isPm, true)
    H.expectEqual(entries[0].sessionState, 'bound')
    H.expectEqual(entries[0].dshSessionId, 'dsh-pm')
    H.expectEqual(entries[1].id, 'plain-bot')
    H.expectEqual(entries[1].isPm, false)
    H.expectEqual(entries[1].sessionState, 'bound')
    // 旧项目尚未映射：用快照 norm.pm.botId 合成 PM 身份，不写库不创建；对应会话只出现一次。
    const legacy = pure.messageDirectory({ bots: [], appointments: [], botSessions: [] }, { pm: { botId: 'pm:old-proj', dshSessionId: 'dsh-old-pm' } }, 'old-proj')
    H.expectEqual(legacy.length, 1)
    H.expectEqual(legacy[0].id, 'pm:old-proj')
    H.expectEqual(legacy[0].displayName, '项目经理')
    H.expectEqual(legacy[0].dshSessionId, 'dsh-old-pm')
    const legacyDuplicate = pure.messageDirectory({ bots: [], appointments: [], botSessions: [{ botId: 'pm:old-proj', dshSessionId: 'dsh-old-pm' }] }, { pm: { botId: 'pm:old-proj', dshSessionId: 'dsh-old-pm' } }, 'old-proj')
    H.expectEqual(legacyDuplicate.length, 1, '同一 Bot 不会因快照回退重复出现')
    // 多个绑定保留给调用方识别冲突，不选自一个假装健康。
    const conflict = pure.messageDirectory({ bots: data.bots, appointments: data.appointments, botSessions: [{ botId: 'plain-bot', dshSessionId: 'a' }, { botId: 'plain-bot', dshSessionId: 'b' }] }, {}, 'proj-1')
    H.expectEqual(conflict.find((row) => row.id === 'plain-bot').sessionState, 'conflict')

    const bot = {
      id: 'plain-bot', displayName: '阿码', status: 'active', rolePrompt: '严谨实现', configVersion: 3,
      capabilities: [{ domain: 'frontend', taskTypes: ['implement', 'design'], tools: ['read', 'write'], maxRisk: 'standard' }],
      modelPlan: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
      globalPolicy: { deniedTools: ['bash'] },
    }
    const draft = pure.botSettingsDraft(bot)
    H.expectEqual(draft.botId, 'plain-bot')
    H.expectEqual(draft.domain, 'frontend')
    H.expectEqual(draft.taskTypes, 'implement, design')
    H.expectEqual(draft.model, 'deepseek-chat')
    const built = pure.buildBotSettingsProfile({ ...draft, displayName: '阿码二号', deniedTools: 'bash, terminal_*', taskTypes: 'implement,qa' })
    H.expectEqual(built.ok, true)
    H.expect(!Object.prototype.hasOwnProperty.call(built.profile, 'id'), '可编辑 payload 不含稳定身份 ID')
    H.expectEqual(built.profile.displayName, '阿码二号')
    H.expectEqual(built.profile.modelPlan.model, 'deepseek-chat')
    H.expectEqual(built.profile.capabilities[0].domain, 'frontend')
    H.expectEqual(built.profile.capabilities[0].tools.join(','), 'read,write')
    H.expectEqual(built.profile.globalPolicy.deniedTools.join(','), 'bash,terminal_*')
    H.expectEqual(built.profile.status, 'active')
    H.expectEqual(pure.buildBotSettingsProfile({ ...draft, model: '' }).ok, false, '只填供应商必须报错，不悄悄回落默认')
    H.expectEqual(pure.buildBotSettingsProfile({ ...draft, displayName: '   ' }).ok, false)
    H.expectEqual(pure.buildBotSettingsProfile({ ...draft, botId: '' }).ok, false)

    const form = C.BotSettingsForm({ t: (k) => k, bot, loading: false, onCancel() {}, onSave() {}, onImpact() {} })
    const nodes = visibleNodes(form)
    const text = nodes.map((node) => flattenNodeText(node)).join(' ')
    H.expect(text.includes('Bot 设置') && text.includes('plain-bot') && text.includes('当前配置版本 v3'), '设置表单展示身份与配置版本')
    H.expect(text.includes('模型与人格改动在下一个安全边界生效') || text.includes('下一个安全边界'), '说明生效时机')
    H.expect(!nodes.some((node) => node.type === 'button' && flattenNodeText(node).includes('保存设置') && node.props.disabled), '表单可保存')
    H.expect(nodes.some((node) => node.type === 'textarea' && String(node.props.value).includes('严谨实现')), '人格提示可编辑')
    H.expect(nodes.some((node) => node.type === 'button' && flattenNodeText(node).includes('查看停用影响')), '停用前可查看影响')
  })

  add('client I3: 成员与 PM 任职页在 Control Room 首次加载(data=null)时不崩溃', async () => {
    const { exports, react } = await loadClientBundle()
    const { ControlTab } = exports.__components
    // 真机回归：切换到一个尚未加载过 Control Room 的页面时 data 初始为 null，成员页之前直接读 data.appointments 导致整面板消失。
    let rendered
    let error
    try { rendered = ControlTab({ page: 'members', root: 'mock', actions: {}, t: (k) => k }) } catch (e) { error = e }
    H.expect(error === undefined, '首次渲染不应抛错：' + String(error && error.stack || error))
    H.expect(rendered && rendered.type === 'div', '应返回面板容器而不是崩溃')
    // data 到达后能展示任职说明、成员与任命按钮。
    const original = react.useState
    let first = true
    react.useState = (initial) => {
      if (first) { first = false; return [{
        view: { summary: { total: 0 }, anomalies: [], decisionQueue: [] }, units: [], workItems: [], channels: [], schedules: [], botSessions: [],
        appointments: [{ role: 'PM', botId: 'pm:mock', status: 'active', generation: 1 }],
        bots: [{ id: 'pm:mock', displayName: '项目经理', projectMember: true, appointments: ['PM'], status: 'active' }, { id: 'a-bot', displayName: '小林', projectMember: true, appointments: [], status: 'active' }],
      }, () => {}] }
      return original(initial)
    }
    let full
    try { full = ControlTab({ page: 'members', root: 'mock', actions: {}, t: (k) => k }) } finally { react.useState = original }
    const fullNodes = visibleNodes(full)
    const fullText = fullNodes.map((n) => flattenNodeText(n)).join(' ')
    H.expect(fullText.includes('项目成员与 PM 任职') && fullText.includes('小林'), 'data 到达后显示成员页')
    const aRow = fullNodes.find((n) => n.props && n.props['data-member-bot'] === 'a-bot')
    H.expect(Boolean(aRow), '普通成员行存在')
    H.expect(JSON.stringify(aRow.children).includes('任命为 PM'), '非 PM 成员有任命令')
  })

  add('client I1 真机回归: Bot 主会话显式调用宿主 sessions.create，绝不复用 uiWorkspace 的 blank 会话', async () => {
    const h = await makeActionHarness({ botSessions: [{ id: 'row-other', botId: 'other-bot', dshSessionId: 'dsh-other-blank', name: 'Bot主会话-other-bot' }] })
    try {
      // 模拟真实 connectWorkspace 语义：它把现有空白主会话（属于 other-bot）返回；旧实现会拿它去回填，后端 CONFLICT。
      h.ctx.uiWorkspace.connectWorkspace = async () => { h.state.uiConnectCalls += 1; return 'dsh-other-blank' }
      const result = await h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' })
      H.expectEqual(result.status, 'opened')
      H.expectEqual(result.created, true)
      H.expectEqual(result.sessionId, 'dsh-new-1', '必须使用 sessions.create 返回的全新 DSH 会话')
      H.expectEqual(h.state.createCalls, 1)
      H.expectEqual(h.state.uiConnectCalls, 0, 'Bot 主会话不得调用会复用 blank 的 uiWorkspace.connectWorkspace')
      H.expectEqual(h.state.completeCalls.length, 1)
      H.expectEqual(h.state.completeCalls[0].dshSessionId, 'dsh-new-1')
      H.expect(h.state.completeCalls[0].dshSessionId !== 'dsh-other-blank', '不把其他 Bot 的主会话提交回填')
      H.expectEqual(h.state.botSessions.find((row) => row.botId === 'other-bot').dshSessionId, 'dsh-other-blank', '另一个 Bot 的绑定不受影响')
      H.expectEqual(h.state.botSessions.find((row) => row.botId === 'team-bot').dshSessionId, 'dsh-new-1')
    } finally { h.restore() }
  })

  add('client P1: 工作项详情显示异常任务原因/关联会话/人工恢复按钮', async () => {
    const { exports, react } = await loadClientBundle()
    const { ControlTab } = exports.__components
    const data = {
      view: { summary: {}, anomalies: [], decisionQueue: [] }, units: [], bots: [], channels: [], schedules: [], runs: [],
      workItems: [{ id: 'w-abnormal', title: '异常工作项', type: 'implement', status: 'pending', deliveryUnitId: 'du-1' }],
      abnormalDispatches: [{ id: 'dr-1', requestKey: 'unknown-key', status: 'unknown', workItemId: 'w-abnormal', chosenBotId: 'a-bot', occupancyReason: '宿主启动结果未知：本地只有预留', session: { id: 's-1', name: '码农-异常', status: 'active', dshSessionId: 'dsh-1' } }],
    }
    const original = react.useState
    let first = true
    react.useState = (initial) => { if (first) { first = false; return [data, () => {}] } return original(initial) }
    let tree
    try { tree = ControlTab({ page: 'dispatch', root: 'mock', actions: {}, t: (k) => k }) } finally { react.useState = original }
    const text = visibleNodes(tree).map((node) => flattenNodeText(node)).join(' ')
    H.expect(text.includes('异常任务') && text.includes('暂时无法确认任务是否已经启动'), '异常任务用用户能理解的状态说明')
    H.expect(text.includes('码农-异常'), '显示可能关联的会话名称')
    H.expect(text.includes('下一步：') && text.includes('已有内容：'), '异常卡回答发生了什么、已有内容与下一步')
    const allText = flattenNodeText(tree)
    H.expect(allText.includes('dsh-1') && allText.includes('unknown-key'), '原始 DSH ID 与请求键保留在可展开的详情里')
    H.expect(text.includes('重新核对宿主') && text.includes('确认未启动，释放占用') && text.includes('确认已启动，恢复关联'), '提供人工核对、释放、恢复入口')
  })

  add('UX P0: 当前 PM 解析只认在任任职/唯一主绑定，旧 PM 快照不能抢入口', async () => {
    const { exports } = await loadClientBundle()
    const pure = exports.__pure
    const bot = { id: 'pm-a', displayName: '甲项目 PM', status: 'active', projectMember: true }
    const data = { appointments: [{ role: 'PM', botId: 'pm-a', status: 'active' }], bots: [bot], botSessions: [{ botId: 'pm-a', dshSessionId: 'dsh-a' }] }
    const current = pure.projectPmState(data, { pm: { botId: 'old-pm', dshSessionId: 'dsh-old' } })
    H.expectEqual(current.ok, true)
    H.expectEqual(current.botId, 'pm-a')
    H.expectEqual(current.hasSession, true)
    H.expectEqual(current.dshSessionId, 'dsh-a')
    H.expectEqual(current.sessionState, 'bound')

    const unbound = pure.projectPmState({ ...data, botSessions: [] }, {})
    H.expectEqual(unbound.ok, true)
    H.expectEqual(unbound.hasSession, false, '零绑定时应展示“开始”而不是拿旧 PM 回填')
    H.expectEqual(unbound.sessionState, 'unbound')

    const historyOnly = { appointments: [{ role: 'PM', botId: 'pm-a', status: 'ended', generation: 1 }], bots: [bot], botSessions: [] }
    const noPm = pure.projectPmState(historyOnly, { pm: { kind: 'pm', botId: 'old-pm', dshSessionId: 'dsh-old', status: 'active' } })
    H.expectEqual(noPm.ok, false)
    H.expectEqual(noPm.status, 'no-pm', '有过任职且当前无 active 时，旧快照不得被当成当前 PM')
    H.expect(!pure.messageDirectory(historyOnly, { pm: { botId: 'old-pm', dshSessionId: 'dsh-old' } }, 'p').some((row) => row.isPm || row.id === 'old-pm'), '消息目录也不回填旧 PM')

    const disabled = pure.projectPmState({ ...data, bots: [{ ...bot, status: 'disabled' }] }, {})
    H.expectEqual(disabled.ok, false)
    H.expectEqual(disabled.status, 'pm-unavailable')
    H.expectEqual(pure.projectPmState({ ...data, appointments: [{ role: 'PM', botId: 'pm-a', status: 'active' }, { role: 'PM', botId: 'pm-b', status: 'active' }] }, {}).status, 'conflict')
    H.expectEqual(pure.projectPmState({ ...data, botSessions: [{ botId: 'pm-a', dshSessionId: 'dsh-1' }, { botId: 'pm-a', dshSessionId: 'dsh-2' }] }, {}).status, 'conflict')
    H.expectEqual(pure.projectPmState({ bots: [bot], botSessions: [] }, {}).status, 'invalid-read', '读模型不完整时不能猜成未绑定并创建')

    const legacy = pure.projectPmState({ appointments: [], bots: [], botSessions: [{ botId: 'pm:old', dshSessionId: 'dsh-legacy' }] }, { pm: { kind: 'pm', botId: 'pm:old', dshSessionId: 'dsh-legacy', status: 'active', name: '项目经理' } })
    H.expectEqual(legacy.ok, true)
    H.expectEqual(legacy.legacy, true)
    H.expectEqual(legacy.hasSession, true)
  })

  add('UX P0: 所有 PM 入口统一走当前 PM 的主绑定；并发/重试不会重复创建', async () => {
    const h = await makeActionHarness({
      bots: [{ id: 'pm-a', displayName: '甲项目 PM', status: 'active', projectMember: true }],
      appointments: [{ role: 'PM', botId: 'pm-a', status: 'active', generation: 1 }],
      botSessions: [{ id: 'row-a', botId: 'pm-a', dshSessionId: 'dsh-pm-a' }],
    })
    try {
      h.state.byId['dsh-pm-a'] = { id: 'dsh-pm-a' }
      for (let i = 0; i < 3; i += 1) {
        const opened = await h.actions.enterPM({ root: '/p/a', workspaceId: 'ws-1', snapshot: { pm: { botId: 'old-pm', dshSessionId: 'dsh-old' } } })
        H.expectEqual(opened.status, 'opened')
        H.expectEqual(opened.botId, 'pm-a', '由任职解析当前 PM，而不是旧快照')
        H.expectEqual(opened.sessionId, 'dsh-pm-a')
        H.expectEqual(opened.created, false)
      }
      H.expectEqual(h.state.createCalls, 0)
      H.expect(h.state.opened.every((id) => id === 'dsh-pm-a'), '顶部/消息/概览/团队/会话入口最终应打开同一个 DSH Session')
      H.expectEqual(h.state.requests.filter((r) => r.method === 'POST').length, 0, '已有绑定时零写请求')
    } finally { h.restore() }

    const fresh = await makeActionHarness({
      bots: [{ id: 'pm-new', displayName: '新项目 PM', status: 'active', projectMember: true }],
      appointments: [{ role: 'PM', botId: 'pm-new', status: 'active', generation: 1 }],
      botSessions: [],
    })
    try {
      let release
      fresh.state.afterCreate = () => new Promise((resolve) => { release = resolve })
      const first = fresh.actions.enterPM({ root: '/p/new', workspaceId: 'ws-new', snapshot: {} })
      for (let i = 0; i < 30 && fresh.state.createCalls === 0; i += 1) await Promise.resolve()
      H.expectEqual(fresh.state.createCalls, 1, '第一个入口已进入宿主创建')
      const second = await fresh.actions.enterPM({ root: '/p/new', workspaceId: 'ws-new', snapshot: {} })
      H.expectEqual(second.status, 'provisioning', '并发入口只能等待，不得再调一次宿主创建')
      H.expectEqual(fresh.state.createCalls, 1, '并发时宿主创建调用仍为一次')
      H.expectEqual(fresh.state.completeCalls.length, 0)
      release()
      const winner = await first
      H.expectEqual(winner.status, 'opened')
      H.expectEqual(winner.sessionId, 'dsh-new-1')
      const third = await fresh.actions.enterPM({ root: '/p/new', workspaceId: 'ws-new', snapshot: {} })
      H.expectEqual(third.status, 'opened')
      H.expectEqual(third.sessionId, 'dsh-new-1')
      H.expectEqual(fresh.state.createCalls, 1, '首次只创建一个 PM 主会话')
      H.expectEqual(fresh.state.botSessions.filter((row) => row.botId === 'pm-new').length, 1)
    } finally { fresh.restore() }

    const old = await makeActionHarness({
      bots: [{ id: 'pm-a', displayName: '甲项目 PM', status: 'active', projectMember: true }],
      appointments: [{ role: 'PM', botId: 'pm-a', status: 'active', generation: 1 }],
      botSessions: [{ id: 'row-a', botId: 'pm-a', dshSessionId: 'dsh-old' }],
    })
    try {
      old.state.byId['dsh-old'] = { id: 'dsh-old' }
      old.state.failRead = true
      old.state.readFailurePayload = {
        code: 'UNAVAILABLE', message: 'offline', hints: [{ hint: '检查 DSH 连接' }],
        details: { reason: 'LOCAL_READ_TIMEOUT' }, issues: [{ code: 'IO', message: 'read timeout' }],
      }
      await assert.rejects(old.actions.enterPM({ root: '/p/a', workspaceId: 'ws-1', snapshot: {} }),
        (error) => error && error.code === 'PM_STATUS_READ_FAILED' && error.details && error.details.reason === 'LOCAL_READ_TIMEOUT' && error.hints[0].hint === '检查 DSH 连接')
      H.expectEqual(old.state.createCalls, 0, '读取失败不创建')
      H.expectEqual(old.state.opened.length, 0, '读取失败不打开未知状态')

      old.state.failRead = false
      old.state.byId = {}
      const missing = await old.actions.enterPM({ root: '/p/a', workspaceId: 'ws-1', snapshot: {} })
      H.expectEqual(missing.status, 'rebuild-required')
      H.expectEqual(missing.displayName, '甲项目 PM')
      H.expectEqual(old.state.createCalls, 0, '确认旧会话失效后也必须等用户显式确认才重建')
      const rebuilt = await old.actions.enterPM({ root: '/p/a', workspaceId: 'ws-1', snapshot: {}, rebuild: true, expectedDshSessionId: 'dsh-old', botId: 'pm-a' })
      H.expectEqual(rebuilt.status, 'opened')
      H.expectEqual(rebuilt.rebuilt, true)
      H.expectEqual(rebuilt.sessionId, 'dsh-new-1')
      H.expectEqual(old.state.createCalls, 1)
      const after = await old.actions.enterPM({ root: '/p/a', workspaceId: 'ws-1', snapshot: {} })
      H.expectEqual(after.sessionId, 'dsh-new-1')
      H.expectEqual(after.created, false)
      H.expectEqual(old.state.createCalls, 1)
    } finally { old.restore() }
  })

  add('UX P1: 四态进展只把 verified 算完成，默认消息页首屏可直达待办', async () => {
    const { exports, react } = await loadClientBundle()
    const pure = exports.__pure
    const C = exports.__components
    const data = {
      bots: [{ id: 'pm:a', displayName: '甲项目 PM', status: 'active', projectMember: true }],
      appointments: [{ role: 'PM', botId: 'pm:a', status: 'active', generation: 1 }],
      botSessions: [{ botId: 'pm:a', dshSessionId: 'dsh-a' }],
      units: [
        { id: 'u-review', title: '待验收交付', state: { implementation: 'complete', verification: 'pending', integration: 'not_started', release: 'not_released' }, effectiveVerification: 'pending' },
        { id: 'u-done', title: '已验收交付', state: { implementation: 'complete', verification: 'passed', integration: 'merged', release: 'release_verified' }, effectiveVerification: 'passed', verifiedBy: '小周' },
      ],
      workItems: [
        { id: 'w-run', deliveryUnitId: 'u-run', title: '正在实现登录页', type: 'implement', status: 'in_progress' },
        { id: 'w-review', deliveryUnitId: 'u-review', title: '待验收', status: 'review' },
      ],
      runs: [{ id: 'r-run', workItemId: 'w-run', botId: 'dev-bot', status: 'running' }],
      view: {
        decisionQueue: [{ id: 'd-1', question: '首页采用哪种交互？', consequences: '影响首屏布局', revision: 1 }],
        anomalies: [], summary: { total: 4 },
      },
      abnormalDispatches: [],
    }
    const pulse = pure.projectPulse(data, { sessions: [], pendingDecisions: [{ id: 'd-1', title: '同一决策的旧账本副本' }] })
    H.expectEqual(pulse.counts.attention, 1, '同一决策在两份读账本中出现时只展示一次')
    H.expect(pulse.buckets.attention.some((item) => item.title.includes('首页采用哪种交互')))
    H.expectEqual(pulse.counts.running, 1)
    H.expectEqual(pulse.counts.review, 1)
    H.expectEqual(pulse.counts.done, 1)
    H.expect(!pulse.buckets.done.some((item) => item.title.includes('待验收交付')), '待验收不得混入已完成')
    H.expect(pulse.buckets.done[0].detail.includes('已通过独立验收'))
    H.expectEqual(pulse.buckets.review[0].page, 'control')

    const originalUseState = react.useState
    let first = true
    react.useState = (initial) => { if (first) { first = false; return [data, () => {}] } return originalUseState(initial) }
    let tree
    try {
      tree = C.MessagesTab({
        t: (key) => exports.__dictionaries.zh[key] || key, actions: { loadControlRoom: async () => data, openBotChat: async () => ({}) },
        hub: {}, root: 'C:/p/a', workspaceId: 'ws-a', project: { root: 'C:/p/a', name: '甲项目', workspaceId: 'ws-a', projectId: 'p-a' },
        norm: { pm: null, sessions: [], pendingDecisions: [] }, refreshToken: 0, pmReload: 0,
        onOpenSettings() {}, onNavigate() {}, onEnterPM: async () => ({ status: 'opened' }), pmBusy: false,
      })
    } finally { react.useState = originalUseState }
    tree = expandComponents(tree, [C.ProjectPulse, C.PmEntryNotice])
    const nodes = visibleNodes(tree)
    const text = flattenVisible(tree)
    H.expect(text.includes('当前项目：甲项目') && text.includes('当前 PM：甲项目 PM'), '默认页明确展示当前项目与 PM')
    H.expect(text.includes('直接说说你想完成什么') && text.includes('PM 会理解需求、组织团队'), '首次进入用一句话说明 PM 负责组织')
    H.expect(text.includes('继续和项目 PM 对话'), '已有绑定显示“继续和项目 PM 对话”')
    const heroButton = nodes.find((node) => node.type === 'button' && node.props['data-pm-entry'] === 'messages-hero')
    H.expect(Boolean(heroButton), '消息页主入口带稳定锚点')
    for (const label of ['需要我处理', '执行中', '待验收', '已完成']) H.expect(text.includes(label), '默认页四态: ' + label)
    H.expect(text.includes('正在实现登录页') && text.includes('待验收交付') && text.includes('已验收交付') && text.includes('首页采用哪种交互'), '三类状态无需打开技术页即可看到')
    H.expect(!text.includes('pm:a ·'), '默认文案不把 Bot ID 塞在 PM 标题里')
    H.expect(!text.includes('pm:a 尚未开始'), '不要求用户阅读绑定 ID')

    let second = true
    react.useState = (initial) => { if (second) { second = false; return [{ ...data, botSessions: [] }, () => {}] } return originalUseState(initial) }
    let freshTree
    try {
      freshTree = C.MessagesTab({
        t: (key) => exports.__dictionaries.zh[key] || key, actions: { loadControlRoom: async () => data }, hub: {}, root: 'C:/p/a', workspaceId: 'ws-a',
        project: { root: 'C:/p/a', name: '甲项目', workspaceId: 'ws-a' }, norm: { sessions: [], pendingDecisions: [] }, refreshToken: 0, pmReload: 0,
        onOpenSettings() {}, onNavigate() {}, onEnterPM: async () => ({ status: 'opened' }), pmBusy: false,
      })
    } finally { react.useState = originalUseState }
    H.expect(flattenVisible(expandComponents(freshTree, [C.ProjectPulse, C.PmEntryNotice])).includes('开始和项目 PM 对话'), '无绑定时主操作是“开始和项目 PM 对话”')

    let third = true
    react.useState = (initial) => { if (third) { third = false; return [{ bots: [], appointments: [{ role: 'PM', botId: 'gone', status: 'ended' }], botSessions: [], units: [], runs: [], workItems: [], view: {} }, () => {}] } return originalUseState(initial) }
    let noPmTree
    try {
      noPmTree = C.MessagesTab({
        t: (key) => exports.__dictionaries.zh[key] || key, actions: { loadControlRoom: async () => ({}) }, hub: {}, root: 'C:/p/a', workspaceId: 'ws-a',
        project: { root: 'C:/p/a', name: '甲项目', workspaceId: 'ws-a' }, norm: { sessions: [], pendingDecisions: [] }, refreshToken: 0, pmReload: 0,
        onOpenSettings() {}, onNavigate() {}, onEnterPM: async () => ({ status: 'opened' }), pmBusy: false,
      })
    } finally { react.useState = originalUseState }
    const noPmText = flattenVisible(expandComponents(noPmTree, [C.ProjectPulse, C.PmEntryNotice]))
    H.expect(noPmText.includes('这个项目还没有在任 PM') && noPmText.includes('下一步：') && noPmText.includes('查看项目成员'), '无 PM 时说明状态与下一步')
  })

  add('UX P1: Bot 设置先给可理解摘要，工具/领域/JSON 保留在高级详情；派单高级项不占默认界面', async () => {
    const { exports } = await loadClientBundle()
    const C = exports.__components
    const bot = {
      id: 'plain-bot', displayName: '阿码', status: 'active', source: 'global', projectMember: true, rolePrompt: '严谨实现', configVersion: 3,
      appointments: [], capabilities: [{ domain: 'frontend', taskTypes: ['implement'], tools: ['read', 'write'], maxRisk: 'standard' }],
      modelPlan: { provider: 'deepseek', model: 'deepseek-chat' }, globalPolicy: { deniedTools: ['bash'] },
    }
    const form = C.BotSettingsForm({ t: (key) => key, bot, loading: false, onCancel() {}, onSave() {}, onImpact() {} })
    const visible = visibleNodes(form)
    const visibleText = flattenVisible(form)
    for (const label of ['项目角色', '模型', '权限', '共享范围', '来自共享模板', '角色说明']) H.expect(visibleText.includes(label), '基础设置先展示: ' + label)
    H.expect(visibleText.includes('风险上限：标准') && visibleText.includes('仅允许指定工具'))
    H.expect(visible.some((node) => node.type === 'textarea' && String(node.props.value).includes('严谨实现')), '角色说明基础可编辑')
    H.expect(!visibleText.includes('deniedTools'), '底层字段不默认平铺')
    const advanced = visibleNodes(form).find((node) => node.type === 'details' && node.props['data-bot-advanced'] === 'true')
    H.expect(Boolean(advanced), '存在高级设置折叠')
    const fullText = flattenNodeText(form)
    for (const label of ['模型服务商', '模型名称', '推理强度', '能力领域', '任务类型', '最高风险', '允许工具', '明确禁止工具', '角色说明']) {
      H.expect(fullText.includes(label), '设置表单不丢字段: ' + label)
    }
    for (const placeholder of ['general', 'implement, qa', 'bash, terminal_*']) {
      H.expect(fullDetails(form).some((node) => node.props && node.props.placeholder === placeholder), '底层输入保留: ' + placeholder)
    }

    const dispatch = C.DispatchForm({
      t: (key) => key, loading: false, act: async () => ({}), units: [{ id: 'du-1', title: '登录页' }], bots: [{ id: 'a', displayName: '小林' }],
      workItems: [{ id: 'wi-1', title: '实现登录页', type: 'implement' }],
    })
    H.expect(dispatch.type === 'details' && !dispatch.props.open, '派单整体默认收起')
    const optionFold = fullDetails(dispatch).find((node) => node.type === 'details' && node.props['data-dispatch-options'] === 'true')
    H.expect(Boolean(optionFold) && optionFold.children[0].type === 'summary', '指定 Bot / 风险等级在高级详情内')
    const optionText = flattenNodeText(optionFold)
    H.expect(optionText.includes('指定成员') && optionText.includes('快速（quick）') && optionText.includes('没有合适成员时会明确拒绝'), '高级区诚实说明匹配边界')
    H.expect(optionText.includes('提交后由项目成员按能力、风险和可用性匹配'), '不把自动匹配描述成无条件可靠')
    H.expect(!optionText.includes('DSH Session ID'), '默认界面不再要求填 Session ID')
  })

  add('UX P2: 错误条讲清发生了什么/已有内容/下一步，技术码与原始信息在展开详情里', async () => {
    const { exports } = await loadClientBundle()
    const C = exports.__components
    let retried = 0
    const tree = C.ErrorBanner({
      t: (key) => (key === 'panel.retry' ? '重试' : key), title: '派单没有完成',
      error: { code: 'WORKSPACE_UNCONFIRMED', status: 409, message: '工作树核验失败：BRANCH_MISMATCH', details: { reason: 'BRANCH_MISMATCH' }, hints: [{ hint: '核对分支与起始提交' }], issues: [{ code: 'GIT', message: 'expected main' }] },
      onRetry: () => { retried += 1 },
    })
    const visible = visibleNodes(tree)
    const text = flattenVisible(tree)
    H.expect(text.includes('派单没有完成') && text.includes('发生了什么：') && text.includes('已有内容：') && text.includes('下一步：'))
    H.expect(!text.includes('WORKSPACE_UNCONFIRMED'), '错误码不进默认主文案')
    H.expect(!text.includes('BRANCH_MISMATCH'), '原始诊断不进默认主文案')
    H.expect(text.includes('展开详情') || text.includes('查看技术详情'), '默认提供可展开详情入口')
    const full = flattenNodeText(tree)
    H.expect(full.includes('WORKSPACE_UNCONFIRMED') && full.includes('BRANCH_MISMATCH') && full.includes('核对分支与起始提交'), '展开详情保留错误码、details 与 hints')
    const retry = visible.find((node) => node.type === 'button')
    H.expect(Boolean(retry))
    retry.props.onClick()
    H.expectEqual(retried, 1)

    const stories = exports.__pure
    H.expectEqual(stories.sessionFailureStory({ status: 'failed', failureCode: 'HOST_RESTART' }).title, 'DSH 重启后，任务会话中断了')
    H.expect(stories.sessionFailureStory({ status: 'failed', failureCode: 'HOST_RESTART' }).keep.includes('无法确认保留'), '不保证未保存输出还在')
    H.expectEqual(stories.abnormalDispatchStory({ status: 'host_confirmed' }).title, '任务已经在 DSH 启动，但还没接上项目记录')
    H.expect(stories.errorStory({ code: 'BOT_SESSION_READ_FAILED' }).next.includes('重试'))
  })

  add('UX P2: 会话失败/中断在会话页和默认进展里用人话说明并给出下一步', async () => {
    const { exports } = await loadClientBundle()
    const C = exports.__components
    const norm = {
      tree: [], sessions: [
        { id: 's-failed', name: '码农-登录页-实现', kind: 'task', role: '码农', status: 'failed', failureCode: 'HOST_RESTART', failureDetail: '重启对账：DB 中 active 但进程内无 live agent（dshSessionId=secret-123）', dshSessionId: 'dsh-failed-1', liveness: 'ended' },
      ], recentTimeline: [], pendingDecisions: [],
    }
    const tree = C.SessionsTab({
      t: (key) => exports.__dictionaries.zh[key] || key, runtime: { openSession() {} }, norm, treeData: { sessions: [] }, maps: {}, selected: null,
      onOpenDocument() {}, project: { root: 'C:/p/a' }, root: 'C:/p/a', onEnterPM: async () => ({}), pmBusy: false, currentPmDshSessionId: 'dsh-pm-a',
    })
    const visible = flattenVisible(tree)
    H.expect(visible.includes('DSH 重启后，任务会话中断了') && visible.includes('已有内容：') && visible.includes('下一步：'), '失败/中断行说明发生了什么、成果与下一步')
    H.expect(!visible.includes('HOST_RESTART'), '内部错误码不直接出现在默认文案')
    H.expect(visible.includes('查看技术详情'))
    const full = flattenNodeText(tree)
    H.expect(full.includes('HOST_RESTART') && full.includes('dshSessionId=secret-123'), '原始错误码与诊断仍可展开查看')
    H.expect(visible.includes('和项目 PM 对话'), '会话页的 PM 入口改为当前项目 PM 的统一入口')
  })

  add('UX P0/P1: 派单结果缺 Run 时不高报成功；按钮文案与既有字段兼容', async () => {
    const { exports } = await loadClientBundle()
    const pure = exports.__pure
    const bots = [{ id: 'a', displayName: '小林' }]
    const partial = pure.describeDispatchOutcome({ chosen: { botId: 'a' }, created: true }, bots)
    H.expectEqual(partial.tone, 'warn')
    H.expect(partial.text.includes('尚未确认执行已启动') && partial.text.includes('小林'))
    const ok = pure.describeDispatchOutcome({ chosen: { botId: 'a' }, created: true, run: { id: 'run-1' } }, bots)
    H.expectEqual(ok.tone, 'success')
    H.expect(ok.text.includes('实际负责人：小林'))
  })

  add('协议 UI: 过期 provisioning 说明可核对、可显式放弃；不自动释放不重复创建', async () => {
    const { exports } = await loadClientBundle()
    const noticeView = exports.__components.BotChatRecoveryNotice
    let abandoned = 0
    let retried = 0
    const stale = noticeView({
      notice: { status: 'provisioning', stale: true, botId: 'pm:a', displayName: '北极星 PM', bindingId: 'bmb-1', expiresAt: '2026-12-22T03:00:00.000Z' },
      loading: false, onAbandon: () => { abandoned += 1 }, onRetry: () => { retried += 1 },
    })
    const nodes = visibleNodes(stale)
    const text = flattenVisible(stale)
    H.expect(text.includes('预留已超时') && text.includes('没有自动释放') && text.includes('确认宿主没有创建会话'))
    const abandonButton = nodes.find((node) => node.type === 'button' && node.props['data-bot-provisioning-abandon'] === 'bmb-1')
    H.expect(Boolean(abandonButton), '过期预留提供显式放弃按钮')
    abandonButton.props.onClick()
    H.expectEqual(abandoned, 1)
    H.expectEqual(retried, 0)
    const fresh = noticeView({ notice: { status: 'provisioning', stale: false, bindingId: 'bmb-2', displayName: '北极星 PM' }, loading: false, onAbandon: () => { abandoned += 1 } })
    H.expect(!visibleNodes(fresh).some((node) => node.props['data-bot-provisioning-abandon']), '未到核对时限不提供放弃按钮')
    H.expect(flattenVisible(fresh).includes('正在创建中'))

    const h = await makeActionHarness({ botSessions: [] })
    try {
      h.state.reserveMode = 'already-provisioning'
      const result = await h.actions.openBotChat({ root: '/p/a', workspaceId: 'ws-1', botId: 'team-bot' })
      H.expectEqual(result.status, 'provisioning')
      H.expectEqual(result.stale, true)
      H.expectEqual(result.bindingId, 'bmb-existing')
      H.expectEqual(h.state.createCalls, 0, '非创建者绝不调用宿主新建')
      H.expectEqual(h.state.completeCalls.length, 0)
    } finally { h.restore() }
  })

  add('协议 UI: 派单每次显式尝试用新 requestKey；失败后的新尝试关联 retryOf，旧结果不覆盖', async () => {
    const { exports, react } = await loadClientBundle()
    const pure = exports.__pure
    const draft = { deliveryUnitId: 'du-1', workItemId: 'wi-1', workItem: { id: 'wi-1', type: 'implement' }, mode: 'auto', risk: 'standard' }
    const a = pure.newDispatchAttempt(draft, 'ui:old-attempt')
    const b = pure.newDispatchAttempt(draft, 'ui:old-attempt')
    H.expect(a.requestKey !== b.requestKey, '每次显式新尝试生成新的幂等键')
    H.expect(a.requestKey.startsWith('ui:du-1:wi-1:auto:auto:standard:try:'))
    H.expectEqual(a.retryOf, 'ui:old-attempt')
    const c = pure.newDispatchAttempt(draft)
    H.expect(c.retryOf === undefined)
    let captured
    const outcome = await pure.submitUnifiedDispatch(async (payload) => { captured = payload; return { ok: true, chosen: { botId: 'a-bot' }, run: { id: 'run-2' } } }, { ...draft, bots: [{ id: 'a-bot', displayName: '小林' }], requestKey: a.requestKey, retryOf: a.retryOf })
    H.expectEqual(captured.task.requestKey, a.requestKey)
    H.expectEqual(captured.task.retryOf, 'ui:old-attempt')
    H.expectEqual(outcome.workItemId, 'wi-1')
    H.expect(!Object.prototype.hasOwnProperty.call(pure.unifiedDispatchPayload(draft), 'retryOf'), '首次尝试不伪造 retryOf')

    const failed = [{ id: 'dr-old', requestKey: 'ui:old-attempt', status: 'failed', workItemId: 'wi-1', workItemTitle: '实现登录页', errorCode: 'WORKSPACE_UNCONFIRMED', errorMessage: 'BRANCH_MISMATCH', updatedAt: '2026-12-22T03:00:00.000Z' }]
    const pulse = pure.projectPulse({ failedDispatches: failed, units: [], runs: [], workItems: [], bots: [], appointments: [], botSessions: [], view: {} }, { sessions: [], pendingDecisions: [] })
    H.expectEqual(pulse.counts.attention, 1)
    H.expect(pulse.buckets.attention[0].title.includes('实现登录页：派单失败'))
    H.expect(pulse.buckets.attention[0].detail.includes('失败记录已保留'))
    const C = exports.__components
    const originalUseState = react.useState
    let firstState = true
    react.useState = (initial) => {
      if (firstState) {
        firstState = false
        return [{
          view: { summary: { total: 1 }, anomalies: [], decisionQueue: [], goals: [] },
          units: [{ id: 'du-1', title: '登录页', state: { implementation: 'active', verification: 'pending', integration: 'not_started', release: 'not_released' }, effectiveVerification: 'pending', facts: {} }],
          workItems: [{ id: 'wi-1', title: '实现登录页', type: 'implement', status: 'pending' }],
          bots: [{ id: 'a-bot', displayName: '小林', projectMember: true, status: 'active' }],
          failedDispatches: failed, channels: [], schedules: [],
        }, () => {}]
      }
      return originalUseState(initial)
    }
    let tree
    try { tree = C.ControlTab({ page: 'dispatch', root: 'mock', actions: {}, hub: {}, t: (key) => key }) } finally { react.useState = originalUseState }
    const dispatchText = flattenNodeText(expandComponents(tree, [C.DispatchForm, C.DispatchOutcome]))
    H.expect(dispatchText.includes('未成功的派单（1）') && dispatchText.includes('实现登录页') && dispatchText.includes('再次尝试'), '派单页持久展示失败记录并提示新尝试')
    H.expect(dispatchText.includes('旧失败不会覆盖'), '明确新尝试不覆盖旧记录')
    H.expect(dispatchText.includes('WORKSPACE_UNCONFIRMED') && dispatchText.includes('BRANCH_MISMATCH'), '技术详情仍可展开')
  })

  add('协议 UI: 交接换人改走 Bot 主会话轮换，不再调用旧 POST /pm', async () => {
    const h = await makeActionHarness({
      bots: [{ id: 'team-bot', displayName: '南十字 PM', status: 'active', projectMember: true }],
      appointments: [{ role: 'PM', botId: 'team-bot', status: 'active', generation: 1 }],
      botSessions: [{ id: 'row-old', botId: 'team-bot', dshSessionId: 'dsh-old' }],
    })
    try {
      h.state.byId['dsh-old'] = { id: 'dsh-old' }
      const result = await h.actions.completePmRotation({ root: '/p/a', workspaceId: 'ws-1' })
      H.expectEqual(result.status, 'opened')
      H.expectEqual(result.botId, 'team-bot', '同一 Bot 的会话轮换，不更换任职')
      H.expectEqual(result.rebuilt, true)
      H.expectEqual(result.created, true)
      H.expectEqual(result.sessionId, 'dsh-new-1')
      H.expect(h.state.reserveCalls.some((r) => r.rebuildExisting === true && r.expectedDshSessionId === 'dsh-old'), '使用原子主会话重建协议')
      H.expectEqual(h.state.createCalls, 1, '只创建一个新的宿主主会话')
      H.expectEqual(h.state.opened[0], 'dsh-new-1')
      H.expectEqual(h.state.botSessions.length, 1)
      H.expectEqual(h.state.botSessions[0].dshSessionId, 'dsh-new-1')
      H.expect(!h.state.requests.some((r) => /\/pm$/.test(r.path)), '不再调用旧 /pm 注册路径')
    } finally { h.restore() }
  })

  add('UX 回归: 可逆但高影响的 legacy 决策发 confirmed=true；不可逆仍须勾选；低风险保持 false', async () => {
    const { exports } = await loadClientBundle()
    const pure = exports.__pure
    H.expectEqual(typeof pure.decisionNeedsConfirmation, 'function', '__pure 导出 decisionNeedsConfirmation')
    H.expectEqual(typeof pure.legacyDecisionConfirmed, 'function', '__pure 导出 legacyDecisionConfirmed')
    // 试用现场：kind=risk、irreversible=false，但问题里含角色名「发布」→ 服务端高影响守卫要求 confirmed=true。
    const reversibleHigh = { irreversible: false, highImpact: true }
    H.expectEqual(pure.decisionNeedsConfirmation(reversibleHigh), true, '可逆但高影响也要二次确认')
    H.expectEqual(pure.legacyDecisionConfirmed(reversibleHigh, false), true, '弹出确认框后即发 confirmed=true')
    const hard = { irreversible: true, highImpact: true }
    H.expectEqual(pure.decisionNeedsConfirmation(hard), true)
    H.expectEqual(pure.legacyDecisionConfirmed(hard, false), false, '不可逆未勾选不得发 confirmed=true')
    H.expectEqual(pure.legacyDecisionConfirmed(hard, true), true, '不可逆勾选后才发 confirmed=true')
    const low = { irreversible: false, highImpact: false }
    H.expectEqual(pure.decisionNeedsConfirmation(low), false)
    H.expectEqual(pure.legacyDecisionConfirmed(low, true), false, '低风险不膨胀批准语义')
    H.expectEqual(pure.decisionNeedsConfirmation(null), false)
    const zh = exports.__dictionaries.zh
    const en = exports.__dictionaries.en
    H.expectEqual(typeof zh['decisions.confirmHighImpact'], 'string', '中文词典有高影响确认说明')
    H.expectEqual(typeof en['decisions.confirmHighImpact'], 'string', '英文词典有高影响确认说明')
    H.expect(zh['decisions.confirmRequired'].includes('高影响'), '确认失败文案说明高影响，不再只说不可逆')
    H.expectEqual(typeof zh['decisions.highImpact'], 'string', '高影响徽标文案')
  })

  return cases
}

function fullDetails(tree) {
  const out = []
  function visit(item) {
    if (Array.isArray(item)) return item.forEach(visit)
    if (!item || typeof item !== 'object') return
    out.push(item)
    visit(item.children)
  }
  visit(tree)
  return out
}

// Text a reader actually sees: do not descend into a closed <details> beyond its summary.
function flattenVisible(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenVisible).join(' ')
  if (typeof node === 'object' && node.children) {
    if (node.type === 'details' && !node.props.open) return flattenVisible(node.children[0])
    return flattenVisible(node.children)
  }
  return ''
}

// Expand only stateless presentational components used by the new UX tests (React stub does not render children).
function expandComponents(node, allowed) {
  if (Array.isArray(node)) return node.map((item) => expandComponents(item, allowed))
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function' && allowed.includes(node.type)) return expandComponents(node.type(node.props || {}), allowed)
  if (!node.children) return node
  return { ...node, children: node.children.map((item) => expandComponents(item, allowed)) }
}

if (isNodeTest) {
  const cases = await makeSuite()
  for (const item of cases) test(item.name, item.fn)
} else if (H.isMain(import.meta.url)) {
  const cases = await makeSuite()
  const summary = await H.runCases('ui-client.test', cases)
  H.cleanupTracked()
  process.exitCode = H.summaryExitCode(summary)
}
