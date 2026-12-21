// workbench/host/run-lifecycle.js
// 统一执行生命周期：Session 收工/失败/中断 → Run → Assignment → WorkItem 的事务内同步。
// 不直接调用宿主；只读写项目库。可被 store.endSession 与启动/重启对账共用，避免两套收工语义。
import { nowIso, parseJson } from './util.js'
import { finalizeDispatchCapacity } from './capacity-bridge.js'

const TERMINAL_RUN = new Set(['succeeded', 'failed', 'cancelled'])

function contextOf(sessionRow) {
  if (!sessionRow) return {}
  if (sessionRow.context && typeof sessionRow.context === 'object') return sessionRow.context
  return parseJson(sessionRow.context_json, {}) || {}
}

/** 把一次 Session 终态映射为统一调度记录的目标终态。 */
export function outcomeForRun(sessionStatus, failureCode) {
  if (sessionStatus === 'done') return { runStatus: 'succeeded', assignmentStatus: 'completed', workItemStatus: 'done', eventKind: 'dispatch/run-succeeded' }
  if (sessionStatus === 'ended') return { runStatus: 'cancelled', assignmentStatus: 'cancelled', workItemStatus: 'pending', eventKind: 'dispatch/run-cancelled' }
  if (sessionStatus === 'failed' && failureCode && failureCode !== 'HOST_RESTART' && failureCode !== 'INTERRUPTED') {
    return { runStatus: 'failed', assignmentStatus: 'failed', workItemStatus: 'pending', eventKind: 'dispatch/run-failed' }
  }
  return { runStatus: 'failed', assignmentStatus: 'failed', workItemStatus: 'pending', eventKind: 'dispatch/run-interrupted' }
}

/**
 * 将统一派单执行会话的结束状态在一个事务里同步到 control_runs / assignments / work_items。
 * 幂等：已经是相同终态时不重复写事件。仅处理 context.runId 明确存在的统一 Run；旧路径无 runId 直接跳过。
 * @returns {{changed:boolean,runId:string,runStatus:string,assignmentId?:string,workItemStatus?:string}|undefined}
 */
export function syncUnifiedRunOnSessionEnd(db, sessionRow, input = {}) {
  const sctx = contextOf(sessionRow)
  const runId = sctx.runId
  if (!runId) return undefined
  const raw = db.db.prepare('SELECT * FROM control_runs WHERE project_id=? AND id=?').get(db.projectId, runId)
  if (!raw) return undefined
  const target = outcomeForRun(input.status, input.failureCode)
  const at = input.at || nowIso()
  const failureCode = input.failureCode || undefined
  const failureDetail = input.failureDetail ? String(input.failureDetail).slice(0, 2000) : undefined
  const lifecycleResult = db.tx(() => {
    const baseResult = { runId, runStatus: target.runStatus, assignmentId: raw.assignment_id }
    if (TERMINAL_RUN.has(raw.status)) {
      return { ...baseResult, changed: false, existing: true }
    }
    const rdata = parseJson(raw.data_json, {}) || {}
    Object.assign(rdata, { status: target.runStatus, endedAt: at, updatedAt: at })
    if (target.runStatus === 'failed') { rdata.failureCode = failureCode || 'EXECUTION_FAILED'; rdata.failureDetail = failureDetail }
    else { delete rdata.failureCode; delete rdata.failureDetail }
    db.db.prepare('UPDATE control_runs SET status=?, data_json=?, updated_at=?, ended_at=? WHERE id=? AND project_id=?')
      .run(target.runStatus, JSON.stringify(rdata), at, at, runId, db.projectId)

    const araw = db.db.prepare('SELECT * FROM assignments WHERE project_id=? AND id=?').get(db.projectId, raw.assignment_id)
    let workItemId = araw ? araw.work_item_id : undefined
    if (araw && araw.status === 'active') {
      const adata = parseJson(araw.data_json, {}) || {}
      Object.assign(adata, { status: target.assignmentStatus, endedAt: at, updatedAt: at })
      if (target.runStatus === 'failed') { adata.failureCode = failureCode || 'EXECUTION_FAILED' }
      else { delete adata.failureCode }
      db.db.prepare('UPDATE assignments SET status=?, data_json=?, updated_at=? WHERE id=? AND project_id=?')
        .run(target.assignmentStatus, JSON.stringify(adata), at, araw.id, db.projectId)
    }
    let workItemStatus
    if (workItemId) {
      const activeOthers = Number(db.db.prepare("SELECT COUNT(*) AS n FROM assignments WHERE project_id=? AND work_item_id=? AND status='active'").get(db.projectId, workItemId).n || 0)
      if (activeOthers === 0) {
        const wraw = db.db.prepare('SELECT * FROM work_items WHERE project_id=? AND id=?').get(db.projectId, workItemId)
        if (wraw) {
          const wdata = parseJson(wraw.data_json, {}) || {}
          Object.assign(wdata, { status: target.workItemStatus, updatedAt: at })
          db.db.prepare('UPDATE work_items SET status=?, data_json=?, updated_at=? WHERE id=? AND project_id=?')
            .run(target.workItemStatus, JSON.stringify(wdata), at, workItemId, db.projectId)
          workItemStatus = target.workItemStatus
        }
      }
    }
    db.appendEvent({
      kind: target.eventKind, subjectType: 'work_item', subjectId: workItemId,
      actorSession: sessionRow.dshSessionId || sessionRow.dsh_session_id || undefined,
      payload: {
        runId, assignmentId: raw.assignment_id, botId: sctx.botId || undefined,
        requestKey: sctx.unifiedRequestKey || undefined, sessionStatus: input.status,
        runStatus: target.runStatus, assignmentStatus: target.assignmentStatus, workItemStatus,
        errorCode: target.runStatus === 'failed' ? (failureCode || 'EXECUTION_FAILED') : undefined,
        errorMessage: target.runStatus === 'failed' ? failureDetail : undefined,
      },
    })
    return { ...baseResult, changed: true, workItemStatus }
  })
  // T27/T30：项目库终态事务提交后再结算共享容量（另一 SQLite，不能假装同一事务）。失败不推翻已提交的工程事实；
  // 若结算失败，占用保留在共享账本，由 sweep/人工对账处理，绝不伪报已释放。
  if (lifecycleResult) {
    try { lifecycleResult.capacity = finalizeDispatchCapacity(db, sctx, input.status) } catch (error) { lifecycleResult.capacity = { ok: false, error: String(error && error.message || error) } }
  }
  return lifecycleResult
}

/** 兼容旧调用名：中断对账/宿主释放。返回是否确认了 failed 的统一 Run。 */
export function syncUnifiedRunOnInterrupt(db, sessionRow, failureCode = 'INTERRUPTED', failureDetail = '') {
  const result = syncUnifiedRunOnSessionEnd(db, sessionRow, { status: failureCode === 'HOST_RESTART' ? 'interrupted' : 'interrupted', failureCode, failureDetail })
  return Boolean(result && (result.changed || result.runStatus === 'failed'))
}
