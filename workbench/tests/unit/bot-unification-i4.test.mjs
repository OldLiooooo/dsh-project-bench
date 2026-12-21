// Bot 统一迭代 I4：旧写入路径退出、单调度闸门与审计读数（2026-12-20）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as leases from '../../host/leases.js'
import * as projectApi from '../../host/project.js'
import { createRegistry } from '../../host/registry.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { handleControlPost } from '../../host/control-http.js'
import { createPmTools } from '../../host/tools/pm-tools.js'
import { schedulerMode, schedulerAudit, registerUnifiedDispatchHost, executeUnifiedDispatch } from '../../host/unified-dispatch.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function responders() {
  return {
    sendJson: (status, payload) => { responders.last = { status, payload } },
    sendError: (error) => { responders.last = { status: error.status || 400, payload: error } },
  }
}

test('I4 新项目只有一个可写调度路径：默认 unified，旧同步直派停用，旧工具不带新参数也只转发', async () => {
  const root = mkdtempSync(join(HERE, '.tmp-i4-new-'))
  const previous = process.env.PROJECT_WORKBENCH_STORE
  process.env.PROJECT_WORKBENCH_STORE = 'local'
  let registry
  try {
    mkdirSync(join(root, '.project'), { recursive: true })
    registry = createRegistry({ get: () => undefined })
    const db = registry.ensure(root, { name: 'I4 新项目' })
    assert.equal(schedulerMode(db), 'unified')
    assert.ok(db.listEvents({ kinds: ['project/init'] }).length >= 1)
    // 默认 PM 成员与唯一任职已在初始化建立（零会话允许）。
    const plane = controlPlaneFor(db)
    const room = plane.snapshot()
    assert.equal(room.scheduler.mode, 'unified')
    assert.equal(room.appointments.filter((a) => a.role === 'PM' && a.status === 'active').length, 1)
    // 旧同步 control-plane 直派入口在 unified 项目关闭；即使自动请求也拒绝，且不占租约/不写 Run。
    const unit = plane.createUnit({ title: '旧入口关闭' })
    const work = plane.createWorkItem({ deliveryUnitId: unit.id, title: '登录页' })
    assert.throws(() => plane.dispatchTask({ projectId: db.projectId, deliveryUnitId: unit.id, workItemId: work.id, taskType: 'implement', risk: 'quick', dshSessionId: 'dsh-legacy-direct', idempotencyKey: 'k-old' }),
      (error) => error.code === 'LEGACY_PATH_DISABLED')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, 0)
    const audit = schedulerAudit(db)
    assert.equal(audit.mode, 'unified')
    assert.equal(audit.legacyDirectEntryOpen, false)
    assert.equal(audit.unifiedEntryOpen, true)
    assert.equal(audit.requests.total, 0)
  } finally { try { registry && registry.closeAll() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } if (previous === undefined) delete process.env.PROJECT_WORKBENCH_STORE; else process.env.PROJECT_WORKBENCH_STORE = previous }
})

test('I4 旧项目不自动切写路径；显式启用后旧工具无新参数仍只产生统一意图与一次宿主启动', async () => {
  const root = mkdtempSync(join(HERE, '.tmp-i4-old-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'p-old-i4', projectName: '旧项目', root })
  try {
    assert.equal(schedulerMode(db), 'legacy', '老库没有 scheduler.mode 时保持 legacy')
    const initialRoles = db.db.prepare("SELECT id, name, kind, role, dsh_session_id, status, context_json FROM sessions ORDER BY id").all()
    const { sendJson, sendError } = responders()
    // 旧项目不传 expectedMode 也允许显式启用 unified（幂等），但未启用前新工具必须拒绝且零写入。
    const plane = controlPlaneFor(db)
    plane.registerBot({ id: 'impl-bot', displayName: '实现者', capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] })
    const tools = Object.fromEntries(createPmTools({}, {}).map((tool) => [tool.name, tool]))
    await assert.rejects(tools.dispatch_work_item.execute({ workItemId: 'wi-x', mode: 'auto' }, {}, { db, kind: 'pm' }, {}, {}), (error) => error.code === 'MISSING_PREREQUISITE' && /legacy/.test(error.message))
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n, 0)
    await handleControlPost(db, { action: 'scheduler-mode', mode: 'unified', expectedMode: 'legacy' }, sendJson, sendError)
    assert.equal(responders.last.status, 200, JSON.stringify(responders.last.payload))
    assert.equal(schedulerMode(db), 'unified')
    assert.ok(db.listEvents({ kinds: ['scheduler/mode-changed'] }).length === 1)

    // 绑定旧式 PM 主会话作为父上下文（真实宿主适配器由 index.js 注册；此处直接用统一服务验证旧工具转发）。
    const pm = projectApi.bindPmSession(db, { dshSessionId: 'dsh-pm-old' })
    const slice = store.createSlice(db, { key: 'legacy-slice', title: '老切片', acceptance: { c: 1 } })
    store.updateSliceStatus(db, { id: slice.id, status: 'in_progress' })
    const starts = []
    const ctx = { logger: { warn() {} }, subagents: { startActivation: async (spec) => { starts.push(spec); return { id: spec.childId } } } }
    const deps = { ctx, store, leases, project: projectApi, registry: { open: () => db, rootForWorkspace: () => ({ root, workspaceId: 'ws' }) } }
    const actor = { kind: 'pm', db, root, cwd: root, dshSessionId: 'dsh-pm-old', rootInfo: { root, workspaceId: 'ws' }, session: pm, botId: 'pm:p-old-i4', mainSession: true, appointmentRoles: ['PM'] }
    const exec = { agent: { session: { id: 'dsh-pm-old' } }, signal: new AbortController().signal }

    // 旧工具不带 mode/targetBotId：只转发到统一服务，并持久化对应 WorkItem 映射。
    const oldStyle = await tools.session_spawn_task.execute({ role: '码农', sliceId: slice.id, action: '旧调用实现', prompt: '只做旧调用测试' }, exec, actor, deps, ctx)
    assert.equal(starts.length, 1, '旧工具在 unified 下只启动一次，没有双派')
    assert.equal(oldStyle.mode, 'auto')
    assert.ok(oldStyle.assignmentId && oldStyle.runId && oldStyle.assignedBotId === 'impl-bot')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n, 1)
    assert.equal(db.listEvents({ kinds: ['dispatch/requested'] })[0].payload.source, 'pm-tool')
    // 旧同步入口在同一项目必须继续拒绝（不能因为旧工具可用就再开一条可写路径）。
    assert.throws(() => plane.dispatchTask({ deliveryUnitId: 'du-none', workItemId: 'wi-none', taskType: 'implement', risk: 'quick', dshSessionId: 'dsh-forged' }), (error) => error.code === 'LEGACY_PATH_DISABLED')
    const audit = schedulerAudit(db)
    assert.equal(audit.requests.succeeded, 1)
    assert.equal(audit.requests.total, 1)
    assert.equal(audit.totalAssignments, 1)
    assert.deepEqual(audit.enforcement.includes('legacy-control-dispatch-disabled'), true)
    // 意图与事件中只有编排元数据，没有聊天/交代正文。
    const requestRow = db.db.prepare('SELECT result_json, payload_hash, request_key FROM bot_dispatch_requests').get()
    for (const text of [requestRow.result_json, requestRow.request_key, JSON.stringify(db.listEvents({ kinds: ['dispatch/requested', 'dispatch/bound', 'dispatch/failed'] }).map((event) => event.payload || event.payloadJson))]) {
      assert.equal(String(text).includes('只做旧调用测试'), false, '调度审计不落聊天/交代正文')
    }
  } finally { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } }
})

test('I4 HTTP 统一派单需要宿主适配器：缺失时零意图零启动；审计拒绝原因可读，启用后无新写入才允许回退', async () => {
  const root = mkdtempSync(join(HERE, '.tmp-i4-http-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'p-http-i4', projectName: 'HTTP', root })
  try {
    db.setMeta('scheduler.mode', 'unified')
    const plane = controlPlaneFor(db)
    const unit = plane.createUnit({ title: '面板派单' })
    const work = plane.createWorkItem({ deliveryUnitId: unit.id, title: '登录页' })
    const { sendJson, sendError } = responders()
    registerUnifiedDispatchHost(null)
    await handleControlPost(db, { action: 'dispatch', task: { mode: 'auto', workItemId: work.id, deliveryUnitId: unit.id, risk: 'quick' } }, sendJson, sendError)
    assert.equal(responders.last.status, 400)
    assert.equal(responders.last.payload.code, 'HOST_UNAVAILABLE')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM bot_dispatch_requests').get().n, 0, '无宿主适配器时不落半截意图')
    assert.equal(store.listSessions(db, { kind: 'task' }).length, 0)
    // 无新写入前显式回退允许并审计；未确认则拒绝。
    await handleControlPost(db, { action: 'scheduler-mode', mode: 'legacy', expectedMode: 'unified' }, sendJson, sendError)
    assert.equal(responders.last.payload.code, 'MISSING_PREREQUISITE')
    await handleControlPost(db, { action: 'scheduler-mode', mode: 'legacy', expectedMode: 'unified', confirmed: true, reason: '自动化回退演练' }, sendJson, sendError)
    assert.equal(responders.last.status, 200, JSON.stringify(responders.last.payload))
    assert.equal(schedulerMode(db), 'legacy')
    await handleControlPost(db, { action: 'scheduler-audit' }, sendJson, sendError)
    assert.equal(responders.last.payload.audit.mode, 'legacy')
    assert.equal(responders.last.payload.audit.requests.total, 0)
  } finally { registerUnifiedDispatchHost(null); try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } }
})
