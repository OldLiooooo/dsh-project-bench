// 修复计划阶段 2（v8）的测试：判据采信、追加签字、交付唯一性、DB 层状态枚举。
// 运行：node workbench/tests/unit/repair-phase2.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as docs from '../../host/docs.js'
import { migrateV8, verifyMigration, SCHEMA_VERSION } from '../../host/schema.js'
import { createToolDeps } from '../../host/tools/index.js'
import { createToolSpecs } from '../../host/tools/register.js'
import { resolveStageTemplate } from '../../host/project-defaults.js'
import { newId, nowIso } from '../../host/util.js'
import { authorityForDb } from '../../application/delivery-provenance.js'
import { appendEvidence } from '../../evidence/store.js'
import { registerAcceptanceAuthority } from '../../evidence/trust.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function env() {
  const root = mkdtempSync(join(HERE, '.tmp-repair2-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-repair2', projectName: 'repair2', root })
  const template = resolveStageTemplate(undefined).template
  const insertStage = db.db.prepare('INSERT INTO stages(id, project_id, key, name, status, gate, started_at, ended_at, position) VALUES (?,?,?,?,?,?,?,?,?)')
  template.forEach(function (stage, index) {
    insertStage.run(newId('stage'), db.projectId, stage.key, stage.name, index === 0 ? 'active' : 'pending', stage.gate || null, nowIso(), null, index)
  })
  const ctx = { tools: { register: () => () => {} }, logger: { info: () => {}, warn: () => {} }, on: () => {}, get: () => undefined, services: {} }
  const registry = { rootForWorkspace: () => ({ workspaceId: 'ws-repair2', root }), open: () => db, ensure: () => db, projectJson: () => ({}), closeAll: () => {} }
  return {
    root, db, ctx, registry, deps: createToolDeps(ctx, registry, { emit: () => {}, subscribe: () => () => {} }),
    dispose() { try { db.close() } catch (error) { /* closed */ } try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* best effort */ } },
  }
}

function pmActor(fx) {
  const row = store.createSession(fx.db, { kind: 'pm', dshSessionId: 'dsh-pm-r2', name: '项目办公室' })
  return { kind: 'pm', db: fx.db, root: fx.root, session: row, dshSessionId: 'dsh-pm-r2', rootInfo: { workspaceId: 'ws-repair2', root: fx.root } }
}

function toolOf(fx, name) {
  const spec = createToolSpecs(fx.ctx, fx.deps).find((item) => item.name === name)
  assert.ok(spec, '工具应存在：' + name)
  return spec
}

test('v8 迁移：新列/新表/新守卫到位，且幂等', function () {
  const fx = env()
  try {
    assert.equal(SCHEMA_VERSION, 19)
    const evidenceCols = fx.db.db.prepare('PRAGMA table_info(evidence)').all().map((row) => String(row.name))
    assert.ok(evidenceCols.includes('exit_code'), 'evidence.exit_code 必须存在')
    assert.ok(evidenceCols.includes('merge_sha'), 'evidence.merge_sha 必须存在')
    const tables = fx.db.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name))
    assert.ok(tables.includes('slice_signatures'))
    assert.ok(tables.includes('deliveries'))
    const before = verifyMigration(fx.db.db)
    assert.equal(before.ok, true, JSON.stringify(before.issues))
    // 幂等：再跑一次不报错、不重复加列
    const again = migrateV8(fx.db.db)
    assert.deepEqual(again.addedColumns, [])
    const since = fx.db.db.prepare("SELECT value FROM project_meta WHERE key = 'gate/commandEvidenceSince'").get()
    assert.ok(since && since.value, '必须记录门禁新口径的生效时刻（存量不追溯）')
  } finally { fx.dispose() }
})

test('v8 证据：exit_code / merge_sha 能落库并读回', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'ev8', title: '证据' })
    const ev = store.addEvidence(fx.db, { sliceId: slice.id, kind: 'command', command: 'node --test', exitCode: 0, resultSummary: 'green' })
    assert.equal(ev.exitCode, 0)
    const bad = store.addEvidence(fx.db, { sliceId: slice.id, kind: 'command', command: 'node --test', exitCode: 1, uri: 'run/second', resultSummary: 'red' })
    assert.equal(bad.exitCode, 1, '失败退出码也要原样留痕，而不是丢掉')
    const stillNull = store.addEvidence(fx.db, { sliceId: slice.id, kind: 'review', resultSummary: '评审' })
    assert.equal(stillNull.exitCode, undefined, '没给退出码就是 undefined，不要伪造 0')
  } finally { fx.dispose() }
})

test('v8 签字：首次验收写一行；appendSignature 追加第二行且切片仍 verified；改签字被拒', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'sig', title: '签字' })
    fx.db.db.exec("UPDATE slices SET status = 'review' WHERE id = '" + slice.id + "'")
    store.verifySlice(fx.db, { id: slice.id, verifiedBy: '老李', verifierSession: 'dsh-qa-1', resultSummary: '通过' })
    let signatures = store.listSliceSignatures(fx.db, { sliceId: slice.id })
    assert.equal(signatures.length, 1)
    assert.equal(signatures[0].subject, '老李')

    const appended = store.verifySlice(fx.db, { id: slice.id, verifiedBy: '复审员', verifierSession: 'dsh-qa-2', appendSignature: true, kind: 'recheck', verdict: 'passed', resultSummary: '复验通过' })
    assert.equal(appended.appended, true)
    assert.equal(appended.slice.status, 'verified', '追加签字不得改切片状态')
    signatures = store.listSliceSignatures(fx.db, { sliceId: slice.id })
    assert.equal(signatures.length, 2, '第二份结论必须有地方放（缺陷 #12）')

    // append-only：直连 DB 改签字会被触发器拒
    assert.throws(
      () => fx.db.db.exec("UPDATE slice_signatures SET subject = '冒名' WHERE slice_id = '" + slice.id + "'"),
      (error) => /SIGNATURE_APPEND_ONLY/.test(String(error && error.message)),
    )
    // verified 仍是终态：不带 appendSignature 的重复验收依旧被拒
    assert.throws(
      () => store.verifySlice(fx.db, { id: slice.id, verifiedBy: '某人', verifierSession: 'dsh-qa-3' }),
      (error) => error.code === 'INVALID',
    )
  } finally { fx.dispose() }
})

test('v8 交付：每切片只允许一条 open 链；合并回写 merge sha 与证据', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'dlv', title: '交付' })
    const first = store.openDelivery(fx.db, { sliceId: slice.id, branch: 'codex/dlv', prRef: '!283', headSha: 'abc1234' })
    assert.equal(first.state, 'open')
    assert.throws(
      () => store.openDelivery(fx.db, { sliceId: slice.id, branch: 'codex/dlv-2' }),
      (error) => error.code === 'DELIVERY_ALREADY_OPEN',
    )
    const merged = store.markDeliveryMerged(fx.db, { deliveryId: first.id, mergeSha: 'def5678', mergedBy: 'dsh-pm-r2' })
    assert.equal(merged.delivery.state, 'merged')
    assert.equal(merged.delivery.mergeSha, 'def5678')
    assert.ok(merged.evidence && merged.evidence.mergeSha === 'def5678', '合并必须回写一条带 merge sha 的证据（A6）')
    // 合并后可以开下一条链（不同一次交付）
    const second = store.openDelivery(fx.db, { sliceId: slice.id, branch: 'codex/dlv-3' })
    assert.ok(second.id && second.id !== first.id)
    // merged 不可回退
    assert.throws(
      () => fx.db.db.exec("UPDATE deliveries SET state = 'open' WHERE id = '" + first.id + "'"),
      (error) => /DELIVERY_MERGED_TERMINAL/.test(String(error && error.message)),
    )
  } finally { fx.dispose() }
})

test('v8 门禁：没有「命令 + 退出码 0」的证据一律拒绝（A1）', async function () {
  const fx = env()
  try {
    const actor = pmActor(fx)
    const doc = docs.createDocument(fx.db, { type: 'prd', logicalKey: 'prd/gate8', title: 'PRD' })
    docs.writeDocumentVersion(fx.db, { docId: doc.id, content: '# PRD\n内容。', authorSession: 'dsh-pm-r2' })
    const gate = toolOf(fx, 'gate_submit')
    // T04/V0 新契约：自述/裸证据先被拒绝（不能靠自填 exitCode 走到 A1）。
    const declared = store.addEvidence(fx.db, { kind: 'review', resultSummary: '评审通过' })
    await assert.rejects(
      gate.execute({ gate: 'G1', docIds: [doc.id], evidenceIds: [declared.id], summary: '自述评审' }, {}, actor, fx.deps),
      (error) => error.code === 'UNTRUSTED_EVIDENCE', '自述证据只展示，不推进 gate')
    // 用受保护宿主 authority 签发真实 observed 证据（模拟宿主独立执行；不是自填 validity/来源）。
    const authority = authorityForDb(fx.db)
    registerAcceptanceAuthority(fx.db, authority) // 测试显式注入受保护验收权威（生产默认不注册）
    const observed = (fields) => appendEvidence(fx.db, authority.issueObserved({
      type: fields.type || (fields.kind === 'review' ? 'review' : 'test'), kind: fields.kind || 'review', commitSha: 'sha1', standardVersion: 'std-1', environmentFingerprint: 'env-test', criterionIds: [], ...fields,
    }))
    const review = observed({ id: 'ev-obs-review', kind: 'review', resultSummary: '宿主观察的评审记录（无命令）' })
    await assert.rejects(
      gate.execute({ gate: 'G1', docIds: [doc.id], evidenceIds: [review.id], summary: '只有观察评审' }, {}, actor, fx.deps),
      (error) => error.code === 'NO_COMMAND_EVIDENCE',
    )

    const command = observed({ id: 'ev-obs-command', kind: 'command', command: 'node tools/engineering/gate.mjs', exitCode: 0, resultSummary: 'exit 0（宿主观察）' })
    const ok = await gate.execute({ gate: 'G1', docIds: [doc.id], evidenceIds: [review.id, command.id], summary: '带受信命令证据' }, {}, actor, fx.deps)
    assert.ok(ok.approvalId, '有受信 observed 命令 + 退出码 0 的证据时应放行')
    assert.ok(ok.evidenceTrust && Array.isArray(ok.evidenceTrust.trusted) && ok.evidenceTrust.trusted.length === 2 && ok.evidenceTrust.declared === 0, '放行结果必须报告受信证据：' + JSON.stringify(ok.evidenceTrust))

    // 退出码非 0 视为没绿
    const red = observed({ id: 'ev-obs-red', kind: 'command', command: 'node tools/engineering/gate.mjs', exitCode: 1, uri: 'gate/red', resultSummary: 'exit 1（宿主观察）' })
    await assert.rejects(
      gate.execute({ gate: 'G1', docIds: [doc.id], evidenceIds: [red.id], summary: '只有红灯证据' }, {}, actor, fx.deps),
      (error) => error.code === 'NO_COMMAND_EVIDENCE',
    )
  } finally { fx.dispose() }
})

test('v8 约束：越界状态在 DB 层被拒（不依赖应用层）', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'enum8', title: '枚举' })
    assert.throws(
      () => fx.db.db.exec("UPDATE slices SET status = '随便什么' WHERE id = '" + slice.id + "'"),
      (error) => /SLICE_STATUS_INVALID/.test(String(error && error.message)),
    )
    assert.throws(
      () => fx.db.db.exec("INSERT INTO sessions(id, project_id, name, kind, status, started_at) VALUES ('s-x','" + fx.db.projectId + "','x','task','刚开工','2026-01-01')"),
      (error) => /SESSION_STATUS_INVALID/.test(String(error && error.message)),
    )
  } finally { fx.dispose() }
})
