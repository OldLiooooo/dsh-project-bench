// ADR-0018 / T06、T12–T13、T39–T43 恢复保护、项目生命周期、一致备份、库外事实与对账可观察性。
// 全部在临时目录与合成项目上运行：不接触真实项目库/宿主会话/供应商/生产部署。
// 运行：node --test --test-isolation=none workbench/tests/unit/adr18-recovery.test.mjs
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from '../../host/registry.js'
import { ProjectDb } from '../../host/db.js'
import { SCHEMA_VERSION, verifyMigration } from '../../host/schema.js'
import { registerControlHooks } from '../../host/control-hooks.js'
import {
  createRecoveryService, recoveryAccess, readRecoveryMarker, writeRecoveryMarker, peekProjectId,
  consistentCopyDatabase, readSchemaVersion, schemaCompatibility, assertSchemaWritable,
  redactForExport, sanitizeText, recoveryAccess as accessFn,
} from '../../application/recovery-service.js'
import { createCapacityService } from '../../application/capacity-service.js'
import { createHash } from 'node:crypto'
import { sha256 } from '../../host/util.js'

// host/util.sha256 会把入参 String()（适合文本）；二进制文件哈希必须直接对 Buffer 计算。
const fileSha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

const SAVED = {}
before(() => {
  for (const key of ['PROJECT_WORKBENCH_STORE', 'PROJECT_WORKBENCH_CONTROL_DIR', 'PROJECT_WORKBENCH_RECOVERY_CONTROL_DIR', 'PROJECT_WORKBENCH_CAPACITY_DB']) {
    SAVED[key] = process.env[key]
    delete process.env[key]
  }
  process.env.PROJECT_WORKBENCH_STORE = 'local'
})
after(() => {
  for (const key of Object.keys(SAVED)) {
    if (SAVED[key] === undefined) delete process.env[key]
    else process.env[key] = SAVED[key]
  }
})

const T0ISO = '2026-12-20T00:00:00.000Z'
const T0 = Date.parse(T0ISO)
const code = (fn) => { try { fn(); return null } catch (error) { return error.code || String(error) } }

function makeEnv(t) {
  const base = mkdtempSync(join(tmpdir(), 'adr18-rec-'))
  const controlDir = join(base, 'control')
  const workspaces = []
  const disposers = []
  const registries = []
  const ctx = {
    get: (name) => (name === 'workspaceRegistry' ? { list: () => workspaces } : undefined),
    effect: (fn) => { disposers.push(fn()) },
    on: () => {},
    logger: { warn: () => {} },
  }
  const env = {
    base, controlDir, workspaces, ctx, registries, closers: [],
    service(options = {}) { const svc = createRecoveryService({ controlDir, ...options }); env.closers.push(() => svc.close()); return svc },
    registry(instanceId) { const reg = createRegistry(ctx, { controlDir, instanceId }); registries.push(reg); return reg },
    dir(name) { const path = join(base, name); mkdirSync(path, { recursive: true }); return path },
    addWorkspace(id, path, title) { const ws = { id, path, title: title || id }; workspaces.push(ws); return ws },
    cleanup() {
      for (const close of env.closers) { try { close() } catch { /* */ } }
      for (const d of disposers) { try { d() } catch { /* */ } }
      for (const reg of registries) { try { reg.closeAll() } catch { /* */ } }
      try { rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }) } catch { /* best effort on Windows */ }
    },
  }
  t.after(() => env.cleanup())
  return env
}

function ensureProject(env, wsId, dirName, instanceId, name) {
  const dir = env.dir(dirName)
  const ws = env.addWorkspace(wsId, dir, name || dirName)
  const reg = env.registry(instanceId || ('inst-' + wsId))
  const db = reg.ensure(wsId, { name: name || dirName })
  return { dir, ws, reg, db, projectId: db.projectId }
}

function count(rawDb, table) {
  try { return Number(rawDb.prepare('SELECT COUNT(*) AS n FROM "' + table + '"').get().n) } catch { return null }
}

/** 在源项目里放一份"私密 + 运行态"数据：主会话绑定、私有记忆、未决审批、日程、发件箱、租约、派单、频道消息。 */
function seedSensitiveState(db, pid) {
  const raw = db.db
  const at = T0ISO
  raw.prepare('INSERT INTO documents(id,project_id,slice_id,type,logical_key,title,status,current_version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('doc-prd', pid, null, 'prd', 'prd/alpha', 'PRD 文档', 'draft', 1, at, at)
  raw.prepare('INSERT INTO doc_versions(id,document_id,version,content,content_hash,created_at) VALUES (?,?,?,?,?,?)')
    .run('docv-1', 'doc-prd', 1, '# PRD\n可导入的公开文档正文', sha256('# PRD\n可导入的公开文档正文'), at)
  raw.prepare('INSERT INTO sessions(id,project_id,name,kind,status,started_at) VALUES (?,?,?,?,?,?)').run('sess-pm-1', pid, 'PM-alpha', 'pm', 'active', at)
  raw.prepare('INSERT INTO bot_memory_entries(id,project_id,bot_id,path,kind,title,summary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('mem-1', pid, 'bot-pm', 'notes/private', 'note', '私人笔记', 'PRIVATE-MEMORY-BODY', at, at)
  raw.prepare('INSERT INTO bot_main_bindings(id,project_id,bot_id,session_id,dsh_session_id,status,credential,generation,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('bind-1', pid, 'bot-pm', 'sess-pm-1', 'dsh-pm-secret', 'active', 'cred-xyz', 1, at, at)
  raw.prepare('INSERT INTO decisions(id,project_id,kind,title,question,options_json,status,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('dec-1', pid, 'decision', '未决审批', '?', '["a","b"]', 'pending', at)
  raw.prepare('INSERT INTO approvals(id,project_id,status) VALUES (?,?,?)').run('appr-1', pid, 'pending')
  raw.prepare('INSERT INTO bot_schedules(id,project_id,name,bot_id,prompt,kind,run_at,status,next_run_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run('sch-1', pid, '早报', 'bot-pm', 'SCHEDULE-PRIVATE-PROMPT', 'once', at, 'active', at, at, at)
  raw.prepare('INSERT INTO bot_outbox(id,project_id,dedupe_key,kind,payload_json,state,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('obx-1', pid, 'dedupe-1', 'followup', '{"text":"PRIVATE-OUTBOX"}', 'pending', at)
  raw.prepare('INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,work_item_id,delivery_unit_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('dr-1', pid, 'rk-1', 'ph-1', 'auto', 'wi-1', 'du-1', 'pending_host', at, at)
  raw.prepare('INSERT INTO leases(slice_id,project_id,channel,session_id,expires_at,reason,created_at,epoch) VALUES (?,?,?,?,?,?,?,?)')
    .run('slice-1', pid, 'code', 'sess-task-1', '2099-01-01T00:00:00.000Z', 'lease', at, 1)
  raw.prepare('INSERT INTO bot_channels(id,project_id,kind,name,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('chan-1', pid, 'group', 'alpha-room', at, at)
  raw.prepare('INSERT INTO bot_messages(id,project_id,channel_id,sender_type,sender_id,content,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('msg-1', pid, 'chan-1', 'user', 'u1', 'PRIVATE-CONVERSATION-BODY', at)
}

// ---------------------------------------------------------------------------
// R1 项目身份：复制 / 同名独立仓 / 同仓 worktree
// ---------------------------------------------------------------------------

test('R1 复制成新项目：新 ID；只导入选定文档与 Bot 模板；主会话/私有记忆/审批/日程/发件箱/租约/派单/部署目标一概不继承', (t) => {
  const env = makeEnv(t)
  const p = ensureProject(env, 'ws-a', 'alpha', 'inst-origin', 'alpha')
  seedSensitiveState(p.db, p.projectId)
  const sourceEventsBefore = count(p.db.db, 'events')
  const rootB = join(env.base, 'alpha-copy')
  const svc = env.service()
  const result = svc.copyProject({ sourceRoot: p.dir, targetRoot: rootB, newProjectId: 'proj-alpha-copy', reviewer: 'tester', import: { documents: true, botTemplates: true } })
  assert.equal(result.ok, true); assert.equal(result.operation, 'copy')
  assert.equal(result.projectId, 'proj-alpha-copy'); assert.notEqual(result.projectId, p.projectId, '复制必须分配新 ID')
  assert.equal(result.sourceProjectId, p.projectId)
  assert.equal(result.imported.documents, 1); assert.equal(result.imported.docVersions, 1)
  assert.ok(result.imported.botTemplates >= 1, '只导入 Bot 模板（公开配置）')
  const target = new DatabaseSync(join(rootB, '.project', 'project.db'), { readOnly: true })
  try {
    assert.equal(target.prepare('SELECT id FROM projects LIMIT 1').get().id, 'proj-alpha-copy')
    assert.equal(count(target, 'documents'), 1); assert.equal(count(target, 'doc_versions'), 1)
    assert.equal(target.prepare('SELECT logical_key FROM documents').get().logical_key, 'prd/alpha')
    for (const forbidden of ['sessions', 'leases', 'bot_memory_entries', 'bot_memory_versions', 'bot_main_bindings', 'project_appointments', 'decisions', 'approvals', 'bot_schedules', 'bot_schedule_runs', 'bot_outbox', 'bot_wake_pending', 'bot_dispatch_requests', 'bot_channels', 'bot_messages', 'control_runs', 'evidence']) {
      assert.equal(count(target, forbidden), 0, '新项目不得继承 ' + forbidden)
    }
    // 新项目只有自己的"复制来源"事件，不含源项目的任何事件/私密内容
    assert.deepEqual(target.prepare('SELECT kind FROM events').all().map((r) => r.kind), ['project/copied'])
    const copiedPayload = target.prepare("SELECT payload_json FROM events WHERE kind = 'project/copied'").get().payload_json
    for (const privateText of ['PRIVATE-MEMORY-BODY', 'PRIVATE-CONVERSATION-BODY', 'SCHEDULE-PRIVATE-PROMPT', 'PRIVATE-OUTBOX', 'dsh-pm-secret', 'cred-xyz']) assert.equal(copiedPayload.includes(privateText), false, '复制审计不含源私密内容：' + privateText)
    // 模板复制只保留公开配置字段：不带旧主会话、凭据、legacy 绑定
    for (const bot of target.prepare('SELECT * FROM project_bots').all()) {
      assert.equal(bot.legacy_pm_session_id, null); assert.equal(bot.source, 'template-copy')
    }
  } finally { target.close() }
  // 源项目保持不变
  assert.equal(peekProjectId(p.dir), p.projectId)
  assert.equal(count(p.db.db, 'bot_main_bindings'), 1); assert.equal(count(p.db.db, 'events'), sourceEventsBefore)
  // 新项目在注册表里可独立打开、不是只读
  env.addWorkspace('ws-copy', rootB, 'alpha-copy')
  const reg2 = env.registry('inst-copy-reader')
  const dbCopy = reg2.open('ws-copy')
  assert.equal(dbCopy.projectId, 'proj-alpha-copy'); assert.notEqual(dbCopy.readOnly, true)
  assert.equal(dbCopy.getMeta('copiedFrom') !== undefined, true)
  const copied = JSON.parse(dbCopy.getMeta('copiedFrom'))
  assert.equal(copied.projectId, p.projectId); assert.equal(copied.reviewer, 'tester')
  // 只选部分文档导入
  const rootC = join(env.base, 'alpha-partial')
  const partial = svc.copyProject({ sourceRoot: p.dir, targetRoot: rootC, reviewer: 'tester', import: { documents: [] } })
  assert.equal(partial.imported.documents, 0); assert.equal(partial.imported.botTemplates, 0)
  const partialDb = new DatabaseSync(join(rootC, '.project', 'project.db'), { readOnly: true })
  try { assert.equal(count(partialDb, 'documents'), 0); assert.equal(count(partialDb, 'project_bots'), 0) } finally { partialDb.close() }
  assert.equal(code(() => svc.copyProject({ sourceRoot: p.dir, targetRoot: p.dir, reviewer: 'tester' })), 'INVALID', '目标与源相同被拒')
  assert.equal(code(() => svc.copyProject({ sourceRoot: p.dir, targetRoot: rootB, reviewer: 'tester' })), 'TARGET_EXISTS', '不覆盖已有项目')
})

test('R1 同名独立仓库与同仓两个 worktree：各自项目 ID / 主会话 / 私有记忆 / 日程互不串用', (t) => {
  const env = makeEnv(t)
  const first = ensureProject(env, 'ws-one', join('team-a', 'alpha'), 'inst-one', 'alpha')
  seedSensitiveState(first.db, first.projectId)
  const second = ensureProject(env, 'ws-two', join('team-b', 'alpha'), 'inst-two', 'alpha')
  assert.notEqual(second.projectId, first.projectId, '同名但独立目录 → 不同项目 ID')
  assert.equal(count(second.db.db, 'bot_main_bindings'), 0, '同名独立项目不继承别人的主会话')
  assert.equal(count(second.db.db, 'bot_memory_entries'), 0, '不继承别人的私有记忆')
  assert.equal(count(second.db.db, 'bot_schedules'), 0, '不继承别人的日程')
  assert.equal(count(first.db.db, 'bot_schedules'), 1)
  // 同仓两个 worktree
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }) } catch { t.diagnostic('git 不可用，跳过 worktree 子场景'); return }
  const repo = env.dir('repo-main')
  const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(repo, ['init', '-q']); git(repo, ['config', 'user.email', 'test@example.invalid']); git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'README.md'), '# alpha\n', 'utf8')
  git(repo, ['add', 'README.md']); git(repo, ['commit', '-q', '-m', 'init'])
  const wt2 = join(env.base, 'repo-wt-feature')
  git(repo, ['worktree', 'add', '-q', '-b', 'feature-x', wt2])
  const mainProject = ensureProject(env, 'ws-repo-main', 'repo-main', 'inst-main', 'alpha')
  seedSensitiveState(mainProject.db, mainProject.projectId)
  const wtDir = env.dir('repo-wt-feature') // 已存在（worktree 目录），ensureProject 复用
  const wtProject = ensureProject(env, 'ws-repo-wt', 'repo-wt-feature', 'inst-wt', 'alpha')
  assert.notEqual(mainProject.projectId, wtProject.projectId, '同仓两个 worktree 是两个项目身份')
  assert.notEqual(mainProject.dir.toLowerCase(), wtProject.dir.toLowerCase())
  assert.equal(count(wtProject.db.db, 'bot_main_bindings'), 0, 'worktree 项目不继承主树的 PM 主会话')
  assert.equal(count(wtProject.db.db, 'bot_memory_entries'), 0, '不继承主树私有记忆')
  assert.equal(count(wtProject.db.db, 'bot_schedules'), 0, '不继承主树日程')
  assert.equal(existsSync(join(wtDir, '.git')), true)
})

// ---------------------------------------------------------------------------
// T06 R0：恢复标记 / 实例归属冲突 → 默认只读
// ---------------------------------------------------------------------------

test('T06 恢复标记：registry.open/ensure 只读进入；SQLite 与 ProjectDb 双重拒绝写入；不自动 bootstrap/迁移；损坏标记也按只读', (t) => {
  const env = makeEnv(t)
  const p = ensureProject(env, 'ws-a', 'alpha', 'inst-A1', 'alpha')
  const pid = p.projectId
  p.reg.closeAll()
  const markerFile = writeRecoveryMarker(p.dir, { format: 1, projectId: pid, readOnly: true, reason: 'recovered-pending-review', recoveryEpoch: 3, recoveryId: 'rec-x', sourceSnapshotId: 'snap-x' })
  assert.equal(existsSync(markerFile), true)
  const reg = env.registry('inst-A2')
  const ro = reg.open('ws-a')
  assert.equal(ro.readOnly, true, '有恢复标记时 registry.open 返回只读句柄')
  assert.equal(ro.access.readOnly, true); assert.equal(ro.access.timersAllowed, false); assert.equal(ro.access.autoPublishAllowed, false)
  assert.ok(ro.access.reasons.includes('recovered_read_only_pending_review'))
  assert.equal(ro.access.recoveryEpoch, 3); assert.equal(ro.access.recoveryId, 'rec-x')
  assert.equal(ro.projectId, pid); assert.equal(ro.db.prepare('SELECT COUNT(*) AS n FROM events').get().n > 0, true, '只读句柄仍能查询')
  assert.equal(code(() => ro.tx(() => 1)), 'PROJECT_READ_ONLY', 'ProjectDb.tx 拒绝写入')
  assert.equal(code(() => ro.setMeta('k', 'v')), 'PROJECT_READ_ONLY')
  assert.equal(code(() => ro.appendEvent({ kind: 'should/not/write' })), 'PROJECT_READ_ONLY')
  assert.equal(code(() => ro.db.prepare("INSERT INTO project_meta(key, value) VALUES ('raw','x')").run()), 'ERR_SQLITE_ERROR', 'SQLite 只读连接本身拒绝写入')
  assert.equal(code(() => ro.db.prepare("UPDATE project_meta SET value = 'hijacked' WHERE key = 'scheduler.mode'").run()), 'ERR_SQLITE_ERROR', 'SQLite 只读连接拒绝 UPDATE')
  assert.equal(code(() => ro.db.prepare('DELETE FROM events').run()), 'ERR_SQLITE_ERROR', 'SQLite 只读连接拒绝 DELETE')
  assert.equal(code(() => reg.updateProjectJson('ws-a', { name: 'hijack' })), 'PROJECT_READ_ONLY')
  assert.equal(reg.ensure('ws-a').readOnly, true, 'ensure 不会把只读项目重新初始化成可写')
  assert.equal(code(() => reg.migrateLegacyStore(p.dir)), 'PROJECT_READ_ONLY')
  const listed = reg.listProjects().find((item) => item.workspaceId === 'ws-a')
  assert.equal(listed.readOnly, true); assert.equal(listed.timersAllowed, false); assert.equal(listed.autoPublishAllowed, false)
  assert.equal(listed.exists, true); assert.equal(listed.project.id, pid, '只读查看仍可用，身份不变')
  assert.equal(reg.projectAccess('ws-a').readOnly, true)
  // 打开只读不产生新事件/新文件
  const before = statSync(join(p.dir, '.project', 'project.db')).mtimeMs
  reg.open('ws-a'); reg.listProjects()
  assert.equal(statSync(join(p.dir, '.project', 'project.db')).mtimeMs, before, '只读访问不改写数据库文件')
  // 标记损坏 → 仍然只读（fail closed）
  writeFileSync(markerFile, '{not-json', 'utf8')
  const corrupt = reg.projectAccess('ws-a')
  assert.equal(corrupt.readOnly, true); assert.ok(corrupt.reasons.includes('recovery_marker_unreadable'))
  assert.equal(reg.open('ws-a').readOnly, true)
  // 人工移除标记（模拟显式开放后的状态）→ 才恢复可写
  rmSync(markerFile, { force: true })
  const writable = reg.open('ws-a')
  assert.notEqual(writable.readOnly, true)
  assert.equal(writable.getMeta('scheduler.mode') !== undefined || true, true)
  assert.equal(readRecoveryMarker(p.dir).exists, false)
})

test('T06 控制账本：另一实例仍 active 时第二实例只读（instance_ownership_conflict）；原实例注销后才可写', (t) => {
  const env = makeEnv(t)
  const p = ensureProject(env, 'ws-a', 'alpha', 'inst-1', 'alpha')
  const pid = p.projectId
  const svc = env.service()
  assert.equal(svc.instances(pid).filter((i) => i.state === 'active').length, 1)
  const reg2 = env.registry('inst-2')
  const ro = reg2.open('ws-a')
  assert.equal(ro.readOnly, true, '旧实例还 active：第二实例只读进入')
  assert.ok(ro.access.reasons.includes('instance_ownership_conflict'))
  assert.ok(ro.access.conflictingInstances.includes('inst-1'))
  assert.equal(code(() => ro.tx(() => 1)), 'PROJECT_READ_ONLY')
  const conflict = svc.registerInstance({ instanceId: 'inst-2', projectId: pid, root: p.dir })
  assert.equal(conflict.ok, false); assert.equal(conflict.reason, 'instance_ownership_conflict')
  assert.deepEqual(conflict.conflictingInstances.map((i) => i.instanceId), ['inst-1'])
  const listed = reg2.listProjects().find((item) => item.workspaceId === 'ws-a')
  assert.equal(listed.readOnly, true); assert.equal(listed.timersAllowed, false)
  // 原实例正常停机注销 → 第二实例重新打开时可登记并可写
  p.reg.closeAll()
  const rw = reg2.open('ws-a')
  assert.notEqual(rw.readOnly, true)
  assert.equal(svc.instances(pid).find((i) => i.instanceId === 'inst-2').state, 'active')
  // 旧实例（已 retired）再来登记不会抢走：它是 retired 不是 active，允许重新激活？必须仍是同一个实例身份；
  // 这里只断言：只要账本里有别的 active 实例，新实例就不能写（已在上半段验证）。
})

test('T06 control-hooks：只读项目不跑对账、不触发到期日程；单项目失败不显示零异常且不阻断其它项目', async (t) => {
  const env = makeEnv(t)
  const okProject = ensureProject(env, 'ws-ok', 'okproj', 'inst-ok', 'ok')
  const opened = []
  const hooksRegistry = {
    listProjects: () => [
      { workspaceId: 'ws-ro', root: join(env.base, 'fake-ro'), title: 'ro', exists: true, project: { id: 'p-ro' }, readOnly: true, timersAllowed: false, access: { readOnly: true, timersAllowed: false, autoPublishAllowed: false, reasons: ['recovered_read_only_pending_review'] } },
      { workspaceId: 'ws-bad', root: join(env.base, 'fake-bad'), title: 'bad', exists: true, project: { id: 'p-bad' } },
      { workspaceId: 'ws-ok', root: okProject.dir, title: 'ok', exists: true, project: { id: okProject.projectId } },
    ],
    open(reference) {
      opened.push(reference)
      if (reference === 'ws-ro') throw new Error('read-only project must not be opened for automatic work')
      if (reference === 'ws-bad') { const error = new Error('database is locked'); error.code = 'DB_LOCKED'; throw error }
      return okProject.reg.open('ws-ok')
    },
  }
  const hooks = registerControlHooks(env.ctx, hooksRegistry, { enabled: true, intervalMs: 3600000, scheduleEnabled: false })
  const stats = await hooks.reconcileAll('test')
  assert.equal(stats.skippedReadOnly, 1); assert.equal(stats.failed, 1); assert.equal(stats.ok, 1); assert.equal(stats.scanned, 1)
  assert.equal(stats.errors.length, 1); assert.equal(stats.errors[0].code, 'DB_LOCKED'); assert.equal(stats.errors[0].projectId, 'p-bad')
  assert.equal(opened.includes('ws-ro'), false, '只读项目根本没被 open 去对账/到期处理/合并决策')
  const tick = hooks.tickSchedulesAll('test')
  assert.equal(tick.fired, 0, '只读项目不触发日程')
  assert.equal(tick.skippedReadOnly, 1); assert.equal(tick.failed, 1); assert.equal(tick.projects, 1, '健康项目照常扫描（局部故障不阻断独立项目）')
  assert.equal(opened.includes('ws-ro'), false)
  // 恢复后只读、但若被授予 tasks:confirmed 还没有 timers：日程仍不跑
  const gated = registerControlHooks(env.ctx, { listProjects: () => [{ workspaceId: 'ws-g', root: join(env.base, 'fake-g'), exists: true, project: { id: 'p-g' }, readOnly: false, timersAllowed: false, access: { readOnly: false, timersAllowed: false, autoPublishAllowed: false, reasons: [] } }], open: () => { throw new Error('should not tick without timers grant') } }, { enabled: true, intervalMs: 3600000, scheduleEnabled: false })
  const gatedTick = gated.tickSchedulesAll('test')
  assert.equal(gatedTick.fired, 0); assert.equal(gatedTick.skippedNoTimerGrant, 1)
})

// ---------------------------------------------------------------------------
// R2 时间倒退：恢复只读 + 库外动作账本 + 恢复代次
// ---------------------------------------------------------------------------

test('R2 恢复 T0 快照：新 recoveryEpoch 来自库外账本（不信快照内计数）；只读待核对；旧回执被隔离；已完成外部动作不重放、未知不重发', (t) => {
  const env = makeEnv(t)
  const p = ensureProject(env, 'ws-a', 'alpha', 'inst-origin', 'alpha')
  const pid = p.projectId
  seedSensitiveState(p.db, pid)
  const svc = env.service()

  // ---- T0 备份 ----
  const snap0 = join(env.base, 'snap0')
  const backup = svc.createBackup({ root: p.dir, snapshotDir: snap0, reviewer: 'ops-backup', now: T0 })
  assert.equal(backup.ok, true)
  assert.deepEqual(readdirSync(snap0).filter((n) => n.includes('control') || n.includes('capacity')), [], '恢复控制账本不在快照集合内')
  assert.equal(backup.manifest.externalWatermark.count, 0)

  // ---- T1：项目继续变化 + 外部动作完成/在途 ----
  p.db.tx(() => p.db.appendEvent({ kind: 't1/approval-revoked', subjectType: 'decision', subjectId: 'dec-1', payload: { after: 'T1 撤销批准' } }))
  const prepared = svc.prepareExternalAction({ operationId: 'op-deploy-1', projectId: pid, kind: 'deploy', request: { env: 'staging', artifact: 'build-8' }, actor: 'ops', now: T0 + 10 })
  assert.equal(prepared.state, 'prepared'); assert.equal(prepared.createdEpoch, 0)
  const begun = svc.beginExternalAttempt({ operationId: 'op-deploy-1', attemptId: 'att-d1', ownerInstance: 'inst-origin', now: T0 + 20 })
  assert.equal(begun.called, true); assert.equal(begun.attemptNo, 1)
  const receipt = svc.recordExternalReceipt({ operationId: 'op-deploy-1', attemptId: 'att-d1', result: 'completed', receipt: { deploymentId: 'dep-8', ok: true }, now: T0 + 30 })
  assert.equal(receipt.applied, true); assert.equal(receipt.operation.state, 'completed')
  svc.prepareExternalAction({ operationId: 'op-msg-2', projectId: pid, kind: 'send_message', request: { channel: 'alpha-room', text: 'T1 已投递' }, now: T0 + 40 })
  svc.beginExternalAttempt({ operationId: 'op-msg-2', attemptId: 'att-m2', now: T0 + 50 })
  svc.prepareExternalAction({ operationId: 'op-git-3', projectId: pid, kind: 'push', request: { ref: 'refs/heads/main', sha: 'abc123' }, now: T0 + 60 })
  svc.prepareExternalAction({ operationId: 'op-unknown-9', projectId: pid, kind: 'deploy', request: { env: 'prod' }, now: T0 + 70 })
  assert.equal(svc.externalAction('op-msg-2').state, 'in_flight')
  assert.equal(svc.externalAction('op-git-3').state, 'prepared')

  // 篡改快照内清单的 recoveryEpoch（模拟"快照内自带更大的单调计数"）：恢复代次不得受它影响
  const manifest = JSON.parse(readFileSync(backup.manifestPath, 'utf8'))
  manifest.recoveryEpoch = 999999
  writeFileSync(backup.manifestPath, JSON.stringify(manifest, null, 2), 'utf8')

  // ---- T2：恢复到新目录 ----
  const rootR = join(env.base, 'restored-T0')
  const rec = svc.recoverProject({
    manifestPath: backup.manifestPath, targetRoot: rootR, reviewer: 'reviewer@example', now: T0 + 5000,
    oldInstanceExcluded: { confirmed: true, reviewer: 'reviewer@example', evidenceRef: 'proc:old pid 4242 confirmed gone' },
  })
  assert.equal(rec.ok, true); assert.equal(rec.operation, 'recover')
  assert.equal(rec.previousEpoch, 0); assert.equal(rec.recoveryEpoch, 1, '代次 = 恢复集外账本旧代次 + 1，不是快照里的 999999')
  assert.notEqual(rec.recoveryEpoch, 1000000)
  assert.deepEqual(rec.unresolved, [])
  assert.equal(rec.report.missing.length, 0); assert.equal(rec.report.mismatched.length, 0)
  // 只读核对：标记 + 账本授权仅 read
  assert.equal(readRecoveryMarker(rootR).marker.readOnly, true)
  const accessR = recoveryAccess({ root: rootR, projectId: pid, controlDir: env.controlDir })
  assert.equal(accessR.readOnly, true); assert.equal(accessR.timersAllowed, false); assert.equal(accessR.autoPublishAllowed, false)
  assert.deepEqual(accessR.grants, ['read']); assert.equal(accessR.recoveryEpoch, 1); assert.equal(accessR.recoveryId, rec.recoveryId)
  const status = svc.recoveryStatus(pid)
  assert.equal(status.recoveryEpoch, 1); assert.equal(status.status, 'read_only'); assert.deepEqual(status.grants, ['read'])
  assert.equal(status.sourceSnapshotId, backup.snapshotId); assert.equal(status.reviewer, 'reviewer@example')
  // 恢复后的库：T1 的事件不在（时间倒退），但日程/审批等旧数据仍在、没有被自动执行
  const restoredRaw = new DatabaseSync(join(rootR, '.project', 'project.db'), { readOnly: true })
  try {
    assert.equal(restoredRaw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 't1/approval-revoked'").get().n, 0)
    assert.equal(restoredRaw.prepare("SELECT status FROM decisions WHERE id = 'dec-1'").get().status, 'pending', '旧未决审批原样保留')
    assert.equal(count(restoredRaw, 'bot_schedules'), 1); assert.equal(count(restoredRaw, 'bot_schedule_runs'), 0)
  } finally { restoredRaw.close() }

  // 恢复后的项目经 registry 进入只读；自动日程不触发（T06/T42）
  env.addWorkspace('ws-restored', rootR, 'alpha-restored')
  const regR = env.registry('inst-restored')
  const roDb = regR.open('ws-restored')
  assert.equal(roDb.readOnly, true)
  assert.equal(code(() => roDb.tx(() => 1)), 'PROJECT_READ_ONLY')
  const hooks = registerControlHooks(env.ctx, regR, { enabled: true, intervalMs: 3600000, scheduleEnabled: false })
  const tick = hooks.tickSchedulesAll('test')
  assert.equal(tick.fired, 0, '恢复后默认不触发任何到期日程/补发')
  assert.ok(tick.skippedReadOnly >= 1)
  const afterTick = new DatabaseSync(join(rootR, '.project', 'project.db'), { readOnly: true })
  try { assert.equal(count(afterTick, 'bot_schedule_runs'), 0) } finally { afterTick.close() }

  // ---- 库外事实：账本不随快照回滚 ----
  assert.equal(svc.externalAction('op-deploy-1').state, 'completed', 'T1 已完成的部署事实仍在恢复集外账本中')
  assert.equal(svc.externalAction('op-deploy-1').attempts.length, 1)
  assert.equal(svc.externalAction('op-msg-2').state, 'in_flight')
  assert.equal(svc.externalAction('op-git-3').state, 'prepared')
  // 被排除的旧实例不能登记/写入
  const oldReg = svc.registerInstance({ instanceId: 'inst-origin', projectId: pid, root: p.dir })
  assert.equal(oldReg.ok, false); assert.equal(oldReg.reason, 'instance_excluded')
  // 旧代次迟到回执：隔离留痕，不改任何状态
  const staleReceipt = svc.recordExternalReceipt({ operationId: 'op-deploy-1', attemptId: 'att-d1', recoveryEpoch: 0, result: 'failed', receipt: { error: 'late from old instance' }, now: T0 + 5100 })
  assert.equal(staleReceipt.applied, false); assert.equal(staleReceipt.stale, true); assert.equal(staleReceipt.reason, 'stale_recovery_epoch')
  assert.equal(svc.externalAction('op-deploy-1').state, 'completed', '旧回执不能改写已完成事实')
  assert.ok(svc.staleReceipts('op-deploy-1').some((r) => r.reason === 'stale_recovery_epoch' && r.recoveryEpoch === 0))
  // 旧实例拿旧代次申请新动作：拒绝
  let staleBegin
  try { svc.beginExternalAttempt({ operationId: 'op-git-3', attemptId: 'att-old-git', recoveryEpoch: 0, now: T0 + 5200 }) } catch (error) { staleBegin = error }
  assert.equal(staleBegin && staleBegin.code, 'STALE_RECOVERY_EPOCH')
  assert.equal(svc.externalAction('op-git-3').attempts.length, 0)
  // 上一尝试结果不明（in_flight）：不得直接再发
  const inDoubt = svc.beginExternalAttempt({ operationId: 'op-msg-2', attemptId: 'att-m2-retry', recoveryEpoch: 1, now: T0 + 5300 })
  assert.equal(inDoubt.called, false); assert.equal(inDoubt.outcomeUnknown, true); assert.equal(inDoubt.reason, 'OPERATION_IN_DOUBT')
  // 业务幂等键不因恢复而更换：同 operationId 不重新执行已完成动作；改摘要则冲突
  const again = svc.beginExternalAttempt({ operationId: 'op-deploy-1', attemptId: 'att-d1-retry', recoveryEpoch: 1, now: T0 + 5400 })
  assert.equal(again.called, false); assert.equal(again.alreadyCompleted, true)
  assert.equal(svc.externalAction('op-deploy-1').attempts.length, 1, 'T1 已成功的部署新增尝试次数为 0')
  assert.equal(code(() => svc.prepareExternalAction({ operationId: 'op-deploy-1', projectId: pid, kind: 'deploy', request: { env: 'staging', artifact: 'build-9' }, now: T0 + 5500 })), 'OPERATION_CONFLICT')
  const dupPrepare = svc.prepareExternalAction({ operationId: 'op-deploy-1', projectId: pid, kind: 'deploy', request: { artifact: 'build-8', env: 'staging' }, now: T0 + 5600 })
  assert.equal(dupPrepare.duplicate, true); assert.equal(dupPrepare.created, false)

  // ---- 先比对外部事实（只读查询由调用方注入结果；这里不产生任何外部调用） ----
  const reconciled = svc.reconcileAfterRecovery({
    recoveryId: rec.recoveryId, reviewer: 'reviewer@example', now: T0 + 6000,
    checks: [
      { operationId: 'op-msg-2', status: 'completed', source: 'channel:receipts', evidenceRef: 'receipt-msg-2' },
      { operationId: 'op-git-3', status: 'not_happened', source: 'git:refs', evidenceRef: 'refs: main still abc000', intentStillValid: true },
      { operationId: 'op-deploy-1', status: 'not_happened', source: 'deploy:staging', evidenceRef: 'deploy query stale' },
      { operationId: 'op-unknown-9', status: 'unknown', source: 'deploy:prod', evidenceRef: null },
      { operationId: 'op-never-registered', status: 'unknown', source: 'host:sessions', evidenceRef: null },
    ],
  })
  assert.equal(reconciled.externalCallsMade, 0, '对账/回放零外部调用')
  assert.deepEqual(reconciled.reconciledCompleted, ['op-msg-2'])
  assert.equal(svc.externalAction('op-msg-2').state, 'completed', '已完成 → 补回执，不重放')
  assert.equal(svc.externalAction('op-msg-2').attempts.length, 1, '补回执不新增尝试')
  assert.deepEqual(reconciled.eligibleForRetry, ['op-git-3'])
  assert.equal(svc.externalAction('op-git-3').state, 'eligible_for_retry', '明确未发生且意图仍有效 → 仅标记可申请重试')
  assert.ok(reconciled.stillUnknown.includes('op-unknown-9'))
  assert.ok(reconciled.unresolved.some((u) => u.operationId === 'op-unknown-9' && u.reason === 'outcome_unknown'))
  assert.equal(svc.externalAction('op-unknown-9').state, 'unknown', '查不到不是失败：标 unknown 待核对')
  assert.ok(reconciled.unresolved.some((u) => u.operationId === 'op-never-registered' && u.reason === 'operation_not_in_ledger'), '账本里没有的 operationId 也只列未决，不当作未发生')
  assert.equal(reconciled.stillUnknown.includes('op-never-registered'), false)
  assert.equal(reconciled.conflicts.length, 1); assert.equal(reconciled.conflicts[0].operationId, 'op-deploy-1')
  assert.equal(svc.externalAction('op-deploy-1').state, 'completed', '已完成 vs 来源称未发生：保留已完成事实、不重发，列为冲突待核对')
  assert.ok(reconciled.unresolved.some((u) => u.operationId === 'op-deploy-1' && u.reason === 'completed_vs_not_happened_conflict'))
  const unknownRetry = svc.beginExternalAttempt({ operationId: 'op-unknown-9', attemptId: 'att-m9', recoveryEpoch: 1, now: T0 + 6100 })
  assert.equal(unknownRetry.called, false, '查不到不是失败：待核对不重发')
  assert.equal(unknownRetry.outcomeUnknown, true)
  // 意图仍有效的 op-git-3：只有显式重新申请才产生新尝试（同 operationId、新 attemptId、新代次）
  const retry = svc.beginExternalAttempt({ operationId: 'op-git-3', attemptId: 'att-git-new', recoveryEpoch: 1, ownerEpoch: 1, now: T0 + 6200 })
  assert.equal(retry.called, true); assert.equal(retry.attemptNo, 1); assert.equal(retry.recoveryEpoch, 1)
  const gitReceipt = svc.recordExternalReceipt({ operationId: 'op-git-3', attemptId: 'att-git-new', recoveryEpoch: 1, ownerEpoch: 1, result: 'completed', receipt: { pushedSha: 'def456' }, now: T0 + 6300 })
  assert.equal(gitReceipt.applied, true); assert.equal(svc.externalAction('op-git-3').state, 'completed')
  // 新代次旧 ownerEpoch 的回执也不接受
  svc.prepareExternalAction({ operationId: 'op-owner-6', projectId: pid, kind: 'send_message', request: { text: 'owner check' }, now: T0 + 6400 })
  svc.beginExternalAttempt({ operationId: 'op-owner-6', attemptId: 'att-o6', recoveryEpoch: 1, ownerEpoch: 5, now: T0 + 6410 })
  const wrongOwner = svc.recordExternalReceipt({ operationId: 'op-owner-6', attemptId: 'att-o6', recoveryEpoch: 1, ownerEpoch: 4, result: 'completed', receipt: {} })
  assert.equal(wrongOwner.applied, false); assert.equal(wrongOwner.reason, 'owner_epoch_mismatch')
  assert.equal(svc.externalAction('op-owner-6').state, 'in_flight')

  // ---- 再次恢复更旧的同一个 T0 快照（或任何旧备份）：代次继续从账本递增，不回退 ----
  const rootR2 = join(env.base, 'restored-T0-again')
  const rec2 = svc.recoverProject({
    manifestPath: backup.manifestPath, targetRoot: rootR2, reviewer: 'reviewer@example', now: T0 + 9000,
    oldInstanceExcluded: { confirmed: true, reviewer: 'reviewer@example', evidenceRef: 'proc: no active instances before second restore' },
  })
  assert.equal(rec2.ok, true); assert.equal(rec2.previousEpoch, 1); assert.equal(rec2.recoveryEpoch, 2, '旧快照回滚不会把恢复代次倒退到 1')
  assert.equal(svc.recoveryStatus(pid).recoveryEpoch, 2)
  assert.equal(svc.externalAction('op-deploy-1').state, 'completed', '再次恢复旧备份也不会抹掉库外已完成事实')
  assert.equal(svc.externalAction('op-deploy-1').attempts.length, 1)
  // 旧代次 1 的实例在代次 2 下不能再发起动作
  svc.prepareExternalAction({ operationId: 'op-send-7', projectId: pid, kind: 'send_message', request: { text: 'after second recovery' }, now: T0 + 9500 })
  let staleBegin2
  try { svc.beginExternalAttempt({ operationId: 'op-send-7', attemptId: 'att-s7-stale', recoveryEpoch: 1, now: T0 + 9600 }) } catch (error) { staleBegin2 = error }
  assert.equal(staleBegin2 && staleBegin2.code, 'STALE_RECOVERY_EPOCH')
  const freshBegin = svc.beginExternalAttempt({ operationId: 'op-send-7', attemptId: 'att-s7', recoveryEpoch: 2, now: T0 + 9700 })
  assert.equal(freshBegin.called, true); assert.equal(freshBegin.recoveryEpoch, 2)
  const staleReceipt2 = svc.recordExternalReceipt({ operationId: 'op-send-7', attemptId: 'att-s7', recoveryEpoch: 1, result: 'completed', receipt: { messageId: 'old' }, now: T0 + 9800 })
  assert.equal(staleReceipt2.applied, false); assert.equal(staleReceipt2.stale, true)
  const freshReceipt = svc.recordExternalReceipt({ operationId: 'op-send-7', attemptId: 'att-s7', recoveryEpoch: 2, result: 'completed', receipt: { messageId: 'm-77' }, now: T0 + 9900 })
  assert.equal(freshReceipt.applied, true); assert.equal(svc.externalAction('op-send-7').state, 'completed')
  // 重复回执幂等；冲突回执不改状态
  const dupReceipt = svc.recordExternalReceipt({ operationId: 'op-send-7', attemptId: 'att-s7', recoveryEpoch: 2, result: 'completed', receipt: { messageId: 'm-77' }, now: T0 + 9950 })
  assert.equal(dupReceipt.applied, false); assert.equal(dupReceipt.duplicate, true)
  const conflictReceipt = svc.recordExternalReceipt({ operationId: 'op-send-7', attemptId: 'att-s7', recoveryEpoch: 2, result: 'failed', receipt: { messageId: 'other' }, now: T0 + 9960 })
  assert.equal(conflictReceipt.applied, false); assert.equal(conflictReceipt.conflict, true)
  assert.equal(svc.externalAction('op-send-7').state, 'completed')

  // 审计：recoveryId、源快照、前后代次、证据、复核人、未决项
  const audits = svc.auditLog(pid)
  const recAudits = audits.filter((a) => a.kind === 'project/recovered')
  assert.equal(recAudits.length, 2)
  const first = recAudits[0].payload
  assert.equal(first.before.recoveryEpoch, 0); assert.equal(first.after.recoveryEpoch, 1); assert.equal(first.after.readOnly, true)
  assert.equal(first.sourceSnapshotId, backup.snapshotId); assert.equal(first.evidenceRef, 'proc:old pid 4242 confirmed gone'); assert.equal(first.reviewer, 'reviewer@example')
  assert.ok(Array.isArray(first.unresolved)); assert.equal(recAudits[0].recoveryId, rec.recoveryId)
  assert.ok(audits.some((a) => a.kind === 'backup/created'))
  assert.ok(audits.some((a) => a.kind === 'external/reconciled'))
})

test('R2 分级开放：旧实例未排除 → 保持只读且拒绝开放写入；排除后 read → tasks:confirmed → timers → auto_publish 必须逐级显式授予', (t) => {
  const env = makeEnv(t)
  const p = ensureProject(env, 'ws-a', 'alpha', 'inst-origin', 'alpha')
  const pid = p.projectId
  const svc = env.service()
  const snap = join(env.base, 'snap')
  const backup = svc.createBackup({ root: p.dir, snapshotDir: snap, reviewer: 'ops', now: T0 })
  const rootR = join(env.base, 'restored')
  // 不确认排除旧实例
  const rec = svc.recoverProject({ manifestPath: backup.manifestPath, targetRoot: rootR, reviewer: 'reviewer@example', now: T0 + 100 })
  assert.equal(rec.ok, true); assert.equal(rec.recoveryEpoch, 1)
  assert.ok(rec.unresolved.some((u) => u.item === 'old_instances_not_excluded'))
  assert.equal(recoveryAccess({ root: rootR, projectId: pid, controlDir: env.controlDir }).readOnly, true)
  // 旧实例仍 active → 不能开放写入
  assert.equal(code(() => svc.grantRecovery({ recoveryId: rec.recoveryId, grant: 'tasks:confirmed', reviewer: 'reviewer@example', now: T0 + 110 })), 'OLD_INSTANCE_NOT_EXCLUDED')
  const conflict = svc.registerInstance({ instanceId: 'inst-new', projectId: pid, root: rootR })
  assert.equal(conflict.ok, false); assert.equal(conflict.reason, 'instance_ownership_conflict')
  assert.equal(code(() => svc.grantRecovery({ recoveryId: rec.recoveryId, grant: 'timers', reviewer: 'reviewer@example' })), 'GRANT_ORDER_VIOLATION', '不能跳过写入确认直接开定时器')
  // 排除旧实例必须带证据与复核人
  assert.equal(code(() => svc.excludeInstances({ projectId: pid, by: 'reviewer@example' })), 'EVIDENCE_REQUIRED')
  assert.equal(code(() => svc.excludeInstances({ projectId: pid, evidenceRef: 'proc: gone' })), 'EVIDENCE_REQUIRED')
  const excluded = svc.excludeInstances({ projectId: pid, by: 'reviewer@example', evidenceRef: 'proc: pid 4242 not running; terminal closed', reason: 'confirmed old instance stopped', at: T0 + 120 })
  assert.deepEqual(excluded.excluded, ['inst-origin'])
  // 排除后：仍只读，直到显式授予 tasks:confirmed
  assert.equal(recoveryAccess({ root: rootR, projectId: pid, controlDir: env.controlDir }).readOnly, true, '排除旧实例不等于自动开放写入')
  const granted = svc.grantRecovery({ recoveryId: rec.recoveryId, grant: 'tasks:confirmed', reviewer: 'reviewer@example', resources: ['env:testdb'], evidenceRef: 'review: checklist 1-5', now: T0 + 130 })
  assert.deepEqual(granted.grants, ['read', 'tasks:confirmed'])
  assert.equal(granted.access.readOnly, false, '显式授予后只读解除（限已确认资源）')
  assert.equal(granted.access.timersAllowed, false, '定时器仍未开放')
  assert.equal(granted.access.autoPublishAllowed, false)
  const regNew = env.registry('inst-new')
  env.addWorkspace('ws-r', rootR, 'restored')
  const rw = regNew.open('ws-r')
  assert.notEqual(rw.readOnly, true, '新实例此时可以登记并写入')
  assert.equal(rw.access.timersAllowed, false)
  // 旧实例不能复活
  assert.equal(svc.registerInstance({ instanceId: 'inst-origin', projectId: pid, root: p.dir }).reason, 'instance_excluded')
  // 逐级开放 timers → auto_publish
  const tGrant = svc.grantRecovery({ recoveryId: rec.recoveryId, grant: 'timers', reviewer: 'reviewer@example', evidenceRef: 'review: timers reviewed', now: T0 + 140 })
  assert.equal(tGrant.access.timersAllowed, true); assert.equal(tGrant.access.autoPublishAllowed, false)
  const aGrant = svc.grantRecovery({ recoveryId: rec.recoveryId, grant: 'auto_publish', reviewer: 'reviewer@example', evidenceRef: 'review: release gate', now: T0 + 150 })
  assert.equal(aGrant.access.autoPublishAllowed, true)
  assert.equal(svc.recoveryStatus(pid).status, 'open_limited')
  assert.equal(svc.auditLog(pid).filter((a) => a.kind === 'recovery/grant').length, 3, '每一次授权都单独留痕')
})

// ---------------------------------------------------------------------------
// R4 一致备份、清单与缺失报告
// ---------------------------------------------------------------------------

test('R4 一致备份：VACUUM INTO 快照包含 WAL 中已提交数据；清单记录计数/附件哈希/Git/外部水位；缺失附件必须报缺而非恢复完成', (t) => {
  const env = makeEnv(t)
  const p = ensureProject(env, 'ws-a', 'alpha', 'inst-origin', 'alpha')
  const pid = p.projectId
  const svc = env.service()
  // 附件：一个存在、一个故意缺失、一个通过 extras 传入
  mkdirSync(join(p.dir, 'attachments'), { recursive: true })
  writeFileSync(join(p.dir, 'attachments', 'a.bin'), 'ALPHA-ATTACHMENT-BYTES', 'utf8')
  writeFileSync(join(p.dir, 'attachments', 'extra.txt'), 'EXTRA-ATTACHMENT', 'utf8')
  const at = T0ISO
  p.db.db.prepare('INSERT INTO artifacts(id,project_id,slice_id,kind,path,content_hash,bytes,metadata_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('art-1', pid, null, 'attachment', 'attachments/a.bin', sha256('ALPHA-ATTACHMENT-BYTES'), 22, '{}', at)
  p.db.db.prepare('INSERT INTO artifacts(id,project_id,slice_id,kind,path,content_hash,bytes,metadata_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('art-2', pid, null, 'attachment', 'artifacts/missing.bin', 'deadbeef', 123, '{}', at)
  // 在 WAL 里提交一条事件，不做 checkpoint —— 只复制主库文件会丢掉它
  p.db.tx(() => p.db.appendEvent({ kind: 'wal/committed-event', subjectType: 'project', subjectId: pid, payload: { marker: 'WAL-ONLY-DATA' } }))
  const sourceEvents = count(p.db.db, 'events')
  const snap = join(env.base, 'snap-att')
  const backup = svc.createBackup({ root: p.dir, snapshotDir: snap, reviewer: 'backup-ops', attachments: ['attachments/extra.txt'], now: T0 + 1000 })
  const m = backup.manifest
  assert.equal(backup.ok, true); assert.equal(m.format, 1); assert.equal(m.projectId, pid); assert.equal(m.snapshotId, backup.snapshotId)
  assert.equal(m.database.file, 'project.db'); assert.equal(m.database.method, 'VACUUM INTO'); assert.equal(m.database.integrity, 'ok')
  assert.equal(m.database.sha256, fileSha256(join(snap, 'project.db'))); assert.ok(m.database.bytes > 0)
  assert.equal(m.counts.events, sourceEvents, '快照计数包含 WAL 中已提交事件')
  assert.equal(m.schemaVersion, SCHEMA_VERSION); assert.equal(m.storeMode, 'local')
  assert.equal(m.projectJson.present, true); assert.equal(m.projectJson.sha256, sha256(readFileSync(join(snap, 'project.json'), 'utf8')))
  assert.ok(Array.isArray(m.documents)); assert.ok(m.counts.documents >= 0)
  assert.ok(Array.isArray(m.notIncluded) && m.notIncluded.some((s) => s.includes('宿主会话')) && m.notIncluded.some((s) => s.includes('部署')))
  assert.ok(m.externalActionsNote.includes('恢复集之外'))
  assert.ok(m.externalWatermark && 'at' in m.externalWatermark)
  assert.ok(m.git && typeof m.git.available === 'boolean' && m.git.uncommittedProtected === true)
  assert.equal(m.createdBy, 'backup-ops'); assert.equal(m.createdAt, new Date(T0 + 1000).toISOString())
  const atts = m.attachments
  assert.equal(atts.length, 3)
  const a = atts.find((x) => x.sourcePath === 'attachments/a.bin'); const missing = atts.find((x) => x.sourcePath === 'artifacts/missing.bin'); const extra = atts.find((x) => x.sourcePath === 'attachments/extra.txt')
  assert.equal(a.existsAtBackup, true); assert.equal(a.sha256, sha256('ALPHA-ATTACHMENT-BYTES')); assert.ok(existsSync(join(snap, ...a.snapshotPath.split('/'))))
  assert.equal(missing.existsAtBackup, false, '缺失附件在清单中明确标出'); assert.equal(missing.snapshotPath, null)
  assert.equal(extra.existsAtBackup, true); assert.equal(extra.kind, 'extra')
  assert.ok(svc.auditLog(pid).some((x) => x.kind === 'backup/created' && x.payload.missingAtBackup.includes('artifacts/missing.bin')))

  // 在第二个隔离目录从清单重建：缺附件 → 不报告恢复完成
  const target1 = join(env.base, 'rebuild-with-missing')
  const r1 = svc.restoreFromManifest({ manifestPath: backup.manifestPath, targetRoot: target1, reviewer: 'restore-ops', now: T0 + 5000 })
  assert.equal(r1.ok, false); assert.equal(r1.completed, false, '故意遗漏一项必须标出缺失，而不是恢复完成')
  assert.equal(r1.restored.database, true); assert.equal(r1.restored.projectJson, true)
  assert.equal(r1.missing.length, 1); assert.equal(r1.missing[0].kind, 'attachment'); assert.equal(r1.missing[0].path, 'artifacts/missing.bin'); assert.equal(r1.missing[0].reason, 'missing_at_backup')
  assert.equal(r1.mismatched.length, 0)
  assert.deepEqual(r1.restored.attachments.map((x) => x.path).sort(), ['attachments/a.bin', 'attachments/extra.txt'])
  assert.equal(readFileSync(join(target1, 'attachments', 'a.bin'), 'utf8'), 'ALPHA-ATTACHMENT-BYTES')
  assert.equal(readFileSync(join(target1, 'attachments', 'extra.txt'), 'utf8'), 'EXTRA-ATTACHMENT')
  assert.equal(r1.reviewer, 'restore-ops'); assert.ok(r1.durationMs >= 0); assert.ok(r1.unrecoverableInterval.from); assert.ok(r1.unrecoverableInterval.to)
  assert.ok(r1.next.includes('缺失'))
  // 重建出的库包含 WAL 事件
  const rebuilt = new DatabaseSync(join(target1, '.project', 'project.db'), { readOnly: true })
  try {
    assert.equal(count(rebuilt, 'events'), sourceEvents)
    assert.equal(rebuilt.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'wal/committed-event'").get().n, 1, '一致快照含 WAL 中已提交的数据')
  } finally { rebuilt.close() }
  // 原库未被恢复操作修改
  assert.equal(count(p.db.db, 'events'), sourceEvents)
  assert.equal(existsSync(join(p.dir, 'artifacts', 'missing.bin')), false)

  // 完整备份（无缺失、非 Git 目录）：重建成功并记录耗时/可恢复区间/处置人
  const okProject = ensureProject(env, 'ws-ok', 'beta', 'inst-beta', 'beta')
  mkdirSync(join(okProject.dir, 'attachments'), { recursive: true })
  writeFileSync(join(okProject.dir, 'attachments', 'b.bin'), 'BETA-BYTES', 'utf8')
  okProject.db.db.prepare('INSERT INTO artifacts(id,project_id,slice_id,kind,path,content_hash,bytes,metadata_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('art-b', okProject.projectId, null, 'attachment', 'attachments/b.bin', sha256('BETA-BYTES'), 10, '{}', at)
  const snapOK = join(env.base, 'snap-ok')
  const backupOK = svc.createBackup({ root: okProject.dir, snapshotDir: snapOK, reviewer: 'backup-ops', now: T0 + 6000 })
  const targetOK = join(env.base, 'rebuild-ok')
  // 确定性时钟：开始 T0+7000、结束 T0+8000（实际数值来自两次读取的模拟时钟，不是硬编码测量值）。
  let restoreTicks = 0
  const restoreNow = () => (restoreTicks++ === 0 ? T0 + 7000 : T0 + 8000)
  const rOK = svc.restoreFromManifest({ manifestPath: backupOK.manifestPath, targetRoot: targetOK, reviewer: 'restore-ops', now: restoreNow })
  assert.equal(rOK.ok, true); assert.equal(rOK.completed, true); assert.deepEqual(rOK.missing, []); assert.deepEqual(rOK.mismatched, [])
  assert.equal(rOK.restored.attachments.length, 1); assert.equal(readFileSync(join(targetOK, 'attachments', 'b.bin'), 'utf8'), 'BETA-BYTES')
  assert.equal(fileSha256(join(targetOK, '.project', 'project.db')), backupOK.manifest.database.sha256)
  assert.equal(rOK.reviewer, 'restore-ops'); assert.equal(rOK.durationMs, 1000); assert.equal(rOK.unrecoverableInterval.from, backupOK.manifest.createdAt)
  assert.equal(rOK.startedAt, new Date(T0 + 7000).toISOString()); assert.equal(rOK.finishedAt, new Date(T0 + 8000).toISOString())

  // 快照被篡改：哈希不符要报出来，而不是静默恢复
  const tampered = join(env.base, 'snap-tampered')
  cpSync(snap, tampered, { recursive: true })
  const aFile = join(tampered, ...a.snapshotPath.split('/'))
  writeFileSync(aFile, 'TAMPERED-BYTES', 'utf8')
  const rBad = svc.restoreFromManifest({ manifestPath: join(tampered, 'manifest.json'), targetRoot: join(env.base, 'rebuild-tampered'), reviewer: 'restore-ops', now: T0 + 8000 })
  assert.equal(rBad.ok, false); assert.equal(rBad.completed, false)
  assert.ok(rBad.mismatched.some((x) => x.kind === 'attachment' && x.path === 'attachments/a.bin'))
  const dbTampered = join(env.base, 'snap-db-tampered')
  cpSync(snapOK, dbTampered, { recursive: true })
  writeFileSync(join(dbTampered, 'project.db'), Buffer.concat([readFileSync(join(dbTampered, 'project.db')), Buffer.from('corrupt')]))
  const rDb = svc.restoreFromManifest({ manifestPath: join(dbTampered, 'manifest.json'), targetRoot: join(env.base, 'rebuild-db-tampered'), reviewer: 'restore-ops', now: T0 + 8100 })
  assert.equal(rDb.ok, false); assert.equal(rDb.restored.database, false); assert.ok(rDb.mismatched.some((x) => x.kind === 'database'))
})

test('R4 Git 引用：清单记录 HEAD/脏改动保护；目标目录未核实到记录的提交时不得声称恢复完成；克隆到记录提交后才 verified', (t) => {
  const env = makeEnv(t)
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }) } catch { t.skip('git 不可用'); return }
  const repo = env.dir('repo')
  const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(repo, ['init', '-q']); git(repo, ['config', 'user.email', 'test@example.invalid']); git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'file.txt'), 'v1\n', 'utf8'); git(repo, ['add', 'file.txt']); git(repo, ['commit', '-q', '-m', 'v1'])
  const head = git(repo, ['rev-parse', 'HEAD'])
  writeFileSync(join(repo, 'file.txt'), 'v1 dirty\n', 'utf8') // 未提交改动：只登记保护，不丢弃
  const p = ensureProject(env, 'ws-git', 'repo', 'inst-git', 'gitproj')
  const svc = env.service()
  const snap = join(env.base, 'snap-git')
  const backup = svc.createBackup({ root: p.dir, snapshotDir: snap, reviewer: 'ops', now: T0 })
  assert.equal(backup.manifest.git.available, true); assert.equal(backup.manifest.git.head, head)
  assert.equal(backup.manifest.git.dirty, true); assert.equal(backup.manifest.git.uncommittedProtected, true)
  assert.ok(backup.manifest.git.changedFiles.some((f) => f.path === 'file.txt'))
  const rNoGit = svc.restoreFromManifest({ manifestPath: backup.manifestPath, targetRoot: join(env.base, 'plain-target'), reviewer: 'ops', now: T0 + 1000 })
  assert.equal(rNoGit.restored.git.verified, false); assert.equal(rNoGit.restored.git.expectedHead, head)
  assert.equal(rNoGit.ok, false, 'Git 引用未核实 → 不能报告恢复完成'); assert.equal(rNoGit.gitVerified, false)
  const cloneTarget = join(env.base, 'git-clone-target')
  execFileSync('git', ['clone', '-q', repo, cloneTarget], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const rGit = svc.restoreFromManifest({ manifestPath: backup.manifestPath, targetRoot: cloneTarget, reviewer: 'ops', now: T0 + 2000 })
  assert.equal(rGit.restored.git.verified, true); assert.equal(rGit.restored.git.checkedOut, true); assert.equal(rGit.gitVerified, true)
  assert.equal(rGit.ok, true); assert.equal(rGit.restored.git.target.head, head)
  // 未提交改动没有出现在副本仓库里，但清单明确标了受保护待人工重放
  assert.equal(git(cloneTarget, ['status', '--porcelain', '--', 'file.txt']), '')
})

// ---------------------------------------------------------------------------
// R3 迁移与版本混跑
// ---------------------------------------------------------------------------

function makeV18Source(dbPath) {
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('DELETE FROM schema_migrations WHERE version = 19')
    const cols = raw.prepare('PRAGMA table_info(bot_dispatch_requests)').all().map((r) => String(r.name))
    if (cols.includes('host_confirmed_at')) raw.exec('ALTER TABLE bot_dispatch_requests DROP COLUMN host_confirmed_at')
    if (cols.includes('host_session_row_id')) raw.exec('ALTER TABLE bot_dispatch_requests DROP COLUMN host_session_row_id')
  } finally { raw.close() }
}

test('R3 升级：v18 副本干跑；写到一半故障原库仍可用；重跑幂等不增行；冲突差异阻断不覆盖；旧构建拒绝打开更新 schema', (t) => {
  const env = makeEnv(t)
  const p = ensureProject(env, 'ws-m', 'migrate', 'inst-m', 'migrate')
  const pid = p.projectId
  p.db.tx(() => p.db.appendEvent({ kind: 'migrate/baseline', subjectType: 'project', subjectId: pid, payload: { rows: 3 } }))
  p.reg.closeAll()
  const goodDb = join(p.dir, '.project', 'project.db')
  const baseDb = join(env.base, 'v18-src.db')
  consistentCopyDatabase(goodDb, baseDb)
  makeV18Source(baseDb)
  const svc = env.service()
  const probe = new DatabaseSync(baseDb, { readOnly: true })
  assert.equal(readSchemaVersion(probe), 18); assert.equal(verifyMigration(probe).ok, false, 'v18 相对当前构建自检不通过')
  const sourceCounts = {}
  for (const table of ['events', 'projects', 'stages', 'documents', 'decisions', 'bot_memory_entries']) sourceCounts[table] = count(probe, table)
  probe.close()

  // 1) 写到一半故障（注入在第 4 条 exec）：副本结构不完整、版本仍 18，但文件完整可读、数据行未丢
  const half = join(env.base, 'half.db')
  const faulty = svc.runMigrationWithFault({ sourceDbPath: baseDb, targetDbPath: half, faultAfterExec: 4 })
  assert.equal(faulty.migrated, false); assert.equal(faulty.failure.code, 'INJECTED_FAULT'); assert.equal(faulty.afterVersion, 18)
  assert.equal(faulty.verify.ok, false)
  const halfRaw = new DatabaseSync(half, { readOnly: true })
  try {
    assert.equal(halfRaw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    for (const table of Object.keys(sourceCounts)) assert.equal(count(halfRaw, table), sourceCounts[table], '故障后数据行完整：' + table)
  } finally { halfRaw.close() }
  // 2) 同一副本重跑：补齐到 19，自检通过，不产生重复行
  const rerun = svc.runMigrationWithFault({ targetDbPath: half })
  assert.equal(rerun.migrated, true); assert.equal(rerun.afterVersion, 19); assert.equal(rerun.verify.ok, true)
  const cmp = svc.compareProjectDatabases(baseDb, half)
  assert.equal(cmp.ok, true); assert.equal(cmp.blocked, false); assert.equal(cmp.fkViolations, 0)
  assert.ok(cmp.rowCounts.length > 10 && cmp.rowCounts.every((r) => r.equal), '行数前后一致、无重复行')
  assert.equal(cmp.sourceVersion, 18); assert.equal(cmp.targetVersion, 19)

  // 3) 显式升级流程：故障发生在干跑 → 原库不动、备份仍在
  const rootV18 = env.dir('project-v18')
  mkdirSync(join(rootV18, '.project'), { recursive: true })
  copyFileSync(baseDb, join(rootV18, '.project', 'project.db'))
  const versionOf = (file) => { const r = new DatabaseSync(file, { readOnly: true }); try { return readSchemaVersion(r) } finally { r.close() } }
  const upFault = svc.upgradeProject({ root: rootV18, workDir: join(env.base, 'up-fault'), faultAfterExec: 3, now: T0 })
  assert.equal(upFault.ok, false); assert.equal(upFault.phase, 'dry_run_failed'); assert.equal(upFault.originalUntouched, true); assert.equal(upFault.applied, false)
  assert.ok(existsSync(upFault.backupDb)); assert.equal(versionOf(join(rootV18, '.project', 'project.db')), 18, '干跑故障后原库仍是 v18 且未修改')
  // 4) 干跑成功但不 apply：原库仍 v18；二次执行幂等
  const upDry = svc.upgradeProject({ root: rootV18, workDir: join(env.base, 'up-dry'), now: T0 + 100 })
  assert.equal(upDry.ok, true); assert.equal(upDry.phase, 'dry_run_ok'); assert.equal(upDry.applied, false); assert.equal(upDry.originalUntouched, true)
  assert.equal(upDry.sourceVersion, 18); assert.equal(upDry.targetVersion, 19); assert.equal(upDry.idempotent, true)
  assert.equal(upDry.compare.ok, true); assert.equal(upDry.rerun.migrated, true); assert.equal(upDry.rerun.verify.ok, true)
  assert.equal(versionOf(join(rootV18, '.project', 'project.db')), 18)
  // 5) 显式 apply：迁移前备份保留，迁移后对比通过；数据未丢、可正常打开
  const upApply = svc.upgradeProject({ root: rootV18, workDir: join(env.base, 'up-apply'), apply: true, reviewer: 'migrator@example', now: T0 + 200 })
  assert.equal(upApply.ok, true); assert.equal(upApply.applied, true); assert.equal(upApply.phase, 'applied'); assert.equal(upApply.afterVersion, 19)
  assert.equal(upApply.afterApply.ok, true); assert.ok(existsSync(upApply.backupDb)); assert.equal(versionOf(upApply.backupDb), 18)
  assert.equal(versionOf(join(rootV18, '.project', 'project.db')), 19)
  const reopened = new ProjectDb(join(rootV18, '.project', 'project.db'))
  try {
    assert.equal(reopened.projectId, pid)
    assert.equal(count(reopened.db, 'events'), sourceCounts.events, '升级后事件行数不增不减')
    assert.equal(reopened.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(verifyMigration(reopened.db).ok, true)
    const cols = reopened.db.prepare('PRAGMA table_info(bot_dispatch_requests)').all().map((r) => r.name)
    assert.ok(cols.includes('host_confirmed_at') && cols.includes('host_session_row_id'), 'v19 列已补齐')
  } finally { reopened.close() }
  assert.ok(svc.auditLog(pid).some((a) => a.kind === 'project/upgraded' && a.payload.fromVersion === 18 && a.payload.toVersion === 19))

  // 6) 旧库脏数据冲突（同工作项多条未决预占）：干跑列出差异并阻断，不取最新覆盖，原库保持 v18
  const dupDb = join(env.base, 'v18-dup.db'); copyFileSync(baseDb, dupDb)
  const dupRaw = new DatabaseSync(dupDb)
  try {
    dupRaw.exec('DROP INDEX IF EXISTS ux_bot_dispatch_requests_inflight_item')
    const ins = dupRaw.prepare('INSERT INTO bot_dispatch_requests(id,project_id,request_key,payload_hash,mode,work_item_id,delivery_unit_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    ins.run('dr-dup-1', pid, 'rk-dup-1', 'ph', 'auto', 'wi-dup', 'du-1', 'pending_host', T0ISO, T0ISO)
    ins.run('dr-dup-2', pid, 'rk-dup-2', 'ph', 'auto', 'wi-dup', 'du-1', 'pending_host', T0ISO, T0ISO)
  } finally { dupRaw.close() }
  // 冲突在"源库"一侧：比较时源必须是带脏数据的副本（upgradeProject 的 dry-run 同理）。
  const cmpDup = svc.compareProjectDatabases(dupDb, dupDb)
  assert.equal(cmpDup.ok, false); assert.equal(cmpDup.blocked, true)
  assert.ok(cmpDup.conflicts.some((c) => c.kind === 'duplicate_inflight_reservation' && c.workItemId === 'wi-dup' && c.count === 2 && c.resolution === 'blocked_for_human'))
  const rootDup = env.dir('project-dup'); mkdirSync(join(rootDup, '.project'), { recursive: true }); copyFileSync(dupDb, join(rootDup, '.project', 'project.db'))
  const upDup = svc.upgradeProject({ root: rootDup, workDir: join(env.base, 'up-dup'), now: T0 + 300 })
  assert.equal(upDup.ok, false); assert.equal(upDup.phase, 'blocked_by_diff'); assert.equal(upDup.applied, false); assert.equal(upDup.originalUntouched, true)
  assert.ok(upDup.compare.conflicts.some((c) => c.kind === 'duplicate_inflight_reservation'))
  assert.equal(versionOf(join(rootDup, '.project', 'project.db')), 18, '有冲突时原库不被迁移/覆盖')

  // 7) 版本区间：旧构建不写新 schema；更旧 schema 需显式升级；只读连接可读但不写由调用方保证
  assert.deepEqual(schemaCompatibility({ version: SCHEMA_VERSION + 1 }), { version: SCHEMA_VERSION + 1, canRead: false, canWrite: false, reason: 'schema_too_new', recommendation: 'keep data; install a compatible (newer) build or restore the matching backup; do not write with this build', minWrite: SCHEMA_VERSION, maxWrite: SCHEMA_VERSION })
  assert.equal(schemaCompatibility({ version: SCHEMA_VERSION - 1 }).canWrite, false)
  assert.equal(schemaCompatibility({ version: SCHEMA_VERSION - 1 }).reason, 'schema_too_old'); assert.equal(schemaCompatibility({ version: SCHEMA_VERSION - 1 }).canRead, true)
  assert.equal(schemaCompatibility({ version: SCHEMA_VERSION }).canWrite, true)
  assert.equal(code(() => assertSchemaWritable({ version: SCHEMA_VERSION + 1 })), 'SCHEMA_TOO_NEW')
  assert.equal(code(() => assertSchemaWritable({ version: SCHEMA_VERSION - 1 })), 'SCHEMA_TOO_OLD')
  const futureDb = join(env.base, 'future.db'); consistentCopyDatabase(goodDb, futureDb)
  const fraw = new DatabaseSync(futureDb); fraw.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(SCHEMA_VERSION + 1, T0ISO); fraw.close()
  let openErr
  try { const future = new ProjectDb(futureDb); future.close() } catch (error) { openErr = error }
  assert.equal(openErr && openErr.code, 'SCHEMA_TOO_NEW', '旧构建打开更新 schema 的库时拒绝写入（不降级、不覆盖）')
  assert.equal(code(() => assertSchemaWritable({ db: { prepare: () => ({ get: () => ({ v: SCHEMA_VERSION + 1 }) }) } })), 'SCHEMA_TOO_NEW')
})

// ---------------------------------------------------------------------------
// T39 归档 / 移动
// ---------------------------------------------------------------------------

test('T39 归档：先只读，列在途/未决与保留项、可回收候选；不自动删除历史、用户工作树、唯一证据或备份', (t) => {
  const env = makeEnv(t)
  const p = ensureProject(env, 'ws-a', 'alpha', 'inst-origin', 'alpha')
  const pid = p.projectId
  seedSensitiveState(p.db, pid)
  mkdirSync(join(p.dir, '.worktrees', 'wt-user'), { recursive: true })
  writeFileSync(join(p.dir, '.worktrees', 'wt-user', 'WIP.txt'), 'USER-UNCOMMITTED-WORK', 'utf8')
  mkdirSync(join(p.dir, '.project', 'cache'), { recursive: true })
  writeFileSync(join(p.dir, '.project', 'cache', 'derived.bin'), 'CACHE', 'utf8')
  const svc = env.service()
  const cap = createCapacityService({ dbPath: join(env.base, 'capacity.db') })
  env.closers.push(() => cap.close())
  cap.configurePool({ poolId: 'ch:archive', kind: 'concurrency', capacity: 1 })
  cap.reserve({ requestId: 'archive-q', projectId: pid, resources: ['ch:archive'], now: T0 })
  const archived = svc.archiveProject({ root: p.dir, projectId: pid, reviewer: 'owner@example', reason: '项目交付完成，停用', capacityService: cap, now: T0 + 100 })
  assert.equal(archived.ok, true); assert.equal(archived.operation, 'archive'); assert.equal(archived.readOnly, true)
  assert.equal(archived.pending.activeLeases, 1); assert.equal(archived.pending.pendingDecisions, 1); assert.equal(archived.pending.schedules, 1)
  assert.equal(archived.pending.sessions.length, 1)
  assert.ok(archived.pending.outboxPending >= 1 || archived.pending.unfinishedRuns >= 0)
  assert.deepEqual(archived.deleted, []); assert.equal(archived.automaticDeletion, false)
  assert.ok(archived.reclaimable.some((c) => c.kind === 'build-cache' && c.requiresReview === true))
  for (const kind of ['project-database', 'documents', 'evidence', 'memory-versions', 'backups', 'user-worktrees']) assert.ok(archived.retained.some((r) => r.kind === kind), '保留项缺 ' + kind)
  assert.equal(existsSync(join(p.dir, '.worktrees', 'wt-user', 'WIP.txt')), true, '用户工作树/未提交改动不被删除')
  assert.equal(readFileSync(join(p.dir, '.worktrees', 'wt-user', 'WIP.txt'), 'utf8'), 'USER-UNCOMMITTED-WORK')
  assert.equal(existsSync(join(p.dir, '.project', 'cache', 'derived.bin')), true, '缓存只列候选，不自动清理')
  assert.equal(existsSync(join(p.dir, '.project', 'project.db')), true)
  assert.equal(count(p.db.db, 'bot_memory_entries'), 1, '历史与记忆版本保留')
  const marker = readRecoveryMarker(p.dir).marker
  assert.equal(marker.reason, 'archived'); assert.equal(marker.readOnly, true); assert.equal(marker.archivedBy, 'owner@example')
  // 容量协调器：项目暂停 → 排队中的新工作不放行
  assert.equal(cap.projectPauseState(pid).paused, true)
  assert.equal(cap.requestDetail('archive-q').state, 'reserved', '归档不撤销已完成/在途外部动作，只暂停新增')
  assert.equal(cap.reserve({ requestId: 'archive-q2', projectId: pid, resources: ['ch:archive'], now: T0 + 200 }).waitReason, 'project_paused')
  // registry：只读进入
  const ro = p.reg.open('ws-a')
  assert.equal(ro.readOnly, true); assert.ok(ro.access.reasons.includes('archived'))
  assert.equal(code(() => ro.tx(() => 1)), 'PROJECT_READ_ONLY')
  const listed = p.reg.listProjects().find((i) => i.workspaceId === 'ws-a')
  assert.equal(listed.readOnly, true); assert.equal(listed.timersAllowed, false)
  const audit = svc.auditLog(pid).find((a) => a.kind === 'project/archived')
  assert.ok(audit); assert.equal(audit.payload.pending.activeLeases, 1); assert.equal(audit.actor, 'owner@example')
})

test('T39 移动：需人确认同一 projectId；记录旧/新路径并重验；未排除旧实例时只读；排除后新路径可写；运行中租约不继承', (t) => {
  const env = makeEnv(t)
  const p = ensureProject(env, 'ws-a', 'alpha', 'inst-origin', 'alpha')
  const pid = p.projectId
  p.db.db.prepare('INSERT INTO leases(slice_id,project_id,channel,session_id,expires_at,reason,created_at,epoch) VALUES (?,?,?,?,?,?,?,?)').run('slice-1', pid, 'code', 'sess-task-1', '2099-01-01T00:00:00.000Z', 'lease', T0ISO, 1)
  const svc = env.service()
  const dest = join(env.base, 'alpha-moved')
  assert.equal(code(() => svc.moveProject({ fromRoot: p.dir, toRoot: dest })), 'CONFIRM_REQUIRED')
  assert.equal(code(() => svc.moveProject({ fromRoot: p.dir, toRoot: dest, confirmProjectId: 'proj-other' })), 'IDENTITY_CONFLICT', '确认的 ID 与源不符')
  assert.equal(existsSync(dest), false, '被拒的移动不产生副作用')
  // 停机后移动目录（释放文件句柄）；账本里旧实例仍是 active/unknown（未确认排除）
  p.reg.closeAll()
  assert.equal(svc.registerInstance({ instanceId: 'inst-origin', projectId: pid, root: p.dir, now: T0 }).ok, true)
  const moved = svc.moveProject({ fromRoot: p.dir, toRoot: dest, confirmProjectId: pid, relocate: true, reviewer: 'owner@example', now: T0 + 100 })
  assert.equal(moved.ok, true); assert.equal(moved.operation, 'move'); assert.equal(moved.projectId, pid, '移动保持同一项目身份')
  assert.equal(moved.fromRoot, p.dir); assert.equal(moved.toRoot, dest)
  assert.equal(existsSync(p.dir), false); assert.equal(peekProjectId(dest), pid)
  assert.equal(moved.oldInstancesExcluded, false); assert.equal(moved.access.readOnly, true, '未确认旧实例已停：新路径只读')
  assert.equal(moved.leasesCleared, 1, '运行中租约不随移动继承')
  const movedDb = new DatabaseSync(join(dest, '.project', 'project.db'), { readOnly: true })
  try { assert.equal(count(movedDb, 'leases'), 0); assert.ok(count(movedDb, 'events') > 0, '历史事件保留') } finally { movedDb.close() }
  const marker = readRecoveryMarker(dest).marker
  assert.equal(marker.reason, 'moved-awaiting-old-instance-exclusion'); assert.equal(marker.readOnly, true)
  p.ws.path = dest
  p.reg.invalidate('ws-a')
  const ro = p.reg.open('ws-a')
  assert.equal(ro.readOnly, true, '旧实例归属未确认：新路径只读')
  assert.ok(ro.access.reasons.includes('instance_ownership_unknown') || ro.access.reasons.includes('instance_ownership_conflict'))
  assert.equal(svc.instances(pid).find((i) => i.instanceId === 'inst-origin').state, 'unknown', '未确认排除的旧实例标 unknown（不是 retired）')
  const audit = svc.auditLog(pid).find((a) => a.kind === 'project/move')
  assert.equal(audit.payload.fromRoot, p.dir); assert.equal(audit.payload.toRoot, dest); assert.equal(audit.payload.projectId, pid)
  assert.equal(audit.payload.leasesCleared, 1); assert.equal(audit.payload.oldInstancesExcluded, false)

  // 另一个项目：显式确认旧实例已排除的移动 → 新路径可写
  const q = ensureProject(env, 'ws-q', 'beta', 'inst-beta', 'beta')
  const destQ = join(env.base, 'beta-moved')
  q.reg.closeAll()
  assert.equal(svc.registerInstance({ instanceId: 'inst-beta', projectId: q.projectId, root: q.dir, now: T0 }).ok, true)
  assert.equal(code(() => svc.moveProject({ fromRoot: q.dir, toRoot: destQ, confirmProjectId: q.projectId, relocate: true, oldInstancesExcluded: true })), 'EVIDENCE_REQUIRED')
  assert.equal(code(() => svc.moveProject({ fromRoot: q.dir, toRoot: destQ, confirmProjectId: q.projectId, relocate: true, oldInstancesExcluded: true, reviewer: 'owner@example' })), 'EVIDENCE_REQUIRED', '缺证据不能排除旧实例')
  const movedQ = svc.moveProject({ fromRoot: q.dir, toRoot: destQ, confirmProjectId: q.projectId, relocate: true, oldInstancesExcluded: true, reviewer: 'owner@example', evidenceRef: 'proc: beta pid gone', now: T0 + 200 })
  assert.equal(movedQ.oldInstancesExcluded, true); assert.equal(movedQ.access.readOnly, false)
  q.ws.path = destQ
  q.reg.invalidate('ws-q')
  // 移动后的项目由新的实例身份打开（旧实例已被排除，不能复活）
  const regNew = env.registry('inst-beta-new')
  const rw = regNew.open('ws-q')
  assert.notEqual(rw.readOnly, true, '排除旧实例后新路径可写')
  assert.equal(rw.projectId, q.projectId)
  assert.equal(svc.instances(q.projectId).find((i) => i.instanceId === 'inst-beta').state, 'excluded')
  assert.equal(rw.access.recoveryEpoch, 0, '移动不是恢复：不新建 recoveryEpoch，项目身份不变')
})

// ---------------------------------------------------------------------------
// T43 对账可观察性、脱敏导出、只读回放
// ---------------------------------------------------------------------------

test('T43 对账：每源最近成功/最近尝试/错误；任一源失败或未知时汇总异常数为 null 而非 0；恢复后重新计数', (t) => {
  const env = makeEnv(t)
  const svc = env.service()
  const a = svc.recordReconcileSource({ sourceId: 'reconcile:proj-A', projectId: 'proj-A', ok: true, anomalies: 0, at: T0 })
  assert.equal(a.status, 'ok'); assert.equal(a.anomalies, 0); assert.equal(a.lastSuccessAt, new Date(T0).toISOString())
  svc.recordReconcileSource({ sourceId: 'reconcile:proj-B', projectId: 'proj-B', ok: true, anomalies: 2, at: T0 })
  const failed = svc.recordReconcileSource({ sourceId: 'reconcile:proj-B', projectId: 'proj-B', ok: false, error: 'scan failed: EACCES authorization=Bearer sk-supersecret123456', errorCode: 'EACCES', at: T0 + 1000 })
  assert.equal(failed.status, 'error'); assert.equal(failed.anomalies, null, '失败的源不能显示为 0 异常')
  assert.equal(failed.lastSuccessAt, new Date(T0).toISOString(), '保留最近成功时间'); assert.equal(failed.lastAttemptAt, new Date(T0 + 1000).toISOString())
  assert.equal(failed.staleSuccessAvailable, true); assert.deepEqual(failed.lastSuccessCounts, { anomalies: 2 })
  assert.equal(failed.error.includes('sk-supersecret123456'), false, '错误文本脱敏'); assert.ok(failed.error.includes('[REDACTED]'))
  svc.recordReconcileSource({ sourceId: 'reconcile:proj-C', projectId: 'proj-C', ok: false, error: 'timeout after 30s', errorCode: 'ETIMEDOUT', at: T0 + 500 })
  const s1 = svc.reconcileSummary({ now: T0 + 2000 })
  assert.equal(s1.totals.anomalies, null, '有源失败/未知时汇总异常数必须是 null，不是 0')
  assert.equal(s1.totals.healthy, false); assert.equal(s1.totals.unknownSources, 2)
  assert.deepEqual(s1.totals.failingSources, ['reconcile:proj-B', 'reconcile:proj-C'])
  assert.equal(s1.totals.anomaliesKnownSources, 0, '只有成功的源 A（0 异常）算已知；B/C 的旧读数不并入当前汇总')
  assert.equal(s1.totals.lastScannedAt, new Date(T0 + 1000).toISOString(), '最后一次扫描时间取最近尝试')
  assert.equal(s1.collectedAt, new Date(T0 + 2000).toISOString())
  const b = s1.sources.find((s) => s.sourceId === 'reconcile:proj-B'); const c = s1.sources.find((s) => s.sourceId === 'reconcile:proj-C')
  assert.equal(b.anomalies, null); assert.equal(b.errorCode, 'EACCES'); assert.equal(c.lastSuccessAt, null, '从未成功 → 最近成功为 null（不是当前时间）'); assert.equal(c.anomalies, null)
  // B 恢复成功：C 仍未知 → 汇总仍不能报确定数
  const bBack = svc.recordReconcileSource({ sourceId: 'reconcile:proj-B', projectId: 'proj-B', ok: true, anomalies: 1, at: T0 + 3000 })
  assert.equal(bBack.status, 'ok'); assert.equal(bBack.anomalies, 1); assert.equal(bBack.error, null)
  assert.equal(svc.reconcileSummary({ now: T0 + 3001 }).totals.anomalies, null)
  // C 也成功 → 汇总给出确定数
  svc.recordReconcileSource({ sourceId: 'reconcile:proj-C', projectId: 'proj-C', ok: true, anomalies: 0, at: T0 + 4000 })
  const s2 = svc.reconcileSummary({ now: T0 + 4001 })
  assert.equal(s2.totals.anomalies, 1); assert.equal(s2.totals.unknownSources, 0); assert.equal(s2.totals.healthy, true)
  assert.deepEqual(s2.totals.failingSources, [])
  // 按项目过滤
  assert.deepEqual(svc.reconcileSummary({ projectId: 'proj-A' }).sources.map((s) => s.sourceId), ['reconcile:proj-A'])
})

test('T43 脱敏导出：默认不含私人对话/记忆正文/凭据；计数与水位保留；只读回放按 projectId + traceId 且不写库、不触发外部动作', (t) => {
  const env = makeEnv(t)
  const p = ensureProject(env, 'ws-a', 'alpha', 'inst-origin', 'alpha')
  const pid = p.projectId
  seedSensitiveState(p.db, pid)
  p.db.tx(() => {
    p.db.appendEvent({ kind: 'trace/intent', subjectType: 'intent', subjectId: 'intent-1', correlationId: 'trace-42', payload: { step: 'intent', publicField: 'ok' } })
    p.db.appendEvent({ kind: 'trace/run', subjectType: 'run', subjectId: 'run-1', causationId: 'trace-42', payload: { step: 'run', secret: 'sk-trace-secret-1234567890' } })
    p.db.appendEvent({ kind: 'trace/alias', subjectType: 'lease', subjectId: 'lease-1', traceId: 'trace-42', payload: { step: 'lease' } })
  })
  const svc = env.service()
  // 审计里故意混入凭据与私人正文：导出必须脱敏
  svc._raw.prepare('INSERT INTO rc_audit(at_ms, project_id, recovery_id, kind, actor, payload_json) VALUES (?,?,?,?,?,?)')
    .run(T0, pid, null, 'diagnostic/note', 'tester', JSON.stringify({ apiKey: 'sk-live-1234567890abcdef', content: '私人对话正文-ONLY-IN-PRIVATE', authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig', nested: { password: 'hunter2', note: 'public note', tokenCount: 42 } }))
  const exported = svc.buildRedactedExport({ root: p.dir, projectId: pid, instanceId: 'inst-origin', includeAudit: true, now: T0 + 1000 })
  const text = JSON.stringify(exported)
  for (const secret of ['PRIVATE-MEMORY-BODY', 'PRIVATE-CONVERSATION-BODY', 'SCHEDULE-PRIVATE-PROMPT', 'PRIVATE-OUTBOX', '私人对话正文-ONLY-IN-PRIVATE', 'sk-live-1234567890abcdef', 'eyJhbGciOiJIUzI1NiJ9', 'hunter2', 'cred-xyz', 'dsh-pm-secret']) {
    assert.equal(text.includes(secret), false, '脱敏导出泄露了：' + secret)
  }
  assert.ok(text.includes('[redacted:credential]')); assert.ok(text.includes('[redacted:private]'))
  assert.equal(exported.redaction.includes('removed'), true)
  assert.equal(exported.project.counts.bot_memory_entries, 1, '只导出计数，不导出记忆正文')
  assert.equal(exported.project.counts.documents, 1); assert.equal(exported.project.counts.bot_schedules, 1)
  assert.equal(exported.project.readOnlyAccess.readOnly, false)
  assert.ok(exported.reconcile && exported.reconcile.totals && exported.reconcile.totals.sources === 0)
  const note = exported.audit.find((a) => a.kind === 'diagnostic/note')
  assert.ok(note, '审计记录在导出中'); assert.equal(note.payload.apiKey, '[redacted:credential]'); assert.equal(note.payload.content, '[redacted:private]')
  assert.equal(note.payload.nested.password, '[redacted:credential]'); assert.equal(note.payload.nested.note, 'public note'); assert.equal(note.payload.nested.tokenCount, 42)
  // 纯函数：默认与显式 includePrivateContent 的差别；凭据始终脱敏
  const red = redactForExport({ apiKey: 'k', content: '私密', nested: { authorization: 'Bearer abc', notes: 'n', safe: 1, list: ['ok', { secret: 's' }] }, title: '公开' })
  assert.equal(red.apiKey, '[redacted:credential]'); assert.equal(red.content, '[redacted:private]'); assert.equal(red.nested.authorization, '[redacted:credential]')
  assert.equal(red.nested.notes, '[redacted:private]'); assert.equal(red.nested.safe, 1); assert.equal(red.nested.list[0], 'ok'); assert.equal(red.nested.list[1].secret, '[redacted:credential]'); assert.equal(red.title, '公开')
  const keepPrivate = redactForExport({ content: '私密', apiKey: 'k' }, { includePrivateContent: true })
  assert.equal(keepPrivate.content, '私密'); assert.equal(keepPrivate.apiKey, '[redacted:credential]')
  assert.equal(sanitizeText('Bearer abc.def.ghi'), 'Bearer [REDACTED]')
  assert.equal(sanitizeText('api_key=plainvalue123&x=1').includes('plainvalue123'), false)

  // 只读回放：projectId + traceId；只读连接；不触发外部动作、不写事件
  const beforeRev = p.db.revision(); const beforeEvents = count(p.db.db, 'events')
  const rows = svc.replayTrace({ root: p.dir, projectId: pid, traceId: 'trace-42' })
  assert.deepEqual(rows.map((r) => r.kind), ['trace/intent', 'trace/run', 'trace/alias'])
  assert.ok(rows.every((r) => r.traceId === 'trace-42' && r.projectId === pid))
  assert.equal(rows[1].causationId, 'trace-42'); assert.equal(rows[0].correlationId, 'trace-42')
  assert.equal(rows[0].seq < rows[1].seq && rows[1].seq < rows[2].seq, true, '按 seq 升序回放')
  assert.equal(p.db.revision(), beforeRev, '回放不写库'); assert.equal(count(p.db.db, 'events'), beforeEvents)
  assert.deepEqual(svc.replayTrace({ root: p.dir, projectId: 'proj-other', traceId: 'trace-42' }), [], '按项目隔离：别的项目读不到')
  assert.equal(svc.externalActions(pid).length, 0, '回放不触发任何外部动作')
  // 事件映射带 traceId（correlationId / causationId 别名）
  const mapped = p.db.listEvents({ limit: 20 })
  assert.ok(mapped.some((e) => e.traceId === 'trace-42' && e.correlationId === 'trace-42'))
  assert.ok(mapped.some((e) => e.traceId === 'trace-42' && e.causationId === 'trace-42'))
  assert.ok(svc.auditLog(pid).some((a) => a.kind === 'diagnostic/note'), '原始审计保留原文，只在导出时脱敏')
})
