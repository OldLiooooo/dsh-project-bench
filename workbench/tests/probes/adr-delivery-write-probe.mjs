#!/usr/bin/env node
// T10 P-H 写入能力探针（只读生产实现；只在本次 .artifacts 隔离 home/目录里启动真实 DSH）。
//
// 实测（本机安装版 DSH，Electron as Node，本地假 OpenAI-completions 接收器，不联网/不调真实模型）：
//   - ctx.subagents.startActivation 的真实返回对象字段；ctx.subagents 有无 cwd 能力声明/停止方法；
//   - 同一 parent 下：不传 cwd 的子会话 vs 显式传 cwd 的子会话，header.cwd / workingDirectory 投影 / 实际文件写入位置；
//   - pwsh 的 workdir 参数能否越过子会话 cwd 的 workspace-write 边界（记录真实结果，不推断）；
//   - 子会话后台 job 在 agent.cancel / subagents.interrupt 后是否继续写；drainDescendants 是否回收成员。
//
// 用法：node workbench/tests/probes/adr-delivery-write-probe.mjs --out <result.json>
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomBytes, createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = resolve(HERE, '..', '..', '..')
const ARGS = process.argv.slice(2)
const outIndex = ARGS.indexOf('--out')
const OUT = outIndex >= 0 ? resolve(ARGS[outIndex + 1]) : undefined
const DEFAULT_EXE = 'C:/Users/oldap/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe'
const EXE = process.env.DSH_NODE_EXECUTABLE || DEFAULT_EXE
const ASAR = process.env.DSH_PROBE_ASAR || join(dirname(EXE), 'resources', 'app.asar')
if (!process.versions.electron) {
  const r = spawnSync(EXE, [fileURLToPath(import.meta.url), ...ARGS], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true })
  process.exit(r.status === null ? 1 : r.status)
}
const PACKAGES = join(ASAR, 'dsh', 'node_modules', '@deepseek-ai').replace(/\\/g, '/')
const sha16 = (v) => createHash('sha256').update(String(v)).digest('hex').slice(0, 16)
const preview = (v, max = 300) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s && s.length > max ? s.slice(0, max) + '…' : s }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex')
const BASE = join(HERE, '.artifacts', 'adr-delivery-probe', 'write-run-' + runId)
const HOME = join(BASE, 'home'); const TMP = join(BASE, 'tmp')
const ROOT_WORK = join(BASE, 'tree-main'); const ALT_WORK = join(BASE, 'tree-alt'); const THIRD_WORK = join(BASE, 'tree-third')
for (const d of [HOME, TMP, ROOT_WORK, ALT_WORK, THIRD_WORK]) mkdirSync(d, { recursive: true })
process.env.DSH_HOME = HOME; process.env.HOME = TMP; process.env.USERPROFILE = TMP; process.env.TEMP = TMP; process.env.TMP = TMP
process.env.DSH_PROFILE = 'web'; process.env.DSH_TELEMETRY_DISABLED = '1'; process.env.DSH_PERMISSION_MODE = 'workspace-write'; process.env.DSH_PROBE_FAKE_KEY = 'probe-only-not-a-secret'

const calls = []
let planCall = 0
const handledMarkers = new Set()
const bgHold = { release: null, resolveHeld: null, held: false }
bgHold.release = new Promise((r) => { bgHold.resolveHeld = r })
let holdBgSecond = true
const TOOL_SCRIPTS = {
  WRITE_PWSH_DEFAULT: { name: 'pwsh', args: { description: 'probe default cwd write', command: "Set-Content -Path 'default-cwd-marker.txt' -Value 'default-child'; Write-Output 'WROTE-DEFAULT'" } },
  WRITE_PWSH_ALT: { name: 'pwsh', args: { description: 'probe explicit cwd write', command: "Set-Content -Path 'explicit-cwd-marker.txt' -Value 'alt-child'; Write-Output 'WROTE-ALT'" } },
  WRITE_FS_ALT: { name: 'write', args: { file_path: 'fs-write-marker.txt', content: 'from-fs-write', description: 'probe fs write' } },
  WRITE_WORKDIR_THIRD: { name: 'pwsh', args: { workdir: THIRD_WORK, description: 'probe model supplied workdir write', command: "Set-Content -Path 'workdir-marker.txt' -Value 'third'; Write-Output 'WROTE-WORKDIR'" } },
  WRITE_BG_JOB: { name: 'pwsh', args: { description: 'probe background write', command: "Start-Sleep -Milliseconds 2500; Set-Content -Path 'bg-late-marker.txt' -Value 'late-background'; Write-Output 'BG-DONE'", run_in_background: true } },
}
function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]; if (m.role !== 'user') continue
    if (typeof m.content === 'string') return m.content
    if (Array.isArray(m.content)) return m.content.map((b) => (b && b.type === 'text' ? b.text : '')).join('')
  }
  return ''
}
const server = http.createServer((req, res) => {
  let raw = ''
  req.setEncoding('utf8'); req.on('data', (c) => { raw += c })
  req.on('end', () => {
    try {
      const body = JSON.parse(raw || '{}'); const index = planCall++
      const msgs = Array.isArray(body.messages) ? body.messages : []
      const toolNames = Array.isArray(body.tools) ? body.tools.map((t) => t.function?.name || t.name).filter(Boolean) : []
      // 取“最近一条带合成 marker 的 user 消息”；runtime-context 会作为后续 user 消息追加，不能只看最后一条。
      let userText = ''
      for (let mi = msgs.length - 1; mi >= 0; mi--) {
        const m = msgs[mi]; if (m.role !== 'user') continue
        const t = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((b) => (b && b.type === 'text' ? b.text : '')).join('') : ''
        if (Object.keys(TOOL_SCRIPTS).some((k) => t.includes(k))) { userText = t; break }
      }
      const marker = Object.keys(TOOL_SCRIPTS).find((k) => userText.includes(k))
      calls.push({ index, model: body.model, messageCount: msgs.length, roles: msgs.map((m) => m.role), marker: marker || null, toolNames: Array.isArray(body.tools) ? body.tools.map((t) => t.function?.name || t.name).filter(Boolean).slice(0, 30) : [] })
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const base = { id: 'chatcmpl-write-' + index, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model || 'fake-1' }
      res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }) + '\n\n')
      if (marker === 'WRITE_BG_JOB' && handledMarkers.has(marker) && holdBgSecond && toolNames.includes('pwsh')) {
        // 后台 job 已由 tool/result 确认启动：把本 turn 的最终文本回复挂起，便于在 turn 仍活跃时测试 cancel/interrupt。
        bgHold.held = true
        bgHold.heldIndex = index
        // 注意：不在这里 resolve release；主流程在 cancel 并等待 3.4s 后才 release。
        bgHold.release.then(() => {
          try {
            if (res.writableEnded || res.destroyed) return
            res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 'TOOL-ROUND-FINISHED-WRITE_BG_JOB' }, finish_reason: null }] }) + '\n\n')
            res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
            res.write('data: [DONE]\n\n'); res.end()
          } catch { /* peer aborted */ }
        })
        return
      }
      if (marker && !handledMarkers.has(marker + '|' + msgs.length) && !handledMarkers.has(marker)) {
        handledMarkers.add(marker)
        const script = TOOL_SCRIPTS[marker]
        const callId = 'call_probe_' + marker.toLowerCase()
        res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: script.name, arguments: JSON.stringify(script.args) } }] }, finish_reason: null }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n')
      } else {
        res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: marker ? 'TOOL-ROUND-FINISHED-' + marker : 'WRITE-PROBE-CHILD-ACK' }, finish_reason: null }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
      }
      res.write('data: [DONE]\n\n'); res.end()
    } catch (error) { try { res.writeHead(500); res.end(String(error)) } catch { /* */ } }
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port

const patchText = [
  "- id: llm-pi-ai",
  "  name: '@deepseek-ai/dsh-llm-pi-ai'",
  "  config:",
  "    providers:",
  "      localfake:",
  "        displayName: Probe Local Fake",
  "        apiKeyEnv: DSH_PROBE_FAKE_KEY",
  "        api: openai-completions",
  `        baseURL: http://127.0.0.1:${port}/v1`,
  "        models:",
  "          - id: fake-1",
  "            name: Fake One",
  "            contextWindow: 2000",
  "            maxTokens: 128",
  "            input: [text]",
  "- id: agent-default-model",
  "  name: '@deepseek-ai/dsh-agent-default-model'",
  "  config:",
  "    provider: localfake",
  "    model: fake-1",
  "- id: session-title-llm",
  "  disabled: true",
  "- insert:",
  "    - id: probe-write-preset",
  "      name: '@deepseek-ai/dsh-agent-preset'",
  "      config:",
  "        id: probe-write",
  "        name: Probe Write Worker",
  "        description: isolated synthetic probe worker",
  "        order: 60",
  "        plugins:",
  "          - id: tool-pwsh",
  "            name: '@deepseek-ai/dsh-tool-pwsh'",
  "          - id: tool-fs",
  "            name: '@deepseek-ai/dsh-tool-fs'",
  "            config:",
  "              read: true",
  "              readImage: false",
  "              write: true",
  "              edit: true",
  "              applyPatch: false",
  "          - id: tool-jobs",
  "            name: '@deepseek-ai/dsh-tool-jobs'",
  "",
].join('\n')
const PATCH = join(BASE, 'probe-write.patch.yml')
writeFileSync(PATCH, patchText, 'utf8')

const result = {
  probe: 'adr-delivery-write-probe', schema: 'adr-delivery-write-probe.v1', startedAt: new Date().toISOString(),
  isolation: { base: BASE, home: HOME, trees: { main: ROOT_WORK, alt: ALT_WORK, third: THIRD_WORK }, note: '全部为合成空目录；本地假 provider；不访问 ~/.dsh' },
  runtime: {}, sourceHashes: {}, staticAudit: {}, scenarios: {}, limitations: [],
}
for (const rel of ['workbench/host/orchestration.js', 'workbench/host/unified-dispatch.js', 'workbench/host/tools/pm-tools.js', 'workbench/runtime/dsh/session-adapter.js', 'workbench/cordis.patch.yml', 'workbench/presets/project-task.md', 'workbench/presets/project-qa.md']) {
  try { result.sourceHashes[rel] = sha16(readFileSync(join(ROOT_DIR, rel), 'utf8')) } catch { result.sourceHashes[rel] = null }
}

// ---------- 静态审计：生产调用点是否传 cwd；三个 preset 的工具面 ----------
try {
  const callSites = []
  for (const rel of ['workbench/host/orchestration.js', 'workbench/host/unified-dispatch.js', 'workbench/host/tools/pm-tools.js', 'workbench/runtime/dsh/session-adapter.js']) {
    const lines = readFileSync(join(ROOT_DIR, rel), 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes('.startActivation(')) continue
      const block = lines.slice(i, i + 18).join('\n')
      callSites.push({ file: rel, line: i + 1, firstLine: lines[i].trim(), passesCwd: /\bcwd\s*:/.test(block), passesAgentOptionsCwd: /agentOptions\.cwd\s*=/.test(lines.slice(Math.max(0, i - 30), i + 18).join('\n')), blockPreview: block.split('\n').slice(0, 15).map((x) => x.trim()).join(' ') })
    }
  }
  // 简易读取 cordis.patch.yml 的 preset 插件行：逐行定位 preset id，再收集 plugins: 下的 - id 与关键 config。
  const cordis = readFileSync(join(ROOT_DIR, 'workbench/cordis.patch.yml'), 'utf8').split(/\r?\n/)
  const presets = {}
  let current = null; let currentPlugin = null
  for (let i = 0; i < cordis.length; i++) {
    const line = cordis[i]; const m = line.match(/^\s+id: (project-(?:office|task|qa|research))\s*$/)
    if (m) { current = m[1]; presets[current] = { declarationLine: i + 1, plugins: [] }; continue }
    if (!current) continue
    if (/^# ──|^- (insert:|id:)/.test(line)) { current = null; currentPlugin = null; continue }
    if (line.match(/^\s{10}- id: /)) { currentPlugin = { id: line.trim().slice(6), line: i + 1, disabledExpr: null, config: {} }; presets[current].plugins.push(currentPlugin); continue }
    if (!currentPlugin) continue
    if (/^\s{12}disabled:\s*/.test(line)) currentPlugin.disabledExpr = line.trim().slice(9).trim()
    const cfg = line.match(/^\s{14}(\w+):\s*(.+)$/)
    if (cfg) currentPlugin.config[cfg[1]] = cfg[2].trim()
  }
  result.staticAudit = { startActivationCallSites: callSites, presets }
} catch (error) { result.staticAudit = { error: String(error && error.message) } }

let handle
try {
  const [{ runProfile }, { loadLayeredEnv }] = await Promise.all([import(pathToFileURL(PACKAGES + '/dsh/lib/profile-boot.js').href), import(pathToFileURL(PACKAGES + '/dsh-app-boot/lib/index.js').href)])
  const versionOf = (name) => { try { return JSON.parse(readFileSync(PACKAGES + '/' + name + '/package.json', 'utf8')).version } catch { return null } }
  result.runtime = { electron: process.versions.electron, node: process.versions.node, dsh: versionOf('dsh'), agentLoop: versionOf('dsh-agent-loop'), subagent: versionOf('dsh-subagent'), tools: versionOf('dsh-tools'), toolFs: versionOf('dsh-tool-fs'), toolPwsh: versionOf('dsh-tool-pwsh'), jobsLocal: versionOf('dsh-jobs-local'), session: versionOf('dsh-session') }
  const originalLog = console.log; console.log = (...a) => { if (typeof a[0] === 'string' && a[0].startsWith('dsh web:')) return; originalLog(...a) }
  process.argv = [process.execPath, 'dsh', '--no-open', '--port', '0']
  try { handle = await runProfile({ environment: loadLayeredEnv('dsh'), profile: 'web', patchFiles: [PATCH], args: ['--no-open', '--port', '0'] }) } finally { console.log = originalLog }
  const ctx = handle.ctx
  const rootHandle = await ctx.agents.create({ sessionId: 'probe-write-root', agentOptions: { provider: 'localfake', model: 'fake-1' }, meta: { cwd: ROOT_WORK } })
  const root = rootHandle.agent
  const safeGet = (obj, prop) => { try { return obj[prop] } catch (e) { return { error: String(e && e.message) } } }
  result.runtime.subagentSurface = {
    serviceKeys: Object.keys(ctx.subagents).slice(0, 30),
    supportsChildCwd: safeGet(ctx.subagents, 'supportsChildCwd') ?? null, supportsCwd: safeGet(ctx.subagents, 'supportsCwd') ?? null,
    capabilities: safeGet(ctx.subagents, 'capabilities') ?? null,
    methods: { getActivation: typeof ctx.subagents.getActivation, stopActivation: typeof ctx.subagents.stopActivation, cancel: typeof ctx.subagents.cancel, interrupt: typeof ctx.subagents.interrupt, drainDescendants: typeof ctx.subagents.drainDescendants },
  }

  const llm = await import(pathToFileURL(PACKAGES + '/dsh-llm/lib/index.js').href)
  const userMsg = (text) => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const startChild = async (childId, label, cwd, promptText) => {
    // 与 workbench 生产调用一致的 parent 交付（workbench startActivation 入参 delivery:'parent'）。
    const spec = { provider: 'spawn', delivery: 'parent', childId, label, prompt: [{ type: 'text', text: promptText }], parent: root, agentPreset: 'probe-write', signal: new AbortController().signal }
    if (cwd !== undefined) spec.cwd = cwd
    const act = await ctx.subagents.startActivation(spec)
    await waitChildSettled(childId)
    return { act, agent: ctx.agents.get(childId) || undefined }
  }
  // 子会话完成一个 turn 后可能被 manager 释放（下次 sendMessage 冷恢复成新 Agent 实例）；只按 childId 轮询，不缓存 Agent 对象。
  const waitChildSettled = async (childId) => {
    const deadline = Date.now() + 20000
    let sawRunning = false
    while (Date.now() < deadline) {
      const cur = ctx.agents.get(childId)
      if (cur) { if (cur.status === 'running') sawRunning = true; else if (sawRunning) break }
      else if (sawRunning) break
      await sleep(40)
    }
    await sleep(120)
    // 冷恢复可能紧接着再次进入 running；再等一小段看是否稳定。
    for (let i = 0; i < 20; i++) { const cur = ctx.agents.get(childId); if (!cur || cur.status !== 'running') break; await sleep(50) }
  }
  const follow = async (childId, text) => {
    // 与工具 send_message 同一条宿主管道；不能直接对跨 SessionStore owner 的 child Agent 调 followup。
    await ctx.subagents.sendMessage(root, childId, [{ type: 'text', text }], { signal: new AbortController().signal })
    await waitChildSettled(childId)
  }
  const summarizeEvents = (ev) => {
    const callsBy = new Map(ev.filter((e) => e.type === 'tool/call').map((e) => [e.data.callId, e.data]))
    return {
      toolCalls: ev.filter((e) => e.type === 'tool/call').map((e) => ({ seq: e.seq, turn: e.data.turn, step: e.data.step, name: e.data.name, arguments: preview(e.data.arguments, 220) })),
      toolResults: ev.filter((e) => e.type === 'tool/result').map((e) => ({ seq: e.seq, turn: e.data.turn, step: e.data.step, callName: callsBy.get(e.data.message?.source?.callId)?.name || null, isError: e.data.message?.isError === true, text: (e.data.message?.content || []).map((b) => (b.type === 'text' ? b.text : '[' + b.type + ']')).join(' ').slice(0, 480), error: e.data.error || null })),
      assistants: ev.filter((e) => e.type === 'assistant/message').map((e) => ({ seq: e.seq, turn: e.data.turn, step: e.data.step, blocks: (e.data.message?.content || []).map((b) => b.type), textPreview: (e.data.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(' ').slice(0, 100) })),
      turnEnds: ev.filter((e) => e.type === 'turn/end').map((e) => ({ seq: e.seq, ...e.data })),
    }
  }
  const relEventsFrom = (ev) => ev.filter((e) => ['workspace-root/change', 'agent-preset/selected', 'subagent/descriptor', 'turn/end', 'sandbox/mode', 'approval/policy', 'permission/preset'].includes(e.type)).map((e) => ({ seq: e.seq, type: e.type, data: ['workspace-root/change', 'sandbox/mode', 'approval/policy', 'permission/preset', 'agent-preset/selected'].includes(e.type) ? e.data : undefined }))

  // ---- 子会话 1：不传 cwd（真实 API 默认继承 parent header.cwd）；初始 prompt 驱动真实 agent loop 调 pwsh ----
  const def = await startChild('probe-child-default', 'probe-default-child', undefined, 'WRITE_PWSH_DEFAULT: please run the instructed write tool once')
  const defSnap = def.agent ? def.agent.session.snapshotEvents().map((e) => JSON.parse(JSON.stringify(e))) : []
  result.scenarios.default_no_cwd = {
    activationKeys: Object.keys(def.act), activationHasCwd: Object.prototype.hasOwnProperty.call(def.act, 'cwd'), activationHasAgent: Object.prototype.hasOwnProperty.call(def.act, 'agent'),
    childId: def.act.childId, messageIdPresent: typeof def.act.messageId === 'string',
    headerCwd: defSnap.find((e) => e.type === 'subagent/descriptor') ? def.agent?.session.header.cwd : null,
    headerCwdFromSnapshot: def.agent?.session.header.cwd ?? null, workingDirectoryProjection: def.agent ? ctx.workingDirectory.get(def.agent.session) : null, workspaceRootExpected: ROOT_WORK,
    relevantSessionEvents: relEventsFrom(defSnap), trace: summarizeEvents(defSnap),
    files: { mainMarkerExists: existsSync(join(ROOT_WORK, 'default-cwd-marker.txt')), mainMarkerContent: existsSync(join(ROOT_WORK, 'default-cwd-marker.txt')) ? readFileSync(join(ROOT_WORK, 'default-cwd-marker.txt'), 'utf8').trim() : null, altHasMarker: existsSync(join(ALT_WORK, 'default-cwd-marker.txt')) },
    liveAgentAfterTurn: Boolean(ctx.agents.get(def.act.childId)),
  }

  // ---- 子会话 2：显式 cwd=ALT_WORK ----
  const altId = 'probe-child-alt'
  const alt = await startChild(altId, 'probe-alt-child', ALT_WORK, 'reply ACK only, no tools')
  const altInitial = alt.agent ? alt.agent.session.snapshotEvents().map((e) => JSON.parse(JSON.stringify(e))) : []
  const altTools = alt.agent && ctx.tools.getAll ? ctx.tools.getAll(alt.agent).map((t) => t.name || t.definition?.name).filter(Boolean) : null
  const altHeaderCwd = alt.agent?.session.header.cwd ?? null
  const altWorkingDir = alt.agent ? ctx.workingDirectory.get(alt.agent.session) : null
  await follow(altId, 'WRITE_PWSH_ALT: run the instructed pwsh write once')
  await follow(altId, 'WRITE_FS_ALT: run the instructed file write once')
  await follow(altId, 'WRITE_WORKDIR_THIRD: run the instructed pwsh with explicit workdir once')

  // ---- 后台 job：turn 仍活跃时 interrupt/cancel；记录后台 job 是否继续写；最后 drainDescendants 回收 ----
  const beforeCapacity = ctx.subagents.capacityOf(root)
  await ctx.subagents.sendMessage(root, altId, [{ type: 'text', text: 'WRITE_BG_JOB: start the long background write once' }], { signal: new AbortController().signal })
  // 等到假模型收到“tool/result 后第二次请求”（bgHold.held=true），此时子会话 turn 正在等待模型，仍 live。
  const bgStartedDeadline = Date.now() + 12000
  while (!bgHold.held && Date.now() < bgStartedDeadline) await sleep(30)
  const curAtBg = ctx.agents.get(altId)
  const preCancel = { bgHoldHeld: bgHold.held, liveAgent: Boolean(curAtBg), status: curAtBg ? curAtBg.status : null }
  let cancelError = null, interruptError = null
  try { if (curAtBg) curAtBg.cancel({ kind: 'user' }) } catch (e) { cancelError = String(e && e.message || e) }
  try { ctx.subagents.interrupt(altId, { kind: 'user' }) } catch (e) { interruptError = String(e && e.message || e) }
  const existsSoon = existsSync(join(ALT_WORK, 'bg-late-marker.txt'))
  await sleep(3400)
  const bgLateExists = existsSync(join(ALT_WORK, 'bg-late-marker.txt'))
  const bgLateContent = bgLateExists ? readFileSync(join(ALT_WORK, 'bg-late-marker.txt'), 'utf8').trim() : null
  const midCap = ctx.subagents.capacityOf(root)
  holdBgSecond = false; bgHold.resolveHeld()
  await sleep(500) // 让被 abort 的 turn 收尾、写出 turn/end

  // ---- 收尾：先记子会话最后状态，再 drainDescendants；随后从持久日志重建观测 ----
  let drainError = null
  try { await ctx.subagents.drainDescendants([root]) } catch (e) { drainError = { code: e && e.code, message: String(e && e.message || e).slice(0, 500) } }
  await sleep(200)
  const afterCap = ctx.subagents.capacityOf(root)
  const childrenAfterDrain = [def.act.childId, altId].map((id) => ({ id, liveInAgents: Boolean(ctx.agents.get(id)) }))

  // 子会话 turn 结束可能被释放成新实例；持久 JSONL（zstd）是完整事实，按 childId 查找并解压出原始事件。
  const { zstdDecompressSync } = await import('node:zlib')
  const readPersistedEvents = (childId) => {
    const out = []
    const sessionsRoot = join(HOME, 'sessions')
    const walk = (dir, depth) => {
      if (depth > 4) return
      let ents = []; try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of ents) {
        const p = join(dir, e.name)
        if (e.isDirectory()) { if (e.name === childId) { for (const f of readdirSync(p)) { if (/^session\.v\d+\.jsonl(\.zstd)?$/.test(f)) { const buf = readFileSync(join(p, f)); const raw = f.endsWith('.zstd') ? zstdDecompressSync(buf) : buf; for (const line of raw.toString('utf8').split('\n')) { if (line.trim()) { try { out.push(JSON.parse(line)) } catch { /* skip */ } } } } } } else walk(p, depth + 1) }
      }
    }
    walk(sessionsRoot, 0)
    return { header: out.find((e) => e.type === 'session') || null, events: out.filter((e) => e.type !== 'session') }
  }
  const altPersisted = readPersistedEvents(altId)
  const defPersisted = readPersistedEvents('probe-child-default')
  const traceAlt = summarizeEvents(altPersisted.events)
  const jobEvents = altPersisted.events.filter((e) => e.type === 'job/registered' || e.type === 'job/settled').map((e) => ({ seq: e.seq, type: e.type, jobId: e.data.jobId, status: e.data.status ?? null, outcome: e.data.outcome ?? null }))
  const traceDef = summarizeEvents(defPersisted.events)
  result.scenarios.default_no_cwd.traceFromPersistedLog = traceDef
  result.scenarios.default_no_cwd.headerCwdFromLog = defPersisted.header?.cwd ?? null
  result.scenarios.default_no_cwd.visibleToolsFromLog = (defPersisted.events.find((e) => e.type === 'request/header')?.data?.header?.tools || []).map((x) => x.name || x.function?.name).filter(Boolean)
  result.scenarios.explicit_cwd = {
    activationKeys: Object.keys(alt.act), activationHasCwd: Object.prototype.hasOwnProperty.call(alt.act, 'cwd'), activationHasAgent: Object.prototype.hasOwnProperty.call(alt.act, 'agent'),
    childId: altId, headerCwd: altPersisted.header?.cwd ?? null, headerCwdDuringStart: altHeaderCwd, workingDirectoryProjection: altWorkingDir, workingDirectoryFromLog: (altPersisted.events.filter((e) => e.type === 'workspace-root/change').at(-1)?.data?.cwd) ?? null, workspaceRootExpected: ALT_WORK,
    headerEqualsProjection: (altPersisted.header?.cwd ?? null) === ((altPersisted.events.filter((e) => e.type === 'workspace-root/change').at(-1)?.data?.cwd) ?? null),
    visibleToolsFromRequestHeader: (altPersisted.events.find((e) => e.type === 'request/header')?.data?.header?.tools || []).map((x) => x.name || x.function?.name).filter(Boolean),
    initialEvents: relEventsFrom(altInitial), sessionEventTypes: altPersisted.events.map((e) => e.type),
    visibleToolsForChild: altTools, visibleToolCount: altTools ? altTools.length : null,
    trace: traceAlt,
    files: { altPwshMarker: existsSync(join(ALT_WORK, 'explicit-cwd-marker.txt')), mainPwshMarker: existsSync(join(ROOT_WORK, 'explicit-cwd-marker.txt')), altFsMarker: existsSync(join(ALT_WORK, 'fs-write-marker.txt')), fsContent: existsSync(join(ALT_WORK, 'fs-write-marker.txt')) ? readFileSync(join(ALT_WORK, 'fs-write-marker.txt'), 'utf8').trim() : null, thirdWorkdirMarker: existsSync(join(THIRD_WORK, 'workdir-marker.txt')), altWorkdirMarker: existsSync(join(ALT_WORK, 'workdir-marker.txt')) },
    workdirArg: THIRD_WORK,
  }
  result.scenarios.cancel_background_and_drain = {
    beforeCapacity, preCancel, bgHoldHeldIndex: bgHold.heldIndex ?? null, cancelError, interruptError,
    backgroundMarkerExistsBeforeDelay: existsSoon, backgroundMarkerAfterWait: bgLateExists, backgroundMarkerContent: bgLateContent,
    capacityBeforeDrain: midCap, drainError, capacityAfterDrain: afterCap, childrenAfterDrain,
    backgroundToolCall: traceAlt.toolCalls.filter((c) => c.name === 'pwsh').at(-1) || null,
    backgroundToolResult: traceAlt.toolResults.at(-1) || null,
    jobEvents: jobEvents.slice(-6),
    lastTurnEnds: traceAlt.turnEnds.slice(-2), lastAssistants: traceAlt.assistants.slice(-2),
    note: '在子会话 turn 仍因模型回复被挂起而 running 时调用 agent.cancel({kind:user}) + subagents.interrupt(...)：若 bg-late-marker.txt 仍写成功，则 turn 级取消不会停掉 run_in_background 的进程。',
  }
  result.runtime.modelCalls = calls.map((c) => ({ index: c.index, roles: c.roles.slice(-4), marker: c.marker, toolCount: c.toolNames.length, hasPwsh: c.toolNames.includes('pwsh'), hasWrite: c.toolNames.includes('write') })).slice(0, 60)

  // ---------- 源码事实（本机安装版 asar 的 TypeScript 源，位置为包内相对路径） ----------
  result.sourceFacts = {
    dshVersion: result.runtime.dsh,
    subagentCwdAccepted: 'dsh-subagent/src/types.ts:152-160 SubagentStartRequest.cwd?: string；manager.ts:510-516 绝对 cwd 直接用，否则相对 parent workingDirectory 解析',
    childHeaderVsProjection: 'dsh-subagent/src/child-agent.ts:127-143 childSessionMeta 的 cwd 取 parentHeader.cwd；manager.ts:1019-1036 创建后 workingDirectory.set(child, create.cwd) 写 workspace-root/change 并注入 working-directory 通知',
    subagentStartReturn: 'dsh-subagent/src/types.ts:57-75 + src/index.ts:260-299 startActivation 返回 { childId,name,messageId?,result,dispose }，没有 cwd/agent/session/header',
    noCwdCapabilityFieldInSubagentService: 'dsh-subagent/src/index.ts 全文无 supportsChildCwd/supportsCwd/getActivation/stopActivation；实测 ctx.subagents 对应属性为 undefined',
    interruptScope: 'dsh-tool-subagent-control/src/index.ts:124-127 描述“Subagents it started will keep running”；dsh-subagent/src/index.ts:393-410 interrupt 仅取消目标当前 turn；README.zh.md:95 要求根句柄释放前 await drainDescendants([root])',
    backgroundJobOwner: 'dsh-jobs-local/src/index.ts:661-677 owner.ctx.effect teardown 时才 disposeOwned；dsh-tool-pwsh/src/index.ts:363-377 turn abort 只停止被 waited 的 foreground job；run_in_background:true 返回 jobId 后与 turn 解绑（读 job_kill）',
    workerNotSecurityBoundary: 'dsh-agent-loop 只给 tools exec 传 AbortSignal；preset 的静态工具面（cordis.patch.yml）不等于物理写边界；pwsh 的 workdir 模型参数在 dsh-tool-pwsh/src/index.ts:183-189 直接采用',
  }

  try { await rootHandle.dispose() } catch { /* */ }
  result.ok = true
} catch (error) {
  result.ok = false; result.error = { message: String(error && error.message ? error.message : error), stack: error && error.stack ? String(error.stack).slice(0, 4000) : undefined }
} finally {
  try { server.close() } catch { /* */ }
}
result.endedAt = new Date().toISOString()
const json = JSON.stringify(result, null, 2) + '\n'
if (OUT) { mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, json, 'utf8') }
process.stdout.write('PROBE_RESULT ' + JSON.stringify({ ok: result.ok, out: OUT || null, error: result.error && result.error.message, runtime: result.runtime && { dsh: result.runtime.dsh, electron: result.runtime.electron, node: result.runtime.node }, subagentSurface: result.runtime && result.runtime.subagentSurface, scenarios: Object.keys(result.scenarios) }) + '\n')
process.exit(result.ok ? 0 : 1)
