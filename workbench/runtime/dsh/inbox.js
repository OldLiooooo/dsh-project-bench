// workbench/runtime/dsh/inbox.js
// ADR-0009 §9.4（变更提示在安全的后续入站边界出现）、§6（暂停/恢复/重试）、§15
// 层：runtime/dsh — 面向 Bot/会话的安全投递与提示适配（厚逻辑在 host/orchestration.notifyPm + memory/snapshot）。

import { changeNotice } from '../../memory/snapshot.js'
import { createMemoryStore } from '../../memory/store.js'

/** 计算某 Bot 会话在下一安全入站边界应投递的变更提示（只给路径/版本，不含正文）。 */
export function pendingMemoryNotice(db, dshSessionId) {
  if (!db || !db.db || !dshSessionId) return undefined
  const store = createMemoryStore(db)
  return changeNotice(db, store, dshSessionId)
}

/** 把提示渲染成一段简短文本（供 runtime 注入下一 turn，不打断进行中的 Turn）。 */
export function renderNotice(notice) {
  if (!notice || !notice.changes || notice.changes.length === 0) return ''
  const lines = notice.changes.map((c) => '· ' + c.path + ' v' + (c.fromVersion ?? 0) + ' → v' + (c.toVersion ?? 0) + '（' + (c.actor || 'unknown') + '）')
  return '【Bot 记忆变更】\n' + lines.join('\n')
}
