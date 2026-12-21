// workbench/host/control-http.js
// ADR-0009 §11/§14：工程控制平面的 HTTP 人入口（Control Room / 对账 / 决策 / Delivery）。
// 全部操作经 control-plane 用例，不直接写核心表。

import { controlPlaneFor } from './control-plane.js'
import { migrateLegacyProject } from '../storage/legacy-migration.js'
import { schedulerMode, setSchedulerMode, dispatchFromControlApi, schedulerAudit, workPolicy, setWorkPolicy, recheckUnifiedDispatch, resolveUnknownDispatch, listDispatchExceptions } from './unified-dispatch.js'

/** GET /control-room：Control Room 视图 + 投影。 */
export function handleControlRoomGet(db, sendJson) {
  const plane = controlPlaneFor(db)
  sendJson(200, { ok: true, ...plane.snapshot() })
}

/** GET /anomalies：对账异常列表。 */
export function handleAnomaliesGet(db, params, sendJson) {
  const plane = controlPlaneFor(db)
  sendJson(200, { anomalies: plane.repos.anomalies.list(params.status) })
}

/** GET /deliveries：DeliveryUnit 列表。 */
export function handleDeliveriesGet(db, sendJson) {
  const plane = controlPlaneFor(db)
  sendJson(200, { units: plane.repos.deliveryUnits.list() })
}

/**
 * POST /control：action = reconcile | resolve-anomaly | advance | register-bot | dispatch | 频道/日程/唤醒管理。
 * requestContext 可由真实 HTTP 传输层注入已认证主体 { operator, request }；缺省时才回退 body.operator，
 * 无论来源如何，wake 管理操作都必须再经注入的 reviewAuthorizer 明确放行（未配置即 403）。
 */
export async function handleControlPost(db, body, sendJson, sendError, requestContext = undefined) {
  const plane = controlPlaneFor(db)
  const action = String(body.action || '')
  const principal = requestContext && typeof requestContext === 'object' ? requestContext : null
  const operator = principal && Object.prototype.hasOwnProperty.call(principal, 'operator') ? principal.operator : body.operator
  const authorizationRequest = principal ? principal.request : undefined
  try {
    if (action === 'reconcile') {
      const result = await plane.reconcile(body.externalFacts || {})
      return sendJson(200, { ok: true, summary: result.summary, anomalies: result.anomalies.length })
    }
    if (action === 'resolve-anomaly') {
      plane.resolveAnomaly(String(body.id || ''))
      return sendJson(200, { ok: true })
    }
    if (action === 'register-bot') {
      const bot = plane.registerBot(body.profile || {})
      return sendJson(200, { ok: true, bot })
    }
    if (action === 'register-global-bot') {
      const bot = plane.registerGlobalBot(body.profile || {})
      return sendJson(200, { ok: true, bot })
    }
    if (action === 'remove-global-bot') {
      const result = plane.removeGlobalBot(body.id)
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'advance') {
      // delivery.advance 第 4 参是 options（含 facts/override/at），不是裸 facts。
      const opts = Object.assign({}, body.options || {})
      const facts = body.facts || (body.options && body.options.facts) || {}
      opts.facts = facts
      const result = (plane.advanceUnit || plane.delivery.advance).call(plane, body.unitId, body.axis, body.to, opts)
      return sendJson(200, { ok: true, state: result.unit.state, changed: result.changed })
    }
    if (action === 'dispatch') {
      // 项目归属只取已验证的项目库上下文；请求体里的 projectId 不能改写实际归属。
      const task = { ...(body.task || {}), projectId: db.projectId }
      if (schedulerMode(db) === 'unified') {
        // I2：先持久意图→宿主启动隔离会话→回填真实 DSH ID；运行期没有 live PM 时零写库拒绝。
        const routed = await dispatchFromControlApi(db, task)
        if (routed.delegated === 'unified') {
          const result = routed.result
          return sendJson(200, {
            ok: true, mode: result.mode, chosen: result.chosen, run: result.run, assignment: result.assignment,
            session: result.session, created: result.created, replayed: result.replayed === true, request: result.request,
            flow: { risk: result.result && result.result.risk, independentQA: result.result && result.result.kind === 'qa' },
          })
        }
      }
      // legacy 项目保持原同步入口；unified 项目绝不会回落到这里双派。
      const result = (plane.dispatchTask || plane.dispatch.dispatch).call(plane, task)
      return sendJson(200, { ok: true, mode: result.mode || 'auto', chosen: result.chosen, run: result.run, created: result.created, flow: result.flow })
    }
    if (action === 'bind-worktree') {
      const binding = plane.bindUnitWorktree({
        unitId: body.unitId, absolutePath: body.absolutePath, branch: body.branch,
        baselineSha: body.baselineSha, grantedPaths: body.grantedPaths, workItemId: body.workItemId, runId: body.runId,
      })
      return sendJson(200, { ok: true, binding })
    }
    if (action === 'bind-bot-session') {
      const session = plane.bindBotSession({
        botId: body.botId, dshSessionId: body.dshSessionId,
        rebuildExisting: body.rebuildExisting === true,
        expectedDshSessionId: body.expectedDshSessionId,
      })
      return sendJson(200, { ok: true, session })
    }
    if (action === 'list-dispatch-exceptions') {
      return sendJson(200, { ok: true, exceptions: listDispatchExceptions(db) })
    }
    if (action === 'recheck-dispatch') {
      const result = await recheckUnifiedDispatch(db, String(body.requestKey || body.requestId || ''))
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'resolve-dispatch') {
      const result = resolveUnknownDispatch(db, { requestKey: String(body.requestKey || body.requestId || ''), decision: body.decision, by: body.by || 'human' })
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'scheduler-audit') {
      return sendJson(200, { ok: true, audit: schedulerAudit(db) })
    }
    if (action === 'scheduler-mode') {
      const result = setSchedulerMode(db, {
        mode: body.mode, expectedMode: body.expectedMode, confirmed: body.confirmed === true, reason: body.reason,
      })
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'update-bot') {
      const profileInput = body.profile && typeof body.profile === 'object' ? body.profile : body
      const bot = plane.updateBot({ botId: body.botId || profileInput.id || profileInput.botId, profile: profileInput })
      return sendJson(200, { ok: true, bot, config: plane.botConfig(bot.id) })
    }
    if (action === 'set-work-policy') {
      // PM 决策的并行策略：只有 unified 模式可调；写审计事件。
      if (schedulerMode(db) !== 'unified') throw Object.assign(new Error('legacy 项目不适用新的并行策略；请先启用统一调度'), { code: 'MISSING_PREREQUISITE', status: 403 })
      const result = setWorkPolicy(db, { parallelSameBot: body.parallelSameBot === true, by: body.by || 'pm', reason: body.reason })
      return sendJson(200, { ok: true, ...result, policy: workPolicy(db) })
    }
    if (action === 'join-bot-from-template') {
      const joined = plane.adoptGlobalBot(String(body.botId || ''))
      return sendJson(200, { ok: true, ...joined })
    }
    if (action === 'bot-disable-impact') {
      return sendJson(200, { ok: true, impact: plane.botImpact(String(body.botId || '')) })
    }
    if (action === 'appoint-pm') {
      const result = plane.appointPm({ botId: body.botId, appointedBy: body.appointedBy || 'panel-user' })
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'reserve-bot-session') {
      const reservation = plane.reserveBotSession({
        botId: body.botId, rebuildExisting: body.rebuildExisting === true,
        expectedDshSessionId: body.expectedDshSessionId,
      })
      return sendJson(200, { ok: true, reservation })
    }
    if (action === 'complete-bot-session') {
      const result = plane.completeBotSession({
        botId: body.botId, credential: body.credential, dshSessionId: body.dshSessionId,
      })
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'abort-bot-session') {
      const result = plane.abortBotSession({ botId: body.botId, credential: body.credential, reason: body.reason })
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'abandon-bot-provisioning') {
      // 仅显式人工确认宿主未创建时可释放过期预留；确认人取自认证上下文，不信任 body.operator。
      const confirmedBy = String(operator || '').trim() || (authorizationRequest && authorizationRequest.authenticatedOwner === true ? 'authenticated-owner' : '')
      if (!confirmedBy) throw Object.assign(new Error('释放预留需要已验证的宿主所有者确认。'), { code: 'PERMISSION_DENIED', status: 403 })
      const result = plane.abandonBotProvisioning({
        botId: body.botId, expectedBindingId: body.expectedBindingId, confirmedNotCreated: body.confirmedNotCreated === true,
        actor: confirmedBy, evidenceRef: body.evidenceRef, reason: body.reason,
      })
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'recover-orphan-workspace') {
      // 高影响人工恢复：只接受已验证所有者；确认人取认证上下文，不信任 body.actor。
      const confirmedBy = String(operator || '').trim() || (authorizationRequest && authorizationRequest.authenticatedOwner === true ? 'authenticated-owner' : '')
      if (!confirmedBy) throw Object.assign(new Error('释放 held-orphan 工作树需要已验证的宿主所有者确认。'), { code: 'PERMISSION_DENIED', status: 403 })
      const result = plane.recoverHeldOrphanWorkspace({
        workspaceId: String(body.workspaceId || body.id || ''), confirmed: body.confirmed === true, actor: confirmedBy,
        note: String(body.note || body.reason || '面板操作者确认：已核对旧执行进程已停止').slice(0, 500),
        evidenceRef: body.evidenceRef,
      })
      if (!result || result.ok !== true) {
        const error = Object.assign(new Error('还无法释放这个工作树占用：' + String((result && result.reason) || '状态未确认')),
          { code: 'WORKSPACE_ORPHAN_NOT_RECOVERED', status: 409, details: { reason: result && result.reason, status: result && result.status } })
        throw error
      }
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'bot-unification-preflight') {
      return sendJson(200, { ok: true, preflight: plane.preflightBotUnification() })
    }
    if (action === 'migrate-bot-unification') {
      // 默认干跑；只有显式 apply=true 且携带 preflight 版本才可能写入。
      const result = plane.migrateBotUnification({
        apply: body.apply === true, dryRun: body.dryRun,
        expectedRevision: body.expectedRevision === undefined ? undefined : Number(body.expectedRevision),
      })
      return sendJson(200, { ok: true, result })
    }
    if (action === 'maintenance') {
      const result = plane.runMaintenance(String(body.kind || ''))
      return sendJson(200, { ok: true, result })
    }
    if (action === 'create-unit') {
      const unit = plane.createUnit({ title: body.title, goalId: body.goalId, acceptanceCriteria: body.acceptanceCriteria })
      return sendJson(200, { ok: true, unit })
    }
    if (action === 'create-goal') {
      const goal = plane.createGoal({ title: body.title, scope: body.scope, outcome: body.outcome })
      return sendJson(200, { ok: true, goal })
    }
    if (action === 'create-work-item') {
      const item = plane.createWorkItem({ deliveryUnitId: body.deliveryUnitId, title: body.title, type: body.type })
      return sendJson(200, { ok: true, workItem: item })
    }
    if (action === 'create-decision') {
      // 仅服务端签发的决策可推进：期限、revision、策略范围在控制面写入，客户端不能自带 projectId/status/createdAt。
      const decision = plane.createDecision({
        title: body.title, question: body.question, options: body.options, recommended: body.recommended,
        kind: body.kind, irreversible: body.irreversible === true, consequences: body.consequences,
        deadline: body.deadline, defaultAction: body.defaultAction, defaultAuthorization: body.defaultAuthorization,
        evidenceRefs: body.evidenceRefs, subjectId: body.subjectId, targetRef: body.targetRef,
        requestedAction: body.requestedAction, blockingScope: body.blockingScope,
        intentRevision: body.intentRevision, criteriaRevision: body.criteriaRevision,
      })
      return sendJson(200, { ok: true, decision })
    }
    if (action === 'decide') {
      // 高影响/不可逆须二次确认；expectedRevision 可选但提供即严格 CAS；时间只取服务端时钟，不信任调用方。
      const decision = plane.decideDecision({
        id: body.id, answer: body.answer, decidedBy: body.decidedBy, rationale: body.rationale,
        confirmed: body.confirmed === true, expectedRevision: body.expectedRevision,
      })
      return sendJson(200, { ok: true, decision })
    }
    if (action === 'expire-decisions') {
      // 到期扫描只使用服务端时钟/注入时钟；请求体里的 now 不能改写判定时间。
      const changed = plane.expireDecisions()
      return sendJson(200, { ok: true, changed })
    }
    if (action === 'merge-decisions') {
      const result = plane.mergeDuplicateDecisions()
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'migrate-legacy') {
      const result = migrateLegacyProject(db, body.options || {})
      return sendJson(200, { ok: true, result })
    }
    // ---- ADR-0010：频道 / 群聊 / 日程 ----
    if (action === 'create-channel') {
      const channel = plane.chat.createChannel({
        name: body.name, kind: body.kind, purpose: body.purpose,
        members: body.members, createdBy: body.createdBy || 'panel',
      })
      return sendJson(200, { ok: true, channel })
    }
    if (action === 'add-channel-member') {
      const member = plane.chat.addMember({ channelId: body.channelId, memberType: body.memberType, memberId: body.memberId, role: body.role })
      return sendJson(200, { ok: true, member })
    }
    if (action === 'post-message') {
      // HTTP 已鉴权的是人类/本地系统入口，不允许凭请求体冒充 Bot；Bot 回复走自动回写/受控服务路径。
      const senderType = body.senderType === 'system' ? 'system' : 'human'
      const result = plane.chat.postMessage({
        channelId: body.channelId, senderType, senderId: body.senderId || 'panel',
        content: body.content, mentions: body.mentions, replyTo: body.replyTo,
        // 显式联动参数沿真实入口贯通：root/hop/maxBudget/maxHops 供服务端权威账本核对（Bot 根校验在服务层）。
        rootEventId: body.rootEventId, hop: body.hop, linkage: body.linkage,
        maxBudget: body.maxBudget, maxHops: body.maxHops,
      })
      return sendJson(200, { ok: true, message: result.message, wakeTargets: result.wakeTargets, wakeSuppressed: result.wakeSuppressed, linkage: result.linkage })
    }
    if (action === 'list-messages') {
      const messages = plane.chat.listMessages({ channelId: body.channelId, limit: body.limit, before: body.before })
      return sendJson(200, { ok: true, messages })
    }
    if (action === 'list-thread') {
      const thread = plane.chat.listThread({ channelId: body.channelId, rootMessageId: body.rootMessageId })
      return sendJson(200, { ok: true, root: thread.root, replies: thread.replies })
    }
    if (action === 'mark-read') {
      const read = plane.chat.markRead({ channelId: body.channelId, memberType: body.memberType || 'human', memberId: body.memberId || 'panel', messageId: body.messageId, at: body.at })
      return sendJson(200, { ok: true, read })
    }
    if (action === 'list-reads') {
      const reads = plane.chat.listReads(String(body.channelId || ''))
      return sendJson(200, { ok: true, reads })
    }
    if (action === 'create-schedule') {
      const schedule = plane.chat.createSchedule({
        name: body.name, botId: body.botId, prompt: body.prompt, kind: body.kind,
        cron: body.cron, runAt: body.runAt, channelId: body.channelId, timezone: body.timezone,
        highImpact: body.highImpact, irreversible: body.irreversible, impactLevel: body.impactLevel,
        riskLevel: body.riskLevel, impact: body.impact, category: body.category, tags: body.tags, labels: body.labels,
        backlogLimit: body.backlogLimit ?? body.maxBacklog,
        createdBy: body.createdBy || 'panel',
      })
      return sendJson(200, { ok: true, schedule })
    }
    if (action === 'edit-schedule' || action === 'update-schedule') {
      // 编辑只在服务端校验并重新计算计划版本/下一次触发；客户端不能传 planVersion/status/nextRunAt。
      const { action: _ignoredAction, id: _ignoredId, patch: nestedPatch, operator: _ignoredOperator, ...rest } = body
      const patch = nestedPatch && typeof nestedPatch === 'object' ? nestedPatch : rest
      // 服务端时钟：HTTP 请求体的 now 不能把日程改到未来/过去；测试用可控时钟应直接调用服务方法注入。
      const schedule = plane.chat.editSchedule(String(body.id || ''), patch, new Date())
      return sendJson(200, { ok: true, schedule })
    }
    if (action === 'pause-schedule') {
      const schedule = plane.chat.pauseSchedule(String(body.id || ''), body.reason || 'manual')
      return sendJson(200, { ok: true, schedule })
    }
    if (action === 'resume-schedule') {
      const schedule = plane.chat.resumeSchedule(String(body.id || ''), new Date())
      return sendJson(200, { ok: true, schedule })
    }
    if (action === 'cancel-schedule') {
      const schedule = plane.chat.cancelSchedule(String(body.id || ''))
      return sendJson(200, { ok: true, schedule })
    }
    if (action === 'tick-schedules') {
      const result = plane.chat.tickSchedules({ limit: body.limit, maxCatchUp: body.maxCatchUp ?? body.catchUpLimit ?? body.maxBacklog })
      return sendJson(200, { ok: true, ...result })
    }
    // ---- ADR-0016 T24/T26：wake 投递/人工核对/显式恢复（真实导出，经 reviewAuthorizer 鉴权） ----
    if (action === 'list-wake-deliveries') {
      const result = plane.chat.listWakeDeliveries({ operator, request: authorizationRequest, status: body.status, sessionId: body.sessionId })
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'list-wake-reviews') {
      const result = plane.chat.listWakeReviews({ operator, request: authorizationRequest, status: body.status })
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'get-wake-review') {
      const id = body.id || body.reviewId || body.deliveryId
      if (!id) return sendError({ code: 'INVALID', message: 'get-wake-review 需要 id / reviewId / deliveryId', status: 400 })
      const review = plane.chat.getWakeReview(String(id), { operator, request: authorizationRequest })
      return sendJson(200, { ok: true, review, operator: String(operator || '').trim() })
    }
    if (action === 'resolve-wake-review') {
      // /control 的最外层 action 固定为 resolve-wake-review；处置动作放 resolution（兼容 operation/resolveAction/wakeAction/decision）。
      const result = plane.chat.resolveWakeReview({
        operator, request: authorizationRequest,
        reviewId: body.reviewId, deliveryId: body.deliveryId,
        action: body.resolution ?? body.resolveAction ?? body.operation ?? body.wakeAction ?? body.decision,
        reason: body.reason,
      })
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'resume-wake') {
      const result = plane.chat.resumeWakeSession({
        operator, request: authorizationRequest,
        dshSessionId: body.dshSessionId || body.sessionId, reason: body.reason,
        oldTurn: body.oldTurn || body.evidence, evidence: body.evidence,
        oldTurnSettled: body.oldTurnSettled === true, isolated: body.isolated === true,
      })
      return sendJson(200, { ok: true, ...result })
    }
    if (action === 'get-wake-linkage') {
      const linkage = plane.chat.getWakeLinkage(String(body.rootEventId || body.id || ''))
      return sendJson(200, { ok: true, linkage })
    }
    if (action === 'list-wake-linkages') {
      return sendJson(200, { ok: true, linkages: plane.chat.listWakeLinkages(body.status) })
    }
    return sendError({ code: 'INVALID', message: '未知 action: ' + action, status: 400 })
  } catch (error) {
    const code = error && error.code ? error.code : 'INVALID'
    const conflictCodes = new Set(['DECISION_EXPIRED', 'DECISION_STALE', 'CONFLICT', 'CONFIRM_REQUIRED', 'STALE_APPROVAL', 'STALE_PRECHECK', 'GATE_STAGE_INVALID', 'GATE_DELIVERABLE_INVALID', 'GATE_PRECHECK_FAILED'])
    const status = code === 'NOT_FOUND' ? 404 : code === 'PERMISSION_DENIED' || code === 'MISSING_PREREQUISITE' ? 403 : conflictCodes.has(code) ? 409 : 400
    // 保留结构化原因（可选替代者/停用影响/请求键等），UI 和真机验收才能解释「为什么被拒」。
    return sendError({
      code, message: String(error && error.message ? error.message : error), status,
      ...(error && error.details !== undefined ? { details: error.details } : {}),
    })
  }
}
