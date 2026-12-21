#!/usr/bin/env node
// Second process for the isolated R16 crash/restart probe. It sees only the persisted DSH_HOME,
// SQLite and workspace disk lock left by SIGKILL of the first process; no live Agent exists.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const base = process.env.T32_PROBE_RUN_ROOT
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const j = (...parts) => path.join(base, ...parts)
const state = JSON.parse(fs.readFileSync(j('crash-ready.json'), 'utf8'))
const run = { stage: 'recover-start', recoveryPid: process.pid, state: { sessionRowId: state.sessionRowId, workspaceId: state.workspaceId }, checks: {}, ok: false }
const log = (text) => process.stdout.write('T32RECOVER ' + text + '\n')
assert(base && path.basename(path.dirname(path.dirname(base))) === '.artifacts')
assert.equal(fs.realpathSync.native(os.homedir()), fs.realpathSync.native(path.join(base, 'user')))
assert.equal(fs.realpathSync.native(os.tmpdir()), fs.realpathSync.native(path.join(base, 'tmp')))
assert.equal(fs.realpathSync.native(process.env.DSH_HOME), fs.realpathSync.native(path.join(base, 'home')))
assert.ok(fs.existsSync(j('crash-ready.json')))

// Same process-local loopback-only guard: no external network for this recovery fixture.
const ports = []; const listen = net.Server.prototype.listen; const connect = net.Socket.prototype.connect
const local = (host) => ['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'].includes(String(host))
net.Server.prototype.listen = function (...args) {
  let first = args[0]
  if (first && typeof first === 'object' && 'port' in first) { if (first.host && !local(first.host)) throw Error('network blocked'); args[0] = { ...first, host: first.host || '127.0.0.1' } }
  else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) { if (typeof args[1] === 'string') { if (!local(args[1])) throw Error('network blocked') } else args.splice(1, 0, '127.0.0.1') }
  else throw Error('network blocked')
  this.once('listening', () => { const a = this.address(); ports.push(a.port); log('port ' + a.port) })
  return listen.apply(this, args)
}
net.Socket.prototype.connect = function (...args) {
  const a = Array.isArray(args[0]) ? args[0] : args; const first = a[0]
  const host = typeof first === 'object' ? first.host : a[1]; const port = Number(typeof first === 'object' ? first.port : a[0])
  if (!local(host) || !ports.includes(port)) throw Error('network blocked')
  return connect.apply(this, args)
}
syncBuiltinESMExports()

const packages = path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai')
const pkgImport = (rel) => import(pathToFileURL(path.join(packages, rel)).href)
let handle, wbFork, registry, db, bus
try {
  const [boot, launch, wb, rg, st, ws, orch, toolsIndex, busMod, leaseMod] = await Promise.all([
    pkgImport('dsh/lib/profile-boot.js'), pkgImport('dsh-launch-environment/lib/index.js'), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'index.js')).href),
    import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'registry.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'store.js')).href),
    import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'application', 'workspace-admission.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'orchestration.js')).href),
    import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'tools', 'index.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'bus.js')).href),
    import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'workspaces', 'lease.js')).href),
  ])
  log('boot')
  process.argv = [process.execPath, 'dsh', '--no-open', '--port', '0']
  handle = await boot.runProfile({ environment: launch.createLaunchEnvironmentSnapshot([{ source: 'process', values: { ...process.env } }]), profile: 'web', patchFiles: [j('fixture.patch.yml')], args: ['--no-open', '--port', '0'] })
  const ctx = handle.ctx
  log('plugin')
  wbFork = await ctx.plugin(wb, { pluginMarker: 'r16-recover' })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  registry = rg.createRegistry(ctx); db = registry.open(j('p')); assert(db, 'existing project must open on restart')
  const before = st.getSession(db, state.sessionRowId)
  bus = busMod.createBus(); const deps = toolsIndex.createToolDeps(ctx, registry, bus)
  log('reconcile')
  const reconcile = orch.reconcileStaleSessions(ctx, registry, deps)
  await new Promise((resolve) => setTimeout(resolve, 500))
  const row = st.getSession(db, state.sessionRowId)
  const binding = ws.getWorkspaceBinding(db, state.workspaceId); const lease = leaseMod.getLeaseRecord(binding?.canonicalRoot || state.canonicalRoot)
  run.before = before ? { status: before.status, failureCode: before.failureCode || null } : null
  run.reconcile = { projects: reconcile.projects, checked: reconcile.checked, interrupted: reconcile.interrupted, runsInterrupted: reconcile.runsInterrupted, runsRecovered: reconcile.runsRecovered, leasesReleased: reconcile.leasesReleased, orphanLeases: reconcile.orphanLeases, phantomTasks: reconcile.phantomTasks, errors: (reconcile.errors || []).slice(0, 5), interruptedSessions: reconcile.interruptedSessions || [] }
  run.afterReconcile = { sessionStatus: row?.status || null, failureCode: row?.failureCode || null, bindingStatus: binding?.status || null, verified: binding?.verified ?? null, unresolved: binding?.unresolved ?? null, orphanReason: binding?.orphanReason || null, leasePresent: Boolean(lease), leaseOwner: lease?.owner || null, leaseEpoch: lease?.epoch ?? null }
  assert.equal(row?.status, 'interrupted', 'restart reconcile must mark dead session interrupted'); assert.equal(row?.failureCode, 'HOST_RESTART')
  assert.equal(binding?.status, 'held-orphan'); assert.equal(binding?.verified, false); assert.equal(binding?.unresolved, true)
  assert.equal(binding?.orphanReason, 'HOST_RESTART_SESSION_NOT_LIVE_IN_THIS_PROCESS')
  assert.equal(lease?.owner, state.owner); assert.equal(lease?.epoch, state.epoch)
  assert.equal(ws.verifyWorkspace(db, state.workspaceId, { phase: 'r16-after-real-restart' }).ok, false)
  let newWriterError = null
  try { ws.admitWorkspace(db, { projectId: db.projectId, unitId: 'u-r16-new', directionId: 'd-r16-new', worktreePath: binding.canonicalRoot, grantedPaths: ['src/**'], owner: 'run-new', runId: 'run-new', ttlMs: 60000 }) } catch (error) { newWriterError = { code: error?.code || null, message: String(error?.message || error).slice(0, 240) } }
  assert(newWriterError, 'new writer must not be admitted against held-orphan tree'); assert.ok(['WORKSPACE_UNCONFIRMED', 'LEASE_HELD', 'WORKSPACE_DIRTY_REQUIRES_HUMAN'].includes(newWriterError.code))
  const noProof = ws.releaseWorkspace(db, state.workspaceId, { owner: state.owner, epoch: state.epoch })
  assert.equal(noProof.ok, false, 'held-orphan 必须有人工停止确认，不再凭 owner+epoch 静默释放')
  const wrong = ws.recoverHeldOrphanWorkspace(db, state.workspaceId, { confirmed: false, actor: 'r16-probe-operator', evidenceRef: 'r16-probe:wrong' })
  assert.equal(wrong.ok, false)
  const released = ws.recoverHeldOrphanWorkspace(db, state.workspaceId, { confirmed: true, actor: 'r16-probe-operator', evidenceRef: 'r16-probe:human-confirmed-old-writer-stopped' })
  assert.equal(released.ok, true)
  const finalBinding = ws.getWorkspaceBinding(db, state.workspaceId); const finalLease = leaseMod.getLeaseRecord(binding.canonicalRoot)
  run.afterExplicitRelease = { ok: true, bindingStatus: finalBinding?.status || null, leasePresent: Boolean(finalLease) }
  assert.equal(finalBinding.status, 'released'); assert.equal(finalLease, undefined)
  const runRow = db.db.prepare('SELECT status FROM control_runs WHERE id=?').get(state.runId || '')
  const autoStartupReconciled = run.before?.status === 'interrupted' && run.before?.failureCode === 'HOST_RESTART'
  run.reconcile.autoStartupReconciled = autoStartupReconciled
  run.runRow = runRow ? { status: runRow.status } : null
  run.checks = { realRestartReconciled: autoStartupReconciled || reconcile.interrupted > 0, heldOrphanKeptDiskLock: binding?.status === 'held-orphan' && Boolean(lease), unverifiedAfterRestart: binding?.verified === false && binding?.unresolved === true, newWriterRejected: Boolean(newWriterError), missingProofRejected: noProof.ok === false, unconfirmedRejected: wrong.ok === false, humanConfirmedReleased: released.ok === true && finalBinding?.status === 'released' && !finalLease, runNotSucceeded: Boolean(runRow) && runRow.status !== 'succeeded' && runRow.status !== 'running' }
  run.ok = Object.values(run.checks).every(Boolean); run.verdict = run.ok ? 'R16_CRASH_RESTART_HELD_ORPHAN_PASS' : 'FAILED'
} catch (error) {
  run.error = { name: String(error?.name || 'Error'), message: String(error?.message || error).slice(0, 500) }; run.ok = false
} finally {
  try { await wbFork?.dispose() } catch { /* */ }
  try { await handle?.shutdown?.shutdown(0) } catch { /* */ }
  try { registry?.closeAll() } catch { /* */ }
  fs.writeFileSync(j('recovery-result.json'), JSON.stringify(run, null, 2) + '\n', 'utf8')
  process.exit(run.ok ? 0 : 1)
}
