// ADR-0009 §9.4：Bot 常驻记忆（soul+core）注入 systemPrompt + 压缩边界刷新。
// 独立模块，由 bundle 入口调用；不改变现有 workbench:l0/l1l2 的 2k 预算。
// 只对「带 botId 绑定的项目任务会话」注入；无 botId 返回空串。
// 快照经 memory/snapshot.js 冻结，会话内字节一致，compaction/end 才刷新。

import { resolveActor, isProjectActor } from './orchestration.js'
import { createMemoryStore } from '../memory/store.js'
import { ensureSnapshot, getSnapshot, refreshSnapshot, injectedEntriesOf } from '../memory/snapshot.js'
import { ensureReadRef } from '../memory/consistency.js'
import { defaultBudget, capBotMemoryText } from '../application/context-budget.js'
import { estimateTokens } from './util.js'
import { parseJson } from './util.js'
import { resolveSessionMember } from './bot-membership.js'

function contextOf(actor) {
  return actor && actor.session && actor.session.context && typeof actor.session.context === 'object'
    ? actor.session.context : {}
}

function botOf(actor, db) {
  const ctx = contextOf(actor)
  // 统一成员解析优先（与工具、面板同一口径）：旧 PM 兼容行 / 被任命的 Bot 主会话 / 普通成员
  // 都得到同一个项目隔离的 botId 与会话角色；停用/关系失效立即返回 undefined（不注入）。
  let member
  try { member = db && actor && actor.session ? resolveSessionMember(db, actor.session) : undefined } catch { member = undefined }
  // 撤权/换任/停用后成员解析立刻失败 → 不再注入。没有有效成员关系时不回退到 ctx 自报身份。
  if (!member || member.disabled) return undefined
  if (actor.session && actor.session.kind === 'bot' && member.member === false) return undefined
  const botId = typeof member.botId === 'string' ? member.botId : ''
  if (!botId) return undefined
  return {
    botId,
    role: member.sessionRole === 'main' ? 'main' : 'run',
    limits: ctx.standingLimits && typeof ctx.standingLimits === 'object' ? ctx.standingLimits : undefined,
  }
}

/**
 * 计算某项目会话本次应注入的 Bot 常驻记忆文本（与诊断共用同一份规划）：
 *   - 只取已冻结快照；不在这里刷新（刷新只在 compaction/end 或受控边界）；
 *   - 用 capBotMemoryText 按实际 token 估算约束 botMemory 子预算；
 *   - 只有完整出现在最终注入文本里的常驻条目，才会在 issueRefs=true 时获得 readRef。
 * 返回 { text, body, bot, snapshot, planned, refs, completePaths }；不注入时 text 为空串。
 */
export function buildBotMemoryInjection(actor, options = {}) {
  if (!actor || !actor.db) return { text: '', body: '', refs: [], completePaths: [] }
  const bot = botOf(actor, actor.db)
  if (!bot) return { text: '', body: '', refs: [], completePaths: [] }
  const db = actor.db
  const store = createMemoryStore(db)
  const snap = ensureSnapshot(db, store, {
    dshSessionId: actor.dshSessionId,
    botId: bot.botId,
    sessionRole: bot.role,
    limits: bot.limits,
    dryRun: options.dryRun === true && !db.db.prepare('SELECT 1 FROM bot_session_memory WHERE dsh_session_id=?').get(actor.dshSessionId),
  })
  if (!snap.renderedText) return { text: '', body: '', bot, snapshot: snap, refs: [], completePaths: [] }
  const prefix = '【Bot 长期记忆 · 本项目】\n'
  const cap = defaultBudget().botMemory
  const bodyBudget = Math.max(0, cap - estimateTokens(prefix))
  const planned = capBotMemoryText(snap.renderedText, bodyBudget)
  if (!planned.text) return { text: '', body: '', bot, snapshot: snap, planned, refs: [], completePaths: [] }
  const completePaths = []
  const refs = []
  try {
    if (snap.botId === bot.botId && actor.dshSessionId) {
      for (const entry of injectedEntriesOf(snap)) {
        let complete = !planned.truncated
        if (!complete) {
          try {
            const v = store.readVersion(bot.botId, entry.path, entry.version)
            complete = Boolean(v && v.content && String(v.content).trim().length > 0 && planned.text.includes(String(v.content).trimEnd()))
          } catch (error) { complete = false }
        }
        if (!complete) continue
        completePaths.push(entry.path)
        if (options.issueRefs !== false) {
          const ref = ensureReadRef(db, {
            botId: bot.botId,
            sessionId: actor.dshSessionId,
            runId: actor.session && actor.session.id ? actor.session.id : undefined,
            role: bot.role,
            path: entry.path,
            kind: 'base',
            entryId: entry.entryId,
            baseVersion: entry.version,
            entryRevision: entry.entryRevision,
            contentHash: entry.contentHash,
            channel: 'injection',
          })
          refs.push(ref.readRef)
        }
      }
    }
  } catch (error) { /* 回执签发失败不影响注入；没有回执的正文不能作为整篇替换依据 */ }
  return { text: prefix + planned.text, body: planned.text, bot, snapshot: snap, planned, refs, completePaths }
}

/** 注册 Bot 常驻记忆 prompt context + compaction/end 刷新钩子。 */
export function registerBotMemoryPrompt(ctx, registry, bus, storeApi) {
  const deps = { ctx, registry, bus, store: storeApi }

  ctx.systemPrompt.context({
    name: 'workbench:bot-memory',
    order: 132,
    required: false,
    text: (context) => {
      try {
        const actor = resolveActor(deps, context && context.agent)
        if (!isProjectActor(actor)) return ''
        return buildBotMemoryInjection(actor, { issueRefs: true }).text
      } catch (error) {
        try { ctx.logger?.warn?.('project-workbench: Bot 记忆注入失败：' + String(error && error.message ? error.message : error)) } catch (e) { /* ignore */ }
        return ''
      }
    },
  })

  // compaction/end：刷新该会话的常驻记忆快照（hash 有变化才更新）。
  ctx.on('session/event', (session, event) => {
    try {
      if (!event || event.type !== 'compaction/end' || !session || !session.id) return
      const rootInfo = registry.rootForWorkspace(session.header && session.header.cwd)
      if (!rootInfo) return
      const db = registry.open(rootInfo.workspaceId)
      if (!db) return
      const row = storeApi.findSessionByDshId(db, session.id)
      if (!row) return
      // storeApi.findSessionByDshId 返回的是映射后的会话对象（context 已解析），不是原始行。
      const bctx = (row.context && typeof row.context === 'object') ? row.context : parseJson(row.context_json, {})
      const member = resolveSessionMember(db, row)
      if (!member || member.disabled || !member.botId) return
      if (row.kind === 'bot' && member.member === false) return
      const store = createMemoryStore(db)
      refreshSnapshot(db, store, {
        dshSessionId: session.id,
        botId: member.botId,
        limits: bctx.standingLimits,
      })
    } catch (error) {
      try { ctx.logger?.warn?.('project-workbench: Bot 记忆压缩刷新失败：' + String(error && error.message ? error.message : error)) } catch (e) { /* ignore */ }
    }
  })
}
