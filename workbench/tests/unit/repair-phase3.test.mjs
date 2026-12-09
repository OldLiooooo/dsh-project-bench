// 修复计划阶段 3：F9 口径事实（手写 docs / 陈旧 pattern / 上游文件）+ F12 对账 + F13 健康指标。
// 运行：node workbench/tests/unit/repair-phase3.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as scope from '../../host/scope.js'
import { reconcile } from '../../host/reconcile.js'
import { processHealth } from '../../host/health.js'
import { resolveStageTemplate } from '../../host/project-defaults.js'
import { newId, nowIso } from '../../host/util.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function env() {
  const root = mkdtempSync(join(HERE, '.tmp-repair3-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-repair3', projectName: 'repair3', root })
  const template = resolveStageTemplate(undefined).template
  const insertStage = db.db.prepare('INSERT INTO stages(id, project_id, key, name, status, gate, started_at, ended_at, position) VALUES (?,?,?,?,?,?,?,?,?)')
  template.forEach(function (stage, index) {
    insertStage.run(newId('stage'), db.projectId, stage.key, stage.name, index === 0 ? 'active' : 'pending', stage.gate || null, nowIso(), null, index)
  })
  return { root, db, dispose() { try { db.close() } catch (error) { /* closed */ } try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* best effort */ } } }
}

test('F9① 手写 docs 与生成物区分：只警告，不阻断', function () {
  const fx = env()
  try {
    mkdirSync(join(fx.root, 'docs'), { recursive: true })
    writeFileSync(join(fx.root, 'docs', 'generated.md'), '<!-- generated: true; source: project-db -->\n# 导出\n', 'utf8')
    writeFileSync(join(fx.root, 'docs', 'handwritten.md'), '# 我手写的\n正文。\n', 'utf8')
    const report = scope.inspectIgnoredDocs(fx.root, ['docs/generated.md', 'docs/handwritten.md', 'docs/missing.md'])
    assert.deepEqual(report.generated, ['docs/generated.md'])
    assert.deepEqual(report.handwritten, ['docs/handwritten.md'])
  } finally { fx.dispose() }
})

test('F9② 陈旧 pattern：声明了但一条也没命中的规则被列出，且不阻断收工', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'stale', title: '陈旧' })
    const insertScope = fx.db.db.prepare('INSERT INTO slice_scopes(slice_id, project_id, path_pattern, kind, added_by, created_at) VALUES (?,?,?,?,?,?)')
    insertScope.run(slice.id, fx.db.projectId, 'src/**', 'glob', null, nowIso())
    insertScope.run(slice.id, fx.db.projectId, 'src/nothing/**', 'glob', null, nowIso())
    const result = scope.validateFinish(fx.db, {
      sliceId: slice.id,
      root: fx.root,
      changes: { basis: 'git', attribution: 'injected', files: [{ path: 'src/a.js', status: 'M' }] },
    })
    assert.equal(result.ok, true, '陈旧 pattern 不应阻断收工')
    assert.deepEqual(result.staleScopes, ['src/nothing/**'])
    assert.equal(result.inScope.includes('src/a.js'), true)
  } finally { fx.dispose() }
})

test('F9④ 上游带入的文件单独回传，且不进本次改动', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'up', title: '上游' })
    fx.db.db.prepare('INSERT INTO slice_scopes(slice_id, project_id, path_pattern, kind, added_by, created_at) VALUES (?,?,?,?,?,?)')
      .run(slice.id, fx.db.projectId, 'src/**', 'glob', null, nowIso())
    const result = scope.validateFinish(fx.db, {
      sliceId: slice.id,
      root: fx.root,
      changes: {
        basis: 'git', attribution: 'injected',
        files: [{ path: 'src/mine.js', status: 'M' }],
        upstreamFiles: ['src/merged-1.js', 'src/merged-2.js'],
      },
    })
    assert.deepEqual(result.upstreamFiles, ['src/merged-1.js', 'src/merged-2.js'])
    assert.equal(result.inScope.includes('src/mine.js'), true)
    assert.equal(result.inScope.includes('src/merged-1.js'), false, '上游带入不得算成本会话改动')
  } finally { fx.dispose() }
})

test('F12 收尾对账：导出漂移 / 证据缺失 / 交付链滞留都能点出来', function () {
  const fx = env()
  try {
    // ① 导出漂移
    mkdirSync(join(fx.root, 'docs'), { recursive: true })
    writeFileSync(join(fx.root, 'docs', 'report.md'), '被手改过的内容', 'utf8')
    fx.db.db.prepare('INSERT INTO exports(id, project_id, kind, path, content_hash, version, exported_at, status) VALUES (?,?,?,?,?,?,?,?)')
      .run(newId('export'), fx.db.projectId, 'document', 'docs/report.md', 'deadbeef', 1, nowIso(), 'ok')
    // ② verified 但无证据
    const bare = store.createSlice(fx.db, { key: 'bare', title: '空证据' })
    fx.db.db.exec("UPDATE slices SET status = 'review' WHERE id = '" + bare.id + "'")
    store.verifySlice(fx.db, { id: bare.id, verifiedBy: '老李', verifierSession: 'dsh-qa-9' })
    fx.db.db.prepare('DELETE FROM evidence WHERE slice_id = ?').run(bare.id)
    // ③ 滞留交付链
    const dlv = store.createSlice(fx.db, { key: 'dlv3', title: '滞留' })
    const delivery = store.openDelivery(fx.db, { sliceId: dlv.id, branch: 'codex/old' })
    fx.db.db.prepare('UPDATE deliveries SET opened_at = ? WHERE id = ?').run(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), delivery.id)

    const result = reconcile(fx.db, { root: fx.root })
    const codes = result.findings.map(function (item) { return item.code })
    assert.ok(codes.includes('EXPORT_DRIFT'), '应报导出漂移：' + codes.join(','))
    assert.ok(codes.includes('EVIDENCE_MISSING'), '应报证据缺失：' + codes.join(','))
    assert.ok(codes.includes('DELIVERY_STALE'), '应报交付链滞留：' + codes.join(','))
    assert.equal(result.counts.exportDrifted, 1)
    assert.equal(result.counts.staleDeliveries, 1)
  } finally { fx.dispose() }
})

test('F13 健康指标：能算出重复收尾与证据退出码覆盖率', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'health', title: '健康' })
    const session = store.createSession(fx.db, { kind: 'task', name: '码农-health-实现', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-h1' })
    // 同一切片两次收工事件
    for (let i = 0; i < 2; i += 1) {
      fx.db.appendEvent({ kind: 'scope/finish', sliceId: slice.id, subjectType: 'session', subjectId: session.id, payload: { i: i } })
    }
    store.addEvidence(fx.db, { sliceId: slice.id, kind: 'command', command: 'node --test', exitCode: 0, resultSummary: 'green' })
    store.addEvidence(fx.db, { sliceId: slice.id, kind: 'review', resultSummary: '评审' })
    const health = processHealth(fx.db, { windowDays: 7 })
    assert.equal(health.governance.duplicateCloseoutSlices, 1)
    assert.equal(health.governance.duplicateCloseouts[0].closeouts, 2)
    assert.equal(health.evidence.total, 2)
    assert.equal(health.evidence.withExitCode, 1)
    assert.equal(health.evidence.exitCodeCoverage, 0.5)
    assert.equal(health.progress.slices, 1)
  } finally { fx.dispose() }
})
