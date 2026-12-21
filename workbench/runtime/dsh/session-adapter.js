// workbench/runtime/dsh/session-adapter.js
// ADR-0009 §4、§6（Run 绑定原生 DSH Session）、§9.4（会话首次组装/冷恢复）、§15
// 层：runtime/dsh — DSH Session 适配（薄代理：DSH 会话事实仍由 host/session-hooks + store 拥有）。
// 职责：把 DSH 会话 id 绑定到 Run、读取会话状态投影；Run 记录写在 control-plane 的仓储里。
// 边界：不复制 DSH Session 日志；不手写 DSH 内部事件格式。

import { fail } from '../../host/db.js'
import { findSessionByDshId } from '../../host/store.js'
import { resolveActor, isProjectActor } from '../../host/orchestration.js'

/** 从 DSH agent 解析出项目 actor（Run 绑定的权威来源）。 */
export function actorOf(ctx, deps, agent) {
  const actor = resolveActor(deps, agent)
  return isProjectActor(actor) ? actor : undefined
}

/** 把 DSH 会话绑定到 control-plane 里的 Run（写 dshSessionId）。 */
export function bindRunSession(plane, runId, dshSessionId) {
  if (!plane || !runId || !dshSessionId) throw fail('INVALID', 'bindRunSession 需要 plane/runId/dshSessionId')
  const run = plane.repos.assignments.getRun(runId)
  if (!run) throw fail('NOT_FOUND', 'Run 不存在：' + runId)
  const updated = { ...run, dshSessionId }
  plane.repos.assignments.saveRun(updated)
  return updated
}

/** 从项目库查 DSH 会话对应的项目会话行（冷恢复/投影读取）。 */
export function projectSessionOf(db, dshSessionId) {
  if (!db || !db.db) throw fail('INVALID', '需要 ProjectDb')
  return findSessionByDshId(db, dshSessionId)
}
