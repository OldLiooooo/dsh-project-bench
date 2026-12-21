// 领域写操作（T1）：slices / tasks / sessions / decisions / evidence / artifacts。
// 约定：
// - 所有领域写操作都在 db.tx(() => { ...; db.appendEvent(...) }) 内完成（同事务 atomic）。
// - 失败抛 Error + error.code（INVALID / NOT_FOUND / DUPLICATE_* / ...），工具层/HTTP 层按 code 映射。
// - 时间线由 db.js 的 timeline / timelineMarkdown 提供，这里 re-export，调用方只依赖 store.js 亦可。
import { fail, requireProjectId, timeline, timelineMarkdown } from './db.js'
import { newId, nowIso, jsonText, parseJson } from './util.js'
import { ROLE_WORDS, READONLY_ROLES } from './project-defaults.js'
import { syncUnifiedRunOnSessionEnd } from './run-lifecycle.js'
import { settleWorkspaceForEndedSession } from '../application/workspace-admission.js'
import { domainError, CODES } from '../domain/errors.js'
import * as decisionDomain from '../domain/decision.js'
import {
  resolveNow, getDecisionPolicy, readDecisionMeta, writeDecisionMeta, makeInitialMeta, enrichDecision,
  resolveNewDecisionDeadline, classifyPendingDecision, makeApprovalRecord, staleError,
} from './decision-policy.js'

export { timeline, timelineMarkdown }

// 角色词表的唯一来源是 project-defaults.ROLE_WORDS（这里 re-export，避免两处各写一份——
// v6 加「调研」时踩到的正是这个：改了一处、另一处还在拦）。
export const SESSION_ROLES = ROLE_WORDS
/** 只读角色：不占切片租约（见 project-defaults.READONLY_ROLES 的取舍说明）。 */
export const SESSION_READONLY_ROLES = READONLY_ROLES
export const PM_SESSION_NAME = '项目办公室'
// qa（v5）：独立验收会话。它不算 task —— 不算 task 就不会去抢租约写作用域，
// 也不会被「同切片同角色只能一个 active」挡在验收这一步之外。
export const SESSION_KINDS = ['pm', 'task', 'qa', 'subagent', 'bot']
export const SLICE_TYPES = ['workitem', 'module']
// 注：'archived' 曾经想加进来，但 schema.js 的 guard_sessions_status_* 触发器是
// `status NOT IN ('active','done','failed','interrupted','ended')`，加新值要改触发器 + 迁移，
// 对已在跑的项目库是不必要的风险（ADR-0005 §4）。所以 PM 轮换用的仍是 'ended'，
// 区分靠事件 payload 的 archived=true 与 context_json.archived。
export const SESSION_END_STATUSES = ['done', 'failed', 'interrupted', 'ended']

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function requiredText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw fail('INVALID', field + ' 必须是非空字符串')
  return value.trim()
}

function optionalText(value) {
  if (value === undefined || value === null) return undefined
  return String(value)
}

function limitOf(value, fallback, max) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.floor(n), max)
}

function asJsonField(value, fallback) {
  return value === undefined || value === null ? fallback : value
}

// ---------------------------------------------------------------------------
// 行映射（供 T2/T4 直接复用字段命名，避免各处手写 snake_case）
// ---------------------------------------------------------------------------

export function mapSlice(row) {
  if (!row) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    type: row.type,
    key: row.key,
    title: row.title,
    parentId: row.parent_id ?? undefined,
    status: row.status,
    /** 写作用域是否已显式声明（未声明时收工只能做「无基线」校验，见 host/scope.js）。 */
    scopeDeclared: Boolean(row.scope_declared),
    ownerRole: row.owner_role ?? undefined,
    ownerSession: row.owner_session ?? undefined,
    currentHandoff: row.current_handoff ?? undefined,
    acceptance: parseJson(row.acceptance_json, {}),
    /** v5：谁是验收者、什么时候、从哪个会话（只有 status='verified' 时有值）。 */
    verifiedBy: row.verified_by ?? undefined,
    verifiedAt: row.verified_at ?? undefined,
    verifiedSession: row.verified_session ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function mapTask(row) {
  if (!row) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    sliceId: row.slice_id,
    title: row.title,
    status: row.status,
    assigneeSession: row.assignee_session ?? undefined,
    acceptance: parseJson(row.acceptance_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function mapSession(row) {
  if (!row) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    kind: row.kind,
    role: row.role ?? undefined,
    sliceId: row.slice_id ?? undefined,
    dshSessionId: row.dsh_session_id ?? undefined,
    parentSessionId: row.parent_session_id ?? undefined,
    provider: row.provider ?? undefined,
    model: row.model ?? undefined,
    reasoningEffort: row.reasoning_effort ?? undefined,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at ?? undefined,
    handoffId: row.handoff_id ?? undefined,
    context: parseJson(row.context_json, {}),
    /** 统一派单的执行键；NULL 表示旧直接启动路径（仍受同切片同角色唯一约束）。 */
    runKey: row.run_key ?? undefined,
    /** 派活第几次（同切片同角色重复派活时区分新旧，重试/对账用）。 */
    attempt: Number(row.attempt === undefined || row.attempt === null ? 1 : row.attempt),
    /** 失败原因（v4）：会话失败必须能回答「为什么」，而不是只留一个 status='failed'。 */
    failureCode: row.failure_code ?? undefined,
    failureDetail: row.failure_detail ?? undefined,
    failureAt: row.failure_at ?? undefined,
    /** 最近一次观测到该会话在干活（v7 心跳）。undefined = 从未观测到。 */
    lastSeenAt: row.last_seen_at ?? undefined,
  }
}

export function mapDecision(row) {
  if (!row) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    sliceId: row.slice_id ?? undefined,
    kind: row.kind,
    title: row.title,
    question: row.question,
    options: parseJson(row.options_json, []),
    recommended: row.recommended ?? undefined,
    consequences: row.consequences ?? undefined,
    /** 人选的选项 value（A/B/C/D 或自定义）；无选项的门禁决策为 undefined。 */
    answer: row.answer ?? undefined,
    status: row.status,
    irreversible: Boolean(row.irreversible),
    deadline: row.deadline ?? undefined,
    /** 超时后默认采用的选项 value（只有非不可逆决策才有意义，见设计 §6.3）。 */
    defaultOption: row.default_option ?? undefined,
    decidedBy: row.decided_by ?? undefined,
    rationale: row.rationale ?? undefined,
    stage: row.stage ?? undefined,
    gate: row.gate ?? undefined,
    createdBy: row.created_by ?? undefined,
    createdAt: row.created_at,
    decidedAt: row.decided_at ?? undefined,
  }
}

export function mapEvidence(row) {
  if (!row) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    sliceId: row.slice_id ?? undefined,
    taskId: row.task_id ?? undefined,
    kind: row.kind,
    uri: row.uri ?? undefined,
    contentHash: row.content_hash ?? undefined,
    command: row.command ?? undefined,
    exitCode: row.exit_code === null || row.exit_code === undefined ? undefined : Number(row.exit_code),
    mergeSha: row.merge_sha ?? undefined,
    source: row.source || undefined,
    headSha: row.head_sha || undefined,
    createdAt: row.created_at,
    resultSummary: row.result_summary,
    createdBy: row.created_by ?? undefined,
    verifiedBy: row.verified_by ?? undefined,
    verifiedAt: row.verified_at ?? undefined,
    createdAt: row.created_at,
  }
}

export function mapArtifact(row) {
  if (!row) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    sliceId: row.slice_id ?? undefined,
    kind: row.kind,
    path: row.path,
    contentHash: row.content_hash ?? undefined,
    bytes: row.bytes === null || row.bytes === undefined ? undefined : Number(row.bytes),
    metadata: parseJson(row.metadata_json, {}),
    createdAt: row.created_at,
  }
}

// ---------------------------------------------------------------------------
// 切片 slices
// ---------------------------------------------------------------------------

export function getSlice(db, sliceId) {
  if (!sliceId) return undefined
  const row = db.db.prepare('SELECT * FROM slices WHERE id = ? AND project_id = ?').get(sliceId, requireProjectId(db))
  return mapSlice(row)
}

function requireSlice(db, sliceId) {
  const slice = getSlice(db, sliceId)
  if (!slice) throw fail('NOT_FOUND', 'slice not found: ' + sliceId)
  return slice
}

export function listSlices(db, options = {}) {
  let sql = 'SELECT * FROM slices WHERE project_id = ?'
  const params = [requireProjectId(db)]
  if (options.status) { sql += ' AND status = ?'; params.push(options.status) }
  if (options.type) { sql += ' AND type = ?'; params.push(options.type) }
  if (options.parentId) { sql += ' AND parent_id = ?'; params.push(options.parentId) }
  sql += ' ORDER BY created_at ASC, key ASC'
  return db.db.prepare(sql).all(...params).map(mapSlice)
}

export function createSlice(db, input = {}) {
  const projectId = requireProjectId(db)
  const key = requiredText(input.key, 'key')
  const title = requiredText(input.title, 'title')
  const type = input.type === undefined ? 'workitem' : requiredText(input.type, 'type')
  if (!SLICE_TYPES.includes(type)) throw fail('INVALID', 'slice type 必须是 ' + SLICE_TYPES.join('/'))
  const parentId = input.parentId ?? null
  if (parentId) requireSlice(db, parentId)
  return db.tx(() => {
    const dup = db.db.prepare('SELECT id FROM slices WHERE project_id = ? AND key = ?').get(projectId, key)
    if (dup) throw fail('DUPLICATE_SLICE', 'slice key 已存在：' + key, { sliceId: dup.id, key: key })
    const id = newId('slice')
    const at = nowIso()
    db.db.prepare('INSERT INTO slices(id, project_id, type, key, title, parent_id, status, acceptance_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, projectId, type, key, title, parentId, 'open', jsonText(asJsonField(input.acceptance, {})), at, at)
    db.appendEvent({
      kind: 'slice/create',
      sliceId: id,
      subjectType: 'slice',
      subjectId: id,
      payload: { key: key, title: title, type: type, parentId: parentId || undefined },
    })
    return getSlice(db, id)
  })
}

export function updateSliceStatus(db, input = {}) {
  const id = requiredText(input.id || input.sliceId, 'id')
  const patch = {}
  if (input.status !== undefined) {
    const next = requiredText(input.status, 'status')
    // 验收是一条独立写路径（verifySlice：要签名人、要独立于实现者）。这里挡住，
    // 否则任何一次普通状态更新都能把切片写成 verified —— 那 verified 就只是个改名。
    if (next === 'verified') {
      throw fail('INVALID', '把切片置为 verified 必须走 verifySlice（需要验收人签名，并校验验收者不是实现者）；普通状态更新不能直写 verified。')
    }
    patch.status = next
  }
  if (input.ownerRole !== undefined) patch.owner_role = optionalText(input.ownerRole)
  if (input.ownerSession !== undefined) patch.owner_session = optionalText(input.ownerSession)
  if (input.currentHandoff !== undefined) patch.current_handoff = optionalText(input.currentHandoff)
  if (input.title !== undefined) patch.title = requiredText(input.title, 'title')
  if (input.acceptance !== undefined) patch.acceptance_json = jsonText(input.acceptance)
  if (Object.keys(patch).length === 0) throw fail('INVALID', 'updateSliceStatus 需要至少一个可变字段')
  return db.tx(() => {
    const before = getSlice(db, id)
    if (!before) throw fail('NOT_FOUND', 'slice not found: ' + id)
    const sets = []
    const params = []
    for (const column of Object.keys(patch)) { sets.push(column + ' = ?'); params.push(patch[column]) }
    sets.push('updated_at = ?')
    params.push(nowIso())
    params.push(id)
    db.db.prepare('UPDATE slices SET ' + sets.join(', ') + ' WHERE id = ?').run(...params)
    db.appendEvent({
      kind: 'slice/status',
      sliceId: id,
      subjectType: 'slice',
      subjectId: id,
      role: input.role,
      payload: {
        from: before.status,
        to: patch.status !== undefined ? patch.status : before.status,
        fields: Object.keys(patch),
        ownerRole: patch.owner_role !== undefined ? patch.owner_role : before.ownerRole,
      },
    })
    return getSlice(db, id)
  })
}

/**
 * 验收切片（v5 Verified Done）：把 review/done → verified，并记录签名人与验收时间。
 *
 * 为什么必须是独立函数而不是 updateSliceStatus 的一个分支：
 *   1. 要写 verified_by / verified_at / verified_session 三列（DB 触发器也要求 verified_by 非空）；
 *   2. 要校验「建造者不验收」—— 用 sessions 表反查该切片最近一次实现会话；
 *   3. 要落 slice/verify 事件（与 slice/status 区分，进度统计按前者算）。
 *
 * 允许从哪些状态验收：review（正常路径）、done（交付方自认完成但没验）。
 * 不允许：verified（已是终态，触发器也会拦）、open/in_progress（还没交付就验收 = 走过场）。
 * @returns {{slice:object, selfVerified:boolean}}
 */
/**
 * 追加一条验收签字（v8，平台缺陷 #12）。
 *
 * 为什么需要第二张表：slices.verified_by 只有一个字段，而 verified 又是终态 ——
 * 复验、复审、补充结论全都没地方放，只能塞进自由文本或另开切片。
 * 签字是**事实流**：append-only（DB 触发器兜底），第一行是首次验收，之后每行是一次独立结论。
 */
export function addSliceSignature(db, input = {}) {
  const sliceId = requiredText(input.sliceId, 'sliceId')
  const subject = requiredText(input.subject, 'subject')
  const id = newId('sig')
  const at = input.signedAt || nowIso()
  db.db.prepare('INSERT INTO slice_signatures(id, project_id, slice_id, kind, subject, verdict, summary, evidence_id, session_id, signed_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, requireProjectId(db), sliceId, input.kind || 'verify', subject,
      input.verdict ?? null, input.summary ?? null, input.evidenceId ?? null, input.sessionId ?? null, at)
  try {
    db.appendEvent({
      kind: 'slice/signature',
      sliceId: sliceId,
      subjectType: 'slice',
      subjectId: sliceId,
      actorSession: input.sessionId ?? undefined,
      role: input.role,
      payload: { signatureId: id, kind: input.kind || 'verify', subject: subject, verdict: input.verdict || undefined, evidenceId: input.evidenceId || undefined },
    })
  } catch (error) { /* 事件失败不影响签字落库 */ }
  return db.db.prepare('SELECT * FROM slice_signatures WHERE id = ?').get(id)
}

export function listSliceSignatures(db, options = {}) {
  const sliceId = requiredText(options.sliceId, 'sliceId')
  return db.db.prepare('SELECT * FROM slice_signatures WHERE project_id = ? AND slice_id = ? ORDER BY signed_at ASC')
    .all(requireProjectId(db), sliceId)
}

export function verifySlice(db, input = {}) {
  const id = requiredText(input.id || input.sliceId, 'id')
  const verifier = requiredText(input.verifiedBy, 'verifiedBy')
  const verifierSession = optionalText(input.verifierSession)
  const resultSummary = optionalText(input.resultSummary)
  return db.tx(() => {
    const before = getSlice(db, id)
    if (!before) throw fail('NOT_FOUND', 'slice not found: ' + id)
    if (before.status === 'verified') {
      // v8（#12）：verified 仍是终态（不改 status、不改 verified_by），但**可以追加一条签字**。
      // 复验/复审的结论必须有地方放，否则只能塞进自由文本或另开切片。
      if (input.appendSignature === true) {
        addSliceSignature(db, {
          sliceId: id, subject: verifier, kind: input.kind || 'recheck', verdict: input.verdict,
          summary: resultSummary, evidenceId: input.evidenceId, sessionId: verifierSession, role: input.role,
        })
        return { slice: getSlice(db, id), appended: true }
      }
      throw fail('INVALID', '切片已经是 verified（验收是终态，不能重复验收）：' + id + '（验收人 ' + (before.verifiedBy || '?') + '）。要追加复验结论，请传 appendSignature=true。')
    }
    if (before.status !== 'review' && before.status !== 'done') {
      throw fail('INVALID', '只有 review/done 状态的切片能验收，当前是 ' + before.status + '：' + before.key)
    }
    // 建造者不验收：该切片最近一次 task 会话若就是验收者，拒绝。
    // 注意判据是「同一切片最近一次实现会话」，不按角色词判断 —— 角色词是文案，会话 id 是事实。
    const lastImpl = db.db.prepare(
      "SELECT id, dsh_session_id, name, role FROM sessions WHERE project_id = ? AND slice_id = ? AND kind = 'task' ORDER BY started_at DESC LIMIT 1"
    ).get(requireProjectId(db), id)
    const selfVerified = Boolean(lastImpl && verifierSession && lastImpl.dsh_session_id === verifierSession)
    if (selfVerified) {
      throw fail('SELF_VERIFICATION_DENIED', '建造者不验收：验收者与会话 ' + lastImpl.name + '（' + lastImpl.dsh_session_id + '）是同一个人。请换独立的验收会话/人。', {
        sliceId: id,
        implementerSession: lastImpl.dsh_session_id,
        implementerName: lastImpl.name,
        verifierSession: verifierSession,
      })
    }
    const at = nowIso()
    db.db.prepare('UPDATE slices SET status = ?, verified_by = ?, verified_at = ?, verified_session = ?, updated_at = ? WHERE id = ? AND project_id = ?')
      .run('verified', verifier, at, verifierSession ?? null, at, id, requireProjectId(db))
    db.appendEvent({
      kind: 'slice/verify',
      sliceId: id,
      subjectType: 'slice',
      subjectId: id,
      actorSession: verifierSession ?? undefined,
      role: input.role,
      payload: {
        from: before.status,
        to: 'verified',
        verifiedBy: verifier,
        implementerSession: lastImpl ? lastImpl.dsh_session_id : undefined,
        implementerName: lastImpl ? lastImpl.name : undefined,
        resultSummary: resultSummary,
      },
    })
    // v8：首次验收本身就是一条签字（与 verified_by 并存，前者是事实流，后者是兼容字段）。
    addSliceSignature(db, {
      sliceId: id, subject: verifier, kind: 'verify', verdict: 'passed',
      summary: resultSummary, sessionId: verifierSession, role: input.role, signedAt: at,
    })
    // 顺带把该切片尚未签名的证据回填验收人（B5：verified_by 此前只读不写）。
    try {
      db.db.prepare("UPDATE evidence SET verified_by = ?, verified_at = ? WHERE project_id = ? AND slice_id = ? AND (verified_by IS NULL OR TRIM(verified_by) = '')")
        .run(verifier, at, requireProjectId(db), id)
    } catch (error) { /* 证据回填失败不阻断验收（证据可能为空） */ }
    // B7：links 表此前建了但从未写入。验收是第一个真正需要「图关系」的点：
    // 「这次验收依据了哪些证据」必须能反查，否则审计只能靠 payload 里的自由字段。
    try {
      const evidenceRows = db.db.prepare('SELECT id FROM evidence WHERE project_id = ? AND slice_id = ?').all(requireProjectId(db), id)
      const insertLink = db.db.prepare('INSERT OR IGNORE INTO links(src_type, src_id, dst_type, dst_id, rel, created_at) VALUES (?,?,?,?,?,?)')
      for (const evidence of evidenceRows) {
        insertLink.run('evidence', evidence.id, 'slice', id, 'verifies', at)
      }
    } catch (error) { /* 连边失败不阻断验收：图关系是派生视图，不是事实本体 */ }
    return { slice: getSlice(db, id), selfVerified: false }
  })
}

// ---------------------------------------------------------------------------
// 任务 tasks
// ---------------------------------------------------------------------------

export function getTask(db, taskId) {
  if (!taskId) return undefined
  const row = db.db.prepare('SELECT * FROM tasks WHERE id = ? AND project_id = ?').get(taskId, requireProjectId(db))
  return mapTask(row)
}

function requireTask(db, taskId) {
  const task = getTask(db, taskId)
  if (!task) throw fail('NOT_FOUND', 'task not found: ' + taskId)
  return task
}

export function createTask(db, input = {}) {
  const projectId = requireProjectId(db)
  const sliceId = requiredText(input.sliceId, 'sliceId')
  const title = requiredText(input.title, 'title')
  requireSlice(db, sliceId)
  return db.tx(() => {
    const id = newId('task')
    const at = nowIso()
    db.db.prepare('INSERT INTO tasks(id, project_id, slice_id, title, status, assignee_session, acceptance_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, projectId, sliceId, title, 'pending', input.assigneeSession ?? null, jsonText(asJsonField(input.acceptance, {})), at, at)
    db.appendEvent({
      kind: 'task/create',
      sliceId: sliceId,
      subjectType: 'task',
      subjectId: id,
      payload: { title: title, sliceId: sliceId },
    })
    return getTask(db, id)
  })
}

export function updateTask(db, input = {}) {
  const id = requiredText(input.id || input.taskId, 'id')
  const patch = {}
  if (input.status !== undefined) patch.status = requiredText(input.status, 'status')
  // null 表示显式清空指派（派活失败回滚 / 重启对账清理幽灵任务都会传 null）。
  // optionalText(null) 返回 undefined，把它直接绑进 SQLite 会抛 TypeError（"cannot be bound"），
  // 外层 catch 又把回滚吞掉 —— 任务就焊死在 in_progress。这里必须把 null 透传成 NULL。
  if (input.assigneeSession !== undefined) {
    patch.assignee_session = input.assigneeSession === null ? null : optionalText(input.assigneeSession)
  }
  if (input.title !== undefined) patch.title = requiredText(input.title, 'title')
  if (input.acceptance !== undefined) patch.acceptance_json = jsonText(input.acceptance)
  if (Object.keys(patch).length === 0) throw fail('INVALID', 'updateTask 需要至少一个可变字段')
  return db.tx(() => {
    const before = requireTask(db, id)
    const sets = []
    const params = []
    for (const column of Object.keys(patch)) { sets.push(column + ' = ?'); params.push(patch[column]) }
    sets.push('updated_at = ?')
    params.push(nowIso())
    params.push(id)
    db.db.prepare('UPDATE tasks SET ' + sets.join(', ') + ' WHERE id = ?').run(...params)
    db.appendEvent({
      kind: 'task/status',
      sliceId: before.sliceId,
      subjectType: 'task',
      subjectId: id,
      role: input.role,
      payload: {
        from: before.status,
        to: patch.status !== undefined ? patch.status : before.status,
        fields: Object.keys(patch),
        assigneeSession: patch.assignee_session !== undefined ? patch.assignee_session : before.assigneeSession,
      },
    })
    return getTask(db, id)
  })
}

export function listTasks(db, options = {}) {
  let sql = 'SELECT * FROM tasks WHERE project_id = ?'
  const params = [requireProjectId(db)]
  if (options.sliceId) { sql += ' AND slice_id = ?'; params.push(options.sliceId) }
  if (options.status) { sql += ' AND status = ?'; params.push(options.status) }
  if (options.assigneeSession) { sql += ' AND assignee_session = ?'; params.push(options.assigneeSession) }
  sql += ' ORDER BY created_at ASC'
  return db.db.prepare(sql).all(...params).map(mapTask)
}

// ---------------------------------------------------------------------------
// 会话 sessions
// ---------------------------------------------------------------------------

function validateTaskSessionName(name, role, sliceKey) {
  let resolved = role
  if (!resolved) resolved = SESSION_ROLES.find(function (item) { return name.startsWith(item + '-') })
  if (!resolved || !SESSION_ROLES.includes(resolved)) {
    throw fail('INVALID', '任务会话名必须以角色开头（' + SESSION_ROLES.join('/') + '）：' + name)
  }
  if (role && role !== resolved) throw fail('INVALID', '会话 name 与 role 不一致：' + name + ' / ' + role)
  if (sliceKey) {
    const prefix = resolved + '-' + sliceKey + '-'
    if (!name.startsWith(prefix) || name.length <= prefix.length) {
      throw fail('INVALID', '任务会话名必须是 角色-切片-动作 三段且切片 key 匹配：' + name, { expectedPrefix: prefix })
    }
  } else {
    const rest = name.slice(resolved.length + 1)
    const parts = rest.split('-').filter(function (part) { return part.length > 0 })
    if (parts.length < 2) throw fail('INVALID', '任务会话名必须是 角色-切片-动作 三段：' + name)
  }
  return resolved
}

function mapSessionConstraint(error) {
  const message = String(error && error.message ? error.message : error)
  if (message.indexOf('dsh_session_id') >= 0) {
    return fail('DUPLICATE_DSH_SESSION', 'DSH 会话已绑定其它项目会话', { cause: message })
  }
  if (message.indexOf('sessions') >= 0) {
    return fail('DUPLICATE_ACTIVE_SESSION', '会话唯一约束冲突（同切片/角色 active，或同名 active）', { cause: message })
  }
  return error
}

export function getSession(db, sessionId) {
  if (!sessionId) return undefined
  const row = db.db.prepare('SELECT * FROM sessions WHERE id = ? AND project_id = ?').get(sessionId, requireProjectId(db))
  return mapSession(row)
}

/**
 * 派活次数：同 (切片, 角色) 的历史会话数 + 1。
 * 为什么需要它：失败重试会产生第二条同名/同角色会话，若账上只有「一条 active」，
 * 对账就无法回答「这是第几次尝试、上一次为什么失败」，人也没法判断该不该再信它。
 */
function nextAttempt(db, projectId, sliceId, role, kind) {
  if (kind !== 'task' || !sliceId || !role) return 1
  const row = db.db
    .prepare('SELECT COALESCE(MAX(attempt), 0) AS n FROM sessions WHERE project_id = ? AND slice_id = ? AND role = ? AND kind = ?')
    .get(projectId, sliceId, role, kind)
  return Number(row && row.n ? row.n : 0) + 1
}

export function createSession(db, input = {}) {
  const projectId = requireProjectId(db)
  const kind = input.kind === undefined ? 'task' : requiredText(input.kind, 'kind')
  if (!SESSION_KINDS.includes(kind)) throw fail('INVALID', 'session kind 必须是 ' + SESSION_KINDS.join('/'))
  let name = input.name === undefined || input.name === null ? '' : String(input.name).trim()
  let role = input.role === undefined || input.role === null ? undefined : String(input.role)
  const sliceId = input.sliceId ?? null
  if (kind === 'pm') {
    // 合同规定 PM 会话名固定为「项目办公室」；忽略外部传入，避免同一项目 PM 名字漂移。
    name = PM_SESSION_NAME
  } else if (kind === 'task') {
    let sliceKey
    if (sliceId) sliceKey = requireSlice(db, sliceId).key
    role = validateTaskSessionName(name, role, sliceKey)
  } else if (kind === 'qa') {
    // 验收会话名固定前缀「验收-切片key-动作」，与任务会话的「角色-切片-动作」区分开，
    // 避免在时间线里把验收会话误读成实现会话。
    if (!name) throw fail('INVALID', '验收会话名称不能为空（应为 验收-切片key-动作）')
    if (!name.startsWith('验收-')) throw fail('INVALID', '验收会话名必须以「验收-」开头：' + name)
  } else if (!name) {
    throw fail('INVALID', '会话名称不能为空')
  }
  const dshSessionId = input.dshSessionId ?? null
  const runKey = input.runKey === undefined || input.runKey === null || input.runKey === '' ? null : String(input.runKey)
  return db.tx(() => {
    if (kind === 'task' && sliceId && !runKey) {
      const dup = db.db.prepare("SELECT id FROM sessions WHERE project_id = ? AND slice_id = ? AND role = ? AND status = 'active' AND kind = 'task'").get(projectId, sliceId, role)
      if (dup) {
        throw fail('DUPLICATE_ACTIVE_SESSION', '同一(切片,角色)已有 active 任务会话：' + dup.id, { sessionId: dup.id, sliceId: sliceId, role: role })
      }
    }
    if (kind === 'pm') {
      const dupPm = db.db.prepare("SELECT id FROM sessions WHERE project_id = ? AND kind = 'pm' AND status = 'active'").get(projectId)
      if (dupPm) throw fail('DUPLICATE_ACTIVE_SESSION', '项目已存在 active PM 会话：' + dupPm.id, { sessionId: dupPm.id })
    }
    const id = newId('session')
    const at = nowIso()
    const attempt = Number.isFinite(Number(input.attempt)) && Number(input.attempt) > 0
      ? Number(input.attempt)
      : nextAttempt(db, projectId, sliceId, role, kind)
    try {
      db.db.prepare('INSERT INTO sessions(id, project_id, name, kind, role, slice_id, dsh_session_id, parent_session_id, provider, model, reasoning_effort, status, started_at, context_json, attempt, run_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, projectId, name, kind, role ?? null, sliceId, dshSessionId, input.parentSessionId ?? null,
          input.provider ?? null, input.model ?? null, input.reasoningEffort ?? null, 'active', at, jsonText(asJsonField(input.context, {})), attempt, runKey)
    } catch (error) {
      throw mapSessionConstraint(error)
    }
    db.appendEvent({
      kind: 'session/create',
      sliceId: sliceId || undefined,
      subjectType: 'session',
      subjectId: id,
      actorSession: dshSessionId || undefined,
      role: role || undefined,
      payload: {
        name: name,
        kind: kind,
        role: role || undefined,
        sliceId: sliceId || undefined,
        dshSessionId: dshSessionId || undefined,
        provider: input.provider || undefined,
        model: input.model || undefined,
        attempt: attempt,
        runKey: runKey || undefined,
      },
    })
    return getSession(db, id)
  })
}

export function findSessionByDshId(db, dshSessionId) {
  if (!dshSessionId) return undefined
  const row = db.db.prepare('SELECT * FROM sessions WHERE project_id = ? AND dsh_session_id = ?').get(requireProjectId(db), dshSessionId)
  return mapSession(row)
}

/**
 * 会话心跳（v7，平台缺陷 P0-2 / P2-10）。
 *
 * 为什么心跳要落库、而不是只放内存：PM 判断「这个会话还活着吗」发生在**另一个会话**里
 * （派单前 / 发消息前），拿不到对方的进程内状态。而平台 list_agents 只给回合级
 * running/inactive，2026-12-05 夜就是靠它把 6 条指令发给了已经死掉的会话。
 *
 * 写侧：agent/pre-step（每一步都过，见 session-hooks.js）。失败不抛 —— 心跳是观测，
 * 不能因为写不进去就让会话的每一步都报错。
 * @returns {string|undefined} 写入的时间戳（写入失败返回 undefined）
 */
export function touchSession(db, sessionId, at) {
  if (!sessionId) return undefined
  const stamp = at || nowIso()
  try {
    db.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ? AND project_id = ?')
      .run(stamp, String(sessionId), requireProjectId(db))
    return stamp
  } catch (error) {
    return undefined
  }
}

/**
 * 默认「多久没心跳就算失联」。
 *
 * 为什么从 30 分钟改成 90 分钟（2026-12-09 平台缺陷 task-e80713d9）：
 *   30 分钟这个值当初是按「已知最长**单步**（pre-push verify 136–526 秒）」选的，但真实 code
 *   档不是「一个 500 秒的步」，而是**一次工具调用里跑完的整条 gate** —— 实测 28–55 分钟，
 *   期间唯一的心跳写入点 agent/pre-step（session-hooks.js）一次都不触发。于是
 *   阈值 30min < gate 上限 55min：正在跑 gate 的会话被判 stale，session_spawn_task 的接替分支
 *   （orchestration.js:443-470）把它标 HEARTBEAT_TIMEOUT 并 releaseLeasesOfSession，
 *   唯一索引随之放行 —— 第二个会话被放进来抢同一棵树。
 *
 * 取值 90 分钟 = code 档实测上限 55min + 余量（调度/磁盘抖动/冷启动/时钟粒度），
 * 既覆盖已知最长 gate，又明显短于「真的卡死」的等待成本。
 * 但「把超时调大」只是兜底，不是主修法：主修法是下面的「在飞豁免」——
 * 判「有没有工具在跑」而不是「有多久没说话」。
 *
 * 可配置：环境变量 DSH_WORKBENCH_STALE_SESSION_MS（毫秒）覆盖默认值；
 * 调用方也可传 options.staleMs（测试与按角色区分用）。不读仓库内文件、不含机器路径。
 */
export const DEFAULT_STALE_SESSION_MS = 90 * 60 * 1000

/**
 * 「在飞豁免」的上限：会话有一个工具调用还没返回时，即使已超过 stale 阈值也不判 stale ——
 * 但最多到这么久。
 *
 * 为什么必须有上限（不能用「有在飞工具就永不 stale」）：
 *   一个在工具里真死掉的会话，在飞标记永远不会被清除；没有上限就等于永不回收，
 *   它会一直占着 (切片, 角色) 与租约，把真正需要重派的人挡在门外 —— 那等于用
 *   「不再误判」换「不再回收」，是另一种坏。
 * 120 分钟 > 90 分钟基线，且 >= 已知最长单次工具（code 档实测 55min）的两倍：
 * 正常的长 gate 有充足余量，真死会话最迟 2 小时被回收（旧行为是 30 分钟，仍远低于此）。
 */
export const DEFAULT_STALE_IN_FLIGHT_MS = 120 * 60 * 1000

/** sessions.context_json 里记录「当前有一个工具调用还没返回」的键。 */
export const IN_FLIGHT_TOOL_KEY = 'inFlightTool'

/** 阈值解析：显式入参 → 环境变量 → 默认值。 */
export function resolveStaleSessionMs(options = {}) {
  // 显式入参原样生效（测试用 -1/0 模拟「很久没动」，不能被 clamp 掉）。
  const explicit = options.staleMs === undefined || options.staleMs === null ? NaN : Number(options.staleMs)
  if (Number.isFinite(explicit)) return explicit
  const fromEnv = Number(process.env.DSH_WORKBENCH_STALE_SESSION_MS)
  // 环境变量只接受正数：配成 0/负数等于「全部立刻判死」，那种误配置必须被忽略而不是生效。
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv
  return DEFAULT_STALE_SESSION_MS
}

/** 在飞上限解析：显式入参 → 环境变量 → 默认值（口径同上）。 */
export function resolveStaleInFlightMs(options = {}) {
  const explicit = options.staleInFlightMs === undefined || options.staleInFlightMs === null
    ? NaN
    : Number(options.staleInFlightMs)
  if (Number.isFinite(explicit)) return explicit
  const fromEnv = Number(process.env.DSH_WORKBENCH_STALE_IN_FLIGHT_MS)
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv
  return DEFAULT_STALE_IN_FLIGHT_MS
}

/**
 * 标记「有一个工具调用还没返回」（写侧：tools/pre-execute，见 session-hooks.js）。
 *
 * 为什么落在 sessions.context_json：这是每会话一行的 JSON 列，不需要 schema 迁移，
 * 且 mapSession 已经把它读出来（getSession/listSessions/sessionLiveness 的入参都带 context）。
 * 用 json_set 原子改写，不做「读出→改→整列写回」：PM 轮换等路径也会写这一列，
 * 读改写会互相覆盖（丢掉对方的 handover 等字段）。
 * 写不进去不抛：这是观测，不能因为写不进去让会话的每一个工具调用都报错。
 * @returns {string|undefined} 写入的时间戳（失败返回 undefined）
 */
export function markToolInFlight(db, sessionId, toolName, at) {
  if (!sessionId) return undefined
  const stamp = at || nowIso()
  try {
    const payload = jsonText({ tool: toolName ? String(toolName) : undefined, startedAt: stamp })
    const result = db.db.prepare(
      "UPDATE sessions SET context_json = json_set(COALESCE(NULLIF(context_json,''),'{}'), '$." + IN_FLIGHT_TOOL_KEY + "', json(?))"
        + ' WHERE id = ? AND project_id = ?',
    ).run(payload, String(sessionId), requireProjectId(db))
    // 会话行不存在（或已不在本项目）时 UPDATE 命中 0 行：不能返回时间戳假装记上了。
    return result && result.changes > 0 ? stamp : undefined
  } catch (error) {
    return undefined
  }
}

/**
 * 清除「在飞」标记（写侧：agent/pre-step —— 能走到下一步就说明上一步的工具都返回了）。
 * @returns {boolean} 是否执行了清除（失败返回 false）
 */
export function clearToolInFlight(db, sessionId) {
  if (!sessionId) return false
  try {
    const result = db.db.prepare(
      "UPDATE sessions SET context_json = json_remove(context_json, '$." + IN_FLIGHT_TOOL_KEY + "')"
        + ' WHERE id = ? AND project_id = ?',
    ).run(String(sessionId), requireProjectId(db))
    return Boolean(result && result.changes > 0)
  } catch (error) {
    return false
  }
}

/** 取出会话的在飞标记（没有/格式不对一律当「没有在飞」）。 */
export function inFlightOf(session) {
  const marker = session && session.context ? session.context[IN_FLIGHT_TOOL_KEY] : undefined
  if (!marker || typeof marker !== 'object') return undefined
  return marker
}

/**
 * 会话存活判据：把「DB 行是 active」升级成「active 且最近有观测」。
 *
 * 四种状态：
 *   'ended'     —— 已经不是 active（终态）；
 *   'alive'     —— active 且有心跳且在阈值内（**或在飞豁免命中**）；
 *   'unobserved'—— active 但从未有过心跳（v7 之前的存量行 / 刚建还没跑过一步）。
 *                  这不是「死了」，是「不知道」，调用方不得据此接替；
 *   'stale'     —— active 但心跳已超阈值（疑似失联）。
 *
 * 在飞豁免（2026-12-09，task-e80713d9）：心跳只在 agent/pre-step 写，所以「跑了很久的长工具」
 * 与「死了」在 lastSeenAt 上长得一模一样 —— 只看时间差必然二选一地误判。这里补一条更硬的信号：
 * 会话有一个工具调用还没返回（context.inFlightTool）→ 它不是失联，是在干活，不判 stale。
 * 豁免有时限（staleInFlightMs，默认 120min）：真死在工具里的会话到点照样进 stale 被回收，
 * 「不误判」不换「不回收」。
 *
 * @returns {{state:'ended'|'alive'|'unobserved'|'stale', lastSeenAt?:string, ageMs?:number,
 *   staleMs:number, inFlightMs:number, inFlight?:object, reason?:string}}
 */
export function sessionLiveness(session, options = {}) {
  const staleMs = resolveStaleSessionMs(options)
  const inFlightMs = resolveStaleInFlightMs(options)
  if (!session) return { state: 'ended', staleMs, inFlightMs }
  if (session.status !== 'active') return { state: 'ended', lastSeenAt: session.lastSeenAt, staleMs, inFlightMs }
  const lastSeenAt = session.lastSeenAt
  const inFlight = inFlightOf(session)
  if (!lastSeenAt) return { state: 'unobserved', staleMs, inFlightMs, inFlight }
  const seen = Date.parse(lastSeenAt)
  if (!Number.isFinite(seen)) return { state: 'unobserved', lastSeenAt, staleMs, inFlightMs, inFlight }
  const ageMs = Date.now() - seen
  if (ageMs <= staleMs) return { state: 'alive', lastSeenAt, ageMs, staleMs, inFlightMs, inFlight }
  // 超阈值了，但先别下结论：看有没有在飞工具。
  const startedAt = inFlight ? Date.parse(String(inFlight.startedAt)) : NaN
  if (Number.isFinite(startedAt) && Date.now() - startedAt <= inFlightMs) {
    // 在飞且在豁免窗口内：它在干活（典型是 code 档 gate 28–55min），不是失联。
    return {
      state: 'alive', lastSeenAt, ageMs, staleMs, inFlightMs, inFlight, reason: 'tool-in-flight',
    }
  }
  return { state: 'stale', lastSeenAt, ageMs, staleMs, inFlightMs, inFlight }
}

export function listSessions(db, options = {}) {
  let sql = 'SELECT * FROM sessions WHERE project_id = ?'
  const params = [requireProjectId(db)]
  if (options.kind) { sql += ' AND kind = ?'; params.push(options.kind) }
  if (options.status) { sql += ' AND status = ?'; params.push(options.status) }
  if (options.sliceId) { sql += ' AND slice_id = ?'; params.push(options.sliceId) }
  if (options.role) { sql += ' AND role = ?'; params.push(options.role) }
  sql += ' ORDER BY started_at DESC'
  return db.db.prepare(sql).all(...params).map(mapSession)
}

/**
 * 结束会话（含失败）。
 *
 * v4 起「失败」是一个**带原因的终态**：
 *   - status='failed'/'interrupted' 必须给 failureCode（缺省 FAILED_UNSPECIFIED / INTERRUPTED）；
 *   - failure_code / failure_detail / failure_at 落列，可被 project_status、重启对账与面板查询；
 *   - 已结束的会话再次 endSession 是幂等的，**但不得洗掉原有的失败原因**
 *     （原实现遇到非 active 直接 return，会把 failed 会话的失败原因永久留在调用方日志里）。
 * @returns {object} 结束后的会话行
 */
export function endSession(db, input = {}) {
  const id = requiredText(input.id || input.sessionId, 'id')
  const status = input.status === undefined ? 'done' : requiredText(input.status, 'status')
  if (!SESSION_END_STATUSES.includes(status)) throw fail('INVALID', 'session end status 必须是 ' + SESSION_END_STATUSES.join('/'))
  const failed = status === 'failed' || status === 'interrupted'
  const failureCode = input.failureCode === undefined || input.failureCode === null || input.failureCode === ''
    ? (failed ? (status === 'failed' ? 'FAILED_UNSPECIFIED' : 'INTERRUPTED') : undefined)
    : String(input.failureCode)
  const failureDetail = input.failureDetail === undefined || input.failureDetail === null
    ? (failed ? String(input.failureDetailHint || '') || undefined : undefined)
    : String(input.failureDetail)
  const ended = db.tx(() => {
    const before = getSession(db, id)
    if (!before) throw fail('NOT_FOUND', 'session not found: ' + id)
    if (before.status !== 'active') {
      // 幂等返回，但**补齐缺失的失败原因**（旧代码路径可能只写了 status=failed）。
      if (failed && !before.failureCode && failureCode) {
        db.db.prepare('UPDATE sessions SET failure_code = ?, failure_detail = ?, failure_at = ? WHERE id = ?')
          .run(failureCode, failureDetail ?? null, nowIso(), id)
        return getSession(db, id)
      }
      return before
    }
    const handoffId = input.handoffId ?? before.handoffId ?? null
    const at = nowIso()
    db.db.prepare('UPDATE sessions SET status = ?, ended_at = ?, handoff_id = ?, failure_code = ?, failure_detail = ?, failure_at = ? WHERE id = ?')
      .run(status, at, handoffId, failed ? failureCode : null, failed ? (failureDetail ?? null) : null, failed ? at : null, id)
    db.appendEvent({
      kind: 'session/end',
      sliceId: before.sliceId,
      subjectType: 'session',
      subjectId: id,
      actorSession: before.dshSessionId,
      role: before.role,
      payload: {
        name: before.name,
        status: status,
        handoffId: handoffId || undefined,
        attempt: before.attempt || undefined,
        failureCode: failed ? failureCode : undefined,
        // v6.7（平台缺陷 #22）：failureDetail 不再截断到 500 字符。
        // 验收拒签的完整理由必须留在时间线里；过去断在 500 字符，今晚靠解压 422 帧 transcript 才还原。
        // DB 的 sessions.failure_detail 列本身是 TEXT（无长度限制），这里没有理由再截。
        failureDetail: failed && failureDetail ? failureDetail : undefined,
      },
    })
    // I5：正常收工/失败与统一 Run 生命周期在同一事务同步；旧路径无 context.runId 自动跳过。
    syncUnifiedRunOnSessionEnd(db, before, { status, failureCode: failed ? failureCode : undefined, failureDetail: failed ? failureDetail : undefined })
    return getSession(db, id)
  })
  // T32/R16: restricted-worker sessions opt in to releasing their workspace lease on a confirmed
  // clean end. This runs AFTER the session terminal transaction commits. HOST_RESTART is ambiguous
  // (another process may still be writing), so it becomes held-orphan with the disk lock retained.
  // Other sessions have no workspaceReleasePolicy and are unchanged.
  if (ended && ended.status && ended.status !== 'active') {
    try {
      const settlement = settleWorkspaceForEndedSession(db, ended, { failureCode: ended.failureCode || failureCode, writerStopConfirmed: input.writerStopConfirmed === true, reason: input.workspaceReleaseReason || 'session-ended' })
      // Ordinary sessions without the explicit restricted-worker policy keep their exact old
      // return shape and lifecycle behaviour.
      if (!(settlement && settlement.skipped && settlement.reason === 'POLICY_NOT_ENABLED')) {
        Object.defineProperty(ended, 'workspaceSettlement', { value: settlement, enumerable: false, configurable: true })
      }
    } catch (error) {
      Object.defineProperty(ended, 'workspaceSettlement', { value: { ok: false, status: 'unknown', reason: 'WORKSPACE_SETTLEMENT_ERROR', error: String((error && error.message) || error) }, enumerable: false, configurable: true })
    }
  }
  return ended
}

/**
 * 修正/绑定会话元数据（模型、provider、DSH 会话 id 等）。
 * 合同 §8 明确这类每轮同步不产生时间线噪音，因此默认不写 event（状态结束请用 endSession）。
 */
export function updateSession(db, input = {}) {
  const id = requiredText(input.id || input.sessionId, 'id')
  const columns = {}
  if (input.dshSessionId !== undefined) columns.dsh_session_id = input.dshSessionId
  if (input.provider !== undefined) columns.provider = input.provider
  if (input.model !== undefined) columns.model = input.model
  if (input.reasoningEffort !== undefined) columns.reasoning_effort = input.reasoningEffort
  if (input.context !== undefined) columns.context_json = jsonText(input.context)
  if (input.parentSessionId !== undefined) columns.parent_session_id = input.parentSessionId
  if (input.handoffId !== undefined) columns.handoff_id = input.handoffId
  if (input.name !== undefined) columns.name = requiredText(input.name, 'name')
  if (Object.keys(columns).length === 0) {
    const existing = getSession(db, id)
    if (!existing) throw fail('NOT_FOUND', 'session not found: ' + id)
    return existing
  }
  return db.tx(() => {
    const before = getSession(db, id)
    if (!before) throw fail('NOT_FOUND', 'session not found: ' + id)
    const sets = []
    const params = []
    for (const column of Object.keys(columns)) { sets.push(column + ' = ?'); params.push(columns[column]) }
    params.push(id)
    db.db.prepare('UPDATE sessions SET ' + sets.join(', ') + ' WHERE id = ?').run(...params)
    return getSession(db, id)
  })
}

// ---------------------------------------------------------------------------
// 决策 decisions
// ---------------------------------------------------------------------------

export function getDecision(db, decisionId) {
  if (!decisionId) return undefined
  const row = db.db.prepare('SELECT * FROM decisions WHERE id = ? AND project_id = ?').get(decisionId, requireProjectId(db))
  if (!row) return undefined
  return enrichDecision(mapDecision(row), readDecisionMeta(db, 'main', decisionId))
}

/**
 * 新建主账本决策（ADR-0015 T03/T15/T16）：
 * - 服务端时钟 + 服务端期限策略：缺期限自动签发；显式期限必须严格 ISO、未过期且在策略窗口内，否则零写入拒绝。
 * - 高影响（不可逆/发布/范围/验收）禁止配置超时默认选项。
 * - revision=1 与范围绑定（意图/标准/证据/对象）写入 decision meta，供裁决 CAS 与批准前复核。
 */
export function createDecision(db, input = {}) {
  const projectId = requireProjectId(db)
  const title = requiredText(input.title, 'title')
  const question = requiredText(input.question, 'question')
  const kind = input.kind === undefined ? 'decision' : requiredText(input.kind, 'kind')
  const sliceId = input.sliceId ?? null
  if (sliceId) requireSlice(db, sliceId)
  const options = input.options === undefined ? [] : input.options
  if (!Array.isArray(options)) throw fail('INVALID', 'options 必须是数组')
  const irreversible = input.irreversible === true
  return db.tx(() => {
    const now = resolveNow(db, input.now)
    const at = now.iso
    const id = newId('decision')
    const defaultOption = input.defaultOption === undefined || input.defaultOption === null || String(input.defaultOption).trim() === ''
      ? null : String(input.defaultOption)
    const draft = {
      id, projectId, kind, title, question, options, recommended: input.recommended ?? null,
      consequences: input.consequences ?? null, impact: input.impact ?? input.consequences ?? null,
      irreversible, sliceId: sliceId ?? undefined, stage: input.stage ?? null, gate: input.gate ?? null,
      blockingScope: input.blockingScope ?? null, defaultOption: defaultOption ?? undefined,
      intentId: input.intentId, intentRevision: input.intentRevision, criteriaRevision: input.criteriaRevision,
      subjectId: input.subjectId, targetRef: input.targetRef, appointmentGeneration: input.appointmentGeneration,
      requestedAction: input.requestedAction, scope: input.scope, acceptanceCriteria: input.acceptanceCriteria,
    }
    const highImpact = decisionDomain.isHighImpactDecision(draft)
    if (highImpact && defaultOption !== null) {
      throw fail('INVALID', '高影响决策（不可逆/发布/范围/验收）禁止配置超时默认选项，必须由人明确答复', {
        reason: 'HIGH_IMPACT_DEFAULT_FORBIDDEN', kind, irreversible,
      })
    }
    const deadline = resolveNewDecisionDeadline(db, input, draft, now)
    draft.deadline = deadline
    draft.createdAt = at
    // 授权非法/证据绑定非法在 INSERT 之前拒绝（同一事务，零写入）。
    const meta = makeInitialMeta('main', draft, input, now)
    db.db.prepare('INSERT INTO decisions(id, project_id, slice_id, kind, title, question, options_json, recommended, consequences, status, irreversible, deadline, default_option, stage, gate, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, projectId, sliceId, kind, title, question, jsonText(options), input.recommended ?? null, input.consequences ?? null,
        'pending', irreversible ? 1 : 0, deadline, defaultOption, input.stage ?? null, input.gate ?? null, input.createdBy ?? null, at)
    writeDecisionMeta(db, 'main', id, meta)
    db.appendEvent({
      kind: 'decision/create',
      sliceId: sliceId || undefined,
      subjectType: 'decision',
      subjectId: id,
      actorSession: input.createdBy ?? undefined,
      at,
      payload: {
        title: title, kind: kind, irreversible: irreversible, gate: input.gate || undefined, stage: input.stage || undefined,
        deadline, highImpact, revision: 1, policyVersion: meta.policyVersion,
      },
    })
    return getDecision(db, id)
  })
}

/**
 * One option's machine value. Mirrors the client's `decisionOptions` fallback chain so the
 * value the user clicks is exactly the value stored in decisions.answer:
 * 字符串选项 → A/B/C…；对象选项 → value ?? id ?? A/B/C…。
 * @param option - raw option from options_json.
 * @param index - zero-based position (used for the letter fallback).
 * @returns the stored value.
 */
export function optionValueOf(option, index) {
  const letter = String.fromCharCode(65 + (index % 26))
  if (option && typeof option === 'object') {
    if (option.value !== undefined) return String(option.value)
    if (option.id !== undefined) return String(option.id)
    return letter
  }
  return letter
}

function mainFailure(code, message, details) {
  return { ok: false, code, message, details, error: domainError(code, message, details) }
}

/**
 * 主账本到期落库（事务内调用）：先写过期状态 + revision + 恰好一条 decision/expired 事件，再返回结果；
 * 调用方（resolveDecision / resolveDecisionAction）必须在事务提交后才抛 DECISION_EXPIRED，避免异常回滚过期事实。
 */
function persistMainExpiry(db, before, next, meta, now) {
  const policy = getDecisionPolicy(db)
  const changes = db.db.prepare("UPDATE decisions SET status = ?, decided_by = ?, answer = ?, decided_at = ? WHERE id = ? AND project_id = ? AND status = 'pending'")
    .run(next.status, next.decidedBy ?? null, next.answer ?? null, next.decidedAt ?? now.iso, before.id, db.projectId)
  if (Number(changes.changes) !== 1) return { conflict: true }
  const base = meta || { version: 1, ledger: 'main', policyVersion: null, revision: 0, createdAt: before.createdAt, updatedAt: now.iso, binding: null, defaultAuthorization: null, approval: null }
  const revision = Number(base.revision || 0) + 1
  const defaultApplied = next.defaultApplied === true
  const metaNext = {
    ...base,
    revision,
    updatedAt: now.iso,
    approval: defaultApplied ? makeApprovalRecord(policy, base, { nowIso: now.iso, nowMs: now.ms, source: 'policy-default', humanApproved: false, revision }) : null,
    lastTransition: {
      type: 'expired', at: now.iso, from: 'pending', to: next.status, revision,
      defaultApplied, defaultBlocked: next.defaultBlocked ?? null, humanApproved: false,
      approvalSource: defaultApplied ? 'policy-default' : null, deadline: before.deadline ?? null,
    },
  }
  writeDecisionMeta(db, 'main', before.id, metaNext)
  db.appendEvent({
    kind: 'decision/expired',
    at: now.iso,
    sliceId: before.sliceId,
    subjectType: 'decision',
    subjectId: before.id,
    payload: {
      decisionId: before.id, from: 'pending', to: next.status, deadline: before.deadline ?? null,
      defaultOption: before.defaultOption ?? null, defaultApplied, defaultBlocked: next.defaultBlocked ?? null,
      answer: next.answer ?? undefined, decidedBy: next.decidedBy ?? undefined,
      approvalSource: defaultApplied ? 'policy-default' : undefined, humanApproved: false,
      at: now.iso, now: now.iso, revision,
    },
  })
  const decision = enrichDecision({
    ...before, status: next.status, decidedBy: next.decidedBy ?? undefined, answer: next.answer ?? before.answer,
    decidedAt: next.decidedAt ?? now.iso, rationale: before.rationale,
    humanApproved: false, approvalSource: defaultApplied ? 'policy-default' : undefined, defaultApplied,
  }, metaNext)
  const details = {
    decisionId: before.id, status: next.status, deadline: before.deadline ?? null, now: now.iso,
    revision, expired: true, defaultApplied, defaultBlocked: next.defaultBlocked ?? null, requiresResubmit: true,
  }
  return {
    ok: false, code: CODES.DECISION_EXPIRED, expired: true, decision,
    message: '决策已到答复截止时间（now >= deadline），已过期，不能裁决：' + before.id, details,
    error: domainError(CODES.DECISION_EXPIRED, '决策已到答复截止时间（now >= deadline），已过期，不能裁决：' + before.id, details),
  }
}

/**
 * 事务内裁决核心：读当前决策与 revision → 统一守卫 → CAS `pending` → 写一条事件。
 * 永不因「到期」抛异常：返回 outcome 由调用方在提交后抛 DECISION_EXPIRED（保证过期已持久化）。
 * 只应在 db.tx 内调用。
 */
export function resolveDecisionInTransaction(db, input = {}) {
  const id = typeof (input.id || input.decisionId) === 'string' ? String(input.id || input.decisionId).trim() : ''
  const status = input.status
  if (!id) return mainFailure(CODES.INVALID, 'decision id is required')
  if (status !== 'approved' && status !== 'rejected') return mainFailure(CODES.INVALID, '决策结果必须是 approved/rejected')
  let now
  try { now = resolveNow(db, input.now) } catch (error) { return mainFailure(CODES.INVALID, error.message, error.details) }
  const before = getDecision(db, id)
  if (!before) return mainFailure(CODES.NOT_FOUND, 'decision not found: ' + id, { decisionId: id })
  if (before.status === 'expired') {
    const details = { decisionId: id, status: 'expired', now: now.iso, deadline: before.deadline ?? null, revision: before.revision }
    return { ok: false, code: CODES.DECISION_EXPIRED, expired: true, decision: before, details, message: '决策已过期，不能再裁决：' + id, error: domainError(CODES.DECISION_EXPIRED, '决策已过期，不能再裁决：' + id, details) }
  }
  if (before.status !== 'pending') return mainFailure(CODES.CONFLICT, '决策已落定（' + before.status + '），不能重复裁决：' + id, { decisionId: id, status: before.status, revision: before.revision })
  const meta = readDecisionMeta(db, 'main', id)
  const expectedRaw = input.expectedRevision !== undefined ? input.expectedRevision : input.expected_revision
  if (expectedRaw !== undefined && expectedRaw !== null) {
    const expected = Number(expectedRaw)
    if (!Number.isInteger(expected) || expected < 0) return mainFailure(CODES.INVALID, 'expectedRevision 必须是非负整数', { field: 'expectedRevision' })
    if (expected !== before.revision) {
      return mainFailure(CODES.CONFLICT, '决策已被更新（期望 revision ' + expected + '，当前 ' + before.revision + '），请刷新后重试', {
        reason: 'REVISION_CONFLICT', decisionId: id, expectedRevision: expected, currentRevision: before.revision,
      })
    }
  }
  const policy = getDecisionPolicy(db)
  const classification = classifyPendingDecision({ decision: before, meta, nowMs: now.ms, approvalLike: status === 'approved' })
  if (classification.action === 'expire') {
    const next = decisionDomain.expireDecision(before, now.iso)
    const outcome = persistMainExpiry(db, before, next, meta, now)
    if (outcome.conflict) return mainFailure(CODES.CONFLICT, '决策状态已被并发修改：' + id, { decisionId: id })
    return outcome
  }
  if (classification.action === 'reject') {
    const error = classification.reason === 'OPTION_DRIFT' || classification.code === CODES.DECISION_STALE
      ? staleError(classification.reason, { ...(classification.details || {}), decisionId: id })
      : domainError(classification.code, classification.message, classification.details)
    return { ok: false, code: error.code, message: error.message, details: error.details, error }
  }
  const confirmedInput = input.confirmed === true || (input.payload && input.payload.confirmed === true)
  if (decisionDomain.isHighImpactDecision(before) && (!input.decidedBy || !confirmedInput)) {
    return mainFailure(CODES.INVALID, '高影响/不可逆决策必须由人确认：decidedBy 非空且 confirmed=true', { decisionId: id, reason: 'CONFIRM_REQUIRED' })
  }
  const options = Array.isArray(before.options) ? before.options : []
  const rawAnswer = input.answer === undefined || input.answer === null ? '' : String(input.answer).trim()
  let answer = null
  if (rawAnswer !== '') {
    const allowed = new Set(options.map((option, index) => optionValueOf(option, index)))
    if (!allowed.has(rawAnswer)) {
      return mainFailure(CODES.INVALID, '选项不存在：' + rawAnswer + '（可选：' + Array.from(allowed).join('/') + '）', { decisionId: id, answer: rawAnswer })
    }
    answer = rawAnswer
  }
  const at = now.iso
  const decidedBy = input.decidedBy ?? null
  const changes = db.db.prepare("UPDATE decisions SET status = ?, decided_by = ?, rationale = ?, answer = ?, decided_at = ? WHERE id = ? AND project_id = ? AND status = 'pending'")
    .run(status, decidedBy, input.rationale ?? null, answer, at, id, db.projectId)
  if (Number(changes.changes) !== 1) return mainFailure(CODES.CONFLICT, '决策状态已被并发修改：' + id, { decisionId: id })
  const base = meta || { version: 1, ledger: 'main', policyVersion: null, revision: 0, createdAt: before.createdAt, updatedAt: at, binding: null, defaultAuthorization: null, approval: null }
  const revision = Number(base.revision || 0) + 1
  const metaNext = {
    ...base,
    revision,
    updatedAt: at,
    policyVersion: base.policyVersion || policy.policyVersion,
    approval: status === 'approved' ? makeApprovalRecord(policy, base, { nowIso: at, nowMs: now.ms, source: 'human', humanApproved: true, revision }) : null,
    lastTransition: { type: status, at, from: 'pending', to: status, revision, decidedBy: decidedBy ?? undefined, answer: answer ?? undefined, confirmed: confirmedInput, humanApproved: true },
  }
  writeDecisionMeta(db, 'main', id, metaNext)
  db.appendEvent({
    kind: 'decision/resolve',
    at,
    sliceId: before.sliceId,
    subjectType: 'decision',
    subjectId: id,
    payload: {
      title: before.title, status: status, from: 'pending', to: status, decidedBy: input.decidedBy ?? undefined,
      rationale: input.rationale ?? undefined, answer: answer ?? undefined, confirmed: confirmedInput,
      irreversible: before.irreversible, gate: before.gate || undefined, revision, decisionRevision: revision,
      approvalSource: 'human', humanApproved: true, at,
    },
  })
  return { ok: true, decision: getDecision(db, id) }
}

/**
 * 主账本裁决（兼容原入口）。到期时先把过期状态/事件提交，再在事务外抛 DECISION_EXPIRED。
 * 其它拒绝也在提交（零写入）后抛错；旧调用方重复裁决仍得到 INVALID（冲突语义在 project 层为 CONFLICT）。
 */
export function resolveDecision(db, input = {}) {
  let outcome
  if (db.txDepth > 0) outcome = resolveDecisionInTransaction(db, input)
  else db.tx(() => { outcome = resolveDecisionInTransaction(db, input) })
  if (outcome.ok) return outcome.decision
  if (outcome.code === CODES.CONFLICT) throw fail('INVALID', outcome.message, outcome.details)
  if (outcome.error) throw outcome.error
  throw fail(outcome.code || 'INVALID', outcome.message, outcome.details)
}

/**
 * 若主账本决策已到期则立即持久化过期（单独事务、CAS pending）。供 project 在 async preflight 前调用：
 * 不跑定时扫描也会拒绝；若竞争对方已先批准且未到期，则返回 conflict 而非误记过期。
 */
export function expireDecisionIfDue(db, id, options = {}) {
  let outcome = null
  db.tx(() => {
    const now = resolveNow(db, options.now)
    const cur = getDecision(db, id)
    if (!cur) { outcome = { ok: false, code: CODES.NOT_FOUND, decision: undefined }; return }
    if (cur.status === 'expired') { outcome = { ok: true, expired: true, already: true, decision: cur, now: now.iso }; return }
    if (cur.status !== 'pending') { outcome = { ok: true, conflict: true, decision: cur, now: now.iso }; return }
    const meta = readDecisionMeta(db, 'main', id)
    const time = decisionDomain.deadlineState(cur, now.ms)
    if (time.state !== 'expired') { outcome = { ok: true, pending: true, decision: cur, timeState: time.state, now: now.iso }; return }
    const next = decisionDomain.expireDecision(cur, now.iso)
    const result = persistMainExpiry(db, cur, next, meta, now)
    outcome = result.conflict ? { ok: false, code: CODES.CONFLICT, conflict: true } : { ...result, expired: true, now: now.iso }
  })
  return outcome
}

export function listDecisions(db, options = {}) {
  let sql = 'SELECT * FROM decisions WHERE project_id = ?'
  const params = [requireProjectId(db)]
  if (options.status) { sql += ' AND status = ?'; params.push(options.status) }
  if (options.sliceId) { sql += ' AND slice_id = ?'; params.push(options.sliceId) }
  if (options.kind) { sql += ' AND kind = ?'; params.push(options.kind) }
  sql += ' ORDER BY created_at DESC'
  return db.db.prepare(sql).all(...params).map((row) => enrichDecision(mapDecision(row), readDecisionMeta(db, 'main', row.id)))
}

// ---------------------------------------------------------------------------
// 证据 evidence
// ---------------------------------------------------------------------------

export function getEvidence(db, evidenceId) {
  if (!evidenceId) return undefined
  const row = db.db.prepare('SELECT * FROM evidence WHERE id = ? AND project_id = ?').get(evidenceId, requireProjectId(db))
  return mapEvidence(row)
}

export function addEvidence(db, input = {}) {
  const projectId = requireProjectId(db)
  const kind = requiredText(input.kind, 'kind')
  const sliceId = input.sliceId ?? null
  if (sliceId) requireSlice(db, sliceId)
  if (input.taskId) requireTask(db, input.taskId)
  // 一个事实一行：同 (project, kind, uri) 只允许一条。DB 层有唯一索引兜底，
  // 这里先查一次是为了给出可读原因与既有 id（而不是让调用方看 SQLite 约束串）。
  const uri = input.uri === undefined || input.uri === null ? null : String(input.uri)
  if (uri !== null) {
    const existing = db.db.prepare('SELECT id FROM evidence WHERE project_id = ? AND kind = ? AND uri = ?').get(projectId, kind, uri)
    if (existing) {
      throw fail('DUPLICATE_EVIDENCE', '同一证据已登记（kind=' + kind + '，uri=' + uri + '）：' + existing.id + '。补充新结论请换 uri 或追加新版本。', { evidenceId: existing.id, uri: uri, kind: kind })
    }
  }
  return db.tx(() => {
    const id = newId('evidence')
    const at = nowIso()
    // v8：exit_code / merge_sha 是判据采信的两端 ——「跑没跑出绿灯」与「合到哪个提交」。
    const exitCode = Number.isInteger(Number(input.exitCode)) && input.exitCode !== null && input.exitCode !== undefined && String(input.exitCode).trim() !== ''
      ? Number(input.exitCode) : null
    db.db.prepare('INSERT INTO evidence(id, project_id, slice_id, task_id, kind, uri, content_hash, command, exit_code, merge_sha, result_summary, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, projectId, sliceId, input.taskId ?? null, kind, input.uri ?? null, input.contentHash ?? null,
        input.command ?? null, exitCode, input.mergeSha ?? null,
        input.resultSummary === undefined ? '' : String(input.resultSummary), input.createdBy ?? null, at)
    if (input.source || input.headSha) {
      db.db.prepare('UPDATE evidence SET source = ?, head_sha = ? WHERE id = ?').run(input.source || null, input.headSha || null, id)
    }
    // v9：source=executor 表示退出码来自 Host 真实执行（ADR-0006）；其余一律是 claims。
    db.appendEvent({
      kind: 'evidence/add',
      sliceId: sliceId || undefined,
      subjectType: 'evidence',
      subjectId: id,
      actorSession: input.createdBy ?? undefined,
      payload: { kind: kind, uri: input.uri || undefined, contentHash: input.contentHash || undefined, command: input.command || undefined, exitCode: exitCode === null ? undefined : exitCode, mergeSha: input.mergeSha || undefined, resultSummary: input.resultSummary || undefined },
    })
    return getEvidence(db, id)
  })
}

// ---------------------------------------------------------------------------
// 交付尝试 deliveries（v8 / A4 + A6）
//
// 解决的现场：两代收尾工具并存时同一个切片重复收尾 8 次、同标题 PR 连发、7 条滞留分支。
// 根因不是「工具不好用」，而是**没有实体记住「这个切片已经有一条开放交付链」**。
//
// 边界（R2）：只存 branch / pr_ref / head_sha / merge_sha 这些引用，不调用 git、不建 PR。
// 唯一性由 DB 的 ux_delivery_open 兜底：每切片同时只能有一条 open。
// ---------------------------------------------------------------------------

export function mapDelivery(row) {
  if (!row) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    sliceId: row.slice_id,
    branch: row.branch ?? undefined,
    prRef: row.pr_ref ?? undefined,
    headSha: row.head_sha ?? undefined,
    mergeSha: row.merge_sha ?? undefined,
    state: row.state,
    openedBy: row.opened_by ?? undefined,
    openedAt: row.opened_at,
    mergedAt: row.merged_at ?? undefined,
    lastError: row.last_error ?? undefined,
  }
}

export function getOpenDelivery(db, sliceId) {
  const row = db.db.prepare("SELECT * FROM deliveries WHERE project_id = ? AND slice_id = ? AND state = 'open' ORDER BY opened_at DESC LIMIT 1")
    .get(requireProjectId(db), sliceId)
  return mapDelivery(row)
}

export function listDeliveries(db, options = {}) {
  let sql = 'SELECT * FROM deliveries WHERE project_id = ?'
  const params = [requireProjectId(db)]
  if (options.sliceId) { sql += ' AND slice_id = ?'; params.push(options.sliceId) }
  if (options.state) { sql += ' AND state = ?'; params.push(options.state) }
  sql += ' ORDER BY opened_at DESC LIMIT ?'
  params.push(Math.max(1, Math.min(Number(options.limit) || 50, 200)))
  return db.db.prepare(sql).all(...params).map(mapDelivery)
}

/** 开一条交付链。同切片已有 open → DELIVERY_ALREADY_OPEN（把已有那条原样返回，便于当场复用）。 */
export function openDelivery(db, input = {}) {
  const sliceId = requiredText(input.sliceId, 'sliceId')
  const branch = optionalText(input.branch)
  const prRef = optionalText(input.prRef)
  const headSha = optionalText(input.headSha)
  if (!branch && !prRef && !headSha) throw fail('INVALID', '交付链至少要给出 branch / prRef / headSha 之一（否则它没有可追溯的引用）')
  return db.tx(() => {
    const existing = db.db.prepare("SELECT * FROM deliveries WHERE project_id = ? AND slice_id = ? AND state = 'open'").get(requireProjectId(db), sliceId)
    if (existing) {
      throw fail('DELIVERY_ALREADY_OPEN', '该切片已有一条开放交付链：' + existing.id + '（' + [existing.branch, existing.pr_ref, existing.head_sha].filter(Boolean).join(' / ') + '）。先合并它，或显式关掉它再开新的。', {
        deliveryId: existing.id,
        sliceId: sliceId,
        branch: existing.branch ?? undefined,
        prRef: existing.pr_ref ?? undefined,
      })
    }
    const id = newId('delivery')
    const at = nowIso()
    db.db.prepare('INSERT INTO deliveries(id, project_id, slice_id, branch, pr_ref, head_sha, merge_sha, state, opened_by, opened_at, merged_at, last_error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, requireProjectId(db), sliceId, branch ?? null, prRef ?? null, headSha ?? null, null, 'open', input.openedBy ?? null, at, null, null)
    db.appendEvent({
      kind: 'delivery/open',
      sliceId: sliceId,
      subjectType: 'delivery',
      subjectId: id,
      actorSession: input.openedBy ?? undefined,
      payload: { branch: branch || undefined, prRef: prRef || undefined, headSha: headSha || undefined },
    })
    return mapDelivery(db.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(id))
  })
}

/** 记一次交付失败（不关链：链仍是 open，可以重试同一分支）。 */
export function markDeliveryFailed(db, input = {}) {
  const id = requiredText(input.deliveryId, 'deliveryId')
  return db.tx(() => {
    const row = db.db.prepare('SELECT * FROM deliveries WHERE id = ? AND project_id = ?').get(id, requireProjectId(db))
    if (!row) throw fail('NOT_FOUND', 'delivery not found: ' + id)
    db.db.prepare('UPDATE deliveries SET last_error = ? WHERE id = ?').run(optionalText(input.error) ?? null, id)
    db.appendEvent({ kind: 'delivery/failed', sliceId: row.slice_id, subjectType: 'delivery', subjectId: id, payload: { error: optionalText(input.error) || undefined } })
    return mapDelivery(db.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(id))
  })
}

/**
 * 标记已合并并回写证据（A6）。
 *
 * 为什么必须回写证据而不是只改 deliveries：!72 / !69 的 merge sha 在 EV 里查不到，
 * 「这份证据对应哪次合并」只能靠人记。回写后，证据到提交的链路是可查询的。
 */
export function markDeliveryMerged(db, input = {}) {
  const mergeSha = requiredText(input.mergeSha, 'mergeSha')
  return db.tx(() => {
    const byId = optionalText(input.deliveryId)
    const sliceId = optionalText(input.sliceId)
    const row = byId
      ? db.db.prepare('SELECT * FROM deliveries WHERE id = ? AND project_id = ?').get(byId, requireProjectId(db))
      : db.db.prepare("SELECT * FROM deliveries WHERE project_id = ? AND slice_id = ? AND state = 'open'").get(requireProjectId(db), sliceId)
    if (!row) throw fail('NOT_FOUND', '没有可标记合并的交付链' + (byId ? '：' + byId : '（切片 ' + sliceId + ' 没有 open 交付链）'))
    if (row.state === 'merged' && row.merge_sha === mergeSha) return { delivery: mapDelivery(row), evidence: undefined, replayed: true }
    const at = nowIso()
    db.db.prepare("UPDATE deliveries SET state = 'merged', merge_sha = ?, merged_at = ? WHERE id = ?").run(mergeSha, at, row.id)
    const evidence = addEvidence(db, {
      sliceId: row.slice_id,
      kind: 'merge',
      uri: 'delivery/' + row.id,
      contentHash: mergeSha,
      mergeSha: mergeSha,
      resultSummary: '合并提交 ' + mergeSha + (row.pr_ref ? '（' + row.pr_ref + '）' : ''),
      createdBy: input.mergedBy ?? null,
    })
    db.appendEvent({
      kind: 'delivery/merged',
      sliceId: row.slice_id,
      subjectType: 'delivery',
      subjectId: row.id,
      actorSession: input.mergedBy ?? undefined,
      payload: { mergeSha: mergeSha, prRef: row.pr_ref || undefined, evidenceId: evidence ? evidence.id : undefined },
    })
    return { delivery: mapDelivery(db.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(row.id)), evidence: evidence }
  })
}

export function listEvidence(db, options = {}) {
  let sql = 'SELECT * FROM evidence WHERE project_id = ?'
  const params = [requireProjectId(db)]
  if (options.sliceId) { sql += ' AND slice_id = ?'; params.push(options.sliceId) }
  if (options.taskId) { sql += ' AND task_id = ?'; params.push(options.taskId) }
  if (options.kind) { sql += ' AND kind = ?'; params.push(options.kind) }
  sql += ' ORDER BY created_at DESC LIMIT ?'
  params.push(limitOf(options.limit, 100, 500))
  return db.db.prepare(sql).all(...params).map(mapEvidence)
}

// ---------------------------------------------------------------------------
// 产物 artifacts
// ---------------------------------------------------------------------------

export function getArtifact(db, artifactId) {
  if (!artifactId) return undefined
  const row = db.db.prepare('SELECT * FROM artifacts WHERE id = ? AND project_id = ?').get(artifactId, requireProjectId(db))
  return mapArtifact(row)
}

export function addArtifact(db, input = {}) {
  const projectId = requireProjectId(db)
  const kind = requiredText(input.kind, 'kind')
  const path = requiredText(input.path, 'path')
  const sliceId = input.sliceId ?? null
  if (sliceId) requireSlice(db, sliceId)
  const bytes = input.bytes === undefined || input.bytes === null ? null : Number(input.bytes)
  if (bytes !== null && (!Number.isFinite(bytes) || bytes < 0)) throw fail('INVALID', 'bytes 必须是非负数')
  // 一个事实一行：同 (project, kind, path) 只允许一条。理由同 addEvidence。
  const projectIdForDup = requireProjectId(db)
  const existingArtifact = db.db.prepare('SELECT id FROM artifacts WHERE project_id = ? AND kind = ? AND path = ?').get(projectIdForDup, kind, path)
  if (existingArtifact) {
    throw fail('DUPLICATE_ARTIFACT', '同一产物已登记（kind=' + kind + '，path=' + path + '）：' + existingArtifact.id + '。内容变更请更新该行或用 artifact_add 的新 kind。', { artifactId: existingArtifact.id, path: path, kind: kind })
  }
  return db.tx(() => {
    const id = newId('artifact')
    const at = nowIso()
    db.db.prepare('INSERT INTO artifacts(id, project_id, slice_id, kind, path, content_hash, bytes, metadata_json, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, projectId, sliceId, kind, path, input.contentHash ?? null, bytes, jsonText(asJsonField(input.metadata, {})), at)
    db.appendEvent({
      kind: 'artifact/add',
      sliceId: sliceId || undefined,
      subjectType: 'artifact',
      subjectId: id,
      payload: { kind: kind, path: path, contentHash: input.contentHash || undefined, bytes: bytes === null ? undefined : bytes },
    })
    return getArtifact(db, id)
  })
}

export function listArtifacts(db, options = {}) {
  let sql = 'SELECT * FROM artifacts WHERE project_id = ?'
  const params = [requireProjectId(db)]
  if (options.sliceId) { sql += ' AND slice_id = ?'; params.push(options.sliceId) }
  if (options.kind) { sql += ' AND kind = ?'; params.push(options.kind) }
  sql += ' ORDER BY created_at DESC LIMIT ?'
  params.push(limitOf(options.limit, 100, 500))
  return db.db.prepare(sql).all(...params).map(mapArtifact)
}
