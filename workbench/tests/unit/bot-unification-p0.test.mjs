// Bot 统一迭代 P0 回归：派单先诚实、Bot 主会话先查再建（2026-12-20）。
// 运行：node --test --test-isolation=none workbench/tests/unit/bot-unification-p0.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { handleControlPost } from '../../host/control-http.js'
import { createBotRegistry } from '../../bots/registry.js'
import { createAssignmentService } from '../../application/assignment-service.js'
import { createDispatchService, assertDispatchModeSupported } from '../../application/dispatch-service.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function newDb() {
  const root = mkdtempSync(join(HERE, '.tmp-p0-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'wp', projectName: 'p0', root })
  return { root, db, cleanup() { try { db.close() } catch { /* */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* */ } } }
}

function responders() {
  return {
    sendJson: (status, payload) => { responders.last = { status, payload } },
    sendError: (error) => { responders.last = { status: error.status || 400, payload: error } },
  }
}

function capable(id, name) {
  return { id, displayName: name, capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] }
}

test('P0 派单闸门：自动首选 A、点名 B 时拒绝，不能忽略点名改成 A，也不能重放成历史自动结果', () => {
  const registry = createBotRegistry()
  registry.register(capable('a-bot', '小林'))
  registry.register(capable('b-bot', '小周'))
  const service = createDispatchService({ botRegistry: registry, assignmentService: createAssignmentService() })
  const base = {
    projectId: 'p', deliveryUnitId: 'du', workItemId: 'wi', taskType: 'implement', risk: 'quick',
    domain: 'general', dshSessionId: 'dsh-1', idempotencyKey: 'same-request-key',
  }
  assert.equal(service.preview(base).best.botId, 'a-bot', '前提：自动排序首选 A')
  for (const request of [
    { ...base, mode: 'direct', targetBotId: 'b-bot' },
    { ...base, targetBotId: 'b-bot' },
    { ...base, mode: 'auto', targetBotId: 'b-bot' },
  ]) {
    for (const invoke of [() => service.preview(request), () => service.dispatch(request)]) {
      assert.throws(invoke, (error) => error && error.code === 'INVALID'
        && error.details && error.details.reason === 'DIRECT_DISPATCH_UNSUPPORTED')
    }
  }
  assert.throws(() => service.preview({ ...base, mode: 'prefer' }), { code: 'INVALID' }, '未知 mode 不能被当成自动或点名之外的暗门')
  assert.equal(service.dispatch({ ...base, mode: 'auto' }).chosen.botId, 'a-bot', '显式 auto 仍走确定性排序')
  // 同一幂等键现在带点名：必须先被闸门拒绝，而不是返回上面那条自动派单冒充“已点名成功”。
  assert.throws(
    () => service.dispatch({ ...base, mode: 'direct', targetBotId: 'b-bot' }),
    (error) => error && error.code === 'INVALID' && error.details.reason === 'DIRECT_DISPATCH_UNSUPPORTED',
  )
  const replay = service.dispatch({ ...base, mode: 'auto' })
  assert.equal(replay.created, false)
  assert.equal(replay.chosen.botId, 'a-bot')
  assert.equal(replay.chosen.reason, 'idempotent-replay')
  assert.equal(service.dispatch({ ...base, prefer: ['b-bot'], idempotencyKey: 'legacy-prefer' }).chosen.botId, 'b-bot', '旧调用的 prefer 仍只影响排序，不触发点名闸门')
  assert.equal(assertDispatchModeSupported({}), 'auto')
})

test('P0 控制面/HTTP：点名请求零写库、零租约副作用；自动派单回传实际负责人并忽略伪造 projectId', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot(capable('a-bot', '小林'))
    plane.registerBot(capable('b-bot', '小周'))
    const unit = plane.createUnit({ title: '登录页' })
    const work = plane.createWorkItem({ deliveryUnitId: unit.id, title: '实现登录页', type: 'implement' })
    const { sendJson, sendError } = responders()
    const task = {
      projectId: 'forged-project', deliveryUnitId: unit.id, workItemId: work.id,
      taskType: 'implement', risk: 'quick', dshSessionId: 'dsh-ui-1', idempotencyKey: 'ui-1',
      mode: 'direct', targetBotId: 'b-bot',
    }
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0)
    await handleControlPost(db, { action: 'dispatch', task }, sendJson, sendError)
    assert.equal(responders.last.status, 400)
    assert.equal(responders.last.payload.code, 'INVALID')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0, '点名被拒后不得有 Assignment')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, 0, '点名被拒后不得有 Run')
    assert.equal(db.revision(), 0, '拒绝的派单不应留下控制面写入事件')

    // 缺 mode 但带 targetBotId 同样不能降级成自动匹配。
    await handleControlPost(db, { action: 'dispatch', task: { ...task, mode: undefined } }, sendJson, sendError)
    assert.equal(responders.last.status, 400)
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, 0)

    // T05/T32：在 legacy 项目上直接走旧 control `/dispatch` 也必须先有 confirmed 工作树准入；
    // 不能因为请求变成 auto 就凭 dshSessionId 启动写 Run。统一入口的“实际负责人”正向见 adr15-dispatch-intent。
    await handleControlPost(db, { action: 'dispatch', task: { ...task, mode: 'auto', targetBotId: undefined, idempotencyKey: 'auto-1' } }, sendJson, sendError)
    assert.equal(responders.last.status, 400, JSON.stringify(responders.last.payload))
    assert.equal(responders.last.payload.code, 'WORKSPACE_UNCONFIRMED')
    assert.equal(responders.last.payload.details.reason, 'WORKSPACE_ADMISSION_MISSING')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0, '无证明不得写 Assignment')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM control_runs').get().n, 0, '无证明不得写 Run')
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0, '无证明不得借会话回退 PM 根目录')
  } finally { cleanup() }
})

test('P0 Bot 绑定：重复同 ID 幂等、普通换 ID 拒绝、显式重建原子归档并保留旧引用', async () => {
  const { db, cleanup } = newDb()
  try {
    const plane = controlPlaneFor(db)
    plane.registerBot(capable('team-bot', '团队 Bot'))
    const first = plane.bindBotSession({ botId: 'team-bot', dshSessionId: 'dsh-old' })
    const before = db.revision()
    for (let i = 0; i < 5; i += 1) {
      const again = plane.bindBotSession({ botId: 'team-bot', dshSessionId: 'dsh-old' })
      assert.equal(again.id, first.id)
    }
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM sessions WHERE kind='bot'").get().n, 1)
    assert.equal(db.revision(), before, '同 ID 重放不新增会话、不写事件')

    // 没有调用方确认旧 ID：任何自动重绑都必须失败且不改旧行。
    assert.throws(() => plane.bindBotSession({ botId: 'team-bot', dshSessionId: 'dsh-new' }), { code: 'CONFLICT' })
    assert.throws(() => plane.bindBotSession({ botId: 'team-bot', dshSessionId: 'dsh-new', rebuildExisting: true }), { code: 'INVALID' })
    assert.throws(() => plane.bindBotSession({ botId: 'team-bot', dshSessionId: 'dsh-new', rebuildExisting: true, expectedDshSessionId: 'dsh-stale' }), { code: 'CONFLICT' })
    const unchanged = db.db.prepare('SELECT * FROM sessions WHERE id=?').get(first.id)
    assert.equal(unchanged.status, 'active')
    assert.equal(unchanged.dsh_session_id, 'dsh-old')
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM sessions WHERE kind='bot'").get().n, 1)

    // HTTP 显式重建：一次确认只产生一个新行；旧行不再 active，但原 DSH ID 和归档指针保留。
    const { sendJson, sendError } = responders()
    await handleControlPost(db, {
      action: 'bind-bot-session', botId: 'team-bot', dshSessionId: 'dsh-new',
      rebuildExisting: true, expectedDshSessionId: 'dsh-old',
    }, sendJson, sendError)
    assert.equal(responders.last.status, 200, JSON.stringify(responders.last.payload))
    const rebuilt = responders.last.payload.session
    assert.notEqual(rebuilt.id, first.id)
    const rows = db.db.prepare("SELECT * FROM sessions WHERE kind='bot' ORDER BY started_at ASC").all()
    assert.equal(rows.length, 2)
    const oldRow = rows.find((r) => r.id === first.id)
    const newRow = rows.find((r) => r.id === rebuilt.id)
    assert.equal(oldRow.status, 'ended')
    assert.equal(oldRow.ended_at !== null, true)
    assert.equal(oldRow.dsh_session_id, 'dsh-old', '旧 DSH ID 不被覆盖')
    assert.equal(JSON.parse(oldRow.context_json).archived, true)
    assert.equal(JSON.parse(oldRow.context_json).supersededBySessionId, rebuilt.id)
    assert.equal(JSON.parse(oldRow.context_json).supersededByDshSessionId, 'dsh-new')
    assert.equal(newRow.status, 'active')
    assert.equal(newRow.dsh_session_id, 'dsh-new')
    assert.equal(JSON.parse(newRow.context_json).replacesSessionId, first.id)
    assert.equal(JSON.parse(newRow.context_json).previousDshSessionId, 'dsh-old')
    const events = db.db.prepare("SELECT kind, payload_json FROM events WHERE kind IN ('session/end','session/create','session/rebind') ORDER BY seq").all()
    assert.ok(events.some((e) => e.kind === 'session/rebind' && JSON.parse(e.payload_json).fromSessionId === first.id))
    assert.equal(plane.snapshot().botSessions.length, 1)
    assert.equal(plane.snapshot().botSessions[0].id, rebuilt.id)
    assert.equal(plane.snapshot().botSessions[0].dshSessionId, 'dsh-new')

    // 已重建后的同目标重放是幂等的，不再制造第三行。
    const replay = plane.bindBotSession({ botId: 'team-bot', dshSessionId: 'dsh-new', rebuildExisting: true, expectedDshSessionId: 'dsh-old' })
    assert.equal(replay.id, rebuilt.id)
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM sessions WHERE kind='bot'").get().n, 2)
  } finally { cleanup() }
})

test('P0 基线样本：旧 PM、普通 Bot、任务、QA 四类会话可对照，且明确是脱敏合成数据', () => {
  const file = join(HERE, '..', 'fixtures', 'bot-unification-baseline.v1.json')
  const baseline = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(baseline.format, 'bot-unification-baseline.v1')
  assert.equal(baseline.source, 'synthetic-sanitized')
  assert.equal(baseline.schemaVersion, 17)
  assert.deepEqual(baseline.sessions.map((session) => session.kind).sort(), ['bot', 'pm', 'qa', 'task'])
  const byKind = Object.fromEntries(baseline.sessions.map((session) => [session.kind, session]))
  assert.equal(byKind.pm.name, '项目办公室', '旧 PM 行保留 kind=pm、固定名称与原始 DSH 引用')
  assert.equal(byKind.pm.dshSessionId, 'dsh-baseline-pm')
  assert.equal(byKind.pm.context.botId, undefined, '基线尚未给旧 PM 伪造 Bot 身份映射')
  assert.equal(byKind.bot.context.botId, 'team-bot', '普通 Bot 的身份来源是 context.botId')
  assert.equal(byKind.bot.context.botRole, 'main')
  assert.equal(byKind.task.role, '码农')
  assert.equal(byKind.qa.role, '测试')
  assert.ok(byKind.task.sliceId && byKind.qa.sliceId, '任务/QA 会话保留切片归属')
  assert.ok(byKind.qa.name.startsWith('验收-'))
  for (const session of baseline.sessions) {
    assert.ok(session.dshSessionId && session.projectId && session.id)
  }
})
