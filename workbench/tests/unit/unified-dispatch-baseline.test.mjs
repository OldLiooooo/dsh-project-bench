// 统一派单支持把新方向树钉到指定基线提交（例如二期 tag 0cd106d2）。
// 背景：legacy 主检出 HEAD 可能落后/不是二期基线；统一派单默认从 HEAD 建树会把旧提交当起点。
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as leases from '../../host/leases.js'
import * as projectApi from '../../host/project.js'
import { createRegistry } from '../../host/registry.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { handleControlPost } from '../../host/control-http.js'
import { createPmTools } from '../../host/tools/pm-tools.js'
import { registerUnifiedDispatchHost } from '../../host/unified-dispatch.js'
import { listWorkspaceBindings } from '../../application/workspace-admission.js'
import { createDispatchGitRepo, headOf } from '../fixtures/dispatch-git-sandbox.mjs'
import * as workspaceLease from '../../workspaces/lease.js'

test('统一派单：session_spawn_task 的 baselineSha 落到新方向树的准入基线；不传仍是默认 HEAD', async () => {
  const repo = createDispatchGitRepo('wb-unified-baseline-')
  const root = repo.root
  // fixture 的首个提交之后再落一个「二期基线」提交并打 tag；之后源仓库 HEAD 继续前进，
  // 用来区分「默认 HEAD」与「显式 baseline」。
  writeFileSync(join(root, 'README.md'), 'dispatch fixture phase2 baseline\n', 'utf8')
  repo.git(['add', '--', 'README.md'])
  repo.git(['commit', '-qm', 'chore: phase2 baseline'])
  const baseline = headOf(root)
  repo.git(['tag', 'phase2-baseline-test', baseline])
  writeFileSync(join(root, 'README.md'), 'dispatch fixture later HEAD\n', 'utf8')
  repo.git(['add', '--', 'README.md'])
  repo.git(['commit', '-qm', 'chore: later work'])
  const head = headOf(root)
  assert.notEqual(head, baseline)

  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'p-unified-baseline', projectName: 'baseline', root })
  const previousStore = process.env.PROJECT_WORKBENCH_STORE
  process.env.PROJECT_WORKBENCH_STORE = 'local'
  let registry
  try {
    registry = createRegistry({ get: () => undefined })
    const plane = controlPlaneFor(db)
    const pm = projectApi.bindPmSession(db, { dshSessionId: 'dsh-pm-baseline' })
    plane.registerBot({ id: 'dev-bot', displayName: '通用开发', capabilities: [{ domain: 'general', taskTypes: ['implement', 'docs', 'design', 'qa', 'research'], tools: ['*'], maxRisk: 'strict' }] })
    const responders = () => ({ sendJson: (status, payload) => { responders.last = { status, payload } }, sendError: (error) => { responders.last = { status: error.status || 400, payload: error } } })
    await handleControlPost(db, { action: 'scheduler-mode', mode: 'unified', expectedMode: 'legacy', reason: 'test: migrate legacy project to unified' }, responders().sendJson, responders().sendError)
    assert.equal(responders.last.status, 200, JSON.stringify(responders.last.payload))
    assert.equal(db.getMeta('scheduler.mode'), 'unified')
    const slice = store.createSlice(db, { key: 'baseline-slice', title: '钉基线的切片', acceptance: { must: 'base' } })
    store.updateSliceStatus(db, { id: slice.id, status: 'in_progress' })
    const tools = Object.fromEntries(createPmTools({}, {}).map((tool) => [tool.name, tool]))
    const starts = []
    const ctx = { logger: { warn() {}, info() {} }, subagents: { startActivation: async (spec) => { starts.push(spec); return { id: spec.childId } } } }
    const deps = { ctx, store, leases, project: projectApi, registry: { open: () => db, rootForWorkspace: () => ({ root, workspaceId: 'ws' }) }, ctx }
    const actor = { kind: 'pm', db, root, cwd: root, dshSessionId: 'dsh-pm-baseline', rootInfo: { root, workspaceId: 'ws' }, session: pm, botId: 'pm:p-unified-baseline', mainSession: true, appointmentRoles: ['PM'] }
    const exec = { agent: { session: { id: 'dsh-pm-baseline' } }, signal: new AbortController().signal }

    assert.ok(tools.session_spawn_task.parameters.properties.baselineSha, '工具 schema 暴露 baselineSha，PM 才能显式钉基线')
    const pinned = await tools.session_spawn_task.execute({ role: '码农', sliceId: slice.id, action: '按基线实现', prompt: '只从约定基线开始', baselineSha: 'phase2-baseline-test' }, exec, actor, deps, ctx)
    assert.equal(starts.length, 1, '只启动一次')
    assert.equal(pinned.mode, 'auto')
    assert.equal(pinned.assignedBotId, 'dev-bot')
    assert.equal(pinned.runId && typeof pinned.runId, 'string')
    let bindings = listWorkspaceBindings(db, {})
    assert.equal(bindings.length, 1, '应新建一条方向树准入')
    assert.equal(bindings[0].status, 'confirmed')
    assert.equal(bindings[0].baselineSha, baseline, '新树从 tag/短 SHA 指向的基线开始，而不是较新的 HEAD')
    assert.notEqual(bindings[0].canonicalRoot.toLowerCase(), root.toLowerCase(), '写 Run 不得用源主树')
    assert.equal(starts[0].cwd.toLowerCase(), bindings[0].canonicalRoot.toLowerCase(), '宿主实际 cwd 就是新方向树')
    assert.notEqual(starts[0].cwd.toLowerCase(), root.toLowerCase())

    // 对照：若不给 baselineSha，仍按既有行为使用源仓库 HEAD（不会偷偷钉到别的提交）。
    db.setMeta('execution.parallelSameBot', 'true')
    const slice2 = store.createSlice(db, { key: 'baseline-slice-default', title: '默认基线对照', acceptance: { must: 'head' } })
    store.updateSliceStatus(db, { id: slice2.id, status: 'in_progress' })
    const second = await tools.session_spawn_task.execute({ role: '码农', sliceId: slice2.id, action: '不钉基线对照', prompt: '用默认基线' }, exec, actor, deps, ctx)
    assert.ok(second.runId && second.runId !== pinned.runId)
    bindings = listWorkspaceBindings(db, {})
    assert.equal(bindings.length, 2)
    const defaulted = bindings.find((item) => item.baselineSha === head)
    assert.ok(defaulted, '不给 baselineSha 时仍从源仓库 HEAD 建树')
  } finally {
    if (previousStore === undefined) delete process.env.PROJECT_WORKBENCH_STORE
    else process.env.PROJECT_WORKBENCH_STORE = previousStore
    try { registry && registry.closeAll() } catch { /* */ }
    try { db.close() } catch { /* */ }
    try { workspaceLease.resetLeases() } catch { /* */ }
    try { repo.cleanup() } catch { /* best effort */ }
  }
})
