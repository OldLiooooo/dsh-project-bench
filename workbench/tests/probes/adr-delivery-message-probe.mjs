#!/usr/bin/env node
// T09 P-H 消息能力探针（只读生产实现；所有状态写入本探针 .artifacts 下的隔离目录）。
//
// 作用：在全新的临时 DSH_HOME 中启动本机安装版 DSH（app.asar，Electron as Node），
// 用本地假 OpenAI-completions 接收器驱动真实 agent-loop，观察 followup/send 的
// message.id、耐久 inbox splice、turn/step、assistant 中间步、成功 turn/end、取消、
// 压缩与 dispose→resume 后的重复投递。不访问 ~/.dsh、不联网、不调用付费模型。
//
// 用法（普通 node 会自动用本机 Electron 以 ELECTRON_RUN_AS_NODE=1 重新执行自己）：
//   node workbench/tests/probes/adr-delivery-message-probe.mjs --out <result.json>
// 可选环境变量：DSH_NODE_EXECUTABLE（Electron 可执行文件）、DSH_PROBE_ASAR（app.asar 路径）。
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync, existsSync, statSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
const ARGS = process.argv.slice(2)
const outIndex = ARGS.indexOf('--out')
const OUT = outIndex >= 0 ? resolve(ARGS[outIndex + 1]) : undefined

const DEFAULT_EXE = 'C:/Users/oldap/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe'
const EXE = process.env.DSH_NODE_EXECUTABLE || DEFAULT_EXE
const ASAR = process.env.DSH_PROBE_ASAR || join(dirname(EXE), 'resources', 'app.asar')

// 普通 Node 不能读 ASAR；用本机 Electron 作为 Node 重新执行本文件。不要换成 PATH 上的 node 去读 asar。
if (!process.versions.electron) {
  const result = spawnSync(EXE, [fileURLToPath(import.meta.url), ...ARGS], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
    windowsHide: true,
  })
  process.exit(result.status === null ? 1 : result.status)
}

const PACKAGES = join(ASAR, 'dsh', 'node_modules', '@deepseek-ai').replace(/\\/g, '/')

// ---------------------------------------------------------------------------
// 本地确定性假模型（只监听 127.0.0.1 随机端口）
// ---------------------------------------------------------------------------
let plan = null
let planCall = 0
const wireCalls = [] // 只记录元数据与短预览，不保存完整 prompt
let serverPort = 0

function sseHead(res) {
  if (res.headersSent) return
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
}
function sseChunk(res, obj) {
  if (res.writableEnded || res.destroyed) return false
  try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); return true } catch { return false }
}
function chunkBase(index, model) {
  return { id: 'chatcmpl-probe-' + index, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model }
}
function sseText(res, index, model, text, finish = 'stop') {
  sseHead(res)
  const base = chunkBase(index, model)
  sseChunk(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
  sseChunk(res, { ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })
  sseChunk(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] })
  try { res.write('data: [DONE]\n\n'); res.end() } catch { /* peer gone */ }
}

const server = http.createServer((req, res) => {
  let raw = ''
  req.setEncoding('utf8')
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    try {
      if (req.method === 'GET' && /\/models(\?|$)/.test(req.url || '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-1', object: 'model' }] }))
        return
      }
      if (req.method !== 'POST' || !/\/chat\/completions(\?|$)/.test(req.url || '')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'probe receiver: unknown route' } }))
        return
      }
      const body = JSON.parse(raw)
      const index = planCall++
      const last = Array.isArray(body.messages) ? body.messages[body.messages.length - 1] : undefined
      const previewOf = (m) => {
        if (!m) return ''
        if (typeof m.content === 'string') return m.content.slice(0, 180)
        if (Array.isArray(m.content)) return m.content.map((b) => (b && b.type === 'text' ? b.text : '[' + (b && b.type) + ']')).join(' ').slice(0, 180)
        return String(m.content).slice(0, 180)
      }
      wireCalls.push({
        scenario: plan && plan.name, index,
        model: body.model, stream: body.stream === true,
        messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
        lastRole: last && last.role, lastPreview: previewOf(last),
        toolNames: Array.isArray(body.tools) ? body.tools.map((t) => t.function && t.function.name || t.name).filter(Boolean).slice(0, 30) : [],
      })
      if (!plan) { sseText(res, index, body.model || 'fake-1', 'NO-PLAN'); return }
      if (plan.kind === 'cancel-mid-stream') {
        sseHead(res)
        const base = chunkBase(index, body.model || 'fake-1')
        sseChunk(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
        sseChunk(res, { ...base, choices: [{ index: 0, delta: { content: 'PARTIAL-' }, finish_reason: null }] })
        sseChunk(res, { ...base, choices: [{ index: 0, delta: { content: 'VISIBLE' }, finish_reason: null }] })
        plan.partialSent && plan.partialSent()
        // 故意不结束：等待 agent.cancel 中止 fetch；连接也会随测试进程退出而结束。
        res.on('close', () => { plan && plan.closed && plan.closed() })
        return
      }
      if (plan.kind === 'multi-step-hold') {
        if (index === 0) {
          plan.firstArrived && plan.firstArrived()
          Promise.resolve(plan.releaseFirst).then(() => {
            sseText(res, index, body.model || 'fake-1', 'INTERMEDIATE-STEP-TEXT')
          })
          return
        }
        sseText(res, index, body.model || 'fake-1', 'FINAL-STEP-TEXT')
        return
      }
      const text = typeof plan.text === 'function' ? plan.text(index, body) : (plan.text || 'PROBE-REPLY')
      sseText(res, index, body.model || 'fake-1', text)
    } catch (error) {
      try {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'probe receiver failure: ' + String(error && error.message) } }))
      } catch { /* peer gone */ }
    }
  })
})

// ---------------------------------------------------------------------------
// 事件投影（只保留探针所需的字段，限制文本预览长度）
// ---------------------------------------------------------------------------
const preview = (value, max = 160) => {
  const s = typeof value === 'string' ? value : JSON.stringify(value)
  return s.length > max ? s.slice(0, max) + '…' : s
}
function blockSummary(block) {
  if (!block || typeof block !== 'object') return block
  if (block.type === 'text' || block.type === 'reasoning') return { type: block.type, textLength: String(block.text || '').length, preview: preview(block.text || '') }
  if (block.type === 'tool-call') return { type: 'tool-call', id: block.id, name: block.name, argumentsPreview: preview(block.arguments || '', 100) }
  return { type: block.type }
}
function summarizeEvent(event) {
  const out = { seq: event.seq, type: event.type }
  if (event.sourceEventSeqs !== undefined) out.sourceEventSeqs = event.sourceEventSeqs.slice(0, 20)
  if (event.surfaceOp !== undefined) out.surfaceOp = event.surfaceOp
  const d = event.data
  switch (event.type) {
    case 'agent/inbox/spliced':
      out.data = {
        target: d.target, start: d.start,
        removedCount: d.removedCount === undefined ? 0 : d.removedCount,
        inserted: Array.isArray(d.inserted) ? d.inserted.map((m) => ({ id: m.id, role: m.role, source: m.source && m.source.kind, text: preview((m.content || []).map((b) => b.text || '').join('')) })) : [],
        outcome: d.outcome === undefined ? null : d.outcome,
      }
      return out
    case 'turn/start': out.data = { turn: d.turn }; return out
    case 'turn/end': out.data = { turn: d.turn, reason: d.reason }; return out
    case 'step/start':
    case 'step/end': out.data = { turn: d.turn, step: d.step }; return out
    case 'user/message':
      out.data = { id: d.id, role: d.role, source: d.source && d.source.kind, content: (d.content || []).map(blockSummary) }
      return out
    case 'assistant/message':
      out.data = {
        turn: d.turn, step: d.step, messageId: d.message && d.message.id, role: d.message && d.message.role,
        content: (d.message && d.message.content || []).map(blockSummary),
        interrupted: d.interrupted === true, usage: d.usage || null,
      }
      return out
    case 'assistant/attempt': out.data = { turn: d.turn, step: d.step, streamLength: Array.isArray(d.stream) ? d.stream.length : null }; return out
    case 'request/header': out.data = { reason: d.reason, provider: d.header && d.header.config && d.header.config.provider, model: d.header && d.header.config && d.header.config.model }; return out
    case 'system/message': out.data = { turn: d.turn, step: d.step, contentBlocks: (d.message && d.message.content || []).map((b) => b.type) }; return out
    case 'compaction/start': out.data = { compactionId: d.compactionId, turn: d.turn === undefined ? null : d.turn }; return out
    case 'compaction/summary':
      out.data = { compactionId: d.compactionId, turn: d.turn === undefined ? null : d.turn, shadowedRange: d.shadowedRange, shadowedSeqs: d.shadowedSeqs, shadowedTokenCount: d.shadowedTokenCount, summary: (d.summary || []).map(blockSummary) }
      return out
    case 'compaction/end': out.data = { compactionId: d.compactionId, turn: d.turn === undefined ? null : d.turn, error: d.error === undefined ? null : d.error }; return out
    case 'compaction/prune': out.data = { shadowedRange: d.shadowedRange, shadowedSeqs: d.shadowedSeqs }; return out
    case 'session/title': out.data = { preview: preview(d.title || d) }; return out
    case 'session/title-llm-request': out.data = { skipped: true }; return out
    case 'model/selection': out.data = d; return out
    default:
      out.data = d && typeof d === 'object' ? { keys: Object.keys(d).slice(0, 12) } : d
      return out
  }
}
function summarizeEvents(events) { return events.map(summarizeEvent) }

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex')
const BASE = join(HERE, '.artifacts', 'adr-delivery-probe', 'message-run-' + runId)
const HOME = join(BASE, 'home')
const WORK = join(BASE, 'work')
const TMP = join(BASE, 'tmp')
for (const dir of [HOME, WORK, TMP]) mkdirSync(dir, { recursive: true })

// 隔离：DSH_HOME、HOME/USERPROFILE、TEMP/TMP 都指向本次探针目录。
process.env.DSH_HOME = HOME
process.env.HOME = TMP
process.env.USERPROFILE = TMP
process.env.TEMP = TMP
process.env.TMP = TMP
process.env.DSH_PROFILE = 'web'
process.env.DSH_TELEMETRY_DISABLED = '1'
process.env.DSH_PERMISSION_MODE = 'workspace-write'
process.env.DSH_PROBE_FAKE_KEY = 'probe-only-not-a-secret'

await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
serverPort = server.address().port

const patchText = [
  "# 仅本次探针的隔离 patch：本地假 provider + 探针挂载的 compaction-basic；生产文件未改。",
  "- id: llm-pi-ai",
  "  name: '@deepseek-ai/dsh-llm-pi-ai'",
  "  config:",
  "    providers:",
  "      localfake:",
  "        displayName: Probe Local Fake",
  "        apiKeyEnv: DSH_PROBE_FAKE_KEY",
  "        api: openai-completions",
  `        baseURL: http://127.0.0.1:${serverPort}/v1`,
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
  "    - id: probe-compaction-basic",
  "      name: '@deepseek-ai/dsh-compaction-basic'",
  "      config:",
  "        thresholdRatio: 0.5",
  "        headroomTokens: 0",
  "        retainRatio: 0.1",
  "        maxTokens: 128",
  "        auto: true",
  "",
].join('\n')
const PATCH = join(BASE, 'probe.patch.yml')
writeFileSync(PATCH, patchText, 'utf8')

const result = {
  probe: 'adr-delivery-message-probe',
  schema: 'adr-delivery-message-probe.v1',
  startedAt: new Date().toISOString(),
  isolation: { home: HOME, work: WORK, tmp: TMP, note: '仅合成样本；本地假 provider；不访问 ~/.dsh' },
  runtime: {},
  scenarios: {},
  limitations: [],
}
const cleanup = async () => {
  try { server.close() } catch { /* */ }
}

let handle, llm
try {
  const [{ runProfile }, { loadLayeredEnv }] = await Promise.all([
    import(pathToFileURL(PACKAGES + '/dsh/lib/profile-boot.js').href),
    import(pathToFileURL(PACKAGES + '/dsh-app-boot/lib/index.js').href),
  ])
  const { readFileSync } = await import('node:fs')
  const versionOf = (name) => { try { return JSON.parse(readFileSync(PACKAGES + '/' + name + '/package.json', 'utf8')).version } catch { return null } }
  result.runtime = {
    electron: process.versions.electron || null,
    node: process.versions.node,
    chrome: process.versions.chrome || null,
    platform: process.platform,
    dshPackage: versionOf('dsh'),
    agentLoop: versionOf('dsh-agent-loop'),
    agent: versionOf('dsh-agent'),
    subagent: versionOf('dsh-subagent'),
    tools: versionOf('dsh-tools'),
    session: versionOf('dsh-session'),
    compaction: versionOf('dsh-compaction-basic'),
    llm: versionOf('dsh-llm'),
    piAi: versionOf('dsh-llm-pi-ai'),
    asar: ASAR,
    patchApplied: PATCH,
  }
  const originalLog = console.log
  console.log = (...args) => { if (typeof args[0] === 'string' && args[0].startsWith('dsh web:')) return; originalLog(...args) }
  process.argv = [process.execPath, 'dsh', '--no-open', '--port', '0']
  try {
    const environment = loadLayeredEnv('dsh')
    handle = await runProfile({ environment, profile: 'web', patchFiles: [PATCH], args: ['--no-open', '--port', '0'] })
  } finally { console.log = originalLog }
  const ctx = handle.ctx
  result.runtime.mounted = ['agents', 'sessions', 'sessionData', 'llm', 'tools', 'subagents', 'compaction', 'systemPrompt'].map((n) => ({ name: n, present: Boolean(ctx.get(n)) }))
  llm = await import(pathToFileURL(PACKAGES + '/dsh-llm/lib/index.js').href)
  if (typeof llm.createUserMessage !== 'function') throw new Error('dsh-llm did not export createUserMessage')

  const agentsById = new Map()
  let streamHook = null
  ctx.on('session/event', (session, event) => {
    const bucket = agentsById.get(session.id)
    if (bucket) bucket.events.push(event)
  })
  ctx.on('agent/assistant-stream', (payload) => {
    const a = payload && payload.agent
    if (a && streamHook && streamHook.agentId === a.id) streamHook.onFrame(payload.frame)
  })

  const mkUser = (text) => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const newAgent = async (sessionId) => {
    const bucket = { events: [] }
    agentsById.set(sessionId, bucket)
    const h = await ctx.agents.create({ sessionId, agentOptions: { provider: 'localfake', model: 'fake-1' }, meta: { cwd: WORK } })
    return { h, agent: h.agent, bucket }
  }
  const idle = async (agent, ms = 20000) => {
    let timer
    try {
      await Promise.race([agent.whenIdle(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('agent.whenIdle timeout after ' + ms + 'ms')), ms) })])
    } finally { clearTimeout(timer) }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const snapshot = (agent) => summarizeEvents(agent.session.snapshotEvents())

  // ---- S1: followup 基本形状 ----
  {
    plan = { name: 'S1-followup-basic', kind: 'text', text: 'REPLY-1' }
    planCall = 0
    const { h, agent, bucket } = await newAgent('probe-s1-followup')
    const msg = mkUser('PING-1')
    agent.followup(msg)
    await idle(agent)
    const events = snapshot(agent)
    const userEvents = events.filter((e) => e.type === 'user/message')
    const assistant = events.filter((e) => e.type === 'assistant/message')
    const turnEnd = events.filter((e) => e.type === 'turn/end')
    result.scenarios.S1_followup_basic = {
      sentMessage: { id: msg.id, role: msg.role, source: msg.source, text: 'PING-1' },
      streamCalls: wireCalls.filter((c) => c.scenario === 'S1-followup-basic'),
      events,
      checks: {
        userMessageSameId: userEvents.some((e) => e.data.id === msg.id && e.data.role === 'user' && e.data.source === 'user'),
        sameIdCountInLog: userEvents.filter((e) => e.data.id === msg.id).length,
        turnStartCount: events.filter((e) => e.type === 'turn/start').length,
        successfulTurnEnd: turnEnd.some((e) => e.data.reason && e.data.reason.kind === 'completed'),
        assistantTurnStep: assistant.map((e) => ({ turn: e.data.turn, step: e.data.step, interrupted: e.data.interrupted })),
        userMessageHasTurnStepFields: Object.prototype.hasOwnProperty.call(userEvents.find((e) => e.data.id === msg.id)?.data || {}, 'turn') || Object.prototype.hasOwnProperty.call(userEvents.find((e) => e.data.id === msg.id)?.data || {}, 'step'),
        compact: false,
      },
      eventCountObservedByPluginApi: bucket.events.length,
    }
    await h.dispose()
  }

  // ---- S2: send(next-step, wakeup=false) 不唤醒，随后 followup 才触发；两者同一步被 claim ----
  {
    plan = { name: 'S2-send-nonwaking', kind: 'text', text: 'REPLY-2' }
    planCall = 0
    const { h, agent } = await newAgent('probe-s2-send')
    const injectMsg = mkUser('CONTEXT-NONWAKING')
    const followMsg = mkUser('FOLLOWUP-WAKES')
    agent.send(injectMsg, 'next-step', false)
    await sleep(350)
    const afterSendBeforeWake = { status: agent.status, events: snapshot(agent) }
    agent.followup(followMsg)
    await idle(agent)
    const events = snapshot(agent)
    const userEvents = events.filter((e) => e.type === 'user/message')
    const stepIndexes = userEvents.map((e, i) => ({ id: e.data.id, seq: e.seq, source: e.data.source, preview: e.data.content[0] && e.data.content[0].preview }))
    result.scenarios.S2_send_nonwaking_then_followup = {
      sentMessage: { id: followMsg.id, text: 'FOLLOWUP-WAKES' },
      nonWakingSendMessage: { id: injectMsg.id, text: 'CONTEXT-NONWAKING', target: 'next-step', wakeup: false },
      afterSendBeforeWake,
      events,
      checks: {
        sendDidNotWake: !afterSendBeforeWake.events.some((e) => e.type === 'turn/start') && afterSendBeforeWake.status === 'idle',
        sendWasDurableBeforeWake: afterSendBeforeWake.events.some((e) => e.type === 'agent/inbox/spliced' && (e.data.inserted || []).some((m) => m.id === injectMsg.id)),
        bothUserMessagesLogged: userEvents.some((e) => e.data.id === injectMsg.id) && userEvents.some((e) => e.data.id === followMsg.id),
        sameStepClaimedTogether: (() => {
          const a = events.find((e) => e.type === 'user/message' && e.data.id === injectMsg.id)
          const b = events.find((e) => e.type === 'user/message' && e.data.id === followMsg.id)
          if (!a || !b) return false
          const steps = events.filter((e) => e.type === 'step/start' || e.type === 'step/end').filter((e) => e.seq < Math.max(a.seq, b.seq))
          return steps.length > 0 && steps[steps.length - 1].type === 'step/start' && steps[steps.length - 1].data.step === 1
        })(),
        orderOfUserMessages: stepIndexes,
        singleAssistantStep: events.filter((e) => e.type === 'assistant/message').map((e) => e.data.step),
      },
      streamCalls: wireCalls.filter((c) => c.scenario === 'S2-send-nonwaking'),
    }
    await h.dispose()
  }

  // ---- S3: 同一 turn 内两次 assistant/message（steer 触发第二步），成功 turn/end 在两者之后 ----
  {
    let firstArrivedResolve
    let releaseFirstResolve
    const firstArrived = new Promise((r) => { firstArrivedResolve = r })
    const releaseFirst = new Promise((r) => { releaseFirstResolve = r })
    plan = { name: 'S3-multi-step', kind: 'multi-step-hold', firstArrived: firstArrivedResolve, releaseFirst }
    planCall = 0
    const { h, agent } = await newAgent('probe-s3-multistep')
    const startMsg = mkUser('START-MULTI-STEP')
    const steerMsg = mkUser('STEER-NEXT-STEP')
    agent.followup(startMsg)
    await Promise.race([firstArrived, sleep(10000).then(() => { throw new Error('model request 1 never arrived') })])
    agent.steer(steerMsg)
    releaseFirstResolve()
    await idle(agent)
    const events = snapshot(agent)
    const assistants = events.filter((e) => e.type === 'assistant/message').map((e) => ({
      seq: e.seq, turn: e.data.turn, step: e.data.step,
      preview: (e.data.content.find((b) => b.type === 'text') || {}).preview,
      blockTypes: e.data.content.map((b) => b.type),
    }))
    const turnEnds = events.filter((e) => e.type === 'turn/end').map((e) => ({ seq: e.seq, ...e.data }))
    result.scenarios.S3_multistep_completed_turn = {
      messages: { start: startMsg.id, steer: steerMsg.id },
      events,
      checks: {
        assistantMessages: assistants,
        assistantCount: assistants.length,
        singleTurnNumber: [...new Set(assistants.map((a) => a.turn))],
        distinctSteps: [...new Set(assistants.map((a) => a.step))],
        assistantSeqsBeforeCompletedTurnEnd: turnEnds.length === 1 && turnEnds[0].reason.kind === 'completed' && assistants.every((a) => a.seq < turnEnds[0].seq),
        steerClaimedInSecondStep: (() => {
          const s = events.find((e) => e.type === 'user/message' && e.data.id === steerMsg.id)
          if (!s) return false
          const prevBoundary = events.filter((e) => (e.type === 'step/start' || e.type === 'step/end') && e.seq < s.seq).at(-1)
          return Boolean(prevBoundary && prevBoundary.type === 'step/start' && prevBoundary.data.step === 2)
        })(),
      },
      streamCalls: wireCalls.filter((c) => c.scenario === 'S3-multi-step'),
    }
    await h.dispose()
  }

  // ---- S4: 流中取消（有已送达前缀→assistant/message interrupted:true），未消费 pending inbox 被丢弃 ----
  {
    let partialSentResolve
    const partialSent = new Promise((r) => { partialSentResolve = r })
    plan = { name: 'S4-cancel', kind: 'cancel-mid-stream', partialSent: partialSentResolve }
    planCall = 0
    const { h, agent } = await newAgent('probe-s4-cancel')
    const startMsg = mkUser('START-CANCEL')
    const queuedMsg = mkUser('QUEUED-DISCARDED-ON-CANCEL')
    let cancelIssued = false
    let hookSawChunk = false
    const framesSeen = []
    streamHook = {
      agentId: agent.id,
      onFrame(frame) {
        if (!frame || typeof frame !== 'object') return
        if (frame.type === 'chunk') {
          const chunk = frame.chunk || {}
          framesSeen.push({ type: chunk.type || null, text: typeof chunk.text === 'string' ? preview(chunk.text, 40) : undefined })
          // 等第一段真实文本已被 assembler 接收（VISIBLE 到达）再取消：这样才有“已送达前缀”。
          if (!cancelIssued && chunk.type === 'text-delta' && String(chunk.text || '').includes('VISIBLE')) {
            hookSawChunk = true
            cancelIssued = true
            agent.followup(queuedMsg)
            agent.cancel({ kind: 'user' })
          }
        }
      },
    }
    agent.followup(startMsg)
    await Promise.race([partialSent, sleep(10000).then(() => { throw new Error('partial chunk never sent') })])
    await idle(agent)
    // 流事件没触发时兜底（理论上不会走到）。
    if (!cancelIssued) { agent.cancel({ kind: 'user' }); await idle(agent) }
    streamHook = null
    const events = snapshot(agent)
    const assistant = events.filter((e) => e.type === 'assistant/message')
    const turnEnds = events.filter((e) => e.type === 'turn/end')
    const queuedLog = events.filter((e) => e.type === 'user/message' && e.data.id === queuedMsg.id)
    result.scenarios.S4_cancel_mid_stream = {
      messages: { start: startMsg.id, queued: queuedMsg.id },
      events,
      checks: {
        hookSawChunk,
        framesSeenBeforeCancel: framesSeen,
        cancelIssuedByStreamHook: cancelIssued,
        assistantMessages: assistant.map((e) => ({ seq: e.seq, turn: e.data.turn, step: e.data.step, interrupted: e.data.interrupted, text: e.data.content.find((b) => b.type === 'text')?.preview })),
        interruptedAssistantMessagePresent: assistant.some((e) => e.data.interrupted === true),
        turnEndReasons: turnEnds.map((e) => e.data.reason),
        abortedByUser: turnEnds.some((e) => e.data.reason.kind === 'aborted' && e.data.reason.reason && e.data.reason.reason.kind === 'user'),
        queuedMessageNeverBecameUserMessage: queuedLog.length === 0,
        queuedWasAcceptedThenDiscarded: events.some((e) => e.type === 'agent/inbox/spliced' && (e.data.inserted || []).some((m) => m.id === queuedMsg.id)) && events.some((e) => e.type === 'agent/inbox/spliced' && e.data.target === 'next-turn' && e.data.outcome === 'canceled'),
        finalInboxLengths: { nextTurn: agent.inbox.nextTurn.length, nextStep: agent.inbox.nextStep.length },
        finalStatus: agent.status,
      },
      streamCalls: wireCalls.filter((c) => c.scenario === 'S4-cancel'),
    }
    await h.dispose()
  }

  // ---- S5: 自动压力压缩：第二轮 pre-step 内插入 compaction/* 与 surface replace 的 compact-checkpoint user/message ----
  {
    plan = { name: 'S5-compaction', kind: 'text', text: (index) => 'S5-RESPONSE-' + index }
    planCall = 0
    const { h, agent } = await newAgent('probe-s5-compaction')
    const firstMsg = mkUser('S5-FIRST-' + 'x'.repeat(6000))
    const secondMsg = mkUser('S5-SECOND-AFTER-COMPACTION')
    agent.followup(firstMsg)
    await idle(agent)
    const beforeSecond = snapshot(agent)
    agent.followup(secondMsg)
    await idle(agent)
    const events = snapshot(agent)
    const compEvents = events.filter((e) => e.type.startsWith('compaction/'))
    const checkpoints = events.filter((e) => e.type === 'user/message' && e.data.source === 'compact-checkpoint')
    const secondUser = events.find((e) => e.type === 'user/message' && e.data.id === secondMsg.id)
    result.scenarios.S5_compaction_pressure = {
      messages: { first: firstMsg.id, second: secondMsg.id },
      eventsBeforeSecond: beforeSecond.filter((e) => ['turn/start', 'turn/end', 'assistant/message', 'user/message'].includes(e.type)),
      events,
      checks: {
        compactionEventTypes: compEvents.map((e) => e.type),
        compactionStartEndIds: compEvents.filter((e) => e.type === 'compaction/start' || e.type === 'compaction/end').map((e) => ({ type: e.type, seq: e.seq, compactionId: e.data.compactionId, turn: e.data.turn })),
        compactionSummary: compEvents.filter((e) => e.type === 'compaction/summary').map((e) => ({ seq: e.seq, shadowedSeqs: e.data.shadowedSeqs, shadowRange: e.data.shadowedRange, shadowedTokenCount: e.data.shadowedTokenCount, summary: e.data.summary })),
        checkpointUserMessages: checkpoints.map((e) => ({ seq: e.seq, data: e.data, surfaceOp: e.surfaceOp, sourceEventSeqsCount: (e.sourceEventSeqs || []).length })),
        secondUserMessage: secondUser ? { seq: secondUser.seq, surfaceOp: secondUser.surfaceOp, data: secondUser.data } : null,
        surfaceNodesBeforeCompaction: beforeSecond.filter((e) => e.type === 'user/message').map((e) => e.seq),
        rawLogStillHasCompactedFirstMessage: events.some((e) => e.type === 'user/message' && e.data.id === firstMsg.id),
        assistantMessages: events.filter((e) => e.type === 'assistant/message').map((e) => ({ seq: e.seq, turn: e.data.turn, step: e.data.step, text: (e.data.content.find((b) => b.type === 'text') || {}).preview })),
        turnEnds: events.filter((e) => e.type === 'turn/end').map((e) => ({ seq: e.seq, ...e.data })),
      },
      liveSurfaceNodes: Array.from(agent.session.surface.nodes),
      streamCalls: wireCalls.filter((c) => c.scenario === 'S5-compaction'),
    }
    await h.dispose()
  }

  // ---- S6: dispose → resume（同进程从持久日志恢复）后重投同一 UserMessage 对象：DSH 是否去重 ----
  {
    plan = { name: 'S6-resume-replay', kind: 'text', text: (index) => 'S6-REPLY-' + index }
    planCall = 0
    const first = await newAgent('probe-s6-resume')
    const msg = mkUser('PERSIST-THEN-REPLAY')
    first.agent.followup(msg)
    await idle(first.agent)
    const beforeDispose = snapshot(first.agent)
    await first.h.dispose()
    const sessDir = join(HOME, 'sessions')
    const files = []
    const walk = (dir) => { for (const ent of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, ent.name); if (ent.isDirectory()) walk(p); else files.push({ path: p, size: statSync(p).size }) } }
    if (existsSync(sessDir)) walk(sessDir)
    const h2 = await ctx.agents.resume({ resumeSessionId: 'probe-s6-resume', agentOptions: { provider: 'localfake', model: 'fake-1' } })
    const resumed = h2.agent
    const afterResume = snapshot(resumed)
    let replayError = null
    try {
      resumed.followup(msg) // 同一对象、同一个 message.id
      await idle(resumed)
    } catch (error) { replayError = String(error && error.message ? error.message : error) }
    const afterReplay = snapshot(resumed)
    const userWithId = afterReplay.filter((e) => e.type === 'user/message' && e.data.id === msg.id)
    result.scenarios.S6_resume_and_replay_same_message = {
      sentMessage: { id: msg.id, text: 'PERSIST-THEN-REPLAY' },
      persistedFiles: files.filter((f) => /session\.v\d+\.jsonl/.test(f.path)).map((f) => ({ relativeToRunHome: f.path.slice(HOME.length + 1), size: f.size })),
      eventsBeforeDispose: beforeDispose.filter((e) => ['agent/inbox/spliced', 'turn/start', 'turn/end', 'user/message', 'assistant/message'].includes(e.type)),
      eventsAfterResumeBeforeReplay: afterResume.filter((e) => ['agent/inbox/spliced', 'turn/start', 'turn/end', 'user/message', 'assistant/message'].includes(e.type)),
      replayError,
      eventsAfterReplay: afterReplay,
      checks: {
        logSurvivedDisposeResume: afterResume.some((e) => e.type === 'user/message' && e.data.id === msg.id),
        replayAcceptedByDsh: replayError === null,
        sameMessageIdUserMessageCountAfterReplay: userWithId.length,
        sameMessageIdDeliveredInTwoTurns: userWithId.length >= 2 && new Set(userWithId.map((e) => e.seq)).size === userWithId.length,
        turnEnds: afterReplay.filter((e) => e.type === 'turn/end').map((e) => ({ seq: e.seq, ...e.data })),
        turnStartCountAfterReplay: afterReplay.filter((e) => e.type === 'turn/start').length,
      },
      streamCalls: wireCalls.filter((c) => c.scenario === 'S6-resume-replay'),
    }
    await h2.dispose()
  }

  result.endedAt = new Date().toISOString()
  result.ok = true
} catch (error) {
  result.ok = false
  result.error = { message: String(error && error.message ? error.message : error), stack: error && error.stack ? String(error.stack).slice(0, 3000) : undefined }
} finally {
  await cleanup()
  try { if (handle && typeof handle.shutdown === 'function') await handle.shutdown() } catch { /* 已随进程退出 */ }
}

const text = JSON.stringify(result, null, 2) + '\n'
if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(OUT, text, 'utf8')
}
process.stdout.write('PROBE_RESULT ' + JSON.stringify({
  ok: result.ok,
  out: OUT || null,
  runtime: { dsh: result.runtime && result.runtime.dshPackage, agentLoop: result.runtime && result.runtime.agentLoop, electron: result.runtime && result.runtime.electron, node: result.runtime && result.runtime.node },
  scenarioChecks: Object.fromEntries(Object.entries(result.scenarios).map(([k, v]) => [k, v.checks])),
  error: result.error && result.error.message,
}) + '\n')
process.exit(result.ok ? 0 : 1)
