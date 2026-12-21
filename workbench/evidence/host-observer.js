// workbench/evidence/host-observer.js
// ADR-0014 / T11·T35·T38：受信的本地宿主 observed 证据入口（host-only，不注册为 Bot 工具）。
//
// 为什么 Bot 不能调用它：observed 的信任根是「宿主在独立 worker 中真实执行检查并签名」。
// 本模块不暴露成任何 tool / HTTP 路由；Bot/QA 只能通过 evidence_add 自述（declared）。
// 宿主代码（或测试中的宿主替身）调用时：
//   1. 由本函数自己调用 runProjectCheckers（只接受 worker 判据，in-process 一律拒绝）；
//   2. 只接受真实返回、全部 pass、无降级、未跳过的结果对象（checkers 内 GENUINE_RUNS 防伪造）；
//   3. 用项目库旁本地密钥签名（authorityForDb），并把绑定字段（SHA/标准/环境/判据/产物）纳入签名；
//   4. 写入权威 evidence 表后立刻复验，返回证据与验签结论。
// 调用方无法传入 exitCode/ok/validity/签名来「自填通过」；这些全部由真实执行结果推导。

import { existsSync } from 'node:fs'
import { domainError, CODES } from '../domain/errors.js'
import { runProjectCheckers, issueObservedEvidence } from '../host/checkers.js'
import { authorityForDb } from '../application/delivery-provenance.js'
import { appendEvidence, getEvidence } from './store.js'
import { verifyEvidenceRecord } from './trust.js'

/** 默认判据：仓库自带 checker（worker 隔离）。调用方可传自己的 worker 判据清单。 */
export const DEFAULT_OBSERVED_CHECKERS = Object.freeze([
  Object.freeze({ name: 'repository', module: 'tools/engineering/checker.mjs', export: 'checkRepository', kind: 'async', trust: 'worker' }),
])

function needText(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw domainError(CODES.MISSING_PREREQUISITE, 'observe*Evidence 缺少绑定字段：' + name, { field: name })
  return value
}

/**
 * 在候选目录上真实运行 worker 判据，签发并落库一条 observed 证据。
 * @param {object} db ProjectDb
 * @param {object} options {
 *   candidateRoot, sliceId?, deliveryUnitId?, commitSha, standardVersion, environmentFingerprint,
 *   criterionIds?, criterionVersions?, artifactDigest?, checkers?, timeoutMs?, command?, type?, id?,
 *   expiresAt?, deploymentId?, environment?, postCheckId?, projectId?, workItemId?, runId?, checkDefinition?
 * }
 */
export async function observeEvidence(db, options = {}) {
  if (!db || !db.db || !db.projectId) throw domainError(CODES.INVALID, 'observeEvidence 需要已初始化的 ProjectDb')
  const o = options && typeof options === 'object' ? options : {}
  const candidateRoot = needText(o.candidateRoot, 'candidateRoot')
  if (!existsSync(candidateRoot)) throw domainError(CODES.MISSING_PREREQUISITE, '候选目录不存在：' + candidateRoot, { candidateRoot })
  if (o.projectId !== undefined && o.projectId !== db.projectId) {
    throw domainError(CODES.PERMISSION_DENIED, '不能为其它项目签发 observed 证据', { projectId: o.projectId, actual: db.projectId })
  }
  const sliceId = o.sliceId ? String(o.sliceId) : undefined
  const deliveryUnitId = o.deliveryUnitId ? String(o.deliveryUnitId) : undefined
  if (!sliceId && !deliveryUnitId) throw domainError(CODES.MISSING_PREREQUISITE, 'observeEvidence 需要 sliceId 或 deliveryUnitId')
  const commitSha = needText(o.commitSha, 'commitSha')
  const standardVersion = needText(o.standardVersion, 'standardVersion')
  const environmentFingerprint = needText(o.environmentFingerprint, 'environmentFingerprint')
  const checkers = Array.isArray(o.checkers) && o.checkers.length > 0 ? o.checkers : DEFAULT_OBSERVED_CHECKERS
  if (checkers.some((c) => !c || c.trust !== 'worker')) {
    throw domainError(CODES.UNTRUSTED_OBSERVER, 'observed 证据只接受独立 worker 判据；in-process 判据可读取宿主状态，不能作为独立观察')
  }
  const run = await runProjectCheckers(candidateRoot, { checkers, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) })
  if (run.skipped === true || run.ok !== true || run.trust.mode !== 'worker' || run.trust.degraded === true) {
    throw domainError(CODES.UNTRUSTED_OBSERVER, '宿主机检未在独立 worker 中全部通过，不能签发 observed 证据', {
      ok: run.ok, skipped: run.skipped, issues: run.issues, trust: run.trust,
    })
  }
  const authority = o.authority || authorityForDb(db)
  const signed = issueObservedEvidence({
    authority, run,
    projectId: db.projectId,
    sliceId, deliveryUnitId,
    commitSha, standardVersion, environmentFingerprint,
    criterionIds: o.criterionIds || [],
    criterionVersions: o.criterionVersions,
    artifactDigest: o.artifactDigest,
    checkDefinition: o.checkDefinition,
    command: o.command,
    type: o.type || 'test',
    id: o.id,
    expiresAt: o.expiresAt,
    deploymentId: o.deploymentId,
    environment: o.environment,
    postCheckId: o.postCheckId,
    workItemId: o.workItemId,
    runId: o.runId,
    observedAt: o.observedAt,
  })
  const stored = appendEvidence(db, signed)
  const envelope = getEvidence(db, stored.id)
  const verdict = verifyEvidenceRecord(authority, envelope)
  if (!verdict.trusted) {
    throw domainError(CODES.UNTRUSTED_EVIDENCE, '新签发的 observed 证据复验失败：' + verdict.reasons.join(','), { evidenceId: stored.id, verdict })
  }
  return {
    evidenceId: stored.id,
    evidence: envelope,
    verdict,
    trust: { level: verdict.level, origin: verdict.origin, trusted: true, signer: verdict.signer, countsForAdvancement: true },
    run: { ok: run.ok, trust: run.trust, checks: run.checks.map((c) => ({ name: c.name, status: c.status, trust: c.trust, resultHash: c.resultHash || null })) },
  }
}

/** 切片证据便捷入口（宿主调用）：绑定 sliceId 的真实执行 + 签名。 */
export async function observeSliceEvidence(db, options = {}) {
  const o = options && typeof options === 'object' ? options : {}
  if (!o.sliceId) throw domainError(CODES.MISSING_PREREQUISITE, 'observeSliceEvidence 需要 sliceId')
  return observeEvidence(db, { ...o, sliceId: String(o.sliceId), deliveryUnitId: undefined })
}
