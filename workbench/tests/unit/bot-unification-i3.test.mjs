// Bot 统一迭代 I3（后端）：统一配置、撤权/停用影响、PM 任命与执行快照（2026-12-20）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as leases from '../../host/leases.js'
import * as projectApi from '../../host/project.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { handleControlPost } from '../../host/control-http.js'
import { resolveActor, resetActorCache } from '../../host/orchestration.js'
import { botExecutionConfig, botToolDecision, getActiveAppointment, ensureDefaultPmBot, pmBotIdFor } from '../../host/bot-membership.js'
import { executeUnifiedDispatch } from '../../host/unified-dispatch.js'
import { registerToolVisibilityGuard } from '../../host/tools/register.js'
import { createDispatchGitRepo } from '../fixtures/dispatch-git-sandbox.mjs'
import * as workspaceLease from '../../workspaces/lease.js'
import { getWorkspaceBinding } from '../../application/workspace-admission.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function makeEnv(projectId = 'p-i3') {
  // 干净的临时 Git 主树：写派单只派生独立方向树，测试不污染本仓库、不落 PM 根。
  const repo = createDispatchGitRepo('wb-i3-')
  const root = repo.root
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId, projectName: projectId, root })
  const pm = projectApi.bindPmSession(db, { dshSessionId: 'dsh-pm' })
  const plane = controlPlaneFor(db)
  return { root, db, plane, pm, cleanup() { workspaceLease.resetLeases(); try { db.close() } catch { /* */ } repo.cleanup() } }
}
function responders() {
  return {
    sendJson: (status, payload) => { responders.last = { status, payload } },
    sendError: (error) => { responders.last = { status: error.status || 400, payload: error } },
  }
}
function addBot(plane, id, displayName, caps) {
  return plane.registerBot({ id, displayName, capabilities: caps || [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] })
}

test('I3 Bot 设置：稳定 ID、模型/人格/能力/权限可更新并递增版本；显式禁止优先且立即生效', async () => {
  const env = makeEnv()
  try {
    addBot(env.plane, 'team-bot', '小团队')
    const before = botExecutionConfig(env.db, 'team-bot')
    assert.equal(before.configVersion, 1)
    const updated = env.plane.updateBot({
      botId: 'team-bot', profile: {
        displayName: '小团队（改名）',
        rolePrompt: '先确认最小改动，再动手。',
        modelPlan: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
        capabilities: [{ domain: 'frontend', taskTypes: ['implement', 'design'], tools: ['read', 'write', 'git_*'], maxRisk: 'standard' }],
        globalPolicy: { deniedTools: ['write', 'terminal_*'] },
        status: 'active',
      },
    })
    assert.equal(updated.id, 'team-bot', '显示名可改，稳定 botId 不变')
    assert.equal(updated.displayName, '小团队（改名）')
    assert.equal(updated.config.configVersion, 2)
    const registryProfile = env.plane.botRegistry.get('team-bot')
    assert.equal(registryProfile.displayName, '小团队（改名）')
    assert.equal(registryProfile.globalPolicy.deniedTools.includes('write'), true)
    assert.equal(registryProfile.capabilities[0].domain, 'frontend')
    const config = env.plane.botConfig('team-bot')
    assert.equal(config.rolePrompt, '先确认最小改动，再动手。')
    assert.deepEqual(config.modelPlan, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })
    const actor = { botId: 'team-bot', db: env.db }
    assert.equal(botToolDecision(actor, 'read').allowed, true, '能力允许且未被禁止')
    assert.equal(botToolDecision(actor, 'write').allowed, false, '显式禁止压过能力允许')
    assert.equal(botToolDecision(actor, 'terminal_run').allowed, false, '通配禁止生效')
    assert.equal(botToolDecision(actor, 'bash').allowed, false, '能力清单之外的工具不授予')
    const ev = env.db.listEvents({ kinds: ['bot/config-updated'] })[0]
    assert.equal(ev.payload.effective, 'next-safe-boundary')
    assert.equal(ev.payload.configVersion, 2)
    // HTTP 入口同语义，且不能通过 profile.id 改稳定 ID
    const { sendJson, sendError } = responders()
    await handleControlPost(env.db, { action: 'update-bot', botId: 'team-bot', profile: { displayName: '再改一次', status: 'active', id: 'hacked-id' } }, sendJson, sendError)
    assert.equal(responders.last.status, 200, JSON.stringify(responders.last.payload))
    assert.equal(env.plane.botRegistry.get('team-bot').displayName, '再改一次')
    assert.equal(env.plane.botRegistry.get('hacked-id'), undefined)
    assert.equal(responders.last.payload.config.configVersion, 3)
  } finally { env.cleanup() }
})

test('I3 停用影响：在任 PM/活动日程/任务阻断并列出原因；普通空闲 Bot 可停用且撤权立即可见', () => {
  const env = makeEnv('p-i3-disable')
  try {
    const defaultBot = ensureDefaultPmBot(env.db).bot
    const pmImpact = env.plane.botImpact(defaultBot.id)
    assert.equal(pmImpact.pmAppointment, true)
    assert.equal(pmImpact.blocked, true)
    assert.throws(() => env.plane.updateBot({ botId: defaultBot.id, profile: { status: 'disabled', displayName: defaultBot.displayName } }),
      (error) => error.code === 'BOT_DISABLE_BLOCKED' && error.details.impact.pmAppointment === true)
    assert.equal(env.plane.botRegistry.get(defaultBot.id).status, 'active', '阻断后权限与资料保持原样')

    addBot(env.plane, 'plain-bot', '普通成员')
    env.plane.bindBotSession({ botId: 'plain-bot', dshSessionId: 'dsh-plain' })
    env.plane.chat.createSchedule({ name: '每日巡检', botId: 'plain-bot', prompt: '检查', kind: 'once', runAt: '2026-12-21T00:00:00Z' })
    const scheduledImpact = env.plane.botImpact('plain-bot')
    assert.equal(scheduledImpact.activeSchedules, 1)
    assert.equal(scheduledImpact.blocked, true)
    assert.throws(() => env.plane.updateBot({ botId: 'plain-bot', profile: { status: 'disabled', displayName: '普通成员' } }), (error) => error.code === 'BOT_DISABLE_BLOCKED' && error.details.impact.activeSchedules === 1)

    addBot(env.plane, 'idle-bot', '空闲成员')
    env.plane.bindBotSession({ botId: 'idle-bot', dshSessionId: 'dsh-idle' })
    const deps = { ctx: {}, store, registry: { rootForWorkspace: () => ({ root: env.root, workspaceId: 'ws' }), open: () => env.db } }
    resetActorCache()
    const agentOf = (id) => ({ session: { id, header: { cwd: env.root, agentPreset: 'project-task', origin: 'project' } } })
    const before = resolveActor(deps, agentOf('dsh-idle'))
    assert.equal(before.kind, 'bot')
    assert.equal(before.botId, 'idle-bot')
    const impact = env.plane.botImpact('idle-bot')
    assert.equal(impact.blocked, false)
    const disabled = env.plane.updateBot({ botId: 'idle-bot', profile: { status: 'disabled', displayName: '空闲成员' } })
    assert.equal(disabled.status, 'disabled')
    assert.equal(env.plane.botRegistry.get('idle-bot').status, 'disabled')
    assert.equal(env.plane.botRegistry.listActive().some((b) => b.id === 'idle-bot'), false, 'Registry 不再把停用 Bot 当作可用候选')
    const after = resolveActor(deps, agentOf('dsh-idle'))
    assert.notEqual(after.kind, 'bot', '停用后同一 DSH 会话立即失去 Bot 工具身份（不等缓存 TTL）')
    assert.notEqual(after.kind, 'pm')
    const decision = env.plane.updateBot({ botId: 'idle-bot', profile: { status: 'disabled', displayName: '空闲成员' } })
    assert.equal(decision.status, 'disabled', '幂等停用不重复写额外影响')
  } finally { env.cleanup() }
})

test('I3 更换 PM ≠ 更换会话：先校验新成员可用主会话，原子切任职/撤旧权，保留旧 Bot 记忆', async () => {
  const env = makeEnv('p-i3-appoint')
  try {
    const defaultBotId = pmBotIdFor('p-i3-appoint')
    const defaultMain = env.pm
    addBot(env.plane, 'lead-bot', '新负责人')
    addBot(env.plane, 'empty-bot', '还没开过会话')
    // 前者没有可用主会话：必须失败并保持原 PM、原权限版本。
    const revBefore = env.db.revision()
    assert.throws(() => env.plane.appointPm({ botId: 'empty-bot' }), (error) => error.code === 'MISSING_PREREQUISITE' && error.details.code === 'NEW_PM_UNAVAILABLE')
    assert.equal(getActiveAppointment(env.db, 'PM').botId, defaultBotId)
    assert.equal(env.db.revision(), revBefore)
    // 新 PM 主会话存在；旧 PM 有私人长期记忆。
    const newMain = env.plane.bindBotSession({ botId: 'lead-bot', dshSessionId: 'dsh-lead-main' })
    const memoryStore = (await import('../../memory/store.js')).createMemoryStore(env.db)
    memoryStore.write({ botId: defaultBotId, path: 'notes/private-old-pm', content: '旧 PM 的私人记忆', summary: 'old', actorKind: 'human', actorId: 'human' })
    const result = env.plane.appointPm({ botId: 'lead-bot', appointedBy: 'human' })
    assert.equal(result.changed, true)
    assert.equal(result.previousBotId, defaultBotId)
    assert.equal(result.appointment.botId, 'lead-bot')
    assert.equal(result.permissionsVersion, 2)
    assert.equal(getActiveAppointment(env.db, 'PM').generation, 2)
    assert.equal(store.getSession(env.db, defaultMain.id).status, 'ended', '旧默认 PM 行归档保留')
    assert.equal(store.getSession(env.db, defaultMain.id).dshSessionId, 'dsh-pm', '原 DSH 引用保留')
    assert.equal(store.getSession(env.db, newMain.id).status, 'active', '新 PM 主会话不变')
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM sessions WHERE dsh_session_id=?').get('dsh-pm').n, 1, '没有复制旧会话行')
    const oldMemory = memoryStore.listEntries(defaultBotId)
    assert.equal(oldMemory.length, 1, '旧 Bot 私人记忆留在原 botId 下')
    assert.equal(memoryStore.listEntries('lead-bot').length, 0, '新 PM 不继承旧 Bot 私人记忆')
    const ev = env.db.listEvents({ kinds: ['project/pm-appointed'] })[0]
    assert.equal(ev.payload.memoryTransfer, false)
    assert.equal(ev.payload.toolsRevoked, true)
    assert.equal(ev.payload.fromBotId, defaultBotId)
    assert.equal(ev.payload.toBotId, 'lead-bot')
    // 再次任命同一人幂等。
    assert.equal(env.plane.appointPm({ botId: 'lead-bot' }).changed, false)
    assert.equal(env.db.db.prepare('SELECT COUNT(*) n FROM project_appointments').get().n, 2)
  } finally { env.cleanup() }
})

test('I3 配置在执行边界生效：模型/人格随新 Run 冻结，旧 Run 审计快照不被后续编辑改写', async () => {
  const env = makeEnv('p-i3-exec')
  try {
    env.db.setMeta('scheduler.mode', 'unified')
    // 本用例验证同一 Bot 的新旧 Run 配置快照：由 PM 明确启用多方向并行。
    env.db.setMeta('execution.parallelSameBot', 'true')
    addBot(env.plane, 'careful-bot', '谨慎实现者')
    env.plane.updateBot({ botId: 'careful-bot', profile: {
      displayName: '谨慎实现者', status: 'active', rolePrompt: 'PERSONA-V1：只做最小改动。',
      modelPlan: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
      capabilities: [{ domain: 'general', taskTypes: ['implement'], tools: ['*'], maxRisk: 'strict' }],
    } })
    const starts = []
    const ctx = { logger: { warn: () => {}, info: () => {} }, subagents: { startActivation: async (spec) => { starts.push(spec); return { id: spec.childId } } } }
    const deps = { ctx, store, leases, project: projectApi, registry: { open: () => env.db, rootForWorkspace: () => ({ root: env.root, workspaceId: 'ws' }) } }
    const actor = { kind: 'pm', db: env.db, root: env.root, cwd: env.root, dshSessionId: env.pm.dshSessionId, rootInfo: { root: env.root, workspaceId: 'ws' }, session: env.pm, botId: pmBotIdFor('p-i3-exec') }
    const parentAgent = { session: { id: env.pm.dshSessionId } }
    const unit = env.plane.createUnit({ title: '配置生效' })
    const w1 = env.plane.createWorkItem({ deliveryUnitId: unit.id, title: '任务一' })
    const first = await executeUnifiedDispatch({ ctx, deps, actor, parentAgent, input: { source: 'pm-tool', requestKey: 'cfg-1', mode: 'direct', targetBotId: 'careful-bot', workItemId: w1.id, risk: 'quick', brief: '实现任务一' } })
    assert.equal(starts.length, 1)
    assert.equal(starts[0].agentOptions.provider, 'deepseek')
    assert.equal(starts[0].agentOptions.model, 'deepseek-chat')
    assert.equal(starts[0].agentOptions.reasoningEffort, 'high', '统一派单把配置的模型/推理强度传到宿主启动参数')
    // ADR-0013：写 Run 必须携带准入的独立方向树作为 cwd，不能是 PM 主树。
    assert.ok(starts[0].cwd && starts[0].agentOptions.cwd === starts[0].cwd, '宿主启动显式携带绑定 cwd')
    assert.notEqual(starts[0].cwd.toLowerCase(), env.root.toLowerCase(), '不得使用 PM/源主树作为写 Run cwd')
    assert.equal(first.run.context.worktree, starts[0].cwd, 'Run 记录与宿主启动使用同一绑定目录')
    const admitted = getWorkspaceBinding(env.db, first.request.result.workspaceId)
    assert.equal(admitted.status, 'confirmed')
    assert.equal(first.run.context.baselineSha, admitted.baselineSha)
    assert.equal(first.run.context.workspaceId, admitted.id)
    assert.ok(starts[0].prompt[0].text.includes('PERSONA-V1：只做最小改动。'), '人格提示进入该 Run 的执行输入')
    const firstRun = env.plane.repos.assignments.getRun(first.run.id)
    assert.equal(firstRun.context.configVersion, 2)
    assert.equal(firstRun.context.model, 'deepseek-chat')
    assert.equal(firstRun.context.botId, 'careful-bot')
    // 修改配置：已有 Run 的审计快照保持 v2；新 Run 使用 v3 的新人格/模型。
    env.plane.updateBot({ botId: 'careful-bot', profile: { displayName: '谨慎实现者', status: 'active', rolePrompt: 'PERSONA-V2：先写测试。', modelPlan: { provider: 'other', model: 'other-model' }, capabilities: [{ domain: 'general', taskTypes: ['implement'], tools: ['*'], maxRisk: 'strict' }] } })
    const stillFirst = env.plane.repos.assignments.getRun(first.run.id)
    assert.equal(stillFirst.context.configVersion, 2)
    assert.equal(stillFirst.context.model, 'deepseek-chat')
    const w2 = env.plane.createWorkItem({ deliveryUnitId: unit.id, title: '任务二' })
    await executeUnifiedDispatch({ ctx, deps, actor, parentAgent, input: { source: 'pm-tool', requestKey: 'cfg-2', mode: 'direct', targetBotId: 'careful-bot', workItemId: w2.id, risk: 'quick', brief: '实现任务二' } })
    assert.equal(starts.length, 2)
    assert.equal(starts[1].agentOptions.provider, 'other')
    assert.equal(starts[1].agentOptions.model, 'other-model')
    assert.notEqual(starts[1].cwd.toLowerCase(), starts[0].cwd.toLowerCase(), '新写 Run 默认独立方向树')
    assert.ok(starts[1].prompt[0].text.includes('PERSONA-V2：先写测试。'))
    assert.equal(env.plane.repos.assignments.getRun(first.run.id).context.configVersion, 2, '旧 Run 快照未被改写')
    assert.equal(env.plane.botConfig('careful-bot').configVersion, 3)
  } finally { env.cleanup() }
})

test('I3 工具执行前守门读取 Bot 配置：显式禁止立即拒绝', async () => {
  const env = makeEnv('p-i3-guard')
  try {
    addBot(env.plane, 'guarded-bot', '受限成员', [{ domain: 'general', taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' }])
    env.plane.bindBotSession({ botId: 'guarded-bot', dshSessionId: 'dsh-guarded' })
    env.db.db.prepare('UPDATE sessions SET last_seen_at=? WHERE dsh_session_id=?').run(new Date().toISOString(), 'dsh-guarded')
    env.plane.updateBot({ botId: 'guarded-bot', profile: { displayName: '受限成员', status: 'active', globalPolicy: { deniedTools: ['session_send_task', 'terminal_*'] } } })
    const deps = { ctx: {}, store, registry: { rootForWorkspace: () => ({ root: env.root, workspaceId: 'ws' }), open: () => env.db } }
    let handler
    const ctx = { on: (name, fn) => { if (name === 'tools/pre-execute') handler = fn }, off: () => {} }
    registerToolVisibilityGuard(ctx, deps, [{ name: 'session_send_task', actors: ['bot'] }])
    resetActorCache()
    const agent = { session: { id: 'dsh-guarded', header: { cwd: env.root, agentPreset: 'project-task', origin: 'project' } } }
    const denied = await handler({ name: 'session_send_task', agent }, async () => ({ kind: 'allow' }))
    assert.equal(denied.kind, 'deny')
    assert.ok(denied.reason.includes('明确禁止'))
    // 解除禁止后同会话下一次调用立即放行（不重启）。
    env.plane.updateBot({ botId: 'guarded-bot', profile: { displayName: '受限成员', status: 'active', globalPolicy: { deniedTools: [] } } })
    const allowed = await handler({ name: 'session_send_task', agent }, async () => ({ kind: 'allow' }))
    assert.equal(allowed.kind, 'allow')
  } finally { env.cleanup() }
})
