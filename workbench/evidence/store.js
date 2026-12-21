// workbench/evidence/store.js
// ADR-0009 §5（Evidence）、§10（证据字段与不可覆盖）、§15
// 层：evidence — 证据追加存储（复用项目库现有 evidence 表 + links 关联，不新建表）。

import { newId, nowIso, jsonText, parseJson } from '../host/util.js'
import { fail } from '../host/db.js'
import { assertEvidenceShape, EVIDENCE_TYPES } from '../domain/evidence.js'

function requireDb(db) {
  if (!db || !db.db || !db.projectId) throw fail('INVALID', 'evidence store 需要已初始化的 ProjectDb')
  return db
}

/**
 * 追加证据（不可原地覆盖；修正用 supersede 新记录）。
 * 领域字段（type/sourceSystem/commitSha/criterionIds/validity 等）存 result_summary 的 JSON 信封，
 * 保留现有 evidence 表结构不动（避免再迁移）。
 */
export function appendEvidence(db, input) {
  requireDb(db)
  assertEvidenceShape(input)
  const id = input.id || newId('ev')
  const at = input.createdAt || nowIso()
  // ADR-0014：完整保留领域字段（含 provenance 签名、标准/环境/产物/部署绑定），否则验签会因字段丢失而失败。
  // 旧调用没给 validity 时默认 unknown（fail-closed），不再默认 valid；有效性永远由验证权威重算。
  const envelope = JSON.parse(JSON.stringify({
    ...input,
    id: undefined,
    criterionIds: Array.isArray(input.criterionIds) ? input.criterionIds : [],
    validity: input.validity || 'unknown',
    createdAt: undefined,
  }))
  return db.tx(() => {
    db.db.prepare(
      `INSERT INTO evidence(id,project_id,slice_id,task_id,kind,uri,content_hash,command,result_summary,created_by,verified_by,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(id, db.projectId, input.sliceId || null, input.workItemId || null, input.type,
      input.artifactUri || null, input.artifactHash || null, input.command || null,
      jsonText(envelope), input.createdBy || null, null, at)
    try {
      db.db.prepare('UPDATE evidence SET exit_code = ?, source = ?, merge_sha = ? WHERE id = ? AND project_id = ?').run(
        Number.isInteger(Number(input.exitCode)) && input.exitCode !== null && input.exitCode !== undefined ? Number(input.exitCode) : null,
        input.provenance && input.provenance.origin ? String(input.provenance.origin) : (input.source || null),
        input.mergeSha || null, id, db.projectId,
      )
    } catch { /* 老库缺列时不影响信封中的事实 */ }
    const event = db.appendEvent({
      kind: 'evidence/append',
      subjectType: 'evidence',
      subjectId: id,
      payload: {
        type: input.type, sourceSystem: input.sourceSystem, commitSha: input.commitSha,
        deliveryUnitId: input.deliveryUnitId,
        origin: input.provenance && input.provenance.origin || input.origin || 'unknown',
        standardVersion: input.standardVersion, environmentFingerprint: input.environmentFingerprint,
      },
    })
    return { id, envelope, event }
  })
}

/** 读取证据（还原领域信封）。 */
export function getEvidence(db, id) {
  requireDb(db)
  const row = db.db.prepare('SELECT * FROM evidence WHERE id=? AND project_id=?').get(id, db.projectId)
  if (!row) return undefined
  return {
    id: row.id,
    ...parseJson(row.result_summary, {}),
    command: row.command || undefined,
    artifactUri: row.uri || undefined,
    artifactHash: row.content_hash || undefined,
    createdAt: row.created_at,
  }
}

/** 按交付单元列出证据。 */
export function listEvidence(db, deliveryUnitId) {
  requireDb(db)
  const rows = db.db.prepare(
    `SELECT * FROM evidence WHERE project_id=? AND result_summary LIKE ? ORDER BY created_at DESC`
  ).all(db.projectId, '%"deliveryUnitId":"' + deliveryUnitId + '"%')
  return rows.map((row) => ({ id: row.id, ...parseJson(row.result_summary, {}), createdAt: row.created_at }))
    .filter((e) => e.deliveryUnitId === deliveryUnitId)
}
