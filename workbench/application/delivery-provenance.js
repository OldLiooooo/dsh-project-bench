// workbench/application/delivery-provenance.js
// ADR-0014 / T04·T11·T35–T38：证据来源、签名与验证链。
//
// 信任模型（fail-closed）：
//   declared  —— Bot/QA 通过 evidence_add 自述，或人工录入的布尔值。只展示，不推进验收/合入/发布。
//   observed  —— 宿主 checker 在独立 worker 中实际执行后用本地签发密钥签名；验签通过才算有效。
//   collector —— 受信外部 collector 用受保护令牌签发；令牌比对与证明都通过才算有效。
//   unknown   —— 缺失来源、缺字段、签名被改、密钥不认识、令牌不符、证据过期等一律 unknown。
//
// 签名覆盖「去掉 provenance 后的整个证据对象」（canonical JSON），因此任何字段被注入/改写都会失效。
// 密钥只落在调用方给的本地目录（测试用临时目录）；不会写进源码或文档。
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

export const TRUST_LEVELS = Object.freeze(['observed', 'collector', 'declared', 'unknown'])
export const TRUSTED_LEVELS = Object.freeze(['observed', 'collector'])
export const PROVENANCE_ALG = 'hmac-sha256'
export const KEY_FILE_NAME = 'provenance-key.json'

function sortValue(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortValue)
  const out = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue
    out[key] = sortValue(value[key])
  }
  return out
}

/** 稳定 JSON（键排序、去 undefined）：签名与摘要共用。 */
export function canonicalJson(value) {
  return JSON.stringify(sortValue(value))
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/** 参与签名的证据核心：去掉派生/证明字段后的完整对象。 */
export function signedEvidenceCore(evidence) {
  if (!evidence || typeof evidence !== 'object') return {}
  const copy = { ...evidence }
  delete copy.provenance
  delete copy.trustLevel
  delete copy.trustReasons
  delete copy.currentValidity
  // 存储层派生字段：读取时由数据库行回填，不属于被签名的证据本体。
  delete copy.createdAt
  delete copy.verifiedBy
  delete copy.verifiedAt
  // 外部撤销/替代元数据：由权威存储追加，不属于签发的证据本体（改它不能让原签名失效，但会让证据失效）。
  delete copy.revoked
  delete copy.revokedAt
  delete copy.revokedBy
  delete copy.revokeReason
  delete copy.supersededBy
  return copy
}

function timingSafeHexEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8')
  const right = Buffer.from(String(b || ''), 'utf8')
  if (left.length !== right.length || left.length === 0) return false
  try { return timingSafeEqual(left, right) } catch { return false }
}

function newKeyId(secret) {
  return 'k-' + sha256Hex('provenance-key:' + secret).slice(0, 16)
}

function readOrCreateKey(keyDir) {
  if (!keyDir) throw new Error('provenance authority 需要 keyDir 或 secret')
  mkdirSync(keyDir, { recursive: true })
  const file = join(keyDir, KEY_FILE_NAME)
  if (existsSync(file)) {
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    if (!stored || typeof stored.secret !== 'string' || stored.secret.length < 32) {
      throw new Error('provenance 密钥文件损坏：' + file)
    }
    return { secret: stored.secret, keyId: stored.keyId || newKeyId(stored.secret), file, created: false }
  }
  const secret = randomBytes(32).toString('hex')
  const keyId = newKeyId(secret)
  // 只保存到调用方指定的本地目录；默认 0600（Windows 上忽略失败）。
  writeFileSync(file, JSON.stringify({ keyId, secret, createdAt: new Date().toISOString() }, null, 2), { encoding: 'utf8', mode: 0o600 })
  return { secret, keyId, file, created: true }
}

/**
 * 创建本地证据签发/验证权威。
 * @param {object} [options] { keyDir?, secret?, keyId?, collectorTokens?: Record<string,string>, now?: ()=>Date|string|number, maxAgeMs?: number }
 *   - keyDir：持久化本地 HMAC 密钥的目录（测试用临时目录）。给了 secret 时可直接注入，不落盘。
 *   - collectorTokens：受保护的 collector 令牌表 { collectorId: token }（只在内存/调用方受保护存储中）。
 */
export function createProvenanceAuthority(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  let secret = typeof opts.secret === 'string' && opts.secret.length >= 16 ? opts.secret : undefined
  let keyId = opts.keyId
  let keyFile
  let createdKey = false
  if (!secret) {
    const loaded = readOrCreateKey(opts.keyDir)
    secret = loaded.secret
    keyId = keyId || loaded.keyId
    keyFile = loaded.file
    createdKey = loaded.created
  }
  if (!keyId) keyId = newKeyId(secret)
  const collectorTokens = new Map()
  if (opts.collectorTokens && typeof opts.collectorTokens === 'object') {
    for (const [id, token] of Object.entries(opts.collectorTokens)) {
      if (typeof token === 'string' && token.length >= 8) collectorTokens.set(String(id), token)
    }
  }
  const nowFn = typeof opts.now === 'function'
    ? () => new Date(opts.now()).toISOString()
    : () => new Date().toISOString()
  const maxAgeMs = Number.isFinite(Number(opts.maxAgeMs)) && Number(opts.maxAgeMs) > 0 ? Number(opts.maxAgeMs) : undefined

  function hmac(key, text) {
    return createHmac('sha256', key).update(text, 'utf8').digest('hex')
  }

  /** 对任意对象签发 observed 证明（返回 provenance 块，不改入参）。 */
  function signObject(object, meta = {}) {
    const core = signedEvidenceCore(object || {})
    const issuedAt = meta.issuedAt || nowFn()
    const signature = hmac(secret, canonicalJson(core))
    return {
      origin: 'observed', signer: meta.signer || 'host-checker', keyId, alg: PROVENANCE_ALG,
      signature, issuedAt,
    }
  }

  /** 生成一条已签名的 observed 证据（宿主 checker 使用；调用方负责先做独立执行）。 */
  function issueObserved(fields = {}) {
    const issuedAt = fields.issuedAt || nowFn()
    const id = fields.id || ('ev-obs-' + randomBytes(8).toString('hex'))
    const body = {
      ...fields,
      id,
      origin: 'observed',
      sourceSystem: fields.sourceSystem || 'host-checker',
      issuedAt,
      observedAt: fields.observedAt || issuedAt,
      validity: fields.validity || 'valid',
    }
    delete body.provenance
    delete body.trustLevel
    const provenance = signObject(body, { signer: fields.signer || fields.sourceSystem || 'host-checker', issuedAt })
    return { ...body, provenance }
  }

  /** 登记/轮换受保护 collector 令牌（内存）。 */
  function registerCollectorToken(collectorId, token) {
    if (!collectorId || typeof token !== 'string' || token.length < 8) throw new Error('collectorId 与非空 token(>=8) 必需')
    collectorTokens.set(String(collectorId), token)
  }

  /** 受信 collector 用受保护令牌签发；令牌错误直接拒绝（抛错码 UNTRUSTED_COLLECTOR）。 */
  function issueCollectorEvidence(collectorId, token, fields = {}) {
    const expected = collectorTokens.get(String(collectorId))
    if (!expected || !timingSafeHexEqual(expected, token)) {
      const error = new Error('collector 令牌不受信：' + String(collectorId))
      error.code = 'UNTRUSTED_COLLECTOR'
      throw error
    }
    const issuedAt = fields.issuedAt || nowFn()
    const id = fields.id || ('ev-col-' + randomBytes(8).toString('hex'))
    const body = {
      ...fields,
      id,
      origin: 'collector',
      sourceSystem: fields.sourceSystem || ('collector:' + collectorId),
      issuedAt,
      observedAt: fields.observedAt || issuedAt,
      validity: fields.validity || 'valid',
    }
    delete body.provenance
    delete body.trustLevel
    const signature = hmac(expected, canonicalJson(body))
    return { ...body, provenance: { origin: 'collector', signer: String(collectorId), collectorId: String(collectorId), alg: 'collector-token', signature, issuedAt } }
  }

  function expired(evidence, at) {
    for (const key of ['expiresAt', 'validUntil']) {
      if (evidence && evidence[key]) {
        const limit = Date.parse(evidence[key])
        if (Number.isFinite(limit) && at > limit) return true
      }
    }
    if (maxAgeMs && evidence && (evidence.observedAt || evidence.issuedAt)) {
      const observed = Date.parse(evidence.observedAt || evidence.issuedAt)
      if (Number.isFinite(observed) && at - observed > maxAgeMs) return true
    }
    return false
  }

  /**
   * 验证证据来源链。
   * @returns {{ level:'observed'|'collector'|'declared'|'unknown', origin:string, trusted:boolean, reasons:string[], signer?:string, keyId?:string, verifiedAt:string }}
   */
  function verify(evidence, verifyOptions = {}) {
    const at = Date.parse(verifyOptions.now || nowFn())
    const result = { level: 'unknown', origin: 'unknown', trusted: false, reasons: [], verifiedAt: new Date(Number.isFinite(at) ? at : Date.now()).toISOString() }
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
      result.reasons.push('missing-evidence')
      return result
    }
    const prov = evidence.provenance && typeof evidence.provenance === 'object' ? evidence.provenance : null
    const origin = prov && prov.origin ? String(prov.origin) : (evidence.origin ? String(evidence.origin) : '')
    // 自述：evidence_add（source='declared'）或显式 declared。
    if (origin === 'declared' || (!prov && evidence.source === 'declared')) {
      result.level = 'declared'; result.origin = 'declared'; result.reasons.push('declared-not-independently-observed')
      return result
    }
    if (!prov) {
      // 没有 provenance 的旧证据/裸布尔值：来源链缺失 → unknown（历史只展示）。
      result.reasons.push('missing-provenance')
      return result
    }
    if (origin === 'observed') {
      result.origin = 'observed'
      if (prov.alg !== PROVENANCE_ALG || !prov.signature) {
        result.reasons.push(prov.alg === 'collector-token' ? 'origin-alg-mismatch' : 'signature-missing')
        return result
      }
      if (prov.keyId !== keyId) {
        result.reasons.push('unknown-key')
        return result
      }
      const expected = hmac(secret, canonicalJson(signedEvidenceCore(evidence)))
      if (!timingSafeHexEqual(expected, prov.signature)) {
        result.reasons.push('signature-invalid')
        return result
      }
      if (expired(evidence, Number.isFinite(at) ? at : Date.now())) {
        result.level = 'observed'; result.trusted = false; result.reasons.push('evidence-expired')
        result.signer = prov.signer; result.keyId = prov.keyId
        return result
      }
      result.level = 'observed'; result.trusted = true; result.signer = prov.signer; result.keyId = prov.keyId
      return result
    }
    if (origin === 'collector') {
      result.origin = 'collector'
      const collectorId = String(prov.collectorId || prov.signer || '')
      const token = collectorTokens.get(collectorId)
      if (!token) { result.reasons.push('untrusted-collector'); return result }
      if (prov.alg !== 'collector-token' || !prov.signature) { result.reasons.push('collector-proof-missing'); return result }
      const expected = hmac(token, canonicalJson(signedEvidenceCore(evidence)))
      if (!timingSafeHexEqual(expected, prov.signature)) { result.reasons.push('collector-proof-invalid'); return result }
      if (expired(evidence, Number.isFinite(at) ? at : Date.now())) {
        result.level = 'collector'; result.trusted = false; result.reasons.push('evidence-expired'); result.signer = collectorId
        return result
      }
      result.level = 'collector'; result.trusted = true; result.signer = collectorId
      return result
    }
    if (origin === 'unknown') { result.reasons.push('marked-unknown'); return result }
    result.reasons.push('unknown-origin')
    return result
  }

  /** 一组证据中，验签通过的证据 ID 列表；送入 domain 的 computeValidity 作为可信上下文。 */
  function verifiedEvidenceIds(evidenceList, verifyOptions = {}) {
    const ids = []
    for (const ev of Array.isArray(evidenceList) ? evidenceList : []) {
      if (!ev || !ev.id) continue
      const verdict = verify(ev, verifyOptions)
      if (verdict.trusted) ids.push(ev.id)
    }
    return ids
  }

  /** 给面板/详情用：标注 trustLevel/trustReasons（只读投影，不写回）。 */
  function annotate(evidence, verifyOptions = {}) {
    if (!evidence || typeof evidence !== 'object') return evidence
    const verdict = verify(evidence, verifyOptions)
    return { ...evidence, trustLevel: verdict.level, trustReasons: verdict.reasons, trusted: verdict.trusted }
  }

  return {
    keyId, keyFile, createdKey, alg: PROVENANCE_ALG,
    // 本地项目目录旁自动生成的密钥仅供开发/库自测，默认不算独立观察者权威；
    // 只有显式注入受保护 secret 或组合根显式 trustedForAcceptance 的权威才能推进验收。
    trustedForAcceptance: opts.trustedForAcceptance === true || (typeof opts.secret === 'string' && opts.secret.length >= 16 && opts.trustedForAcceptance !== false),
    now: nowFn,
    signObject, issueObserved, issueCollectorEvidence, registerCollectorToken,
    verify, verifiedEvidenceIds, annotate,
  }
}

const AUTHORITIES = new WeakMap()

/**
 * 每个项目库一个本地验证权威（ADR-0014）。密钥文件在项目库旁 `provenance/provenance-key.json`
 * （测试用临时项目目录，因此不落真实密钥）；:memory: 库落到进程临时目录。
 * 控制面与工具层各自创建时读取同一密钥文件，keyId/secret 相同，验签互通。
 */
export function authorityForDb(db, options = {}) {
  if (!db || typeof db !== 'object') throw new Error('authorityForDb 需要 ProjectDb')
  if (options && options.fresh === true) return buildAuthority(db, options)
  const cached = AUTHORITIES.get(db)
  if (cached) return cached
  const authority = buildAuthority(db, options || {})
  AUTHORITIES.set(db, authority)
  return authority
}

function buildAuthority(db, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const keyDir = opts.keyDir || (db.file && db.file !== ':memory:'
    ? join(dirname(db.file), 'provenance')
    : join(tmpdir(), 'dsh-provenance-' + process.pid))
  return createProvenanceAuthority({ ...opts, keyDir })
}

/** 从证据取环境指纹（兼容两种旧字段名）。 */
export function evidenceEnvironmentOf(evidence) {
  if (!evidence || typeof evidence !== 'object') return undefined
  return evidence.environmentFingerprint || evidence.environmentFingerprintHash || undefined
}

/** 标准绑定：显式 standardVersion，或 criterionVersions 非空对象。 */
export function evidenceStandardOf(evidence) {
  if (!evidence || typeof evidence !== 'object') return undefined
  if (typeof evidence.standardVersion === 'string' && evidence.standardVersion.trim() !== '') return evidence.standardVersion
  if (evidence.criterionVersions && typeof evidence.criterionVersions === 'object' && Object.keys(evidence.criterionVersions).length > 0) {
    return canonicalJson(evidence.criterionVersions)
  }
  return undefined
}
