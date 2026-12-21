// workbench/application/delivery-service.js
// ADR-0009 §6/§7/§10/§14 + ADR-0014（T04/T11/T35–T38）
// 层：application — DeliveryUnit 生命周期用例与「可重建版本链」。
//
// ADR-0014 追加记录（全部放在 unit.facts.provenanceLedger，随交付单元同一事务保存）：
//   verifications[]  验收轮次：project + unit + 被测 SHA + 标准版本 + 环境指纹 + 独立 QA + 证据 ID
//   integrations[]   集成事实：仓库/目标分支/PR/实际 head/CI 检查对象/实际 merge SHA/来源/观察时间
//   builds[]         构建身份：buildId + 项目版本 + 完整源 SHA + 配置/依赖指纹 + 产物摘要 + schema 区间
//   deployments[]    每次部署/重部署/回滚都是新 deploymentId；previousDeploymentId 串链
//   postChecks[]     发布验证：绑定 deploymentId + environment + artifactDigest
//   current{}        当前指针：verificationId / integrationId / buildId / deploymentId / postCheckId
//
// 规则：当前结论只从「当前指针 + 有效证据」推导，绝不从上一轮成功继承。
//   - evidence_add 的 Bot 自述（declared）只展示，recordVerification 拒绝。
//   - 同一 verificationId 同输入幂等；同 ID 改输入 → VERIFICATION_ROUND_CONFLICT。
//   - A→B 后指针指向 B；撤销 B 只让当前结论失效，永不退回 A。
//   - 新部署（含重部署同一产物/回滚）清空 postCheck 指针；错配 → DEPLOYMENT_PROOF_MISMATCH。

import { randomBytes } from 'node:crypto'
import {
  emptyState, transition, isFullyDelivered, isMergedToMain, AXES, effectiveVerification, checkVerificationPassed,
} from '../domain/delivery-unit.js'
import { domainError, CODES, missingPrerequisite, staleEvidence, needsReconciliation } from '../domain/errors.js'
import {
  computeValidity, standardBindingOf, environmentBindingOf, missingEvidenceBindings, coversCriterion,
} from '../domain/evidence.js'
import { canonicalJson, sha256Hex } from './delivery-provenance.js'
import { normalizePrFacts } from '../integrations/git-hosting.js'

export const LEDGER_KEY = 'provenanceLedger'
export const DEFAULT_INTEGRATION_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** 默认内存仓储（demo/测试）；生产可替换为 SQLite 仓储。 */
export function createInMemoryDeliveryRepository() {
  const units = new Map()
  return {
    get(id) { return units.get(id) },
    save(unit) { units.set(unit.id, unit); return unit },
    list() { return [...units.values()] },
    appendAudit(entry) { (this.audit ||= []).push(entry) },
  }
}

function genId(prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + randomBytes(5).toString('hex')
}

function emptyLedger() {
  return {
    version: 1,
    verifications: [],
    integrations: [],
    builds: [],
    deployments: [],
    postChecks: [],
    integrationConflict: null,
    current: { verificationId: null, integrationId: null, buildId: null, deploymentId: null, postCheckId: null },
  }
}

function ensureLedger(unit) {
  if (!unit.facts || typeof unit.facts !== 'object') unit.facts = {}
  let ledger = unit.facts[LEDGER_KEY]
  if (!ledger || typeof ledger !== 'object') {
    ledger = emptyLedger()
    unit.facts[LEDGER_KEY] = ledger
  }
  for (const key of ['verifications', 'integrations', 'builds', 'deployments', 'postChecks']) {
    if (!Array.isArray(ledger[key])) ledger[key] = []
  }
  if (!ledger.current || typeof ledger.current !== 'object') ledger.current = emptyLedger().current
  for (const key of ['verificationId', 'integrationId', 'buildId', 'deploymentId', 'postCheckId']) {
    if (ledger.current[key] === undefined) ledger.current[key] = null
  }
  return ledger
}

function criteriaIdsOf(criteria) {
  return (Array.isArray(criteria) ? criteria : [])
    .map((c) => (typeof c === 'string' ? c : c && c.id))
    .filter(Boolean)
    .map(String)
}

function criterionVersionsFrom(criteria, standardVersion) {
  const out = {}
  for (const c of Array.isArray(criteria) ? criteria : []) {
    const id = typeof c === 'string' ? c : c && c.id
    if (!id) continue
    const v = c && typeof c === 'object' && c.version !== undefined ? c.version : standardVersion
    if (v !== undefined && v !== null && v !== '') out[String(id)] = v
  }
  return out
}

function nonEmpty(value) {
  return typeof value === 'string' ? value.trim() !== '' : value !== undefined && value !== null
}

function hasKeys(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
}

export function createDeliveryService(repository, options = {}) {
  const repo = repository || createInMemoryDeliveryRepository()
  const opts = options && typeof options === 'object' ? options : {}
  const authority = opts.authority || null
  const now = typeof opts.now === 'function' ? () => new Date(opts.now()).toISOString() : () => new Date().toISOString()
  const maxIntegrationAgeMs = Number.isFinite(Number(opts.maxIntegrationAgeMs)) && Number(opts.maxIntegrationAgeMs) > 0
    ? Number(opts.maxIntegrationAgeMs)
    : DEFAULT_INTEGRATION_MAX_AGE_MS

  function createUnit(input) {
    const id = input.id || ('du-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7))
    const unit = {
      id,
      projectId: input.projectId,
      goalId: input.goalId,
      title: input.title || id,
      state: emptyState(),
      workItems: input.workItems || [],
      acceptanceCriteria: input.acceptanceCriteria || [],
      evidence: [],
      facts: {},
      worktree: null,
      createdAt: input.createdAt || now(),
      updatedAt: input.createdAt || now(),
    }
    ensureLedger(unit)
    return repo.save(unit)
  }

  function getUnit(id) {
    const unit = repo.get(id)
    if (!unit) throw domainError(CODES.NOT_FOUND, 'DeliveryUnit 不存在：' + id)
    ensureLedger(unit)
    return unit
  }

  function audit(unit, entry) {
    try {
      if (typeof repo.appendAudit === 'function') repo.appendAudit({ unitId: unit.id, at: now(), ...entry })
    } catch { /* 审计写失败不掩盖已完成的单元状态（SQLite 下由外层事务回滚） */ }
  }

  /** 更新晋级事实（worktree / evidence / pr / ci / deployment 等），不直接改状态。 */
  function recordFacts(id, facts) {
    const unit = getUnit(id)
    const incoming = facts && typeof facts === 'object' ? facts : {}
    unit.facts = { ...unit.facts, ...incoming }
    ensureLedger(unit)
    if (incoming.worktree !== undefined) unit.worktree = incoming.worktree
    if (Array.isArray(incoming.evidence)) unit.evidence = incoming.evidence
    if (Array.isArray(incoming.acceptanceCriteria)) unit.acceptanceCriteria = incoming.acceptanceCriteria
    unit.updatedAt = now()
    return repo.save(unit)
  }

  /** 追加一条已签名证据（内存仓储/测试便捷入口；SQLite 由 evidence/store.appendEvidence 写权威表）。 */
  function recordEvidence(id, evidence) {
    const unit = getUnit(id)
    if (!evidence || !evidence.id) throw domainError(CODES.INVALID, '证据必须带 id')
    const copied = JSON.parse(JSON.stringify(evidence))
    const existing = (unit.evidence || []).findIndex((e) => e.id === copied.id)
    if (existing >= 0) unit.evidence[existing] = copied
    else unit.evidence = [...(unit.evidence || []), copied]
    unit.updatedAt = now()
    repo.save(unit)
    return copied
  }

  function evidencePool(unit, inline) {
    const map = new Map()
    for (const ev of Array.isArray(unit.evidence) ? unit.evidence : []) if (ev && ev.id) map.set(ev.id, ev)
    for (const ev of Array.isArray(unit.facts && unit.facts.evidence) ? unit.facts.evidence : []) if (ev && ev.id && !map.has(ev.id)) map.set(ev.id, ev)
    for (const ev of Array.isArray(inline) ? inline : []) if (ev && ev.id) map.set(ev.id, ev)
    return map
  }

  function trustOf(ev) {
    if (!authority || typeof authority.verify !== 'function') {
      return { level: 'unknown', origin: 'unknown', trusted: false, reasons: ['no-authority'] }
    }
    // 默认本地密钥/同用户自签不能证明独立执行；未显式注入受保护权威时，验收保持 unknown/拒绝。
    if (authority.trustedForAcceptance !== true) {
      return { level: 'unknown', origin: 'unknown', trusted: false, reasons: ['authority-not-independently-trusted'] }
    }
    return authority.verify(ev)
  }

  function currentContext(unit) {
    const facts = unit.facts || {}
    const worktree = unit.worktree || facts.worktree || null
    return {
      currentSha: facts.currentSha || facts.targetSha || (worktree && (worktree.headSha || worktree.commitSha)) || undefined,
      standardVersion: facts.standardVersion,
      environmentFingerprint: facts.environmentFingerprint || facts.environment,
      criterionVersions: facts.criterionVersions,
      acceptanceCriteria: Array.isArray(unit.acceptanceCriteria) ? unit.acceptanceCriteria : [],
    }
  }

  // -------------------------------------------------------------------------
  // 验收轮次（T35 / V1）
  // -------------------------------------------------------------------------

  function verifyRoundEvidence(unit, bind, evidenceById, evidenceIds) {
    const acceptance = criteriaIdsOf(unit.acceptanceCriteria)
    const problems = []
    if (!evidenceIds.length) problems.push('evidence-ids-empty')
    const validList = []
    const trustedIds = []
    for (const id of evidenceIds) {
      const ev = evidenceById.get(id)
      if (!ev) { problems.push('evidence-missing:' + id); continue }
      const verdict = trustOf(ev)
      if (!verdict.trusted) {
        problems.push('evidence-untrusted:' + id + ':' + (verdict.level || 'unknown') + (verdict.reasons && verdict.reasons.length ? ':' + verdict.reasons.join(',') : ''))
        continue
      }
      const missing = missingEvidenceBindings(ev)
      if (missing.length) { problems.push('evidence-binding-missing:' + id + ':' + missing.join(',')); continue }
      if (ev.commitSha !== bind.commitSha) { problems.push('evidence-sha-mismatch:' + id); continue }
      if (standardBindingOf(ev) !== bind.standardVersion) { problems.push('evidence-standard-mismatch:' + id); continue }
      if (environmentBindingOf(ev) !== bind.environmentFingerprint) { problems.push('evidence-environment-mismatch:' + id); continue }
      const validity = computeValidity(ev, {
        currentSha: bind.commitSha,
        environmentFingerprint: bind.environmentFingerprint,
        criterionVersions: hasKeys(bind.criterionVersions) ? bind.criterionVersions : undefined,
        verifiedEvidenceIds: [ev.id],
        now: now(),
      })
      if (validity !== 'valid') { problems.push('evidence-invalid:' + id + ':' + validity); continue }
      validList.push(ev)
      trustedIds.push(ev.id)
    }
    if (acceptance.length > 0) {
      const covered = new Set()
      for (const ev of validList) for (const cid of Array.isArray(ev.criterionIds) ? ev.criterionIds : []) covered.add(String(cid))
      const uncovered = acceptance.filter((id) => !covered.has(id))
      if (uncovered.length) problems.push('criteria-uncovered:' + uncovered.join(','))
    } else if (validList.length === 0) {
      problems.push('no-valid-evidence')
    }
    return { ok: problems.length === 0, problems, validList, trustedIds, acceptance }
  }

  /**
   * 记录一轮验收（ADR-0014 T35）。
   * @param {string} unitId
   * @param {object} input { verificationId?, commitSha|targetSha, standardVersion, environmentFingerprint,
   *   criterionVersions?, qa:{verifierId,sessionId,independent:true}|verifiedBy+independentQa, evidenceIds?, evidence?,
   *   checkDefinition?, checkInputHash?, outcome?, passed?, reworkWorkItemId?, issueIds? }
   */
  function recordVerification(unitId, input = {}) {
    const unit = getUnit(unitId)
    const ledger = ensureLedger(unit)
    const bind = {
      commitSha: input.commitSha || input.targetSha || '',
      standardVersion: input.standardVersion,
      environmentFingerprint: input.environmentFingerprint || input.environment,
    }
    if (!nonEmpty(bind.commitSha)) throw missingPrerequisite('验收轮次缺少被测 SHA（commitSha）')
    if (!nonEmpty(bind.standardVersion)) throw missingPrerequisite('验收轮次缺少标准版本（standardVersion）')
    if (!nonEmpty(bind.environmentFingerprint)) throw missingPrerequisite('验收轮次缺少环境指纹（environmentFingerprint）')
    const ctx = currentContext(unit)
    const qa = input.qa && typeof input.qa === 'object' ? input.qa : {}
    const qaVerifier = qa.verifierId || qa.id || qa.verifier || input.verifiedBy || input.qaVerifier
    const qaSession = qa.sessionId || input.qaSessionId
    const qaIndependent = qa.independent === true || input.independentQa === true || input.qaIndependent === true || input.independent === true
    if (!nonEmpty(qaVerifier) || qaIndependent !== true) {
      throw missingPrerequisite('验收轮次必须绑定独立 QA（qa.verifierId + qa.independent=true）', { qa })
    }
    if (input.implementerId && String(input.implementerId) === String(qaVerifier)) {
      throw domainError(CODES.PERMISSION_DENIED, 'SELF_VERIFICATION_DENIED：实现者不能独立验收自己的提交', { verifierId: qaVerifier })
    }
    const criterionVersions = input.criterionVersions && typeof input.criterionVersions === 'object'
      ? { ...input.criterionVersions }
      : (ctx.criterionVersions && typeof ctx.criterionVersions === 'object' && Object.keys(ctx.criterionVersions).length > 0
        ? { ...ctx.criterionVersions }
        : criterionVersionsFrom(unit.acceptanceCriteria, bind.standardVersion))
    const acceptanceIds = criteriaIdsOf(unit.acceptanceCriteria)
    const checkDefinition = input.checkDefinition && typeof input.checkDefinition === 'object'
      ? input.checkDefinition
      : { name: input.checkName || 'host-observed-tests', version: String(input.checkVersion || '1') }
    const inline = Array.isArray(input.evidence) ? input.evidence : []
    const evidenceById = evidencePool(unit, inline)
    const evidenceIds = Array.isArray(input.evidenceIds) ? input.evidenceIds.map(String) : inline.map((e) => e && e.id).filter(Boolean)
    const outcome = input.outcome === 'rejected' || input.passed === false ? 'rejected' : 'passed'
    if (outcome === 'rejected' && !input.reworkWorkItemId && !(Array.isArray(input.issueIds) && input.issueIds.length)) {
      throw missingPrerequisite('验收驳回必须关联问题或返工 WorkItem', { input })
    }
    const normalized = {
      projectId: unit.projectId || null,
      deliveryUnitId: unit.id,
      commitSha: bind.commitSha,
      standardVersion: bind.standardVersion,
      environmentFingerprint: bind.environmentFingerprint,
      criterionVersions,
      criterionIds: acceptanceIds,
      qa: { verifierId: String(qaVerifier), sessionId: qaSession ? String(qaSession) : null, independent: true },
      checkDefinition,
      checkInputHash: input.checkInputHash || input.checkDigest || input.inputDigest || null,
      evidenceIds: [...new Set(evidenceIds)].sort(),
      outcome,
    }
    const inputDigest = sha256Hex(canonicalJson(normalized))
    const verificationId = input.verificationId ? String(input.verificationId) : genId('ver')
    const existing = ledger.verifications.find((r) => r.verificationId === verificationId)
    if (existing) {
      if (existing.inputDigest === inputDigest) {
        return { unit, record: existing, changed: false, idempotent: true, verificationId }
      }
      throw domainError(CODES.VERIFICATION_ROUND_CONFLICT, '同一 verificationId 的输入不一致，禁止用本轮覆盖旧轮：' + verificationId, {
        verificationId, existingInputDigest: existing.inputDigest, inputDigest,
      })
    }
    let verified = null
    if (outcome === 'passed') {
      if (ctx.currentSha && ctx.currentSha !== bind.commitSha) {
        throw staleEvidence('验收目标 SHA ' + bind.commitSha + ' 与当前被测版本 ' + ctx.currentSha + ' 不一致', { targetSha: bind.commitSha, currentSha: ctx.currentSha })
      }
      verified = verifyRoundEvidence(unit, { ...bind, criterionVersions }, evidenceById, normalized.evidenceIds)
      if (!verified.ok) {
        throw domainError(CODES.UNTRUSTED_EVIDENCE, '验收轮次不能推进：证据未通过来源验证或绑定不完整（' + verified.problems.join('；') + '）', {
          problems: verified.problems, verificationId, commitSha: bind.commitSha,
        })
      }
    }
    const at = now()
    const record = {
      verificationId,
      projectId: normalized.projectId,
      deliveryUnitId: unit.id,
      ...normalized,
      status: outcome === 'passed' ? 'passed' : 'rejected',
      passed: outcome === 'passed',
      inputDigest,
      createdAt: at,
      recordedAt: at,
      reworkWorkItemId: input.reworkWorkItemId || null,
      issueIds: Array.isArray(input.issueIds) ? input.issueIds : [],
    }
    // 当前被测上下文随轮次固定：后续 recordFacts 改动 currentSha/标准/环境会让旧轮自然失效。
    unit.facts.currentSha = bind.commitSha
    unit.facts.targetSha = bind.commitSha
    unit.facts.standardVersion = bind.standardVersion
    unit.facts.environmentFingerprint = bind.environmentFingerprint
    unit.facts.criterionVersions = criterionVersions
    ledger.verifications.push(record)
    const previousId = ledger.current.verificationId
    ledger.current.verificationId = verificationId
    let state = unit.state
    if (outcome === 'passed') {
      if (state.verification === 'rejected') state = transition(state, 'verification', 'pending', {}).state
      if (state.verification !== 'passed') {
        const facts = {
          targetSha: bind.commitSha, currentSha: bind.commitSha,
          acceptanceCriteria: unit.acceptanceCriteria,
          evidence: verified.validList,
          verifiedEvidenceIds: verified.trustedIds,
          environmentFingerprint: bind.environmentFingerprint,
          ...(hasKeys(criterionVersions) ? { criterionVersions } : {}),
          now: at,
        }
        state = transition(state, 'verification', 'passed', facts).state
      }
    } else {
      if (state.verification === 'pending' || state.verification === 'passed') {
        state = transition(state, 'verification', 'rejected', {
          reworkWorkItemId: input.reworkWorkItemId, issueIds: input.issueIds,
        }).state
      }
    }
    unit.state = state
    unit.updatedAt = at
    repo.save(unit)
    audit(unit, {
      axis: 'verification', from: previousId || null, to: verificationId, event: 'verification/recorded',
      verificationId, commitSha: bind.commitSha, standardVersion: bind.standardVersion,
      environmentFingerprint: bind.environmentFingerprint, outcome, evidenceIds: normalized.evidenceIds,
    })
    return { unit, record, changed: true, idempotent: false, verificationId }
  }

  /** 撤销某轮验收：只追加撤销事实，不回退指针，更不退回更早的轮次。 */
  function revokeVerification(unitId, verificationId, meta = {}) {
    const unit = getUnit(unitId)
    const ledger = ensureLedger(unit)
    const record = ledger.verifications.find((r) => r.verificationId === verificationId)
    if (!record) throw domainError(CODES.NOT_FOUND, '验收轮次不存在：' + verificationId)
    if (record.status === 'revoked') return { unit, record, changed: false }
    record.status = 'revoked'
    record.revokedAt = now()
    record.revokedBy = meta.by || 'qa'
    record.revokeReason = meta.reason || 'revoked'
    unit.updatedAt = now()
    repo.save(unit)
    audit(unit, { axis: 'verification', event: 'verification/revoked', verificationId, reason: record.revokeReason, by: record.revokedBy })
    return { unit, record, changed: true }
  }

  /** 当前验收结论（只认当前指针指向的那一轮）。 */
  function evaluateVerification(unitOrId) {
    const unit = typeof unitOrId === 'string' ? getUnit(unitOrId) : unitOrId
    const ledger = ensureLedger(unit)
    const raw = unit.state && unit.state.verification
    const id = ledger.current.verificationId
    if (!id) {
      if (raw === 'passed') {
        return { status: 'legacy_unverified', verificationId: null, record: null, reasons: ['legacy-state-without-verification-round'], legacy: true }
      }
      return { status: raw || 'pending', verificationId: null, record: null, reasons: [], legacy: false }
    }
    const record = ledger.verifications.find((r) => r.verificationId === id)
    if (!record) return { status: 'unknown', verificationId: id, record: null, reasons: ['verification-record-missing'] }
    const base = { verificationId: id, record }
    if (record.status === 'revoked') return { ...base, status: 'stale', reasons: ['verification-revoked'] }
    if (record.outcome === 'rejected' || record.status === 'rejected' || raw === 'rejected') return { ...base, status: 'rejected', reasons: ['verification-rejected'] }
    if (record.projectId !== (unit.projectId || null) || record.deliveryUnitId !== unit.id) {
      return { ...base, status: 'stale', reasons: ['verification-scope-mismatch'] }
    }
    const ctx = currentContext(unit)
    const reasons = []
    if (!nonEmpty(ctx.currentSha)) reasons.push('current-sha-missing')
    else if (ctx.currentSha !== record.commitSha) reasons.push('sha-changed')
    if (!nonEmpty(ctx.standardVersion)) reasons.push('standard-missing')
    else if (ctx.standardVersion !== record.standardVersion) reasons.push('standard-changed')
    if (!nonEmpty(ctx.environmentFingerprint)) reasons.push('environment-missing')
    else if (ctx.environmentFingerprint !== record.environmentFingerprint) reasons.push('environment-changed')
    if (hasKeys(record.criterionVersions) && hasKeys(ctx.criterionVersions) && canonicalJson(record.criterionVersions) !== canonicalJson(ctx.criterionVersions)) {
      reasons.push('criteria-changed')
    }
    const currentCriteria = criteriaIdsOf(unit.acceptanceCriteria)
    for (const cid of currentCriteria) {
      if (!Array.isArray(record.criterionIds) || !record.criterionIds.includes(cid)) { reasons.push('criteria-changed'); break }
    }
    if (!record.qa || record.qa.independent !== true || !nonEmpty(record.qa.verifierId)) reasons.push('qa-not-independent')
    const evidenceById = evidencePool(unit)
    const validEvidence = []
    const trustedIds = []
    for (const eid of Array.isArray(record.evidenceIds) ? record.evidenceIds : []) {
      const ev = evidenceById.get(eid)
      if (!ev) { reasons.push('evidence-missing:' + eid); continue }
      const verdict = trustOf(ev)
      if (!verdict.trusted) { reasons.push('evidence-untrusted:' + eid); continue }
      if (ev.commitSha !== record.commitSha || standardBindingOf(ev) !== record.standardVersion || environmentBindingOf(ev) !== record.environmentFingerprint) {
        reasons.push('evidence-binding-mismatch:' + eid); continue
      }
      const validity = computeValidity(ev, {
        currentSha: record.commitSha, environmentFingerprint: record.environmentFingerprint,
        criterionVersions: hasKeys(record.criterionVersions) ? record.criterionVersions : undefined,
        verifiedEvidenceIds: [ev.id], now: now(),
      })
      if (validity !== 'valid') { reasons.push('evidence-' + validity + ':' + eid); continue }
      validEvidence.push(ev); trustedIds.push(ev.id)
    }
    if (validEvidence.length === 0) reasons.push('no-valid-evidence')
    if (currentCriteria.length > 0) {
      const covered = new Set()
      for (const ev of validEvidence) for (const cid of Array.isArray(ev.criterionIds) ? ev.criterionIds : []) covered.add(String(cid))
      const uncovered = currentCriteria.filter((cid) => !covered.has(cid))
      if (uncovered.length) reasons.push('criteria-uncovered:' + uncovered.join(','))
    }
    // 同时用 domain 的纯函数复核（它与 computeValidity 共用同一口径）。
    if (reasons.length === 0) {
      try {
        checkVerificationPassed({
          targetSha: record.commitSha, currentSha: record.commitSha, acceptanceCriteria: unit.acceptanceCriteria,
          evidence: validEvidence, verifiedEvidenceIds: trustedIds, environmentFingerprint: record.environmentFingerprint,
          criterionVersions: hasKeys(record.criterionVersions) ? record.criterionVersions : undefined, now: now(),
        })
      } catch (error) { reasons.push('domain:' + (error && error.code ? error.code : String(error))) }
    }
    if (reasons.length > 0) {
      const status = reasons.every((r) => r === 'current-sha-missing' || r === 'standard-missing' || r === 'environment-missing') ? 'unknown' : 'stale'
      return { ...base, status, reasons: [...new Set(reasons)], validEvidence, trustedEvidenceIds: trustedIds }
    }
    return { ...base, status: 'passed', reasons: [], validEvidence, trustedEvidenceIds: trustedIds }
  }

  // -------------------------------------------------------------------------
  // 集成事实（T36 / V3）
  // -------------------------------------------------------------------------

  function equivalenceAccepted(eq, normalized) {
    if (!eq || typeof eq !== 'object' || eq.verified !== true) return false
    if (!['tree', 'artifact'].includes(eq.method)) return false
    if (!nonEmpty(eq.value)) return false
    if (eq.sourceSha !== normalized.actualHead || eq.targetSha !== normalized.mergeSha) return false
    const verdict = trustOf(eq)
    return verdict.trusted === true
  }

  function recordIntegration(unitId, input = {}) {
    const unit = getUnit(unitId)
    const ledger = ensureLedger(unit)
    const normalized = normalizePrFacts(input)
    const integrationId = input.integrationId ? String(input.integrationId) : genId('int')
    const observedAt = normalized.observedAt || (normalized.trust === 'observed' ? now() : null)
    const recordCore = {
      integrationId,
      projectId: unit.projectId || null,
      deliveryUnitId: unit.id,
      repository: normalized.repository || null,
      targetBranch: normalized.targetBranch || null,
      pr: normalized.pr,
      actualHead: normalized.actualHead || null,
      headSha: normalized.actualHead || null,
      ci: normalized.ci,
      mergeSha: normalized.mergeSha || null,
      merged: normalized.merged === true,
      trust: normalized.trust,
      origin: normalized.origin,
      source: normalized.source,
      observedAt,
      available: normalized.available !== false,
      reason: normalized.reason || null,
      equivalence: normalized.equivalence && equivalenceAccepted(normalized.equivalence, normalized)
        ? { ...normalized.equivalence, accepted: true }
        : (normalized.equivalence ? { ...normalized.equivalence, accepted: false } : null),
    }
    const inputDigest = sha256Hex(canonicalJson(recordCore))
    const existing = ledger.integrations.find((r) => r.integrationId === integrationId)
    if (existing) {
      if (existing.inputDigest === inputDigest) return { unit, record: existing, changed: false, idempotent: true, integrationId }
      throw domainError(CODES.INTEGRATION_RECORD_CONFLICT, '同一 integrationId 的事实不一致：' + integrationId, { integrationId })
    }
    const record = { ...recordCore, inputDigest, createdAt: now(), recordedAt: now() }
    const currentRec = ledger.integrations.find((r) => r.integrationId === ledger.current.integrationId)
    const incomingTime = observedAt ? Date.parse(observedAt) : Date.now()
    const currentTime = currentRec && currentRec.observedAt ? Date.parse(currentRec.observedAt) : -Infinity
    let applied = true
    if (currentRec && Number.isFinite(incomingTime) && Number.isFinite(currentTime) && incomingTime < currentTime) {
      // 迟到的旧观察：如实保存，但不覆盖当前指针，并把冲突标出来让自动推进停下。
      applied = false
      ledger.integrationConflict = { reason: 'out-of-order-observation', currentId: currentRec.integrationId, incomingId: integrationId, at: now() }
    } else {
      ledger.current.integrationId = integrationId
      ledger.integrationConflict = null
    }
    if (normalized.trust === 'observed' && normalized.repository && !unit.facts.repository) unit.facts.repository = normalized.repository
    if (normalized.trust === 'observed' && normalized.targetBranch && !unit.facts.targetBranch) unit.facts.targetBranch = normalized.targetBranch
    unit.updatedAt = now()
    ledger.integrations.push(record)
    repo.save(unit)
    audit(unit, { axis: 'integration', event: 'integration/recorded', integrationId, applied, trust: record.trust, headSha: record.actualHead, mergeSha: record.mergeSha, observedAt })
    return { unit, record, changed: true, idempotent: false, integrationId, applied, conflict: Boolean(ledger.integrationConflict) }
  }

  /** 当前集成的可发布候选状态：只认当前指针，外部事实过旧/矛盾/离线/CI 指旧 head 都不放行。 */
  function evaluateIntegration(unitOrId) {
    const unit = typeof unitOrId === 'string' ? getUnit(unitOrId) : unitOrId
    const ledger = ensureLedger(unit)
    const id = ledger.current.integrationId
    const raw = unit.state && unit.state.integration
    if (!id) {
      return { status: raw === 'merged' ? 'legacy_unverified' : (raw || 'not_started'), merged: false, mergedObserved: false, releasable: false, reasons: ['no-integration-record'], integrationId: null, record: null }
    }
    const record = ledger.integrations.find((r) => r.integrationId === id)
    if (!record) return { status: 'unknown', merged: false, mergedObserved: false, releasable: false, reasons: ['integration-record-missing'], integrationId: id, record: null }
    const base = { integrationId: id, record, mergeSha: record.mergeSha || null, actualHead: record.actualHead || null, trust: record.trust }
    if (record.available === false || record.trust === 'unknown') {
      return { ...base, status: 'unknown', merged: false, mergedObserved: false, releasable: false, reasons: ['hosting-unavailable'] }
    }
    if (record.trust === 'declared') {
      return { ...base, status: 'declared', merged: false, mergedObserved: false, releasable: false, reasons: ['declared-not-observed'] }
    }
    const facts = unit.facts || {}
    const fatal = []
    if (ledger.integrationConflict) fatal.push('integration-facts-conflict')
    if (record.projectId !== (unit.projectId || null) || record.deliveryUnitId !== unit.id) fatal.push('integration-scope-mismatch')
    if (facts.targetBranch && record.targetBranch && facts.targetBranch !== record.targetBranch) fatal.push('target-changed')
    if (facts.repository && record.repository && facts.repository !== record.repository) fatal.push('repository-changed')
    if (record.pr && record.pr.targetBranch && record.targetBranch && record.pr.targetBranch !== record.targetBranch) fatal.push('target-mismatch')
    if (!nonEmpty(record.repository)) fatal.push('repository-missing')
    if (!nonEmpty(record.targetBranch)) fatal.push('target-branch-missing')
    if (!record.pr || !nonEmpty(record.pr.id)) fatal.push('pr-missing')
    if (!nonEmpty(record.actualHead)) fatal.push('actual-head-missing')
    if (!nonEmpty(record.observedAt)) fatal.push('observation-time-missing')
    else {
      const observed = Date.parse(record.observedAt)
      const at = Date.parse(now())
      if (!Number.isFinite(observed)) fatal.push('observation-time-invalid')
      else if (at - observed > maxIntegrationAgeMs) fatal.push('observation-stale')
      else if (observed - at > 5 * 60 * 1000) fatal.push('observation-time-in-future')
    }
    const mergedFlag = record.merged === true && nonEmpty(record.mergeSha)
    if (!mergedFlag) fatal.push('not-merged')
    if (!record.ci || record.ci.passed !== true) fatal.push('ci-not-passed')
    if (!record.ci || !nonEmpty(record.ci.checkedSha)) fatal.push('ci-head-unknown')
    else if (record.ci.checkedSha !== record.actualHead) fatal.push('ci-stale-head')
    const eq = record.equivalence && record.equivalence.accepted === true
    const differs = mergedFlag && nonEmpty(record.actualHead) && record.mergeSha !== record.actualHead
    const requiresReverification = differs && !eq
    const mergedObserved = mergedFlag && fatal.length === 0
    const requiredSha = mergedObserved ? (eq ? record.actualHead : record.mergeSha) : null
    let verificationOk = false
    if (mergedObserved) {
      const vev = evaluateVerification(unit)
      verificationOk = vev.status === 'passed' && vev.record && vev.record.commitSha === requiredSha
    }
    const reasons = [...new Set([...fatal, ...(requiresReverification ? ['requires-reverification-of-integration-result'] : [])])]
    let status
    if (mergedObserved) status = 'merged'
    else if (fatal.length === 1 && fatal[0] === 'not-merged') status = 'open'
    else status = 'needs_reconciliation'
    return {
      ...base, status, merged: mergedObserved, mergedObserved, requiresReverification,
      equivalenceAccepted: eq, requiredVerificationSha: requiredSha, verificationOk,
      releasable: mergedObserved && verificationOk && unit.state && unit.state.implementation === 'complete',
      reasons,
    }
  }

  // -------------------------------------------------------------------------
  // 构建身份（T37）
  // -------------------------------------------------------------------------

  function recordBuild(unitId, input = {}) {
    const unit = getUnit(unitId)
    const ledger = ensureLedger(unit)
    const required = ['buildId', 'sourceSha', 'configFingerprint', 'dependencyFingerprint', 'artifactDigest']
    const missing = required.filter((k) => !nonEmpty(input[k]))
    if (missing.length || !input.schemaRange || input.schemaRange.min === undefined || input.schemaRange.max === undefined) {
      throw missingPrerequisite('buildId 需要完整身份字段：' + [...missing, ...(input.schemaRange ? [] : ['schemaRange'])].join(','))
    }
    const recordCore = {
      projectId: unit.projectId || null, deliveryUnitId: unit.id,
      buildId: String(input.buildId), projectVersion: input.projectVersion || input.version || null,
      sourceSha: String(input.sourceSha), configFingerprint: String(input.configFingerprint),
      dependencyFingerprint: String(input.dependencyFingerprint), artifactDigest: String(input.artifactDigest),
      schemaRange: { min: input.schemaRange.min, max: input.schemaRange.max },
      origin: input.origin || 'observed', recordedAt: now(),
    }
    const existing = ledger.builds.find((b) => b.buildId === recordCore.buildId)
    if (existing) {
      if (existing.artifactDigest === recordCore.artifactDigest && existing.sourceSha === recordCore.sourceSha
        && existing.configFingerprint === recordCore.configFingerprint && existing.dependencyFingerprint === recordCore.dependencyFingerprint) {
        return { unit, record: existing, changed: false, idempotent: true, buildId: existing.buildId }
      }
      throw domainError(CODES.BUILD_IDENTITY_MISMATCH, '同一 buildId 对应不同源/配置/依赖/产物：' + recordCore.buildId, { buildId: recordCore.buildId })
    }
    ledger.builds.push(recordCore)
    ledger.current.buildId = recordCore.buildId
    unit.facts.buildId = recordCore.buildId
    unit.facts.artifactDigest = recordCore.artifactDigest
    unit.updatedAt = now()
    repo.save(unit)
    audit(unit, { axis: 'build', event: 'build/recorded', buildId: recordCore.buildId, sourceSha: recordCore.sourceSha, artifactDigest: recordCore.artifactDigest })
    return { unit, record: recordCore, changed: true, idempotent: false, buildId: recordCore.buildId }
  }

  // -------------------------------------------------------------------------
  // 部署 / 发布验证 / 回滚（T38 / V2）
  // -------------------------------------------------------------------------

  function recordDeployment(unitId, input = {}) {
    const unit = getUnit(unitId)
    const ledger = ensureLedger(unit)
    if (!nonEmpty(input.environment)) throw missingPrerequisite('部署记录缺少目标环境 environment')
    if (!nonEmpty(input.artifactDigest)) throw missingPrerequisite('部署记录缺少产物摘要 artifactDigest')
    if (!nonEmpty(input.operator)) throw missingPrerequisite('部署记录缺少操作人 operator')
    if (!input.receipt || typeof input.receipt !== 'object' || !nonEmpty(input.receipt.id)) {
      throw missingPrerequisite('部署记录缺少回执 receipt（至少含回执 id 与状态）')
    }
    if (input.deploymentId) {
      if (ledger.deployments.some((d) => d.deploymentId === String(input.deploymentId))) {
        throw domainError(CODES.INVALID, '每次部署/重部署/回滚都必须使用新的 deploymentId；禁止复用：' + input.deploymentId)
      }
    }
    const deploymentId = input.deploymentId ? String(input.deploymentId) : genId('dep')
    if (input.buildId) {
      const build = ledger.builds.find((b) => b.buildId === String(input.buildId))
      if (!build) throw domainError(CODES.BUILD_IDENTITY_MISMATCH, '部署引用的 buildId 没有对应的构建身份记录：' + input.buildId)
      if (build.artifactDigest !== String(input.artifactDigest)) {
        throw domainError(CODES.BUILD_IDENTITY_MISMATCH, '部署产物摘要与 buildId 的不可变产物摘要不一致', { buildId: build.buildId, expected: build.artifactDigest, actual: input.artifactDigest })
      }
    }
    const previous = ledger.current.deploymentId || null
    const previousRec = previous ? ledger.deployments.find((d) => d.deploymentId === previous) : null
    const kind = input.kind === 'rollback' || input.rollback === true ? 'rollback' : (previous ? 'redeploy' : 'deploy')
    let rollback = null
    if (kind === 'rollback') {
      const compat = input.dataCompatibility || (input.rollbackInfo && input.rollbackInfo.dataCompatibility)
      if (!compat || compat.checked !== true || compat.compatible !== true) {
        throw domainError(CODES.ROLLBACK_SCHEMA_INCOMPATIBLE, '回滚前必须检查数据兼容性；未检查或不兼容时暂停，不自动覆盖生产数据', { deploymentId, compat })
      }
      rollback = {
        sourceDeploymentId: previous,
        sourceArtifactDigest: previousRec ? previousRec.artifactDigest : null,
        targetDeploymentId: input.targetDeploymentId || null,
        artifactDigest: String(input.artifactDigest),
        dataCompatibility: { checked: true, compatible: true, fromSchema: compat.fromSchema || null, toSchema: compat.toSchema || null, note: compat.note || null },
      }
    }
    const origin = input.origin || input.trust || (input.receipt.observed === true || input.receipt.origin === 'observed' ? 'observed' : 'declared')
    const trusted = origin === 'observed' || origin === 'collector'
    const at = now()
    const record = {
      deploymentId, projectId: unit.projectId || null, deliveryUnitId: unit.id,
      environment: String(input.environment), artifactDigest: String(input.artifactDigest),
      buildId: input.buildId ? String(input.buildId) : null,
      previousDeploymentId: previous,
      receipt: JSON.parse(JSON.stringify(input.receipt)),
      operator: String(input.operator),
      deployedAt: input.deployedAt || at, recordedAt: at,
      origin, trusted, kind, rollback,
      status: kind === 'rollback' ? 'rolled_back' : 'deployed',
      declaredPostCheck: input.postCheck || input.postReleaseVerification || null, // 仅留痕展示，绝不当有效证明
    }
    ledger.deployments.push(record)
    ledger.current.deploymentId = deploymentId
    // 关键：任何新部署都使当前发布验证指针置空，不允许跨轮复用/浅合并旧验证。
    ledger.current.postCheckId = null
    unit.facts.currentDeploymentId = deploymentId
    unit.facts.postCheckId = null
    unit.facts.deployment = record
    delete unit.facts.postReleaseVerification
    let state = unit.state
    const target = kind === 'rollback' ? 'rolled_back' : 'deployed'
    if (state.release === 'release_verified' && target === 'deployed') {
      // 已发布验证过的产物再次部署：允许并且必须回到待验证的 deployed。
      state = { ...state, release: 'deployed' }
    } else if (state.release === 'rolled_back' && target === 'deployed') {
      state = { ...state, release: 'deployed' }
    } else if (state.release !== target) {
      state = transition(state, 'release', target, {}).state
    }
    unit.state = state
    unit.updatedAt = at
    repo.save(unit)
    audit(unit, { axis: 'release', event: 'deployment/recorded', deploymentId, kind, environment: record.environment, artifactDigest: record.artifactDigest, previousDeploymentId: previous, postCheckId: null, trusted })
    return { unit, record, changed: true, deploymentId, previousDeploymentId: previous }
  }

  function postCheckMismatch(expected, actual, extra = {}) {
    return domainError(CODES.DEPLOYMENT_PROOF_MISMATCH,
      'DEPLOYMENT_PROOF_MISMATCH：发布验证必须绑定本次 deploymentId + environment + artifactDigest',
      { expected, actual, ...extra })
  }

  /** 提交发布后验证：必须对应当前 deploymentId / environment / artifactDigest，并有受信 observed 证据。 */
  function recordPostCheck(unitId, input = {}) {
    const unit = getUnit(unitId)
    const ledger = ensureLedger(unit)
    const currentId = ledger.current.deploymentId
    const current = currentId ? ledger.deployments.find((d) => d.deploymentId === currentId) : null
    if (!current) throw missingPrerequisite('发布验证前没有当前部署记录')
    const expected = { deploymentId: current.deploymentId, environment: current.environment, artifactDigest: current.artifactDigest }
    const actual = { deploymentId: input.deploymentId, environment: input.environment, artifactDigest: input.artifactDigest }
    if (actual.deploymentId !== expected.deploymentId || actual.environment !== expected.environment || actual.artifactDigest !== expected.artifactDigest) {
      throw postCheckMismatch(expected, actual)
    }
    if (!current.trusted) {
      throw postCheckMismatch(expected, { ...actual, trust: current.origin }, { reason: 'deployment-receipt-not-observed' })
    }
    const checks = Array.isArray(input.checks) ? input.checks.filter((c) => nonEmpty(c)) : []
    if (checks.length === 0) throw missingPrerequisite('发布验证至少需要一项检查 checks')
    const evidenceById = evidencePool(unit, input.evidence)
    const evidenceIds = Array.isArray(input.evidenceIds) ? input.evidenceIds.map(String) : (Array.isArray(input.evidence) ? input.evidence.map((e) => e && e.id).filter(Boolean) : [])
    const problems = []
    if (evidenceIds.length === 0) problems.push('evidence-ids-empty')
    const valid = []
    for (const eid of evidenceIds) {
      const ev = evidenceById.get(eid)
      if (!ev) { problems.push('evidence-missing:' + eid); continue }
      const verdict = trustOf(ev)
      if (!verdict.trusted) { problems.push('evidence-untrusted:' + eid); continue }
      if (ev.deploymentId !== current.deploymentId || ev.environment !== current.environment || ev.artifactDigest !== current.artifactDigest) {
        throw domainError(CODES.DEPLOYMENT_PROOF_MISMATCH, 'DEPLOYMENT_PROOF_MISMATCH：发布验证证据绑定的是另一次部署/环境/产物：' + eid, {
          expected: { deploymentId: current.deploymentId, environment: current.environment, artifactDigest: current.artifactDigest },
          actual: { deploymentId: ev.deploymentId, environment: ev.environment, artifactDigest: ev.artifactDigest }, evidenceId: eid,
        })
      }
      const validity = computeValidity(ev, { verifiedEvidenceIds: [ev.id], now: now() })
      if (validity !== 'valid') { problems.push('evidence-invalid:' + eid + ':' + validity); continue }
      valid.push(ev)
    }
    if (problems.length > 0 && input.passed !== false) {
      throw domainError(CODES.UNTRUSTED_EVIDENCE, '发布验证不能由自述或未验证证据推进：' + problems.join('；'), {
        problems, deploymentId: current.deploymentId, evidenceIds,
      })
    }
    const passed = input.passed !== false && problems.length === 0
    const at = now()
    const postCheckId = input.postCheckId ? String(input.postCheckId) : genId('pc')
    const record = {
      postCheckId, projectId: unit.projectId || null, deliveryUnitId: unit.id,
      deploymentId: current.deploymentId, environment: current.environment, artifactDigest: current.artifactDigest,
      checks: [...checks], evidenceIds: [...new Set(evidenceIds)], passed,
      observedAt: input.observedAt || at, recordedAt: at, problems,
    }
    ledger.postChecks.push(record)
    ledger.current.postCheckId = passed ? postCheckId : null
    unit.facts.postCheckId = passed ? postCheckId : null
    if (passed) {
      let state = unit.state
      if (state.release !== 'release_verified') {
        const facts = {
          deployment: { ...current, recorded: true },
          postReleaseVerification: { postCheckId, deploymentId: record.deploymentId, environment: record.environment, artifactDigest: record.artifactDigest, passed: true, checks: record.checks, evidenceIds: record.evidenceIds },
        }
        state = transition(state, 'release', 'release_verified', facts).state
      }
      unit.state = state
    }
    unit.updatedAt = at
    repo.save(unit)
    audit(unit, { axis: 'release', event: 'postcheck/recorded', postCheckId, deploymentId: current.deploymentId, environment: current.environment, artifactDigest: current.artifactDigest, passed, checks: record.checks, evidenceIds: record.evidenceIds })
    return { unit, record, changed: true, postCheckId, passed, problems }
  }

  /** 当前发布结论：只有「当前部署 + 当前 postCheck 指针 + 绑定一致 + 受信证据仍有效」才是 release_verified。 */
  function evaluateRelease(unitOrId) {
    const unit = typeof unitOrId === 'string' ? getUnit(unitOrId) : unitOrId
    const ledger = ensureLedger(unit)
    const raw = unit.state && unit.state.release
    const id = ledger.current.deploymentId
    if (!id) {
      return { status: raw === 'release_verified' ? 'legacy_unverified' : (raw || 'not_released'), verified: false, reasons: raw === 'release_verified' ? ['legacy-state-without-deployment-record'] : [], deploymentId: null, postCheckId: null }
    }
    const deployment = ledger.deployments.find((d) => d.deploymentId === id)
    if (!deployment) return { status: 'unknown', verified: false, reasons: ['deployment-record-missing'], deploymentId: id, postCheckId: ledger.current.postCheckId || null }
    const pcId = ledger.current.postCheckId
    const reasons = []
    if (!pcId) {
      reasons.push('postcheck-pointer-cleared')
      return { status: deployment.kind === 'rollback' ? 'rolled_back' : 'deployed', verified: false, reasons, deploymentId: id, postCheckId: null, deployment, effective: 'unverified' }
    }
    const pc = ledger.postChecks.find((p) => p.postCheckId === pcId)
    if (!pc) return { status: 'unknown', verified: false, reasons: ['postcheck-record-missing'], deploymentId: id, postCheckId: pcId, deployment, effective: 'unverified' }
    const expected = { deploymentId: deployment.deploymentId, environment: deployment.environment, artifactDigest: deployment.artifactDigest }
    const actual = { deploymentId: pc.deploymentId, environment: pc.environment, artifactDigest: pc.artifactDigest }
    if (actual.deploymentId !== expected.deploymentId || actual.environment !== expected.environment || actual.artifactDigest !== expected.artifactDigest) {
      return { status: 'DEPLOYMENT_PROOF_MISMATCH', verified: false, reasons: ['DEPLOYMENT_PROOF_MISMATCH'], deploymentId: id, postCheckId: pcId, deployment, postCheck: pc, effective: 'mismatch', error: postCheckMismatch(expected, actual) }
    }
    if (!deployment.trusted) reasons.push('deployment-receipt-not-observed')
    if (deployment.kind === 'rollback' && (!deployment.rollback || deployment.rollback.dataCompatibility.compatible !== true)) reasons.push('rollback-schema-incompatible')
    if (pc.passed !== true) reasons.push('postcheck-failed')
    if (!Array.isArray(pc.checks) || pc.checks.length === 0) reasons.push('postcheck-checks-empty')
    const evidenceById = evidencePool(unit)
    const validEvidence = []
    for (const eid of Array.isArray(pc.evidenceIds) ? pc.evidenceIds : []) {
      const ev = evidenceById.get(eid)
      if (!ev) { reasons.push('postcheck-evidence-missing:' + eid); continue }
      const verdict = trustOf(ev)
      if (!verdict.trusted) { reasons.push('postcheck-evidence-untrusted:' + eid); continue }
      if (ev.deploymentId !== deployment.deploymentId || ev.environment !== deployment.environment || ev.artifactDigest !== deployment.artifactDigest) {
        reasons.push('postcheck-evidence-binding-mismatch:' + eid); continue
      }
      const validity = computeValidity(ev, { verifiedEvidenceIds: [ev.id], now: now() })
      if (validity !== 'valid') { reasons.push('postcheck-evidence-' + validity + ':' + eid); continue }
      validEvidence.push(ev)
    }
    if (validEvidence.length === 0) reasons.push('postcheck-no-valid-evidence')
    if (raw !== 'release_verified') reasons.push('state-not-release-verified')
    if (reasons.length > 0) {
      return { status: deployment.kind === 'rollback' ? 'rolled_back' : 'deployed', verified: false, reasons: [...new Set(reasons)], deploymentId: id, postCheckId: pcId, deployment, postCheck: pc, effective: 'unverified' }
    }
    return { status: 'release_verified', verified: true, reasons: [], deploymentId: id, postCheckId: pcId, deployment, postCheck: pc, effective: 'release_verified', validEvidence }
  }

  // -------------------------------------------------------------------------
  // 兼容入口：advance
  // -------------------------------------------------------------------------

  /** 推进某轴状态；facts 来自 unit.facts，可覆盖传入。验证/集成/发布结论一律从追加记录推导。 */
  function advance(id, axis, to, options = {}) {
    const unit = getUnit(id)
    if (!AXES[axis]) throw domainError(CODES.INVALID, '未知状态轴：' + axis)
    const ledger = ensureLedger(unit)
    const submittedFacts = options.facts && typeof options.facts === 'object' ? options.facts : {}
    let facts = { ...(unit.facts || {}), ...submittedFacts }
    const unitCriteria = Array.isArray(unit.acceptanceCriteria) ? unit.acceptanceCriteria : []
    const factCriteria = Array.isArray(facts.acceptanceCriteria) ? facts.acceptanceCriteria : []
    facts.acceptanceCriteria = unitCriteria.length > 0 ? unitCriteria : factCriteria

    if (axis === 'verification' && to === 'passed') {
      // ADR-0014：不能再用调用方自填的 evidence/validity:'valid' 直接通过；必须已有当前有效的验收轮次。
      const ev = evaluateVerification(unit)
      if (ev.status !== 'passed') {
        throw domainError(CODES.UNTRUSTED_EVIDENCE,
          'verification=passed 不能由自填/未知来源证据推进：请先 recordVerification 记录绑定 SHA/标准/环境/独立 QA/受信证据的轮次（当前 ' + ev.status + '：' + (ev.reasons || []).join(',') + '）',
          { status: ev.status, reasons: ev.reasons, verificationId: ev.verificationId })
      }
      const rec = ev.record
      facts = {
        ...facts,
        targetSha: rec.commitSha, currentSha: rec.commitSha,
        environmentFingerprint: rec.environmentFingerprint,
        criterionVersions: rec.criterionVersions,
        acceptanceCriteria: unit.acceptanceCriteria,
        evidence: unit.evidence,
        verifiedEvidenceIds: ev.trustedEvidenceIds,
        trustOf: undefined,
        now: now(),
      }
      if (!hasKeys(rec.criterionVersions)) delete facts.criterionVersions
      const result = transition(unit.state, 'verification', to, facts, options)
      unit.state = result.state
      unit.facts = { ...facts, [LEDGER_KEY]: ledger }
      delete unit.facts.trustOf
      unit.updatedAt = now()
      repo.save(unit)
      if (result.changed) audit(unit, { ...result.audit, missingPrerequisite: result.missingPrerequisite })
      return { unit, ...result, verification: ev }
    }

    if (axis === 'integration' && to === 'merged') {
      // 合入前即时复查：记录里的旧验收若已 stale 不能继续按「已通过」推进合入。
      if (unit.state.verification === 'passed') {
        const vev = evaluateVerification(unit)
        if (vev.status !== 'passed') {
          throw domainError(CODES.MISSING_PREREQUISITE, '验收证据在当前 SHA/环境下已失效（' + vev.status + '），不能标记合入', { verification: vev.status, reasons: vev.reasons })
        }
      }
      const iev = evaluateIntegration(unit)
      if (!iev.mergedObserved) {
        if (iev.record && iev.record.trust === 'declared') throw missingPrerequisite('integration=merged 需要 observed 的托管/集成事实，declared 自述不算', { reasons: iev.reasons })
        throw needsReconciliation('集成事实未达到可登记 merged 的条件：' + iev.reasons.join(','), { reasons: iev.reasons, integrationId: iev.integrationId })
      }
      const rec = iev.record
      facts = {
        ...facts,
        pr: { ...(rec.pr || {}), merged: true, headSha: rec.actualHead, targetBranch: rec.targetBranch },
        ci: { ...(rec.ci || {}), passed: true, checkedSha: rec.actualHead, headSha: rec.actualHead },
        mergeSha: rec.mergeSha,
        actualHead: rec.actualHead,
        trust: rec.trust,
      }
    }

    if (axis === 'release' && to === 'deployed') {
      const dep = ledger.deployments.find((d) => d.deploymentId === ledger.current.deploymentId)
      if (!dep) throw missingPrerequisite('release=deployed 必须通过 recordDeployment 记录本次部署（自动生成新 deploymentId）')
      facts = { ...facts, deployment: { ...dep, recorded: true } }
      delete facts.postReleaseVerification
      if (options.facts && options.facts.postReleaseVerification) {
        // 旧自述的发布后验证布尔值不得参与任何晋级；静默丢弃会掩盖调用方错误，这里直接提示。
      }
    }

    if (axis === 'release' && to === 'release_verified') {
      const rev = evaluateRelease(unit)
      if (rev.status === 'DEPLOYMENT_PROOF_MISMATCH') throw rev.error
      if (!rev.verified || !rev.deployment || !rev.postCheck) {
        if (rev.postCheck) {
          const expected = { deploymentId: rev.deployment.deploymentId, environment: rev.deployment.environment, artifactDigest: rev.deployment.artifactDigest }
          const actual = { deploymentId: rev.postCheck.deploymentId, environment: rev.postCheck.environment, artifactDigest: rev.postCheck.artifactDigest }
          if (actual.deploymentId !== expected.deploymentId || actual.environment !== expected.environment || actual.artifactDigest !== expected.artifactDigest) {
            throw postCheckMismatch(expected, actual)
          }
        }
        throw missingPrerequisite('release=release_verified 需要本次部署的受信发布验证（无有效 postCheck：' + (rev.reasons || []).join(',') + '）', { reasons: rev.reasons, deploymentId: rev.deploymentId, postCheckId: rev.postCheckId })
      }
      facts = {
        ...facts,
        deployment: { ...rev.deployment, recorded: true },
        postReleaseVerification: {
          postCheckId: rev.postCheck.postCheckId, deploymentId: rev.deployment.deploymentId,
          environment: rev.deployment.environment, artifactDigest: rev.deployment.artifactDigest,
          passed: true, checks: rev.postCheck.checks, evidenceIds: rev.postCheck.evidenceIds,
        },
      }
    }

    if (axis === 'release' && to === 'rolled_back') {
      const dep = ledger.deployments.find((d) => d.deploymentId === ledger.current.deploymentId)
      if (!dep || dep.kind !== 'rollback') throw missingPrerequisite('release=rolled_back 必须通过 recordDeployment(kind=rollback) 记录新回滚部署')
    }

    const result = transition(unit.state, axis, to, facts, options)
    unit.state = result.state
    unit.facts = { ...facts, [LEDGER_KEY]: ledger }
    if (facts.worktree !== undefined) unit.worktree = facts.worktree
    // 证据是追加事实（recordEvidence / evidence 表）；晋级不再用 facts 里的旧快照覆盖 unit.evidence，避免丢失后来追加的 observed 证据。
    unit.updatedAt = now()
    repo.save(unit)
    if (result.changed) audit(unit, { ...result.audit, missingPrerequisite: result.missingPrerequisite })
    return { unit, ...result }
  }

  /** 只读投影：四轴状态 + 当前有效结论（stale/legacy_unverified 不会计为通过）。 */
  function status(id) {
    const unit = getUnit(id)
    const verification = evaluateVerification(unit)
    const integration = evaluateIntegration(unit)
    const release = evaluateRelease(unit)
    const projected = {
      ...unit.state,
      verification: verification.status === 'stale' || verification.status === 'unknown' || verification.status === 'legacy_unverified'
        ? (verification.status === 'legacy_unverified' ? 'legacy_unverified' : verification.status)
        : verification.status,
      release: release.status === 'release_verified' ? 'release_verified' : unit.state.release,
      integration: integration.status === 'merged' ? 'merged' : unit.state.integration,
    }
    return {
      id: unit.id,
      state: { ...unit.state },
      effectiveState: projected,
      effectiveVerification: verification,
      effectiveIntegration: integration,
      effectiveRelease: release,
      fullyDelivered: unit.state.implementation === 'complete' && verification.status === 'passed' && integration.releasable && release.verified === true,
      mergedToMain: unit.state.implementation === 'complete' && integration.releasable && verification.status === 'passed',
      unresolved: Boolean(unit.worktree && unit.worktree.unresolved),
    }
  }

  return {
    createUnit, getUnit, recordFacts, recordEvidence, advance, status, repository: repo,
    authority,
    // ADR-0014 追加记录 API
    recordVerification, revokeVerification, evaluateVerification,
    recordIntegration, evaluateIntegration,
    recordBuild,
    recordDeployment, recordPostCheck, evaluateRelease,
    // 兼容导出：供控制面/投影用
    currentContext, ensureLedger,
  }
}
