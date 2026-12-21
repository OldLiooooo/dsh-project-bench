// workbench/memory/render.js
// ADR-0009 §9.4（冻结 soul + core 渲染快照；字符硬上限）、§9.1（可信状态标注）；
// ADR-0012（M3：verified 显示来源与复核、inferred 标明推断；stale/disputed/失效来源退出常驻）。
// 层：memory — 常驻记忆渲染与截断。

import { DEFAULT_STANDING_LIMITS, MIN_STANDING_LIMIT, MAX_STANDING_LIMIT } from './constants.js'

function charCount(text) {
  let n = 0
  for (const _c of String(text || '').trimEnd()) n += 1
  return n
}

/** 解析并校验每 Bot 的上限配置；非法值回退默认。 */
export function resolveLimits(config) {
  const pick = (value, fallback) => {
    const n = Number(value)
    return Number.isInteger(n) && n >= MIN_STANDING_LIMIT && n <= MAX_STANDING_LIMIT ? n : fallback
  }
  const raw = config && typeof config === 'object' ? config : {}
  return {
    soul: pick(raw.soul, DEFAULT_STANDING_LIMITS.soul),
    coreMemory: pick(raw.coreMemory, DEFAULT_STANDING_LIMITS.coreMemory),
  }
}

/** 状态标注：verified=已复核；inferred=推断；stale/disputed 标明原因（常驻渲染通常已排除它们）。 */
export function stateLabelOf(state) {
  switch (String(state || 'inferred')) {
    case 'verified': return '已复核（verified）'
    case 'inferred': return '推断（inferred，未复核）'
    case 'stale': return '已过期（stale，需复核）'
    case 'disputed': return '有争议（disputed，需复核）'
    default: return '推断（inferred，未复核）'
  }
}

function formatSource(source) {
  if (!source || typeof source !== 'object') return String(source || '')
  let text = String(source.kind || 'source') + ':' + String(source.id || '')
  if (source.version !== undefined && source.version !== null) text += '@v' + source.version
  if (source.sha) text += '#' + String(source.sha).slice(0, 12)
  return text
}

/** 渲染一条常驻条目的元数据行（不含正文）。 */
export function metaLineOf(meta) {
  const m = meta && typeof meta === 'object' ? meta : {}
  const state = String(m.state || 'inferred')
  const bits = [stateLabelOf(state)]
  if (m.version !== undefined && m.version !== null) bits.push('v' + m.version)
  if (m.entryRevision !== undefined && m.entryRevision !== null) bits.push('修订 ' + m.entryRevision)
  if (state === 'verified') {
    bits.push('复核人：' + (m.reviewedBy || '未记录'))
    if (m.reviewedAt) bits.push('复核时间：' + m.reviewedAt)
  } else if (state === 'inferred') {
    bits.push('推断内容，引用前请核实')
  }
  if (m.statusReason) bits.push('原因：' + m.statusReason)
  const sources = Array.isArray(m.sources) ? m.sources : []
  if (sources.length > 0) bits.push((state === 'verified' ? '来源：' : '参考来源：') + sources.map(formatSource).join('、'))
  else if (state === 'verified') bits.push('来源：未注明')
  return '［' + bits.join('｜') + '］'
}

function renderSection(title, file, body, limit, meta) {
  const chars = [...String(body || '').trimEnd()]
  const count = chars.length
  const percent = limit > 0 ? Math.round((count / limit) * 100) : 0
  const header = `## ${title} (${file}) [${percent}% — ${count}/${limit} chars]`
  const metaLine = meta ? '\n' + metaLineOf(meta) : ''
  if (count <= limit) return `${header}${metaLine}\n\n${chars.join('')}`
  return `${header}${metaLine}\n\n${chars.slice(0, limit).join('')}\n\n[已截断：${file} 有 ${count} 字符，超过 ${limit} 字符上限，请整理；完整内容仍在记忆存储中。]`
}

/**
 * 渲染常驻记忆（soul + core）。
 * @param {{soul?:{content:string,version?:number,state?:string,entryRevision?:number,reviewedBy?:string,reviewedAt?:string,sources?:Array}, core?:{...}}} standing
 * @param {object} limits {soul, coreMemory}
 * @returns {{text:string, sections:Array, usage:Array, truncated:boolean, standing:boolean}}
 */
export function renderStandingPrompt(standing, config) {
  const limits = resolveLimits(config)
  const sections = []
  const usage = []
  const describe = (file, item, limit, role) => {
    if (!item || String(item.content || '').trim().length === 0) return
    const meta = {
      version: item.version, entryRevision: item.entryRevision, state: item.state || 'inferred',
      reviewedBy: item.reviewedBy, reviewedAt: item.reviewedAt, statusReason: item.statusReason, sources: item.sources || [],
    }
    const count = charCount(item.content)
    const truncated = count > limit
    sections.push(renderSection(file === 'soul' ? 'Soul' : 'Core Memory', file, item.content, limit, meta))
    usage.push({
      path: file, role, chars: count, limit, version: item.version, state: meta.state,
      entryRevision: item.entryRevision, contentHash: item.contentHash, entryId: item.entryId,
      reviewedBy: item.reviewedBy, reviewedAt: item.reviewedAt, statusReason: item.statusReason,
      sources: item.sources || [], truncated,
    })
  }
  if (standing && standing.soul) describe('soul', standing.soul, limits.soul, 'soul')
  if (standing && standing.core) describe('core', standing.core, limits.coreMemory, 'coreMemory')
  return {
    text: sections.join('\n\n'),
    sections,
    usage,
    truncated: usage.some((u) => u.chars > u.limit),
    standing: usage.length > 0,
  }
}
