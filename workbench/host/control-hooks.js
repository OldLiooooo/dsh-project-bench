// workbench/host/control-hooks.js
// ADR-0009 §10/§12（事件触发而非高频轮询）：对账器定时/事件触发 + 低风险自动修复审计。
// 由 index.js 注册；默认低频定时（可配置），并在项目工具写入后按需触发一轮。

import { controlPlaneFor } from './control-plane.js'
import { recoveryAccess } from '../application/recovery-service.js'

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000 // 5 分钟；事件触发补即时性

/** T06：恢复标记 / 实例归属冲突 / 归档 → 只读。恢复中的项目在显式授予 timers 前不触发日程。 */
function accessOf(item) {
  if (item && item.access && typeof item.access === 'object') return item.access
  if (item && item.readOnly === true) return { readOnly: true, timersAllowed: false, reasons: ['registry_readonly'] }
  try { return recoveryAccess({ root: item && item.root, projectId: item && item.project && item.project.id }) } catch { return { readOnly: true, timersAllowed: false, reasons: ['recovery_access_error'] } }
}

/**
 * 注册对账触发器。
 * @param {object} ctx DSH/Cordis 上下文
 * @param {object} registry 工作区注册表
 * @param {object} options { intervalMs?, enabled?, scheduleIntervalMs?, scheduleEnabled? }
 */
export function registerControlHooks(ctx, registry, options = {}) {
  const enabled = options.enabled !== false
  const intervalMs = Math.max(30000, Number(options.intervalMs) || DEFAULT_INTERVAL_MS)
  const timers = new Set()

  /** 对所有已初始化项目跑一轮对账（失败不影响其它项目）。 */
  async function reconcileAll(tag) {
    const stats = { scanned: 0, ok: 0, failed: 0, skippedReadOnly: 0, skippedError: 0, errors: [] }
    if (!enabled) return stats
    let projects = []
    try { projects = registry.listProjects() || [] } catch (error) { stats.errors.push({ scope: 'registry', code: 'REGISTRY_LIST_FAILED', message: String(error && error.message ? error.message : error) }); return stats }
    for (const item of projects) {
      if (!item || !item.exists) continue
      const access = accessOf(item)
      if (item.readOnly === true || access.readOnly === true) {
        // 恢复/冲突/归档：不跑对账、不处理到期决策、不补发；只读查看仍可用。失败不折算成"0 异常"。
        stats.skippedReadOnly += 1
        continue
      }
      try {
        const db = registry.open(item.workspaceId !== undefined ? item.workspaceId : item.root)
        if (!db) { stats.skippedError += 1; stats.errors.push({ projectId: item.project && item.project.id, root: item.root, code: 'PROJECT_OPEN_UNAVAILABLE' }); continue }
        // 打开后再次核对：打开期间可能出现恢复标记/被其他实例排除（句柄会是只读的）。
        if (db.readOnly === true || (db.access && db.access.readOnly === true)) { stats.skippedReadOnly += 1; continue }
        const plane = controlPlaneFor(db)
        await plane.reconcile()
        // ADR-0009 §13：到期决策按 defaultAction 处理 + 重复待决策合并（随对账定时执行）。
        try { plane.expireDecisions(new Date().toISOString()) } catch { /* 单项目失败不阻断其它项目 */ }
        try { plane.mergeDuplicateDecisions() } catch { /* */ }
        stats.scanned += 1
        stats.ok += 1
      } catch (error) {
        stats.failed += 1
        stats.errors.push({ projectId: item.project && item.project.id, root: item.root, code: error && error.code || 'RECONCILE_FAILED', message: String(error && error.message ? error.message : error) })
        try { ctx.logger?.warn?.('project-workbench: 对账失败（' + tag + '）：' + String(error && error.message ? error.message : error)) } catch { /* */ }
      }
    }
    return stats
  }

  /** 触发所有项目到期日程（ADR-0010 §4.3；每项目独立，失败不影响其它项目）。 */
  function tickSchedulesAll(tag) {
    if (!enabled) return { fired: 0, projects: 0, skippedReadOnly: 0, skippedNoTimerGrant: 0, failed: 0 }
    let projects = []
    try { projects = registry.listProjects() || [] } catch { return { fired: 0, projects: 0, skippedReadOnly: 0, skippedNoTimerGrant: 0, failed: 1 } }
    const now = new Date().toISOString()
    let fired = 0
    let touched = 0
    let skippedReadOnly = 0
    let skippedNoTimerGrant = 0
    let failed = 0
    for (const item of projects) {
      if (!item || !item.exists) continue
      const access = accessOf(item)
      if (item.readOnly === true || access.readOnly === true) { skippedReadOnly += 1; continue }
      // 恢复后定时器默认关闭，只有显式授予 timers 才运行（普通项目 timersAllowed 缺省为 true）。
      if (item.timersAllowed === false || access.timersAllowed === false) { skippedNoTimerGrant += 1; continue }
      try {
        const db = registry.open(item.workspaceId !== undefined ? item.workspaceId : item.root)
        if (!db) { failed += 1; continue }
        if (db.readOnly === true || (db.access && db.access.readOnly === true)) { skippedReadOnly += 1; continue }
        if (db.access && db.access.timersAllowed === false) { skippedNoTimerGrant += 1; continue }
        const result = controlPlaneFor(db).chat.tickSchedules({ now })
        fired += Number(result && result.fired || 0)
        touched += 1
      } catch (error) {
        failed += 1
        try { ctx.logger?.warn?.('project-workbench: 日程触发失败（' + tag + '）：' + String(error && error.message ? error.message : error)) } catch { /* */ }
      }
    }
    return { fired, projects: touched, skippedReadOnly, skippedNoTimerGrant, failed }
  }

  // 低频定时：启动时起一个 interval，插件卸载时清理（用全局 setInterval + ctx.effect disposer）。
  if (enabled) {
    const timer = setInterval(() => { void reconcileAll('timer') }, intervalMs)
    if (timer.unref) timer.unref() // 不阻止进程退出
    timers.add(timer)
    // ADR-0010 §8 切片 2：日程定时器（默认每 60s 扫描到期日程）。
    if (options.scheduleEnabled !== false) {
      const scheduleTimer = setInterval(
        () => { void tickSchedulesAll('timer') },
        Math.max(1000, Number(options.scheduleIntervalMs) || 60000),
      )
      if (scheduleTimer.unref) scheduleTimer.unref()
      timers.add(scheduleTimer)
    }
    ctx.effect?.(() => () => { for (const t of timers) { try { clearInterval(t) } catch { /* */ } } }, 'workbench: reconcile timer')
  }

  // 事件触发：项目关键状态写入后，合并触发一轮（防抖：同一 tick 多次只跑一次）。
  let scheduled = false
  const scheduleReconcile = () => {
    if (scheduled) return
    scheduled = true
    Promise.resolve().then(async () => {
      scheduled = false
      await reconcileAll('event')
    })
  }
  if (enabled && ctx && typeof ctx.on === 'function') {
    for (const event of ['slice/verified', 'delivery/merged', 'evidence/append']) {
      ctx.on(event, () => scheduleReconcile())
    }
  }

  return { reconcileAll, scheduleReconcile, tickSchedulesAll }
}
