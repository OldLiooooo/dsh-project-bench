// 会话失联通知（2026-12-09）：队友挂了要主动告诉 PM，而不是等他下次自己去看。
//
// 背景：session/disposed 与重启对账都会把 active 行标成 interrupted，但**都不通知 PM**。
// 结果 PM 只能靠 project_status / 下一次派单「撞见」——静默死亡的会话还要等 30 分钟心跳阈值。
//
// 设计取舍：
//   - 合并成一条消息再发：退出/重启时可能一次中断十个会话，逐条唤醒 PM 等于用噪音把人淹死；
//   - 只报「非 PM 主动触发」的中断：收工回执、派单接替本来就会回到 PM 手里，不重复推；
//   - 发不出去不算错：没有 PM 会话（启动早期）时静默丢弃，下一个触发点还会再来。
import { notifyPm } from './orchestration.js'

const BATCH_WINDOW_MS = 1200

/**
 * 把一批中断会话格式化成一条 PM 消息（纯函数，便于测试）。
 * @param {Array<{name?:string, failureCode?:string, detail?:string}>} items
 * @returns {string}
 */
export function formatDeathNotice(items) {
  const list = Array.isArray(items) ? items.filter(function (item) { return item && (item.name || item.sessionId) }) : []
  if (list.length === 0) return ''
  const head = list.length === 1
    ? '【会话失联】' + String(list[0].name || list[0].sessionId) + ' 已中断'
    : '【会话失联】' + String(list.length) + ' 个会话被判定中断'
  const lines = list.slice(0, 8).map(function (item) {
    const code = item.failureCode ? '（' + String(item.failureCode) + '）' : ''
    const detail = item.detail ? '：' + String(item.detail).slice(0, 200) : ''
    return '- ' + String(item.name || item.sessionId) + code + detail
  })
  const more = list.length > 8 ? ['- …另有 ' + String(list.length - 8) + ' 个'] : []
  return [head, ...lines, ...more,
    '【下一步】用 session_list 查 failureCode / failureDetail；要重来就重新 session_spawn_task——同切片同角色会自动接替这条中断的会话。',
  ].join('\n')
}

/**
 * 合并窗口内的中断通知，窗口结束时发一条给 PM。
 * @returns {{queue:Function, flushAll:Function, pendingCount:Function}}
 */
export function createDeathNotifier(ctx, deps) {
  const buckets = new Map()
  function flush(key) {
    const bucket = buckets.get(key)
    if (!bucket) return Promise.resolve({ delivered: false, reason: 'empty' })
    buckets.delete(key)
    if (bucket.timer) { try { clearTimeout(bucket.timer) } catch (error) { /* 已触发 */ } }
    const text = formatDeathNotice(bucket.items)
    if (!text) return Promise.resolve({ delivered: false, reason: 'empty' })
    return Promise.resolve()
      .then(function () { return notifyPm(ctx, deps, bucket.db, { text: text }) })
      .catch(function (error) { return { delivered: false, reason: String((error && error.message) || error) } })
  }
  return {
    queue(db, item) {
      if (!db || !db.projectId) return
      const key = db.projectId
      let bucket = buckets.get(key)
      if (!bucket) {
        bucket = { db: db, items: [], timer: null }
        buckets.set(key, bucket)
      }
      bucket.items.push(item || {})
      if (bucket.timer) return
      // 窗口内合并：退出/重启时一次中断多个会话只唤醒 PM 一次。
      bucket.timer = setTimeout(function () { flush(key) }, BATCH_WINDOW_MS)
      if (typeof bucket.timer.unref === 'function') bucket.timer.unref()
    },
    flushAll() { return Promise.all(Array.from(buckets.keys()).map(flush)) },
    pendingCount() { let n = 0; for (const bucket of buckets.values()) n += bucket.items.length; return n },
  }
}
