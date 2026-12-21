// workbench/memory/index.js
// ADR-0009 §9（SQLite Bot 记忆设计）、§14（workbench/memory/：SQLite store、版本、FTS、快照、提案、审计）
// 层：memory — Bot 项目记忆的存储、版本、渲染、快照、检索、提案与审计。
// 职责：导出记忆模块公共接口，供 application/memory-service.js 调用。
// 边界：权威记忆保存在项目 SQLite（project.db）的 bot_memory_* 表；不使用 Git 仓库/文件作为权威存储。
// 状态：S1 存储层已实现（constants/paths/render/store/search/snapshot/proposals/audit）；
//       migrate-tobs 仍为骨架；application 层权限校验待实现。

export * as constants from './constants.js'
export * as paths from './paths.js'
export * as render from './render.js'
export * as store from './store.js'
export * as search from './search.js'
export * as snapshot from './snapshot.js'
export * as proposals from './proposals.js'
export * as audit from './audit.js'
export * as sources from './sources.js'
export * as consistency from './consistency.js'
export * as migrateTobs from './migrate-tobs.js'
