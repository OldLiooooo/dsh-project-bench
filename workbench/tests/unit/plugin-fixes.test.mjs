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
import { clipDetail, clipPmMessage, MAX_DETAIL_CHARS, MAX_PM_MESSAGE_CHARS } from '../../host/tools/spec-helpers.js'
import * as scopeApi from '../../host/scope.js'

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
    const root = fsMod.mkdtempSync(pathMod.join(HERE, '.tmp-scope1-'))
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

// ---------------------------------------------------------------------------
// 2026-12-05 夜（S5）：今晚付过代价的几条
//
// 与 #22 的关系：#22 修的是 store.endSession 那一层，回归测试也直调 store —— 于是
// 「已修」这个结论一直是假的，因为真实入口（session_finish_qa / session_finish_task）
// 各自还硬编码着 slice(0,500) / slice(0,400)。这一组用例钉的是**工具入口那一层**。
// ---------------------------------------------------------------------------

test('P0-3 回执正文上限集中在一处，且截断会显式标注（不再静默砍掉）', function () {
  const short = '理由很短'
  assert.equal(clipDetail(short), short, '未超限必须原样返回，不加任何尾巴')
  assert.equal(clipPmMessage(short), short)

  // 旧实现是 500 字符硬截断：一段 1200 字的拒签理由会丢掉后 700 字且毫无提示。
  const long = '#'.repeat(1200) + 'END-MARKER'
  const detail = clipDetail(long)
  assert.ok(detail.length > 500, '上限必须显著高于旧的 500（当前 ' + MAX_DETAIL_CHARS + '）')
  assert.ok(detail.includes('END-MARKER'), '未超上限时必须完整保留，包括结尾标记')
  assert.ok(MAX_PM_MESSAGE_CHARS < MAX_DETAIL_CHARS, 'PM 消息是摘要，必须比落库字段更短')

  // 超过上限：截断但必须留痕（否则读的人以为看到的就是全部）
  const huge = '#'.repeat(MAX_DETAIL_CHARS + 100)
  const clipped = clipDetail(huge)
  assert.ok(clipped.length > MAX_DETAIL_CHARS, '要带上说明尾巴')
  assert.match(clipped, /已截断：原文 8100 字符/)
  assert.ok(clipped.length < huge.length)
})

test('P1-5(b) docs/ 导出快照不算任何人的写作用域（doc_export 之后不再假阳性）', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'fix-p15b', title: 'P1-5b' })
    scopeApi.declareSliceScope(fx.db, { sliceId: slice.id, patterns: ['src/p15b/**'] })
    // export.js:106 固定写 <root>/docs/<subdir>/<file>.md；旧白名单不含 docs/，于是导出的
    // 报告会被算成「本会话改了文件」—— 2026-12-05 夜 9 次假阳性里的形态②。
    const changes = {
      basis: 'git',
      baseline: 'abc1234',
      attribution: 'injected',
      files: [
        { path: 'src/p15b/impl.ts', status: 'M' },
        { path: 'docs/reports/handoff-fix-p15b.md', status: 'A' },
        { path: 'docs/product/prd-fix.md', status: 'M' },
      ],
    }
    const check = scopeApi.validateFinish(fx.db, { sliceId: slice.id, changes, policy: 'strict' })
    assert.equal(check.counts.changed, 1, 'docs/ 下的导出物必须在归因前就被忽略，实际：' + JSON.stringify(check.counts))
    assert.equal(check.counts.inScope, 1)
    assert.equal(check.counts.outOfScope, 0)
    assert.equal(check.ok, true)
  } finally { fx.dispose() }
})

test('P1-5(d) 无主删除只报告、不拦收工；删别人声明地盘仍算跨域', function () {
  const fx = env()
  try {
    const mine = store.createSlice(fx.db, { key: 'fix-p15d', title: 'P1-5d' })
    const other = store.createSlice(fx.db, { key: 'fix-p15d-other', title: '别人' })
    scopeApi.declareSliceScope(fx.db, { sliceId: mine.id, patterns: ['src/p15d/**'] })
    scopeApi.declareSliceScope(fx.db, { sliceId: other.id, patterns: ['src/other15d/**'] })
    const changes = {
      basis: 'git',
      baseline: 'abc1234',
      attribution: 'injected',
      files: [
        { path: 'src/p15d/new.ts', status: 'A' },
        { path: 'tmp/scratch-created-by-me.md', status: 'D' }, // 无主删除：报告，不拦
        { path: 'src/other15d/owned.ts', status: 'D' },        // 删别人的东西：仍跨域
      ],
    }
    const check = scopeApi.validateFinish(fx.db, { sliceId: mine.id, changes, policy: 'strict' })
    assert.equal(check.counts.removed, 1, '无主删除要单列计数，让人看得见')
    assert.equal(check.counts.outOfScope, 0, '删除不该被算成「改了片外文件」')
    assert.equal(check.counts.crossScope, 1, '删别人声明地盘的路径仍然是跨域')
    assert.equal(check.ok, false)
    assert.ok(check.issues.some((i) => i.code === 'CROSS_SCOPE_CHANGES'))
  } finally { fx.dispose() }
})

test('P1-5(a) 整树归因（没有 baseline）不得当门禁', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'fix-p15a', title: 'P1-5a' })
    scopeApi.declareSliceScope(fx.db, { sliceId: slice.id, patterns: ['src/p15a/**'] })
    // attribution='workspace' = 只能看整棵树有多脏，分不清是谁改的
    const changes = {
      basis: 'git',
      baseline: 'abc1234',
      attribution: 'workspace',
      files: [{ path: 'someone-elses-junk.ts', status: 'M' }],
    }
    const check = scopeApi.validateFinish(fx.db, { sliceId: slice.id, changes, policy: 'strict' })
    assert.equal(check.verifiable, false, '整树口径不可判定')
    assert.equal(check.ok, true, '不可判定不等于失败（否则非 git / 老会话永远收不了工）')
    assert.equal(check.attributionUsed, 'workspace')
    assert.match(String(check.unresolvedReason), /no-session-attribution/)
    // 显式注入的 diff 与 baseline 归因一样可判定
    const injected = scopeApi.validateFinish(fx.db, { sliceId: slice.id, changes: { ...changes, attribution: 'injected' }, policy: 'strict' })
    assert.equal(injected.verifiable, true)
  } finally { fx.dispose() }
})

// ---- v7 会话存活心跳（P0-2 / P2-10）：2026-12-05 夜重复派单 6 次的回归钉子 ----
test('P0-2 心跳：touchSession 写入后 lastSeenAt 可读，且 liveness 三档口径正确', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'hb', title: '心跳' })
    const session = store.createSession(fx.db, { name: '码农-hb-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-hb' })
    // 刚建、还没跑过一步：这是「不知道」，不是「死了」
    assert.equal(session.lastSeenAt, undefined, '存量/新建会话不得伪造心跳')
    assert.equal(store.sessionLiveness(session).state, 'unobserved')
    // 写一次心跳
    const at = store.touchSession(fx.db, session.id)
    assert.ok(at, 'touchSession 应返回时间戳')
    const fresh = store.getSession(fx.db, session.id)
    assert.equal(fresh.lastSeenAt, at)
    assert.equal(store.sessionLiveness(fresh).state, 'alive')
    // 超阈值：用 0 阈值模拟「很久没动」
    assert.equal(store.sessionLiveness(fresh, { staleMs: -1 }).state, 'stale')
    // 终态优先于心跳：会话结束后不该再被当成活的
    store.endSession(fx.db, { id: session.id, status: 'done' })
    assert.equal(store.sessionLiveness(store.getSession(fx.db, session.id)).state, 'ended')
  } finally { fx.dispose() }
})

test('P2-10 失联判据：unobserved 不接替、stale 才接替（不误杀还能用的会话）', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'hb2', title: '心跳2' })
    const old = store.createSession(fx.db, { name: '码农-hb2-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-old' })
    // 没有心跳 = 无法判定 → 不能据它接替（否则会把刚派出去、还没跑第一步的会话杀掉）
    assert.equal(store.sessionLiveness(old).state, 'unobserved')
    // 写一个明显过期的心跳 → 判定 stale，这才是可以接替的依据
    fx.db.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), old.id)
    assert.equal(store.sessionLiveness(store.getSession(fx.db, old.id)).state, 'stale')
  } finally { fx.dispose() }
})

test('P0-1 已收工会话：注入「别再干活」闸；进行中的会话不注入', async function () {
  const { registerPrompts } = await import('../../host/prompts.js')
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'p01', title: 'P0-1' })
    const ended = store.createSession(fx.db, { name: '码农-p01-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-ended' })
    store.endSession(fx.db, { id: ended.id, status: 'done' })
    const live = store.createSession(fx.db, { name: '码农-p01-实现2', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-live' })

    const contexts = []
    const ctx = {
      systemPrompt: { context(entry) { contexts.push(entry); return function () {} } },
      logger: { warn() {} },
    }
    const registry = {
      rootForWorkspace() { return { root: fx.root, workspaceId: 'ws-p01' } },
      open() { return fx.db },
    }
    registerPrompts(ctx, registry, null)
    const guard = contexts.find(function (entry) { return entry.name === 'workbench:ended-session' })
    assert.ok(guard, '必须注册 workbench:ended-session 这个 context')

    const agentOf = function (dshSessionId) {
      return { session: { id: dshSessionId, header: { cwd: fx.root, agentPreset: 'project-task' } } }
    }
    // 已收工：注入，且文案必须明确「不要继续执行」+「别调工具」
    const endedText = guard.text({ agent: agentOf('dsh-ended') })
    assert.match(endedText, /本会话已结束/)
    assert.match(endedText, /不要继续执行任何指令/)
    // 缺陷 #6 之后：只读仍可用，文案不能再谎称「全部 unknown tool」。
    assert.match(endedText, /只读仍然可用/)
    assert.match(endedText, /PERMISSION_DENIED/)
    // 还在跑：不注入（否则会把正常会话也劝停）
    assert.equal(guard.text({ agent: agentOf('dsh-live') }), '')
    // 非项目会话 / 拿不到 agent：不注入，也不能抛
    assert.equal(guard.text({}), '')
  } finally { fx.dispose() }
})



