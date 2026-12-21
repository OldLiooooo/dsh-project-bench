// ADR-0014 回归：受保护验收权威只能由宿主组合根显式 opt-in 后登记，默认/非严格值保持 fail-closed。
// 全部使用临时 DSH_HOME / 临时工作区 / 真实 SQLite ProjectDb，不触碰用户日常 home。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRegistry } from '../../host/registry.js'
import { controlPlaneFor } from '../../host/control-plane.js'
import { appendEvidence } from '../../evidence/store.js'
import { registeredAcceptanceAuthority, sliceEvidenceTrust } from '../../evidence/trust.js'
import { writeRecoveryMarker } from '../../application/recovery-service.js'
import {
  TRUSTED_ACCEPTANCE_AUTHORITY_ENV,
  apply,
  configureTrustedAcceptanceAuthority,
  trustedAcceptanceAuthorityOptIn,
} from '../../index.js'

const ISOLATED_ENV_KEYS = [
  TRUSTED_ACCEPTANCE_AUTHORITY_ENV,
  'DSH_HOME',
  'PROJECT_WORKBENCH_STORE',
  'PROJECT_WORKBENCH_CONTROL_DIR',
  'PROJECT_WORKBENCH_RECOVERY_CONTROL_DIR',
  'PROJECT_WORKBENCH_INSTANCE_ID',
  'PROJECT_WORKBENCH_CAPACITY_DB',
]

function safeRemove(path) {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch { /* Windows SQLite 释放延迟 */ }
}

/** 隔离并保存/恢复环境变量；optIn === undefined 表示删除该变量。 */
async function withTempEnvironment(optIn, fn) {
  const base = mkdtempSync(join(tmpdir(), 'ux-acceptance-'))
  const saved = {}
  for (const key of ISOLATED_ENV_KEYS) saved[key] = process.env[key]
  try {
    for (const key of ISOLATED_ENV_KEYS) delete process.env[key]
    process.env.DSH_HOME = join(base, 'dsh-home')
    process.env.PROJECT_WORKBENCH_STORE = 'home'
    if (optIn !== undefined) process.env[TRUSTED_ACCEPTANCE_AUTHORITY_ENV] = optIn
    return await fn(base)
  } finally {
    for (const key of ISOLATED_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    safeRemove(base)
  }
}

function makeHarness(base) {
  const logs = []
  const workspaces = []
  const logger = {
    info: (message) => logs.push(String(message)),
    warn: (message) => logs.push('WARN: ' + String(message)),
    error: (message) => logs.push('ERROR: ' + String(message)),
  }
  const ctx = {
    workspaceRegistry: { list: () => workspaces },
    logger,
    get(name) { return name === 'workspaceRegistry' ? ctx.workspaceRegistry : undefined },
    on() {},
    effect(fn) { return fn() },
  }
  const registries = []
  return {
    logs,
    workspaces,
    ctx,
    logger,
    addWorkspace(id, dirName) {
      const root = join(base, dirName)
      mkdirSync(root, { recursive: true })
      const workspace = { id, path: root, title: dirName }
      workspaces.push(workspace)
      return workspace
    },
    newRegistry(options) {
      const registry = createRegistry(ctx, options)
      registries.push(registry)
      return registry
    },
    cleanup() {
      for (const registry of registries) { try { registry.closeAll() } catch { /* */ } }
    },
  }
}

/** 通过真实控制面签发 observed 证据 → 落 SQLite → 记录事实 → 尝试记录验收。 */
function seedObservedAcceptance(db, plane, prefix, sliceId) {
  const commitSha = 'sha-' + prefix + '-1'
  const standardVersion = 'std-' + prefix + '-1'
  const environmentFingerprint = 'env-' + prefix + '-1'
  const unit = plane.createUnit({ title: '受保护验收回归', acceptanceCriteria: [] })
  plane.advanceUnit(unit.id, 'implementation', 'active')
  plane.advanceUnit(unit.id, 'implementation', 'complete', {
    facts: { worktree: { verified: true, branch: 'main', commitSha, headSha: commitSha, allowedScopeVerified: true } },
  })
  const evidence = plane.provenanceAuthority.issueObserved({
    id: prefix + '-ev-observed',
    type: 'test',
    sourceSystem: 'host-checker',
    commitSha,
    standardVersion,
    environmentFingerprint,
    criterionIds: [],
    deliveryUnitId: unit.id,
    sliceId,
  })
  appendEvidence(db, evidence)
  plane.recordFacts(unit.id, { currentSha: commitSha })
  return {
    unit,
    evidence,
    sliceId,
    verification: {
      verificationId: prefix + '-ver-1',
      commitSha,
      standardVersion,
      environmentFingerprint,
      qa: { verifierId: 'qa-ux-independent', independent: true },
      evidenceIds: [evidence.id],
    },
  }
}

test('opt-in 只接受严格字符串 1（纯配置解析）', () => {
  assert.equal(trustedAcceptanceAuthorityOptIn({}), false)
  assert.equal(trustedAcceptanceAuthorityOptIn(null), false)
  assert.equal(trustedAcceptanceAuthorityOptIn({ [TRUSTED_ACCEPTANCE_AUTHORITY_ENV]: '1' }), true)
  for (const value of ['', '0', 'true', 'TRUE', 'yes', 'on', ' 1', '1 ', '01', 1, true, null, undefined]) {
    assert.equal(
      trustedAcceptanceAuthorityOptIn({ [TRUSTED_ACCEPTANCE_AUTHORITY_ENV]: value }),
      false,
      '非严格值不得启用：' + String(value),
    )
  }
})

test('插件 apply 真实读取严格 opt-in 并记录启动状态（未设置/true 关闭，1 启用）', async () => {
  for (const [value, expected] of [[undefined, 'disabled'], ['true', 'disabled'], ['1', 'enabled']]) {
    await withTempEnvironment(value, async (base) => {
      const logs = []
      const disposers = []
      const ctx = {
        logger: {
          info: (message) => logs.push(String(message)),
          warn: (message) => logs.push('WARN: ' + String(message)),
          error: (message) => logs.push('ERROR: ' + String(message)),
        },
        workspaceRegistry: { list: () => [] },
        // 空 Agent 列表让受限工具面卸载立即完成（真实宿主也有 agents.list）。
        agents: { list: () => [] },
        get(name) {
          if (name === 'workspaceRegistry') return ctx.workspaceRegistry
          if (name === 'agents') return ctx.agents
          return undefined
        },
        systemPrompt: { context() { return () => {} } },
        tools: { register() { return () => {} } },
        skills: { register() { return () => {} } },
        on() { return () => {} },
        inject() {},
        effect(fn) { const dispose = fn(); disposers.push(dispose); return dispose },
      }
      try {
        assert.doesNotThrow(() => apply(ctx))
        const line = logs.find((entry) => /trusted acceptance authority (enabled|disabled)/.test(entry))
        assert.ok(line, 'apply 启动时必须记录受信验收权威开关状态')
        assert.ok(line.includes('trusted acceptance authority ' + expected), 'opt-in=' + String(value) + ' 日志不符：' + line)
        assert.doesNotMatch(line, /secret|provenance-key|keyId|signature/i)
        assert.equal(process.env.DSH_HOME.startsWith(base), true, '真实 apply 也只使用临时 DSH_HOME')
      } finally {
        for (const dispose of disposers.reverse()) {
          try { if (typeof dispose === 'function') await dispose() } catch { /* */ }
        }
      }
    })
  }
})

test('未设置 flag：真实 registry 打开的 SQLite 不登记权威，observed 证据也不能推进验收', async () => {
  const originalOptIn = process.env[TRUSTED_ACCEPTANCE_AUTHORITY_ENV]
  const originalHome = process.env.DSH_HOME
  await withTempEnvironment(undefined, async (base) => {
    assert.equal(process.env[TRUSTED_ACCEPTANCE_AUTHORITY_ENV], undefined, '测试期间 flag 未设置')
    assert.notEqual(process.env.DSH_HOME, originalHome)
    const h = makeHarness(base)
    try {
      const workspace = h.addWorkspace('ws-default', 'project-default')
      const registry = h.newRegistry()
      const configured = configureTrustedAcceptanceAuthority(registry, { env: process.env, logger: h.logger })
      assert.equal(configured.enabled, false)
      assert.equal(configured.registered, 0)
      assert.ok(h.logs.some((line) => /trusted acceptance authority disabled/.test(line) && /fail-closed/.test(line)))
      assert.equal(h.logs.some((line) => /trusted acceptance authority enabled/.test(line)), false)

      const db = registry.ensure(workspace.id, { name: 'default-closed' })
      assert.ok(db)
      assert.equal(db.readOnly, false)
      assert.equal(registeredAcceptanceAuthority(db), null, '未 opt-in 时不得登记任何验收权威')
      const plane = controlPlaneFor(db)
      assert.equal(plane.provenanceAuthority.trustedForAcceptance, false, '本地自动密钥默认不具验收可信性')

      const fx = seedObservedAcceptance(db, plane, 'default', 'sl-default')
      assert.throws(
        () => plane.recordVerification(fx.unit.id, fx.verification),
        (error) => error && error.code === 'UNTRUSTED_EVIDENCE'
          && /authority-not-independently-trusted/.test(JSON.stringify(error.details)),
      )
      assert.notEqual(plane.repos.deliveryUnits.get(fx.unit.id).state.verification, 'passed')
      const unit = plane.snapshot().units.find((item) => item.id === fx.unit.id)
      assert.ok(unit && ['pending', 'stale'].includes(unit.effectiveVerification), 'effectiveVerification 保持未通过：' + (unit && unit.effectiveVerification))
      assert.equal(sliceEvidenceTrust(db, fx.sliceId).trustedCount, 0)
    } finally {
      h.cleanup()
    }
  })
  assert.equal(process.env[TRUSTED_ACCEPTANCE_AUTHORITY_ENV], originalOptIn, '测试后恢复 opt-in env')
  assert.equal(process.env.DSH_HOME, originalHome, '测试后恢复 DSH_HOME')
})

test('严格 =1：宿主 helper 让 registry 打开的真实 SQLite 登记同一控制面权威，observed 流程 effectiveVerification passed', async () => {
  await withTempEnvironment('1', async (base) => {
    assert.equal(process.env[TRUSTED_ACCEPTANCE_AUTHORITY_ENV], '1')
    const h = makeHarness(base)
    try {
      const registry = h.newRegistry()
      const configured = configureTrustedAcceptanceAuthority(registry, { env: process.env, logger: h.logger })
      assert.equal(configured.enabled, true)
      assert.equal(configured.registered, 0, '启动时尚未打开项目')
      const enabledLogs = h.logs.filter((line) => /trusted acceptance authority enabled/.test(line))
      assert.equal(enabledLogs.length, 1)
      assert.match(enabledLogs[0], /DSH_WORKBENCH_TRUST_ACCEPTANCE_AUTHORITY=1/)
      assert.doesNotMatch(enabledLogs[0], /secret|provenance-key|keyId|signature/i, '启动日志只含配置，不含密钥')
      assert.equal(h.logs.some((line) => /trusted acceptance authority disabled/.test(line)), false)

      const workspace = h.addWorkspace('ws-trusted', 'project-trusted')
      const db = registry.ensure(workspace.id, { name: 'trusted-opt-in' })
      assert.ok(db)
      const plane = controlPlaneFor(db)
      const registered = registeredAcceptanceAuthority(db)
      assert.ok(registered, 'registry.ensure 打开的项目应自动登记验收权威')
      assert.equal(registered, plane.provenanceAuthority, '登记的必须是控制面实际使用的同一 authority')
      assert.equal(registered.trustedForAcceptance, true)
      assert.equal(plane.provenanceAuthority.trustedForAcceptance, true)
      assert.equal(typeof registered.keyId, 'string')

      const fx = seedObservedAcceptance(db, plane, 'trusted', 'sl-trusted')
      const outcome = plane.recordVerification(fx.unit.id, fx.verification)
      assert.equal(outcome.unit.state.verification, 'passed')
      assert.equal(plane.repos.deliveryUnits.get(fx.unit.id).state.verification, 'passed')
      const snapshotUnit = plane.snapshot().units.find((item) => item.id === fx.unit.id)
      assert.ok(snapshotUnit)
      assert.equal(snapshotUnit.effectiveVerification, 'passed')
      const trust = sliceEvidenceTrust(db, fx.sliceId)
      assert.equal(trust.trustedCount, 1)
      assert.equal(trust.items[0].trusted, true)

      // 缓存复用不改变登记对象；只读路径新打开的句柄也必须登记，并与可写句柄同密钥。
      assert.equal(registry.open(workspace.id), db)
      assert.equal(registry.ensure(workspace.id), db)
      assert.equal(registeredAcceptanceAuthority(db), registered)
      writeRecoveryMarker(workspace.path, {
        format: 1, projectId: db.projectId, readOnly: true, reason: 'recovered-pending-review', recoveryEpoch: 1, recoveryId: 'rec-ux-readonly',
      })
      const ro = registry.open(workspace.id)
      assert.ok(ro)
      assert.equal(ro.readOnly, true)
      assert.notEqual(ro, db)
      // 只读句柄不能调用 controlPlaneFor（chat schema ensure 会写库）：登记同一密钥文件构造的等效权威。
      const registeredRo = registeredAcceptanceAuthority(ro)
      assert.ok(registeredRo, '只读句柄也要登记等效受保护权威')
      assert.notEqual(registeredRo, registered)
      assert.equal(registeredRo.trustedForAcceptance, true)
      assert.equal(registeredRo.keyId, registered.keyId, '读写句柄使用同一验证密钥')
      assert.equal(sliceEvidenceTrust(ro, fx.sliceId).trustedCount, 1, '只读句柄按同一密钥验证已有 observed 证据')
      assert.equal(registry.ensure(workspace.id), ro, '只读缓存复用不丢失登记')
      assert.equal(registeredAcceptanceAuthority(ro), registeredRo)
    } finally {
      h.cleanup()
    }
  })
})

test("非严格值 'true' / 'yes' / '0' 等不启用，真实 DB 仍 fail-closed", async () => {
  for (const value of ['true', 'yes', '0', '01', ' 1']) {
    await withTempEnvironment(value, async (base) => {
      const h = makeHarness(base)
      try {
        const workspace = h.addWorkspace('ws-nonstrict', 'project-nonstrict')
        const registry = h.newRegistry()
        const configured = configureTrustedAcceptanceAuthority(registry, { env: process.env, logger: h.logger })
        assert.equal(configured.enabled, false, '值 ' + JSON.stringify(value) + ' 不得启用')
        assert.equal(configured.registered, 0)
        assert.ok(h.logs.some((line) => /trusted acceptance authority disabled/.test(line) && /non-strict value ignored/.test(line)))
        const db = registry.ensure(workspace.id, { name: 'nonstrict' })
        assert.equal(registeredAcceptanceAuthority(db), null)
        const plane = controlPlaneFor(db)
        assert.equal(plane.provenanceAuthority.trustedForAcceptance, false)

        const prefix = 'nonstrict-' + value.trim().replace(/[^a-zA-Z0-9]/g, 'x')
        const fx = seedObservedAcceptance(db, plane, prefix || 'nonstrict', 'sl-nonstrict')
        assert.throws(
          () => plane.recordVerification(fx.unit.id, fx.verification),
          (error) => error && error.code === 'UNTRUSTED_EVIDENCE'
            && /authority-not-independently-trusted/.test(JSON.stringify(error.details)),
        )
        const unit = plane.snapshot().units.find((item) => item.id === fx.unit.id)
        assert.ok(unit && unit.effectiveVerification !== 'passed')
      } finally {
        h.cleanup()
      }
    })
  }
})

test('启用后打开只读且尚无本地密钥的项目：跳过登记、不写库、不造密钥、不阻塞只读打开', async () => {
  await withTempEnvironment(undefined, async (base) => {
    const h = makeHarness(base)
    try {
      const workspace = h.addWorkspace('ws-ro-nokey', 'project-ro-nokey')
      const oldRegistry = h.newRegistry()
      const oldDb = oldRegistry.ensure(workspace.id, { name: 'ro-nokey' })
      const keyFile = join(dirname(oldDb.file), 'provenance', 'provenance-key.json')
      assert.equal(existsSync(keyFile), false, '未启用且未使用控制面时不应已有 provenance 密钥')
      const projectId = oldDb.projectId
      oldRegistry.closeAll()
      writeRecoveryMarker(workspace.path, {
        format: 1, projectId, readOnly: true, reason: 'recovered-pending-review', recoveryEpoch: 1, recoveryId: 'rec-ux-nokey',
      })

      process.env[TRUSTED_ACCEPTANCE_AUTHORITY_ENV] = '1'
      const registry = h.newRegistry()
      const configured = configureTrustedAcceptanceAuthority(registry, { env: process.env, logger: h.logger })
      assert.equal(configured.enabled, true)
      assert.equal(configured.registered, 0)

      const ro = registry.open(workspace.id)
      assert.ok(ro)
      assert.equal(ro.readOnly, true)
      assert.equal(registeredAcceptanceAuthority(ro), null, '只读且无本地密钥时保持未登记')
      assert.equal(existsSync(keyFile), false, '只读打开期间不得创建新密钥或写库')
      assert.throws(() => ro.assertWritable(), (error) => error && error.code === 'PROJECT_READ_ONLY')
    } finally {
      h.cleanup()
    }
  })
})

test('启用时已打开的可写/只读项目全部补登记，之后 ensure/open 新句柄自动登记', async () => {
  await withTempEnvironment(undefined, async (base) => {
    const h = makeHarness(base)
    try {
      const registry = h.newRegistry()
      let configured = configureTrustedAcceptanceAuthority(registry, { env: process.env, logger: h.logger })
      assert.equal(configured.enabled, false)

      const wsWritable = h.addWorkspace('ws-late-w', 'project-late-w')
      const wsReadonly = h.addWorkspace('ws-late-r', 'project-late-r')
      const wsFuture = h.addWorkspace('ws-late-f', 'project-late-f')
      const dbWritable = registry.ensure(wsWritable.id, { name: 'late-w' })
      const dbReadonlyWritable = registry.ensure(wsReadonly.id, { name: 'late-r' })
      assert.equal(registeredAcceptanceAuthority(dbWritable), null)
      assert.equal(registeredAcceptanceAuthority(dbReadonlyWritable), null)
      // 该项目的控制面已在未启用时使用过：本地 provenance 密钥文件存在，但默认仍未登记受信权威。
      const readonlyKeyId = controlPlaneFor(dbReadonlyWritable).provenanceAuthority.keyId
      assert.equal(registeredAcceptanceAuthority(dbReadonlyWritable), null)

      // 让第二个项目变成恢复只读并在启用前打开只读句柄。
      writeRecoveryMarker(wsReadonly.path, {
        format: 1, projectId: dbReadonlyWritable.projectId, readOnly: true, reason: 'recovered-pending-review', recoveryEpoch: 1, recoveryId: 'rec-ux-late',
      })
      const dbReadonly = registry.open(wsReadonly.id)
      assert.equal(dbReadonly.readOnly, true)
      assert.notEqual(dbReadonly, dbReadonlyWritable)
      assert.equal(registeredAcceptanceAuthority(dbReadonly), null)

      // 模拟组合根在已有打开项目之后才显式启用。
      process.env[TRUSTED_ACCEPTANCE_AUTHORITY_ENV] = '1'
      h.logs.length = 0
      configured = configureTrustedAcceptanceAuthority(registry, { env: process.env, logger: h.logger })
      assert.equal(configured.enabled, true)
      assert.equal(configured.registered, 2, '已打开的可写 + 只读句柄都应补登记')
      assert.ok(h.logs.some((line) => /trusted acceptance authority enabled/.test(line) && /already-open projects registered=2/.test(line)))

      assert.equal(registeredAcceptanceAuthority(dbWritable), controlPlaneFor(dbWritable).provenanceAuthority)
      assert.equal(controlPlaneFor(dbWritable).provenanceAuthority.trustedForAcceptance, true)
      const registeredReadonly = registeredAcceptanceAuthority(dbReadonly)
      assert.ok(registeredReadonly, '已打开的只读句柄也要补登记等效权威')
      assert.equal(registeredReadonly.trustedForAcceptance, true)
      assert.equal(registeredReadonly.keyId, readonlyKeyId, '等效权威必须来自同一验证密钥')

      // 启用后新打开的句柄：ensure 路径
      const dbFuture = registry.ensure(wsFuture.id, { name: 'late-f' })
      assert.equal(registeredAcceptanceAuthority(dbFuture), controlPlaneFor(dbFuture).provenanceAuthority)
      assert.equal(controlPlaneFor(dbFuture).provenanceAuthority.trustedForAcceptance, true)

      // 启用后新打开的句柄：open 路径（先失效旧缓存，迫使真实重开）
      registry.invalidate(wsWritable.id)
      const reopened = registry.open(wsWritable.id)
      assert.ok(reopened)
      assert.notEqual(reopened, dbWritable)
      assert.equal(reopened.readOnly, false)
      assert.equal(registeredAcceptanceAuthority(reopened), controlPlaneFor(reopened).provenanceAuthority)
      assert.equal(controlPlaneFor(reopened).provenanceAuthority.trustedForAcceptance, true)
    } finally {
      h.cleanup()
    }
  })
})
