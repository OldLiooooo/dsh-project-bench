// workbench/workspaces/index.js
// ADR-0009 §8（Worktree 与权限控制）、§14（workbench/workspaces/）
// 层：workspaces — Worktree、路径授权、租约与 Git 适配。

export * as gitAdapter from './git-adapter.js'
export * as pathPolicy from './path-policy.js'
export * as worktree from './worktree.js'
export * as lease from './lease.js'
