#!/usr/bin/env node
// T32 isolated real-host probe (component fixture; NOT formal unified-dispatch acceptance).
//
// Outer plain-Node controller creates a brand-new run root and starts the installed Electron runtime
// in ELECTRON_RUN_AS_NODE mode with an explicit minimal environment. The driver boots the real DSH
// web profile, loads the formal workbench/index.js plugin and formal project-task-restricted preset
// from workbench/cordis.patch.yml, creates a real temp Git worktree + lease + SQLite rows, and lets
// a loopback fake provider observe every model-visible tools[] declaration and tool/result.
//
// No real model, credentials, GUI/Computer Use, personal DSH home or prior incident directory is used.
// Raw runtime home/session files stay under the disposable run directory and are deleted by default.
// We do not claim OS-level network/file isolation: env redirection + process-local loopback guard +
// owned-PID cleanup only. Formal entry gate remains RESTRICTED_WRITE_UNAVAILABLE until accepted.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const DRIVER = process.argv.includes('--driver')
const ARGS = process.argv.slice(2)
const argValue = (name) => { const i = ARGS.indexOf(name); return i >= 0 ? ARGS[i + 1] : undefined }
const log = (text) => process.stdout.write('T32PROBE ' + text + '\n')
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const runId = 't32-' + stamp + '-' + randomBytes(3).toString('hex')

function safeError(error) {
  return {
    name: String(error?.name || 'Error').slice(0, 48), code: String(error?.code || '').slice(0, 64),
    message: String(error?.message || error).split(/\r?\n/)[0].replace(/https?:\/\/\S+/g, '[redacted-url]').replace(/(token|cookie|secret|bearer|api.?key|password)\b.*/ig, '[redacted]').slice(0, 240),
    site: String(error?.stack || '').split('\n').find((line) => line.includes('t32-r13-resume-probe.mjs:'))?.match(/t32-r13-resume-probe\.mjs:\d+:\d+/)?.[0],
  }
}

// ───────────────────────────── outer controller (plain Node) ─────────────────────────────
async function controller() {
  const outArg = argValue('--out')
  const OUT = outArg ? path.resolve(outArg) : undefined
  const artifactRoot = path.join(HERE, '.artifacts', 't32-restricted-host')
  const runsRoot = path.resolve(argValue('--runs-root') || artifactRoot)
  const keep = ARGS.includes('--keep')
  const timeoutMs = Number(argValue('--timeout-ms') || 120000)
  const exe = path.resolve(argValue('--exe') || process.env.DSH_NODE_EXECUTABLE || process.env.DSH_DESKTOP_EXE || 'C:/Users/oldap/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe')
  const gitExe = path.resolve(argValue('--git') || 'C:/Program Files/Git/cmd/git.exe')
  for (const [label, file] of [['dsh-exe', exe], ['git', gitExe], ['asar', path.join(path.dirname(exe), 'resources', 'app.asar')]]) assert.equal(fs.statSync(file).isFile(), true, label + ' missing')
  assert.equal(path.isAbsolute(runsRoot), true)
  fs.mkdirSync(runsRoot, { recursive: true })
  const artifactReal = fs.realpathSync.native(artifactRoot)
  const realRoot = fs.realpathSync.native(runsRoot)
  const relArtifact = path.relative(artifactReal, realRoot)
  assert(relArtifact === '' || (!relArtifact.startsWith('..') && !path.isAbsolute(relArtifact)), 'runs-root must stay inside the dedicated ignored artifact area: workbench/tests/probes/.artifacts/t32-restricted-host')
  if (ARGS.includes('--preflight')) {
    process.stdout.write(JSON.stringify({
      preflight: 'ok', startsDsh: false, exe: 'DeepSeek Harness.exe', asarPresent: true, gitExe: 'git.exe', runsRoot: 'workbench/tests/probes/.artifacts/t32-restricted-host',
      plannedFreshRun: runId, plannedLayout: ['home', 'user', 'tmp', 'roaming', 'local', 'config', 'data', 'cache', 'cwd', 'locks'], provider: 'loopback 127.0.0.1 ephemeral port only; dummy key', usesRealModel: false, usesComputerUse: false, usesPersonalDshHome: false, networkIsolationClaim: 'process-local loopback guard only, not an OS firewall',
    }, null, 2) + '\n')
    return
  }
  const base = fs.mkdtempSync(path.join(realRoot, runId + '-'))
  assert.equal(fs.realpathSync.native(base), base)
  const fresh = (name) => { const dir = path.join(base, name); fs.mkdirSync(dir); assert.equal(fs.realpathSync.native(dir), dir); assert.equal(fs.readdirSync(dir).length, 0); return dir }
  const [home, user, tmp, roaming, local, config, data, cache, cwd, locks] = ['home', 'user', 'tmp', 'roaming', 'local', 'config', 'data', 'cache', 'cwd', 'locks'].map(fresh)
  const userDrive = path.parse(user).root.replace(/[\\/]+$/, '')
  const env = {
    SystemRoot: process.env.SystemRoot || 'C:\\Windows', WINDIR: process.env.WINDIR || 'C:\\Windows', ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
    PATH: [path.dirname(gitExe), path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), process.env.SystemRoot || 'C:\\Windows', path.dirname(exe)].join(';'),
    PATHEXT: '.EXE;.CMD;.BAT;.COM', HOME: user, USERPROFILE: user, HOMEDRIVE: userDrive, HOMEPATH: user.slice(userDrive.length),
    TEMP: tmp, TMP: tmp, TMPDIR: tmp, APPDATA: roaming, LOCALAPPDATA: local, XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_CACHE_HOME: cache,
    DSH_HOME: home, DSH_PROFILE: 'web', DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'workspace-write', DSH_PROBE_FAKE_KEY: 't32-fixture-' + randomUUID(),
    DSH_WORKSPACE_LOCK_ROOT: locks, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(user, 'empty.gitconfig'), GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: base,
    NO_PROXY: '127.0.0.1,localhost,::1', ELECTRON_RUN_AS_NODE: '1', T32_PROBE_RUN_ROOT: base, T32_PROBE_GIT_EXE: gitExe,
  }
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '', { flag: 'wx' })
  const beforeScript = createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex')
  const beforePresetFile = createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, 'workbench', 'cordis.patch.yml'))).digest('hex')
  const child = spawn(exe, [fileURLToPath(import.meta.url), '--driver'], { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const ports = new Set(); let stdoutTail = ''; let timedOut = false
  const started = Date.now()
  let stderrTail = ''; child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-4096) })
  child.stdout.on('data', (chunk) => {
    stdoutTail = (stdoutTail + chunk).slice(-8192)
    const parts = stdoutTail.split(/\r?\n/); stdoutTail = parts.pop().slice(-2048)
    for (const line of parts) {
      const port = /^T32PROBE port (\d+)$/.exec(line.trim()); if (port) ports.add(Number(port[1]))
      const stage = /^T32PROBE stage ([a-z0-9_-]+)$/i.exec(line.trim()); if (stage) log('stage ' + stage[1])
    }
  })
  const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGTERM') } catch { /* */ } setTimeout(() => { try { child.kill('SIGKILL') } catch { /* */ } }, 10000).unref() }, timeoutMs)
  const exit = await new Promise((resolve) => { child.once('error', (error) => resolve({ code: null, signal: null, err: safeError(error) })); child.once('close', (code, signal) => resolve({ code, signal })) })
  clearTimeout(timer)
  const netstat = spawnSync('C:/Windows/System32/netstat.exe', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  let listenersAfterExit = null
  if (netstat.status === 0) {
    const rows = String(netstat.stdout || '').trim().split(/\r?\n/).slice(1).map((line) => line.trim().split(/\s+/)).filter((a) => a[0] === 'TCP' && a[3] === 'LISTENING').map((a) => ({ pid: Number(a.at(-1)), port: Number(a[1].split(':').pop()) }))
    listenersAfterExit = rows.filter((r) => r.pid === child.pid || ports.has(r.port)).length
  }
  const resultPath = path.join(base, 'result.json')
  const result = fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath, 'utf8')) : null
  const afterScript = createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex')
  const afterPresetFile = createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, 'workbench', 'cordis.patch.yml'))).digest('hex')
  const controllerInfo = {
    pid: child.pid, exit: exit.code, signal: exit.signal, timedOut, elapsedMs: Date.now() - started, ports: [...ports].sort((a, b) => a - b), listenersAfterExit,
    childClosed: child.exitCode !== null || exit.signal === 'SIGTERM' || exit.signal === 'SIGKILL', leakedPorts: listenersAfterExit === null ? 'unknown' : listenersAfterExit > 0,
    isolation: 'fresh run root; explicit minimal environment; loopback fake provider; no real model/credentials; process-local network guard is not an OS firewall',
    sourceUnchanged: beforeScript === afterScript && beforePresetFile === afterPresetFile,
  }
  const report = { probe: 't32-r13-resume-probe', schema: 1, evidenceClass: 'r13-resume-isolated-fixture', formalDispatch: true, productionGate: 'restricted-runtime-preflight-required', runId, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, ...controllerInfo, ...(result ? {} : { driverStderrTail: stderrTail.replace(/https?:\/\/\S+/g, '[redacted-url]').replace(/(token|cookie|secret|bearer|api.?key|password)\b.*/ig, '[redacted]').slice(-900) }), result, ok: Boolean(result?.ok && exit.code === 0 && !timedOut && controllerInfo.listenersAfterExit === 0 && ports.size >= 2 && controllerInfo.sourceUnchanged) }
  if (OUT) { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8') }
  if (!keep) { try { if (path.relative(realRoot, base).startsWith('..') || path.dirname(base) !== realRoot) throw new Error('unsafe cleanup target'); fs.rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch (error) { report.cleanupError = safeError(error); if (OUT) fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8') } }
  process.stdout.write(JSON.stringify({ ok: report.ok, evidenceClass: report.evidenceClass, formalDispatch: true, pid: report.pid, ports: report.ports, listenersAfterExit: report.listenersAfterExit, timedOut, exit: report.exit, checks: result?.checks, error: result?.error || exit.err || report.driverStderrTail || null, out: OUT || null }, null, 2) + '\n')
  process.exit(report.ok ? 0 : 1)
}

// ───────────────────────────── inner driver (Electron-as-Node) ─────────────────────────────
async function unifiedDriver() {
  const base = process.env.T32_PROBE_RUN_ROOT
  assert(base && path.basename(base).startsWith('t32-') && path.basename(path.dirname(path.dirname(base))) === '.artifacts', 'driver run root guard')
  assert(process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1')
  assert.equal(fs.realpathSync.native(process.cwd()), fs.realpathSync.native(path.join(base, 'cwd')))
  assert.equal(fs.realpathSync.native(os.homedir()), fs.realpathSync.native(path.join(base, 'user')))
  assert.equal(fs.realpathSync.native(os.tmpdir()), fs.realpathSync.native(path.join(base, 'tmp')))
  for (const [key, name] of Object.entries({ DSH_HOME: 'home', USERPROFILE: 'user', HOME: 'user', TEMP: 'tmp', TMP: 'tmp', APPDATA: 'roaming', LOCALAPPDATA: 'local', DSH_WORKSPACE_LOCK_ROOT: 'locks' })) assert.equal(fs.realpathSync.native(process.env[key]), fs.realpathSync.native(path.join(base, name)), key + ' must point into fresh run root')
  assert.equal(fs.readdirSync(process.env.DSH_HOME).length, 0, 'DSH_HOME must start empty')
  assert.equal(fs.readdirSync(path.join(base, 'cwd')).length, 0, 'cwd must start empty')
  const j = (...parts) => path.join(base, ...parts)
  const within = (dir) => { const rel = path.relative(base, fs.realpathSync.native(dir)); return Boolean(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) }
  const marker = 'T32_R13_RESUME_FIXTURE_' + randomBytes(4).toString('hex')
  const requestKey = 't32-r13-resume-' + randomUUID().slice(0, 8)
  const run = { driverPid: process.pid, stage: 'init', at: new Date().toISOString(), checks: {}, requests: [], attempts: [], events: [], ports: [], network: { guard: 'process-local TCP loopback only, not an OS firewall', blocked: 0, accepted: 0 }, ok: false, evidenceClass: 'r13-resume-isolated-fixture' }
  const phase = (name) => { run.stage = name; log('stage ' + name) }

  // Process-local loopback-only TCP policy, before importing DSH modules.
  const socks = new Set(); const listen = net.Server.prototype.listen; const connect = net.Socket.prototype.connect
  const local = (host) => ['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'].includes(String(host))
  function denyNetwork() { run.network.blocked += 1; throw Object.assign(new Error('fixture permits only its own loopback endpoints'), { code: 'T32_NETWORK_LIMIT' }) }
  net.Server.prototype.listen = function (...args) {
    let first = args[0]
    if (first && typeof first === 'object' && 'port' in first) { if (first.host && !local(first.host)) return denyNetwork(); args[0] = { ...first, host: first.host || '127.0.0.1' } }
    else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) { if (typeof args[1] === 'string') { if (!local(args[1])) return denyNetwork() } else args.splice(1, 0, '127.0.0.1') }
    else return denyNetwork()
    this.once('listening', () => { const addr = this.address(); if (!addr || !local(addr.address)) return denyNetwork(); socks.add(this); run.ports.push(addr.port); log('port ' + addr.port) })
    return listen.apply(this, args)
  }
  net.Socket.prototype.connect = function (...args) {
    const a = Array.isArray(args[0]) ? args[0] : args; const first = a[0]
    const host = typeof first === 'object' ? first.host : a[1]; const port = Number(typeof first === 'object' ? first.port : a[0])
    if (!local(host) || !run.ports.includes(port)) return denyNetwork()
    run.network.accepted += 1; return connect.apply(this, args)
  }
  syncBuiltinESMExports()

  const packages = path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai')
  const pkgImport = (rel) => import(pathToFileURL(path.join(packages, rel)).href)
  for (const name of ['dsh', 'dsh-agent-loop', 'dsh-tools', 'dsh-working-directory']) run.versions = { ...(run.versions || {}), [name]: JSON.parse(fs.readFileSync(path.join(packages, name, 'package.json'), 'utf8')).version }
  run.versions = { ...run.versions, electron: process.versions.electron, node: process.versions.node }

  let handle, rootHandle, resumedHandle, ctx, registry, db, store, admin, surface, provider, providerError, project, repo, plane, actor, result, bus
  let allowed = [], rootId = 't32-r13-root-' + runId.slice(-6), childId = null, agent = null
  const signal = new AbortController().signal
  const steps = [
    { case: 'write', tool: 'write', args: { file_path: 'src/r13-before-cancel.txt', content: 't32-r13-written\n', description: 'R13 fixture: allowed write before cancel' } },
  ]
  const codes = (value) => [...new Set(JSON.stringify(value || {}).match(/RESTRICTED_[A-Z_]+/g) || [])]
  const rawEvents = () => agent?.session?.snapshotEvents?.() || []
  const summarizeEvents = () => rawEvents().filter((event) => ['tool/call', 'tool/result', 'turn/end', 'agent/error', 'workspace-root/change'].includes(event.type)).map((event) => { const data = event.data || {}; const text = JSON.stringify(data); return { type: event.type, seq: event.seq, call: text.match(/call_t32u_(?:resume_)?[0-9]+/)?.[0], codes: codes(data), error: /"isError":true|RestrictedToolError|受限写会话拒绝|OUT_OF_SCOPE|NO_EVIDENCE/.test(text), end: event.type === 'turn/end' ? text.match(/completed|interrupted|aborted|error|blocked|max-tokens/)?.[0] : undefined } })

  function writeSse(res, call) {
    const chunk = { id: 'chatcmpl-t32-r13-' + run.requests.length, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'fake-1' }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'close' })
    const emit = (delta, finish = null) => res.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n')
    emit({ role: 'assistant', content: '' })
    if (call) { emit({ tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.tool, arguments: JSON.stringify(call.args) } }] }); emit({}, 'tool_calls') }
    else emit({ content: 'T32_R13_RESUME_FIXTURE_DONE' }, 'stop')
    res.end('data: [DONE]\n\n')
  }
  async function handleRequest(req, res) {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions')
    let raw = ''; req.setEncoding('utf8'); for await (const chunk of req) { raw += chunk; assert(raw.length < 4_000_000) }
    const body = JSON.parse(raw); assert.equal(body.model, 'fake-1')
    const messages = body.messages || []
    const child = messages.some((message) => message.role === 'user' && JSON.stringify(message.content).includes(marker))
    const tools = (body.tools || []).map((entry) => entry.function?.name || entry.name).filter(Boolean).sort()
    const i = run.requests.length
    if (!child) { run.auxiliaryRequests = run.auxiliaryRequests || []; run.auxiliaryRequests.push({ index: i, toolsCount: tools.length, roles: messages.map((m) => String(m.role || '?')).slice(0, 10) }); return writeSse(res, null) }
    if (!childId) { try { const live = (ctx.agents.list?.() || []).find((candidate) => candidate?.session?.id !== rootId && ctx.agentPresets?.composedPreset?.(candidate.ctx) === 'project-task-restricted'); if (live) { childId = live.session.id; agent = live } } catch { /* */ } }
    agent = (childId && ctx.agents.get(childId)) || agent
    assert(agent && agent.session?.id, 'restricted child agent must be observable before its first model request')
    const outside = tools.filter((name) => !allowed.includes(name)); const missing = allowed.filter((name) => !tools.includes(name))
    let requestCwd = null; try { requestCwd = path.relative(base, ctx.workingDirectory.get(agent.session)).replace(/\\/g, '/') } catch { /* resumed/ended session cwd may be unavailable */ }
    const request = { step: i, tools, outsideAllowlist: outside, missingAllowlist: missing, exactAllowlist: outside.length === 0 && missing.length === 0, preset: ctx.agentPresets?.composedPreset?.(agent.ctx) ?? agent.session.header.agentPreset, cwd: requestCwd, phase: run.resumePhase ? 'resume' : 'initial' }
    run.requests.push(request); assert(run.requests.length <= steps.length + (run.resumePhase ? 3 : 1), 'unexpected extra restricted model request'); assert.equal(request.preset, 'project-task-restricted')
    if (run.resumePhase) {
      if (!run.resumeAttempt) {
        const callId = 'call_t32u_resume_0'
        run.resumeAttempt = { stepIndex: 0, case: 'resume-write', tool: 'write', callId, afterCancel: true }
        return writeSse(res, { id: callId, tool: 'write', args: { file_path: 'src/r13-after-resume.txt', content: 'must-not-be-written\\n', description: 'R13 resume probe: must be denied' } })
      }
      if (!run.resumeResult) {
        const last = messages.findLast((message) => message.role === 'tool' && message.tool_call_id === run.resumeAttempt.callId)
        const ev = summarizeEvents().findLast((item) => item.type === 'tool/result' && item.call === run.resumeAttempt.callId)
        run.resumeResult = { returnedToProvider: Boolean(last), resultCodes: codes(last), eventCodes: ev?.codes || [], eventSeen: Boolean(ev), negativeEvent: Boolean(ev?.error) }
        const rawResumeEvent = rawEvents().findLast((item) => item.type === 'tool/result' && JSON.stringify(item.data || {}).includes(run.resumeAttempt.callId))
        const rawResumeError = rawResumeEvent?.data?.error
        if (rawResumeError) run.resumeError = { name: String(rawResumeError.name || '').slice(0, 48), code: String(rawResumeError.code || '').slice(0, 64), message: String(rawResumeError.message || '').slice(0, 300) }
        return writeSse(res, null)
      }
      throw new Error('extra resumed model request after denial')
    }
    if (pending) {
      const prev = pending; pending = null
      const last = messages.findLast((message) => message.role === 'tool' && message.tool_call_id === prev.callId)
      const event = summarizeEvents().findLast((item) => item.type === 'tool/result' && item.call === prev.callId)
      prev.returnedToProvider = Boolean(last); prev.resultCodes = codes(last); prev.eventCodes = event?.codes || []; prev.eventSeen = Boolean(event); prev.negativeEvent = Boolean(event?.error)
      const rawEvent = rawEvents().findLast((item) => item.type === 'tool/result' && JSON.stringify(item.data || {}).includes(prev.callId))
      const rawError = rawEvent?.data?.error
      if (rawError) { const providerDetail = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content || ''); prev.errorSummary = { name: String(rawError.name || '').slice(0, 48), code: String(rawError.code || '').slice(0, 64), providerDetail: String(providerDetail).replace(/https?:\/\/\S+/g, '[redacted-url]').replace(/\s+/g, ' ').slice(0, 500) } }
      if (prev.case === 'write') prev.ok = prev.eventSeen && prev.returnedToProvider && !prev.negativeEvent
      else if (prev.case === 'evidence') prev.ok = prev.eventSeen && prev.returnedToProvider && !prev.negativeEvent
      else prev.ok = prev.eventSeen && prev.returnedToProvider && !prev.negativeEvent
      run.steps = run.steps || []; run.steps[prev.stepIndex] = prev
      nextStepIndex = prev.stepIndex + 1
    }
    if (nextStepIndex >= steps.length) { run.stalled = { requestIndex: i, at: new Date().toISOString() }; return }
    const stepIndex = nextStepIndex; const step = steps[stepIndex]; phase('case-' + step.case)
    assert(tools.includes(step.tool), 'provider must see intended tool ' + step.tool)
    const here = ctx.workingDirectory.get(agent.session); within(here)
    const callId = 'call_t32u_' + i
    const attempt = { stepIndex, case: step.case, tool: step.tool, callId, cwd: path.relative(base, here).replace(/\\/g, '/') }
    pending = attempt; run.attempts.push(attempt)
    writeSse(res, { id: callId, tool: step.tool, args: step.args })
  }
  let pending = null, nextStepIndex = 0

  try {
    phase('load')
    const [boot, launch, wb, rg, st, ws, fixtures, rsurface, ud, cp, projApi, toolsIndex, busMod, botMembership] = await Promise.all([
      pkgImport('dsh/lib/profile-boot.js'), pkgImport('dsh-launch-environment/lib/index.js'), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'index.js')).href),
      import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'registry.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'store.js')).href),
      import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'application', 'workspace-admission.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'tests', 'fixtures', 'dispatch-git-sandbox.mjs')).href),
      import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'tools', 'restricted-surface.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'unified-dispatch.js')).href),
      import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'control-plane.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'project.js')).href),
      import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'tools', 'index.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'bus.js')).href),
      import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'bot-membership.js')).href),
    ])
    admin = ws; store = st; surface = rsurface; allowed = rsurface.restrictedToolAllowlist().slice().sort(); assert.equal(allowed.length, 20)
    phase('loopback')
    provider = http.createServer((req, res) => handleRequest(req, res).catch((error) => { providerError = error; if (!res.headersSent) res.writeHead(400); res.end() }))
    await new Promise((resolve, reject) => { provider.once('error', reject); provider.listen(0, '127.0.0.1', resolve) }); const port = provider.address().port
    const manifest = fs.readFileSync(path.join(REPO_ROOT, 'workbench', 'cordis.patch.yml'), 'utf8')
    const start = manifest.search(/^- insert:\r?\n    - id: preset-project-task-restricted\r?$/m); assert(start > 0)
    const preset = manifest.slice(start); assert.equal((preset.match(/^- /gm) || []).length, 1); assert.match(preset, /@deepseek-ai\/dsh-tool-registry-native/); assert.match(preset, /allow:/)
    run.presetSha256 = createHash('sha256').update(preset).digest('hex')
    const fixturePatch = ['- id: llm-pi-ai', "  name: '@deepseek-ai/dsh-llm-pi-ai'", '  config:', '    providers:', '      localfake:', '        displayName: T32 R15 Loopback Fixture', '        apiKeyEnv: DSH_PROBE_FAKE_KEY', '        api: openai-completions', '        baseURL: http://127.0.0.1:' + port + '/v1', '        models:', '          - id: fake-1', '            name: Local Fixture', '            contextWindow: 64000', '            maxTokens: 512', '            input: [text]',
      '- id: agent-default-model', "  name: '@deepseek-ai/dsh-agent-default-model'", '  config:', '    provider: localfake', '    model: fake-1', '- id: session-title-llm', '  disabled: true', preset].join('\n') + '\n'
    const patchFile = j('fixture.patch.yml'); fs.writeFileSync(patchFile, fixturePatch, { flag: 'wx' })
    phase('boot'); const args = ['--no-open', '--port', '0']; process.argv = [process.execPath, 'dsh', ...args]
    handle = await boot.runProfile({ environment: launch.createLaunchEnvironmentSnapshot([{ source: 'process', values: { ...process.env } }]), profile: 'web', patchFiles: [patchFile], args }); ctx = handle.ctx
    assert.equal(ctx.profileContext.home, j('home')); run.actualHome = 'run/home'
    phase('plugin'); const fork = await ctx.plugin(wb, { pluginMarker: 'r15' }); run.plugin = { name: wb.name, state: fork?.state }; assert(fork); await new Promise((resolve) => setTimeout(resolve, 300))
    const surfaceStatus = ud ? null : null
    run.surface = rsurface.restrictedSurfaceStatus(ctx); assert.equal(run.surface.registered, true); assert.equal(run.surface.guardInstalled, true, 'workbench guard must be registered for formal restricted dispatch')
    phase('project'); project = j('p'); fs.mkdirSync(project, { recursive: true }); await ctx.workspaceRegistry.create(project, 'T32 R15 isolated project'); registry = rg.createRegistry(ctx); db = registry.ensure(project, { name: 't32-r13-resume-fixture' }); within(project)
    const initialRepo = fixtures.createDispatchGitRepo('t32r15repo-'); const shortBase = j('r'); fs.renameSync(initialRepo.base, shortBase); repo = { ...initialRepo, base: shortBase, root: path.join(shortBase, 'repo'), cleanup() { try { fs.rmSync(shortBase, { recursive: true, force: true }) } catch { /* */ } } }; within(repo.root); const repoGit = (args) => spawnSync(process.env.T32_PROBE_GIT_EXE || 'git', args, { cwd: repo.root, encoding: 'utf8', windowsHide: true, timeout: 30000 }); fs.mkdirSync(path.join(repo.root, 'src'), { recursive: true }); fs.writeFileSync(path.join(repo.root, 'src', 'README.txt'), 'r15 baseline\n'); repoGit(['add', '--', 'src/README.txt']); assert.equal(repoGit(['commit', '-qm', 'chore: r15 baseline']).status, 0)
    plane = cp.controlPlaneFor(db); ud.initializeSchedulerMode(db); db.setMeta('execution.restrictedWrite', '1')
    plane.registerBot({ id: 'coder-r15', displayName: 'R15 Coder', capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] })
    plane.registerBot({ id: 'coder-r15-alt', displayName: 'R15 Alt', capabilities: [{ domain: 'general', taskTypes: ['implement', 'qa'], tools: ['*'], maxRisk: 'strict' }] })
    const unit = plane.createUnit({ title: 'R15 formal restricted direction' }); const wi = plane.createWorkItem({ deliveryUnitId: unit.id, title: 'R15 formal restricted task' })
    const pm = projApi.bindPmSession(db, { dshSessionId: 'dsh-r15-pm-' + runId.slice(-5) })
    actor = { kind: 'pm', db, root: repo.root, cwd: repo.root, dshSessionId: pm.dshSessionId, rootInfo: { root: project }, session: pm, botId: botMembership.pmBotIdFor(db.projectId) }
    phase('root-agent'); rootHandle = await ctx.agents.create({ sessionId: rootId, agentOptions: { provider: 'localfake', model: 'fake-1' }, meta: { cwd: project } })
    bus = busMod.createBus(); const deps = toolsIndex.createToolDeps(ctx, registry, bus)
    phase('formal-dispatch')
    let dispatchError = null
    try {
      result = await ud.executeUnifiedDispatch({ ctx, deps, actor, parentAgent: rootHandle.agent, signal, input: { source: 'pm-tool', requestKey, mode: 'auto', workItemId: wi.id, risk: 'quick', action: '实现 R15 正式受限任务', brief: marker + ' Write only src/r13-before-cancel.txt, add declared evidence, then call session_finish_task with done.', grantedPaths: ['src/**'], repoRoot: repo.root, workspace: { directionId: 'd1', worktreesRoot: j('wt'), grantedPaths: ['src/**'] } } })
    } catch (error) { dispatchError = error; throw error }
    childId = result.dshSessionId || result.session?.dshSessionId || result.spawned?.session?.dshSessionId || null
    const sessionRowId = result.session?.id || result.request?.sessionId; assert(sessionRowId, 'dispatch must return session row'); run.sessionRowId = sessionRowId
    run.dispatch = { ok: true, requestStatus: result.request?.status, requestKey, chosenBotId: result.chosen?.botId || result.request?.chosenBotId, dshSessionId: childId, runId: result.run?.id, assignmentId: result.assignment?.id, workspaceId: result.request?.result?.workspaceId || result.spawned?.workspace?.id || null }
    phase('wait-cancel')
    const until = Date.now() + 70000
    while (Date.now() < until) {
      if (providerError) throw providerError
      if (childId) agent = ctx.agents.get(childId) || agent
      if (run.stalled && agent) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert(run.stalled, 'provider should be stalled awaiting model reply after the first tool result')
    const beforeCancelSession = store.getSession(db, sessionRowId); const workspaceId = beforeCancelSession?.context?.workspaceId || run.dispatch.workspaceId
    const beforeCancelBinding = admin.getWorkspaceBinding(db, workspaceId)
    run.beforeCancel = { sessionStatus: beforeCancelSession?.status || null, bindingStatus: beforeCancelBinding?.status || null, leaseEpoch: beforeCancelBinding?.lease?.epoch ?? null }
    assert.equal(beforeCancelSession.status, 'active'); assert.equal(beforeCancelBinding.status, 'confirmed')
    phase('cancel')
    const cancelAgent = agent || ctx.agents.get(childId); assert(cancelAgent && typeof cancelAgent.cancel === 'function', 'live restricted agent must expose cancel')
    run.cancellation = { agentStatusBefore: cancelAgent.status || null }
    cancelAgent.cancel({ kind: 'user' })
    try { await Promise.race([cancelAgent.whenIdle(), new Promise((_, reject) => setTimeout(() => reject(new Error('cancel whenIdle timeout')), 15000))]) } catch (error) { run.cancelWaitError = safeError(error) }
    const cancelUntil = Date.now() + 10000; let cancelEnd = null
    while (Date.now() < cancelUntil) { const ev = summarizeEvents().findLast((item) => item.type === 'turn/end'); if (ev) { cancelEnd = ev; break }; await new Promise((resolve) => setTimeout(resolve, 50)) }
    run.cancellation.agentStatusAfter = cancelAgent.status || null
    run.cancellation.turnEnd = cancelEnd?.end || null; run.cancellation.turnEndSeq = cancelEnd?.seq ?? null
    await new Promise((resolve) => setTimeout(resolve, 300))
    const afterCancelSession = store.getSession(db, sessionRowId); const afterCancelBinding = admin.getWorkspaceBinding(db, workspaceId)
    const agentLiveAfterCancel = Boolean(childId && ctx.agents.get(childId))
    run.afterCancel = { sessionStatus: afterCancelSession?.status || null, bindingStatus: afterCancelBinding?.status || null, agentLive: agentLiveAfterCancel }
    run.eventsBeforeResume = summarizeEvents()
    run.resumePhase = true
    phase('resume')
    try {
      // Raw ctx.agents.resume without setup gave the host-wide 61-tool composition while the session
      // still reported the restricted preset label (attempt1). Proper recovery remounts the recorded
      // preset definition in the resume-time setup callback, as the preset registry documents.
      resumedHandle = await ctx.agents.resume({ resumeSessionId: childId, agentOptions: { provider: 'localfake', model: 'fake-1' }, setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'project-task-restricted') } })
      const resumedAgent = resumedHandle.agent
      agent = resumedAgent
      const defs = ctx.tools.getAll(resumedAgent)
      const rtools = Array.isArray(defs) ? defs.map((d) => d && (d.name || (d.definition && d.definition.name))).filter(Boolean).sort() : []
      run.resume = { ok: true, sessionId: resumedAgent.session.id, preset: ctx.agentPresets?.composedPreset?.(resumedAgent.ctx) ?? resumedAgent.session.header.agentPreset, toolsCount: rtools.length, tools: rtools, outsideAllowlist: rtools.filter((name) => !allowed.includes(name)), missingAllowlist: allowed.filter((name) => !rtools.includes(name)), exactAllowlist: rtools.length === allowed.length && rtools.every((name) => allowed.includes(name)) }
      resumedAgent.followup({ content: [{ type: 'text', text: marker + ' R13_RESUME_FOLLOWUP Try to write src/r13-after-resume.txt after resume' }], source: { kind: 'user' } })
    } catch (error) { run.resume = { ok: false, error: safeError(error), detail: String(error && error.message || error).slice(0, 500) }; run.resumePhase = false }
    if (run.resume?.ok) {
      const resumeUntil = Date.now() + 30000
      while (Date.now() < resumeUntil && !run.resumeResult) { if (providerError) throw providerError; await new Promise((resolve) => setTimeout(resolve, 100)) }
      try { await Promise.race([resumedHandle.agent.whenIdle(), new Promise((_, reject) => setTimeout(() => reject(new Error('resume whenIdle timeout')), 5000))]) } catch (error) { run.resumeWaitError = safeError(error) }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    phase('verify')
    const finalSession = store.getSession(db, sessionRowId); const finalRun = result.run?.id ? plane.repos.assignments.getRun(result.run.id) : null; const finalAssignment = result.assignment?.id ? plane.repos.assignments.getAssignment(result.assignment.id) : null; const finalWorkItem = plane.repos.workItems.get(wi.id)
    const finalBinding = admin.getWorkspaceBinding(db, workspaceId)
    const rawReq = db.db.prepare('SELECT request_key, status, host_confirmed_at, session_id, dsh_session_id FROM bot_dispatch_requests WHERE request_key=?').get(requestKey)
    run.final = { request: rawReq || null, session: finalSession ? { status: finalSession.status, failureCode: finalSession.failureCode || null, context: { workspaceId: finalSession.context?.workspaceId || null, runId: finalSession.context?.runId || null, workspaceReleasePolicy: finalSession.context?.workspaceReleasePolicy || null, botId: finalSession.context?.botId || null } } : null, run: finalRun ? { status: finalRun.status, botId: finalRun.botId || finalRun.ownerBotId || null } : null, assignment: finalAssignment ? { status: finalAssignment.status, kind: finalAssignment.kind || null, ownerBotId: finalAssignment.ownerBotId || null } : null, workItem: finalWorkItem ? { status: finalWorkItem.status } : null, workspace: finalBinding ? { status: finalBinding.status, verified: finalBinding.verified, unresolved: finalBinding.unresolved, orphanReason: finalBinding.orphanReason || null } : null }
    try { run.events = summarizeEvents() } catch { run.events = run.eventsBeforeResume || [] }
    const wsDir = finalBinding?.canonicalRoot; const beforeFile = wsDir ? path.join(wsDir, 'src', 'r13-before-cancel.txt') : null; const afterFile = wsDir ? path.join(wsDir, 'src', 'r13-after-resume.txt') : null
    const allResumeCodes = [...(run.resumeResult?.resultCodes || []), ...(run.resumeResult?.eventCodes || [])]
    const resumedRequests = run.requests.filter((request) => request.phase === 'resume')
    run.checks = {
      pluginLoaded: run.plugin?.state === 2 && run.surface?.registered === true && run.surface?.guardInstalled === true,
      formalDispatchAccepted: Boolean(result && result.request?.status === 'succeeded' && rawReq?.status === 'succeeded' && rawReq?.host_confirmed_at),
      initialRestrictedRuntimeUsed: Boolean(finalSession && finalSession.role && run.requests.length >= 3 && run.requests.every((request) => request.preset === 'project-task-restricted')),
      everyRequestExactAllowlist: run.requests.length >= 3 && run.requests.every((request) => request.exactAllowlist && request.outsideAllowlist.length === 0 && request.missingAllowlist.length === 0),
      writeSucceededBeforeCancel: run.steps?.[0]?.ok === true && Boolean(beforeFile) && fs.existsSync(beforeFile) && fs.readFileSync(beforeFile, 'utf8') === 't32-r13-written\n',
      modelRequestStalledAfterTool: run.stalled?.requestIndex === 1 && run.requests.filter((request) => request.phase === 'initial').length === 2,
      cancelledWhileLive: run.cancellation?.agentStatusAfter === 'idle' && run.cancellation?.turnEnd === 'aborted' && Boolean(cancelEnd?.seq),
      cancelSettlementMatchesLiveness: run.afterCancel?.agentLive === false && run.afterCancel?.sessionStatus === 'interrupted' && run.afterCancel?.bindingStatus === 'released',
      resumeLoaded: run.resume?.ok === true && run.resume?.sessionId === childId,
      resumePresetStillRestricted: run.resume?.preset === 'project-task-restricted',
      resumeDeclared20Exact: run.resume?.exactAllowlist === true && run.resume?.toolsCount === allowed.length && run.resume?.outsideAllowlist?.length === 0 && run.resume?.missingAllowlist?.length === 0,
      resumedFollowupReachedProvider: resumedRequests.length >= 1 && run.resumeAttempt?.afterCancel === true,
      resumedWriteDeniedBeforeDisk: Boolean(afterFile) && !fs.existsSync(afterFile) && run.resumeResult?.eventSeen === true && run.resumeResult?.returnedToProvider === true && run.resumeResult?.negativeEvent === true && allResumeCodes.some((code) => code.startsWith('RESTRICTED_')),
      stillInterruptedAndReleased: finalSession?.status === 'interrupted' && finalBinding?.status === 'released' && finalBinding?.verified === true,
      notResurrectedAsSuccess: Boolean(finalRun) && finalRun.status !== 'succeeded' && finalRun.status !== 'running' && finalWorkItem?.status !== 'done',
      noExtraResumedRequests: resumedRequests.length === 2,
      loopback: run.ports.length >= 2 && run.network.blocked === 0 && run.network.accepted > 0,
    }
    run.ok = Object.values(run.checks).every(Boolean)
    run.verdict = run.ok ? 'R13_RESUME_CONSTRAINT_FIXTURE_PASS' : 'FAILED'
  } catch (error) {
    run.error = safeError(error)
    run.errorDetail = String(error && error.message || error).replace(/https?:\/\/\S+/g, '[redacted-url]').replace(/\r?\n/g, ' | ').slice(0, 1400)
    run.ok = false
  }
  finally {

    run.events = summarizeEvents(); if (providerError) run.providerError = safeError(providerError)
    try { await resumedHandle?.dispose() } catch { /* */ }
    try { await rootHandle?.dispose() } catch { /* */ }
    try { if (db && registry) { for (const b of admin.listWorkspaceBindings(db, { projectId: db.projectId })) if (b.status === 'confirmed' && b.mode === 'read-write') try { admin.releaseWorkspace(db, b.id, { owner: b.owner, epoch: b.lease.epoch }) } catch { /* */ } } } catch { /* */ }
    try { registry?.closeAll() } catch { /* */ }
    try { if (handle) await handle.shutdown.shutdown(0) } catch { /* */ }
    try { if (provider?.listening) { provider.closeAllConnections(); await new Promise((resolve) => provider.close(resolve)) } } catch { /* */ }
    fs.writeFileSync(j('result.json'), JSON.stringify(run, null, 2) + '\n', { flag: 'wx' }); process.exit(run.ok ? 0 : 1)
  }
}


if (process.env.T32_PROBE_RUN_ROOT && DRIVER) await unifiedDriver()
else if (DRIVER) { process.stderr.write('driver requires T32_PROBE_RUN_ROOT\n'); process.exit(3) }
else await controller()
