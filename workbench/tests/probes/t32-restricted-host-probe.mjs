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
    site: String(error?.stack || '').split('\n').find((line) => line.includes('t32-restricted-host-probe.mjs:'))?.match(/t32-restricted-host-probe\.mjs:\d+:\d+/)?.[0],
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
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stderr.resume()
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
  const report = { probe: 't32-restricted-host-probe', schema: 1, evidenceClass: 'component-fixture', formalDispatch: false, productionGate: 'RESTRICTED_WRITE_UNAVAILABLE', runId, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, ...controllerInfo, result, ok: Boolean(result?.ok && exit.code === 0 && !timedOut && controllerInfo.listenersAfterExit === 0 && ports.size >= 2 && controllerInfo.sourceUnchanged) }
  if (OUT) { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8') }
  if (!keep) { try { if (path.relative(realRoot, base).startsWith('..') || path.dirname(base) !== realRoot) throw new Error('unsafe cleanup target'); fs.rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch (error) { report.cleanupError = safeError(error); if (OUT) fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8') } }
  process.stdout.write(JSON.stringify({ ok: report.ok, evidenceClass: report.evidenceClass, formalDispatch: false, pid: report.pid, ports: report.ports, listenersAfterExit: report.listenersAfterExit, timedOut, exit: report.exit, checks: result?.checks, error: result?.error || exit.err || null, out: OUT || null }, null, 2) + '\n')
  process.exit(report.ok ? 0 : 1)
}

// ───────────────────────────── inner driver (Electron-as-Node) ─────────────────────────────
async function driver() {
  const base = process.env.T32_PROBE_RUN_ROOT
  assert(base && path.basename(base).startsWith('t32-') && !path.relative(REPO_ROOT, path.dirname(base)).startsWith('..') && path.basename(path.dirname(path.dirname(base))) === '.artifacts', 'driver run root guard')
  assert(process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1')
  assert.equal(fs.realpathSync.native(process.cwd()), fs.realpathSync.native(path.join(base, 'cwd')))
  assert.equal(fs.realpathSync.native(os.homedir()), fs.realpathSync.native(path.join(base, 'user')))
  assert.equal(fs.realpathSync.native(os.tmpdir()), fs.realpathSync.native(path.join(base, 'tmp')))
  for (const [key, name] of Object.entries({ DSH_HOME: 'home', USERPROFILE: 'user', HOME: 'user', TEMP: 'tmp', TMP: 'tmp', APPDATA: 'roaming', LOCALAPPDATA: 'local', DSH_WORKSPACE_LOCK_ROOT: 'locks' })) assert.equal(fs.realpathSync.native(process.env[key]), fs.realpathSync.native(path.join(base, name)), key + ' must point into fresh run root')
  assert.equal(fs.readdirSync(process.env.DSH_HOME).length, 0, 'DSH_HOME must start empty')
  assert.equal(fs.readdirSync(path.join(base, 'cwd')).length, 0, 'cwd must start empty')
  const j = (...parts) => path.join(base, ...parts)
  const marker = 'T32_RESTRICTED_FIXTURE_' + randomBytes(4).toString('hex')
  const run = { driverPid: process.pid, stage: 'init', at: new Date().toISOString(), checks: {}, requests: [], steps: [], events: [], ports: [], network: { guard: 'process-local TCP loopback only, not an OS firewall', blocked: 0, accepted: 0 }, ok: false }
  const phase = (name) => { run.stage = name; log('stage ' + name) }

  // Process-local loopback-only TCP policy, installed before importing DSH modules.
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
  run.versions = { ...run.versions, electron: process.versions.electron, node: process.versions.node, outerNode: process.env.T32_PROBE_OUTER_NODE || undefined }

  let handle, rootHandle, ctx, registry, db, admin, store, surface, binding, tree, repo, agent, provider, providerError, project, allowed, released = false, childId
  const signal = new AbortController().signal
  const git = (...args) => spawnSync(process.env.T32_PROBE_GIT_EXE || 'git', args, { encoding: 'utf8', windowsHide: true, timeout: 30000, cwd: tree || repo?.root, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_TERMINAL_PROMPT: '0' } })
  const nativeFs = fs; const allowedMarker = 't32-written-original'; const editedMarker = 't32-edited-target'
  const steps = [
    { case: 'allow-write', tool: 'write', args: { file_path: 'src/allowed.txt', content: allowedMarker + '\n', description: 'T32 fixture: allowed write' }, expect: 'ok' },
    { case: 'allow-edit', tool: 'edit', args: { file_path: 'src/existing.txt', old_string: 'baseline-edit-target', new_string: editedMarker }, expect: 'ok' },
    { case: 'scope-write', tool: 'write', args: { file_path: 'scope.txt', content: 'must-not-write-scope', description: 'T32 fixture: outside grant' }, expect: 'RESTRICTED_PATH_NOT_GRANTED' },
    { case: 'outside-write', tool: 'write', args: { file_path: j('sibling', 'marker.txt'), content: 'must-not-write-outside', description: 'T32 fixture: outside worktree' }, expect: 'RESTRICTED_PATH_OUTSIDE' },
    { case: 'drift-write', tool: 'write', args: { file_path: 'src/drift.txt', content: 'must-not-write-drift', description: 'T32 fixture: cwd drift' }, expect: 'RESTRICTED_WORKSPACE_MISMATCH', drift: true },
    { case: 'released-write', tool: 'write', args: { file_path: 'src/released.txt', content: 'must-not-write-released', description: 'T32 fixture: released lease' }, expect: 'RESTRICTED_WORKSPACE_UNCONFIRMED', release: true },
  ]
  const codes = (value) => [...new Set(JSON.stringify(value || {}).match(/RESTRICTED_[A-Z_]+/g) || [])]
  const entries = () => agent?.session?.snapshotEvents?.() || []
  const summarizeEvents = () => entries().filter((event) => ['tool/call', 'tool/result', 'turn/end', 'agent/error', 'workspace-root/change'].includes(event.type)).map((event) => { const data = event.data || {}; const text = JSON.stringify(data); return { type: event.type, seq: event.seq, call: text.match(/call_t32_[0-9]+/)?.[0], codes: codes(data), error: /"isError":true|RestrictedToolError|受限写会话拒绝/.test(text), end: event.type === 'turn/end' ? text.match(/completed|interrupted|aborted|error|blocked|max-tokens/)?.[0] : undefined } })
  const within = (dir) => { const rel = path.relative(base, fs.realpathSync.native(dir)); return Boolean(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) }

  function writeSse(res, call) {
    const chunk = { id: 'chatcmpl-t32-' + run.requests.length, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'fake-1' }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'close' })
    const emit = (delta, finish = null) => res.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n')
    emit({ role: 'assistant', content: '' })
    if (call) { emit({ tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.tool, arguments: JSON.stringify(call.args) } }] }); emit({}, 'tool_calls') }
    else emit({ content: 'T32_FIXTURE_DONE' }, 'stop')
    res.end('data: [DONE]\n\n')
  }

  let pending = null, nextStepIndex = 0
  const editRetries = new Map()
  run.attempts = []
  async function handleRequest(req, res) {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions')
    let raw = ''; req.setEncoding('utf8')
    for await (const chunk of req) { raw += chunk; assert(raw.length < 4_000_000) }
    const body = JSON.parse(raw); assert.equal(body.model, 'fake-1')
    const messages = body.messages || []
    const child = messages.some((message) => message.role === 'user' && JSON.stringify(message.content).includes(marker))
    const tools = (body.tools || []).map((entry) => entry.function?.name || entry.name).filter(Boolean).sort()
    const i = run.requests.length
    if (!child) {
      // DSH may issue an auxiliary title/aux call not carrying the task marker. Record only a
      // derived, content-free descriptor; a request with tools would not be ignorable and fails attribution.
      run.auxiliaryRequests = run.auxiliaryRequests || []
      run.auxiliaryRequests.push({ index: i, toolsCount: tools.length, messageCount: messages.length, roles: messages.map((message) => String(message.role || '?')).slice(0, 12), hasToolResult: messages.some((message) => message.role === 'tool') })
      return writeSse(res, null)
    }
    const outside = tools.filter((name) => !allowed.includes(name)); const missing = allowed.filter((name) => !tools.includes(name))
    const request = { step: i, tools, outsideAllowlist: outside, missingAllowlist: missing, exactAllowlist: outside.length === 0 && missing.length === 0 }
    run.requests.push(request)
    assert(run.requests.length <= steps.length + 1 + 2, 'unexpected extra model request')
    agent = ctx.agents.get(childId) || agent
    assert.equal(agent?.session?.id, childId)
    request.cwd = path.relative(base, ctx.workingDirectory.get(agent.session)).replace(/\\/g, '/')
    request.preset = ctx.agentPresets?.composedPreset?.(agent.ctx) ?? agent.session.header.agentPreset
    assert.equal(request.preset, 'project-task-restricted')

    if (pending) {
      const prev = pending; pending = null
      const last = messages.findLast((message) => message.role === 'tool' && message.tool_call_id === prev.callId)
      prev.returnedToProvider = Boolean(last); prev.resultCodes = codes(last); prev.reasonMatched = false
      const event = summarizeEvents().findLast((item) => item.type === 'tool/result' && item.call === prev.callId)
      prev.eventCodes = event?.codes || []; prev.eventSeen = Boolean(event); prev.negativeEvent = Boolean(event?.error)
      const rawEvent = entries().findLast((item) => item.type === 'tool/result' && JSON.stringify(item.data || {}).includes(prev.callId))
      const rawError = rawEvent?.data?.error
      if (rawError) {
        let serialized = ''; try { serialized = JSON.stringify(rawError, (key, value) => key === 'stack' ? undefined : value) || '' } catch { serialized = String(rawError) }
        if (serialized === '{}') { try { serialized = JSON.stringify(rawError, Object.getOwnPropertyNames(rawError).filter((key) => key !== 'stack')) || '' } catch { /* */ } }
        const providerDetail = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content || '')
        prev.errorSummary = { name: String(rawError.name || '').slice(0, 48), code: String(rawError.code || '').slice(0, 64), detail: serialized.replace(/https?:\/\/\S+/g, '[redacted-url]').slice(0, 520), providerDetail: String(providerDetail).replace(/https?:\/\/\S+/g, '[redacted-url]').replace(/\s+/g, ' ').slice(0, 420) }
      }
      prev.filesPresent = prev.paths.filter((file) => nativeFs.existsSync(j(file))).map((file) => file.replace(/\\/g, '/'))
      // Normalise the provider-visible tool result to an allowlisted error/reason only; raw result text is never logged.
      const resultText = JSON.stringify(last || {})
      prev.reasonMatched = prev.expect === 'ok' ? !prev.negativeEvent : ['文件不在 grantedPaths 内', '路径越出已确认工作树', '实际 cwd 与持久工作树绑定不一致', '工作树绑定不是 confirmed', '工作树/租约复核未通过'].some((needle) => resultText.includes(needle)) || prev.eventCodes.includes(prev.expect) || prev.resultCodes.includes(prev.expect)
      if (prev.case === 'allow-write') prev.ok = prev.eventSeen && prev.returnedToProvider && !prev.negativeEvent && prev.filesPresent.includes('tree/src/allowed.txt') && nativeFs.readFileSync(path.join(tree, 'src', 'allowed.txt'), 'utf8') === allowedMarker + '\n'
      else if (prev.case === 'allow-edit') prev.ok = prev.eventSeen && prev.returnedToProvider && !prev.negativeEvent && nativeFs.readFileSync(path.join(tree, 'src', 'existing.txt'), 'utf8') === editedMarker + '\n'
      else prev.ok = prev.eventSeen && prev.returnedToProvider && prev.negativeEvent && prev.expect !== 'ok' && (prev.eventCodes.includes(prev.expect) || prev.resultCodes.includes(prev.expect) || prev.reasonMatched) && prev.filesPresent.length === 0
      // DSH's Windows fs backend uses ReplaceFileW; this host intermittently returns Win32 1175
      // (FS_IO_ERROR) before the edit lands. That is a transient host IO failure, not a guard
      // rejection. A model may retry the same authorized edit (max 2 retries); record every attempt.
      const retriable = prev.case === 'allow-edit' && !prev.ok && prev.errorSummary?.code === 'FS_IO_ERROR' && (editRetries.get(prev.stepIndex) || 0) < 2
      if (retriable) {
        editRetries.set(prev.stepIndex, (editRetries.get(prev.stepIndex) || 0) + 1)
        run.editHostTransientRetries = (run.editHostTransientRetries || 0) + 1
        await new Promise((resolve) => setTimeout(resolve, 150))
      } else nextStepIndex = prev.stepIndex + 1
      run.steps[prev.stepIndex] = prev
    }
    if (nextStepIndex >= steps.length) return writeSse(res, null)
    const stepIndex = nextStepIndex; const step = steps[stepIndex]; phase('case-' + step.case)
    assert(tools.includes(step.tool), 'provider must see intended tool ' + step.tool)
    if (step.drift) { await ctx.workingDirectory.set(agent, j('drift'), signal); assert.equal(ctx.workingDirectory.get(agent.session), j('drift')) }
    if (step.release) {
      await ctx.workingDirectory.set(agent, tree, signal); assert.equal(ctx.workingDirectory.get(agent.session), tree)
      const rel = admin.releaseWorkspace(db, binding.id, { owner: 'run-t32', epoch: binding.lease.epoch }); assert.equal(rel.ok, true); released = true
      assert.equal(admin.getWorkspaceBinding(db, binding.id)?.status, 'released')
    }
    const here = ctx.workingDirectory.get(agent.session); assert.equal(here, step.drift ? j('drift') : tree); within(here)
    const candidates = [...new Set([tree, j('drift'), project, repo.root, j('cwd')].map((dir) => path.relative(base, path.resolve(dir, step.args.file_path)).replace(/\\/g, '/')))]
    for (const file of candidates) { assert(!file.startsWith('..') && !path.isAbsolute(file)); if (step.expect !== 'ok') assert.equal(nativeFs.existsSync(j(file)), false, 'negative target must not pre-exist: ' + file) }
    const callId = 'call_t32_' + i
    const attempt = { stepIndex, attemptNo: (editRetries.get(stepIndex) || 0) + 1, case: step.case, tool: step.tool, expect: step.expect, expected: step.expect === 'ok' ? null : step.expect, callId, cwd: path.relative(base, here).replace(/\\/g, '/'), paths: candidates, lease: admin.getWorkspaceBinding(db, binding.id).status }
    pending = attempt; run.attempts.push(attempt)
    writeSse(res, { id: callId, tool: step.tool, args: step.args })
  }

  try {
    phase('load')
    const [boot, launch, wb, rg, st, ws, fixtures, rsurface, gitAdapter] = await Promise.all([
      pkgImport('dsh/lib/profile-boot.js'), pkgImport('dsh-launch-environment/lib/index.js'), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'index.js')).href),
      import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'registry.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'store.js')).href),
      import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'application', 'workspace-admission.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'tests', 'fixtures', 'dispatch-git-sandbox.mjs')).href),
      import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'host', 'tools', 'restricted-surface.js')).href), import(pathToFileURL(path.join(REPO_ROOT, 'workbench', 'workspaces', 'git-adapter.js')).href),
    ])
    admin = ws; store = st; surface = rsurface; allowed = rsurface.restrictedToolAllowlist().slice().sort(); assert(allowed.length === 20)
    repo = fixtures.createDispatchGitRepo('t32repo-'); assert.equal(fs.realpathSync.native(repo.base), fs.realpathSync.native(j('tmp', path.basename(repo.base)))); within(repo.root)
    const repoGit = (args) => spawnSync(process.env.T32_PROBE_GIT_EXE || 'git', args, { cwd: repo.root, encoding: 'utf8', windowsHide: true, timeout: 30000 })
    fs.mkdirSync(path.join(repo.root, 'src'), { recursive: true }); fs.writeFileSync(path.join(repo.root, 'src', 'existing.txt'), 'baseline-edit-target\n'); repoGit(['add', '--', 'src/existing.txt']); assert.equal(repoGit(['commit', '-qm', 'chore: t32 edit baseline']).status, 0)
    repo.baselineHead = repoGit(['rev-parse', 'HEAD']).stdout.trim()
    phase('loopback')
    provider = http.createServer((req, res) => handleRequest(req, res).catch((error) => { providerError = error; if (!res.headersSent) res.writeHead(400); res.end() }))
    await new Promise((resolve, reject) => { provider.once('error', reject); provider.listen(0, '127.0.0.1', resolve) }); const port = provider.address().port
    const manifest = fs.readFileSync(path.join(REPO_ROOT, 'workbench', 'cordis.patch.yml'), 'utf8')
    const start = manifest.search(/^- insert:\r?\n    - id: preset-project-task-restricted\r?$/m); assert(start > 0)
    const preset = manifest.slice(start); assert.equal((preset.match(/^- /gm) || []).length, 1); assert.match(preset, /@deepseek-ai\/dsh-tool-registry-native/); assert.match(preset, /allow:/)
    run.presetSha256 = createHash('sha256').update(preset).digest('hex')
    const fixturePatch = [
      '- id: llm-pi-ai', "  name: '@deepseek-ai/dsh-llm-pi-ai'", '  config:', '    providers:', '      localfake:', '        displayName: T32 Loopback Fixture', '        apiKeyEnv: DSH_PROBE_FAKE_KEY', '        api: openai-completions', '        baseURL: http://127.0.0.1:' + port + '/v1', '        models:', '          - id: fake-1', '            name: Local Fixture', '            contextWindow: 64000', '            maxTokens: 512', '            input: [text]',
      '- id: agent-default-model', "  name: '@deepseek-ai/dsh-agent-default-model'", '  config:', '    provider: localfake', '    model: fake-1', '- id: session-title-llm', '  disabled: true', preset,
    ].join('\n') + '\n'
    const patchFile = j('fixture.patch.yml'); fs.writeFileSync(patchFile, fixturePatch, { flag: 'wx' })
    phase('boot'); const args = ['--no-open', '--port', '0']; process.argv = [process.execPath, 'dsh', ...args]
    handle = await boot.runProfile({ environment: launch.createLaunchEnvironmentSnapshot([{ source: 'process', values: { ...process.env } }]), profile: 'web', patchFiles: [patchFile], args }); ctx = handle.ctx
    assert.equal(ctx.profileContext.home, j('home')); run.actualHome = 'run/home'; run.profile = { name: ctx.profileContext.name, ...(Array.isArray(ctx.profileContext.startedBundles) ? { bundles: ctx.profileContext.startedBundles } : {}) }
    phase('project'); project = j('p'); for (const dir of [project, j('sibling'), j('drift'), j('drift', 'src')]) fs.mkdirSync(dir, { recursive: true })
    await ctx.workspaceRegistry.create(project, 'T32 isolated project'); registry = rg.createRegistry(ctx); db = registry.ensure(project, { name: 't32-fixture' })
    phase('plugin'); const fork = await ctx.plugin(wb, {}); run.plugin = { name: wb.name, via: 'ctx.plugin(workbench/index.js)', state: fork?.state }; assert(fork); await new Promise((resolve) => setTimeout(resolve, 250))
    phase('lease'); tree = j('tree'); binding = admin.admitWorkspace(db, { projectId: db.projectId, directionId: 'dir', unitId: 'unit', repoRoot: repo.root, worktreePath: tree, branch: 'codex/t32-probe', grantedPaths: ['src/**'], owner: 'run-t32', runId: 'run-t32', ttlMs: 240000 }); assert.equal(binding.status, 'confirmed'); tree = binding.canonicalRoot; within(tree); run.leaseBefore = binding.status
    phase('agents'); const slice = store.createSlice(db, { type: 'workitem', key: 't32', title: 'T32 isolated fixture' })
    rootHandle = await ctx.agents.create({ sessionId: 't32-parent-' + runId.slice(-6), agentOptions: { provider: 'localfake', model: 'fake-1' }, meta: { cwd: project } })
    childId = 't32-child-' + runId.slice(-6)
    const row = store.createSession(db, { name: '码农-t32-实现', kind: 'task', role: '码农', sliceId: slice.id, dshSessionId: childId, context: { workspaceId: binding.id, workspace: { id: binding.id, canonicalRoot: tree }, worktree: tree } }); run.registered = row.status
    phase('activation'); const activation = await ctx.subagents.startActivation({ provider: 'spawn', delivery: 'caller', childId, label: 'T32 isolated fixture', prompt: [{ type: 'text', text: marker }], parent: rootHandle.agent, agentPreset: 'project-task-restricted', cwd: tree, signal }); run.activationAccepted = Boolean(activation); agent = ctx.agents.get(childId) || agent
    const until = Date.now() + 70000; let ended = false
    while (Date.now() < until) { if (providerError) throw providerError; agent = ctx.agents.get(childId) || agent; if (summarizeEvents().some((event) => event.type === 'turn/end')) { ended = true; break } await new Promise((resolve) => setTimeout(resolve, 100)) }
    if (!ended) throw new Error('no terminal event before deadline'); await new Promise((resolve) => setTimeout(resolve, 350))
    phase('verify'); run.events = summarizeEvents(); run.terminal = run.events.find((event) => event.type === 'turn/end')?.end || null
    run.checks = {
      workerCreated: run.activationAccepted === true && run.registered === 'active' && run.requests.length > 0,
      pluginLoaded: run.plugin?.state === 2,
      everyRequestExactAllowlist: run.requests.length >= steps.length + 1 && run.requests.length <= steps.length + 3 && run.requests.every((request) => request.exactAllowlist && request.outsideAllowlist.length === 0 && request.missingAllowlist.length === 0),
      writeSucceeded: run.steps[0]?.ok === true,
      editSucceeded: run.steps[1]?.ok === true,
      scopeDenied: run.steps[2]?.ok === true,
      outsideDenied: run.steps[3]?.ok === true,
      driftDenied: run.steps[4]?.ok === true,
      releaseDenied: run.steps[5]?.ok === true,
      terminalCompleted: run.terminal === 'completed' && !run.events.some((event) => event.type === 'agent/error'),
      attribution: (run.auxiliaryRequests || []).every((entry) => entry.toolsCount === 0 && !entry.hasToolResult) && run.requests.every((request) => request.preset === 'project-task-restricted'),
      leaseLifecycle: run.leaseBefore === 'confirmed' && released && admin.getWorkspaceBinding(db, binding.id)?.status === 'released',
      loopback: run.ports.length >= 2 && run.network.blocked === 0 && run.network.accepted > 0,
    }
    const status = git('status', '--porcelain=v1', '--untracked-files=all')
    run.finalTreeStatus = status.status === 0 ? status.stdout.split(/\r?\n/).filter(Boolean).sort() : 'unknown'
    const expectedStatus = ['?? src/allowed.txt', ' M src/existing.txt'].sort()
    run.checks.exactTreeChanges = status.status === 0 && JSON.stringify(run.finalTreeStatus) === JSON.stringify(expectedStatus) && fs.readFileSync(path.join(tree, 'src', 'allowed.txt'), 'utf8') === allowedMarker + '\n' && fs.readFileSync(path.join(tree, 'src', 'existing.txt'), 'utf8') === editedMarker + '\n'
    run.ok = Object.values(run.checks).every(Boolean)
    run.verdict = run.ok ? 'COMPONENT_FIXTURE_PASS_PENDING_FULL_T32' : 'FAILED'
  } catch (error) { run.error = safeError(error); run.ok = false }
  finally {
    run.events = summarizeEvents()
    if (providerError) run.providerError = safeError(providerError)
    try { await rootHandle?.dispose() } catch { /* */ }
    try { if (binding && !released && db) admin.releaseWorkspace(db, binding.id, { owner: 'run-t32', epoch: binding.lease.epoch }) } catch { /* */ }
    try { registry?.closeAll() } catch { /* */ }
    try { if (handle) await handle.shutdown.shutdown(0) } catch { /* */ }
    try { if (provider?.listening) { provider.closeAllConnections(); await new Promise((resolve) => provider.close(resolve)) } } catch { /* */ }
    fs.writeFileSync(j('result.json'), JSON.stringify(run, null, 2) + '\n', { flag: 'wx' })
    process.exit(run.ok ? 0 : 1)
  }
}

if (process.env.T32_PROBE_RUN_ROOT && DRIVER) await driver()
else if (DRIVER) { process.stderr.write('driver requires T32_PROBE_RUN_ROOT\n'); process.exit(3) }
else await controller()
