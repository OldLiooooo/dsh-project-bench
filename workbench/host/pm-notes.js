// 项目指令（ADR-0007）：把「用户口头说的话」变成可持久、可编辑、每步可见的事实。
//
// 为什么需要它
// ----------
// 用户对 PM 说过很多东西：「最近一阵子无人值守有限」「派队友优先用 workbuddy」「老仓库的业务逻辑
// 并非完美，确定合理再抄」。这些只存在于对话里：
//   - 被 compaction 砍掉（lumio 实测保留率 4–7%）
//   - 换 PM 时随旧会话一起归档
//   - 连「用户说过」这件事本身都没有任何记录
// 结果就是用户每隔几天要重说一遍，而 AI 每次都像第一次听说。
//
// 为什么不建表：`project_meta` 是现成的 key-value（TEXT），指令数量小（上限 50）、
// 不需要事务跨表、不需要按字段查询 —— 用 JSON 存进去就够了。**零迁移**是这里最大的好处：
// 用户的项目库有 117MB 且正在被 DSH 打开，能不碰 schema 就不碰。
//
// 和决策卡/文档的区别：指令不进导出、不进门禁判据、不进进度分母。
// 它是**用户对 AI 的工作约定**，不是项目交付物。
import { newId, nowIso } from './util.js'
import { fail } from './db.js'

export const NOTES_META_KEY = 'pm.notes'
export const NOTE_KINDS = ['veto', 'directive', 'preference', 'todo']
/** 单条字数上限。再长就不是「一句话约定」，而是需求文档了。 */
export const NOTE_TEXT_MAX = 240
/** 总数上限。超了必须归档旧的，否则 L0 永远装不下。 */
export const NOTES_MAX = 50
/** L0 每步最多注入几条（预算是硬约束，见 ADR-0007 §2.3）。 */
export const NOTES_INJECT_MAX = 4
/** 注入时单条截断长度。 */
export const NOTES_INJECT_CHARS = 36
/**
 * 注入总字符预算（不含标题行）。超了就少放几条并声明还剩多少。
 * 为什么不给更多：L0 硬预算 400 token，而它下面还有两条**不能被截掉**的固定红线
 * （临时目录 / 写文件编码）——它们被截掉是会出事故的，宁可少显示两条指令。
 * 想加更多指令请归档旧的，或直接问 PM（它会用 project_notes 查全部）。
 */
export const NOTES_INJECT_CHARS_TOTAL = 120

const KIND_LABEL = {
  veto: '禁止',
  directive: '要做',
  preference: '偏好',
  todo: '待办',
}

function textOf(value, limit) {
  const text = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim()
  if (text.length <= limit) return text
  return text.slice(0, limit - 1) + '…'
}

function normalizeKind(kind) {
  const value = String(kind || '').trim()
  return NOTE_KINDS.includes(value) ? value : 'directive'
}

/** 读全部指令（含已归档）。坏数据一律当空数组，绝不让 L0 因它崩掉。 */
export function listNotes(db) {
  try {
    const raw = db.getMeta(NOTES_META_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(function (note) {
      return note && typeof note === 'object' && typeof note.text === 'string' && note.text.trim() !== ''
    })
  } catch (error) {
    return []
  }
}

function writeNotes(db, notes) {
  db.setMeta(NOTES_META_KEY, JSON.stringify(notes))
}

/** 只看还在生效的（status === 'active'）。 */
export function activeNotes(db) {
  return listNotes(db).filter(function (note) { return note.status === 'active' })
}

/**
 * 加一条指令。
 *
 * 去重规则：同 kind 且文本完全相同的 active 指令不重复写（返回已有那条，`created:false`）。
 * 为什么不按「相似度」去重：那需要模型或阈值，两者都会带来误合并；宁可留两条相近的，
 * 也不要悄悄把用户的话合成一句。
 * @returns {{note:object, created:boolean}}
 */
export function addNote(db, input = {}) {
  const text = textOf(input.text, NOTE_TEXT_MAX + 1)
  if (!text) throw fail('INVALID', '指令内容不能为空')
  if (text.length > NOTE_TEXT_MAX) throw fail('INVALID', '指令太长（上限 ' + NOTE_TEXT_MAX + ' 字），请拆成几条或写进文档')
  const kind = normalizeKind(input.kind)
  const createdBy = input.createdBy === 'pm' ? 'pm' : 'user'
  return db.tx(function () {
    const notes = listNotes(db)
    const dup = notes.find(function (note) { return note.status === 'active' && note.kind === kind && note.text === text })
    if (dup) return { note: dup, created: false }
    const activeCount = notes.filter(function (note) { return note.status === 'active' }).length
    if (activeCount >= NOTES_MAX) {
      throw fail('CONFLICT', '项目指令已满 ' + NOTES_MAX + ' 条：先归档几条旧的再添加')
    }
    const at = nowIso()
    const note = {
      id: newId('note'),
      kind: kind,
      text: text,
      status: 'active',
      createdBy: createdBy,
      createdAt: at,
      updatedAt: at,
    }
    notes.push(note)
    writeNotes(db, notes)
    db.appendEvent({
      kind: 'note/add',
      subjectType: 'project',
      subjectId: db.projectId,
      role: createdBy === 'pm' ? 'PM' : undefined,
      actorSession: input.authorSession,
      payload: { noteId: note.id, kind: kind, text: text, createdBy: createdBy },
    })
    return { note: note, created: true }
  })
}

/** 改一条（文本 / 分类）。保持 id 与创建时间。 */
export function updateNote(db, input = {}) {
  const id = String(input.id || '')
  if (!id) throw fail('INVALID', '需要 id')
  return db.tx(function () {
    const notes = listNotes(db)
    const index = notes.findIndex(function (note) { return note.id === id })
    if (index < 0) throw fail('NOT_FOUND', '指令不存在：' + id)
    const before = notes[index]
    const next = Object.assign({}, before)
    if (input.text !== undefined) {
      const text = textOf(input.text, NOTE_TEXT_MAX + 1)
      if (!text) throw fail('INVALID', '指令内容不能为空')
      if (text.length > NOTE_TEXT_MAX) throw fail('INVALID', '指令太长（上限 ' + NOTE_TEXT_MAX + ' 字）')
      next.text = text
    }
    if (input.kind !== undefined) next.kind = normalizeKind(input.kind)
    next.updatedAt = nowIso()
    notes[index] = next
    writeNotes(db, notes)
    db.appendEvent({
      kind: 'note/update',
      subjectType: 'project',
      subjectId: db.projectId,
      actorSession: input.authorSession,
      payload: { noteId: id, from: { text: before.text, kind: before.kind }, to: { text: next.text, kind: next.kind } },
    })
    return next
  })
}

/**
 * 关闭一条：status 改成 done / dropped。
 * 不物理删除 —— 用户可能想知道「这条什么时候被谁关掉的」。
 */
export function closeNote(db, input = {}) {
  const id = String(input.id || '')
  if (!id) throw fail('INVALID', '需要 id')
  const status = input.status === 'done' || input.status === 'dropped' ? input.status : 'done'
  return db.tx(function () {
    const notes = listNotes(db)
    const index = notes.findIndex(function (note) { return note.id === id })
    if (index < 0) throw fail('NOT_FOUND', '指令不存在：' + id)
    const before = notes[index]
    if (before.status !== 'active') return before
    const next = Object.assign({}, before, { status: status, updatedAt: nowIso(), closedBy: input.closedBy === 'pm' ? 'pm' : 'user' })
    notes[index] = next
    writeNotes(db, notes)
    db.appendEvent({
      kind: 'note/close',
      subjectType: 'project',
      subjectId: db.projectId,
      role: input.closedBy === 'pm' ? 'PM' : undefined,
      actorSession: input.authorSession,
      payload: { noteId: id, status: status, reason: input.reason ? String(input.reason).slice(0, 200) : undefined },
    })
    return next
  })
}

/**
 * 渲染 L0 注入段。
 *
 * 顺序故意是 veto → directive → preference → todo：**禁止类最重要**，
 * 一条「不要动插件」比十条「优先用 workbuddy」都关键；被裁掉的应该是偏好，不是禁令。
 *
 * 裁剪按**字符预算**而不是条数：L0 总量只有 400 token，6 条 60 字就是 360，会把
 * 尾部的固定红线（临时目录 / 编码）顶掉——那些被截掉是会出事故的。
 * @param {object} db
 * @param {{maxItems?:number, maxChars?:number, kinds?:string[]}} options
 *   kinds 缺省为全部四类；任务会话传 ['veto','directive']（偏好/待办是 PM 层面的事）
 * @returns {{text:string, shown:number, total:number, truncated:boolean}}
 */
export function renderNotesForL0(db, options = {}) {
  const allowKinds = Array.isArray(options.kinds) && options.kinds.length > 0 ? options.kinds : NOTE_KINDS
  const notes = activeNotes(db).filter(function (note) { return allowKinds.includes(note.kind) })
  if (notes.length === 0) return { text: '', shown: 0, total: 0, truncated: false }
  const rank = { veto: 0, directive: 1, preference: 2, todo: 3 }
  const sorted = notes.slice().sort(function (a, b) {
    const ra = rank[a.kind] === undefined ? 9 : rank[a.kind]
    const rb = rank[b.kind] === undefined ? 9 : rank[b.kind]
    if (ra !== rb) return ra - rb
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
  })
  const maxItems = Math.max(1, Number(options.maxItems) || NOTES_INJECT_MAX)
  const maxChars = Math.max(20, Number(options.maxChars) || NOTES_INJECT_CHARS_TOTAL)
  const lines = ['【用户指令】（每步重述；来自用户口头/面板，不是模型自述）']
  let used = 0
  let shown = 0
  for (const note of sorted) {
    if (shown >= maxItems) break
    const label = KIND_LABEL[note.kind] || '指令'
    const body = textOf(note.text, NOTES_INJECT_CHARS)
    const cost = label.length + body.length + 3
    if (used + cost > maxChars) break
    lines.push('· ' + label + '：' + body)
    used += cost
    shown += 1
  }
  if (shown === 0) {
    // 连一条都放不下（预算被别的东西吃光了）：不要静默 —— 给一行提示让模型自己去查。
    return { text: '【用户指令】有 ' + sorted.length + ' 条，但本步预算不够展示；用 project_notes 查。', shown: 0, total: sorted.length, truncated: true }
  }
  const rest = sorted.length - shown
  if (rest > 0) lines.push('（还有 ' + rest + ' 条未列出，用 project_notes 查）')
  return { text: lines.join('\n'), shown: shown, total: sorted.length, truncated: rest > 0 }
}
