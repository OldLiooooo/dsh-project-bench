// 交接渲染（ADR-0005 §2.7）：10 节模板。
//
// 为什么要有这么多节：第一版只写了「当前状态 + 上一任的话」，实测用户一眼指出
// 「太简陋」。真正让下一个 PM 接得住的，不是进度数字（DB 随时能查），而是：
//   §1 用户的硬约束  §2 未兑现的承诺  §4 依赖链  §5 已作废的结论
//   §7 决策史（为什么这么定、被否了什么）  §8 已知坑  §10 不要做
// 这七节**DB 推不出来**，只有上一任写得出来 —— 所以它们是模板的主体，
// 而 §0/§3/§6 由项目库确定性填充（不靠自述，防美化）。
//
// 一个关键取舍：文档写全（可达数 KB），**注入只给摘要**。
// 每会话 2k token 的预算是硬约束，把整篇交接塞进 L2 会把上下文顶爆并触发降级。
// 所以 L2 里放「§0 + §1/§2/§9/§10 的头几条 + doc_get 指针」，全文靠 doc_get 取。

/** 交接正文总长上限（文档层面）。再长请拆到 ADR/文档里。 */
export const HANDOVER_TEXT_MAX = 2000
/** L2 注入的摘要字符预算。 */
export const HANDOVER_PREVIEW_MAX = 1000

function oneLine(value, limit) {
  const text = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim()
  if (text.length <= limit) return text
  return text.slice(0, limit - 1) + '…'
}

function asList(value) {
  if (Array.isArray(value)) return value.map(function (item) { return String(item === undefined || item === null ? '' : item).trim() }).filter(Boolean)
  if (typeof value === 'string' && value.trim()) return value.split(/\r?\n/).map(function (line) { return line.replace(/^[-*·]\s*/, '').trim() }).filter(Boolean)
  return []
}

function section(lines, index, title, bodyLines, emptyHint) {
  lines.push('')
  lines.push('## ' + index + '. ' + title)
  if (bodyLines && bodyLines.length > 0) for (const line of bodyLines) lines.push(line)
  else lines.push(emptyHint || '（未写）')
}

/**
 * 渲染 10 节交接。
 * @param {object} facts collectFacts 的结果
 * @param {object} input {at, fromName, rotation, reason, sections:{...}}
 */
export function renderHandover(facts, input = {}) {
  const at = (input.at || new Date().toISOString()).replace('T', ' ').slice(0, 16)
  const sec = input.sections && typeof input.sections === 'object' ? input.sections : {}
  const legacyText = typeof input.text === 'string' ? input.text.trim() : ''
  const rotation = Number.isFinite(Number(input.rotation)) ? Number(input.rotation) : undefined
  const lines = []

  lines.push('# PM 交接' + (rotation ? ' v' + rotation : '') + ' — ' + at + (input.fromName ? ' — 上一任 ' + input.fromName : ''))

  // §0 一句话：用户的模板里这一段是「阶段 + 三套判据 + 进度 + 在飞会话数」。
  // 可由项目库算的部分自动填，PM 只需要补「一句话判断」。
  const autoStatus = [
    facts.stage || '（未初始化阶段）',
    '进度 ' + (facts.progress || '（无切片）'),
    '在办 ' + (facts.slices.inFlight || 0) + '｜阻塞 ' + (facts.slices.blocked || 0),
    String(facts.sessions.length) + ' 个会话在跑',
  ].join('｜')
  const statusLine = typeof sec.status === 'string' && sec.status.trim() ? sec.status.trim() : ''
  section(lines, 0, '一句话', [
    '> ' + (statusLine || '（上一任没写一句话判断）'),
    of(autoStatus),
  ].filter(Boolean))

  // §1 硬约束：★ 最重要。原文照抄，不要改写 —— 改写会丢掉语气与边界。
  // 但只放**长期**约束：一次性操作指令写进这里，下一个 PM 会当成长期禁令（实测 2026-12-09：
  // 交接里写了「写完停手、不要派新会话」，新 PM 因此变得畏手畏脚）。
  section(lines, 1, '用户的硬约束（★最重要，DB 推不出来，必须逐条抄原文）', asList(sec.constraints).map(function (item) { return '- ' + item }),
    '（未写。⚠ 下一个 PM 会因此重复踩坑，请务必补上用户说过的话。）')

  // §2 未兑现的承诺
  section(lines, 2, '未兑现的承诺（我答应的，没做完）', asList(sec.promises).map(function (item) { return '- ' + item }),
    '（无，或上一任没写）')

  // §3 在飞会话：DB 推导 + PM 补充「我到底交代了什么」
  const sessionLines = []
  if (facts.sessions.length > 0) {
    for (const session of facts.sessions) {
      sessionLines.push('- ' + session.name + '（' + (session.role || session.kind) + (session.liveness ? '｜' + session.liveness : '') + '）')
    }
  }
  for (const item of asList(sec.inFlight)) sessionLines.push('- ' + item)
  if (sessionLines.length === 0) sessionLines.push('当前 0 个。上一轮全部收工，无遗留会话。')
  section(lines, 3, '在飞会话（每条写「我到底交代了什么」）', sessionLines)

  // §4 依赖链
  section(lines, 4, '依赖链（谁欠谁）', asList(sec.depends).map(function (item) { return '- ' + item }), '（未写）')

  // §5 已作废的结论：这条最防「用旧数字做新判断」
  section(lines, 5, '已作废的结论（不要再用）', asList(sec.obsolete).map(function (item) { return '- ' + item }), '（无）')

  // §6 判据与口径：DB 只能给阶段/门禁，判据是决议，必须 PM 写
  section(lines, 6, '判据与口径（当前生效）', asList(sec.criteria).map(function (item) { return '- ' + item }), '（未写）')

  // §7 决策史：为什么这么定 + 被否的方案
  section(lines, 7, '决策史（为什么这么定，被否的方案）', asList(sec.decisions).map(function (item) { return '- ' + item }), '（未写）')

  // §8 已知坑
  section(lines, 8, '已知坑（会重复咬人）', asList(sec.pitfalls).map(function (item) { return '- ' + item }), '（无）')

  // §9 下一步（按边际价值，含 resume 条件）
  section(lines, 9, '下一步（按边际价值，含 resume 条件）', asList(sec.next).map(function (item, index) { return (index + 1) + '. ' + item }), '（未写）')

  // §10 不要做
  section(lines, 10, '不要做', asList(sec.dont).map(function (item) { return '- ' + item }), '（未写）')

  // 待决策：DB 事实，单列在末尾（不属于 10 节，但下一个 PM 必须看见）
  if (facts.decisions.length > 0) {
    lines.push('')
    lines.push('## 附：待决策（项目库实时）')
    for (const decision of facts.decisions) lines.push('- ' + decision.title + '｜' + decision.question)
  }

  if (legacyText) {
    lines.push('')
    lines.push('## 附：上一任补充')
    lines.push(legacyText.length > HANDOVER_TEXT_MAX ? legacyText.slice(0, HANDOVER_TEXT_MAX) + '\n（已截断）' : legacyText)
  }
  if (input.reason) {
    lines.push('')
    lines.push('换人原因：' + oneLine(input.reason, 300))
  }

  lines.push('')
  lines.push('---')
  lines.push('接手：先读 §0/§1/§9/§10，再按 §3 核对在飞会话；全文用 doc_get 取。交接写不全 = 下一任重复踩坑。')
  return lines.join('\n')
}

function of(text) {
  return text ? '> 自动：' + text : ''
}

/**
 * L2 注入用的摘要。
 *
 * 取舍：整篇交接可达数 KB，而每会话 2k token 是硬预算 —— 全塞会把 L0/L1 挤掉并触发降级。
 * 所以只放「下一秒就要用的」：§0 一句话、§1 硬约束、§2 未兑现、§9 下一步、§10 不要做，
 * 再给 doc_get 指针。这五节是「不读就会做错事」的部分；§4/§5/§7/§8 属于「要动手前再查」。
 */
export function handoverPreview(content, maxChars = HANDOVER_PREVIEW_MAX) {
  const text = typeof content === 'string' ? content.trim() : ''
  if (!text) return ''
  const want = ['0', '1', '2', '9', '10']
  const blocks = text.split(/\n(?=## )/)
  const picked = []
  let title = ''
  for (const block of blocks) {
    const head = block.split('\n')[0] || ''
    if (head.startsWith('# ')) { title = head.replace(/^#\s*/, '').trim(); continue }
    const match = /^##\s*(\d+)\./.exec(head)
    if (!match) continue
    if (want.includes(match[1])) picked.push(block.trim())
  }
  const head = title ? '【' + title + '】' : ''
  if (picked.length === 0) {
    // 老格式/手工文档：退回「按行裁到预算」的老行为，别让注入变空。
    const out = []
    let used = 0
    for (const line of text.split('\n')) {
      if (/^#\s/.test(line)) continue
      const cost = line.length + 1
      if (used + cost > maxChars) break
      out.push(line)
      used += cost
    }
    return head + '\n' + out.join('\n')
  }
  const limit = Math.max(200, Number(maxChars) || HANDOVER_PREVIEW_MAX)
  const out = []
  let used = head.length + 1
  for (const block of picked) {
    if (used + block.length + 2 > limit) {
      // 超预算：保留标题 + 首行（通常是「一句话」或第一条约束），并标注被截
      const short = block.split('\n').slice(0, 2).join('\n')
      if (used + short.length + 2 <= limit) { out.push(short); used += short.length + 2 }
      continue
    }
    out.push(block)
    used += block.length + 2
  }
  return head + '\n' + out.join('\n\n')
    + '\n（摘要到此；全文 doc_get handoff/pm-handover）'
    + '\n（口径：§1/§10 是**长期**约束；§9 的下一步默认由你自行推进，只有写明「需用户拍板」或 resume 条件未满足的才等。）'
}

export { HANDOVER_PREVIEW_MAX as HANDOVER_PREVIEW_MAX_DEFAULT }
