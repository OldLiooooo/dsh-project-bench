// 项目指令工具（ADR-0007）：PM 把用户口头说的话记成持久事实。
//
// 为什么必须有这个工具：用户的原话是「那我口头的东西怎么维护」——
// 他说的「无人值守有限」「派活优先 workbuddy」只会出现在聊天里，压缩就没了。
// 光靠面板手填不够：用户通常是**顺口一说**，让 PM 顺手记下才是零成本路径。
// 面板也能增删改（同一份数据），两条路都通。
import { params, S, requireText, optionalText, notifyWrite } from './spec-helpers.js'
import { listNotes, activeNotes, addNote, updateNote, closeNote, NOTE_KINDS, NOTE_TEXT_MAX } from '../pm-notes.js'

/** project_notes：查看/新增/关闭项目指令（PM 专用）。 */
export const projectNotes = {
  name: 'project_notes',
  description: '管理「用户对 AI 的工作约定」（不是需求、不是文档）：用户口头说的偏好/禁令/优先级/待办，记下来后每一步都会重述给 PM 和任务会话，压缩和换 PM 都不会丢。'
    + 'action=list 列出全部；action=add 新增（kind: veto 禁止 / directive 要做 / preference 偏好 / todo 待办）；action=close 关闭（status: done 已完成 / dropped 不再适用）；action=update 改文本或分类。'
    + '什么时候该 add：用户说「以后…」「优先…」「别…」「最近…」这类影响后续做法的话，**当场记**，不要等他再说一遍。',
  parameters: params({
    action: S('list | add | close | update'),
    text: S('指令正文（add 必填，≤' + NOTE_TEXT_MAX + ' 字，一句一义）'),
    kind: S('分类：veto | directive | preference | todo（add 缺省 directive）'),
    id: S('指令 id（close / update 必填）'),
    status: S('close 时：done（已完成）| dropped（不再适用）'),
    reason: S('close 的原因（可选，写进时间线）'),
  }, ['action']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const db = actor.db
    const action = optionalText(args.action) || 'list'
    if (action === 'list') {
      const all = listNotes(db)
      return {
        active: activeNotes(db).map(function (note) {
          return { id: note.id, kind: note.kind, text: note.text, createdBy: note.createdBy, createdAt: note.createdAt }
        }),
        archivedCount: all.filter(function (note) { return note.status !== 'active' }).length,
        kinds: NOTE_KINDS,
      }
    }
    if (action === 'add') {
      const text = requireText(args.text, 'text')
      const result = addNote(db, {
        text: text,
        kind: optionalText(args.kind),
        createdBy: 'pm',
        authorSession: actor.dshSessionId,
      })
      try { notifyWrite(deps, actor) } catch (error) { /* 面板刷新失败不影响写入 */ }
      return {
        note: { id: result.note.id, kind: result.note.kind, text: result.note.text },
        created: result.created,
        note_hint: result.created
          ? '已记下。它会出现在之后每一步的 L0 里，压缩和换 PM 都不会丢。'
          : '这条已经记过了（同分类同文本），没有重复写。',
      }
    }
    if (action === 'close') {
      const id = requireText(args.id, 'id')
      const closed = closeNote(db, {
        id: id,
        status: optionalText(args.status),
        reason: optionalText(args.reason),
        closedBy: 'pm',
        authorSession: actor.dshSessionId,
      })
      try { notifyWrite(deps, actor) } catch (error) { /* 同上 */ }
      return { note: { id: closed.id, status: closed.status, text: closed.text } }
    }
    if (action === 'update') {
      const id = requireText(args.id, 'id')
      const updated = updateNote(db, {
        id: id,
        text: args.text === undefined ? undefined : String(args.text),
        kind: args.kind === undefined ? undefined : String(args.kind),
        authorSession: actor.dshSessionId,
      })
      try { notifyWrite(deps, actor) } catch (error) { /* 同上 */ }
      return { note: { id: updated.id, kind: updated.kind, text: updated.text } }
    }
    throw new Error('unknown action: ' + action + '（list | add | close | update）')
  },
}

export function createNoteTools(_ctx, _deps) {
  return [projectNotes]
}
