// PM 轮换（ADR-0005）单测：
// - 旧 PM 自动归档（archived），任意时刻恰好一个 active
// - 没写交接时自动生成确定性交接；PM 写过新鲜的优先用它的
// - 新 PM 首步 L2 注入交接
// - session_rotate_pm 工具：写交接 + 事件 + 轮换计数
// 运行：node --test --test-isolation=none workbench/tests/unit/pm-rotation.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as docs from '../../host/docs.js'
import * as project from '../../host/project.js'
import * as pmRotation from '../../host/pm-rotation.js'
import { compileContext } from '../../host/context.js'
import { sessionRotatePm } from '../../host/tools/pm-rotation-tools.js'
import { resetActorCache } from '../../host/orchestration.js'

const HERE = dirname(fileURLToPath(import.meta.url))

// 注意：本测试**刻意不 import tools/index.js**。
// 理由（ADR-0005 §协调）：旁边会话正在同时改 task-tools.js / pm-tools.js 等工具文件，
// import 整个工具注册层会被它们的「中间态」拖挂（实测踩到 task-tools.js 缺 N 导入）。
// 这里只测本模块契约：直接调工具 spec 的 execute + 断言 actors 白名单。
function createEnv() {
  const root = mkdtempSync(join(HERE, '.tmp-pmrot-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-rot', projectName: '轮换测试', root })
  const ctx = {
    // 故意不提供 workspaceRegistry：验证「DSH 归档失败」不会影响 DB 轮换
    get: () => undefined,
    logger: { info: () => {}, warn: () => {} },
    on: () => {},
    effect: (fn) => { const disposer = fn(); return typeof disposer === 'function' ? disposer : () => {} },
  }
  const registry = {
    rootForWorkspace: () => ({ workspaceId: 'ws-1', root, title: '工作区' }),
    open: () => db,
    ensure: () => db,
    listProjects: () => [{ workspaceId: 'ws-1', root, title: '工作区', exists: true, initialized: true }],
    projectJson: () => ({ exportMap: {} }),
    closeAll: () => {},
  }
  const bus = { emit: () => {}, subscribe: () => () => {} }
  const deps = { ctx, registry, bus, store, docs }
  resetActorCache()
  function dispose() {
    resetActorCache()
    try { db.close() } catch (error) { /* closed */ }
    try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* best effort */ }
  }
  return { root, db, ctx, registry, bus, deps, dispose }
}

/** 与 register.js 的 resolveActor 同形：够工具 execute 用即可。 */
function pmActorFor(env, dshSessionId) {
  const row = store.listSessions(env.db, { kind: 'pm', status: 'active' }).find((item) => item.dshSessionId === dshSessionId)
  return {
    kind: 'pm',
    dshSessionId,
    root: env.root,
    db: env.db,
    role: 'PM',
    name: row ? row.name : store.PM_SESSION_NAME,
    session: row,
  }
}

function activePmRows(db) {
  return db.db.prepare("SELECT * FROM sessions WHERE project_id = ? AND kind = 'pm' AND status = 'active'").all(db.projectId)
}

function allPmRows(db) {
  return db.db.prepare("SELECT * FROM sessions WHERE project_id = ? AND kind = 'pm' ORDER BY started_at ASC").all(db.projectId)
}

function agentFor(sessionId, cwd, preset) {
  return { session: { id: sessionId, header: { cwd, agentPreset: preset } } }
}

test('ADR-0005 首次绑定 PM：不生成交接（没有上一任）', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  project.initProject(env.registry, { workspaceId: 'ws-1' })
  const bound = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  assert.equal(bound.name, store.PM_SESSION_NAME)
  assert.equal(bound.status, 'active')
  assert.deepEqual(bound.archivedPrevious, [], '首次绑定没有上一任')
  assert.equal(bound.handover, undefined, '首次绑定不该写交接')
  assert.equal(allPmRows(env.db).length, 1)
  assert.equal(activePmRows(env.db).length, 1)
})

test('ADR-0005 换 PM：旧 PM 自动归档为 archived，且任意时刻恰好一个 active', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  project.initProject(env.registry, { workspaceId: 'ws-1' })
  const first = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  const second = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-2', reason: '上下文吃紧' })

  const actives = activePmRows(env.db)
  assert.equal(actives.length, 1, '任意时刻只能有一个 active PM')
  assert.equal(actives[0].dsh_session_id, 'dsh-pm-2', '新的那个是 active')

  const rows = allPmRows(env.db)
  const oldRow = rows.find((row) => row.id === first.id)
  // 状态值仍是 'ended'（DB 触发器只放行 5 个值，见 ADR-0005 §4）；
  // 归档语义由 context_json.archived + 事件 payload.archived 承载。
  assert.equal(oldRow.status, 'ended', '旧 PM 必须让位（ended）')
  assert.ok(oldRow.ended_at, '让位要写 ended_at')
  assert.equal(JSON.parse(oldRow.context_json).archived, true, 'context 里要标 archived')
  assert.equal(JSON.parse(oldRow.context_json).supersededBy, 'dsh-pm-2')
  assert.equal(second.archivedPrevious.length, 1)
  assert.equal(second.archivedPrevious[0].dshSessionId, 'dsh-pm-1', '要把旧 DSH 会话 id 交给调用方去归档')

  // 事件：旧 PM 的 session/end 带 status=archived + reason=pm rotated；还有 session/handover
  const endEvent = env.db.db.prepare("SELECT * FROM events WHERE kind = 'session/end' AND subject_id = ?").get(first.id)
  assert.ok(endEvent, '必须写 session/end 事件')
  const endPayload = JSON.parse(endEvent.payload_json)
  assert.equal(endPayload.archived, true, '事件里必须能看出这是轮换归档，不是普通结束')
  assert.equal(endPayload.reason, 'pm rotated')
  assert.equal(endPayload.supersededBy, 'dsh-pm-2')
  const handoverEvent = env.db.db.prepare("SELECT * FROM events WHERE kind = 'session/handover'").get()
  assert.ok(handoverEvent, '必须写 session/handover 事件')
  const handoverPayload = JSON.parse(handoverEvent.payload_json)
  assert.equal(handoverPayload.to, 'dsh-pm-2')
  assert.equal(handoverPayload.handoverSource, 'none', 'PM 没写过交接时**不再自动生成**空模板（用户判定「太简陋」）')
  assert.equal(handoverPayload.rotation, 1)
  assert.equal(env.db.db.prepare("SELECT COUNT(*) AS c FROM documents WHERE logical_key = 'handoff/pm-handover'").get().c, 0, '没写就是没有，不造假')
})

test('ADR-0005 没写交接：不生成假模板，L2 明确警示「先复核再动手」', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  project.initProject(env.registry, { workspaceId: 'ws-1' })
  project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  const sliceA = store.createSlice(env.db, { key: 'gateway', title: '网关计费', type: 'workitem' })
  store.updateSliceStatus(env.db, { id: sliceA.id, status: 'in_progress' })

  const bound = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-2' })
  assert.equal(bound.handover, undefined, '没有交接就不该给出 handover 对象')
  assert.equal(env.db.db.prepare("SELECT COUNT(*) AS c FROM documents WHERE logical_key = 'handoff/pm-handover'").get().c, 0)

  const compiled = compileContext(env.db, { roleKind: 'pm', includeL1: true, includeL2: true })
  assert.match(compiled.parts.l2, /上一任没有留下交接/, 'L2 必须明说没交接')
  assert.match(compiled.parts.l2, /先向用户确认口径/, '并给出行动规则')
})

test('ADR-0005 PM 自己写过交接（比上一任开始更新）→ 用它的，不覆盖', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  project.initProject(env.registry, { workspaceId: 'ws-1' })
  project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  // 模拟 PM 用工具写了交接
  let written
  env.db.tx(() => {
    written = pmRotation.writeHandover(env.db, { store: env.deps.store, docs: env.deps.docs }, {
      text: '下一步：把 S4 门禁过掉；卡点：oss 凭据没配；用户说先别动插件。',
      fromName: store.PM_SESSION_NAME,
      rotation: 1,
      authorSession: 'dsh-pm-1',
    })
  })
  const bound = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-2' })
  assert.ok(bound.handover, 'PM 写了新鲜交接，bind 必须带上它')
  assert.equal(bound.handover.source, 'pm', 'PM 写了新鲜交接就用它的')
  assert.equal(bound.handover.docId, written.docId)
  const doc = docs.findDocumentByLogicalKey(env.db, pmRotation.HANDOVER_LOGICAL_KEY)
  const latest = docs.getDocVersion(env.db, doc.id, doc.currentVersion)
  assert.match(latest.content, /oss 凭据没配/, 'PM 的自由文本必须保留')
  assert.match(latest.content, /先别动插件/)
})

test('ADR-0005 新 PM 首步 L2 注入交接（且挤压「最近事件」省预算）', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  project.initProject(env.registry, { workspaceId: 'ws-1' })
  project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  env.db.tx(() => {
    pmRotation.writeHandover(env.db, { store: env.deps.store, docs: env.deps.docs }, {
      sections: {
        status: 'gateway 切片待验收。',
        constraints: ['「CI 红不算绿」→ 先修 CI'],
        next: ['验收 gateway 切片'],
      },
      fromName: store.PM_SESSION_NAME, rotation: 1, authorSession: 'dsh-pm-1',
    })
  })
  project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-2' })
  const compiled = compileContext(env.db, { roleKind: 'pm', includeL1: true, includeL2: true })
  assert.match(compiled.parts.l2, /PM 交接/, 'L2 必须带交接')
  assert.match(compiled.parts.l2, /CI 红不算绿/, '§1 硬约束要进 L2 摘要')
  assert.match(compiled.parts.l2, /在办切片/, '在办切片仍在')
  assert.ok(compiled.used <= 2000, '总注入不得超硬上限，实际 ' + compiled.used)
})

test('ADR-0005 同一 DSH 会话重复绑定：不会把自己归档（幂等）', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  project.initProject(env.registry, { workspaceId: 'ws-1' })
  const first = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  const again = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  assert.equal(again.id, first.id, '同会话重绑到同一行')
  assert.deepEqual(again.archivedPrevious, [], '不能把自己当上一任归档')
  assert.equal(activePmRows(env.db).length, 1)
  assert.equal(store.getSession(env.db, first.id).status, 'active')
})

test('ADR-0005 session_rotate_pm：写交接 + session/rotate 事件 + 轮换计数 + 只有 PM 能调', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  project.initProject(env.registry, { workspaceId: 'ws-1' })
  project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  const actor = pmActorFor(env, 'dsh-pm-1')
  // 白名单在注册层（register.js 的 actors 过滤）执行；这里断言声明本身。
  assert.deepEqual(sessionRotatePm.actors, ['pm'], '只有 PM 能用')
  assert.equal(sessionRotatePm.name, 'session_rotate_pm')

  const result = await sessionRotatePm.execute({ handoff: '下一步：过 S4 门禁。卡点：等凭据。', reason: '上下文吃紧' }, {}, actor, env.deps)
  assert.ok(result.handover.docId)
  assert.equal(result.handover.version, 1)
  assert.equal(result.handover.rotation, 1)
  assert.ok(Array.isArray(result.next) && result.next.length > 0, '要告诉 PM 下一步怎么做')
  assert.ok(result.next.some((line) => line.includes('进入 PM 对话')), '要指引用户去开新 PM')
  assert.ok(result.autoFacts && result.autoFacts.slices, '要回显系统自动写进去的事实')

  const ev = env.db.db.prepare("SELECT * FROM events WHERE kind = 'session/rotate'").get()
  assert.ok(ev, '必须写 session/rotate 事件')
  const payload = JSON.parse(ev.payload_json)
  assert.equal(payload.rotation, 1)
  assert.equal(payload.reason, '上下文吃紧')
  assert.equal(env.db.getMeta('pm.rotation'), '1')

  // 再调一次 → 交接进 v2，轮换计数 +1
  const again = await sessionRotatePm.execute({ handoff: '再补一条：别忘了跑 replay。' }, {}, actor, env.deps)
  assert.equal(again.handover.version, 2, '同一交接文档写新版本（只增不改）')
  assert.equal(again.handover.rotation, 2)

  // 缺 handoff → 拒绝
  await assert.rejects(
    () => sessionRotatePm.execute({}, {}, actor, env.deps),
    (error) => {
      assert.equal(error && error.code, 'INVALID')
      return true
    },
  )
})

test('ADR-0005 archiveDshSession：服务缺失/会话未知都降级，不抛异常', async () => {
  const none = await pmRotation.archiveDshSession({ get: () => undefined }, 'session-x')
  assert.equal(none.archived, false)
  assert.equal(none.reason, 'no-service')
  const empty = await pmRotation.archiveDshSession(null, 'session-x')
  assert.equal(empty.archived, false)
  assert.equal(empty.reason, 'no-service')
  // 有活动 + 没有活子会话 → 才可以带 stopActivity 重试（停的是它自己）
  const calls = []
  const ws = {
    async archiveSession(id, options) {
      calls.push({ id, options })
      if (!options || options.stopActivity !== true) {
        const error = new Error('active')
        throw Object.assign(error, { name: 'WorkspaceActiveSessionError' })
      }
    },
  }
  const okCtx = {
    get: (name) => (name === 'workspaceRegistry' ? ws : undefined),
    subagents: { listChildren: async () => [] },
  }
  const retried = await pmRotation.archiveDshSession(okCtx, 'session-y')
  assert.equal(retried.archived, true, '无子会话时 ACTIVE 可带 stopActivity 重试')
  assert.equal(retried.stopped, true)

  // 有活子会话 → 绝不 stop（否则会杀掉正在干活的任务会话）
  const withKids = {
    get: (name) => (name === 'workspaceRegistry' ? ws : undefined),
    subagents: { listChildren: async () => [{ id: 'child-1' }] },
  }
  const guarded = await pmRotation.archiveDshSession(withKids, 'session-z')
  assert.equal(guarded.archived, false)
  assert.equal(guarded.reason, 'has-live-children')
  assert.ok(Array.isArray(guarded.children) && guarded.children.length === 1)

  // 判定不出来（没有 subagents 服务）→ 也不 stop，按「可能有活」处理
  const unknown = await pmRotation.archiveDshSession({ get: (name) => (name === 'workspaceRegistry' ? ws : undefined) }, 'session-w')
  assert.equal(unknown.archived, false)
  assert.equal(unknown.reason, 'active-unknown-children')
})

test('ADR-0005 端到端：session/created 触发时真的去归档上一任的 DSH 会话', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  // 给 ctx 一个假的 workspaceRegistry：只在 get('workspaceRegistry') 时返回
  const archived = []
  env.ctx.get = (name) => (name === 'workspaceRegistry'
    ? { async archiveSession(id, options) { archived.push({ id, options }) } }
    : undefined)
  // 新语义：ACTIVE 时会先查有没有活着的子会话；没有才允许带 stopActivity 归档。
  env.ctx.subagents = { listChildren: async () => [] }
  const { registerSessionHooks } = await import('../../host/session-hooks.js')
  const listeners = {}
  env.ctx.on = (name, handler) => { (listeners[name] = listeners[name] || []).push(handler) }
  registerSessionHooks(env.ctx, env.registry, env.bus)
  project.initProject(env.registry, { workspaceId: 'ws-1' })

  const pm1 = { id: 'dsh-pm-a', header: { cwd: env.root, agentPreset: 'project-office' } }
  listeners['session/created'][0](pm1)
  assert.equal(activePmRows(env.db).length, 1)
  assert.deepEqual(archived, [], '第一个 PM 没有上一任，不该归档任何东西')

  const pm2 = { id: 'dsh-pm-b', header: { cwd: env.root, agentPreset: 'project-office' } }
  listeners['session/created'][0](pm2)
  // 归档是异步 fire-and-forget：等两个宏任务
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(activePmRows(env.db).length, 1, '任意时刻只有一个 active PM')
  assert.equal(activePmRows(env.db)[0].dsh_session_id, 'dsh-pm-b')
  assert.deepEqual(archived.map((item) => item.id), ['dsh-pm-a'], '必须真归档上一任的 DSH 会话')
  assert.equal(archived[0].options, undefined, '普通归档不带 stopActivity（归档的是别人，不是自己）')

  // 新 PM 的 L2 首步必须带交接
  const compiled = compileContext(env.db, { roleKind: 'pm', includeL1: true, includeL2: true })
  assert.match(compiled.parts.l2, /PM 交接/, '新 PM 首步要读到交接')
})

test('ADR-0005 复活曾被归档的 PM 行：必须清掉 archived 标记', (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  project.initProject(env.registry, { workspaceId: 'ws-1' })
  const first = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-2' })
  // 第一个 PM 现在带 archived 标记
  assert.equal(JSON.parse(store.getSession(env.db, first.id).contextJson || '{}').archived === true
    || JSON.parse(env.db.db.prepare('SELECT context_json FROM sessions WHERE id = ?').get(first.id).context_json).archived, true)
  // 用户切回旧 PM（复活它）→ archived 必须被清掉，同时它会归档刚才那个
  const revived = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-1' })
  const ctx = JSON.parse(env.db.db.prepare('SELECT context_json FROM sessions WHERE id = ?').get(revived.id).context_json)
  assert.equal(ctx.archived, undefined, '复活的 PM 不能还标着 archived')
  assert.equal(ctx.supersededBy, undefined)
  assert.equal(activePmRows(env.db).length, 1)
  assert.equal(activePmRows(env.db)[0].dsh_session_id, 'dsh-pm-1', '切回的那个是 active')
})

test('ADR-0005 §2.5 上下文压力读数：ok / warn / critical 三档，无窗口时不报警', () => {
  pmRotation.resetPressure()
  assert.equal(pmRotation.readPressure('nope'), null)
  // 有 usage 但还没有模型窗口 → 无法算百分比 → ok（不误报）
  pmRotation.noteUsage('s1', { inputTokens: 5000, cacheReadTokens: 0 })
  let p = pmRotation.readPressure('s1')
  assert.equal(p.tokens, 5000)
  assert.equal(p.percent, undefined)
  assert.equal(p.level, 'ok')
  // 补上窗口：60% → ok
  pmRotation.noteContextWindow('s1', 100000)
  pmRotation.noteUsage('s1', { inputTokens: 30000, cacheReadTokens: 30000 })
  p = pmRotation.readPressure('s1')
  assert.equal(p.tokens, 60000)
  assert.equal(Math.round(p.percent * 100), 60)
  assert.equal(p.level, 'ok')
  // 70% → warn
  pmRotation.noteUsage('s1', { inputTokens: 10000, cacheReadTokens: 60000 })
  assert.equal(pmRotation.readPressure('s1').level, 'warn')
  // 85% → critical
  pmRotation.noteUsage('s1', { inputTokens: 5000, cacheReadTokens: 80000 })
  assert.equal(pmRotation.readPressure('s1').level, 'critical')
  // 缓存写也计入真实上下文（不能只算 inputTokens —— 那正是 ADR-0004 踩过的坑）
  pmRotation.resetPressure()
  pmRotation.noteContextWindow('s2', 100000)
  pmRotation.noteUsage('s2', { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 90000 })
  assert.equal(pmRotation.readPressure('s2').tokens, 90100)
  pmRotation.resetPressure()
})

test('ADR-0005 §2.5 面板数据：/snapshot 带上 pmPressure（session/event 观测 → 快照可见）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  pmRotation.resetPressure()
  t.after(() => pmRotation.resetPressure())
  const { registerSessionHooks } = await import('../../host/session-hooks.js')
  const { buildSnapshot } = await import('../../host/snapshot.js')
  const listeners = {}
  env.ctx.on = (name, handler) => { (listeners[name] = listeners[name] || []).push(handler) }
  registerSessionHooks(env.ctx, env.registry, env.bus)
  project.initProject(env.registry, { workspaceId: 'ws-1' })
  const pmSession = { id: 'dsh-pm-p', header: { cwd: env.root, agentPreset: 'project-office' } }
  listeners['session/created'][0](pmSession)

  // 还没有任何 usage → snapshot.pmPressure 为 null（不显示报警，也不报错）
  let snap = buildSnapshot(env.db, { root: env.root })
  assert.equal(snap.pmPressure, null)

  // 模拟两步：先给窗口，再给 usage
  listeners['session/event'][0](pmSession, { type: 'request/context', data: { contextWindow: 100000 } })
  listeners['session/event'][0](pmSession, { type: 'assistant/message', data: { usage: { inputTokens: 2000, cacheReadTokens: 70000 } } })
  snap = buildSnapshot(env.db, { root: env.root })
  assert.ok(snap.pmPressure, '快照必须带 pmPressure')
  assert.equal(snap.pmPressure.tokens, 72000)
  assert.equal(Math.round(snap.pmPressure.percent * 100), 72)
  assert.equal(snap.pmPressure.level, 'warn', '72% 应为 warn（按钮变琥珀）')

  // 非 PM 会话的 usage 不影响 PM 读数
  const other = { id: 'dsh-task-p', header: { cwd: env.root, agentPreset: 'project-task' } }
  listeners['session/event'][0](other, { type: 'assistant/message', data: { usage: { inputTokens: 999999 } } })
  assert.equal(buildSnapshot(env.db, { root: env.root }).pmPressure.tokens, 72000)
})

test('ADR-0005 §2.6 轮换接手：给新 PM 投递开场消息（否则用户看到空白会话 = 以为没交接）', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  pmRotation.resetPressure()
  t.after(() => pmRotation.resetPressure())
  const { registerSessionHooks } = await import('../../host/session-hooks.js')
  const listeners = {}
  env.ctx.on = (name, handler) => { (listeners[name] = listeners[name] || []).push(handler) }
  // 让 wakePm 找得到 live agent：收集它要投递的文本
  const delivered = []
  env.ctx.agents = {
    list: () => [],
    get: (id) => ({ status: 'idle', followup: (message) => { delivered.push({ id, text: message.content[0].text }) } }),
  }
  registerSessionHooks(env.ctx, env.registry, env.bus)
  project.initProject(env.registry, { workspaceId: 'ws-1' })

  // 第一个 PM：没有上一任 → 不该有开场消息
  listeners['session/created'][0]({ id: 'dsh-pm-a', header: { cwd: env.root, agentPreset: 'project-office' } })
  assert.equal(delivered.length, 0, '首次建 PM 不投递接手开场消息')
  // 让「上一任」留下一份交接，否则新语义下不会发开场消息（没有交接就不假装有）
  env.db.tx(() => {
    pmRotation.writeHandover(env.db, { store: env.deps.store, docs: env.deps.docs }, {
      sections: { status: 's', constraints: ['c'], next: ['n'] },
      fromName: '项目办公室', rotation: 1, authorSession: 'dsh-pm-a',
    })
  })

  // 换 PM：有交接 → 必须投递一条，且说明「先读交接 / 这轮别动」
  listeners['session/created'][0]({ id: 'dsh-pm-b', header: { cwd: env.root, agentPreset: 'project-office' } })
  assert.equal(delivered.length, 1, '轮换时必须投递开场消息')
  assert.equal(delivered[0].id, 'dsh-pm-b', '投给新会话')
  assert.match(delivered[0].text, /【接手】/)
  assert.match(delivered[0].text, /handoff\/pm-handover/)
  assert.match(delivered[0].text, /本轮不要派会话/, '开场消息必须把限制限定在「本轮」')
  assert.match(delivered[0].text, /从下一轮起按交接 §9 自行推进/, '并且要明确交还自主权，否则新 PM 会长期缩手')
  assert.match(delivered[0].text, /卡在哪/, '要让新 PM 复述卡点，用户一眼能判断交接有没有生效')
})

test('ADR-0005 §2.6 收尾幂等：钩子与 POST /pm 都调 completePmRotation 时，开场消息只发一次', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const { completePmRotation } = await import('../../host/session-hooks.js')
  const delivered = []
  env.ctx.agents = {
    list: () => [],
    get: (id) => ({ status: 'idle', followup: (message) => { delivered.push(message.content[0].text) } }),
  }
  const reg = {
    rootForWorkspace: () => ({ workspaceId: 'ws-1', root: env.root }),
    open: () => env.db, ensure: () => env.db,
    listProjects: () => [{ workspaceId: 'ws-1', root: env.root, exists: true }],
    projectJson: () => ({}), closeAll: () => {},
  }
  project.initProject(reg, { workspaceId: 'ws-1' })
  project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-old' })
  env.db.tx(() => {
    pmRotation.writeHandover(env.db, { store: env.deps.store, docs: env.deps.docs }, {
      sections: { status: 's', constraints: ['c'], next: ['n'] }, fromName: '项目办公室', rotation: 1,
    })
  })
  const bound = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-new' })
  assert.equal(bound.archivedPrevious.length, 1)

  // 第一条路（钩子）调一次
  completePmRotation(env.ctx, env.db, bound, 'dsh-pm-new')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(delivered.length, 1, '第一次收尾发一条开场消息')

  // 第二条路（POST /pm）再调一次：此时已无 archivedPrevious / handover → 不该重复发
  const rebound = project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-new' })
  assert.deepEqual(rebound.archivedPrevious, [])
  completePmRotation(env.ctx, env.db, rebound, 'dsh-pm-new')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(delivered.length, 1, '重复调用不得再发开场消息（否则新 PM 会收到两条【接手】）')

  // 归档结果留痕：桌面版看不到 logger.warn，所以写进项目库
  const ev = env.db.listEvents({ limit: 50 }).find((event) => event.kind === 'pm/archive')
  assert.ok(ev, '必须写 pm/archive 事件（归档失败也要可见）')
  assert.equal(ev.payload.dshSessionId, 'dsh-pm-old')
})

test('ADR-0005 §2.6 投递器：agent 稍后才物化也能送达（轮询），并写 pm/seed 留痕', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const { completePmRotation } = await import('../../host/session-hooks.js')
  const delivered = []
  let calls = 0
  // 前 2 次拿不到 agent（模拟会话刚建、还没物化），第 3 次才有
  env.ctx.agents = {
    list: () => [],
    get: () => { calls += 1; return calls >= 3 ? { status: 'idle', followup: (m) => { delivered.push(m.content[0].text) } } : undefined },
  }
  const reg = {
    rootForWorkspace: () => ({ workspaceId: 'ws-1', root: env.root }),
    open: () => env.db, ensure: () => env.db,
    listProjects: () => [{ workspaceId: 'ws-1', root: env.root, exists: true }],
    projectJson: () => ({}), closeAll: () => {},
  }
  project.initProject(reg, { workspaceId: 'ws-1' })
  project.bindPmSession(env.db, { dshSessionId: 'dsh-old' })
  env.db.tx(() => {
    pmRotation.writeHandover(env.db, { store: env.deps.store, docs: env.deps.docs }, {
      sections: { status: 's', constraints: ['c'], next: ['n'] }, fromName: '项目办公室', rotation: 1,
    })
  })
  const bound = project.bindPmSession(env.db, { dshSessionId: 'dsh-new' })
  completePmRotation(env.ctx, env.db, bound, 'dsh-new')

  // 轮询 250ms 一次：等到第 3 次调用才拿到 agent
  await new Promise((resolve) => setTimeout(resolve, 800))
  assert.equal(delivered.length, 1, 'agent 晚物化时仍要送达（这是用户看到空白会话的根因）')
  assert.ok(calls >= 3, '应该轮询了多次，实际 ' + calls)
  const seedEvent = env.db.listEvents({ limit: 50 }).find((event) => event.kind === 'pm/seed')
  assert.ok(seedEvent, '必须写 pm/seed 事件')
  assert.equal(seedEvent.payload.delivered, true)
  assert.equal(seedEvent.payload.attempt, 3)
})

test('ADR-0005 §2.8 重开旧 PM 不再抢班：打开/取消归档旧会话不会顶掉当前 PM', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const { registerSessionHooks } = await import('../../host/session-hooks.js')
  const listeners = {}
  env.ctx.on = (name, handler) => { (listeners[name] = listeners[name] || []).push(handler) }
  env.ctx.agents = { list: () => [], get: () => ({ status: 'idle', followup: () => {} }) }
  registerSessionHooks(env.ctx, env.registry, env.bus)
  project.initProject(env.registry, { workspaceId: 'ws-1' })

  listeners['session/created'][0]({ id: 'dsh-a', header: { cwd: env.root, agentPreset: 'project-office' } })
  listeners['session/created'][0]({ id: 'dsh-b', header: { cwd: env.root, agentPreset: 'project-office' } })
  assert.equal(activePmRows(env.db).length, 1)
  assert.equal(activePmRows(env.db)[0].dsh_session_id, 'dsh-b')

  // 用户为了看原会话内容，把已归档的 dsh-a 取消归档并打开 → 宿主又发 session/created
  listeners['session/created'][0]({ id: 'dsh-a', header: { cwd: env.root, agentPreset: 'project-office' } })
  assert.equal(activePmRows(env.db).length, 1, '仍然只有一个 active PM')
  assert.equal(activePmRows(env.db)[0].dsh_session_id, 'dsh-b', '当前 PM 不能被旧会话顶掉')
  const row = env.db.db.prepare("SELECT * FROM sessions WHERE dsh_session_id = 'dsh-a'").get()
  assert.equal(row.status, 'ended', '旧行保持结束态，工具面保持关闭')
  const ev = env.db.listEvents({ limit: 30 }).find((event) => event.kind === 'session/reopen-ignored')
  assert.ok(ev, '必须留痕 session/reopen-ignored，便于排查')
})

test('ADR-0005 §2.8 自愈：当前 PM 被归档时，启动对账把它放回可见', async (t) => {
  const env = createEnv()
  t.after(() => env.dispose())
  const { ensurePmVisible } = await import('../../host/session-hooks.js')
  project.initProject(env.registry, { workspaceId: 'ws-1' })
  project.bindPmSession(env.db, { dshSessionId: 'dsh-pm-x' })

  const calls = []
  const ws = {
    archivedSessionIds: ['dsh-pm-x'],
    async unarchiveSession(id) { calls.push(id) },
  }
  const ctx = { get: (name) => (name === 'workspaceRegistry' ? ws : undefined) }
  const result = await ensurePmVisible(ctx, env.db)
  assert.equal(result.ok, true)
  assert.equal(result.healed, true)
  assert.deepEqual(calls, ['dsh-pm-x'], '必须调 unarchiveSession 把 active PM 放出来')
  const ev = env.db.listEvents({ limit: 20 }).find((event) => event.kind === 'pm/unarchive-selfheal')
  assert.ok(ev, '自愈要留痕')

  // 不在归档集里 → 什么也不做
  ws.archivedSessionIds = []
  const again = await ensurePmVisible(ctx, env.db)
  assert.equal(again.ok, true)
  assert.equal(again.healed, undefined)
  assert.equal(calls.length, 1)
})
