// workbench/integrations/deploy.js
// ADR-0009 §4/§7/§10/§14 + ADR-0014 T38（V2）
// 层：integrations — 部署与发布验证适配器。
// 职责：采集部署回执、环境、产物摘要、操作人、前一部署与发布后观测；形成部署/发布验证事实。
// 边界：不把 QA 通过当成已发布；高风险生产操作需用户确认；自报的 postReleaseVerified 布尔值只展示，
//       绝不当作有效发布后验证（必须绑定本次 deploymentId + environment + artifactDigest）。

/** 部署事实规范结构 → 用于 release 晋级前置与 ADR-0014 部署记录。 */
export function normalizeDeployment(input) {
  if (!input || typeof input !== 'object') {
    return {
      recorded: false, deploymentId: null, environment: null, artifactDigest: null, buildId: null,
      previousDeploymentId: null, receipt: null, operator: null, origin: 'unknown', trust: 'unknown',
      status: 'unknown', recordedAt: null, deployedAt: null,
      postReleaseVerification: { passed: false, trusted: false, declaredPassed: false, evidenceRef: undefined },
    }
  }
  const explicit = input.origin || input.trust || input.sourceKind
  let origin = 'declared'
  if (input.available === false) origin = 'unknown'
  else if (explicit === 'observed' || explicit === 'collector') origin = (input.source === 'manual' || input.source === 'bot') ? 'declared' : explicit
  else if (explicit === 'unknown') origin = 'unknown'
  else if (input.receipt && input.receipt.origin === 'observed') origin = 'observed'
  const receipt = input.receipt && typeof input.receipt === 'object' ? input.receipt : null
  const declaredPost = Boolean(input.postReleaseVerified || (input.postReleaseVerification && input.postReleaseVerification.passed) || (input.postCheck && input.postCheck.passed))
  return {
    recorded: Boolean(input.deployed || input.recorded) && origin !== 'unknown',
    deploymentId: input.deploymentId || null,
    environment: input.environment || null,
    artifactDigest: input.artifactDigest || input.artifactHash || null,
    buildId: input.buildId || null,
    previousDeploymentId: input.previousDeploymentId || null,
    receipt,
    operator: input.operator || input.deployedBy || null,
    version: input.version || input.release,
    url: input.url,
    origin,
    trust: origin,
    status: input.status || (input.deployed || input.recorded ? (origin === 'unknown' ? 'unknown' : 'deployed') : 'unknown'),
    recordedAt: input.recordedAt || input.deployedAt || new Date().toISOString(),
    deployedAt: input.deployedAt || input.recordedAt || new Date().toISOString(),
    // 旧字段保留只读展示：declaredPassed 是自述；passed 只认带绑定字段的 observed 证明。
    postReleaseVerification: {
      passed: false,
      trusted: false,
      declaredPassed: declaredPost,
      evidenceRef: input.postReleaseVerification && input.postReleaseVerification.evidenceRef,
    },
  }
}

/**
 * 创建部署适配器（查询由调用方注入；本地接收器/回执查询均可）。
 * @param {object} deps { queryDeployment(releaseRef), source? }
 */
export function createDeployAdapter(deps = {}) {
  const query = deps.queryDeployment
  return {
    source: deps.source || 'deploy',
    async read(releaseRef) {
      if (typeof query !== 'function') return { available: false, trust: 'unknown', reason: 'no-query' }
      try {
        const facts = await query(releaseRef)
        if (!facts || typeof facts !== 'object') return { available: false, trust: 'unknown', reason: 'no-facts' }
        return { available: true, facts: normalizeDeployment({ ...facts, source: facts.source || deps.source || 'deploy' }) }
      } catch (error) {
        return { available: false, trust: 'unknown', reason: String(error && error.message ? error.message : error) }
      }
    },
  }
}
