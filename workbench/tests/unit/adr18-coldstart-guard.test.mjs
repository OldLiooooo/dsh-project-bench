// ADR-0018/T06：控制账本出现之前打开的写句柄不在实例台账里；之后恢复账本/新实例出现时，
// 旧句柄的下一次事务必须重新核对并拒绝写入，不能自动追认为 active。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRegistry } from '../../host/registry.js'
import { createRecoveryService, defaultControlDir } from '../../application/recovery-service.js'

test('冷启动旧写句柄：账本出现后下一次 tx/setMeta 被动态只读守卫拒绝，不能借旧连接继续写', (t) => {
  const saved = { DSH_HOME: process.env.DSH_HOME, CONTROL: process.env.PROJECT_WORKBENCH_CONTROL_DIR, RECOVERY: process.env.PROJECT_WORKBENCH_RECOVERY_CONTROL_DIR, STORE: process.env.PROJECT_WORKBENCH_STORE }
  const base = mkdtempSync(join(tmpdir(), 'adr18-cold-guard-'))
  const root = join(base, 'project-root'); mkdirSync(root, { recursive: true })
  const workspaces = [{ id: 'ws-cold', path: root, title: 'cold' }]
  const ctx = { get: (n) => n === 'workspaceRegistry' ? { list: () => workspaces } : undefined, effect: () => {}, on: () => {}, logger: { warn() {} } }
  let reg, svc
  try {
    process.env.DSH_HOME = join(base, 'fresh-home')
    delete process.env.PROJECT_WORKBENCH_CONTROL_DIR
    delete process.env.PROJECT_WORKBENCH_RECOVERY_CONTROL_DIR
    process.env.PROJECT_WORKBENCH_STORE = 'local'
    assert.equal(defaultControlDir(), join(base, 'fresh-home', 'storages', 'workbench-control'))
    reg = createRegistry(ctx)
    const db = reg.ensure('ws-cold', { name: '冷启动' })
    assert.ok(db && db.readOnly === false)
    const pid = db.projectId
    db.setMeta('cold/before-ledger', 'ok') // 账本尚不存在：旧实例正常写。
    assert.equal(db.getMeta('cold/before-ledger'), 'ok')
    const revBefore = db.revision()

    // 另一恢复控制方现在才创建账本并登记自己；旧进程仍缓存着上面的写句柄。
    svc = createRecoveryService({ controlDir: defaultControlDir() })
    const claimed = svc.registerInstance({ instanceId: 'new-recovery-owner', projectId: pid, root, pid: process.pid })
    assert.equal(claimed.ok, true)

    assert.throws(() => db.tx(() => db.setMeta('cold/after-ledger', 'must-not-write')), (error) => error && error.code === 'PROJECT_READ_ONLY', '旧未登记句柄不能继续事务写')
    assert.equal(db.readOnly, true, '守卫命中后旧句柄永久降级')
    assert.equal(db.getMeta('cold/after-ledger'), undefined)
    assert.equal(db.revision(), revBefore, '被拒写不产生事件')
    assert.throws(() => db.appendEvent({ kind: 'cold/escape', payload: {} }), (error) => error && error.code === 'PROJECT_READ_ONLY')
    // 账本确有新 owner active；旧实例没有被自动登记为 active。
    const rows = svc.instances(pid)
    assert.equal(rows.some((r) => r.instanceId === 'new-recovery-owner' && r.state === 'active'), true)
    assert.equal(rows.length, 1, '旧未登记实例未被自动追认')
  } finally {
    try { if (reg) reg.closeAll() } catch { /* */ }
    try { if (svc) svc.close() } catch { /* */ }
    for (const [k, v] of Object.entries(saved)) {
      const envKey = k === 'CONTROL' ? 'PROJECT_WORKBENCH_CONTROL_DIR' : k === 'RECOVERY' ? 'PROJECT_WORKBENCH_RECOVERY_CONTROL_DIR' : k === 'STORE' ? 'PROJECT_WORKBENCH_STORE' : k
      if (v === undefined) delete process.env[envKey]; else process.env[envKey] = v
    }
    try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* */ }
  }
})
