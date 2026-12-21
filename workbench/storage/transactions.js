// workbench/storage/transactions.js
// ADR-0009 §14、§15（写入用事务和唯一约束；失败时不得产生半个版本或无事件版本）
// 层：storage — 单写者事务原语（委托 ProjectDb.tx，保证可重入）。

import { fail } from '../host/db.js'

/** 在 IMMEDIATE 事务内执行 fn（嵌套复用外层事务）。 */
export function inTransaction(db, fn) {
  if (!db || typeof db.tx !== 'function') throw fail('INVALID', 'inTransaction 需要 ProjectDb')
  return db.tx(fn)
}

/** 事务内追加事件 + 写入的组合（保证原子）。 */
export function writeWithEvent(db, writeFn, eventInput) {
  return inTransaction(db, () => {
    const result = writeFn()
    const event = db.appendEvent(eventInput)
    return { result, event }
  })
}
