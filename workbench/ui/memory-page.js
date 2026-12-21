// workbench/ui/memory-page.js
// ADR-0009 §9（SQLite 记忆）、§11（可追溯）、§14
// 层：ui — Bot 项目记忆页视图模型（client.js 中 BotMemoryTab 的数据模型对应物）。

/** 把记忆条目列表整理成文件树视图（soul/core 置顶，notes 分组）。 */
export function buildMemoryTree(entries) {
  const standing = (entries || []).filter((e) => e.path === 'soul' || e.path === 'core')
  const notes = (entries || []).filter((e) => e.path.startsWith('notes/'))
  const order = { soul: 0, core: 1 }
  standing.sort((a, b) => (order[a.path] ?? 9) - (order[b.path] ?? 9))
  return {
    standing: standing.map((e) => ({ path: e.path, version: e.currentVersion, summary: e.summary, state: e.state })),
    notes: notes.map((e) => ({ path: e.path, version: e.currentVersion, summary: e.summary, state: e.state })),
    total: (entries || []).length,
  }
}

/** 版本历史视图（含 diff 入口提示）。 */
export function buildVersionView(versions) {
  return (versions || []).map((v) => ({
    version: v.version,
    summary: v.summary,
    actor: v.actorKind + ':' + v.actorId,
    cause: v.causeKind,
    at: v.createdAt,
    hasDiff: true, // 面板可按需取 diff；这里只标记入口
  }))
}
