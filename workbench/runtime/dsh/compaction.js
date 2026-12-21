// workbench/runtime/dsh/compaction.js
// ADR-0009 §9.4（compaction/end 生命周期事件可刷新快照；需合同测试确认事件语义）、§18
// 层：runtime/dsh — 压缩边界事件适配（薄代理：实际监听在 host/bot-memory-prompt.js）。

import { refreshSnapshot } from '../../memory/snapshot.js'
import { createMemoryStore } from '../../memory/store.js'
import { parseJson } from '../../host/util.js'

/**
 * 处理一次压缩结束事件：刷新该会话的 Bot 记忆快照。
 * 由 host/bot-memory-prompt.js 的 session/event 监听调用；此处封装成可单测的纯入口。
 */
export function onCompactionEnd(db, sessionId, contextJson) {
  if (!db || !db.db || !sessionId) return { refreshed: false, reason: 'invalid-input' }
  const ctx = parseJson(contextJson, {})
  if (!ctx.botId) return { refreshed: false, reason: 'not-bot-session' }
  const store = createMemoryStore(db)
  const hadSnapshot = Boolean(db.db.prepare('SELECT 1 FROM bot_session_memory WHERE dsh_session_id=?').get(sessionId))
  const result = refreshSnapshot(db, store, { dshSessionId: sessionId, botId: ctx.botId, limits: ctx.standingLimits })
  // 首次压缩相当于"建立快照"（refreshSnapshot 走 ensureSnapshot 分支，无 refreshed 字段）。
  return { refreshed: hadSnapshot ? Boolean(result.refreshed) : true, hash: result.renderedHash }
}
