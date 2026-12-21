// workbench/memory/snapshot.js
// ADR-0009 §9.4（首次组装冻结、冷恢复读同一快照、compaction/end 刷新、安全后续入站边界变更提示）
// + ADR-0012（只把有效内容写入新快照；按版本/状态/来源有效性/预算/渲染器刷新；不反复通知；
//             压缩事件缺失时下一受控边界仍能提示）。
// 层：memory — bot_session_memory 快照冻结、读取与刷新。

import { nowIso, sha256, jsonText, parseJson } from '../host/util.js'
import { fail } from '../host/db.js'
import {
  TABLES, RENDERER_VERSION, PROMPT_CONTRACT_VERSION, POLICY_VERSION,
} from './constants.js'
import { renderStandingPrompt, resolveLimits } from './render.js'
import { ensureMemorySchema, resolveNowMs } from './consistency.js'

function requireDb(db) {
  if (!db || !db.db || !db.projectId) throw fail('INVALID', 'bot session memory 需要已初始化的 ProjectDb')
  return db
}

function rowBySession(db, dshSessionId) {
  return db.db.prepare(`SELECT * FROM ${TABLES.sessionMemory} WHERE dsh_session_id=?`).get(dshSessionId)
}

function atNow(db, input) {
  return new Date(resolveNowMs(db, input && input.now)).toISOString()
}

/** 常驻路径（soul/core）的当前版本与有效性。失效条目不进入新快照/检索。 */
export function inspectStanding(store, db, botId, path) {
  const entry = store.getEntry(botId, path)
  if (!entry) return undefined
  const version = store.readVersion(botId, path)
  if (!version) return undefined
  const state = String(version.state || entry.state || 'inferred')
  let issues = []
  try { issues = store.sourceIssues(botId, path) || [] } catch { issues = [{ reason: 'source-check-failed' }] }
  let excludedReason
  if (entry.archivedAt) excludedReason = 'archived'
  else if (state === 'stale' || state === 'disputed') excludedReason = state
  else if (issues.length > 0) excludedReason = 'source-invalid'
  return {
    path,
    entryId: entry.id,
    exists: true,
    version: Number(version.version),
    entryRevision: Number(entry.entryRevision || 0),
    state,
    confidence: version.confidence,
    reviewedBy: version.reviewedBy,
    reviewedAt: version.reviewedAt,
    statusReason: version.statusReason,
    sources: Array.isArray(version.sources) ? version.sources : [],
    sourceIssues: issues,
    contentHash: version.contentHash,
    content: version.content,
    actorKind: version.actorKind,
    actorId: version.actorId,
    excludedReason: excludedReason || null,
    included: !excludedReason,
    updatedAt: entry.updatedAt,
  }
}

function manifestEntryOf(info, limits) {
  if (!info) return undefined
  const resolved = resolveLimits(limits)
  const limit = info.path === 'soul' ? resolved.soul : resolved.coreMemory
  const chars = [...String(info.content || '').trimEnd()].length
  const core = {
    path: info.path, exists: true, entryId: info.entryId, version: info.version, entryRevision: info.entryRevision,
    state: info.state, contentHash: info.contentHash, reviewedBy: info.reviewedBy || null,
    reviewedAt: info.reviewedAt || null, statusReason: info.statusReason || null,
    sourcesValid: info.sourceIssues.length === 0, sourceIssueCount: info.sourceIssues.length,
    excludedReason: info.excludedReason || null, included: info.included,
    chars, limit, truncated: Boolean(info.included && chars > limit && String(info.content || '').trim().length > 0),
    actorKind: info.actorKind, actorId: info.actorId,
  }
  core.signature = sha256(jsonText(core))
  return core
}

/** 计算“期望快照”：只渲染有效条目；manifest 记录每条常驻条目的版本/修订/状态/来源有效性。 */
function desiredState(store, db, botId, limits) {
  const soul = inspectStanding(store, db, botId, 'soul')
  const core = inspectStanding(store, db, botId, 'core')
  const standing = {}
  const entries = []
  for (const info of [soul, core]) {
    if (!info) continue
    entries.push(manifestEntryOf(info, limits))
    if (!info.included) continue
    standing[info.path] = {
      content: info.content, version: info.version, state: info.state, entryId: info.entryId,
      entryRevision: info.entryRevision, reviewedBy: info.reviewedBy, reviewedAt: info.reviewedAt,
      statusReason: info.statusReason, confidence: info.confidence, sources: info.sources, contentHash: info.contentHash,
    }
  }
  const rendered = renderStandingPrompt(standing, limits)
  const renderedHash = sha256(rendered.text)
  const manifest = {
    rendererVersion: RENDERER_VERSION, promptContractVersion: PROMPT_CONTRACT_VERSION, policyVersion: POLICY_VERSION,
    limits: limits && typeof limits === 'object' ? limits : {},
    renderedHash, entries,
    excluded: [soul, core].filter((info) => info && !info.included).map((info) => ({
      path: info.path, version: info.version, entryRevision: info.entryRevision, reason: info.excludedReason,
      sourceIssues: info.sourceIssues,
    })),
  }
  manifest.signature = sha256(jsonText({ rendererVersion: manifest.rendererVersion, promptContractVersion: manifest.promptContractVersion, policyVersion: manifest.policyVersion, limits: manifest.limits, renderedHash, entries: entries.map((e) => e.signature) }))
  return { rendered, text: rendered.text, renderedHash, usage: rendered.usage, manifest }
}

function usageVersion(usage, path) {
  const item = usage.find((u) => u.path === path)
  return item && item.version !== undefined && item.version !== null ? Number(item.version) : null
}

/**
 * 会话首次组装：冻结 soul+core 快照（只含有效条目）。已有快照则原样返回（冷恢复字节一致）。
 */
export function ensureSnapshot(db, store, input) {
  requireDb(db)
  ensureMemorySchema(db)
  const dshSessionId = String(input.dshSessionId || '')
  if (!dshSessionId) throw fail('INVALID', 'dshSessionId 必填')
  const existing = rowBySession(db, dshSessionId)
  if (existing) return rowToSnapshot(existing)

  const botId = String(input.botId || '')
  if (!botId) throw fail('INVALID', 'botId 必填')
  const role = input.sessionRole === 'run' ? 'run' : 'main'
  const limits = input.limits && typeof input.limits === 'object' ? input.limits : {}
  const desired = desiredState(store, db, botId, limits)
  const at = atNow(db, input)
  const budgetHash = sha256(jsonText(limits))
  if (input.dryRun) {
    // 诊断预览：不改库、不冻结快照（真正注入时再 ensure，届时同一算法生成同一份文本）。
    return {
      dshSessionId, projectId: db.projectId, botId, sessionRole: role,
      soulVersion: usageVersion(desired.usage, 'soul'), coreVersion: usageVersion(desired.usage, 'core'),
      renderedText: desired.text, renderedHash: desired.renderedHash,
      rendererVersion: RENDERER_VERSION, promptContractVersion: PROMPT_CONTRACT_VERSION, policyVersion: POLICY_VERSION,
      budgetConfigHash: budgetHash, frozenAt: at, refreshedAt: undefined,
      manifest: { ...desired.manifest, budgetHash }, notifiedSignatures: [], pendingChanges: [],
    }
  }
  db.db.prepare(
    `INSERT INTO ${TABLES.sessionMemory}(dsh_session_id,project_id,bot_id,session_role,soul_version,core_version,rendered_text,rendered_hash,renderer_version,prompt_contract_version,policy_version,budget_config_hash,frozen_at,refreshed_at,manifest_json,notified_json,pending_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(dshSessionId, db.projectId, botId, role,
    usageVersion(desired.usage, 'soul'), usageVersion(desired.usage, 'core'),
    desired.text, desired.renderedHash, RENDERER_VERSION, PROMPT_CONTRACT_VERSION, POLICY_VERSION, budgetHash, at, null,
    jsonText({ ...desired.manifest, budgetHash }), '[]', '[]')
  return rowToSnapshot(rowBySession(db, dshSessionId))
}

/** 读取快照（冷恢复）：不存在返回 undefined。 */
export function getSnapshot(db, dshSessionId) {
  requireDb(db)
  ensureMemorySchema(db)
  const row = rowBySession(db, String(dshSessionId || ''))
  return row ? rowToSnapshot(row) : undefined
}

function normalizeOldEntries(snapshot) {
  const manifest = snapshot.manifest
  if (manifest && Array.isArray(manifest.entries)) return manifest.entries
  // 旧快照（无 manifest）：只按版本字段近似，强制下一次刷新升级。
  const out = []
  if (snapshot.soulVersion !== null && snapshot.soulVersion !== undefined) {
    const item = { path: 'soul', exists: true, version: Number(snapshot.soulVersion), entryRevision: null, state: null, contentHash: null, included: true, excludedReason: null, actorKind: 'legacy', actorId: null }
    item.signature = sha256(jsonText({ legacy: true, ...item }))
    out.push(item)
  }
  if (snapshot.coreVersion !== null && snapshot.coreVersion !== undefined) {
    const item = { path: 'core', exists: true, version: Number(snapshot.coreVersion), entryRevision: null, state: null, contentHash: null, included: true, excludedReason: null, actorKind: 'legacy', actorId: null }
    item.signature = sha256(jsonText({ legacy: true, ...item }))
    out.push(item)
  }
  return out
}

function diffManifests(oldEntries, newEntries, context = {}) {
  const oldMap = new Map((oldEntries || []).map((e) => [e.path, e]))
  const newMap = new Map((newEntries || []).map((e) => [e.path, e]))
  const paths = Array.from(new Set([...oldMap.keys(), ...newMap.keys()]))
  const changes = []
  for (const path of paths) {
    const before = oldMap.get(path)
    const after = newMap.get(path)
    if (!before && after && after.excludedReason) continue // 从未注入且一开始就无效：不通知
    if (!before && !after) continue
    if (before && after && before.signature === after.signature) continue
    const reasons = []
    if (!before) reasons.push('added')
    else if (!after) reasons.push('removed')
    else {
      if (Number(before.version) !== Number(after.version)) reasons.push('version-changed')
      if (before.entryRevision !== null && before.entryRevision !== undefined && Number(before.entryRevision) !== Number(after.entryRevision)) reasons.push('entry-revision-changed')
      if (before.contentHash !== after.contentHash) reasons.push('content-changed')
      if (String(before.state || '') !== String(after.state || '')) reasons.push('review-state-changed')
      if ((before.reviewedBy || null) !== (after.reviewedBy || null) || (before.reviewedAt || null) !== (after.reviewedAt || null) || (before.statusReason || null) !== (after.statusReason || null)) reasons.push('review-metadata-changed')
      if (Boolean(before.sourcesValid) !== Boolean(after.sourcesValid)) reasons.push('source-validity-changed')
      if ((before.excludedReason || null) !== (after.excludedReason || null)) reasons.push(after.excludedReason ? 'excluded' : 'restored-to-standing')
      if (context.rendererChanged) reasons.push('renderer-changed')
      if (reasons.length === 0) reasons.push('metadata-changed')
    }
    if (after && after.excludedReason && !reasons.includes('excluded') && !before) reasons.push('excluded')
    const actorSource = after || before || {}
    changes.push({
      path,
      fromVersion: before && before.version !== undefined ? before.version : null,
      toVersion: after && after.version !== undefined ? after.version : null,
      fromEntryRevision: before && before.entryRevision !== undefined ? before.entryRevision : null,
      toEntryRevision: after && after.entryRevision !== undefined ? after.entryRevision : null,
      reasons: Array.from(new Set(reasons)),
      excluded: Boolean(after && after.excludedReason),
      excludedReason: after && after.excludedReason ? after.excludedReason : undefined,
      actor: actorSource.actorKind || 'system',
      actorId: actorSource.actorId || undefined,
      signature: after ? after.signature : sha256(jsonText({ removed: path, signature: before ? before.signature : null })),
    })
  }
  return changes
}

/**
 * 压缩/受控边界刷新：按版本、复核状态、来源有效性、预算、渲染器比较；
 * 即使正文没变（v7→v8 仅复核信息）也刷新元数据。未通知过的变化进入 pending，等下一安全边界提示一次。
 */
export function refreshSnapshot(db, store, input = {}) {
  requireDb(db)
  ensureMemorySchema(db)
  const dshSessionId = String(input.dshSessionId || '')
  const existing = rowBySession(db, dshSessionId)
  if (!existing) return ensureSnapshot(db, store, input)
  const snapshot = rowToSnapshot(existing)
  const limits = input.limits && typeof input.limits === 'object'
    ? input.limits
    : (snapshot.manifest && snapshot.manifest.limits && typeof snapshot.manifest.limits === 'object' ? snapshot.manifest.limits : {})
  const desired = desiredState(store, db, existing.bot_id, limits)
  const budgetHash = sha256(jsonText(limits))
  const newSoul = usageVersion(desired.usage, 'soul')
  const newCore = usageVersion(desired.usage, 'core')
  const newManifestJson = jsonText({ ...desired.manifest, budgetHash })
  const rendererChanged = String(existing.renderer_version || '') !== RENDERER_VERSION
    || String(existing.prompt_contract_version || '') !== PROMPT_CONTRACT_VERSION
    || String(existing.policy_version || '') !== POLICY_VERSION
    || String(existing.budget_config_hash || '') !== budgetHash
  const unchanged = existing.rendered_hash === desired.renderedHash
    && existing.rendered_text === desired.text
    && (existing.soul_version === null ? newSoul === null : Number(existing.soul_version) === newSoul)
    && (existing.core_version === null ? newCore === null : Number(existing.core_version) === newCore)
    && String(existing.renderer_version || '') === RENDERER_VERSION
    && String(existing.prompt_contract_version || '') === PROMPT_CONTRACT_VERSION
    && String(existing.policy_version || '') === POLICY_VERSION
    && String(existing.budget_config_hash || '') === budgetHash
    && existing.manifest_json === newManifestJson
  if (unchanged) return { ...snapshot, refreshed: false }

  const oldEntries = normalizeOldEntries(snapshot)
  const diff = diffManifests(oldEntries, desired.manifest.entries, { rendererChanged })
  const notified = Array.isArray(snapshot.notifiedSignatures) ? snapshot.notifiedSignatures.slice() : []
  const pending = Array.isArray(snapshot.pendingChanges) ? snapshot.pendingChanges.slice() : []
  const pendingSigs = new Set(pending.map((c) => c.signature))
  for (const change of diff) {
    if (notified.includes(change.signature) || pendingSigs.has(change.signature)) continue
    pending.push(change)
    pendingSigs.add(change.signature)
  }
  const at = atNow(db, input)
  db.db.prepare(
    `UPDATE ${TABLES.sessionMemory}
     SET soul_version=?, core_version=?, rendered_text=?, rendered_hash=?,
         renderer_version=?, prompt_contract_version=?, policy_version=?, budget_config_hash=?, refreshed_at=?,
         manifest_json=?, pending_json=?
     WHERE dsh_session_id=?`
  ).run(
    newSoul, newCore, desired.text, desired.renderedHash, RENDERER_VERSION, PROMPT_CONTRACT_VERSION, POLICY_VERSION,
    budgetHash, at, newManifestJson, jsonText(pending), dshSessionId,
  )
  return { ...rowToSnapshot(rowBySession(db, dshSessionId)), refreshed: true, changes: diff }
}

/**
 * 变更提示：只给路径/版本/修订/原因/作者摘要，不含正文。
 * - 不反复通知：同一签名通知一次后记入 notified_json；
 * - 刷新后发现但尚未通知的变化保存在 pending_json，下一安全边界仍会提示（压缩事件缺失也一样）；
 * - 只读路径：不刷新快照正文。
 */
export function changeNotice(db, store, dshSessionId, options = {}) {
  requireDb(db)
  ensureMemorySchema(db)
  const snapshot = getSnapshot(db, dshSessionId)
  if (!snapshot) return undefined
  const limits = options.limits && typeof options.limits === 'object'
    ? options.limits
    : (snapshot.manifest && snapshot.manifest.limits && typeof snapshot.manifest.limits === 'object' ? snapshot.manifest.limits : {})
  const desired = desiredState(store, db, snapshot.botId, limits)
  const notified = Array.isArray(snapshot.notifiedSignatures) ? snapshot.notifiedSignatures.slice() : []
  const pending = Array.isArray(snapshot.pendingChanges) ? snapshot.pendingChanges.slice() : []
  const rendererChanged = snapshot.rendererVersion !== undefined && String(snapshot.rendererVersion) !== RENDERER_VERSION
  const diff = diffManifests(normalizeOldEntries(snapshot), desired.manifest.entries, { rendererChanged })
  const seen = new Set()
  const notices = []
  for (const change of [...pending, ...diff]) {
    if (!change || !change.signature) continue
    if (notified.includes(change.signature) || seen.has(change.signature)) continue
    seen.add(change.signature)
    notices.push(change)
  }
  if (notices.length === 0) return undefined
  db.db.prepare(`UPDATE ${TABLES.sessionMemory} SET notified_json=?, pending_json='[]' WHERE dsh_session_id=?`)
    .run(jsonText(notified.concat(notices.map((c) => c.signature))), dshSessionId)
  return {
    botId: snapshot.botId,
    dshSessionId,
    changes: notices,
    fromVersions: { soul: snapshot.soulVersion, core: snapshot.coreVersion },
    at: atNow(db, options),
  }
}

function rowToSnapshot(row) {
  return {
    dshSessionId: row.dsh_session_id,
    projectId: row.project_id,
    botId: row.bot_id,
    sessionRole: row.session_role,
    soulVersion: row.soul_version === null ? null : Number(row.soul_version),
    coreVersion: row.core_version === null ? null : Number(row.core_version),
    renderedText: row.rendered_text,
    renderedHash: row.rendered_hash,
    rendererVersion: row.renderer_version || undefined,
    promptContractVersion: row.prompt_contract_version || undefined,
    policyVersion: row.policy_version || undefined,
    budgetConfigHash: row.budget_config_hash || undefined,
    frozenAt: row.frozen_at,
    refreshedAt: row.refreshed_at || undefined,
    manifest: parseJson(row.manifest_json, null),
    notifiedSignatures: parseJson(row.notified_json, []),
    pendingChanges: parseJson(row.pending_json, []),
  }
}

/**
 * 供提示注入层签发 readRef：只对“确实进入渲染文本且未被截断”的常驻条目签发。
 * 绑定的是快照冻结时的版本/修订/指纹（而非当前最新），所以快照过期后据此提案会被 CAS 挡下。
 */
export function injectedEntriesOf(snapshot) {
  if (!snapshot || !snapshot.manifest || !Array.isArray(snapshot.manifest.entries)) return []
  return snapshot.manifest.entries.filter((e) => e.included && !e.excludedReason && !e.truncated && Number(e.chars) > 0).map((e) => ({
    path: e.path, version: e.version, entryRevision: e.entryRevision, contentHash: e.contentHash, entryId: e.entryId || undefined,
  }))
}
