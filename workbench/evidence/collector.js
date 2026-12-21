// workbench/evidence/collector.js
// ADR-0009 §10/§12 + ADR-0014 T11
// 层：evidence — 证据采集与规范化（把外部机器可读结果转为 Evidence 输入）。
// 边界：不把 Agent 自述当独立验证证据；不直接推进状态（application 负责）。
//       来源验证链缺失 → validity='unknown'，只有验证权威确认的 observed/collector 才能是 'valid'。

import { domainError, CODES } from '../domain/errors.js'
import { EVIDENCE_TYPES } from '../domain/evidence.js'
import { canonicalJson, sha256Hex } from '../application/delivery-provenance.js'

/**
 * 把一个采集结果规范化为 Evidence 输入（不签发、不授信）。
 * @param {object} result { type, sourceSystem, sourceRef, command, exitCode, outputHash, commitSha, ... }
 * @param {object} [options] { authority? } 只有提供了权威且结果的 provenance 验签通过，validity 才是 valid。
 */
export function normalizeEvidence(result, options = {}) {
  if (!result || !result.sourceSystem) throw domainError(CODES.INVALID, '采集结果需要 sourceSystem')
  const type = result.type || (result.exitCode !== undefined ? 'test' : 'code-check')
  if (!EVIDENCE_TYPES.includes(type)) throw domainError(CODES.INVALID, '证据类型非法：' + type)
  // exitCode 非 0 不产生"通过"证据（如实记录为失败）。
  const passed = result.exitCode === undefined ? result.passed !== false : result.exitCode === 0
  const normalized = {
    id: result.id,
    type,
    sourceSystem: result.sourceSystem,
    sourceRef: result.sourceRef,
    command: result.command,
    exitCode: result.exitCode,
    outputHash: result.outputHash,
    commitSha: result.commitSha,
    criterionIds: Array.isArray(result.criterionIds) ? result.criterionIds : [],
    criterionVersions: result.criterionVersions,
    standardVersion: result.standardVersion,
    environment: result.environment,
    environmentFingerprint: result.environmentFingerprint || result.environmentFingerprintHash,
    artifactUri: result.artifactUri,
    artifactHash: result.artifactHash,
    artifactDigest: result.artifactDigest || result.artifactHash,
    durationMs: result.durationMs,
    deliveryUnitId: result.deliveryUnitId,
    workItemId: result.workItemId,
    runId: result.runId,
    botId: result.botId,
    provenance: result.provenance,
    origin: result.origin || (result.provenance && result.provenance.origin) || 'declared',
    createdBy: result.createdBy || 'collector',
    // 只有受信 observed/collector 且通过验签才 valid；否则来源链缺失 → unknown。
    validity: 'unknown',
  }
  if (!passed) {
    normalized.validity = 'stale'
    return normalized
  }
  if (result.provenance && options && options.authority && typeof options.authority.verify === 'function') {
    // 已签名的证据必须原样验签（不能先裁剪字段再验，否则签名必然不匹配）。
    // 验签通过时保留原始签名信封全部字段，只附加规范化结论。
    const verdict = options.authority.verify(result)
    if (verdict.trusted) return { ...result, origin: result.origin || (result.provenance && result.provenance.origin), validity: 'valid' }
    normalized.provenance = result.provenance
    return normalized
  }
  return normalized
}

/** 复用判据：同 SHA + 同标准/环境 + 同验证输入 → 可复用结果（返回 cache key）。 */
export function reuseKey(result) {
  const env = result.environmentFingerprint || result.environmentFingerprintHash || result.environment || '-'
  return [result.type, result.commitSha || '-', env, result.standardVersion || '-', result.command || '-', (result.criterionIds || []).join(',')].join('|')
}

export { canonicalJson, sha256Hex }
