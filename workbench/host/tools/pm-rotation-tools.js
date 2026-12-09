// PM 轮换工具（ADR-0005）：PM 写交接并让位。
//
// 为什么这是一个「工具」而不是自动行为：
// 上一轮实测（lumio，978 轮）显示，PM 在上下文快满时会「赶工派活」——它知道自己快压缩了，
// 于是在压缩前抢着把活派出去，反而丢掉用户两轮前的指令。所以「什么时候换人」必须由 PM
// 在还算清醒时显式决定，而不是等上下文爆掉后由系统强拆（那时它已经写不出像样的交接）。
//
// 这个工具**不创建新会话**：DSH 的 Host 插件没有创建顶层会话的 API（只有子会话
// `ctx.subagents.startActivation` 与 `ctx.agents.create`，后者需要 owner 上下文）。
// 所以它的语义是「交接并让位」，由用户点面板的「进入 PM 对话」完成换人；
// 新 PM 绑定时旧 PM 自动归档（见 project.bindPmSession），新旧不会同时 active。
import { params, S, STRING_ARRAY, requireText, optionalText, notifyWrite } from './spec-helpers.js'
import { writeHandover, bumpRotation, renderHandover, collectFacts, latestHandover, clearRotationRequest } from '../pm-rotation.js'
import { fail } from '../db.js'

/** session_rotate_pm：写交接并让位（PM 专用）。 */
export const sessionRotatePm = {
  name: 'session_rotate_pm',
  description: '交接并让位：按 10 节模板写一份 PM 交接，然后让用户开新 PM（旧 PM 自动归档）。'
    + '模板里 §1 用户硬约束 / §2 未兑现承诺 / §4 依赖链 / §5 已作废结论 / §7 决策史 / §8 已知坑 / §10 不要做，'
    + '这些**项目库推不出来**，只有你能写 —— 不写，下一个 PM 就会重复踩坑。'
    + '§0/§3/§6 会由项目库自动补上事实（阶段、进度、在飞会话、待决策），你只需补「一句话判断」。'
    + '上下文吃紧、要换模型、或用户要换人时用它；写完后不要再派新会话。',
  parameters: params({
    status: S('§0 一句话判断：现在处于什么阶段、卡在什么、几条线在跑（可留空，则由项目库自动生成）'),
    constraints: STRING_ARRAY('§1 用户的长期硬约束（★最重要）：逐条抄用户原话。'
      + '只放「长期有效」的约束（例如「真环境才算验收」「派单范围要先问」）。'
      + '⚠ 一次性操作指令（例如「这次写完停手」「这一轮别派活」）**不要写进 §1** —— '
      + '下一个 PM 会把它当长期约束，于是缩手缩脚；那类内容放 §9 或 handoff 里，并写明「仅本次」。'),
    promises: STRING_ARRAY('§2 未兑现的承诺：你答应了但没做完的，写清卡在谁身上'),
    inFlight: STRING_ARRAY('§3 在飞会话的补充说明：每条写「我到底交代了什么」（会话清单会自动附上）'),
    depends: STRING_ARRAY('§4 依赖链：谁欠谁，用 → 表示先后'),
    obsolete: STRING_ARRAY('§5 已作废的结论：旧数字/旧判断，写明现在是什么'),
    criteria: STRING_ARRAY('§6 判据与口径：当前生效的验收判据、不可变的基线'),
    decisions: STRING_ARRAY('§7 决策史：为什么这么定、被否掉的方案及理由'),
    pitfalls: STRING_ARRAY('§8 已知坑：会重复咬人的环境/流程坑'),
    next: STRING_ARRAY('§9 下一步：按边际价值排序，每步写清 resume 条件（前置未完成就先别派）'),
    dont: STRING_ARRAY('§10 不要做：明确禁止的动作'),
    handoff: S('（旧参数，可选）一段自由补充，会附在交接末尾'),
    reason: S('为什么让位（可选，例如「上下文吃紧」「用户要求换人」）'),
  }, []),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const sections = {
      status: optionalText(args.status),
      constraints: args.constraints,
      promises: args.promises,
      inFlight: args.inFlight,
      depends: args.depends,
      obsolete: args.obsolete,
      criteria: args.criteria,
      decisions: args.decisions,
      pitfalls: args.pitfalls,
      next: args.next,
      dont: args.dont,
    }
    const hasAnySection = ['constraints', 'promises', 'depends', 'obsolete', 'criteria', 'decisions', 'pitfalls', 'next', 'dont']
      .some(function (key) { return Array.isArray(sections[key]) && sections[key].length > 0 })
    const text = optionalText(args.handoff)
    if (!sections.status && !hasAnySection && !text) {
      throw fail('INVALID', '至少给一节内容（status / constraints / next / dont / … 或旧的 handoff）：空交接等于没交接')
    }
    const reason = optionalText(args.reason)
    const db = actor.db
    let written
    let rotation
    db.tx(() => {
      rotation = bumpRotation(db)
      written = writeHandover(db, { store: deps.store, docs: deps.docs }, {
        text: text,
        sections: sections,
        reason: reason,
        fromName: actor.name,
        rotation: rotation,
        authorSession: actor.dshSessionId,
      })
      // 交接写完，待交接请求即作废（防止过期的请求被后一个 PM 又执行一次）。
      clearRotationRequest(db)
      db.appendEvent({
        kind: 'session/rotate',
        subjectType: 'session',
        subjectId: actor.session ? actor.session.id : undefined,
        actorSession: actor.dshSessionId,
        role: 'PM',
        payload: {
          handoverDocId: written.docId,
          handoverVersion: written.version,
          rotation: rotation,
          sections: Object.keys(sections).filter(function (key) { return Array.isArray(sections[key]) ? sections[key].length > 0 : Boolean(sections[key]) }),
          reason: reason || undefined,
        },
      })
    })
    try { notifyWrite(deps, actor) } catch (error) { /* 面板刷新失败不影响交接 */ }
    const preview = latestHandover(db, { store: deps.store, docs: deps.docs })
    return {
      handover: { docId: written.docId, version: written.version, created: written.created, rotation: rotation },
      autoFacts: collectFacts(db, { store: deps.store, docs: deps.docs }),
      missingSections: ['constraints', 'next', 'dont'].filter(function (key) {
        return !(Array.isArray(sections[key]) && sections[key].length > 0)
      }),
      next: [
        '交接已写入项目库（documents/handoff/pm-handover v' + written.version + '）。',
        '请用户到右侧栏「项目工作台」点「进入 PM 对话」开新 PM —— 新 PM 首步会读到交接摘要，全文用 doc_get。',
        '你在新 PM 绑定时自动归档（DB 让位 + 从侧边栏消失），不会有两个 PM 同时干活。',
        '交接写完后不要再派新会话、不要开始新的工作。',
      ],
      handoverChars: preview ? preview.content.length : 0,
    }
  },
}

export function createPmRotationTools(_ctx, _deps) {
  return [sessionRotatePm]
}

export { renderHandover }
