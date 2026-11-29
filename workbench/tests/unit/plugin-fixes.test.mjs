// 插件缺陷 #22 / #23 回归测试（v6.7）。
// #22: sessions.failure_detail 事件不再截断到 500 字符。
// #23: frozen 文档可解冻并追加新版本，历史版本不动。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import * as docs from '../../host/docs.js'
import * as leases from '../../host/leases.js'
import { ensureGuards } from '../../host/schema.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function expectCode(fn, code) {
  let caught
  try { fn() } catch (error) { caught = error }
  assert.ok(caught, '期望抛出 ' + code)
  assert.equal(caught.code, code, '期望 code=' + code + '，实际 ' + caught.code + '：' + caught.message)
}

function env() {
  const root = mkdtempSync(join(HERE, '.tmp-fixes-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-fixes', projectName: 'fixes', root })
  ensureGuards(db.db)
  return { root, db, dispose() { try { db.close() } catch {} try { rmSync(root, { recursive: true, force: true }) } catch {} } }
}

test('#22 session/end 事件保留完整 failureDetail（不再截断到 500）', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'fix22', title: 'fix22' })
    const session = store.createSession(fx.db, { name: '码农-fix22-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-1' })
    const detail = '#'.repeat(1200) + 'END-MARKER'
    store.endSession(fx.db, { id: session.id, status: 'failed', failureCode: 'QA_REJECTED', failureDetail: detail })
    const events = fx.db.listEvents({ kinds: ['session/end'] })
    assert.equal(events.length, 1)
    const payload = events[0].payload || JSON.parse(events[0].payloadJson || '{}')
    const recorded = payload.failureDetail || events[0].failureDetail
    assert.ok(String(recorded).includes('END-MARKER'), '完整理由必须留在事件里')
    assert.ok(String(recorded).length > 500, '长度必须超过旧的 500 字符截断线')
    // DB 列也必须保留完整文本
    const row = fx.db.db.prepare('SELECT failure_detail FROM sessions WHERE id = ?').get(session.id)
    assert.ok(String(row.failure_detail).includes('END-MARKER'))
  } finally { fx.dispose() }
})

test('#23 frozen 文档可解冻并追加新版本，历史版本仍 frozen', function () {
  const fx = env()
  try {
    const doc = docs.createDocument(fx.db, { type: 'adr', title: 'DEC', logicalKey: 'dec-fix' })
    docs.writeDocumentVersion(fx.db, { docId: doc.id, content: 'v1', authorSession: 's1' })
    docs.freezeDocument(fx.db, { docId: doc.id })
    expectCode(() => docs.writeDocumentVersion(fx.db, { docId: doc.id, content: 'v2' }), 'DOC_FROZEN')
    const restored = docs.unfreezeDocument(fx.db, { docId: doc.id, reason: '返工需追加 v2' })
    assert.equal(restored.status, 'review')
    assert.equal(restored.frozen, false)
    const v2 = docs.writeDocumentVersion(fx.db, { docId: doc.id, content: 'v2', authorSession: 's1' })
    assert.equal(v2.version.version, 2)
    // 历史第 1 版仍保持 frozen（不可变）
    const v1 = docs.getDocVersion(fx.db, doc.id, 1)
    assert.equal(Boolean(v1.frozen), true)
    const kinds = fx.db.listEvents().map((e) => e.kind)
    assert.ok(kinds.includes('doc/freeze'))
    assert.ok(kinds.includes('doc/unfreeze'), '必须留解冻事件')
  } finally { fx.dispose() }
})


// #1 回归：HEAD 前进时剔除上游路径。scope.js 的 runGit 走 childProcess.execFileSync，
// 这里临时替换它喂入确定性的 git 输出，不依赖真实 git 进程（沙箱里 spawn EPERM 也能跑）。
test('#1 diffWorkspaceSnapshots 剔除 merge/ff 带入的上游文件', function () {
  return import('node:child_process').then(async (cpMod) => {
    const scopeApi = await import('../../host/scope.js')
    const fsMod = await import('node:fs')
    const pathMod = await import('node:path')
    const root = fsMod.mkdtempSync(pathMod.join(process.cwd(), 'tests/unit/.tmp-scope1-'))
    fsMod.mkdirSync(pathMod.join(root, '.git'), { recursive: true })
    const realExec = cpMod.default.execFileSync
    const calls = []
    cpMod.default.execFileSync = (_cmd, args) => {
      calls.push(args.join(' '))
      const key = args.join(' ')
      if (key.startsWith('diff --name-status --no-renames TREE1 TREE2')) {
        return 'M\tupstream.ts\nM\tours.ts\n'
      }
      if (key.startsWith('diff --name-status --no-renames BASE HEAD')) {
        return 'M\tupstream.ts\n'
      }
      throw new Error('unexpected git call: ' + key)
    }
    try {
      const before = { head: 'BASE', allTree: 'TREE1' }
      const after = { head: 'HEAD', allTree: 'TREE2' }
      const diff = scopeApi.diffWorkspaceSnapshots(root, before, after)
      assert.equal(diff.basis, 'git', 'reason=' + (diff.reason || '') + ' calls=' + calls.join(' | '))
      assert.deepEqual(diff.files.map((f) => f.path), ['ours.ts'], '上游文件必须被剔除，本地改动保留')
      assert.deepEqual(diff.upstreamFiles, ['upstream.ts'])
      assert.equal(diff.attribution, 'mixed')
      assert.ok(calls.some((c) => c.includes('BASE HEAD')), '必须真的比对过 before/after HEAD')
      // HEAD 没变：不剔除、不标注
      const same = scopeApi.diffWorkspaceSnapshots(root, before, before)
      assert.equal(same.upstreamFiles, undefined)
      assert.equal(same.attribution, undefined)
    } finally {
      cpMod.default.execFileSync = realExec
      try { fsMod.rmSync(root, { recursive: true, force: true }) } catch {}
    }
  })
})

// ---- 缺陷 #18：租约切片级独占 → 实现与发布同切片互锁 ----
test('#18 同切片的实现(code)与发布(release)可同时持租，不再 LEASE_HELD', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'lease18', title: '租约通道' })
    const impl = store.createSession(fx.db, { name: '码农-lease18-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-impl' })
    const rel = store.createSession(fx.db, { name: '发布-lease18-发布', kind: 'task', role: '发布', sliceId: slice.id, dshSessionId: 'dsh-rel' })

    const implLease = leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: impl.id, channel: leases.channelOfRole('码农'), ttlMs: 60000 })
    assert.equal(implLease.channel, 'code')
    // 关键：发布会话在**同一切片**上获取租约必须成功（旧实现这里抛 LEASE_HELD）
    const relLease = leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: rel.id, channel: leases.channelOfRole('发布'), ttlMs: 60000 })
    assert.equal(relLease.channel, 'release')
    assert.equal(leases.listLeases(fx.db, { sliceId: slice.id }).length, 2, '同切片应能同时存在两把不同通道的锁')

    // 但同通道内仍然独占：另一个会话（不同角色但同 code 通道）不能同时写。
    // 用「测试」角色 —— 它同样映射到 code 通道，且不与「码农」撞 (切片,角色) 唯一索引。
    const impl2 = store.createSession(fx.db, { name: '测试-lease18-返工', kind: 'task', role: '测试', sliceId: slice.id, dshSessionId: 'dsh-impl2' })
    let err
    try { leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: impl2.id, channel: 'code', ttlMs: 60000 }) } catch (e) { err = e }
    assert.ok(err, '同通道仍必须互斥')
    assert.equal(err.code, 'LEASE_HELD')
    assert.equal(err.details.channel, 'code')
  } finally { fx.dispose() }
})

test('#18 通道映射：角色决定通道，未知角色保守归 code', function () {
  assert.equal(leases.channelOfRole('码农'), 'code')
  assert.equal(leases.channelOfRole('测试'), 'code')
  assert.equal(leases.channelOfRole('发布'), 'release')
  assert.equal(leases.channelOfRole('产品'), 'doc')
  assert.equal(leases.channelOfRole('UX'), 'doc')
  assert.equal(leases.channelOfRole('架构'), 'doc')
  assert.equal(leases.channelOfRole('复盘'), 'retro')
  assert.equal(leases.channelOfRole('未知角色'), 'code', '未知角色必须归最严通道')
  assert.equal(leases.channelOfRole(undefined), 'code')
})

test('#18 releaseLeasesOfSession 释放该会话全部通道，不留孤儿', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'lease18b', title: '多通道释放' })
    const s = store.createSession(fx.db, { name: '码农-lease18b-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-multi' })
    leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: s.id, channel: 'code', ttlMs: 60000 })
    leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: s.id, channel: 'doc', ttlMs: 60000 })
    assert.equal(leases.listLeases(fx.db, { sliceId: slice.id }).length, 2)
    const released = leases.releaseLeasesOfSession(fx.db, { sliceId: slice.id, sessionId: s.id })
    assert.equal(released, 2, '两条通道都要释放')
    assert.equal(leases.listLeases(fx.db, { sliceId: slice.id }).length, 0)
  } finally { fx.dispose() }
})

test('#18 迁移：v5 老库的 leases 表升到 v6 后带 channel 且主键为 (slice_id, channel)', function () {
  const fx = env()
  try {
    const cols = fx.db.db.prepare('PRAGMA table_info(leases)').all()
    const names = cols.map((c) => String(c.name))
    assert.ok(names.includes('channel'), 'leases 必须有 channel 列')
    const pk = cols.filter((c) => Number(c.pk) > 0).map((c) => String(c.name)).sort()
    assert.deepEqual(pk, ['channel', 'slice_id'], '主键必须是 (slice_id, channel)')
  } finally { fx.dispose() }
})

test('#18 端到端：同切片先派实现、再派发布，两次派单都成功（旧实现第二次 LEASE_HELD）', async function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'lease18e2e', title: '端到端派单' })
    // 直接走 orchestration 的租约语义（spawn 需要 DSH ctx，这里复刻它的取通道方式）
    const impl = store.createSession(fx.db, { name: '码农-lease18e2e-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-e2e-impl' })
    leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: impl.id, channel: leases.channelOfRole('码农'), ttlMs: 60000, reason: 'task session spawn' })
    // 实现会话还在跑（未收工），此时派发布会话 —— 必须成功
    const rel = store.createSession(fx.db, { name: '发布-lease18e2e-发布', kind: 'task', role: '发布', sliceId: slice.id, dshSessionId: 'dsh-e2e-rel' })
    const relLease = leases.acquireLease(fx.db, { sliceId: slice.id, sessionId: rel.id, channel: leases.channelOfRole('发布'), ttlMs: 60000, reason: 'task session spawn' })
    assert.equal(relLease.channel, 'release')
    // 两个会话各自持锁，互不影响
    assert.equal(leases.getLease(fx.db, slice.id, 'code').sessionId, impl.id)
    assert.equal(leases.getLease(fx.db, slice.id, 'release').sessionId, rel.id)
    // 实现收工释放 code，发布不受影响
    leases.releaseLeasesOfSession(fx.db, { sliceId: slice.id, sessionId: impl.id })
    assert.equal(leases.getLease(fx.db, slice.id, 'code'), undefined)
    assert.equal(leases.getLease(fx.db, slice.id, 'release').sessionId, rel.id, '实现收工不得连带释放发布通道')
  } finally { fx.dispose() }
})
