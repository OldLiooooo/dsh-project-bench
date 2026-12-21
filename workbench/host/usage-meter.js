// 速率计量（2026-12-10）：回答「现在有几个会话在跑、各自用什么渠道/模型、RPM / TPM 多少」。
//
// 为什么在插件里算而不是读平台：DSH 的 sessions 投影不带速率，也没有 rate-limit 读数接口
// （在 @deepseek-ai 的类型里搜 rpm/tpm/rateLimit 都是空的）。而 assistant/message 事件带
// usage（输入 / 缓存读 / 缓存写 / 输出），request/context 带给模型窗口 —— 这两样已经够算
// 「观测到的」RPM / TPM 了。
//
// 口径（必须写在代码里，否则没人能复核这两个数）：
//   RPM = 最近 60 秒内该会话产生的 assistant/message 条数（≈ 模型请求数；一次请求一条回复）
//   TPM = 最近 60 秒内这些消息的 token 之和（输入 + 缓存读 + 缓存写 + 输出）
// 这是**观测值**，不是配额。配额由 provider/账号决定，插件读不到，也不会假装知道。
//
// 存储：纯内存、滚动窗口。写库是纯写放大（每一步都变），重启后从零开始算 —— 与上下文压力
// 同一取舍（见 pm-rotation.js 的 noteUsage）。
const WINDOW_MS = 60 * 1000
const RETENTION_MS = 5 * 60 * 1000
const MAX_SESSIONS = 200
const MAX_SAMPLES_PER_SESSION = 2000

const samples = new Map()

function tokenTotal(usage) {
  if (!usage || typeof usage !== 'object') return 0
  const pick = (key) => { const n = Number(usage[key]); return Number.isFinite(n) && n > 0 ? n : 0 }
  return pick('inputTokens') + pick('cacheReadTokens') + pick('cacheWriteTokens') + pick('outputTokens')
}

/**
 * usage 是否带有可读的数值字段（ADR-0017 T29：缺用量 = unknown，不能显示为 0）。
 * 显式写 0 是已知的 0；缺字段/null/非数值才是 unknown。
 */
export function usageKnown(usage) {
  if (!usage || typeof usage !== 'object') return false
  const keys = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'totalTokens', 'tokens']
  return keys.some((key) => usage[key] !== undefined && usage[key] !== null && usage[key] !== '' && Number.isFinite(Number(usage[key])) && Number(usage[key]) >= 0)
}

/** 记录一次模型回合（assistant/message 带 usage）。缺 usage 的回合记为 unknown，不计作 0 token。 */
export function recordTurn(dshSessionId, usage, at) {
  if (typeof dshSessionId !== 'string' || dshSessionId === '') return
  const tokens = tokenTotal(usage)
  const unknown = !usageKnown(usage)
  const stamp = Number.isFinite(at) ? Number(at) : Date.now()
  let list = samples.get(dshSessionId)
  if (!list) {
    if (samples.size >= MAX_SESSIONS) {
      const oldest = samples.keys().next().value
      if (oldest !== undefined) samples.delete(oldest)
    }
    list = []
    samples.set(dshSessionId, list)
  }
  list.push({ at: stamp, tokens: tokens, unknown: unknown })
  if (list.length > MAX_SAMPLES_PER_SESSION) list.splice(0, list.length - MAX_SAMPLES_PER_SESSION)
}

/** 丢掉过期样本（只在读/写路径顺带调用，不开定时器 —— 插件不该为一个计数常驻 timer）。 */
export function prune(now) {
  const cutoff = (Number.isFinite(now) ? Number(now) : Date.now()) - RETENTION_MS
  for (const [key, list] of samples) {
    let cut = 0
    while (cut < list.length && list[cut].at < cutoff) cut += 1
    if (cut > 0) list.splice(0, cut)
    if (list.length === 0) samples.delete(key)
  }
}

/**
 * 某会话最近 60 秒的观测速率。
 * @returns {{rpm:number, tpm:number, turns:number, tokens:number, lastAt:number|null}}
 */
export function ratesOf(dshSessionId, now) {
  const stamp = Number.isFinite(now) ? Number(now) : Date.now()
  const list = samples.get(dshSessionId)
  if (!Array.isArray(list) || list.length === 0) return { rpm: 0, tpm: 0, turns: 0, tokens: 0, lastAt: null, unknownTurns: 0, usageComplete: true }
  const from = stamp - WINDOW_MS
  // 注意：不能「从尾部往前扫，遇到旧样本就 break」——样本可能是乱序到达的
  // （重连补发、并发子会话），一 break 就会把窗口内的样本一起丢掉。
  // 列表有上限（MAX_SAMPLES_PER_SESSION），全量扫一遍的代价可以忽略。
  let turns = 0
  let tokens = 0
  let lastAt = null
  let unknownTurns = 0
  for (let i = 0; i < list.length; i += 1) {
    const sample = list[i]
    if (lastAt === null || sample.at > lastAt) lastAt = sample.at
    if (sample.at < from || sample.at > stamp) continue
    turns += 1
    tokens += sample.tokens
    if (sample.unknown) unknownTurns += 1
  }
  // tpm 只合计已知样本；unknownTurns>0 时 usageComplete=false —— 调用方不能把 tpm 当作完整用量（更不能把未知当 0）。
  return { rpm: turns, tpm: tokens, turns: turns, tokens: tokens, lastAt: lastAt, unknownTurns: unknownTurns, usageComplete: unknownTurns === 0 }
}

/** 全部会话的速率快照（给 /snapshot 用）。key = dshSessionId。 */
export function ratesSnapshot(now) {
  const stamp = Number.isFinite(now) ? Number(now) : Date.now()
  prune(stamp)
  const out = {}
  for (const key of samples.keys()) {
    const rate = ratesOf(key, stamp)
    if (rate.rpm > 0 || rate.tpm > 0 || rate.unknownTurns > 0) out[key] = { rpm: rate.rpm, tpm: rate.tpm, lastAt: rate.lastAt, unknownTurns: rate.unknownTurns }
  }
  return out
}

/** 测试用：清空（生产路径不需要）。 */
export function resetMeter() {
  samples.clear()
}

export const METER_WINDOW_MS = WINDOW_MS
// ---------------------------------------------------------------------------
// 渠道归并（2026-12-10）：用户要看的不是「每个会话」，而是「每条上游渠道现在多快」。
//
// 为什么按渠道而不是按会话：限速是**上游按渠道/账号**算的，不是按会话算的。
// 三个会话共用 workbuddy 的额度，逐个看会话反而看不出「这条渠道快撞顶了」。
//
// provider 是 DSH 注册的 id（实测：workbuddy / workbuddy-global / volcengine /
// deepseek-account / trae / qoder）。映射表只做展示层缩写，未知 provider 原样显示 ——
// 猜一个假别名比显示英文 id 更糟。
const CHANNELS = [
  { id: 'workbuddy', code: 'wkb', label: 'workbuddy', aliases: ['workbuddy'] },
  { id: 'workbuddy-global', code: 'wkb-g', label: 'workbuddy-global', aliases: ['workbuddy-global'] },
  { id: 'volcengine', code: 'ark', label: '火山方舟', aliases: ['volcengine', 'llm-volcengine'] },
  { id: 'deepseek-account', code: 'ds-a', label: 'DeepSeek 账号', aliases: ['deepseek-account', 'deepseek'] },
  { id: 'trae', code: 'trae', label: 'trae', aliases: ['trae'] },
  { id: 'qoder', code: 'qoder', label: 'qoder', aliases: ['qoder'] },
]

const ALIAS_TO_CHANNEL = (() => {
  const map = new Map()
  for (const channel of CHANNELS) for (const alias of channel.aliases) map.set(alias, channel.id)
  return map
})()

/**
 * provider → 渠道 id。未知 provider 返回它自己（不猜、不丢）。
 * @param {string|undefined|null} provider
 * @returns {string}
 */
export function channelOfProvider(provider) {
  const value = typeof provider === 'string' ? provider.trim() : ''
  if (value === '') return 'unknown'
  return ALIAS_TO_CHANNEL.get(value) || value
}

/** 渠道展示元信息（code / label）。未知渠道原样返回 id 作为两者。 */
export function channelMeta(channelId) {
  const id = typeof channelId === 'string' && channelId !== '' ? channelId : 'unknown'
  const found = CHANNELS.find((channel) => channel.id === id)
  if (found) return { id: found.id, code: found.code, label: found.label }
  if (id === 'unknown') return { id: 'unknown', code: '?', label: '未记录渠道' }
  return { id: id, code: id, label: id }
}

/**
 * 按渠道聚合会话速率。
 *
 * @param {Array<{provider?:string, bench?:string, rpm?:number, tpm?:number}>} rows 每个会话一行
 * @param {(channelId:string) => ({rpm?:number,tpm?:number}|undefined)} [limitOf] 可选：该渠道配置的上限
 * @returns {{channels:Array<{id:string,code:string,label:string,sessions:number,rpm:number,tpm:number,models:string[],limit:object|null}>, totals:{sessions:number,rpm:number,tpm:number}}}
 */
export function aggregateByChannel(rows, limitOf) {
  const list = Array.isArray(rows) ? rows : []
  const buckets = new Map()
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    const channelId = channelOfProvider(row.provider)
    let bucket = buckets.get(channelId)
    if (!bucket) {
      const meta = channelMeta(channelId)
      bucket = { id: meta.id, code: meta.code, label: meta.label, sessions: 0, rpm: 0, tpm: 0, unknownTurns: 0, usageComplete: true, models: [] }
      buckets.set(channelId, bucket)
    }
    bucket.sessions += 1
    bucket.rpm += Number(row.rpm) || 0
    bucket.tpm += Number(row.tpm) || 0
    const unknown = Number(row.unknownTurns) || 0
    if (unknown > 0) { bucket.unknownTurns += unknown; bucket.usageComplete = false }
    if (row.model && !bucket.models.includes(row.model)) bucket.models.push(row.model)
  }
  const channels = Array.from(buckets.values()).map((bucket) => {
    let limit = null
    try {
      const raw = typeof limitOf === 'function' ? limitOf(bucket.id) : undefined
      if (raw && typeof raw === 'object') {
        const rpm = Number(raw.rpm)
        const tpm = Number(raw.tpm)
        if ((Number.isFinite(rpm) && rpm > 0) || (Number.isFinite(tpm) && tpm > 0)) {
          limit = {
            rpm: Number.isFinite(rpm) && rpm > 0 ? rpm : null,
            tpm: Number.isFinite(tpm) && tpm > 0 ? tpm : null,
          }
        }
      }
    } catch (error) { limit = null }
    return Object.assign(bucket, { limit: limit })
  }).sort(function (left, right) { return right.sessions - left.sessions || right.rpm - left.rpm })
  const totals = channels.reduce(function (acc, channel) {
    return { sessions: acc.sessions + channel.sessions, rpm: acc.rpm + channel.rpm, tpm: acc.tpm + channel.tpm, unknownTurns: acc.unknownTurns + channel.unknownTurns, usageComplete: acc.usageComplete && channel.usageComplete }
  }, { sessions: 0, rpm: 0, tpm: 0, unknownTurns: 0, usageComplete: true })
  return { channels: channels, totals: totals }
}

