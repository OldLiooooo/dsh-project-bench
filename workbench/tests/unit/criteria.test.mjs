// 判据执行器（ADR-0006 S1 / schema v9）的回归。
// 口径：失败路径必须走真实入口（工具 execute），不能绕过入口直调内部函数。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { verifyMigration, SCHEMA_VERSION, migrateV9 } from '../../host/schema.js'
import { createToolDeps } from '../../host/tools/index.js'
import { createToolSpecs } from '../../host/tools/register.js'
import * as store from '../../host/store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const NODE = process.execPath

function env(criteria) {
  const root = mkdtempSync(join(HERE, '.tmp-criteria-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-criteria', projectName: 'criteria', root: root })
  const ctx = { tools: { register: () => () => {} }, logger: { info: () => {}, warn: () => {} }, on: () => {}, get: () => undefined, services: {} }
  const registry = { projectJson: () => ({ criteria: criteria || [] }), rootForWorkspace: () => ({ root: root }), open: () => db, ensure: () => db, closeAll: () => {} }
  return {
    root: root,
    db: db,
    ctx: ctx,
    registry: registry,
    deps: createToolDeps(ctx, registry, { emit: () => {}, subscribe: () => () => {} }),
    dispose: function () { try { db.close() } catch (error) { /* closed */ } try { rmSync(root, { recursive: true, force: true }) } catch (error) { /* best effort */ } },
  }
}
let qaSeq = 0

function qaActor(fx) {
  qaSeq += 1
  const row = store.createSession(fx.db, { kind: 'qa', dshSessionId: 'dsh-qa-crit-' + qaSeq, name: '验收-crit-' + qaSeq })
  return { kind: 'qa', db: fx.db, root: fx.root, session: row, dshSessionId: row.dshSessionId, rootInfo: { root: fx.root } }
}

function toolOf(fx, name) {
  const spec = createToolSpecs(fx.ctx, fx.deps).find(function (item) { return item.name === name })
  assert.ok(spec, '工具应存在：' + name)
  return spec
}

test('v9 迁移：evidence.source / head_sha 与 criteria_runs 到位，且幂等', function () {
  const fx = env([])
  try {
    assert.equal(SCHEMA_VERSION, 19)
    const cols = fx.db.db.prepare('PRAGMA table_info(evidence)').all().map(function (row) { return String(row.name) })
    assert.ok(cols.includes('source'), 'evidence.source 必须存在')
    assert.ok(cols.includes('head_sha'), 'evidence.head_sha 必须存在')
    const tables = fx.db.db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all('table').map(function (row) { return String(row.name) })
    assert.ok(tables.includes('criteria_runs'), 'criteria_runs 必须存在')
    const report = verifyMigration(fx.db.db)
    assert.equal(report.ok, true, JSON.stringify(report.issues))
    const again = migrateV9(fx.db.db)
    assert.deepEqual(again.addedColumns, [], '重跑不应再加列')
  } finally { fx.dispose() }
})

test('没声明 criteria：criteria_list 说没配，criteria_run 明确拒绝', async function () {
  const fx = env([])
  try {
    const list = await toolOf(fx, 'criteria_list').execute({}, {}, qaActor(fx), fx.deps)
    assert.equal(list.declaredCount, 0)
    assert.ok(String(list.note).includes('criteria'), '必须告诉调用方没配')
    await assert.rejects(toolOf(fx, 'criteria_run').execute({ name: 'gate' }, {}, qaActor(fx), fx.deps), function (error) {
      assert.equal(error.code, 'CRITERIA_NOT_DECLARED')
      return true
    })
  } finally { fx.dispose() }
})

test('未声明的名字：CRITERIA_UNKNOWN_NAME 并列出已声明', async function () {
  const fx = env([{ name: 'gate', argv: [NODE, '-e', 'process.exit(0)'] }])
  try {
    await assert.rejects(toolOf(fx, 'criteria_run').execute({ name: 'code' }, {}, qaActor(fx), fx.deps), function (error) {
      assert.equal(error.code, 'CRITERIA_UNKNOWN_NAME')
      assert.deepEqual(error.details.declared, ['gate'])
      return true
    })
  } finally { fx.dispose() }
})

test('运行期传 argv：CRITERIA_ARGV_FORBIDDEN（白名单不能被运行期改写）', async function () {
  const fx = env([{ name: 'gate', argv: [NODE, '-e', 'process.exit(0)'] }])
  try {
    await assert.rejects(toolOf(fx, 'criteria_run').execute({ name: 'gate', argv: [NODE, '-e', 'process.exit(0)'] }, {}, qaActor(fx), fx.deps), function (error) {
      assert.equal(error.code, 'CRITERIA_ARGV_FORBIDDEN')
      return true
    })
  } finally { fx.dispose() }
})

test('退出码 0：证据 source=executor 且 exitCode=0，run 到 ok', async function () {
  const fx = env([{ name: 'pass', argv: [NODE, '-e', 'console.log(97); process.exit(0)'], timeoutMs: 30000 }])
  try {
    const actor = qaActor(fx)
    const result = await toolOf(fx, 'criteria_run').execute({ name: 'pass', waitMs: 30000 }, {}, actor, fx.deps)
    assert.equal(result.run.state, 'ok', JSON.stringify(result.run))
    assert.equal(result.run.exitCode, 0)
    assert.ok(result.run.evidenceId, '必须落一条证据')
    assert.ok(String(result.run.outputTail).includes('97'), '输出尾段要能读到')
    const ev = store.getEvidence(fx.db, result.run.evidenceId)
    assert.equal(ev.source, 'executor', '来源必须是执行器')
    assert.equal(ev.exitCode, 0)
    assert.ok(ev.command.includes('process.exit(0)'), '命令原文要留痕')
  } finally { fx.dispose() }
})

test('退出码非 0：state=failed 且证据保留真实退出码（不伪装成绿）', async function () {
  const fx = env([{ name: 'fail', argv: [NODE, '-e', 'process.exit(3)'], timeoutMs: 30000 }])
  try {
    const result = await toolOf(fx, 'criteria_run').execute({ name: 'fail', waitMs: 30000 }, {}, qaActor(fx), fx.deps)
    assert.equal(result.run.state, 'failed', JSON.stringify(result.run))
    assert.equal(result.run.exitCode, 3)
    const ev = store.getEvidence(fx.db, result.run.evidenceId)
    assert.equal(ev.exitCode, 3, '失败退出码必须原样留痕')
  } finally { fx.dispose() }
})

test('超时：state=timeout，且没有退出码（绝不写 0）', async function () {
  const fx = env([{ name: 'slow', argv: [NODE, '-e', 'setTimeout(function(){}, 5000)'], timeoutMs: 300 }])
  try {
    const result = await toolOf(fx, 'criteria_run').execute({ name: 'slow', waitMs: 30000 }, {}, qaActor(fx), fx.deps)
    assert.equal(result.run.state, 'timeout', JSON.stringify(result.run))
    assert.equal(result.run.exitCode, undefined)
  } finally { fx.dispose() }
})

test('异步起跑 + criteria_wait 收终态', async function () {
  const fx = env([{ name: 'async', argv: [NODE, '-e', 'process.exit(0)'], timeoutMs: 30000 }])
  try {
    const started = await toolOf(fx, 'criteria_run').execute({ name: 'async' }, {}, qaActor(fx), fx.deps)
    assert.ok(started.run.runId, '立刻返回 runId')
    const waited = await toolOf(fx, 'criteria_wait').execute({ runId: started.run.runId, timeoutMs: 30000 }, {}, qaActor(fx), fx.deps)
    assert.equal(waited.run.state, 'ok', JSON.stringify(waited.run))
    assert.equal(waited.stillRunning, false)
  } finally { fx.dispose() }
})
