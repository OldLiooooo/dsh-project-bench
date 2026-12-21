#!/usr/bin/env node
// Isolated R16 real crash/restart probe. Stage A is an Electron-as-Node DSH driver holding a
// restricted Run with a confirmed workspace lease; controller SIGKILLs it. Stage B is a NEW process
// that boots the same disposable DSH_HOME/SQLite/Git tree and runs production restart reconciliation.
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'

const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const ARGS = process.argv.slice(2); const argValue = (n) => { const i = ARGS.indexOf(n); return i >= 0 ? ARGS[i + 1] : undefined }
const log = (s) => process.stdout.write('T32PROBE ' + s + '\n')
const runId = 't32-restart-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex')
const artifactRoot = path.join(HERE, '.artifacts', 't32-restricted-host'); const runsRoot = path.resolve(argValue('--runs-root') || artifactRoot)
if (ARGS.includes('--preflight')) { process.stdout.write(JSON.stringify({ preflight: 'ok', startsDsh: false, plannedFreshRun: runId, plannedLayout: ['home','user','tmp','roaming','local','config','data','cache','cwd','locks'], stopsAt: 'stage A parked after real write; controller SIGKILL; new process recovery; loopback only; no real model/credentials' }, null, 2) + '\n'); process.exit(0) }
const exe = path.resolve(argValue('--exe') || process.env.DSH_NODE_EXECUTABLE || 'C:/Users/oldap/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe')
const gitExe = path.resolve(argValue('--git') || 'C:/Program Files/Git/cmd/git.exe'); const OUT = argValue('--out') ? path.resolve(argValue('--out')) : undefined; const keep = ARGS.includes('--keep')
for (const [label, file] of [['dsh-exe', exe], ['git', gitExe], ['asar', path.join(path.dirname(exe), 'resources', 'app.asar')]]) assert.equal(fs.statSync(file).isFile(), true, label + ' missing')
fs.mkdirSync(runsRoot, { recursive: true }); const realRoot = fs.realpathSync.native(runsRoot); const artifactReal = fs.realpathSync.native(artifactRoot); const rel = path.relative(artifactReal, realRoot); assert(rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)))
const base = fs.mkdtempSync(path.join(realRoot, runId + '-')); assert.equal(fs.realpathSync.native(base), base)
const fresh = (name) => { const dir = path.join(base, name); fs.mkdirSync(dir); return dir }
const [home, user, tmp, roaming, local, config, data, cache, cwd, locks] = ['home','user','tmp','roaming','local','config','data','cache','cwd','locks'].map(fresh)
const userDrive = path.parse(user).root.replace(/[\\/]+$/, ''); const gitConfig = path.join(user, 'empty.gitconfig'); fs.writeFileSync(gitConfig, '')
const baseEnv = { SystemRoot: process.env.SystemRoot || 'C:\\Windows', WINDIR: process.env.WINDIR || 'C:\\Windows', ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe', PATH: [path.dirname(gitExe), path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), process.env.SystemRoot || 'C:\\Windows', path.dirname(exe)].join(';'), PATHEXT: '.EXE;.CMD;.BAT;.COM', HOME: user, USERPROFILE: user, HOMEDRIVE: userDrive, HOMEPATH: user.slice(userDrive.length), TEMP: tmp, TMP: tmp, TMPDIR: tmp, APPDATA: roaming, LOCALAPPDATA: local, XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_CACHE_HOME: cache, DSH_HOME: home, DSH_PROFILE: 'web', DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'workspace-write', DSH_PROBE_FAKE_KEY: 't32-fixture-' + randomUUID(), DSH_WORKSPACE_LOCK_ROOT: locks, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig, GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: base, NO_PROXY: '127.0.0.1,localhost,::1', ELECTRON_RUN_AS_NODE: '1', T32_PROBE_RUN_ROOT: base, T32_PROBE_GIT_EXE: gitExe }
const started = Date.now(); const report = { probe: 't32-r16-restart-probe', schema: 1, evidenceClass: 'r16-crash-restart-isolated-fixture', runId, startedAt: new Date(started).toISOString(), isolation: 'fresh run root; explicit minimal environment; loopback fake provider; real SIGKILL + new process; process-local network guard only, not OS firewall', usesRealModel: false, usesComputerUse: false, ok: false }
const ports = new Set(); let stageAOut = ''; let stageBOut = ''
try {
  const a = spawn(exe, [path.join(HERE, 't32-r16-crash-holder.mjs'), '--driver'], { env: { ...baseEnv, T32_PROBE_CRASH_HOLD: '1' }, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  report.stageA = { pid: a.pid }; a.stdout.setEncoding('utf8'); a.stderr.setEncoding('utf8'); let aErr = ''
  a.stdout.on('data', (c) => { stageAOut = (stageAOut + c).slice(-4000); for (const m of c.matchAll(/T32PROBE port (\d+)/g)) ports.add(Number(m[1])) }); a.stderr.on('data', (c) => { aErr = (aErr + c).slice(-2000) })
  let ready = null; const until = Date.now() + 70000
  while (Date.now() < until) { if (fs.existsSync(path.join(base, 'crash-ready.json'))) { ready = JSON.parse(fs.readFileSync(path.join(base, 'crash-ready.json'), 'utf8')); break } if (a.exitCode !== null) throw new Error('stage A exited before ready: ' + aErr.slice(-300)); await new Promise((r) => setTimeout(r, 100)) }
  if (!ready) throw new Error('stage A did not become ready: ' + stageAOut.slice(-300)); report.stageA.ready = { sessionRowId: ready.sessionRowId, workspaceId: ready.workspaceId, ownerEpoch: ready.epoch }; log('stageA-ready')
  a.kill('SIGKILL'); const aClose = await new Promise((resolve) => a.once('close', (code, signal) => resolve({ code, signal }))); report.stageA.exit = aClose; log('stageA-killed signal=' + aClose.signal)
  for (let i = 0; i < 50; i++) { const ns = spawnSync('C:/Windows/System32/netstat.exe', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }); const left = ns.status === 0 ? String(ns.stdout).split(/\r?\n/).filter((l) => ports.has(Number((l.trim().split(/\s+/)[1] || '').split(':').pop())) && l.includes('LISTENING')).length : 0; if (!left) break; await new Promise((r) => setTimeout(r, 200)) }
  const b = spawn(exe, [path.join(HERE, 't32-r16-restart-recover.mjs')], { env: { ...baseEnv, T32_PROBE_RECOVERY: '1' }, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); report.stageB = { pid: b.pid }; b.stdout.setEncoding('utf8'); b.stderr.setEncoding('utf8'); let bErr = ''; b.stdout.on('data', (c) => { stageBOut = (stageBOut + c).slice(-4000) }); b.stderr.on('data', (c) => { bErr = (bErr + c).slice(-2000) })
  const timer = setTimeout(() => { try { b.kill('SIGKILL') } catch { /* */ } }, 60000); const bExit = await new Promise((resolve) => b.once('close', (code, signal) => resolve({ code, signal }))); clearTimeout(timer); report.stageB.exit = bExit; if (bErr) report.stageB.stderrTail = bErr
  const rr = path.join(base, 'recovery-result.json'); const rec = fs.existsSync(rr) ? JSON.parse(fs.readFileSync(rr, 'utf8')) : null; report.recovery = rec
  report.ok = Boolean(rec?.ok && bExit.code === 0 && aClose.signal === 'SIGKILL' && rec?.afterReconcile?.leasePresent === true && rec?.afterExplicitRelease?.bindingStatus === 'released')
  report.verdict = report.ok ? 'R16_REAL_CRASH_RESTART_HELD_ORPHAN_PASS' : 'FAILED'
} catch (error) { report.error = { name: String(error?.name || 'Error'), message: String(error?.message || error).slice(0, 600) }; report.ok = false }
finally { report.durationMs = Date.now() - started; report.ports = [...ports].sort((x, y) => x - y); if (OUT) { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8') }; if (!keep) { try { const r = path.relative(realRoot, base); if (r.startsWith('..') || path.dirname(base) !== realRoot) throw Error('unsafe cleanup'); fs.rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch (e) { report.cleanupError = String(e); } } process.stdout.write(JSON.stringify({ ok: report.ok, evidenceClass: report.evidenceClass, durationMs: report.durationMs, stageA: report.stageA, stageB: report.stageB, recovery: report.recovery ? { ok: report.recovery.ok, checks: report.recovery.checks, afterReconcile: report.recovery.afterReconcile, afterExplicitRelease: report.recovery.afterExplicitRelease, error: report.recovery.error, reconcile: report.recovery.reconcile } : null, error: report.error || null, out: OUT || null }, null, 2) + '\n'); process.exit(report.ok ? 0 : 1) }
