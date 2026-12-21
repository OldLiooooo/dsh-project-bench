// T32 offline integration of the restricted-agent guard with a real temporary Git worktree + lease.
// No real DSH/Electron launch: fake agent/tool scopes exercise the same synchronous guard function.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import { admitWorkspace, getWorkspaceBinding, releaseWorkspace } from '../../application/workspace-admission.js'
import { lockPathsFor, resetLeases } from '../../workspaces/lease.js'
import { createDispatchGitRepo } from '../fixtures/dispatch-git-sandbox.mjs'
import { RESTRICTED_PRESET, registerRestrictedToolSurface, restrictedToolAllowlist } from '../../host/tools/restricted-surface.js'

test('T32 受限 guard × 真实临时工作树/租约：授权 FS 路径可交回真实工具；越界、未授权、cua、cwd/租约漂移均拒绝，项目写入也被停用', async () => {
  const repo = createDispatchGitRepo('wb-adr13-restricted-guard-')
  const projectRoot = join(repo.base, 'project')
  mkdirSync(projectRoot, { recursive: true })
  let db, surface
  try {
    db = new ProjectDb(join(projectRoot, '.project', 'project.db'), { projectId: 'p-rg', projectName: 'rg', root: projectRoot })
    const slice = store.createSlice(db, { type: 'workitem', key: 'rg', title: '受限守卫' })
    const admitted = admitWorkspace(db, {
      projectId: 'p-rg', unitId: 'u-rg', directionId: 'd-rg', repoRoot: repo.root,
      grantedPaths: ['src/**'], owner: 'run-rg', runId: 'run-rg', ttlMs: 60000,
    })
    assert.equal(admitted.status, 'confirmed')
    const dshSessionId = 'dsh-restricted-rg'
    const row = store.createSession(db, {
      name: '码农-rg-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId,
      context: { workspaceId: admitted.id, workspace: { id: admitted.id, canonicalRoot: admitted.canonicalRoot }, worktree: admitted.canonicalRoot },
    })
    let workingCwd = admitted.canonicalRoot
    const handlers = {}
    const guards = []
    let mask = null
    const ctx = {
      tools: { guard(fn) { guards.push(fn); return () => {} } },
      get(name) {
        if (name === 'agentPresets') return { composedPreset: (scoped) => scoped && scoped.preset }
        if (name === 'workingDirectory') return { get: () => workingCwd }
        return undefined
      },
      on(name, fn) { (handlers[name] = handlers[name] || []).push(fn) },
      agents: { list: () => [], get: () => undefined }, logger: { warn() {} },
    }
    const deps = { ctx, store, registry: { open: () => db, rootForWorkspace: (cwd) => cwd === projectRoot ? { root: projectRoot, workspaceId: 'ws' } : undefined } }
    surface = registerRestrictedToolSurface(ctx, deps)
    const inherited = restrictedToolAllowlist().map((name) => ({ name }))
    const agent = {
      session: { id: dshSessionId, header: { cwd: projectRoot, agentPreset: RESTRICTED_PRESET } },
      ctx: { preset: RESTRICTED_PRESET, tools: { getAll: () => inherited, restrict: (filter) => { mask = filter; return () => { mask = null } } } },
    }
    handlers['agent/created'][0]({ agent })
    assert.ok(mask && mask.allow.includes('write') && mask.allow.includes('read'))
    const guard = guards[0]
    mkdirSync(join(admitted.canonicalRoot, 'src'), { recursive: true })
    writeFileSync(join(admitted.canonicalRoot, 'src', 'existing.txt'), 'before\n', 'utf8')
    assert.equal(guard({ agent, name: 'write', arguments: { file_path: 'src/new.txt' } }), undefined, '确认工作树 + 已授权目录内的新文件应允许')
    assert.equal(guard({ agent, name: 'edit', arguments: { file_path: 'src/existing.txt' } }), undefined, '已授权且确实存在的文件允许交给 fs 工具')
    assert.equal(guard({ agent, name: 'session_task_report', arguments: { message: 'progress' } }), undefined, '活动任务 + confirmed 租约下允许受控汇报')
    assert.equal(guard({ agent, name: 'cua_run_code', arguments: {} }).info.code, 'RESTRICTED_TOOL_DENIED')
    assert.equal(guard({ agent, name: 'write', arguments: { file_path: '../outside.txt' } }).info.code, 'RESTRICTED_PATH_OUTSIDE')
    assert.equal(guard({ agent, name: 'write', arguments: { file_path: 'README.md' } }).info.code, 'RESTRICTED_PATH_NOT_GRANTED')
    workingCwd = repo.root
    assert.equal(guard({ agent, name: 'write', arguments: { file_path: 'src/new.txt' } }).info.code, 'RESTRICTED_WORKSPACE_MISMATCH', 'WorkingDirectory 投影被切走时必须拒绝')
    assert.equal(guard({ agent, name: 'doc_write', arguments: {} }).info.code, 'RESTRICTED_WORKSPACE_MISMATCH', 'cwd 漂移后状态写入也停止')
    workingCwd = admitted.canonicalRoot
    // 撤掉租约后同一写入也不能通过：权限不是只在启动时校验一次。
    const released = releaseWorkspace(db, admitted.id, { owner: 'run-rg', epoch: admitted.lease.epoch })
    assert.equal(released.ok, true)
    assert.ok(['RESTRICTED_WORKSPACE_UNCONFIRMED', 'RESTRICTED_WORKSPACE_UNVERIFIED'].includes(guard({ agent, name: 'write', arguments: { file_path: 'src/new.txt' } }).info.code))
    for (const name of ['doc_write', 'evidence_add', 'session_task_report', 'session_finish_task', 'todo_write']) {
      assert.ok(['RESTRICTED_WORKSPACE_UNCONFIRMED', 'RESTRICTED_WORKSPACE_UNVERIFIED'].includes(guard({ agent, name, arguments: {} }).info.code), '释放租约后 ' + name + ' 也必须停止')
    }
    assert.equal(guard({ agent, name: 'project_status', arguments: {} }), undefined, '只读查询仍可由项目 actor 守门')
    assert.equal(row.status, 'active')
  } finally {
    try { surface?.dispose() } catch { /* best effort */ }
    resetLeases()
    try { db?.close() } catch { /* closed */ }
    repo.cleanup()
  }
})

test('T32/R11 任务会话结束后，即使绑定与锁仍有效，受限文件/状态写入也须先被会话身份拒绝', () => {
  const repo = createDispatchGitRepo('wb-adr13-restricted-ended-')
  const projectRoot = join(repo.base, 'project'); mkdirSync(projectRoot, { recursive: true })
  let db, surface
  try {
    db = new ProjectDb(join(projectRoot, '.project', 'project.db'), { projectId: 'p-r11', projectName: 'rg-r11', root: projectRoot })
    const slice = store.createSlice(db, { type: 'workitem', key: 'r11', title: 'R11 结束后拒绝写入' })
    const admitted = admitWorkspace(db, { projectId: db.projectId, unitId: 'u-r11', directionId: 'd-r11', repoRoot: repo.root, grantedPaths: ['src/**'], owner: 'run-r11', runId: 'run-r11', ttlMs: 60000 })
    assert.equal(admitted.status, 'confirmed')
    const dshSessionId = 'dsh-r11-ended'
    const row = store.createSession(db, { name: '码农-' + slice.key + '-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId, context: { workspaceId: admitted.id, workspace: { id: admitted.id, canonicalRoot: admitted.canonicalRoot }, worktree: admitted.canonicalRoot } })
    const guards = []; const handlers = {}
    const ctx = {
      tools: { guard(fn) { guards.push(fn); return () => {} } },
      get(name) {
        if (name === 'agentPresets') return { composedPreset: (scoped) => scoped && scoped.preset }
        if (name === 'workingDirectory') return { get: () => admitted.canonicalRoot }
        return undefined
      },
      on(name, fn) { (handlers[name] = handlers[name] || []).push(fn) }, agents: { list: () => [] }, logger: { warn() {} },
    }
    surface = registerRestrictedToolSurface(ctx, { ctx, store, registry: { open: () => db, rootForWorkspace: () => ({ root: projectRoot, workspaceId: 'ws' }) } })
    const allow = restrictedToolAllowlist()
    const agent = { session: { id: dshSessionId, header: { cwd: projectRoot, agentPreset: RESTRICTED_PRESET } }, ctx: { preset: RESTRICTED_PRESET, tools: { getAll: () => allow.map((name) => ({ name })), restrict: () => () => {} } } }
    handlers['agent/created'][0]({ agent })
    assert.equal(guards[0]({ agent, name: 'write', arguments: { file_path: 'src/before-end.txt' } }), undefined, '活动任务 + confirmed 租约时允许')
    store.endSession(db, { id: row.id, status: 'done' })
    assert.equal(getWorkspaceBinding(db, admitted.id).status, 'confirmed', '会话终态本身不等于租约已释放')
    for (const name of ['write', 'edit', 'doc_write', 'evidence_add', 'session_task_report', 'todo_write']) {
      assert.equal(guards[0]({ agent, name, arguments: { file_path: 'src/after-end.txt' } })?.info?.code, 'RESTRICTED_SESSION_UNKNOWN', '结束后 ' + name + ' 必须被拒绝')
    }
    assert.equal(guards[0]({ agent, name: 'project_status' }), undefined, '只读查询仍走项目 actor 的 ended 只读口径，不授予写权')
    assert.equal(existsSync(join(admitted.canonicalRoot, 'src', 'after-end.txt')), false)
  } finally {
    try { surface?.dispose() } catch { /* */ }
    resetLeases(); try { db?.close() } catch { /* */ }; repo.cleanup()
  }
})

test('T32/R10 无法确认租约有效性（锁丢失、过期、token 换代）时每次文件写入都失败关闭并留下 drifted 证据', () => {
  for (const variant of ['missing', 'expired', 'fenced']) {
    const repo = createDispatchGitRepo('wb-adr13-restricted-invalid-lock-')
    const projectRoot = join(repo.base, 'project')
    mkdirSync(projectRoot, { recursive: true })
    let db, surface; let lockPaths
    try {
      db = new ProjectDb(join(projectRoot, '.project', 'project.db'), { projectId: 'p-r10-' + variant, projectName: 'rg-r10', root: projectRoot })
      const slice = store.createSlice(db, { type: 'workitem', key: 'r10-' + variant, title: 'R10 租约不可确认' })
      const admitted = admitWorkspace(db, {
        projectId: db.projectId, unitId: 'u-r10', directionId: 'd-r10-' + variant, repoRoot: repo.root, grantedPaths: ['src/**'],
        owner: 'run-r10', runId: 'run-r10-' + variant, ttlMs: 60000,
      })
      assert.equal(admitted.status, 'confirmed')
      lockPaths = lockPathsFor(admitted.canonicalRoot)
      const ownerPath = join(lockPaths.dir, 'owner.json')
      if (variant === 'missing') {
        rmSync(lockPaths.dir, { recursive: true, force: true })
      } else {
        const owner = JSON.parse(readFileSync(ownerPath, 'utf8'))
        if (variant === 'expired') owner.expiresAt = Date.now() - 5000
        else owner.token = 'another-writer-token'
        writeFileSync(ownerPath, JSON.stringify(owner), 'utf8')
      }
      const dshSessionId = 'dsh-r10-' + variant
      store.createSession(db, { name: '码农-' + slice.key + '-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId,
        context: { workspaceId: admitted.id, workspace: { id: admitted.id, canonicalRoot: admitted.canonicalRoot }, worktree: admitted.canonicalRoot } })
      const guards = []; const handlers = {}
      const ctx = {
        tools: { guard(fn) { guards.push(fn); return () => {} } },
        get(name) {
          if (name === 'agentPresets') return { composedPreset: (scoped) => scoped && scoped.preset }
          if (name === 'workingDirectory') return { get: () => admitted.canonicalRoot }
          return undefined
        },
        on(name, fn) { (handlers[name] = handlers[name] || []).push(fn) }, agents: { list: () => [] }, logger: { warn() {} },
      }
      const deps = { ctx, store, registry: { open: () => db, rootForWorkspace: () => ({ root: projectRoot, workspaceId: 'ws' }) } }
      surface = registerRestrictedToolSurface(ctx, deps)
      const allow = restrictedToolAllowlist()
      const agent = {
        session: { id: dshSessionId, header: { cwd: projectRoot, agentPreset: RESTRICTED_PRESET } },
        ctx: { preset: RESTRICTED_PRESET, tools: { getAll: () => allow.map((name) => ({ name })), restrict: () => () => {} } },
      }
      handlers['agent/created'][0]({ agent })
      const decision = guards[0]({ agent, name: 'write', arguments: { file_path: 'src/blocked-' + variant + '.txt' } })
      assert.equal(decision?.info?.code, 'RESTRICTED_WORKSPACE_UNVERIFIED', variant + ' 必须拒绝写入')
      const expected = { missing: 'LEASE_MISSING', expired: 'LEASE_EXPIRED', fenced: 'LEASE_FENCED' }[variant]
      assert.match(decision.reason, new RegExp(expected), variant + ' 拒绝原因必须可核对：' + decision.reason)
      assert.equal(getWorkspaceBinding(db, admitted.id).status, 'drifted', variant + ' 失败后绑定应标为 drifted 而非继续 confirmed')
      assert.equal(existsSync(join(admitted.canonicalRoot, 'src', 'blocked-' + variant + '.txt')), false, 'guard 本身不得产生文件')
    } finally {
      try { surface?.dispose() } catch { /* */ }
      resetLeases()
      try { db?.close() } catch { /* */ }
      if (lockPaths) { try { rmSync(lockPaths.dir, { recursive: true, force: true }) } catch { /* */ } try { rmSync(lockPaths.epochFile, { force: true }) } catch { /* */ } }
      repo.cleanup()
    }
  }
})
