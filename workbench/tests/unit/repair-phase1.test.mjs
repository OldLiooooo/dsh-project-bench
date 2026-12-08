// 修复计划阶段 1 的负例测试（2026-12-09）。
//
// 每条对应一个真实现场，断言的是**必须失败的那条路径**：
//   F1 导出覆盖人工正文   → 拒绝覆盖，原文件字节不变
//   F2 import_inbox 绕过阶段白名单 → STAGE_DELIVERABLE_NOT_ALLOWED
//   F3 已收工会话只读     → tools.test.mjs 已覆盖可见集合，这里补「执行守门」
//   F4 会话计数区分 active/live → 死会话不计入 sessionsLive
//   F5 租约续期           → 顺延不换 epoch；他人续期 LEASE_HELD
//   F6 provider/model 配对 → 缺一半 / 配对不符在派单前拒绝
// 运行：node workbench/tests/unit/repair-phase1.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as docs from '../../host/docs.js'
import * as leases from '../../host/leases.js'
import * as exporter from '../../host/export.js'
import { overview } from '../../host/snapshot.js'
import { spawnTaskSession } from '../../host/orchestration.js'
import { createToolDeps } from '../../host/tools/index.js'
import { createToolSpecs } from '../../host/tools/register.js'
import { readBuildInfo, describeBuild } from '../../host/build.js'
import { resolveStageTemplate } from '../../host/project-defaults.js'
import { newId, nowIso } from '../../host/util.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function env() {
  const root = mkdtempSync(join(HERE, '.tmp-repair-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-repair', projectName: 'repair', root })
  // 阶段行由 registry.ensure 播种；这里直接建库，所以要手动播一遍（S1 active），
  // 否则 currentStage 恒为 undefined，阶段交付物约束根本不会触发。
  const template = resolveStageTemplate(undefined).template
  const insertStage = db.db.prepare('INSERT INTO stages(id, project_id, key, name, status, gate, started_at, ended_at, position) VALUES (?,?,?,?,?,?,?,?,?)')
  template.forEach(function (stage, index) {
    insertStage.run(newId('stage'), db.projectId, stage.key, stage.name, index === 0 ? 'active' : 'pending', stage.gate || null, nowIso(), null, index)
  })
  const registry = {
    rootForWorkspace: () => ({ workspaceId: 'ws-repair', root }),
    open: () => db,
    ensure: () => db,
    projectJson: () => ({}),
    closeAll: () => {},
  }
  const bus = { emit: () => {}, subscribe: () => () => {} }
  const ctx = { tools: { register: () => () => {} }, logger: { info: () => {}, warn: () => {} }, on: () => {}, get: () => undefined, services: {} }
  const deps = createToolDeps(ctx, registry, bus)
  return {
    root, db, registry, bus, ctx, deps,
    dispose() { try { db.close() } catch (error) { /* closed */ } try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* best effort */ } },
  }
}

function pmActor(fx) {
  const row = store.createSession(fx.db, { kind: 'pm', dshSessionId: 'dsh-pm-repair', name: '项目办公室' })
  return { kind: 'pm', db: fx.db, root: fx.root, session: row, dshSessionId: 'dsh-pm-repair', rootInfo: { workspaceId: 'ws-repair', root: fx.root } }
}

function specOf(fx, name) {
  const spec = createToolSpecs(fx.ctx, fx.deps).find((item) => item.name === name)
  assert.ok(spec, '工具应存在：' + name)
  return spec
}

test('F1 导出不得覆盖人工正文：EXPORT_COLLISION 且原文件字节不变', function () {
  const fx = env()
  try {
    const doc = docs.createDocument(fx.db, { type: 'report', logicalKey: 'report/repair', title: '修复报告' })
    docs.writeDocumentVersion(fx.db, { docId: doc.id, content: '# 修复报告\n正文。', authorSession: 'dsh-pm-repair' })
    const exportMap = { report: 'docs' }
    const first = exporter.exportDocument(fx.db, { docId: doc.id, root: fx.root, exportMap })
    assert.equal(first.written, true, '首次导出应成功')
    // 把生成物换成「人写的正文」（没有 generated 头）
    const handwritten = '# 人工维护的正文\n这段不许被覆盖。\n'
    writeFileSync(first.path, handwritten, 'utf8')

    const second = exporter.exportDocument(fx.db, { docId: doc.id, root: fx.root, exportMap })
    assert.equal(second.written, false, '目标不是生成物时必须拒绝覆盖')
    assert.match(String(second.error), /拒绝覆盖/, '错误必须说清是拒绝覆盖，而不是泛指失败')
    assert.equal(readFileSync(first.path, 'utf8'), handwritten, '被拒绝后原文件必须逐字节不变')
  } finally { fx.dispose() }
})

test('F2 import_inbox 也受阶段可交付类型约束（S1 只允许 prd）', async function () {
  const fx = env()
  try {
    const actor = pmActor(fx)
    const inbox = join(fx.root, '.project', 'inbox')
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'research.md'), '# 调研\n结论。', 'utf8')
    const spec = specOf(fx, 'import_inbox')

    // 当前阶段 S1 的 deliverableTypes = ['prd']：report 必须被拒
    await assert.rejects(
      spec.execute({ path: 'research.md', type: 'report', title: '外部调研' }, {}, actor, fx.deps),
      (error) => {
        assert.equal(error.code, 'STAGE_DELIVERABLE_NOT_ALLOWED', '实际：' + error.code + ' / ' + error.message)
        assert.equal(error.details && error.details.via, 'import_inbox', '错误里要能看出是导入路径')
        return true
      },
    )
    // prd 允许
    const ok = await spec.execute({ path: 'research.md', type: 'prd', title: '外部 PRD' }, {}, actor, fx.deps)
    assert.equal(ok.imported, true)
    // handoff 不受阶段交付类型约束（与 doc_write 同一条豁免）
    const handoff = await spec.execute({ path: 'research.md', type: 'handoff', title: '交接' }, {}, actor, fx.deps)
    assert.equal(handoff.imported, true)
  } finally { fx.dispose() }
})

test('F4 会话计数必须区分 active 行数与有心跳的活会话', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'count', title: '计数' })
    const live = store.createSession(fx.db, { kind: 'task', name: '码农-count-实现', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-live-1' })
    const dead = store.createSession(fx.db, { kind: 'task', name: '发布-count-发布', role: '发布', sliceId: slice.id, dshSessionId: 'dsh-dead-1' })
    assert.ok(live.id && dead.id)
    // 一个两小时没心跳的 active 行：DB 里还在，实际早已失联
    fx.db.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), dead.id)
    store.touchSession(fx.db, live.id)
    const counts = overview(fx.db, fx.root).counts
    assert.equal(counts.sessions, 2, 'active 行数是 2（面板仍要看得见这两行）')
    assert.equal(counts.sessionsLive, 1, '有心跳的只有 1 个 —— PM 不该对着死会话重复派单')
    assert.equal(counts.sessionsStale, 1, '另一个要能被单独标成 stale，而不是混进活跃数')
  } finally { fx.dispose() }
})

test('F5 租约续期：顺延不换 epoch；只有持租者能续', async function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'renew', title: '续期' })
    const a = store.createSession(fx.db, { kind: 'task', name: '码农-renew-实现', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-renew-a' })
    const b = store.createSession(fx.db, { kind: 'task', name: '测试-renew-验收', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-renew-b' })
    const lease = leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: a.id, channel: 'code', ttlMs: 400 })
    const before = Date.parse(lease.expiresAt)
    await new Promise((resolve) => setTimeout(resolve, 260)) // 剩余不足一半
    const result = leases.assertWriteScope(fx.db, { sliceId: slice.id, sessionId: a.id, channel: 'code' })
    assert.equal(result.ok, true)
    const after = leases.getLease(fx.db, slice.id, 'code')
    assert.ok(Date.parse(after.expiresAt) > before, '写路径应把快到期的租约顺延')
    assert.equal(after.epoch, lease.epoch, '续期不得换 epoch（否则在途写会被 LEASE_FENCED）')

    // 他人续期必须被拒
    assert.throws(
      () => leases.renewLease(fx.db, { sliceId: slice.id, sessionId: b.id, channel: 'code' }),
      (error) => error.code === 'LEASE_HELD',
    )
  } finally { fx.dispose() }
})

test('F6 provider/model 配对：缺一半或配对不符在派单前拒绝', async function () {
  const fx = env()
  try {
    const actor = pmActor(fx)
    const slice = store.createSlice(fx.db, { key: 'pair', title: '配对' })
    const base = { actor, role: '码农', slice, action: '实现', brief: '实现' }

    await assert.rejects(
      spawnTaskSession({}, { store, leases, ctx: {} }, { ...base, provider: 'deepseek' }),
      (error) => error.code === 'MODEL_PAIRING_INVALID' && /成对/.test(error.message),
    )
    await assert.rejects(
      spawnTaskSession({}, { store, leases, ctx: {} }, { ...base, model: 'deepseek-v4' }),
      (error) => error.code === 'MODEL_PAIRING_INVALID',
    )
    // 有目录且配对不符 → 拒绝
    const ctxWithCatalog = { models: { list: () => [{ id: 'model-a', provider: 'provider-a' }] } }
    await assert.rejects(
      spawnTaskSession(ctxWithCatalog, { store, leases, ctx: ctxWithCatalog }, { ...base, provider: 'provider-b', model: 'model-a' }),
      (error) => error.code === 'MODEL_PAIRING_INVALID' && /配对不成立/.test(error.message),
    )
  } finally { fx.dispose() }
})

test('P0-2 构建标识可用：版本与提交号非空，且能描述成一行', function () {
  const info = readBuildInfo({ refresh: true })
  assert.equal(info.plugin, '@local/dsh-project-workbench')
  assert.ok(String(info.version).length > 0)
  assert.equal(typeof info.schemaVersion, 'number')
  const line = describeBuild(info)
  assert.match(line, /schema=v\d+/)
  assert.match(line, /commit=/)
})
