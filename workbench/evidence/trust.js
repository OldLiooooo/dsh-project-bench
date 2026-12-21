// workbench/evidence/trust.js
// ADR-0014 / T11·T35：证据来源验证（供 slice_verify / gate_submit / 面板 / 对账共用）。
//
// 口径（fail-closed）：
//   - 只有验证权威验签通过的 observed（宿主 checker 签发）或受信 collector 证据才算 trusted；
//   - trusted 之外还要求证据自身绑定完整（commitSha + 标准 + 环境）且未被撤销/替代/过期（computeValidity === 'valid'）；
//   - evidence_add 的 Bot/QA 自述（source='declared'，无签名信封）只展示：level='declared'，trusted=false；
//   - 旧库里的裸布尔/自填 validity:'valid' → unknown，不算 trusted。

import { computeValidity } from '../domain/evidence.js'
import { domainError, CODES } from '../domain/errors.js'
import { getEvidence } from './store.js'

// 哪些验证权威可以影响验收，是组合根/独立宿主注入的信任决定，不能从项目目录里“自动发现”一把本地密钥就默认相信。
// 未显式注册时，所有 legacy 门禁保持关闭（fail-closed）；库级 verify 仍可供展示/自测。
const acceptanceAuthorities = new WeakMap()
export function registerAcceptanceAuthority(db, authority) {
  if (!db || !authority || typeof authority.verify !== 'function') throw new Error('registerAcceptanceAuthority 需要 db 与验证权威')
  // 显式注册本身就是组合根/受保护宿主的信任决定；仅测试或嵌入了真实受保护权威的调用方应调用它。
  // 普通业务代码/模型工具不能从工具面调用此函数；未注册的本地密钥默认仍为 untrusted。
  authority.trustedForAcceptance = true
  acceptanceAuthorities.set(db, authority)
  return authority
}
export function clearAcceptanceAuthority(db) { return acceptanceAuthorities.delete(db) }
export function registeredAcceptanceAuthority(db) { return acceptanceAuthorities.get(db) || null }
function gateAuthority(db, options = {}) {
  const candidate = options.authority || acceptanceAuthorities.get(db) || null
  return candidate && candidate.trustedForAcceptance === true && typeof candidate.verify === 'function' ? candidate : null
}

/**
 * 验证一条证据记录（信封或数据库读出的对象）。
 * @returns {{ id:string, level:string, origin:string, trusted:boolean, signer?:string, reasons:string[], validity:'valid'|'invalid'|'unknown' }}
 */
export function verifyEvidenceRecord(authority, evidence, options = {}) {
  if (!evidence || typeof evidence !== 'object' || !evidence.id) {
    return { id: evidence && evidence.id, level: 'unknown', origin: 'unknown', trusted: false, reasons: ['missing-evidence'], validity: 'unknown' }
  }
  if (!authority || typeof authority.verify !== 'function') {
    return { id: evidence.id, level: 'unknown', origin: 'unknown', trusted: false, reasons: ['no-authority'], validity: 'unknown' }
  }
  const verdict = authority.verify(evidence, options)
  const reasons = [...(verdict.reasons || [])]
  let validity = 'unknown'
  if (verdict.trusted) {
    const computed = computeValidity(evidence, { verifiedEvidenceIds: [evidence.id], now: options.now })
    if (computed === 'valid') validity = 'valid'
    else { validity = 'invalid'; reasons.push('binding-or-validity:' + computed) }
  }
  const trusted = Boolean(verdict.trusted && validity === 'valid')
  return {
    id: evidence.id,
    level: verdict.level,
    origin: verdict.origin,
    trusted,
    signedByAuthority: verdict.trusted === true,
    signer: verdict.signer,
    keyId: verdict.keyId,
    reasons: [...new Set(reasons)],
    validity,
  }
}

/** 读取某条证据的完整信封（含签名）；evidence_add 的裸行 result_summary 是纯文本，解析后没有 provenance。 */
export function readEvidenceEnvelope(db, id) {
  try { return getEvidence(db, id) } catch { return undefined }
}

function rawSourceOf(db, id) {
  try {
    const row = db.db.prepare('SELECT source FROM evidence WHERE id=? AND project_id=?').get(id, db.projectId)
    return row ? row.source : undefined
  } catch { return undefined }
}

function untrustedFallback(id, source, envelope) {
  if (source === 'declared' || (envelope && (envelope.origin === 'declared' || envelope.source === 'declared'))) {
    return { id, level: 'declared', origin: 'declared', trusted: false, signedByAuthority: false, reasons: ['declared-not-independently-observed'], validity: 'unknown' }
  }
  return { id, level: 'unknown', origin: 'unknown', trusted: false, signedByAuthority: false, reasons: ['no-provenance-envelope'], validity: 'unknown' }
}

/** 分类一条已存证据：有签名信封走验证权威；无信封的按 source 列区分 declared / unknown。 */
export function classifyStoredEvidence(db, authority, id, options = {}) {
  const envelope = readEvidenceEnvelope(db, id)
  const source = rawSourceOf(db, id)
  if (envelope && envelope.provenance) {
    return verifyEvidenceRecord(authority, envelope, options)
  }
  if (envelope && (envelope.origin === 'observed' || envelope.origin === 'collector')) {
    // 自称 observed/collector 但没有签名块 → 验证权威判 unknown。
    return verifyEvidenceRecord(authority, { ...envelope, source: source || envelope.source }, options)
  }
  return untrustedFallback(id, source, envelope)
}

/** 某切片下全部证据的可信度盘点（按写入顺序）。 */
export function sliceEvidenceTrust(db, sliceId, options = {}) {
  const authority = gateAuthority(db, options)
  let rows = []
  try {
    rows = db.db.prepare('SELECT id FROM evidence WHERE project_id=? AND slice_id=? ORDER BY created_at ASC, id ASC').all(db.projectId, sliceId)
  } catch { rows = [] }
  const items = rows.map((row) => classifyStoredEvidence(db, authority, row.id, options))
  const trusted = items.filter((item) => item.trusted).map((item) => item.id)
  return {
    sliceId,
    total: items.length,
    trusted,
    trustedCount: trusted.length,
    declaredCount: items.filter((item) => item.level === 'declared').length,
    unknownCount: items.filter((item) => item.level === 'unknown').length,
    items,
  }
}

/** 保守断言：切片没有任何已验证 provenance 的证据 → 抛 UNTRUSTED_EVIDENCE。 */
export function assertSliceHasTrustedEvidence(db, sliceId, options = {}) {
  const summary = sliceEvidenceTrust(db, sliceId, options)
  if (summary.trusted.length === 0) {
    throw domainError(CODES.UNTRUSTED_EVIDENCE,
      '缺少可独立核验的来源：本地项目密钥自签不算独立观察者；默认停止自动验收。需组合根显式注册受保护的真实权威并签发带目标绑定的 observed/collector 证据（切片 ' + sliceId + '）',
      { sliceId, total: summary.total, declaredCount: summary.declaredCount, unknownCount: summary.unknownCount, items: summary.items.map((i) => ({ id: i.id, level: i.level, trusted: i.trusted, reasons: i.reasons })) })
  }
  return summary
}

/** 给定证据 ID 列表逐条验证（gate_submit 用）；找不到信封的按 declared/unknown 处理。 */
export function evidenceTrustForIds(db, ids, options = {}) {
  const authority = gateAuthority(db, options)
  const items = (Array.isArray(ids) ? ids : []).map((id) => classifyStoredEvidence(db, authority, id, options))
  const trusted = items.filter((item) => item.trusted).map((item) => item.id)
  return {
    total: items.length,
    trusted,
    trustedCount: trusted.length,
    declaredCount: items.filter((item) => item.level === 'declared').length,
    unknownCount: items.filter((item) => item.level === 'unknown').length,
    items,
  }
}

/** 断言给定证据 ID 中至少有一条 trusted provenance 证据。 */
export function assertTrustedEvidenceAmong(db, ids, options = {}) {
  const summary = evidenceTrustForIds(db, ids, options)
  if (summary.trusted.length === 0) {
    throw domainError(CODES.UNTRUSTED_EVIDENCE,
      '缺少可独立核验的来源：本地项目密钥自签/模型自述不推进；需组合根显式注册独立受保护验证权威并签发与目标匹配的证据',
      { evidenceIds: ids, total: summary.total, declaredCount: summary.declaredCount, unknownCount: summary.unknownCount, items: summary.items.map((i) => ({ id: i.id, level: i.level, trusted: i.trusted, reasons: i.reasons })) })
  }
  return summary
}
