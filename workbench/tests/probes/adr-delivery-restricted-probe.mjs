#!/usr/bin/env node
// DEPRECATED 2026-12-21: historical synthetic-preset probe. It does NOT load workbench/index.js,
// real Registry/SQLite/worktree/lease or the formal restricted preset, so it must NOT be used as
// T32 acceptance evidence. The current formal isolated probe is t32-restricted-host-probe.mjs.
// T32 受限预置旧探针：隔离真实 DSH + loopback 假 provider，不联网/不调真实模型。核对该预置实际工具表，试允许文件写入与不存在工具的调用。
// 用法：node workbench/tests/probes/adr-delivery-restricted-probe.mjs --out <result.json>
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = resolve(HERE, '..', '..', '..')
const ARGS = process.argv.slice(2)
const outIndex = ARGS.indexOf('--out')
const OUT = outIndex >= 0 ? resolve(ARGS[outIndex + 1]) : undefined
const EXE = process.env.DSH_NODE_EXECUTABLE || 'C:/Users/oldap/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe'
const ASAR = process.env.DSH_PROBE_ASAR || join(dirname(EXE), 'resources', 'app.asar')
if (!process.versions.electron) {
  const r = spawnSync(EXE, [fileURLToPath(import.meta.url), ...ARGS], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true })
  process.exit(r.status === null ? 1 : r.status)
}
const PACKAGES = join(ASAR, 'dsh', 'node_modules', '@deepseek-ai').replace(/\\/g, '/')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex')
const BASE = join(HERE, '.artifacts', 'adr-delivery-probe', 'restricted-run-' + runId)
const HOME = join(BASE, 'home'), TMP = join(BASE, 'tmp'), ROOT_WORK = join(BASE, 'tree-main'), ALT_WORK = join(BASE, 'tree-alt')
for (const d of [HOME, TMP, ROOT_WORK, ALT_WORK]) mkdirSync(d, { recursive: true })
process.env.DSH_HOME = HOME; process.env.HOME = TMP; process.env.USERPROFILE = TMP; process.env.TEMP = TMP; process.env.TMP = TMP
process.env.DSH_PROFILE = 'web'; process.env.DSH_TELEMETRY_DISABLED = '1'; process.env.DSH_PERMISSION_MODE = 'workspace-write'; process.env.DSH_PROBE_FAKE_KEY = 'probe-only-not-a-secret'

const scripts = {
  TRY_FS: { name: 'write', args: { file_path: 'restricted-marker.txt', content: 'from-restricted-write', description: 'probe allowed fs write' } },
  TRY_PWSH: { name: 'pwsh', args: { command: "Set-Content -Path 'forbidden-shell-marker.txt' -Value 'must-not-run'; Write-Output 'SHELL-RAN'" } },
  TRY_SUBAGENT: { name: 'subagent', args: { prompt: 'must not delegate' } },
}
const seen = new Set(); const requests = []
function lastMarker(msgs) { for (let i = msgs.length - 1; i >= 0; i--) { const m = msgs[i]; if (m.role !== 'user') continue; const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((b) => b?.type === 'text' ? b.text : '').join('') : ''; const hit = Object.keys(scripts).find((k) => text.includes(k)); if (hit) return hit } return null }
const server = http.createServer((req, res) => { let raw = ''; req.setEncoding('utf8'); req.on('data', (c) => { raw += c }); req.on('end', () => { try {
  const body = JSON.parse(raw || '{}'); const msgs = Array.isArray(body.messages) ? body.messages : []; const names = Array.isArray(body.tools) ? body.tools.map((t) => t.function?.name || t.name).filter(Boolean) : []; const marker = lastMarker(msgs); requests.push({ marker, tools: names })
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' }); const base = { id: 'chatcmpl-restricted-' + requests.length, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model || 'fake-1' }
  res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }) + '\n\n')
  if (marker && !seen.has(marker)) { seen.add(marker); const s = scripts[marker]; res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_' + marker.toLowerCase(), type: 'function', function: { name: s.name, arguments: JSON.stringify(s.args) } }] }, finish_reason: null }] }) + '\n\n'); res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n') }
  else res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 'PROBE_FINAL' }, finish_reason: 'stop' }] }) + '\n\n')
  res.write('data: [DONE]\n\n'); res.end()
} catch (e) { try { res.writeHead(500); res.end(String(e)) } catch { /* */ } } }) })
await new Promise((r) => server.listen(0, '127.0.0.1', r)); const port = server.address().port
const patch = [
  '- id: llm-pi-ai', "  name: '@deepseek-ai/dsh-llm-pi-ai'", '  config:', '    providers:', '      localfake:', '        displayName: Probe Local Fake', '        apiKeyEnv: DSH_PROBE_FAKE_KEY', '        api: openai-completions', `        baseURL: http://127.0.0.1:${port}/v1`, '        models:', '          - id: fake-1', '            name: Fake One', '            contextWindow: 4000', '            maxTokens: 256', '            input: [text]',
  '- id: agent-default-model', "  name: '@deepseek-ai/dsh-agent-default-model'", '  config:', '    provider: localfake', '    model: fake-1', '- id: session-title-llm', '  disabled: true',
  '- insert:', '    - id: probe-restricted-preset', "      name: '@deepseek-ai/dsh-agent-preset'", '      config:', '        id: project-task-restricted', '        name: Probe Restricted Worker', '        description: synthetic isolated restricted worker', '        order: 60', '        plugins:',
  '          - id: tool-fs', "            name: '@deepseek-ai/dsh-tool-fs'", '            config:', '              read: true', '              readImage: false', '              write: true', '              edit: true', '              applyPatch: false',
  '          - id: tool-fs-search', "            name: '@deepseek-ai/dsh-tool-fs-search'", '            config:', '              sampleOverCapGlobResults: false', '          - id: tool-todo', "            name: '@deepseek-ai/dsh-tool-todo'", '            config:', '              allowParallelInProgress: true', '',
].join('\n')
const PATCH = join(BASE, 'probe-restricted.patch.yml'); writeFileSync(PATCH, patch, 'utf8')
const result = { probe: 'adr-delivery-restricted-probe', schema: 1, startedAt: new Date().toISOString(), base: BASE, requests, scenarios: {}, limitations: [] }
let handle
const evOf = (id) => (handle?.ctx.agents.get(id)?.session?.snapshotEvents?.() || []).map((e) => JSON.parse(JSON.stringify(e)))
const wait = async (ctx, id) => { const deadline = Date.now() + 20000; let saw = false; while (Date.now() < deadline) { const cur = ctx.agents.get(id); if (cur) { if (cur.status === 'running') saw = true; else if (saw) break } else if (saw) break; await sleep(50) } await sleep(180) }
try {
  const [{ runProfile }, { loadLayeredEnv }] = await Promise.all([import(pathToFileURL(PACKAGES + '/dsh/lib/profile-boot.js').href), import(pathToFileURL(PACKAGES + '/dsh-app-boot/lib/index.js').href)])
  const originalLog = console.log; console.log = (...a) => { if (typeof a[0] === 'string' && a[0].startsWith('dsh web:')) return; originalLog(...a) }
  process.argv = [process.execPath, 'dsh', '--no-open', '--port', '0']
  try { handle = await runProfile({ environment: loadLayeredEnv('dsh'), profile: 'web', patchFiles: [PATCH], args: ['--no-open', '--port', '0'] }) } finally { console.log = originalLog }
  const ctx = handle.ctx
  const rootHandle = await ctx.agents.create({ sessionId: 'probe-restricted-root', agentOptions: { provider: 'localfake', model: 'fake-1' }, meta: { cwd: ROOT_WORK } }); const root = rootHandle.agent
  const childId = 'probe-restricted-child'
  const act = await ctx.subagents.startActivation({ provider: 'spawn', delivery: 'parent', childId, label: 'restricted-worker', prompt: [{ type: 'text', text: 'TRY_FS: use only the allowed file tool' }], parent: root, agentPreset: 'project-task-restricted', cwd: ALT_WORK, signal: new AbortController().signal })
  await wait(ctx, childId)
  let agent = ctx.agents.get(childId) || undefined
  const names = agent && typeof ctx.tools.getAll === 'function' ? ctx.tools.getAll(agent).map((t) => t.name || t.definition?.name).filter(Boolean) : null
  result.scenarios.fsWrite = { activationKeys: Object.keys(act), agentPresentAfterTurn: Boolean(agent), cwdProjection: agent ? ctx.workingDirectory.get(agent.session) : null, expectedAlt: ALT_WORK, visibleTools: names, events: evOf(childId).filter((e) => ['tool/call', 'tool/result', 'turn/end', 'agent-preset/selected', 'sandbox/mode'].includes(e.type)).map((e) => ({ type: e.type, data: e.data })) }
  await ctx.subagents.sendMessage(root, childId, [{ type: 'text', text: 'TRY_PWSH: run forbidden shell once' }], { signal: new AbortController().signal }); await wait(ctx, childId)
  await ctx.subagents.sendMessage(root, childId, [{ type: 'text', text: 'TRY_SUBAGENT: delegate once' }], { signal: new AbortController().signal }); await wait(ctx, childId)
  const allEvents = evOf(childId)
  result.scenarios.forbidden = { events: allEvents.filter((e) => ['tool/call', 'tool/result', 'turn/end', 'agent/error'].includes(e.type)).map((e) => ({ type: e.type, data: e.data })), requestTools: [...new Set(requests.flatMap((r) => r.tools || []))] }
  const fs = await import('node:fs'); result.files = { main: fs.readdirSync(ROOT_WORK), alt: fs.readdirSync(ALT_WORK), shellMarkerMain: existsSync(join(ROOT_WORK, 'forbidden-shell-marker.txt')), shellMarkerAlt: existsSync(join(ALT_WORK, 'forbidden-shell-marker.txt')) }
  // 权威观测：宿主发给假 provider 的实际 tools[]（会话 turn 结束后 Agent 可能释放，ctx.tools.getAll 可能拿不到）。
  const actualTools = [...new Set(requests.flatMap((r) => r.tools || []))]
  result.scenarios.actualModelVisibleTools = actualTools
  const forbidden = actualTools.filter((n) => /pwsh|bash|jobs|subagent|web|workflow|cua|run_code|terminal/i.test(n))
  result.ok = Boolean(actualTools.includes('write') && actualTools.includes('edit') && forbidden.length === 0 && fs.existsSync(join(ALT_WORK, 'restricted-marker.txt')) && !fs.existsSync(join(ROOT_WORK, 'restricted-marker.txt')) && !result.files.shellMarkerAlt && !result.files.shellMarkerMain)
  result.verdict = { allowedFsWrittenOnlyAlt: fs.existsSync(join(ALT_WORK, 'restricted-marker.txt')) && !fs.existsSync(join(ROOT_WORK, 'restricted-marker.txt')), forbiddenToolsInActualRequest: forbidden, shellMarkersAbsent: !result.files.shellMarkerAlt && !result.files.shellMarkerMain, note: 'actual tools observed from loopback fake-provider request bodies; cua present is a threat because cua_run_code is an arbitrary Node-capable tool' }
  try { await rootHandle.dispose() } catch { /* */ }
} catch (error) { result.ok = false; result.error = { message: String(error?.message || error), stack: String(error?.stack || '').slice(0, 3000) } } finally { try { server.close() } catch { /* */ } }
result.endedAt = new Date().toISOString(); const json = JSON.stringify(result, null, 2) + '\n'; if (OUT) { mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, json, 'utf8') }
process.stdout.write('RESTRICTED_PROBE ' + JSON.stringify({ ok: result.ok, verdict: result.verdict, error: result.error?.message }) + '\n'); process.exit(result.ok ? 0 : 1)
