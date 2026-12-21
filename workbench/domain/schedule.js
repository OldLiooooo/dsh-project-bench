// workbench/domain/schedule.js
// ADR-0010 §4.3 + ADR-0016 T26：日程 cron 解析与触发时间计算（纯函数，最小粒度分钟）。
// 支持 5 段：分 时 日 月 周；字段语法 *、*/n、a-b、a-b/n、逗号列表。
// 时区：IANA timezone 生效；夏令时缺失的墙钟时刻跳过，重复的墙钟时刻只取第一次（只触发一次）。

import { createHash } from 'node:crypto'

function parseNumber(text, min, max, field) {
  if (!/^\d+$/.test(text)) throw new Error('cron ' + field + ' 字段含非法值：' + text)
  const n = Number(text)
  if (n < min || n > max) throw new Error('cron ' + field + ' 超出范围 ' + min + '-' + max + '：' + text)
  return n
}

function parseField(expr, min, max, field, options = {}) {
  const out = new Set()
  const parts = String(expr).split(',')
  if (parts.length === 0) throw new Error('cron ' + field + ' 字段为空')
  for (const raw of parts) {
    const part = raw.trim()
    if (!part) throw new Error('cron ' + field + ' 字段为空')
    let range = null
    let step = 1
    const slash = part.split('/')
    if (slash.length > 2) throw new Error('cron ' + field + ' 步长语法非法：' + part)
    if (slash.length === 2) {
      if (!/^\d+$/.test(slash[1]) || Number(slash[1]) <= 0) throw new Error('cron ' + field + ' 步长必须为正整数：' + part)
      step = Number(slash[1])
      range = slash[0]
    } else {
      range = slash[0]
    }
    let lo, hi
    if (range === '*') { lo = min; hi = max } else if (range.includes('-')) {
      const [a, b] = range.split('-')
      if (b === undefined) throw new Error('cron ' + field + ' 范围非法：' + part)
      lo = parseNumber(a, min, max, field); hi = parseNumber(b, min, max, field)
      if (lo > hi) throw new Error('cron ' + field + ' 范围倒置：' + part)
    } else {
      lo = parseNumber(range, min, max, field); hi = lo
    }
    for (let v = lo; v <= hi; v += step) {
      if (options.wrapSunday && v === 7) out.add(0)
      else out.add(v)
    }
  }
  return out
}

/** 解析 5 段 cron 表达式；非法抛错。 */
export function parseCron(expr) {
  const fields = String(expr || '').trim().split(/\s+/)
  if (fields.length !== 5) throw new Error('cron 需要 5 段（分 时 日 月 周）：' + String(expr || ''))
  return {
    minute: parseField(fields[0], 0, 59, 'minute'),
    hour: parseField(fields[1], 0, 23, 'hour'),
    dom: parseField(fields[2], 1, 31, 'day-of-month'),
    month: parseField(fields[3], 1, 12, 'month'),
    dow: parseField(fields[4], 0, 7, 'day-of-week', { wrapSunday: true }),
    domRestricted: fields[2] !== '*',
    dowRestricted: fields[4] !== '*',
  }
}

export function isValidCron(expr) {
  try { parseCron(expr); return true } catch { return false }
}

function dayMatches(cron, year, month, day) {
  if (!cron.month.has(month)) return false
  const domOk = cron.dom.has(day)
  const dowOk = cron.dow.has(new Date(Date.UTC(year, month - 1, day)).getUTCDay())
  // 标准 cron：日与周都受限时满足其一即可；其一为 * 则看另一个。
  return (!cron.domRestricted && !cron.dowRestricted) ? true
    : (!cron.domRestricted) ? dowOk
      : (!cron.dowRestricted) ? domOk
        : (domOk || dowOk)
}

/**
 * 旧签名（UTC）：下一次触发时间（ISO 字符串）；maxYears 年内无匹配返回 null。
 * @param {string} expr 5 段 cron
 * @param {Date|string} from 起始时间
 */
export function nextCronOccurrence(expr, from = new Date(), maxYears = 5) {
  const cron = parseCron(expr)
  const base = from instanceof Date ? from : new Date(from)
  if (Number.isNaN(base.getTime())) throw new Error('nextCronOccurrence 起始时间非法')
  // 严格晚于 from：从下一分钟开始（整分钟）
  const start = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), base.getUTCHours(), base.getUTCMinutes(), 0, 0))
  start.setUTCMinutes(start.getUTCMinutes() + 1)
  const limitYear = start.getUTCFullYear() + maxYears
  for (let d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())); d.getUTCFullYear() <= limitYear; d.setUTCDate(d.getUTCDate() + 1)) {
    if (!dayMatches(cron, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())) continue
    for (const hour of [...cron.hour].sort((a, b) => a - b)) {
      for (const minute of [...cron.minute].sort((a, b) => a - b)) {
        const candidate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, minute, 0, 0))
        if (candidate.getTime() >= start.getTime()) return candidate.toISOString()
      }
    }
  }
  return null
}

// ---- IANA 时区 / DST 支持 ----
const formatters = new Map()
function formatterFor(timeZone, locale = 'en-US') {
  const key = locale + '|' + timeZone
  let f = formatters.get(key)
  if (!f) {
    f = new Intl.DateTimeFormat(locale, { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    formatters.set(key, f)
  }
  return f
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return false
  const tz = timeZone.trim()
  // 只接受 IANA 名称/别名；拒绝 "+08:00" 这类固定偏移（它们没有夏令时规则，不是 IANA 时区）。
  if (/^[+-]/.test(tz)) return false
  try { formatterFor(tz).format(new Date(0)); return true } catch { return false }
}

/** 规范化 IANA 时区名（例如 utc → UTC），非法抛错。 */
export function normalizeTimeZone(timeZone) {
  const tz = String(timeZone === undefined || timeZone === null ? '' : timeZone).trim()
  if (!tz || !isValidTimeZone(tz)) throw new Error('无效的 IANA 时区：' + String(timeZone))
  const resolved = formatterFor(tz).resolvedOptions().timeZone
  return resolved || tz
}

function localParts(ms, timeZone) {
  const parts = {}
  for (const part of formatterFor(timeZone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour) % 24, minute: Number(parts.minute), second: Number(parts.second || 0),
  }
}

function zoneOffsetMs(ms, timeZone) {
  const p = localParts(ms, timeZone)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms
}

/** 某个本地墙钟时间对应的 UTC 瞬间（升序）。空数组 = DST 缺失时刻；两个值 = 回拨重复时刻。 */
export function zonedWallTimeToUtc(year, month, day, hour, minute, timeZone) {
  const tz = normalizeTimeZone(timeZone)
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  const offsets = new Set()
  for (const probe of [guess - 36 * 3600000, guess, guess + 36 * 3600000]) offsets.add(zoneOffsetMs(probe, tz))
  const matches = new Set()
  for (const off of offsets) {
    const candidate = guess - off
    const p = localParts(candidate, tz)
    if (p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute) matches.add(candidate)
  }
  return [...matches].sort((a, b) => a - b)
}

/**
 * 时区感知的下一次触发（严格晚于 from）。
 * - 春季缺失的本地时刻（如 02:30 不存在）整个跳过；
 * - 秋季重复的本地时刻只取第一次出现的 UTC 瞬间，因此同一墙钟时刻只触发一次；
 * - 返回 ISO UTC 字符串；无匹配返回 null。
 */
export function nextZonedCronOccurrence(expr, from = new Date(), timeZone = 'UTC', maxYears = 5) {
  const cron = parseCron(expr)
  const tz = normalizeTimeZone(timeZone)
  const base = from instanceof Date ? from : new Date(from)
  if (Number.isNaN(base.getTime())) throw new Error('nextZonedCronOccurrence 起始时间非法')
  const startLocal = localParts(base.getTime(), tz)
  const startDay = Date.UTC(startLocal.year, startLocal.month - 1, startLocal.day)
  const hours = [...cron.hour].sort((a, b) => a - b)
  const minutes = [...cron.minute].sort((a, b) => a - b)
  const maxDays = Math.ceil(maxYears * 366.25) + 2
  for (let offset = 0; offset <= maxDays; offset += 1) {
    const d = new Date(startDay + offset * 86400000)
    const year = d.getUTCFullYear(); const month = d.getUTCMonth() + 1; const day = d.getUTCDate()
    if (!dayMatches(cron, year, month, day)) continue
    for (const hour of hours) {
      for (const minute of minutes) {
        const instants = zonedWallTimeToUtc(year, month, day, hour, minute, tz)
        if (instants.length === 0) continue // DST 缺失时刻：跳过
        const first = instants[0] // 重复时刻只触发一次（第一次）
        if (first > base.getTime()) return new Date(first).toISOString()
      }
    }
  }
  return null
}

/** 便捷包装：timeZone 规范化为 UTC 时走旧 UTC 计算，否则走时区感知计算。 */
export function nextScheduleOccurrence(expr, from = new Date(), timeZone = 'UTC', maxYears = 5) {
  const tz = normalizeTimeZone(String(timeZone || 'UTC').trim() || 'UTC')
  return tz === 'UTC' ? nextCronOccurrence(expr, from, maxYears) : nextZonedCronOccurrence(expr, from, tz, maxYears)
}

/**
 * 计划版本：只由可执行计划字段决定（不含 status/nextRunAt 等运行态）。
 * 触发事务内重新读取计划并重算版本；与选取到期项时的版本不同即拒绝提交（编辑/暂停/撤销重核的一部分）。
 */
export function schedulePlanVersion(schedule) {
  const s = schedule || {}
  const kind = s.kind === 'cron' ? 'cron' : 'once'
  const plan = {
    name: s.name === undefined || s.name === null ? '' : String(s.name),
    botId: s.botId === undefined || s.botId === null ? '' : String(s.botId),
    channelId: s.channelId ? String(s.channelId) : null,
    prompt: s.prompt === undefined || s.prompt === null ? '' : String(s.prompt),
    kind,
    cron: kind === 'cron' ? String(s.cron || '').trim().replace(/\s+/g, ' ') : null,
    runAt: kind === 'once' ? String(s.runAt || '') : null,
    timezone: String(s.timezone || 'UTC').trim() || 'UTC',
    highImpact: s.highImpact === true,
    backlogLimit: Number.isFinite(Number(s.backlogLimit)) ? Number(s.backlogLimit) : 100,
  }
  return 'sp1_' + createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 24)
}

/** 枚举 (fromExclusive, toInclusive] 内的触发时刻（UTC ISO，升序），受 maxIterations 上限保护。 */
export function cronOccurrencesBetween(expr, fromExclusive, toInclusive, timeZone = 'UTC', maxIterations = 5000) {
  const out = []
  let cursor = fromExclusive instanceof Date ? fromExclusive : new Date(fromExclusive)
  const end = toInclusive instanceof Date ? toInclusive : new Date(toInclusive)
  if (Number.isNaN(cursor.getTime()) || Number.isNaN(end.getTime())) throw new Error('cronOccurrencesBetween 时间非法')
  for (let i = 0; i < maxIterations; i += 1) {
    const next = nextScheduleOccurrence(expr, cursor, timeZone)
    if (!next) break
    const ms = new Date(next).getTime()
    if (ms > end.getTime()) break
    out.push(next)
    cursor = new Date(ms)
  }
  return out
}
