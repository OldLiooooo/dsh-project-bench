// workbench/host/control-plane.js
// ADR-0009 §14 接线：把 application/domain 内核 + SQLite 仓储 + 对账器装配成一个控制平面。
// 职责：每个项目库一个 ControlPlane 实例，提供 delivery/assignment/dispatch/reconcile/control-room 用例；
//       对账器可定时/事件触发，低风险自动修复写审计事件，高风险落 control_decisions 待人拍板。
// 边界：不实现业务规则（在 domain/application），不直接调 DSH 内部 API（经 host 适配）。

import { createRepositories } from '../storage/repositories.js'
import { createDeliveryService } from '../application/delivery-service.js'
import { createAssignmentService } from '../application/assignment-service.js'
import { createDispatchService, assertDispatchModeSupported } from '../application/dispatch-service.js'
import { createPermissionService } from '../application/permission-service.js'
import { createChatService } from '../application/chat-service.js'
import { createReconciler } from '../reconcile/reconciler.js'
import { runMaintenance } from '../reconcile/maintenance.js'
import { buildControlProjection } from '../storage/projections.js'
import { buildControlRoomView } from '../ui/control-room.js'
import { makeDecision, decideDecision, expireDecision, mergeDuplicates, withdrawDecision, parseDecisionTime, deadlineState } from '../domain/decision.js'
import { domainError, CODES } from '../domain/errors.js'
import {
  resolveNow, getDecisionPolicy, readDecisionMeta, writeDecisionMeta, enrichDecision,
  classifyPendingDecision, makeApprovalRecord, staleError, resolveNewDecisionDeadline, makeInitialMeta,
} from './decision-policy.js'
import { makeGoal } from '../domain/project-goal.js'
import { makeWorkItem } from '../domain/work-item.js'
import { createBotRegistry } from '../bots/registry.js'
import { readGlobalBotProfiles, upsertGlobalBotProfile, removeGlobalBotProfile } from '../bots/profile-store.js'
import { parseJson } from './util.js'
import * as storeApi from './store.js'
import * as worktreeApi from '../workspaces/worktree.js'
import { acquireLease, releaseLease, getLease } from '../workspaces/lease.js'
import { getWorkspaceBinding, verifyWorkspace, listWorkspaceBindings, recoverHeldOrphanWorkspace } from '../application/workspace-admission.js'
import { listFailedDispatches } from './unified-dispatch.js'
import { setProjectionCursor, getProjectionCursor, replayEvents } from '../storage/events.js'
import { collectDeliveryMetrics } from '../application/metrics.js'
import { appendEvidence } from '../evidence/store.js'
import { effectiveVerification } from '../domain/delivery-unit.js'
import { createProvenanceAuthority } from '../application/delivery-provenance.js'
import { capacityServiceForDb } from './capacity-bridge.js'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { flushOutbox } from './wake-adapters.js'
import {
  listProjectBots, profileOfProjectBot, upsertProjectBot, getProjectBot,
  recordBotMainBinding, getActiveBindingForBot, listBotMainSessions, listAppointments, listBotBindings,
  getActiveAppointment, applyBotUnification, preflightBotUnification, PM_ROLE,
  reserveBotMainSession, completeBotMainProvisioning, abortBotMainProvisioning, abandonBotMainProvisioning, listPendingBotProvisioning,
  botExecutionConfig, botDisableImpact, updateBotRecord, appointPmBot,
  pmBotIdFor, ensureLegacyPmMapping,
} from './bot-membership.js'
import { invalidateActorCache } from './orchestration.js'
import { markSessionStartInjection } from './context.js'

const planes = new WeakMap() // db → ControlPlane（一个 ProjectDb 一个实例）
const BOT_PROFILES_META_KEY = 'bots.profiles'
const LEASE_TTL_MS = 300000

/** 读取当前项目旧 `deliveries` 表，映射成对账检查期望的 { id, state, mergeSha, prRef }。 */
function loadDeliveries(db) {
  try {
    return db.db.prepare('SELECT id, state, merge_sha, pr_ref FROM deliveries WHERE project_id=?').all(db.projectId)
      .map((r) => ({ id: r.id, state: r.state, mergeSha: r.merge_sha ?? null, prRef: r.pr_ref ?? null }))
  } catch { return [] }
}

/**
 * 投影游标消费（ADR-0009 §18）：从上次游标之后按 seq 升序重放事件（每批 ≤500），
 * 统计本轮消费的事件 kind 数、校验 seq 连续性；追平后把游标推进到 revision。
 * 积压超过 500 条时只推进到最后一条已重放事件，余下留到下一轮（真正分批消费）。
 */
function consumeProjectionCursor(db, name) {
  if (typeof db.revision !== 'function') return { cursor: undefined, from: 0, consumed: 0, gap: false, kinds: {} }
  const from = getProjectionCursor(db, name)
  const events = replayEvents(db, { afterSeq: from, limit: 500 })
  let prev = from
  let gap = false
  const kinds = {}
  for (const e of events) {
    const seq = Number(e.seq)
    if (seq !== prev + 1) gap = true
    prev = seq
    kinds[e.kind] = (kinds[e.kind] || 0) + 1
  }
  const rev = db.revision()
  const to = events.length < 500 ? rev : prev
  if (to !== from) setProjectionCursor(db, name, to)
  return { cursor: to, from, consumed: events.length, gap, kinds }
}

function mapDispatchRequestRow(row) {
  return {
    id: row.id, requestKey: row.request_key, payloadHash: row.payload_hash, mode: row.mode, targetBotId: row.target_bot_id || undefined,
    workItemId: row.work_item_id, deliveryUnitId: row.delivery_unit_id, status: row.status, chosenBotId: row.chosen_bot_id || undefined,
    sessionId: row.session_id || undefined, dshSessionId: row.dsh_session_id || undefined, result: parseJson(row.result_json, {}) || {},
    errorCode: row.error_code || undefined, errorMessage: row.error_message || undefined,
    hostConfirmedAt: row.host_confirmed_at || undefined, hostSessionRowId: row.host_session_row_id || undefined,
    createdAt: row.created_at, updatedAt: row.updated_at,
  }
}

function findDispatchSessionRow(db, req) {
  let row
  try {
    if (req.sessionId) row = storeApi.getSession(db, req.sessionId)
    if (!row && req.hostSessionRowId) row = storeApi.getSession(db, req.hostSessionRowId)
    if (!row && req.dshSessionId) row = storeApi.findSessionByDshId(db, req.dshSessionId)
    if (!row) {
      const hit = db.db.prepare('SELECT id FROM sessions WHERE project_id=? AND run_key=? ORDER BY started_at DESC LIMIT 1').get(db.projectId, 'unified:' + req.id)
      if (hit) row = storeApi.getSession(db, hit.id)
    }
  } catch { row = undefined }
  return row || undefined
}

/** 把 control_decisions 行映射成决策对象（data_json 是完整决策协议，行上的 status/irreversible 为准）。 */
function mapControlDecisionRow(row) {
  if (!row) return undefined
  const data = parseJson(row.data_json, {}) || {}
  return {
    ...data,
    id: row.id,
    projectId: row.project_id,
    kind: row.kind || data.kind,
    question: row.question || data.question,
    status: row.status,
    irreversible: Boolean(row.irreversible),
    createdAt: row.created_at || data.createdAt,
    decidedAt: row.decided_at || data.decidedAt,
  }
}

function readControlDecision(db, id) {
  const row = db.db.prepare('SELECT * FROM control_decisions WHERE id = ? AND project_id = ?').get(id, db.projectId)
  if (!row) return undefined
  return enrichDecision(mapControlDecisionRow(row), readDecisionMeta(db, 'control', id))
}

/**
 * 控制面到期落库（事务内）：与主账本共用 domain.expireDecision 与 classify 语义。
 * 高影响只 expired/cancelled，绝不自动通过；低风险默认值须显式授权，标 policy-default 不算人工批准。
 */
function persistControlExpiry(db, before, meta, now) {
  const policy = getDecisionPolicy(db)
  const next = expireDecision(before, now.iso)
  const base = meta || { version: 1, ledger: 'control', policyVersion: null, revision: 0, createdAt: before.createdAt || now.iso, updatedAt: now.iso, binding: null, defaultAuthorization: null, approval: null }
  const revision = Number(base.revision || 0) + 1
  const defaultApplied = next.defaultApplied === true
  const approval = defaultApplied
    ? makeApprovalRecord(policy, base, { nowIso: now.iso, nowMs: now.ms, source: 'policy-default', humanApproved: false, revision })
    : null
  const metaNext = {
    ...base, revision, updatedAt: now.iso, approval,
    lastTransition: {
      type: 'expired', at: now.iso, from: 'pending', to: next.status, revision, defaultApplied,
      defaultBlocked: next.defaultBlocked ?? null, humanApproved: false, approvalSource: defaultApplied ? 'policy-default' : null,
    },
  }
  const stored = {
    ...next, revision, approval, approvalValidUntil: approval ? approval.validUntil : null,
    approvalSource: approval ? approval.source : null, humanApproved: false,
    policyVersion: metaNext.policyVersion ?? base.policyVersion ?? null,
  }
  // 条件更新：只有 pending 行可转终态；并发竞争者只有一个 changes===1。
  const changes = db.db.prepare("UPDATE control_decisions SET status = ?, data_json = ?, decided_at = ? WHERE id = ? AND project_id = ? AND status = 'pending'")
    .run(next.status, JSON.stringify(stored), next.decidedAt ?? now.iso, before.id, db.projectId)
  if (Number(changes.changes) !== 1) return null
  writeDecisionMeta(db, 'control', before.id, metaNext)
  db.appendEvent({
    kind: 'control/decision-expired', at: now.iso, subjectType: 'control_decision', subjectId: before.id,
    payload: {
      decisionId: before.id, from: 'pending', to: next.status, defaultAction: before.defaultAction ?? null,
      answer: next.answer ?? null, decidedBy: next.decidedBy ?? null, defaultApplied,
      defaultBlocked: next.defaultBlocked ?? null, at: now.iso, now: now.iso, deadline: before.deadline ?? null,
      revision, humanApproved: false, approvalSource: defaultApplied ? 'policy-default' : null,
    },
  })
  return enrichDecision(stored, metaNext)
}

/** 从项目库读取已持久化的 BotProfile 列表（外部 Registry 来源之一：项目配置）。 */
export function loadBotProfiles(db) {
  try { return parseJson(db.getMeta(BOT_PROFILES_META_KEY), []) || [] } catch { return [] }
}

function persistBotProfiles(db, profiles) {
  try { db.setMeta(BOT_PROFILES_META_KEY, JSON.stringify(profiles)) } catch { /* 持久化失败不影响内存注册 */ }
}

/**
 * 获取/创建某项目的控制平面。
 * @param {ProjectDb} db
 * @param {object} options { botRegistry? }
 */
export function controlPlaneFor(db, options = {}) {
  if (planes.has(db)) return planes.get(db)
  const repos = createRepositories(db)
  const botRegistry = options.botRegistry || createBotRegistry()
  const profileStoreOptions = { dshHome: options.dshHome, profileDir: options.profileDir }
  // Registry 来源（ADR-0009 §23.1）：profile 级共享先加载，项目级同 id 覆盖全局。
  if (!options.botRegistry) {
    const globalProfiles = options.globalProfiles || readGlobalBotProfiles(profileStoreOptions)
    for (const profile of globalProfiles) {
      try { botRegistry.register(profile) } catch { /* 单条坏数据不影响其它 Bot */ }
    }
    for (const profile of loadBotProfiles(db)) {
      try { botRegistry.register(profile) } catch { /* 单条坏数据不影响其它 Bot */ }
    }
    // v18 项目成员目录是项目内 Bot 身份/配置的来源；全局同名只作模板，不覆盖项目记录。
    for (const row of listProjectBots(db)) {
      try {
        const profile = profileOfProjectBot(row)
        if (profile) botRegistry.register(profile)
      } catch { /* 单条坏数据不影响其它 Bot */ }
    }
  }
  const botSource = (id) => {
    if (loadBotProfiles(db).some((p) => p.id === id)) return 'project'
    if (readGlobalBotProfiles(profileStoreOptions).some((p) => p.id === id)) return 'global'
    return 'project'
  }
  // ADR-0014：本地签发/验证权威。密钥只落在项目库旁（测试为临时目录），不写进源码或文档。
  const provenanceKeyDir = options.keyDir || (db.file && db.file !== ':memory:'
    ? join(dirname(db.file), 'provenance')
    : join(tmpdir(), 'dsh-provenance-' + process.pid))
  const provenanceAuthority = options.provenanceAuthority || createProvenanceAuthority({
    keyDir: provenanceKeyDir,
    collectorTokens: options.collectorTokens,
    now: options.now,
  })
  const delivery = createDeliveryService(repos.deliveryUnits, {
    authority: provenanceAuthority,
    now: options.now,
    maxIntegrationAgeMs: options.maxIntegrationAgeMs,
  })
  const assignment = createAssignmentService(repos.assignments)
  const dispatch = createDispatchService({ botRegistry, assignmentService: assignment })
  const permission = createPermissionService({ botRegistry })
  const chat = createChatService(db, { botRegistry, flushOutbox: () => flushOutbox(db) })
  const bindWorktreeFn = typeof options.bindWorktree === 'function' ? options.bindWorktree : worktreeApi.bindWorktree
  /** 把晋级携带的临时证据落进权威 evidence 表（已存在 id 跳过；形状不完整时跳过不掩盖晋级结果）。 */
  const persistEvidenceList = (unitId, list) => {
    for (const ev of Array.isArray(list) ? list : []) {
      if (!ev || !ev.id) continue
      try {
        const exists = db.db.prepare('SELECT 1 FROM evidence WHERE id=? AND project_id=?').get(ev.id, db.projectId)
        if (exists) continue
        appendEvidence(db, {
          ...ev,
          id: ev.id, type: ev.type || 'test', sourceSystem: ev.sourceSystem || 'declared',
          criterionIds: ev.criterionIds || [], validity: ev.validity || 'unknown',
          deliveryUnitId: unitId, workItemId: ev.workItemId || null,
        })
      } catch { /* 证据形状不足以入库时跳过 */ }
    }
  }

  const plane = {
    db,
    repos,
    botRegistry,
    delivery,
    assignment,
    dispatch,
    permission,
    chat,

    /** 当前控制平面快照（Control Room 数据源）。 */
    snapshot() {
      const units = repos.deliveryUnits.list().map((u) => {
        // ADR-0014 派生投影：当前结论只由「当前指针 + 受信有效证据」推导；
        // SHA/标准/环境变化、撤销、重部署、回滚后旧结论一律不再算通过，历史 passed 只作展示。
        let effectiveV
        try { effectiveV = delivery.evaluateVerification(u) } catch (error) { effectiveV = { status: 'unknown', reasons: [String(error && error.message || error)] } }
        let effectiveI
        try { effectiveI = delivery.evaluateIntegration(u) } catch (error) { effectiveI = { status: 'unknown', releasable: false, reasons: [String(error && error.message || error)] } }
        let effectiveR
        try { effectiveR = delivery.evaluateRelease(u) } catch (error) { effectiveR = { status: 'unknown', verified: false, reasons: [String(error && error.message || error)] } }
        return {
          ...u,
          effectiveVerification: effectiveV.status,
          verificationReasons: effectiveV.reasons || [],
          currentVerificationId: effectiveV.verificationId || null,
          effectiveIntegration: effectiveI.status,
          integrationReasons: effectiveI.reasons || [],
          releasable: Boolean(effectiveI.releasable),
          effectiveRelease: effectiveR.status,
          releaseReasons: effectiveR.reasons || [],
          currentDeploymentId: effectiveR.deploymentId || null,
          currentPostCheckId: effectiveR.postCheckId || null,
        }
      })
      const runs = repos.assignments.listRuns()
      const proposals = [] // Bot 记忆提案走 memory 模块，按需由 HTTP 合并
      const anomalies = repos.anomalies.list('open')
      const decisions = repos.decisions.list('pending')
      const goals = repos.goals.list()
      const projection = buildControlProjection({ goals, units, runs, proposals, anomalies })
      const view = buildControlRoomView({ goals, units, runs, anomalies, decisions })
      let botSessions = []
      let appointments = []
      let botBindings = []
      let abnormalDispatches = []
      let failedDispatches = []
      let orphanedWorkspaces = []
      try {
        failedDispatches = listFailedDispatches(db)
      } catch { /* 旧库缺派单表或只读查询失败时保持空，不影响其它控制面数据 */ }
      try {
        orphanedWorkspaces = listWorkspaceBindings(db).filter((binding) => binding && binding.status === 'held-orphan').map((binding) => ({
          id: binding.id, status: binding.status, mode: binding.mode,
          path: binding.canonicalRoot || binding.worktreePath || binding.path || '',
          branch: binding.branchRef || binding.branch || null, owner: binding.owner || null,
          epoch: binding.lease && binding.lease.epoch !== undefined ? binding.lease.epoch : null,
          orphanReason: binding.orphanReason || 'WRITER_STOP_UNCONFIRMED', orphanedAt: binding.orphanedAt || null,
          orphanSessionId: binding.orphanSessionId || null, runId: binding.runId || null, unitId: binding.unitId || null,
          dirtyState: binding.dirtyState === true, unresolved: binding.unresolved === true,
        }))
      } catch { /* 旧库没有工作树绑定数据：保持空 */ }
      try {
        // 异常任务（unknown / host_confirmed）：供现有工作项详情展示占用原因、关联会话与人工恢复入口。
        abnormalDispatches = db.db.prepare("SELECT * FROM bot_dispatch_requests WHERE project_id=? AND status IN ('unknown','host_confirmed') ORDER BY updated_at DESC").all(db.projectId).map((row) => {
          const req = mapDispatchRequestRow(row)
          const related = findDispatchSessionRow(db, req)
          const wi = repos.workItems.get(req.workItemId)
          return {
            ...req, workItemTitle: wi ? wi.title : undefined,
            occupancyReason: req.errorMessage || (req.status === 'host_confirmed' ? '宿主已确认启动，但关联回填尚未完成' : '宿主启动结果未知，占用保留'),
            session: related ? { id: related.id, name: related.name, status: related.status, kind: related.kind, role: related.role || undefined, dshSessionId: related.dshSessionId, sliceId: related.sliceId || undefined, failureCode: related.failureCode || undefined, failureDetail: related.failureDetail || undefined } : null,
          }
        })
      } catch { /* 旧库没有 bot_dispatch_requests 时保持空 */ }
      try {
        botSessions = listBotMainSessions(db)
        appointments = listAppointments(db)
        botBindings = listBotBindings(db)
      } catch { /* 旧库尚未迁移时忽略统一读模型，保持旧快照可用 */ }
      // 投影游标：先消费上次游标之后的事件（增量重放校验），再记录本次消费结果。
      const consumption = consumeProjectionCursor(db, 'control-room')
      const cursor = consumption.cursor
      let metrics = null
      try { metrics = collectDeliveryMetrics(db) } catch { /* 指标聚合失败不影响快照 */ }
      let channels = []
      let schedules = []
      try { channels = chat.listChannels() } catch { /* 聊天表不可用不影响快照 */ }
      try { schedules = chat.listSchedules() } catch { /* 日程表不可用不影响快照 */ }
      // T44：在原工作项详情提供「预期 / 实际 / 证据 / 下一步」四段，不让用户跨页拼事实。这里只派生展示，不写库。
      const allWorkItems = repos.workItems.list()
      const workItemDetails = {}
      for (const w of allWorkItems) {
        try {
          const unit = units.find((u) => u.id === w.deliveryUnitId) || null
          const wRuns = runs.filter((r) => String(r.workItemId || r.work_item_id || '') === String(w.id))
          const lastRun = wRuns[wRuns.length - 1] || null
          let evRows = []
          try {
            evRows = db.db.prepare('SELECT id, kind, result_summary, source, validity, commit_sha FROM evidence WHERE project_id = ? AND work_item_id = ? ORDER BY created_at DESC LIMIT 5').all(db.projectId, w.id)
              .map((e) => ({ id: e.id, kind: e.kind, summary: String(e.result_summary || '').slice(0, 180), source: e.source || 'unknown', validity: e.validity || 'unknown', commitSha: e.commit_sha || null }))
          } catch { evRows = [] }
          const abnormal = abnormalDispatches.some((a) => a.workItemId === w.id)
          const verification = unit ? (unit.effectiveVerification || unit.state?.verification || 'unknown') : 'unknown'
          const next = abnormal
            ? '先重新核对宿主实际状态，再决定释放占用或恢复关联；未知结果不得直接重派。'
            : w.status === 'pending'
              ? '核对验收标准与工作树范围后，通过统一派单选定负责人；不会自动回落到 PM 根目录。'
              : (w.status === 'done' || w.status === 'review')
                ? (verification === 'passed' ? '等待合入/发布前即时复核；旧验证不得跨部署复用。' : '等待独立 QA 复验并留下可核验的 observed 证据；自述证据只展示不计通过。')
                : '等待执行收工并提交宿主回执与证据；启动成功不等于任务完成。'
          workItemDetails[w.id] = {
            expected: { title: w.title || w.id, type: w.type || 'implement', acceptanceCriteria: Array.isArray(unit?.acceptanceCriteria) ? unit.acceptanceCriteria : [], criteriaRevision: unit?.criteriaRevision ?? unit?.facts?.criteriaRevision ?? null },
            actual: { workItemStatus: w.status || 'unknown', runs: wRuns.slice(-3).map((r) => ({ id: r.id || r.runId || null, botId: r.botId || r.ownerBotId || null, status: r.status || 'unknown' })), verification, integration: unit?.effectiveIntegration || 'unknown', release: unit?.effectiveRelease || 'unknown' },
            evidence: evRows,
            next,
            abnormalDispatch: abnormal,
          }
        } catch (error) { workItemDetails[w.id] = { expected: { title: w.title || w.id }, actual: { workItemStatus: w.status || 'unknown' }, evidence: [], next: '详情读取失败：先核对原记录，未知不等于正常。', error: String(error && error.message || error).slice(0, 180) } }
      }
      // 任职/绑定可能在 plane 创建之后经 HTTP/迁移写入；快照前把新增项目成员补进内存 Registry。
      for (const row of listProjectBots(db)) {
        try {
          const profile = profileOfProjectBot(row)
          if (profile && !botRegistry.get(profile.id)) botRegistry.register(profile)
        } catch { /* 单条资料问题不影响快照 */ }
      }
      return {
        projection, view,
        // 供面板直接使用的原始列表（面板不直接查表，只消费接口字段）。
        goals, units, runs, anomalies, decisions,
        bots: botRegistry.list().map((b) => {
          const member = getProjectBot(db, b.id)
          const config = member && member.config ? member.config : {}
          return {
            ...b, source: botSource(b.id),
            projectMember: Boolean(member), appointments: appointments.filter((a) => a.status === 'active' && a.botId === b.id).map((a) => a.role),
            rolePrompt: typeof config.rolePrompt === 'string' ? config.rolePrompt : '',
            configVersion: Number(config.configVersion || 1), legacyPmSessionId: member && member.legacyPmSessionId || undefined,
          }
        }),
        workItems: allWorkItems,
        workItemDetails,
        abnormalDispatches, failedDispatches, orphanedWorkspaces,
        pendingBotProvisioning: (() => { try { return listPendingBotProvisioning(db) } catch { return [] } })(),
        botSessions, appointments, botBindings,
        scheduler: {
          mode: db.getMeta('scheduler.mode') === 'unified' ? 'unified' : 'legacy',
          parallelSameBot: db.getMeta('execution.parallelSameBot') === 'true',
        },
        workPolicy: { parallelSameBot: db.getMeta('execution.parallelSameBot') === 'true' },
        channels, schedules,
        cursor,
        cursorConsumed: consumption.consumed,
        cursorGap: consumption.gap,
        metrics,
      }
    },

    /**
     * 绑定 Bot 主会话（DSH Session → bot_id）：一个 Bot 最多一个 active 主会话。
     *
     * P0：重复提交同一个 DSH ID 是幂等的；已有绑定换成另一个 DSH ID 必须走显式重建，
     * 且要带上调用方确认过的旧 ID。自动重绑不再覆盖旧行：旧行保留原 dsh_session_id 并归档，
     * 新行通过 context 指回旧行；重建与归档在同一事务内完成。
     */
    bindBotSession(input) {
      const botId = String(input && input.botId || '')
      const dshSessionId = String(input && input.dshSessionId || '')
      if (!botId || !dshSessionId) throw new Error('bindBotSession 需要 botId 与 dshSessionId')
      botRegistry.assertKnown(botId)
      const rebuildExisting = input.rebuildExisting === true
      const expectedDshSessionId = String(input.expectedDshSessionId || '')
      if (rebuildExisting && !expectedDshSessionId) {
        throw domainError('INVALID', '显式重建 Bot 会话必须提供 expectedDshSessionId', { botId })
      }
      const rows = db.db.prepare("SELECT * FROM sessions WHERE project_id=? AND kind='bot' AND status='active'").all(db.projectId)
      const matches = rows.filter((r) => parseJson(r.context_json, {}).botId === botId)
      if (matches.length > 1) {
        throw domainError('CONFLICT', 'Bot ' + botId + ' 存在多个 active 主会话绑定，需先对账，不能自动选择或新建', {
          botId, sessionIds: matches.map((r) => r.id),
        })
      }
      const existing = matches[0]
      if (existing) {
        const currentDshSessionId = existing.dsh_session_id || ''
        if (!rebuildExisting) {
          if (currentDshSessionId === dshSessionId) {
            recordBotMainBinding(db, { botId, sessionId: existing.id, dshSessionId })
            return storeApi.findSessionByDshId(db, dshSessionId) || storeApi.getSession(db, existing.id)
          }
          throw domainError('CONFLICT', 'Bot ' + botId + ' 已绑定其他主会话；要继续使用请重新打开，失效后必须显式重建', {
            botId, boundDshSessionId: currentDshSessionId, requestedDshSessionId: dshSessionId,
          })
        }
        // 显式重建被重复提交（双击/响应丢失后的重试）：同一目标已是当前绑定，直接返回，不再制造会话行。
        if (dshSessionId === currentDshSessionId) {
          recordBotMainBinding(db, { botId, sessionId: existing.id, dshSessionId })
          return storeApi.getSession(db, existing.id)
        }
        if (currentDshSessionId !== expectedDshSessionId) {
          throw domainError('CONFLICT', 'Bot ' + botId + ' 的绑定已变化，拒绝按旧状态重建', {
            botId, boundDshSessionId: currentDshSessionId, expectedDshSessionId, requestedDshSessionId: dshSessionId,
          })
        }
        const collision = db.db.prepare('SELECT id, kind FROM sessions WHERE project_id=? AND dsh_session_id=?').get(db.projectId, dshSessionId)
        if (collision) {
          throw domainError('CONFLICT', '目标 DSH 会话已绑定到其他项目会话记录，不能重复使用', {
            botId, dshSessionId, sessionId: collision.id, kind: collision.kind,
          })
        }
        return db.tx(() => {
          const previousContext = parseJson(existing.context_json, {})
          storeApi.endSession(db, { id: existing.id, status: 'ended' })
          const created = storeApi.createSession(db, {
            kind: 'bot', name: 'Bot主会话-' + botId, role: 'bot-main', dshSessionId,
            context: {
              botId, botRole: 'main', replacesSessionId: existing.id,
              previousDshSessionId: currentDshSessionId,
            },
          })
          recordBotMainBinding(db, {
            botId, sessionId: created.id, dshSessionId,
            rebuildExisting: true, expectedSessionId: existing.id,
          })
          storeApi.updateSession(db, {
            id: existing.id,
            context: {
              ...previousContext, botId, botRole: 'main', archived: true,
              archivedReason: 'bot session rebuilt', supersededBySessionId: created.id,
              supersededByDshSessionId: dshSessionId,
            },
          })
          db.appendEvent({
            kind: 'session/rebind', subjectType: 'session', subjectId: created.id,
            actorSession: dshSessionId,
            payload: {
              botId, fromSessionId: existing.id, fromDshSessionId: currentDshSessionId,
              toSessionId: created.id, toDshSessionId: dshSessionId, reason: 'explicit-rebuild',
            },
          })
          return created
        })
      }
      if (rebuildExisting) {
        throw domainError('CONFLICT', 'Bot ' + botId + ' 当前没有可重建的主会话绑定', {
          botId, expectedDshSessionId, requestedDshSessionId: dshSessionId,
        })
      }
      return db.tx(() => {
        const created = storeApi.createSession(db, {
          kind: 'bot', name: 'Bot主会话-' + botId, role: 'bot-main',
          dshSessionId, context: { botId, botRole: 'main' },
        })
        recordBotMainBinding(db, { botId, sessionId: created.id, dshSessionId })
        return created
      })
    },

    /** 给交付单元绑定受控 worktree（验证后写入 facts.worktree，供 implementation=complete 晋级使用）。 */
    bindUnitWorktree(input) {
      const unitId = String(input && input.unitId || '')
      const unit = unitId ? repos.deliveryUnits.get(unitId) : undefined
      if (!unit) throw new Error('交付单元不存在：' + unitId)
      const binding = bindWorktreeFn({
        absolutePath: input.absolutePath,
        branch: input.branch,
        baselineSha: input.baselineSha,
        grantedPaths: Array.isArray(input.grantedPaths) ? input.grantedPaths : [],
        deliveryUnitId: unitId,
        workItemId: input.workItemId,
      })
      try { repos.workspaces.saveBinding({ ...binding, runId: input.runId }) } catch { /* 绑定表写失败不影响事实记录 */ }
      delivery.recordFacts(unitId, { worktree: binding })
      return binding
    },

    provenanceAuthority,

    /** 更新晋级事实（不直接改状态；SHA/标准/环境变化会让旧验证/集成结论自然失效）。 */
    recordFacts(unitId, facts) {
      return db.tx(() => delivery.recordFacts(unitId, facts))
    },

    /** 晋级 + 持久化随行证据：HTTP/面板入口统一走这里（事实、证据、状态投影、审计同一事务）。 */
    advanceUnit(unitId, axis, to, options = {}) {
      return db.tx(() => {
        const result = delivery.advance(unitId, axis, to, options)
        persistEvidenceList(unitId, result.unit && result.unit.evidence)
        return result
      })
    },

    /** ADR-0014 验收轮次（同事务：证据/轮次/状态/审计）。 */
    recordVerification(unitId, input = {}) {
      return db.tx(() => {
        if (Array.isArray(input.evidence)) persistEvidenceList(unitId, input.evidence)
        return delivery.recordVerification(unitId, input)
      })
    },
    revokeVerification(unitId, verificationId, meta = {}) {
      return db.tx(() => delivery.revokeVerification(unitId, verificationId, meta))
    },
    status(unitId) {
      return delivery.status(unitId)
    },
    evaluateVerification(unitId) {
      return delivery.evaluateVerification(typeof unitId === 'string' ? repos.deliveryUnits.get(unitId) : unitId)
    },
    recordIntegration(unitId, input = {}) {
      return db.tx(() => delivery.recordIntegration(unitId, input))
    },
    evaluateIntegration(unitId) {
      return delivery.evaluateIntegration(typeof unitId === 'string' ? repos.deliveryUnits.get(unitId) : unitId)
    },
    recordBuild(unitId, input = {}) {
      return db.tx(() => delivery.recordBuild(unitId, input))
    },
    recordDeployment(unitId, input = {}) {
      return db.tx(() => delivery.recordDeployment(unitId, input))
    },
    recordPostCheck(unitId, input = {}) {
      return db.tx(() => {
        if (Array.isArray(input.evidence)) persistEvidenceList(unitId, input.evidence)
        return delivery.recordPostCheck(unitId, input)
      })
    },
    evaluateRelease(unitId) {
      return delivery.evaluateRelease(typeof unitId === 'string' ? repos.deliveryUnits.get(unitId) : unitId)
    },
    /** 追加一条证据到权威 evidence 表（测试/宿主录入 observed 证据用；仍须验签才有效）。 */
    recordEvidence(unitId, evidence) {
      return db.tx(() => appendEvidence(db, { ...evidence, deliveryUnitId: unitId }))
    },

    /**
     * 派单：若 task 未显式给 worktree，则沿用交付单元已绑定的受控 worktree。
     * 工作树有 absolutePath 时先取写入租约（ADR-0009 §8）：同树并发派单被他人持有时抛 LEASE_HELD；
     * 成功后把租约 epoch 记到返回结果与 run 数据里。
     */
    dispatchTask(task) {
      const t = { ...(task || {}), projectId: db.projectId }
      // T32/R14：项目显式开启受限写时，旧同步入口没有工具面/声明/执行守卫证明，也没有
      // 当前版本的正常验收结果；必须在任何租约/幂等重放/宿主调用前失败关闭，不能静默跑普通任务。
      if (db.getMeta('execution.restrictedWrite') === '1') {
        throw domainError('RESTRICTED_WRITE_UNAVAILABLE', '受限写能力尚未通过新的隔离真实宿主验收；旧 dispatchTask 不得退回普通 Worker', { path: 'legacy-dispatchTask', reason: 'RESTRICTED_TOOL_SURFACE_NOT_CONFIRMED' })
      }
      // I4：项目一旦启用 unified，旧同步直派入口彻底关闭（只允许统一服务一条可写调度路径）。
      if (db.getMeta('scheduler.mode') === 'unified') {
        throw domainError('LEGACY_PATH_DISABLED', '项目已启用统一调度，旧直接派单入口已停用；请使用统一派单入口', { path: 'legacy-dispatchTask', scheduler: 'unified' })
      }
      // T27/T30：旧同步派单不经过容量账本的 reserve/attempt/settle 生命周期。容量账本启用后必须失败关闭，
      // 不能允许 legacy 路径绕过共享并发/预算硬上限；迁移到 unified 统一派单后再受门控制。未启用账本的历史项目不受影响。
      let legacyCapacity = null
      try { legacyCapacity = capacityServiceForDb(db, options.capacityService ? { capacityService: options.capacityService } : {}) } catch { legacyCapacity = { unavailable: true } }
      if (legacyCapacity) {
        throw domainError('LEGACY_PATH_UNSUPPORTED_WITH_CAPACITY', '共享容量账本已启用：旧非统一 dispatchTask 没有容量预留/结算生命周期，拒绝绕过直接派单；请把项目迁移到 unified 统一派单', {
          path: 'legacy-dispatchTask', scheduler: db.getMeta('scheduler.mode') || 'legacy', reason: 'CAPACITY_REQUIRES_UNIFIED_DISPATCH',
        })
      }
      // 先把不支持的派单模式挡在租约/幂等重放之前：拒绝的点名请求不应消耗 epoch 或伪装成功。
      assertDispatchModeSupported(t)
      // ADR-0013/T05 W0：legacy 同步入口也只接受经写前核实的 confirmed 工作树绑定；
      // 旧 unit.worktree / 目录字符串 / 只传 dshSessionId 都不能再自动创建写 Run，更不能回落到 PM 根。
      const bindingId = String(t.workspaceId || t.workspaceAdmissionId || '')
      if (!bindingId) {
        throw domainError('WORKSPACE_UNCONFIRMED', '旧派单入口缺少已确认的工作树准入证明；请走统一派单或先完成工作树 admission', {
          reason: 'WORKSPACE_ADMISSION_MISSING', path: 'legacy-dispatchTask', workItemId: t.workItemId || null,
        })
      }
      const binding = getWorkspaceBinding(db, bindingId)
      if (!binding || binding.projectId !== db.projectId) {
        throw domainError('WORKSPACE_UNCONFIRMED', '旧派单入口的工作树绑定不存在或不属于当前项目', { reason: 'WORKSPACE_BINDING_MISSING', workspaceId: bindingId, path: 'legacy-dispatchTask' })
      }
      if (binding.mode !== 'read-write') {
        throw domainError('WORKSPACE_UNCONFIRMED', '旧写派单只能使用 read-write 绑定；只读快照不能创建写 Run', { reason: 'BINDING_NOT_WRITABLE', workspaceId: binding.id, mode: binding.mode })
      }
      if (t.workItemId && binding.workItemId && binding.workItemId !== String(t.workItemId)) {
        throw domainError('WORKSPACE_UNCONFIRMED', '工作树绑定属于其它工作项，不能跨项复用写资格', { reason: 'WORKSPACE_WORKITEM_MISMATCH', workspaceId: binding.id, boundWorkItemId: binding.workItemId, workItemId: t.workItemId })
      }
      if (t.deliveryUnitId && binding.unitId !== String(t.deliveryUnitId)) {
        throw domainError('WORKSPACE_UNCONFIRMED', '工作树绑定不属于指定交付单元', { reason: 'WORKSPACE_UNIT_MISMATCH', workspaceId: binding.id, boundUnitId: binding.unitId, deliveryUnitId: t.deliveryUnitId })
      }
      const legacyPath = (t.worktree && (t.worktree.absolutePath || t.worktree.root || t.worktree.path)) || t.worktreePath
      if (legacyPath && String(legacyPath).replace(/[\\/]+$/, '').toLowerCase() !== String(binding.canonicalRoot).replace(/[\\/]+$/, '').toLowerCase()) {
        throw domainError('WORKSPACE_UNCONFIRMED', '调用方给的工作树路径与已确认绑定不一致，拒绝切换目录', { reason: 'WORKTREE_BINDING_MISMATCH', workspaceId: binding.id, requestedPath: legacyPath, boundRoot: binding.canonicalRoot })
      }
      const admissionCheck = verifyWorkspace(db, binding.id, { phase: 'legacy-dispatch' })
      if (!admissionCheck.ok || !admissionCheck.binding || !admissionCheck.binding.verified) {
        throw domainError('WORKSPACE_UNCONFIRMED', '旧派单入口写前复核失败：工作树已漂移/未确认', {
          reason: 'WORKSPACE_NOT_CONFIRMED', workspaceId: binding.id, causes: admissionCheck.reasons || [admissionCheck.status], path: 'legacy-dispatchTask',
        })
      }
      const confirmed = admissionCheck.binding
      t.workspaceId = confirmed.id
      t.worktree = { ...(t.worktree && typeof t.worktree === 'object' ? t.worktree : {}), ...confirmed, absolutePath: confirmed.canonicalRoot, root: confirmed.canonicalRoot, verified: true, unresolved: false, headSha: confirmed.lastObservedHeadSha || confirmed.baselineSha }
      if (!t.worktree.grantedPaths || t.worktree.grantedPaths.length === 0) t.worktree.grantedPaths = confirmed.grantedPaths || []
      // 幂等派单：同 key 已存在时直接重放已有 Run/Assignment，不再获取租约（避免 epoch 递增副作用）。
      if (t.idempotencyKey && repos.assignments && typeof repos.assignments.getByKey === 'function') {
        const existingId = repos.assignments.getByKey(t.idempotencyKey)
        if (existingId) return dispatch.dispatch(t)
      }
      const worktreePath = t.worktree && (t.worktree.absolutePath || t.worktree.root || t.worktree.path)
      if (!worktreePath) return dispatch.dispatch(t)
      // 同一物理租约的持有者是准入写者（confirmed.owner）；旧入口不能另造一个内存 owner 覆盖/争抢它。
      const owner = String(confirmed.owner || ('run:' + (t.workItemId || t.deliveryUnitId || 'unknown')))
      const before = getLease(worktreePath)
      const heldBySelfBefore = Boolean(before && before.owner === owner)
      const acquired = acquireLease(worktreePath, { owner, epoch: confirmed.lease && confirmed.lease.epoch, ttlMs: LEASE_TTL_MS })
      if (!acquired.ok) {
        throw domainError('LEASE_HELD', '工作树 ' + worktreePath + ' 的写入租约被 ' + acquired.holder + ' 持有', {
          worktree: worktreePath, owner, holder: acquired.holder,
        })
      }
      const lease = { worktree: worktreePath, owner, epoch: acquired.epoch }
      try {
        const result = dispatch.dispatch(t)
        result.lease = lease
        if (result.run) {
          result.run.leaseEpoch = lease.epoch
          try { repos.assignments.saveRun(result.run) } catch { /* 租约已拿到；run 落盘失败不掩盖派单结果 */ }
        }
        return result
      } catch (error) {
        // 派单失败且此前并非自己持有：归还本次刚获取的租约，避免泄漏。
        if (!heldBySelfBefore) { try { releaseLease(worktreePath, owner) } catch { /* 释放失败不掩盖原始错误 */ } }
        throw error
      }
    },

    /** 释放工作树写入租约（仅持有者；返回 { ok } 或 { ok:false, reason:'not-holder' }）。 */
    releaseWorktreeLease(worktreePath, owner) {
      return releaseLease(worktreePath, owner)
    },

    /** 新建 ProjectGoal（产品目标，进度分母）。 */
    createGoal(input) {
      if (!input || !input.title) throw new Error('createGoal 需要 title')
      const goal = makeGoal({ projectId: db.projectId, title: String(input.title), scope: input.scope, outcome: input.outcome })
      repos.goals.save(goal)
      return goal
    },

    /** 新建 WorkItem（挂到某交付单元）。 */
    createWorkItem(input) {
      const item = makeWorkItem({
        deliveryUnitId: input && input.deliveryUnitId,
        title: input && input.title,
        type: input && input.type,
      })
      repos.workItems.save({ ...item, projectId: db.projectId })
      return item
    },

    /** 新建 DeliveryUnit（面板/工具入口）。 */
    createUnit(input) {
      if (!input || !input.title) throw new Error('createUnit 需要 title')
      const unit = delivery.createUnit({
        projectId: db.projectId,
        title: String(input.title),
        goalId: input.goalId || undefined,
        acceptanceCriteria: Array.isArray(input.acceptanceCriteria) ? input.acceptanceCriteria : [],
      })
      if (input.goalId) {
        try { repos.goals.attachUnit(String(input.goalId), unit.id) } catch { /* 目标不存在不影响建单元 */ }
      }
      return unit
    },

    /**
     * 读取控制面决策（附 revision/policyVersion/binding/approval 使用期限）。
     * @param {string} [status] pending|decided|cancelled|expired
     */
    listDecisions(status) {
      const rows = status
        ? db.db.prepare('SELECT * FROM control_decisions WHERE project_id = ? AND status = ? ORDER BY created_at ASC, id ASC').all(db.projectId, status)
        : db.db.prepare('SELECT * FROM control_decisions WHERE project_id = ? ORDER BY created_at ASC, id ASC').all(db.projectId)
      return rows.map((row) => enrichDecision(mapControlDecisionRow(row), readDecisionMeta(db, 'control', row.id)))
    },

    /** 读取单条控制面决策（附 revision）。 */
    getDecision(id) {
      return readControlDecision(db, String(id || ''))
    },

    /**
     * 正常创建一条控制面待决策（非手工写库）：项目由当前库确定，期限与范围由服务端签发，
     * 与 reconcile 升级决策、decideDecision/expireDecisions 共用同一策略。任何校验失败均零写入。
     */
    createDecision(input = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw domainError(CODES.INVALID, '创建决策需要对象输入')
      if (input.status !== undefined && input.status !== 'pending') throw domainError(CODES.INVALID, '新决策只能为 pending')
      return db.tx(() => {
        const now = resolveNow(db)
        const draft = {
          ...input, projectId: db.projectId, createdAt: now.iso, status: 'pending',
          kind: input.kind || 'product-behavior', options: Array.isArray(input.options) ? input.options : [],
          irreversible: input.irreversible === true || input.reversible === false,
          defaultAction: input.defaultAction || 'none',
        }
        draft.deadline = resolveNewDecisionDeadline(db, input, draft, now)
        const decision = makeDecision(draft)
        const meta = makeInitialMeta('control', decision, draft, now)
        repos.decisions.save(decision)
        writeDecisionMeta(db, 'control', decision.id, meta)
        db.appendEvent({ kind: 'control/decision-created', at: now.iso, subjectType: 'control_decision', subjectId: decision.id,
          payload: { question: decision.question, kind: decision.kind, deadline: decision.deadline, revision: meta.revision, policyVersion: meta.policyVersion } })
        return enrichDecision(decision, meta)
      })
    },

    /**
     * 裁决一条待决策（面板人拍板；ADR-0015 双账本守卫）：
     * - 事务内取服务端时钟；now >= deadline → 先落 expired + 一条事件，提交后再抛 DECISION_EXPIRED；
     * - pending + expectedRevision + 状态 CAS，竞争最多一个赢家且只有赢家写一条 control/decision 事件；
     * - 高影响/不可逆必须 confirmed=true（控制面二次确认）；缺期限/旧批准缺范围/选项漂移 → DECISION_STALE。
     */
    decideDecision(input) {
      const id = String(input && input.id || '')
      if (!id) throw domainError(CODES.INVALID, 'decideDecision 需要 id', { reason: 'DECISION_ID_REQUIRED' })
      // 人工裁决理由：可选、不参与自动决策；只做长度边界与去首尾空白，绝不接受非字符串被隐式转成对象文本。
      const rawRationale = input.rationale
      if (rawRationale !== undefined && rawRationale !== null && typeof rawRationale !== 'string') throw domainError(CODES.INVALID, '裁决理由必须是文本（rationale）', { field: 'rationale' })
      const rationaleText = typeof rawRationale === 'string' ? rawRationale.trim() : ''
      if (rationaleText.length > 2000) throw domainError(CODES.INVALID, '裁决理由过长（最多2000字符）', { field: 'rationale', maxLength: 2000 })
      const rationale = rationaleText || null
      let outcome = null
      db.tx(() => {
        const now = resolveNow(db, input.now)
        const row = db.db.prepare('SELECT * FROM control_decisions WHERE id = ? AND project_id = ?').get(id, db.projectId)
        if (!row) { outcome = { ok: false, error: domainError(CODES.NOT_FOUND, '决策不存在：' + id, { decisionId: id }) }; return }
        const meta = readDecisionMeta(db, 'control', id)
        const before = enrichDecision(mapControlDecisionRow(row), meta)
        if (before.status === 'expired') {
          outcome = { ok: false, error: domainError(CODES.DECISION_EXPIRED, '决策已过期，不能再裁决：' + id, { decisionId: id, status: 'expired', deadline: before.deadline ?? null, now: now.iso, revision: before.revision }) }
          return
        }
        if (before.status !== 'pending') {
          const supplied = input.expectedRevision !== undefined ? input.expectedRevision : input.expected_revision
          const staleRevision = supplied !== undefined && supplied !== null && Number(supplied) !== before.revision
          outcome = { ok: false, error: domainError(CODES.CONFLICT, '决策已是 ' + before.status + '，不能再裁决：' + id, { decisionId: id, status: before.status, revision: before.revision, ...(staleRevision ? { reason: 'REVISION_CONFLICT', expectedRevision: Number(supplied) } : {}) }) }
          return
        }
        const expectedRaw = input.expectedRevision !== undefined ? input.expectedRevision : input.expected_revision
        if (expectedRaw !== undefined && expectedRaw !== null) {
          const expected = Number(expectedRaw)
          if (!Number.isInteger(expected) || expected < 0) { outcome = { ok: false, error: domainError(CODES.INVALID, 'expectedRevision 必须是非负整数', { field: 'expectedRevision' }) }; return }
          if (expected !== before.revision) {
            outcome = { ok: false, error: domainError(CODES.CONFLICT, '决策已被更新（期望 revision ' + expected + '，当前 ' + before.revision + '），请刷新后重试', { reason: 'REVISION_CONFLICT', decisionId: id, expectedRevision: expected, currentRevision: before.revision }) }
            return
          }
        }
        const classification = classifyPendingDecision({ decision: before, meta, nowMs: now.ms, approvalLike: true })
        if (classification.action === 'expire') {
          const next = persistControlExpiry(db, before, meta, now)
          if (!next) { outcome = { ok: false, error: domainError(CODES.CONFLICT, '决策状态已被并发修改：' + id, { decisionId: id }) }; return }
          const details = {
            decisionId: id, status: next.status, deadline: before.deadline ?? null, now: now.iso, revision: next.revision,
            expired: true, defaultApplied: next.defaultApplied === true, defaultBlocked: next.defaultBlocked ?? null, requiresResubmit: true,
          }
          outcome = { ok: false, expired: true, decision: next, error: domainError(CODES.DECISION_EXPIRED, '决策已到答复截止时间（now >= deadline），已过期，不能再裁决：' + id, details) }
          return
        }
        if (classification.action === 'reject') {
          outcome = { ok: false, error: classification.code === CODES.DECISION_STALE ? staleError(classification.reason, { ...(classification.details || {}), decisionId: id }) : domainError(classification.code, classification.message, classification.details) }
          return
        }
        // 缺期限/非法/旧缺范围先要求重提；只有有效决策才进入二次确认，避免把应重提的旧批准误报为缺确认。
        if (classification.highImpact && input.confirmed !== true) {
          outcome = { ok: false, error: domainError(CODES.CONFIRM_REQUIRED, '不可逆或高影响决策必须明确二次确认（confirmed=true）', { reason: 'CONFIRM_REQUIRED', decisionId: id }) }
          return
        }
        let next
        try {
          next = decideDecision(before, { answer: input.answer, decidedBy: input.decidedBy || 'human', confirmed: input.confirmed === true, at: now.iso })
        } catch (error) { outcome = { ok: false, error }; return }
        const policy = getDecisionPolicy(db)
        const base = meta || { version: 1, ledger: 'control', policyVersion: null, revision: 0, createdAt: before.createdAt || now.iso, updatedAt: now.iso, binding: null, defaultAuthorization: null, approval: null }
        const revision = Number(base.revision || 0) + 1
        const approval = makeApprovalRecord(policy, base, { nowIso: now.iso, nowMs: now.ms, source: 'human', humanApproved: true, revision })
        const metaNext = {
          ...base, revision, updatedAt: now.iso, policyVersion: base.policyVersion || policy.policyVersion, approval,
          lastTransition: { type: 'decided', at: now.iso, from: 'pending', to: 'decided', revision, decidedBy: next.decidedBy, answer: next.answer, confirmed: true, humanApproved: true },
        }
        const stored = { ...next, revision, approval, approvalValidUntil: approval.validUntil, approvalSource: 'human', humanApproved: true, policyVersion: metaNext.policyVersion, rationale }
        const changes = db.db.prepare("UPDATE control_decisions SET status = ?, data_json = ?, decided_at = ? WHERE id = ? AND project_id = ? AND status = 'pending'")
          .run('decided', JSON.stringify(stored), now.iso, id, db.projectId)
        if (Number(changes.changes) !== 1) { outcome = { ok: false, error: domainError(CODES.CONFLICT, '决策状态已被并发修改：' + id, { decisionId: id }) }; return }
        writeDecisionMeta(db, 'control', id, metaNext)
        db.appendEvent({
          kind: 'control/decision', at: now.iso, subjectType: 'control_decision', subjectId: id,
          payload: { answer: stored.answer, decidedBy: stored.decidedBy, confirmed: true, revision, at: now.iso, approvalSource: 'human', approvalValidUntil: approval.validUntil, humanApproved: true, deadline: before.deadline ?? null, rationale },
        })
        outcome = { ok: true, decision: enrichDecision(stored, metaNext) }
      })
      if (!outcome.ok) throw outcome.error
      return outcome.decision
    },

    /**
     * 决策到期扫描（控制面）：服务端时钟；每条独立 BEGIN IMMEDIATE 事务，按截止时间升序（无效/无期限最后）稳定扫描。
     * 与 decideDecision 共用 classify/expire 规则：扫描先后不改变结果；每条至多一次状态转换 + 一条事件。
     * @param {string|number|Date} [now] 仅内部/测试显式注入；省略用服务端时钟/真实时间；非法时间直接拒绝零写入。
     */
    expireDecisions(now) {
      const effective = resolveNow(db, now)
      const rows = db.db.prepare("SELECT * FROM control_decisions WHERE project_id = ? AND status = 'pending'").all(db.projectId)
      const ranked = rows.map((row) => {
        const d = mapControlDecisionRow(row)
        const ms = parseDecisionTime(d.deadline)
        return { id: d.id, ms, valid: ms !== null, createdAt: d.createdAt || '', }
      }).sort((a, b) => {
        if (a.valid !== b.valid) return a.valid ? -1 : 1
        if (a.valid && b.valid && a.ms !== b.ms) return a.ms - b.ms
        if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      })
      const changed = []
      for (const item of ranked) {
        let next = null
        db.tx(() => {
          const row = db.db.prepare("SELECT * FROM control_decisions WHERE id = ? AND project_id = ? AND status = 'pending'").get(item.id, db.projectId)
          if (!row) return
          const meta = readDecisionMeta(db, 'control', item.id)
          const before = enrichDecision(mapControlDecisionRow(row), meta)
          const time = deadlineState(before, effective.ms)
          if (time.state !== 'expired') return
          next = persistControlExpiry(db, before, meta, effective)
        })
        if (next) changed.push(next)
      }
      return changed
    },

    /**
     * 合并同类 pending 决策（同 project+kind+question，ADR-0009 §13）：保留第一条，
     * 其余用 withdrawDecision 置 cancelled 并在 data 记 mergedInto；返回 { kept, merged }。
     */
    mergeDuplicateDecisions() {
      const pending = repos.decisions.list('pending').filter((d) => d && d.status === 'pending')
      const { decisions: kept, merged } = mergeDuplicates(pending)
      const done = []
      for (const m of merged) {
        const found = pending.find((d) => d.id === m.id)
        if (!found) continue
        let next
        try { next = withdrawDecision(found, { by: 'merge-duplicate', at: new Date().toISOString() }) } catch { continue }
        next = { ...next, mergedInto: m.into }
        repos.decisions.save(next)
        try { db.appendEvent({ kind: 'control/decision-merged', subjectType: 'control_decision', subjectId: m.id, payload: { mergedInto: m.into } }) } catch { /* */ }
        done.push({ id: m.id, mergedInto: m.into })
      }
      return { kept, merged: done }
    },

    /**
     * 跑一轮对账：结果落 reconcile_anomalies；低风险自动修复（由 reconciler 的 onFix 写回）；
     * 高风险升级的决策落 control_decisions 待人拍板。
     */
    async reconcile(externalFacts = {}) {
      const recorder = createReconciler({
        loadState: async () => {
          // 对账前先刷新每个已绑定工作树的真实 git 事实（HEAD/分支/授权路径），
          // 否则 Git 产生新提交后旧验收仍会被当成有效（审计 P1-2）。
          const units = repos.deliveryUnits.list().map((u) => {
            const wt = u.worktree
            if (!wt || !wt.absolutePath) return u
            try {
              const refreshed = bindWorktreeFn({
                absolutePath: wt.absolutePath, branch: wt.branch, baselineSha: wt.baselineSha,
                grantedPaths: Array.isArray(wt.grantedPaths) ? wt.grantedPaths : [],
                deliveryUnitId: u.id, workItemId: wt.workItemId, createdAt: wt.createdAt,
              })
              const nextHead = refreshed.headSha || refreshed.commitSha || null
              const changed = refreshed.verified !== wt.verified || refreshed.unresolved !== wt.unresolved
                || (nextHead && (nextHead !== wt.headSha || nextHead !== wt.commitSha))
                || (nextHead && u.facts && u.facts.currentSha !== nextHead)
              if (changed) {
                delivery.recordFacts(u.id, { worktree: refreshed, ...(nextHead ? { currentSha: nextHead } : {}) })
                return repos.deliveryUnits.get(u.id) || u
              }
            } catch { /* 刷新失败保持原绑定 */ }
            return u
          })
          return {
            units,
            deliveries: loadDeliveries(db), // 读当前项目旧 deliveries 表，映射为检查期望的形状
            runs: repos.assignments.listRuns(),
          }
        },
        facts: externalFacts.facts || {},
        onFix: (anomaly, patch) => {
          // 低风险修复必须真实落库，否则 tryAutoFix 会当作失败（不虚报 fixed）。
          if (patch.worktree) {
            const unitId = (anomaly.evidence && anomaly.evidence.unitId) || anomaly.subject
            const unit = unitId ? repos.deliveryUnits.get(unitId) : undefined
            if (!unit) throw new Error('找不到要修复的交付单元：' + String(unitId || ''))
            delivery.recordFacts(unitId, { worktree: patch.worktree })
            try { db.appendEvent({ kind: 'reconcile/fix', subjectType: 'delivery_unit', subjectId: unitId, payload: { anomaly: anomaly.check, patch } }) } catch { /* */ }
          }
          if (patch.deliveryMergeSha) {
            const id = (anomaly.evidence && anomaly.evidence.deliveryId) || anomaly.subject
            if (!id) throw new Error('缺少要回填 merge SHA 的 delivery 标识')
            const info = db.db.prepare('UPDATE deliveries SET merge_sha=? WHERE id=? AND project_id=?').run(String(patch.deliveryMergeSha), String(id), db.projectId)
            if (!info || Number(info.changes) === 0) throw new Error('找不到要回填 merge SHA 的 delivery：' + id)
            try { db.appendEvent({ kind: 'reconcile/fix', subjectType: 'delivery', subjectId: id, payload: { anomaly: anomaly.check, patch } }) } catch { /* */ }
          }
        },
        audit: (entry) => {
          try { db.appendEvent({ kind: 'reconcile/audit', payload: entry }) } catch { /* */ }
        },
      })
      const result = await recorder.reconcile()
      // 持久化异常：已自动修复的标 resolved（不再以 open 呈现），其余保持 open。
      const fixedIds = new Set(result.fixed.map((f) => f.anomaly && f.anomaly.id).filter(Boolean))
      for (const a of result.anomalies) {
        if (fixedIds.has(a.id)) {
          try { repos.anomalies.save({ ...a, status: 'resolved', resolvedAt: result.at, createdAt: result.at }) } catch { /* */ }
          try { repos.anomalies.resolve(a.id) } catch { /* */ }
          continue
        }
        repos.anomalies.save({ ...a, status: 'open', createdAt: result.at })
      }
      // 升级决策按异常幂等：同一异常重复对账不重复建待决策。
      const existingDecisions = repos.decisions.list()
      for (const d of result.decisions) {
        const anomalyId = d.anomaly && d.anomaly.id ? d.anomaly.id : 'unknown'
        const decisionId = 'dec-anomaly-' + anomalyId
        const dup = existingDecisions.some((x) => x.id === decisionId
          || (x.status === 'pending' && x.kind === d.decision.kind && x.question === d.decision.question))
        if (dup) continue
        // 服务端建单必须同时签发答复期限与策略范围；否则对账异常单只能看不能裁决，或绕过旧批准守卫。
        const createdNow = resolveNow(db, externalFacts && externalFacts.now)
        const createdInput = {
          id: decisionId, projectId: db.projectId, kind: d.decision.kind, question: d.decision.question,
          consequences: d.decision.consequences, evidenceIds: d.decision.evidenceIds,
          options: Array.isArray(d.decision.options) ? d.decision.options : [], recommended: d.decision.recommended,
          irreversible: d.decision.irreversible === true, subjectId: anomalyId, targetRef: 'project:' + db.projectId,
          requestedAction: 'review-anomaly', blockingScope: 'anomaly:' + anomalyId,
          intentRevision: 1, criteriaRevision: 1,
        }
        createdInput.deadline = resolveNewDecisionDeadline(db, d.decision, createdInput, createdNow)
        const created = makeDecision(createdInput)
        let meta = makeInitialMeta('control', created, { ...createdInput, subjectId: anomalyId, targetRef: 'project:' + db.projectId, requestedAction: 'review-anomaly', blockingScope: 'anomaly:' + anomalyId, intentRevision: 1, criteriaRevision: 1, evidenceRefs: created.evidenceIds || [] }, createdNow)
        repos.decisions.save(created)
        writeDecisionMeta(db, 'control', decisionId, meta)
        existingDecisions.push(enrichDecision(created, meta))
      }
      // 对账投影游标：消费上次游标之后的事件并记录本轮消费结果。
      const consumption = consumeProjectionCursor(db, 'reconcile')
      result.cursor = consumption.cursor
      result.cursorConsumed = consumption.consumed
      result.cursorGap = consumption.gap
      return result
    },

    /** 关闭/解决一条异常（人确认后）。 */
    resolveAnomaly(id) { repos.anomalies.resolve(id) },

    /** 注入 Bot Profile（来自外部 registry / 面板）；同时持久化到 project_meta，重启后自动加载。只写项目级列表。 */
    registerBot(profile) {
      const record = botRegistry.register(profile)
      const existing = loadBotProfiles(db)
      const idx = existing.findIndex((p) => p.id === record.id)
      const next = idx >= 0 ? existing.map((p, i) => (i === idx ? record : p)) : [...existing, record]
      persistBotProfiles(db, next)
      // v18：同一份资料投影到项目成员目录；能力/模型仍由 BotProfile 权威提供。
      upsertProjectBot(db, { ...record, source: 'project' })
      return record
    },

    /** 注册/更新 profile 级共享 BotProfile（所有项目可见；项目同名 id 可覆盖）。 */
    registerGlobalBot(profile) {
      const record = botRegistry.register(profile)
      upsertGlobalBotProfile(record, profileStoreOptions)
      return record
    },

    /** 从 profile 级共享 Registry 移除；若项目级存在同名 id 则回退到项目级，否则从内存注销。 */
    removeGlobalBot(id) {
      const botId = String(id || '')
      const result = removeGlobalBotProfile(botId, profileStoreOptions)
      const projectProfile = loadBotProfiles(db).find((p) => p.id === botId)
      if (projectProfile) {
        try { botRegistry.register(projectProfile) } catch { /* 项目级回退失败不阻断 */ }
      } else {
        botRegistry.unregister(botId)
      }
      return { ...result, bot: botRegistry.get(botId) }
    },

    /** I3：读取某 Bot 对下一次安全边界生效的执行配置（模型计划/人格/能力/策略版本）。 */
    botConfig(botId) { return botExecutionConfig(db, botId) },

    /** I3：停用影响预览。 */
    botImpact(botId) { return botDisableImpact(db, botId) },

    /**
     * I3：统一 Bot 设置入口。只开放宿主实际会读取的字段：
     * displayName / capabilities / globalPolicy / roles / modelPlan / rolePrompt / status。
     * 稳定 botId 不可改；每次配置更新递增 configVersion；撤权/停用立即作用到 Registry 与 actor 解析。
     */
    updateBot(input) {
      const botId = String(input && input.botId || '')
      const before = getProjectBot(db, botId)
      if (!before) throw domainError(CODES.NOT_FOUND, 'Bot 不存在：' + botId)
      const rawBefore = db.db.prepare('SELECT * FROM project_bots WHERE project_id=? AND bot_id=?').get(db.projectId, botId)
      const oldProfile = botRegistry.get(botId)
      let updated
      try {
        updated = updateBotRecord(db, input)
        const profile = profileOfProjectBot(db.db.prepare('SELECT * FROM project_bots WHERE project_id=? AND bot_id=?').get(db.projectId, botId))
        botRegistry.register(profile)
      } catch (error) {
        // 校验失败保持原资料/原权限，不留下 DB 改了而 Registry 没改的半状态。
        db.db.prepare('UPDATE project_bots SET display_name=?, status=?, config_json=?, updated_at=? WHERE project_id=? AND bot_id=?')
          .run(rawBefore.display_name, rawBefore.status, rawBefore.config_json, rawBefore.updated_at, db.projectId, botId)
        if (oldProfile) botRegistry.register(oldProfile)
        throw error
      }
      const changedFields = Object.keys(input.profile && typeof input.profile === 'object' ? input.profile : input).filter((key) => key !== 'botId' && key !== 'id')
      db.appendEvent({
        kind: 'bot/config-updated', subjectType: 'project_bot', subjectId: botId,
        payload: {
          botId, changedFields, configVersion: updated.config.configVersion, fromStatus: before.status, toStatus: updated.status,
          effective: updated.status === 'disabled' ? 'immediate' : 'next-safe-boundary',
        },
      })
      return updated
    },

    /**
     * I8：把全局 Bot 模板按 PM/用户的决定一键加入当前项目。只复制模板资料，不改全局模板；
     * 加入前仍不是项目成员，不能派单；加入后按项目级资料独立配置，不自动获 PM 任职。
     */
    adoptGlobalBot(botId) {
      const id = String(botId || '')
      if (!id) throw domainError(CODES.INVALID, '缺少 Bot ID')
      const existing = getProjectBot(db, id)
      if (existing) return { joined: false, alreadyMember: true, bot: existing }
      const source = botRegistry.get(id)
      if (!source) throw domainError(CODES.NOT_FOUND, '全局 Bot 模板不存在：' + id, { botId: id })
      const member = upsertProjectBot(db, {
        id, displayName: source.displayName || id, source: 'global-template', status: source.status === 'disabled' ? 'disabled' : 'active',
        roles: source.roles || [], capabilities: source.capabilities || [], modelPlan: source.modelPlan, globalPolicy: source.globalPolicy || {}, createdAt: source.createdAt,
      })
      try { botRegistry.register(profileOfProjectBot(db.db.prepare('SELECT * FROM project_bots WHERE project_id=? AND bot_id=?').get(db.projectId, id))) } catch { /* Registry 同步失败由下次快照补齐 */ }
      db.appendEvent({ kind: 'bot/joined-from-template', subjectType: 'project_bot', subjectId: id, payload: { botId: id, templateId: id, source: 'global-template' } })
      return { joined: true, alreadyMember: false, bot: member }
    },

    /** I3：更换 PM Bot（事务切任职/撤旧权/保留旧 Bot 记忆）；不等于更换会话。 */
    appointPm(input) {
      const result = appointPmBot(db, input || {})
      if (result.changed) {
        invalidateActorCache(result.previousDshSessionId)
        invalidateActorCache(result.newDshSessionId)
      }
      return result
    },

    /** I1：服务端预留 Bot 主会话创建权（不调用宿主；同一 Bot 同时只允许一个预留/有效绑定）。 */
    reserveBotSession(input) {
      const requestedBotId = String(input && input.botId || '')
      // 兼容旧项目：用户首次从新入口打开唯一有效的旧 PM 时，才惰性建立稳定成员映射；不批量改历史。
      if (!botRegistry.get(requestedBotId) && requestedBotId === pmBotIdFor(db.projectId) && !getProjectBot(db, requestedBotId)) {
        const legacyPm = storeApi.listSessions(db, { kind: 'pm', status: 'active' })
        if (legacyPm.length === 1) {
          ensureLegacyPmMapping(db, legacyPm[0])
          const profile = profileOfProjectBot(getProjectBot(db, requestedBotId))
          if (profile) botRegistry.register(profile)
        }
      }
      botRegistry.assertKnown(requestedBotId)
      return reserveBotMainSession(db, {
        botId: input.botId, rebuildExisting: input.rebuildExisting === true,
        expectedDshSessionId: input.expectedDshSessionId,
      })
    },

    /** I1：宿主创建后的版本化回写；credential 来自 reserve，重复回调只确认已有结果。 */
    completeBotSession(input) {
      const result = completeBotMainProvisioning(db, input)
      // 新主会话不是经旧 /pm 或 project-office 钩子登记的；这里补首步项目上下文标记并清 actor 缓存。
      try { if (result && result.session && result.session.dshSessionId) markSessionStartInjection(result.session.dshSessionId, undefined) } catch { /* 标记失败不阻断回写 */ }
      try { if (result && result.session && result.session.dshSessionId) invalidateActorCache(result.session.dshSessionId) } catch { /* 缓存失效失败不影响结果 */ }
      return result
    },

    /** I1：宿主创建失败/超时后释放本次预留。 */
    abortBotSession(input) { return abortBotMainProvisioning(db, input) },

    /** 过期预留的显式人工释放：必须确认宿主没有创建并记录确认人/凭据；不自动执行。 */
    abandonBotProvisioning(input) {
      return abandonBotMainProvisioning(db, input || {})
    },

    /** held-orphan 工作树的显式人工恢复：只由已验证操作者确认旧写者已停后释放；不改工作树文件。 */
    recoverHeldOrphanWorkspace(input) {
      const settings = input || {}
      return recoverHeldOrphanWorkspace(db, settings.workspaceId || settings.id, {
        confirmed: settings.confirmed === true, actor: settings.actor, evidenceRef: settings.evidenceRef, note: settings.note,
      })
    },

    /** I1：旧项目 Bot 统一映射的只读盘点（零写入、零宿主调用）。 */
    preflightBotUnification() { return preflightBotUnification(db) },

    /** I1：显式版本化迁移；默认干跑，apply=true 且 expectedRevision 一致才提交。 */
    migrateBotUnification(options = {}) { return applyBotUnification(db, options) },

    /** 白名单内的维护型自动修复（rebuild-fts / regenerate-projections）。 */
    runMaintenance(kind) { return runMaintenance(kind, db) },
  }
  planes.set(db, plane)
  return plane
}

/** 清空缓存（测试用）。 */
export function resetControlPlanes() { /* WeakMap 无法清空；测试针对新 db 实例即可 */ }
