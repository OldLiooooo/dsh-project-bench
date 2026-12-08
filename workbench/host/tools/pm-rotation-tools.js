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
import { params, S, requireText, optionalText, notifyWrite } from './spec-helpers.js'
import { writeHandover, bumpRotation, renderHandover, collectFacts, latestHandover } from '../pm-rotation.js'

/** session_rotate_pm：写交接并让位（PM 专用）。 */
export const sessionRotatePm = {
  name: 'session_rotate_pm',
  description: '交接并让位：把你的工作写成一份 PM 交接（当前状态由项目库自动生成 + 你写的下一步/卡点/用户最新指令），之后请在面板点「进入 PM 对话」开新 PM。新 PM 首步会读到这份交接；你在它绑定时自动归档（从侧边栏消失），不会有两个 PM 同时干活。上下文吃紧、要换模型、或用户要换人时用它。',
  parameters: params({
    handoff: S('交接正文（必填）：下一步做什么 / 卡在哪 / 用户最新的指令与未兑现的承诺'),
    reason: S('为什么让位（可选，写进事件与交接；例如「上下文吃紧」「用户要求换人」）'),
  }, ['handoff']),
  actors: ['pm'],
  execute: async function (args, _exec, actor, deps) {
    const text = requireText(args.handoff, 'handoff')
    const reason = optionalText(args.reason)
    const db = actor.db
    let written
    let rotation
    db.tx(() => {
      rotation = bumpRotation(db)
      written = writeHandover(db, { store: deps.store, docs: deps.docs }, {
        text: text,
        reason: reason,
        fromName: actor.name,
        rotation: rotation,
        authorSession: actor.dshSessionId,
      })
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
          reason: reason || undefined,
        },
      })
    })
    try { notifyWrite(deps, actor) } catch (error) { /* 面板刷新失败不影响交接 */ }
    const preview = latestHandover(db, { store: deps.store, docs: deps.docs })
    return {
      handover: { docId: written.docId, version: written.version, created: written.created, rotation: rotation },
      // 把自动生成的那部分回显给 PM：它需要知道「系统替你写了什么」，
      // 免得以为交接正文就是自己写的那几句。
      autoFacts: collectFacts(db, { store: deps.store, docs: deps.docs }),
      next: [
        '交接已写入项目库（documents/handoff/pm-handover v' + written.version + '）。',
        '请用户到右侧栏「项目工作台」点「进入 PM 对话」开新 PM —— 新 PM 首步会读到这份交接。',
        '你在新 PM 绑定时自动归档（DB 标 archived + 从侧边栏消失），不会有两个 PM 同时干活。',
        '交接写完后不要再派新会话、不要开始新的工作：你已经是「准备让位」状态，继续干只会让交接立刻过期。',
      ],
      handoverChars: preview ? preview.content.length : 0,
    }
  },
}

export function createPmRotationTools(_ctx, _deps) {
  return [sessionRotatePm]
}

export { renderHandover }
