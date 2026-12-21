// ADR-0012 记忆一致性：M1–M4 正反例 + 预算（heat budget）。
// 运行：node --test --test-isolation=none workbench/tests/unit/adr12-memory-consistency.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { createMemoryStore } from '../../memory/store.js'
import { createMemoryService } from '../../application/memory-service.js'
import { handleBotMemoryPost, handleBotMemoryGet } from '../../host/bot-memory-http.js'
import { searchMemory } from '../../memory/search.js'
import { ensureSnapshot, getSnapshot, refreshSnapshot, changeNotice } from '../../memory/snapshot.js'
import { validateReadRef, getReadRef, issueReadRef } from '../../memory/consistency.js'
import { registerBotMemoryPrompt, buildBotMemoryInjection } from '../../host/bot-memory-prompt.js'
import { resetActorCache } from '../../host/orchestration.js'
import * as storeApi from '../../host/store.js'
import { upsertProjectBot, ensureDefaultPmBot, appointPmBot, recordBotMainBinding } from '../../host/bot-membership.js'
import { appendEvidence } from '../../evidence/store.js'
import { estimateTokens } from '../../host/util.js'
import { applyBudget, diagnose, planPromptBudget, capBotMemoryText, defaultBudget, TRUNCATION_PRIORITY } from '../../application/context-budget.js'
import { compileContext } from '../../host/context.js'
import { memoryRead, memoryPropose } from '../../host/tools/memory-tools.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const T0 = Date.parse('2026-12-20T02:00:00.000Z')

function newDb(projectId = 'proj-adr12') {
  const root = mkdtempSync(join(HERE, '.tmp-adr12-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId, projectName: 'ADR12 记忆一致性', root })
  let clock = T0
  db.memoryClock = () => clock
  return {
    root, db,
    store: createMemoryStore(db),
    setClock(ms) { clock = ms },
    advance(ms) { clock += ms },
    cleanup() { try { db.close() } catch { /* closed */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* best */ } },
  }
}

function services(db, botId = 'botA') {
  return {
    human: createMemoryService(db, { role: 'human', actorId: 'panel', sessionId: 'panel', botId }),
    main: createMemoryService(db, { role: 'main', actorId: 'dsh-main-1', sessionId: 'dsh-main-1', botId }),
    run: createMemoryService(db, { role: 'run', actorId: 'run-1', sessionId: 'run-1', botId }),
  }
}

function cjk(n) { return '字'.repeat(n) }

// ---------------------------------------------------------------------------
// M1 并行覆盖：读 v1 → 人工写 v2 → 旧提案接受 409；v2 重提新 ID；双窗口只写一次
// ---------------------------------------------------------------------------

test('M1 并行覆盖：旧基准接受被拒（409 MEMORY_VERSION_CONFLICT 含 currentVersion/proposalId），v2 不变，重提获新 ID', () => {
  const fx = newDb()
  try {
    const { db, store } = fx
    const { human, run } = services(db)
    human.write({ path: 'core', content: 'v1 用户原文', summary: 'v1' })
    const read1 = run.read('core')
    assert.ok(read1.readRef, '完整读取必须签发 readRef')
    assert.equal(read1.baseVersion, 1)
    assert.equal(read1.readRefKind, 'base')
    const refRow = getReadRef(db, read1.readRef)
    assert.equal(refRow.projectId, db.projectId)
    assert.equal(refRow.botId, 'botA')
    assert.equal(refRow.dshSessionId, 'run-1')
    assert.equal(refRow.role, 'run')
    assert.equal(refRow.path, 'core')
    assert.equal(refRow.baseVersion, 1)
    assert.equal(refRow.entryRevision, read1.entryRevision)
    assert.equal(refRow.contentHash, read1.contentHash)

    // 人工随后写入 v2
    human.write({ path: 'core', content: 'v2 用户新原文', summary: 'v2 人工编辑', expectedVersion: 1 })

    // Run 基于 v1 回执提交：提案本身可入队（保留旧依据），但接受必须冲突
    const p1 = run.propose({ path: 'core', content: 'Run 基于 v1 的候选', summary: '候选', readRef: read1.readRef }).proposal
    assert.equal(p1.status, 'pending')
    assert.equal(p1.baseVersion, 1)
    assert.equal(p1.entryRevision, 1)
    assert.equal(p1.readRef, read1.readRef)

    let error
    try { human.decide({ id: p1.id, decision: 'accept' }) } catch (e) { error = e }
    assert.ok(error, '旧基准接受必须失败')
    assert.equal(error.code, 'MEMORY_VERSION_CONFLICT')
    assert.equal(error.details.currentVersion, 2)
    assert.equal(error.details.proposalId, p1.id)
    assert.equal(error.details.baseVersion, 1)
    assert.equal(error.details.archived, false)
    // v2 未被覆盖，历史完整
    assert.equal(human.read('core').content, 'v2 用户新原文')
    assert.deepEqual(store.listVersions('botA', 'core').map((v) => v.version).sort((a, b) => a - b), [1, 2])
    const afterConflict = db.db.prepare('SELECT * FROM bot_memory_proposals WHERE id=?').get(p1.id)
    assert.equal(afterConflict.status, 'pending')
    assert.equal(afterConflict.conflict_status, 'conflict')

    // HTTP：冲突 409，顶层含 currentVersion / proposalId，不报成功
    let httpStatus = null; let httpPayload = null
    handleBotMemoryPost(db, { botId: 'botA', action: 'decide', id: p1.id, decision: 'accept' }, (s, p) => { httpStatus = s; httpPayload = p }, (e) => { httpStatus = e.status; httpPayload = e })
    assert.equal(httpStatus, 409)
    assert.equal(httpPayload.ok, false)
    assert.equal(httpPayload.code, 'MEMORY_VERSION_CONFLICT')
    assert.equal(httpPayload.currentVersion, 2)
    assert.equal(httpPayload.proposalId, p1.id)
    assert.equal(human.read('core').version, 2)

    // 基于 v2 重新完整读取 → 同正文重提获得新 ID（不是旧提案去重）
    const read2 = run.read('core')
    assert.notEqual(read2.readRef, read1.readRef)
    assert.equal(read2.baseVersion, 2)
    assert.equal(read2.contentHash, read1.contentHash === read2.contentHash ? '__same__' : read2.contentHash)
    const p2 = run.propose({ path: 'core', content: 'Run 基于 v1 的候选', summary: '同正文，新基准', readRef: read2.readRef })
    assert.equal(p2.deduped, false)
    assert.notEqual(p2.proposal.id, p1.id)
    assert.equal(p2.proposal.baseVersion, 2)
    // 同一回执重复提交仍然去重
    const p2again = run.propose({ path: 'core', content: 'Run 基于 v1 的候选', summary: '同正文，新基准', readRef: read2.readRef })
    assert.equal(p2again.deduped, true)
    assert.equal(p2again.proposal.id, p2.proposal.id)
    // 去重区分类别：同回执/同正文但类别不同 → 新提案；类别由服务端策略判为人审
    const pArch = run.propose({ path: 'core', content: 'Run 基于 v1 的候选', summary: '架构结论', readRef: read2.readRef, category: 'architecture' }).proposal
    assert.notEqual(pArch.id, p2.proposal.id)
    assert.equal(pArch.requiresHuman, true)
    assert.throws(() => createMemoryService(db, { role: 'main', actorId: 'dsh-main-1', botId: 'botA' }).decide({ id: pArch.id, decision: 'accept' }), { code: 'PERMISSION_DENIED' })
    assert.equal(db.db.prepare('SELECT status FROM bot_memory_proposals WHERE id=?').get(pArch.id).status, 'pending')

    // 人类接受基于 v2 的重提 → 写入 v3，旧提案被 supersede（保留可查）
    const accepted = human.decide({ id: p2.proposal.id, decision: 'accept' })
    assert.equal(accepted.proposal.status, 'accepted')
    assert.equal(accepted.writeResult.version.version, 3)
    assert.equal(human.read('core').content, 'Run 基于 v1 的候选')
    assert.equal(store.listVersions('botA', 'core').length, 3)
    // 两个窗口先后接受同一提案：只能写一次
    assert.throws(() => human.decide({ id: p2.proposal.id, decision: 'accept' }), { code: 'MEMORY_PROPOSAL_DECIDED' })
    assert.equal(store.listVersions('botA', 'core').length, 3)
  } finally { fx.cleanup() }
})

test('M1 双窗口竞争：同基准两个提案只能接受一个，另一个被 superseded；只新增一个版本', () => {
  const fx = newDb()
  try {
    const { db, store } = fx
    const { human, run } = services(db)
    human.write({ path: 'notes/race', content: '原始', summary: 'v1' })
    const ref = run.read('notes/race').readRef
    const a = run.propose({ path: 'notes/race', content: '窗口 A 候选', summary: 'A', readRef: ref }).proposal
    const b = run.propose({ path: 'notes/race', content: '窗口 B 候选', summary: 'B', readRef: ref }).proposal
    assert.notEqual(a.id, b.id)
    const first = human.decide({ id: a.id, decision: 'accept' })
    assert.equal(first.conflict, false)
    assert.equal(human.read('notes/race').content, '窗口 A 候选')
    assert.throws(() => human.decide({ id: b.id, decision: 'accept' }), { code: 'MEMORY_PROPOSAL_DECIDED' })
    assert.equal(human.read('notes/race').content, '窗口 A 候选')
    assert.equal(store.listVersions('botA', 'notes/race').length, 2)
    const bRow = db.db.prepare('SELECT * FROM bot_memory_proposals WHERE id=?').get(b.id)
    assert.equal(bRow.status, 'rejected')
    assert.equal(bRow.conflict_status, 'superseded')
    assert.equal(bRow.superseded_by, a.id)
  } finally { fx.cleanup() }
})

test('M1 readRef 不可伪造、不可跨 Bot/路径/角色；TTL 过期后拒绝；截断正文不签发', () => {
  const fx = newDb()
  try {
    const { db } = fx
    const { human, main, run } = services(db)
    human.write({ path: 'core', content: 'core 正文', summary: 's' })
    const ref = run.read('core').readRef
    // 伪造随机 ID
    assert.throws(() => run.propose({ path: 'core', content: 'x', summary: 's', readRef: 'bmr_forged-random-id' }), { code: 'MEMORY_READ_REF_INVALID' })
    // 跨 Bot
    const otherBotRun = createMemoryService(db, { role: 'run', actorId: 'run-1', botId: 'botB' })
    assert.throws(() => otherBotRun.propose({ path: 'core', content: 'x', summary: 's', readRef: ref }), (e) => e.code === 'MEMORY_READ_REF_INVALID' && e.details.field === 'botId')
    // 跨路径
    assert.throws(() => run.propose({ path: 'notes/other', content: 'x', summary: 's', readRef: ref }), (e) => e.code === 'MEMORY_READ_REF_INVALID' && e.details.field === 'path')
    // 跨角色：main 的回执不能被 run 使用
    const mainRef = main.read('core').readRef
    assert.throws(() => run.propose({ path: 'core', content: 'x', summary: 's', readRef: mainRef }), (e) => e.code === 'MEMORY_READ_REF_INVALID' && e.details.field === 'role')
    // 跨会话：另一个 run 的回执
    const run2 = createMemoryService(db, { role: 'run', actorId: 'run-2', botId: 'botA' })
    assert.throws(() => run2.propose({ path: 'core', content: 'x', summary: 's', readRef: ref }), (e) => e.code === 'MEMORY_READ_REF_INVALID' && e.details.field === 'sessionId')
    // TTL：过期后拒绝并要求重读
    const shortSvc = createMemoryService(db, { role: 'run', actorId: 'run-ttl', botId: 'botA' }, { readRefTtlMs: 1000 })
    const refTtl = shortSvc.read('core').readRef
    assert.equal(validateReadRef(db, refTtl, { botId: 'botA', path: 'core', sessionId: 'run-ttl' }, { now: T0 + 500 }).ok, true)
    const expired = validateReadRef(db, refTtl, { botId: 'botA', path: 'core', sessionId: 'run-ttl' }, { now: T0 + 2000 })
    assert.equal(expired.ok, false)
    assert.equal(expired.code, 'MEMORY_READ_REF_EXPIRED')
    assert.throws(() => shortSvc.propose({ path: 'core', content: '候选', summary: 's', readRef: refTtl, now: T0 + 2000 }), { code: 'MEMORY_READ_REF_EXPIRED' })
    // 截断正文不签发 readRef
    human.write({ path: 'notes/big', content: cjk(500), summary: '大条目' })
    const truncated = run.read('notes/big', undefined, { maxOutputChars: 400 })
    assert.equal(truncated.truncated, true)
    assert.equal(truncated.complete, false)
    assert.equal(truncated.readRef, undefined)
    assert.ok(!truncated.content.includes(cjk(500)))
    // 搜索摘要同样不签发 readRef
    const hits = run.search('大条目')
    assert.ok(hits.length >= 0)
    for (const hit of hits) assert.equal(hit.readRef, undefined)
  } finally { fx.cleanup() }
})

// ---------------------------------------------------------------------------
// M2 归档与换人：归档后旧提案 invalidated 不复活；A 的慢请求不覆盖 B；任命前后可读自己；QA 可读可提
// ---------------------------------------------------------------------------

test('M2 归档与恢复：归档使旧提案 invalidated、旧回执失效；显式取消归档/恢复不复活旧提案；entryRevision 单调递增', () => {
  const fx = newDb()
  try {
    const { db, store } = fx
    const { human, run } = services(db)
    const w1 = human.write({ path: 'notes/arch', content: '第一版正文', summary: 'v1' })
    assert.equal(w1.entry.entryRevision, 1)
    const ref1 = run.read('notes/arch').readRef
    const p1 = run.propose({ path: 'notes/arch', content: '候选内容', summary: '候选', readRef: ref1 }).proposal
    assert.equal(p1.status, 'pending')

    const archived = human.archive({ path: 'notes/arch', reason: '过时' })
    assert.ok(archived.entry.archivedAt)
    assert.equal(archived.entry.entryRevision, 2)
    assert.deepEqual(archived.invalidatedProposalIds, [p1.id])
    const pRow = db.db.prepare('SELECT * FROM bot_memory_proposals WHERE id=?').get(p1.id)
    assert.equal(pRow.status, 'invalidated')
    assert.equal(pRow.invalidated_reason, 'entry-archived')
    assert.ok(pRow.invalidated_at)
    // 历史版本全部保留且仍可按需查阅
    assert.equal(human.read('notes/arch', 1).content, '第一版正文')
    assert.equal(human.read('notes/arch', 1).archiveAccess, undefined)
    assert.ok(store.listVersions('botA', 'notes/arch').length === 1)
    // 接受旧提案：MEMORY_VERSION_CONFLICT（archived），不复活、不写新版本
    let err
    try { human.decide({ id: p1.id, decision: 'accept' }) } catch (e) { err = e }
    assert.equal(err && err.code, 'MEMORY_VERSION_CONFLICT')
    assert.equal(err.details.archived, true)
    assert.equal(store.listVersions('botA', 'notes/arch').length, 1)
    assert.ok(store.getEntry('botA', 'notes/arch').archivedAt, '条目必须仍然归档')
    // 归档后读取：标明 archived，回执 kind=archived 不能作提案基准
    const readArchived = run.read('notes/arch')
    assert.equal(readArchived.archived, true)
    assert.equal(readArchived.readRefKind, 'archived')
    assert.throws(() => run.propose({ path: 'notes/arch', content: '新建同名', summary: 's', readRef: readArchived.readRef }), { code: 'MEMORY_ENTRY_ARCHIVED' })
    // 归档旧回执已失效
    assert.equal(validateReadRef(db, ref1, { botId: 'botA', path: 'notes/arch', sessionId: 'run-1', role: 'run' }).reason, 'entry-archived')

    // 显式取消归档：只清归档标记，修订号继续递增；旧提案仍 invalidated 不复活
    const un = human.unarchive({ path: 'notes/arch' })
    assert.equal(un.changed, true)
    assert.equal(un.entry.archivedAt, undefined)
    assert.equal(un.entry.entryRevision, 3)
    assert.equal(store.getEntry('botA', 'notes/arch').archivedAt, undefined)
    assert.equal(run.search('第一版正文').length >= 0, true)
    assert.throws(() => human.decide({ id: p1.id, decision: 'accept' }), { code: 'MEMORY_VERSION_CONFLICT' })
    assert.equal(db.db.prepare('SELECT status FROM bot_memory_proposals WHERE id=?').get(p1.id).status, 'invalidated')
    assert.equal(store.listVersions('botA', 'notes/arch').length, 1)

    // 重新完整读取 → 新回执，才能重新提案并被接受
    const ref2 = run.read('notes/arch').readRef
    assert.notEqual(ref2, ref1)
    const p2 = run.propose({ path: 'notes/arch', content: '重新读取后的候选', summary: '重提', readRef: ref2 }).proposal
    assert.notEqual(p2.id, p1.id)
    const accepted = human.decide({ id: p2.id, decision: 'accept' })
    assert.equal(accepted.writeResult.version.version, 2)
    assert.equal(accepted.writeResult.entry.entryRevision, 4)

    // 复核（同正文）也生成新版本并递增修订号；恢复旧版同样递增
    const reviewed = human.review({ path: 'notes/arch', state: 'verified', reviewedBy: 'human:alice', summary: '人工复核' })
    assert.equal(reviewed.version.version, 3)
    assert.equal(reviewed.version.content, '重新读取后的候选')
    assert.equal(reviewed.entry.entryRevision, 5)
    const restored = human.restore({ path: 'notes/arch', version: 2, summary: '恢复候选版' })
    assert.equal(restored.version.version, 4)
    assert.ok(restored.entry.entryRevision > reviewed.entry.entryRevision)

    // 新建路径必须明确不存在：absent 回执在目标出现后接受冲突（已归档也不能当新建）
    const absent = run.read('notes/brand-new')
    assert.equal(absent.exists, false)
    assert.equal(absent.readRefKind, 'absent')
    const pNew = run.propose({ path: 'notes/brand-new', content: '新条目', summary: '新建', readRef: absent.readRef }).proposal
    human.write({ path: 'notes/brand-new', content: '人工抢先创建', summary: '人工创建' })
    assert.throws(() => human.decide({ id: pNew.id, decision: 'accept' }), (e) => e.code === 'MEMORY_VERSION_CONFLICT' && e.details.reason === 'entry-created')
    assert.equal(human.read('notes/brand-new').content, '人工抢先创建')
  } finally { fx.cleanup() }
})

test('M2 换人/换编辑器：A 的旧回执/慢请求不能写入 B 或新编辑器；Bot 任命 PM 前后都能读自己；旧回执随任职失效', () => {
  const fx = newDb()
  try {
    const { db } = fx
    ensureDefaultPmBot(db) // pm:proj 初始在任 generation 1
    upsertProjectBot(db, { id: 'botA', displayName: 'A', status: 'active' })
    upsertProjectBot(db, { id: 'botB', displayName: 'B', status: 'active' })
    const sA1 = storeApi.createSession(db, { kind: 'bot', name: '主会话-A1', role: 'bot-main', dshSessionId: 'dsh-main-A1', context: { botId: 'botA', botRole: 'main' } })
    const sB = storeApi.createSession(db, { kind: 'bot', name: '主会话-B', role: 'bot-main', dshSessionId: 'dsh-main-B', context: { botId: 'botB', botRole: 'main' } })
    recordBotMainBinding(db, { botId: 'botA', sessionId: sA1.id, dshSessionId: 'dsh-main-A1' })
    recordBotMainBinding(db, { botId: 'botB', sessionId: sB.id, dshSessionId: 'dsh-main-B' })
    const human = createMemoryService(db, { role: 'human', actorId: 'panel', sessionId: 'panel', botId: 'botB' })
    human.write({ path: 'notes/profile', content: 'B 的原文 v1', summary: 'B v1' })

    const mainB = createMemoryService(db, { role: 'main', actorId: 'dsh-main-B', sessionId: 'dsh-main-B', botId: 'botB' })
    const refBefore = mainB.read('notes/profile').readRef
    assert.ok(refBefore, '任命前 Bot 能读自己的记忆并拿到回执')
    // 任命 B 为 PM（generation 2）
    const appointed = appointPmBot(db, { botId: 'botB', appointedBy: 'user' })
    assert.equal(appointed.changed, true)
    assert.equal(appointed.appointment.generation, 2)
    // 任命后 B 仍可完整读自己并拿到新任职代次下的新回执
    const readAfter = mainB.read('notes/profile')
    assert.equal(readAfter.content, 'B 的原文 v1')
    assert.notEqual(readAfter.readRef, refBefore)
    assert.equal(getReadRef(db, readAfter.readRef).appointmentGeneration, 2)
    assert.equal(getReadRef(db, refBefore).appointmentGeneration, 0, '任命前不是 PM，代次为 0')
    // 任命前签发的回执失效（任职代次变化）→ 用它提案被拒；新回执可以
    assert.equal(validateReadRef(db, refBefore, { botId: 'botB', path: 'notes/profile', sessionId: 'dsh-main-B', role: 'main' }).reason, 'appointment-changed')
    assert.throws(() => mainB.propose({ path: 'notes/profile', content: '旧任职代次候选', summary: 's', readRef: refBefore }), (e) => e.code === 'MEMORY_READ_REF_INVALID' && e.details.reason === 'appointment-changed')
    const okProp = mainB.propose({ path: 'notes/profile', content: '新任职代次候选', summary: 's', readRef: readAfter.readRef })
    assert.equal(okProp.proposal.status, 'pending')
    assert.equal(okProp.proposal.requiresHuman, false)

    // 换编辑器：A 的主绑定从 A1 重建到 A2；A1 的旧回执不能继续提交/覆盖
    human.write({ path: 'notes/editor', content: '用户原始正文', summary: 'v1' })
    const sA2 = storeApi.createSession(db, { kind: 'bot', name: '主会话-A2', role: 'bot-main', dshSessionId: 'dsh-main-A2', context: { botId: 'botA', botRole: 'main' } })
    const mainA1 = createMemoryService(db, { role: 'main', actorId: 'dsh-main-A1', sessionId: 'dsh-main-A1', botId: 'botA' })
    const refA1 = mainA1.read('notes/editor').readRef
    recordBotMainBinding(db, { botId: 'botA', sessionId: sA2.id, dshSessionId: 'dsh-main-A2', rebuildExisting: true })
    assert.throws(() => mainA1.propose({ path: 'notes/editor', content: 'A1 慢请求候选', summary: 's', readRef: refA1 }), (e) => e.code === 'MEMORY_READ_REF_INVALID' && e.details.reason === 'main-binding-changed')
    // A 的回执也不能被 B 使用
    assert.throws(() => mainB.propose({ path: 'notes/editor', content: 'B 冒用 A 回执', summary: 's', readRef: refA1 }), (e) => e.code === 'MEMORY_READ_REF_INVALID' && e.details.field === 'botId')
    // 旧 PM（pm:proj）的缓冲不再在任：成员解析不再给 PM 角色
    storeApi.updateSession(db, { id: sA1.id, context: { botId: 'botA', botRole: 'main' } })
    assert.equal(human.read('notes/editor').content, '用户原始正文')
  } finally { fx.cleanup() }
})

test('M2 角色解析一致：QA/执行会话可读可提案（必须带 readRef），主会话接受低风险，未知类别 fail-closed 入人审', async () => {
  const fx = newDb()
  try {
    const { db } = fx
    ensureDefaultPmBot(db)
    upsertProjectBot(db, { id: 'botA', displayName: 'A', status: 'active' })
    const mainRow = storeApi.createSession(db, { kind: 'bot', name: '主会话-A', role: 'bot-main', dshSessionId: 'dsh-main-A', context: { botId: 'botA', botRole: 'main' } })
    recordBotMainBinding(db, { botId: 'botA', sessionId: mainRow.id, dshSessionId: 'dsh-main-A' })
    const qaRow = storeApi.createSession(db, { kind: 'qa', name: '验收-A', role: '测试', dshSessionId: 'dsh-qa-A', context: { botId: 'botA' } })
    const human = createMemoryService(db, { role: 'human', actorId: 'panel', sessionId: 'panel', botId: 'botA' })
    human.write({ path: 'notes/lesson', content: '经验原文 v1', summary: 'v1' })

    // 工具路径：QA actor（resolveSessionMember → botId=botA, sessionRole=run）
    const qaActor = { kind: 'qa', db, root: fx.root, session: storeApi.getSession(db, qaRow.id), dshSessionId: 'dsh-qa-A', botId: 'botA', botSessionRole: 'run' }
    const readResult = await memoryRead.execute({ path: 'notes/lesson' }, null, qaActor, {})
    assert.ok(readResult.readRef, 'QA 通过 memory_read 可读并拿到 readRef')
    assert.equal(getReadRef(db, readResult.readRef).role, 'run')
    assert.equal(getReadRef(db, readResult.readRef).sessionId, 'dsh-qa-A')
    // QA 不带 readRef 提案：工具层拒绝（fail-closed）
    await assert.rejects(() => memoryPropose.execute({ path: 'notes/lesson', content: '无依据', summary: 's' }, null, qaActor, {}), { code: 'MEMORY_READ_REF_REQUIRED' })
    // QA 带 readRef 提案成功
    const propResult = await memoryPropose.execute({ path: 'notes/lesson', content: 'QA 提炼的可复用经验', summary: '经验提炼', readRef: readResult.readRef, category: 'experience' }, null, qaActor, {})
    assert.equal(propResult.proposal.status, 'pending')
    assert.equal(propResult.proposal.readRef, readResult.readRef)
    assert.equal(propResult.proposal.runSessionId, 'dsh-qa-A')
    // QA 自己不能裁决
    assert.throws(() => createMemoryService(db, { role: 'run', actorId: 'dsh-qa-A', sessionId: 'dsh-qa-A', botId: 'botA' }).decide({ id: propResult.proposal.id, decision: 'accept' }), { code: 'PERMISSION_DENIED' })
    // 主会话接受低风险经验
    const mainSvc = createMemoryService(db, { role: 'main', actorId: 'dsh-main-A', sessionId: 'dsh-main-A', botId: 'botA' })
    const accepted = mainSvc.decide({ id: propResult.proposal.id, decision: 'accept' })
    assert.equal(accepted.proposal.status, 'accepted')
    assert.equal(human.read('notes/lesson').content, 'QA 提炼的可复用经验')

    // 未知类别：入 pending 待人审，主会话不能接受；人可接受
    const ref2 = (await memoryRead.execute({ path: 'notes/lesson' }, null, qaActor, {})).readRef
    const unknownProp = await memoryPropose.execute({ path: 'notes/lesson', content: '未知类别的候选', summary: '未知', readRef: ref2, category: 'quantum-policy' }, null, qaActor, {})
    assert.equal(unknownProp.proposal.status, 'pending')
    assert.equal(unknownProp.proposal.risk.known, false)
    assert.equal(unknownProp.proposal.requiresHuman, true)
    assert.throws(() => mainSvc.decide({ id: unknownProp.proposal.id, decision: 'accept' }), { code: 'PERMISSION_DENIED' })
    assert.equal(db.db.prepare('SELECT status FROM bot_memory_proposals WHERE id=?').get(unknownProp.proposal.id).status, 'pending')
    const humanAccepted = human.decide({ id: unknownProp.proposal.id, decision: 'accept' })
    assert.equal(humanAccepted.proposal.status, 'accepted')

    // 停用/撤权后成员解析立即失效（工具/提示不再当作有效 Bot）
    upsertProjectBot(db, { id: 'botA', displayName: 'A', status: 'disabled' })
    await assert.rejects(() => memoryRead.execute({ path: 'notes/lesson' }, null, qaActor, {}), { code: 'PERMISSION_DENIED' })
  } finally { fx.cleanup() }
})

test('M2 任职解析：普通无切片会话不注入 PM 交接；只有 PM 任职拿到 PM 上下文', () => {
  const fx = newDb()
  try {
    const { db } = fx
    ensureDefaultPmBot(db)
    const pmCompiled = compileContext(db, { roleKind: 'pm', includeL1: true, includeL2: true })
    assert.match(pmCompiled.parts.l2, /PM 交接|在办切片/)
    const taskCompiled = compileContext(db, { roleKind: 'task', role: '码农', includeL1: true, includeL2: true })
    assert.ok(!/PM 交接/.test(taskCompiled.parts.l2), '普通无切片任务会话不得注入 PM 交接')
    assert.ok(!/在办切片/.test(taskCompiled.parts.l2))
    const qaCompiled = compileContext(db, { roleKind: 'qa', includeL1: true, includeL2: true })
    assert.ok(!/PM 交接/.test(qaCompiled.parts.l2))
  } finally { fx.cleanup() }
})

// ---------------------------------------------------------------------------
// M3 更新与预算：v7→v8 仅复核信息也刷新；通知不重复；失效正文退出；预算
// ---------------------------------------------------------------------------

test('M3 同正文 v7→v8 仅改复核信息：元数据刷新为 v8、标注复核人与来源、通知只提示一次（含无压缩事件路径）', () => {
  const fx = newDb()
  try {
    const { db, store } = fx
    appendEvidence(db, { id: 'ev-review', type: 'test', sourceSystem: 'ci', commitSha: 'sha-review', deliveryUnitId: 'du-1' })
    const { human } = services(db)
    for (let i = 1; i <= 7; i += 1) human.write({ path: 'core', content: '核心正文保持不变', summary: '写 v' + i })
    let entry = store.getEntry('botA', 'core')
    assert.equal(entry.currentVersion, 7)
    const rev7 = entry.entryRevision
    const first = ensureSnapshot(db, store, { dshSessionId: 'dsh-m3', botId: 'botA', sessionRole: 'main' })
    assert.equal(first.coreVersion, 7)
    assert.match(first.renderedText, /推断（inferred，未复核）/)
    assert.ok(!first.renderedText.includes('复核人'))

    // v7→v8：正文不变，仅复核信息（verified + 复核人 + 来源）
    const reviewed = human.review({ path: 'core', state: 'verified', reviewedBy: 'human:alice', reviewedAt: '2026-12-20T01:00:00.000Z', summary: '人工复核，仅元数据变化', sources: [{ kind: 'evidence', id: 'ev-review' }] })
    assert.equal(reviewed.version.version, 8)
    assert.equal(reviewed.version.contentHash, store.readVersion('botA', 'core', 7).contentHash, '正文指纹不变')
    assert.equal(reviewed.entry.entryRevision, rev7 + 1)
    // 会话快照仍冻结在 v7（旧快照保留）
    assert.equal(getSnapshot(db, 'dsh-m3').coreVersion, 7)

    // 压缩事件缺失：下一受控边界（changeNotice）仍能发现“正文没变、元数据变了”
    const n1 = changeNotice(db, store, 'dsh-m3')
    assert.ok(n1 && n1.changes.length === 1)
    assert.equal(n1.changes[0].path, 'core')
    assert.equal(n1.changes[0].fromVersion, 7)
    assert.equal(n1.changes[0].toVersion, 8)
    assert.ok(n1.changes[0].reasons.includes('version-changed'))
    assert.ok(n1.changes[0].reasons.includes('review-state-changed') || n1.changes[0].reasons.includes('review-metadata-changed'))
    assert.ok(!JSON.stringify(n1).includes('核心正文保持不变'), '通知不含正文')
    assert.equal(changeNotice(db, store, 'dsh-m3'), undefined, '同一变化不重复通知')

    // 压缩边界刷新：元数据为 v8，渲染包含复核人与来源
    const refreshed = refreshSnapshot(db, store, { dshSessionId: 'dsh-m3' })
    assert.equal(refreshed.refreshed, true)
    assert.equal(refreshed.coreVersion, 8)
    assert.match(refreshed.renderedText, /已复核（verified）/)
    assert.match(refreshed.renderedText, /v8/)
    assert.match(refreshed.renderedText, /复核人：human:alice/)
    assert.match(refreshed.renderedText, /来源：evidence:ev-review/)
    assert.equal(refreshSnapshot(db, store, { dshSessionId: 'dsh-m3' }).refreshed, false)
    assert.equal(changeNotice(db, store, 'dsh-m3'), undefined, '刷新后不重复通知已提示过的变化')

    // 仅 v8→v9 变化、未收到压缩事件：先刷新（有变化）但尚未通知 → pending 留住，下一受控边界仍提示一次
    human.review({ path: 'core', state: 'verified', reviewedBy: 'human:bob', summary: '换复核人' })
    const r2 = refreshSnapshot(db, store, { dshSessionId: 'dsh-m3' })
    assert.equal(r2.refreshed, true)
    assert.equal(r2.coreVersion, 9)
    assert.match(r2.renderedText, /复核人：human:bob/)
    const n2 = changeNotice(db, store, 'dsh-m3')
    assert.ok(n2 && n2.changes.length === 1)
    assert.equal(n2.changes[0].fromVersion, 8)
    assert.equal(n2.changes[0].toVersion, 9)
    assert.equal(changeNotice(db, store, 'dsh-m3'), undefined)

    // 正文变化、没有压缩事件：changeNotice 仍提示（下一受控边界），且只一次
    human.write({ path: 'core', content: '新的正文 v10', summary: '正文更新' })
    const n3 = changeNotice(db, store, 'dsh-m3')
    assert.ok(n3 && n3.changes[0].reasons.includes('content-changed'))
    assert.equal(n3.changes[0].fromVersion, 9)
    assert.equal(n3.changes[0].toVersion, 10)
    assert.equal(changeNotice(db, store, 'dsh-m3'), undefined)
  } finally { fx.cleanup() }
})

test('M3 过期/失效内容退出新快照：stale/disputed 与撤销来源不再常驻；新快照只含有效条目；旧快照保留', () => {
  const fx = newDb()
  try {
    const { db, store } = fx
    appendEvidence(db, { id: 'ev-live', type: 'test', sourceSystem: 'ci', commitSha: 'sha-1', deliveryUnitId: 'du-1' })
    const { human } = services(db)
    human.write({ path: 'soul', content: 'SOUL-VALID-BODY', summary: 'soul' })
    human.write({ path: 'core', content: 'CORE-DEPENDS-ON-EV', summary: 'core', sources: [{ kind: 'evidence', id: 'ev-live' }] })
    const s1 = ensureSnapshot(db, store, { dshSessionId: 'dsh-m3-expire', botId: 'botA' })
    assert.ok(s1.renderedText.includes('SOUL-VALID-BODY'))
    assert.ok(s1.renderedText.includes('CORE-DEPENDS-ON-EV'))

    // 来源撤销：A 的新快照/检索立即一致地排除 core；soul 保留
    db.db.prepare('UPDATE evidence SET result_summary=? WHERE id=? AND project_id=?').run(JSON.stringify({ validity: 'revoked' }), 'ev-live', db.projectId)
    const s2 = ensureSnapshot(db, store, { dshSessionId: 'dsh-m3-new', botId: 'botA' })
    assert.ok(s2.renderedText.includes('SOUL-VALID-BODY'))
    assert.ok(!s2.renderedText.includes('CORE-DEPENDS-ON-EV'))
    assert.equal(s2.coreVersion, null)
    assert.ok(s2.manifest.excluded.some((item) => item.path === 'core' && item.reason === 'source-invalid'))
    // 新检索排除，主动读取仍可看正文并显示失效原因
    assert.equal(searchMemory(db, 'botA', 'CORE-DEPENDS-ON-EV').length, 0)
    assert.equal(searchMemory(db, 'botA', 'SOUL-VALID-BODY').length, 1)
    const activeRead = services(db).run.read('core')
    assert.equal(activeRead.content, 'CORE-DEPENDS-ON-EV')
    assert.equal(activeRead.validity, 'stale-source')
    assert.equal(activeRead.sourceIssues[0].reason, 'revoked')
    // 旧快照保留原字节（冷恢复一致）
    assert.ok(getSnapshot(db, 'dsh-m3-expire').renderedText.includes('CORE-DEPENDS-ON-EV'))
    // 刷新旧快照 → core 退出，通知说明原因不含旧正文
    const refreshed = refreshSnapshot(db, store, { dshSessionId: 'dsh-m3-expire' })
    assert.equal(refreshed.refreshed, true)
    assert.ok(!refreshed.renderedText.includes('CORE-DEPENDS-ON-EV'))
    const notice = changeNotice(db, store, 'dsh-m3-expire')
    assert.ok(notice)
    const coreChange = notice.changes.find((c) => c.path === 'core')
    assert.equal(coreChange.excluded, true)
    assert.equal(coreChange.excludedReason, 'source-invalid')
    assert.ok(!JSON.stringify(notice).includes('CORE-DEPENDS-ON-EV'))

    // disputed/stale 状态退出常驻与检索
    human.review({ path: 'soul', state: 'disputed', statusReason: '与正式决策冲突' })
    const s3 = ensureSnapshot(db, store, { dshSessionId: 'dsh-m3-disputed', botId: 'botA' })
    assert.ok(!s3.renderedText.includes('SOUL-VALID-BODY'))
    assert.equal(s3.soulVersion, null)
    assert.equal(searchMemory(db, 'botA', 'SOUL-VALID-BODY').length, 0)
    const disputedRead = services(db).run.read('soul')
    assert.equal(disputedRead.state, 'disputed')
    assert.equal(disputedRead.statusReason, '与正式决策冲突')
  } finally { fx.cleanup() }
})

// ---------------------------------------------------------------------------
// M4 事实变更：来源撤销后 A 快照/检索/审批一致；B（另一项目同 ID Bot）不变
// ---------------------------------------------------------------------------

test('M4 事实变更：A 撤销依据后其快照/检索/审批一致拒绝；另一项目同名 Bot 内容不变', () => {
  const fx = newDb('proj-A')
  const bx = newDb('proj-B')
  try {
    const A = services(fx.db)
    appendEvidence(fx.db, { id: 'ev-fact', type: 'test', sourceSystem: 'ci', commitSha: 'sha-fact', deliveryUnitId: 'du-1' })
    appendEvidence(bx.db, { id: 'ev-fact', type: 'test', sourceSystem: 'ci', commitSha: 'sha-fact', deliveryUnitId: 'du-1' })
    A.human.write({ path: 'core', content: 'FACT-A 依赖依据的内容', summary: 'A', sources: [{ kind: 'evidence', id: 'ev-fact' }] })
    A.human.write({ path: 'soul', content: 'SOUL-A 保留', summary: 'A soul' })
    const B = services(bx.db, 'botA')
    B.human.write({ path: 'core', content: 'FACT-A 依赖依据的内容', summary: 'B', sources: [{ kind: 'evidence', id: 'ev-fact' }] })
    B.human.write({ path: 'soul', content: 'SOUL-A 保留', summary: 'B soul' })
    // B 项目里的同名 Bot ID 完全不受 A 影响
    const aRefForProposal = A.run.read('core').readRef
    const aProposal = A.run.propose({ path: 'core', content: 'A 的候选', summary: 's', readRef: aRefForProposal, sources: [{ kind: 'evidence', id: 'ev-fact' }] }).proposal
    assert.equal(aProposal.status, 'pending')

    // A 撤销依据
    fx.db.db.prepare('UPDATE evidence SET result_summary=? WHERE id=? AND project_id=?').run(JSON.stringify({ revoked: true }), 'ev-fact', 'proj-A')
    // A：新快照排除、检索排除
    const aSnap = ensureSnapshot(fx.db, fx.store, { dshSessionId: 'dsh-a-after', botId: 'botA' })
    assert.ok(!aSnap.renderedText.includes('FACT-A 依赖依据的内容'))
    assert.ok(aSnap.renderedText.includes('SOUL-A 保留'))
    assert.equal(searchMemory(fx.db, 'botA', 'FACT-A').length, 0)
    // A：审批结果一致拒绝（来源失效 → invalidated，不写入）
    let err
    try { A.human.decide({ id: aProposal.id, decision: 'accept' }) } catch (e) { err = e }
    assert.equal(err && err.code, 'MEMORY_SOURCE_INVALID')
    assert.equal(err.details.proposalId, aProposal.id)
    assert.ok(Array.isArray(err.details.issues) && err.details.issues.some((it) => it.reason === 'revoked'))
    assert.equal(fx.db.db.prepare('SELECT status FROM bot_memory_proposals WHERE id=?').get(aProposal.id).status, 'invalidated')
    assert.equal(fx.store.listVersions('botA', 'core').length, 1, '来源失效的提案不得写入新版本')
    // 历史与主动查阅仍可见
    assert.equal(A.human.read('core').content, 'FACT-A 依赖依据的内容')

    // B（另一项目、同 botId）快照/检索/内容不变
    const bSnap = ensureSnapshot(bx.db, bx.store, { dshSessionId: 'dsh-b-after', botId: 'botA' })
    assert.ok(bSnap.renderedText.includes('FACT-A 依赖依据的内容'))
    assert.equal(searchMemory(bx.db, 'botA', 'FACT-A').length, 1)
    assert.equal(B.human.read('core').content, 'FACT-A 依赖依据的内容')
    assert.equal(B.human.read('core').sourceIssues.length, 0)
    assert.equal(bx.store.listVersions('botA', 'core').length, 1)
  } finally { fx.cleanup(); bx.cleanup() }
})

test('M4 来源固定版本：提案后文档出新版 → 接受按来源变化拒绝（MEMORY_SOURCE_INVALID），不写入', () => {
  const fx = newDb()
  try {
    const { db, store } = fx
    const at = '2026-12-20T00:00:00.000Z'
    db.db.prepare('INSERT INTO documents(id, project_id, type, logical_key, title, status, current_version, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('doc-src', db.projectId, 'spec', 'spec/src', '规范', 'approved', 1, at, at)
    db.db.prepare('INSERT INTO doc_versions(id, document_id, version, content, content_hash, frozen, created_at) VALUES (?,?,?,?,?,?,?)')
      .run('dv1', 'doc-src', 1, '规范 v1 正文', 'hash-v1', 1, at)
    const { human, run } = services(db)
    human.write({ path: 'notes/spec', content: '旧经验', summary: 'v1' })
    const ref = run.read('notes/spec').readRef
    const p = run.propose({ path: 'notes/spec', content: '依据规范 v1 的经验', summary: 's', readRef: ref, sources: [{ kind: 'doc', id: 'doc-src' }] }).proposal
    assert.deepEqual(p.sourceBindings[0].state, { docId: 'doc-src', version: 1, contentHash: 'hash-v1', status: 'approved' })
    // 文档出新版
    db.db.prepare('UPDATE documents SET current_version=2, updated_at=? WHERE id=?').run('2026-12-20T00:05:00.000Z', 'doc-src')
    db.db.prepare('INSERT INTO doc_versions(id, document_id, version, content, content_hash, frozen, created_at) VALUES (?,?,?,?,?,?,?)')
      .run('dv2', 'doc-src', 2, '规范 v2 正文', 'hash-v2', 0, '2026-12-20T00:05:00.000Z')
    let err
    try { human.decide({ id: p.id, decision: 'accept' }) } catch (e) { err = e }
    assert.equal(err && err.code, 'MEMORY_SOURCE_INVALID')
    assert.ok(err.details.issues.some((it) => it.kind === 'doc' && it.reason === 'changed'))
    assert.equal(human.read('notes/spec').content, '旧经验')
    assert.equal(store.listVersions('botA', 'notes/spec').length, 1)
  } finally { fx.cleanup() }
})

// ---------------------------------------------------------------------------
// 预算（heat budget）：实际文本/诊断共用、估算 vs 未知、硬约束放不下暂停、~8000 中文按 token 约束
// ---------------------------------------------------------------------------

test('预算：8,000 字符英文≈2000 token 不截断；近 8000 中文字符≈8000 token 被实际估算压回记忆子预算', () => {
  const latin = 'a'.repeat(8000)
  assert.equal(estimateTokens(latin), 2000)
  const planLatin = capBotMemoryText(latin, 2000)
  assert.equal(planLatin.truncated, false, '不足 2000 token 的英文长文不应按字符数误截')
  assert.equal(planLatin.text.length, 8000)
  assert.equal(planLatin.diagnostics.usage.botMemory.tokens, 2000)
  assert.equal(planLatin.diagnostics.usage.botMemory.source, 'estimate')
  assert.equal(planLatin.diagnostics.usage.botMemory.estimated, true)

  const cjkText = cjk(7900)
  assert.equal(estimateTokens(cjkText), 7900)
  const planCjk = capBotMemoryText(cjkText, 2000)
  assert.equal(planCjk.truncated, true)
  assert.ok(planCjk.tokens <= 2000 && planCjk.tokens >= 1998, '实际 token 应被压回 2000 以内：' + planCjk.tokens)
  assert.ok(planCjk.text.length < 2100, '不能把 7900 中文字符原样塞进 2000 token 子预算')
  assert.equal(planCjk.diagnostics.usage.botMemory.tokens, planCjk.tokens)
  assert.equal(planCjk.diagnostics.usage.botMemory.budget, 2000)
})

test('预算：实际文本与诊断共用；缺宿主统计是 unknown(null) 不是 0；可用宿主统计时标 host', () => {
  const blocks = { l0: '项目 L0', botMemory: cjk(120), l1: cjk(50), l2: cjk(80) }
  const d = diagnose(blocks)
  assert.equal(d.usage.l0.tokens, estimateTokens('项目 L0'))
  assert.equal(d.usage.botMemory.tokens, 120)
  assert.equal(d.usage.botMemory.source, 'estimate')
  // 未提供的块：unknown，不是 0
  for (const key of ['systemPolicy', 'taskBrief', 'toolHistory']) {
    assert.equal(d.usage[key].tokens, null, key + ' 缺统计不能是 0')
    assert.equal(d.usage[key].known, false)
    assert.equal(d.usage[key].source, 'unknown')
    assert.ok(d.unknown.includes(key))
  }
  assert.equal(d.total, estimateTokens('项目 L0') + 120 + 50 + 80)
  assert.equal(d.partial, true)
  // 宿主给了真实统计：用宿主值并标 host；total 仍只累加已知
  const withHost = diagnose(blocks, {}, { hostUsage: { toolHistory: { tokens: 321, source: 'host-meter' }, taskBrief: 12 } })
  assert.equal(withHost.usage.toolHistory.tokens, 321)
  assert.equal(withHost.usage.toolHistory.source, 'host')
  assert.equal(withHost.usage.toolHistory.hostSource, 'host-meter')
  assert.equal(withHost.usage.taskBrief.tokens, 12)
  assert.equal(withHost.partial, true)
  assert.equal(withHost.total, d.total + 321 + 12)

  const plan = planPromptBudget(blocks, { botMemory: 2000 }, { hardConstraints: ['项目 L0', cjk(120)] })
  assert.equal(plan.paused, false)
  // 最终实际文本就是诊断统计的那份文本
  assert.equal(plan.diagnostics.actualTexts.botMemory, plan.blocks.botMemory)
  assert.equal(plan.diagnostics.usage.botMemory.tokens, estimateTokens(plan.blocks.botMemory))
  assert.ok(plan.text.includes(plan.blocks.botMemory))
  assert.equal(plan.diagnostics.usage.toolHistory.tokens, null)
})

test('预算：硬约束放不下 → 暂停并请求缩小范围（不截掉限定语继续）；放得下则放行', () => {
  const hard = '硬约束：禁止自动采纳未经完整读取的旧基准提案。'
  const blocks = { l0: hard + cjk(400), botMemory: cjk(300), l1: cjk(100), l2: cjk(200) }
  // 预算足够：保留完整约束，继续
  const ok = applyBudget(blocks, { hardLimit: 2000 }, { hardConstraints: [{ id: 'no-auto-accept', text: hard }] })
  assert.equal(ok.paused, false)
  assert.equal(ok.action, 'continue')
  assert.ok(ok.blocks.l0.includes(hard))
  // 预算不足：l0 被裁掉限定语 → 暂停，不静默继续
  const plan = applyBudget(blocks, { hardLimit: 25, l0: 20, botMemory: 5 }, { hardConstraints: [{ id: 'no-auto-accept', text: hard }] })
  assert.equal(plan.paused, true)
  assert.equal(plan.pauseReason, 'REQUIRED_CONSTRAINT_OVER_BUDGET')
  assert.equal(plan.action, 'pause-and-request-narrower-scope')
  assert.match(plan.note, /缩小范围/)
  assert.deepEqual(plan.missingConstraints.map((c) => c.id), ['no-auto-accept'])
  assert.equal(plan.diagnostics.paused, true)
  // compileContext 同一口径：必需约束丢出预算 → paused，text 为暂停提示而不是残缺约束
  const fx = newDb()
  try {
    const compiled = compileContext(fx.db, {
      roleKind: 'task', role: '码农', includeL1: true, includeL2: true,
      budget: { l0: 10, l1: 0, l2: 0, hardLimit: 10 },
      hardConstraints: [{ id: 'temp-dir', text: '临时目录：本会话已独立分配' }],
    })
    assert.equal(compiled.paused, true)
    assert.equal(compiled.pauseReason, 'REQUIRED_CONSTRAINT_OVER_BUDGET')
    assert.match(compiled.text, /上下文暂停/)
    assert.ok(compiled.missingConstraints.some((c) => c.id === 'temp-dir'))
    // 正常预算下不暂停
    const normal = compileContext(fx.db, { roleKind: 'task', role: '码农', includeL1: true, includeL2: true, hardConstraints: [{ id: 'temp-dir', text: '临时目录：本会话已独立分配' }] })
    assert.equal(normal.paused, false)
    assert.ok(normal.parts.l0.includes('临时目录：本会话已独立分配'))
    assert.ok(estimateTokens(normal.parts.l0) <= normal.budget.l0 + 10 || normal.degraded)
  } finally { fx.cleanup() }
  // 旧行为保持：预算内不截断、无硬约束不暂停、截断顺序稳定
  assert.deepEqual(TRUNCATION_PRIORITY, ['toolHistory', 'taskBrief', 'l2', 'l1', 'botMemory', 'l0'])
  const noOption = applyBudget({ systemPolicy: cjk(10), botMemory: cjk(10), l0: cjk(10), l1: cjk(10), l2: cjk(10), taskBrief: cjk(10), toolHistory: cjk(10) })
  assert.equal(noOption.truncated.length, 0)
  assert.equal(noOption.paused, false)
})

test('预算：Bot 常驻记忆真实注入按 token 子预算裁剪；只有完整注入的条目才拿到 readRef', () => {
  const fx = newDb()
  const prev = fx.root
  resetActorCache()
  try {
    const { db, root } = fx
    ensureDefaultPmBot(db)
    upsertProjectBot(db, { id: 'heat-bot', displayName: '热预算 Bot', status: 'active' })
    const row = storeApi.createSession(db, { kind: 'bot', name: '热预算主会话', role: 'bot-main', dshSessionId: 'dsh-heat-1', context: { botId: 'heat-bot', botRole: 'main', standingLimits: { soul: 8000, coreMemory: 8000 } } })
    recordBotMainBinding(db, { botId: 'heat-bot', sessionId: row.id, dshSessionId: 'dsh-heat-1' })
    const human = createMemoryService(db, { role: 'human', actorId: 'panel', sessionId: 'panel', botId: 'heat-bot' })
    human.write({ path: 'core', content: cjk(7900), summary: '近 8000 中文字符的常驻经验' })
    const specs = []; const handlers = {}
    const fakeCtx = { systemPrompt: { context: (spec) => { specs.push(spec) } }, on: (evt, fn) => { handlers[evt] = fn }, logger: { warn() {} } }
    const fakeRegistry = { rootForWorkspace: () => ({ root, workspaceId: 'ws-heat' }), open: () => db }
    resetActorCache()
    registerBotMemoryPrompt(fakeCtx, fakeRegistry, null, storeApi)
    const spec = specs.find((s) => s.name === 'workbench:bot-memory')
    const agent = { session: { id: 'dsh-heat-1', header: { cwd: root, agentPreset: 'project-task' } } }
    const text = spec.text({ agent })
    const budget = defaultBudget().botMemory
    assert.ok(text.length > 0)
    assert.ok(text.includes('【Bot 长期记忆 · 本项目】'))
    assert.ok(estimateTokens(text) <= budget, '实际注入的常驻记忆不得超过 botMemory 子预算：' + estimateTokens(text))
    assert.ok(!text.includes(cjk(7900)), '近 8000 中文字符不能整段注入')
    // 被 token 预算截断的条目没有完整进入注入，不能签发 readRef
    const refsForTruncated = db.db.prepare("SELECT * FROM bot_memory_read_refs WHERE project_id=? AND bot_id=? AND channel='injection'").all(db.projectId, 'heat-bot')
    assert.equal(refsForTruncated.length, 0, '被预算截断的正文不得签发 readRef')
    // 快照仍记录了原版本与截断标志
    const snap = getSnapshot(db, 'dsh-heat-1')
    assert.equal(snap.coreVersion, 1)
    assert.equal(snap.manifest.entries.find((e) => e.path === 'core').truncated, false, '字符上限内完整渲染；是 token 子预算裁剪')

    // 小而完整的记忆：完整注入并签发 injection readRef；用它提案可被接受
    const smallFx = newDb('proj-heat-small')
    try {
      const sdb = smallFx.db
      ensureDefaultPmBot(sdb)
      upsertProjectBot(sdb, { id: 'heat-bot', displayName: '热预算 Bot', status: 'active' })
      const row2 = storeApi.createSession(sdb, { kind: 'bot', name: '热预算主会话2', role: 'bot-main', dshSessionId: 'dsh-heat-2', context: { botId: 'heat-bot', botRole: 'main' } })
      recordBotMainBinding(sdb, { botId: 'heat-bot', sessionId: row2.id, dshSessionId: 'dsh-heat-2' })
      const h2 = createMemoryService(sdb, { role: 'human', actorId: 'panel', sessionId: 'panel', botId: 'heat-bot' })
      h2.write({ path: 'soul', content: '你是严谨的支付专家', summary: 'soul' })
      h2.write({ path: 'core', content: '常记资金守恒', summary: 'core' })
      const fakeCtx2 = { systemPrompt: { context: (spec) => specs.push(spec) }, on: () => {}, logger: { warn() {} } }
      const fakeReg2 = { rootForWorkspace: () => ({ root: smallFx.root, workspaceId: 'ws-heat2' }), open: () => sdb }
      specs.length = 0
      resetActorCache()
      registerBotMemoryPrompt(fakeCtx2, fakeReg2, null, storeApi)
      const spec2 = specs.find((s) => s.name === 'workbench:bot-memory')
      const agent2 = { session: { id: 'dsh-heat-2', header: { cwd: smallFx.root, agentPreset: 'project-task' } } }
      const text2 = spec2.text({ agent: agent2 })
      assert.match(text2, /你是严谨的支付专家/)
      assert.match(text2, /常记资金守恒/)
      assert.ok(estimateTokens(text2) <= defaultBudget().botMemory)
      const refs = sdb.db.prepare("SELECT * FROM bot_memory_read_refs WHERE project_id=? AND bot_id=? AND channel='injection' AND invalidated_at IS NULL").all(sdb.projectId, 'heat-bot')
      assert.equal(refs.length, 2, '完整注入的 soul/core 各签发一条 injection readRef')
      const coreRef = refs.find((r) => r.path === 'core')
      assert.equal(coreRef.base_version, 1)
      assert.equal(coreRef.role, 'main')
      assert.equal(coreRef.dsh_session_id, 'dsh-heat-2')
      // 注入回执可被同一主会话直接用于提案与接受
      const mainSvc = createMemoryService(sdb, { role: 'main', actorId: 'dsh-heat-2', sessionId: 'dsh-heat-2', runId: row2.id, botId: 'heat-bot' })
      const prop = mainSvc.propose({ path: 'core', content: '常记资金守恒与退款预留', summary: '补充', readRef: coreRef.id })
      assert.equal(prop.proposal.status, 'pending')
      assert.equal(mainSvc.decide({ id: prop.proposal.id, decision: 'accept' }).proposal.status, 'accepted')
    } finally { smallFx.cleanup() }
  } finally {
    resetActorCache()
    fx.cleanup()
  }
})
