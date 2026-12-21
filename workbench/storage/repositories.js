// workbench/storage/repositories.js
// ADR-0009 §4/§5/§14：领域对象的 SQLite 仓储（把内存仓储换成项目库持久表）。
// 职责：DeliveryUnit / WorkItem / Assignment / ControlRun / WorkspaceBinding / Decision / Anomaly 的 CRUD。
// 边界：只做对象↔行转换与持久化，不实现业务规则（在 domain/application），不调用外部系统。

import { newId, nowIso, jsonText, parseJson } from '../host/util.js'
import { fail } from '../host/db.js'
import { emptyState } from '../domain/delivery-unit.js'
import { listEvidence } from '../evidence/store.js'

function requireDb(db) {
  if (!db || !db.db || !db.projectId) throw fail('INVALID', '仓储需要已初始化的 ProjectDb')
  return db
}

/**
 * 仓储集合：每个仓储都实现 application 服务期望的最小接口（get/save/list 等）。
 * delivery-service / assignment-service 通过注入这些仓储即可持久化，无需改领域逻辑。
 */
export function createRepositories(db) {
  requireDb(db)
  const raw = db.db
  const pid = db.projectId

  const deliveryUnits = {
    get(id) {
      const r = raw.prepare('SELECT * FROM delivery_units WHERE id=? AND project_id=?').get(id, pid)
      if (!r) return undefined
      return {
        id: r.id, projectId: r.project_id, goalId: r.goal_id, title: r.title,
        state: parseJson(r.state_json, emptyState()),
        facts: parseJson(r.facts_json, {}),
        worktree: r.worktree_json ? parseJson(r.worktree_json, null) : null,
        acceptanceCriteria: parseJson(r.acceptance_json, []),
        // 证据从权威 evidence 表读取（按 deliveryUnitId 过滤）；读取失败不阻断交付单元加载。
        evidence: (() => { try { return listEvidence(db, id) } catch { return [] } })(),
        status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
      }
    },
    save(unit) {
      raw.prepare(
        `INSERT INTO delivery_units(id,project_id,goal_id,title,state_json,facts_json,worktree_json,acceptance_json,status,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json, facts_json=excluded.facts_json,
           worktree_json=excluded.worktree_json, acceptance_json=excluded.acceptance_json,
           status=excluded.status, updated_at=excluded.updated_at`
      ).run(unit.id, pid, unit.goalId || null, unit.title, jsonText(unit.state), jsonText(unit.facts || {}),
        unit.worktree ? jsonText(unit.worktree) : null, jsonText(unit.acceptanceCriteria || []),
        unit.status || 'active', unit.createdAt || nowIso(), unit.updatedAt || nowIso())
      return unit
    },
    list() {
      return raw.prepare('SELECT id FROM delivery_units WHERE project_id=? ORDER BY updated_at DESC').all(pid)
        .map((r) => deliveryUnits.get(r.id))
    },
    appendAudit(entry) {
      db.appendEvent({ kind: 'delivery/transition', subjectType: 'delivery_unit', subjectId: entry.unitId, payload: entry })
    },
  }

  const workItems = {
    get(id) {
      const r = raw.prepare('SELECT * FROM work_items WHERE id=? AND project_id=?').get(id, pid)
      if (!r) return undefined
      return { id: r.id, projectId: r.project_id, deliveryUnitId: r.delivery_unit_id, title: r.title,
        type: r.type, status: r.status, ...parseJson(r.data_json, {}), createdAt: r.created_at, updatedAt: r.updated_at }
    },
    save(item) {
      raw.prepare(
        `INSERT INTO work_items(id,project_id,delivery_unit_id,title,type,status,data_json,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, data_json=excluded.data_json, updated_at=excluded.updated_at`
      ).run(item.id, pid, item.deliveryUnitId || '', item.title, item.type || 'implement', item.status || 'pending',
        jsonText(item), item.createdAt || nowIso(), item.updatedAt || nowIso())
      return item
    },
    list(deliveryUnitId) {
      const rows = deliveryUnitId
        ? raw.prepare('SELECT id FROM work_items WHERE project_id=? AND delivery_unit_id=?').all(pid, deliveryUnitId)
        : raw.prepare('SELECT id FROM work_items WHERE project_id=?').all(pid)
      return rows.map((r) => workItems.get(r.id))
    },
  }

  const assignments = {
    getAssignment(id) {
      const r = raw.prepare('SELECT * FROM assignments WHERE id=? AND project_id=?').get(id, pid)
      if (!r) return undefined
      return { id: r.id, projectId: r.project_id, deliveryUnitId: r.delivery_unit_id,
        workItemId: r.work_item_id, ownerBotId: r.owner_bot_id, status: r.status,
        ...parseJson(r.data_json, {}), createdAt: r.created_at }
    },
    saveAssignment(a) {
      raw.prepare(
        `INSERT INTO assignments(id,project_id,delivery_unit_id,work_item_id,owner_bot_id,data_json,status,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, data_json=excluded.data_json, updated_at=excluded.updated_at`
      ).run(a.id, pid, a.deliveryUnitId || null, a.workItemId || null, a.ownerBotId || null,
        jsonText(a), a.status || 'active', a.createdAt || nowIso(), a.updatedAt || nowIso())
      return a
    },
    getRun(id) {
      const r = raw.prepare('SELECT * FROM control_runs WHERE id=? AND project_id=?').get(id, pid)
      if (!r) return undefined
      return { id: r.id, assignmentId: r.assignment_id, dshSessionId: r.dsh_session_id,
        status: r.status, idempotencyKey: r.idempotency_key || undefined,
        ...parseJson(r.data_json, {}), createdAt: r.created_at, endedAt: r.ended_at || undefined }
    },
    saveRun(run) {
      raw.prepare(
        `INSERT INTO control_runs(id,project_id,assignment_id,dsh_session_id,status,idempotency_key,data_json,created_at,updated_at,ended_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, data_json=excluded.data_json,
           updated_at=excluded.updated_at, ended_at=excluded.ended_at`
      ).run(run.id, pid, run.assignmentId, run.dshSessionId || null, run.status,
        run.idempotencyKey || null, jsonText(run), run.createdAt || nowIso(), run.updatedAt || nowIso(), run.endedAt || null)
      return run
    },
    listRuns(assignmentId) {
      const rows = assignmentId
        ? raw.prepare('SELECT id FROM control_runs WHERE project_id=? AND assignment_id=?').all(pid, assignmentId)
        : raw.prepare('SELECT id FROM control_runs WHERE project_id=?').all(pid)
      return rows.map((r) => assignments.getRun(r.id))
    },
    getByKey(key) {
      if (!key) return undefined
      const r = raw.prepare('SELECT id FROM control_runs WHERE project_id=? AND idempotency_key=?').get(pid, key)
      return r ? r.id : undefined
    },
    setKey(key, runId) { /* idempotency_key 随 saveRun 落库，无需单独写 */ return runId },
  }

  const workspaces = {
    saveBinding(b) {
      raw.prepare(
        `INSERT INTO workspace_bindings(id,project_id,run_id,absolute_path,branch,baseline_sha,head_sha,dirty_state,granted_json,verified,unresolved,data_json,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET head_sha=excluded.head_sha, dirty_state=excluded.dirty_state,
           verified=excluded.verified, unresolved=excluded.unresolved, updated_at=excluded.updated_at`
      ).run(b.id || newId('wsb'), pid, b.runId || null, b.absolutePath, b.branch || null,
        b.baselineSha || null, b.headSha || null, b.dirtyState ? 1 : 0,
        jsonText(b.grantedPaths || []), b.verified ? 1 : 0, b.unresolved ? 1 : 0,
        jsonText(b), b.createdAt || nowIso(), b.updatedAt || nowIso())
      return b
    },
    listBindings() {
      return raw.prepare('SELECT * FROM workspace_bindings WHERE project_id=? ORDER BY updated_at DESC').all(pid).map((r) => ({
        id: r.id, runId: r.run_id, absolutePath: r.absolute_path, branch: r.branch,
        baselineSha: r.baseline_sha, headSha: r.head_sha, dirtyState: Boolean(r.dirty_state),
        grantedPaths: parseJson(r.granted_json, []), verified: Boolean(r.verified), unresolved: Boolean(r.unresolved),
      }))
    },
  }

  const decisions = {
    save(d) {
      raw.prepare(
        `INSERT INTO control_decisions(id,project_id,kind,question,data_json,status,irreversible,created_at,decided_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, data_json=excluded.data_json, decided_at=excluded.decided_at`
      ).run(d.id, pid, d.kind, d.question, jsonText(d), d.status || 'pending', d.irreversible ? 1 : 0,
        d.createdAt || nowIso(), d.decidedAt || null)
      return d
    },
    list(status) {
      const rows = status
        ? raw.prepare('SELECT * FROM control_decisions WHERE project_id=? AND status=? ORDER BY created_at DESC').all(pid, status)
        : raw.prepare('SELECT * FROM control_decisions WHERE project_id=? ORDER BY created_at DESC').all(pid)
      return rows.map((r) => ({ id: r.id, kind: r.kind, question: r.question, status: r.status,
        irreversible: Boolean(r.irreversible), ...parseJson(r.data_json, {}), createdAt: r.created_at }))
    },
  }

  const anomalies = {
    save(a) {
      raw.prepare(
        `INSERT INTO reconcile_anomalies(id,project_id,check_name,severity,data_json,status,created_at,resolved_at)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, resolved_at=excluded.resolved_at, data_json=excluded.data_json`
      ).run(a.id, pid, a.check || a.check_name, a.severity || 'medium', jsonText(a), a.status || 'open',
        a.createdAt || nowIso(), a.resolvedAt || null)
      return a
    },
    list(status) {
      const rows = status
        ? raw.prepare('SELECT * FROM reconcile_anomalies WHERE project_id=? AND status=? ORDER BY created_at DESC').all(pid, status)
        : raw.prepare('SELECT * FROM reconcile_anomalies WHERE project_id=? ORDER BY created_at DESC').all(pid)
      return rows.map((r) => ({ id: r.id, check: r.check_name, severity: r.severity, status: r.status,
        ...parseJson(r.data_json, {}), createdAt: r.created_at }))
    },
    resolve(id) {
      raw.prepare("UPDATE reconcile_anomalies SET status='resolved', resolved_at=? WHERE id=? AND project_id=?")
        .run(nowIso(), id, pid)
    },
  }

  const goals = {
    get(id) {
      const r = raw.prepare('SELECT * FROM project_goals WHERE id=? AND project_id=?').get(id, pid)
      if (!r) return undefined
      return {
        id: r.id, projectId: r.project_id, title: r.title, scope: r.scope, outcome: r.outcome,
        phase: r.phase, status: r.status,
        deliveryUnitIds: parseJson(r.delivery_unit_ids_json, []),
        createdAt: r.created_at, updatedAt: r.updated_at,
      }
    },
    save(goal) {
      raw.prepare(
        `INSERT INTO project_goals(id,project_id,title,scope,outcome,phase,status,delivery_unit_ids_json,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, scope=excluded.scope, outcome=excluded.outcome,
           phase=excluded.phase, status=excluded.status, delivery_unit_ids_json=excluded.delivery_unit_ids_json, updated_at=excluded.updated_at`
      ).run(goal.id, pid, goal.title, goal.scope || '', goal.outcome || '', goal.phase || 'current', goal.status || 'active',
        jsonText(goal.deliveryUnitIds || []), goal.createdAt || nowIso(), goal.updatedAt || nowIso())
      return goal
    },
    list() {
      return raw.prepare('SELECT id FROM project_goals WHERE project_id=? ORDER BY updated_at DESC').all(pid)
        .map((r) => goals.get(r.id))
    },
    /** 把交付单元挂到目标下（去重）。 */
    attachUnit(goalId, unitId) {
      const goal = goals.get(goalId)
      if (!goal) return undefined
      if (!goal.deliveryUnitIds.includes(unitId)) goal.deliveryUnitIds.push(unitId)
      goal.updatedAt = nowIso()
      return goals.save(goal)
    },
  }

  return { goals, deliveryUnits, workItems, assignments, workspaces, decisions, anomalies }
}
