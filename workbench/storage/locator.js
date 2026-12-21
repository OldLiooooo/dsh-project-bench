// workbench/storage/locator.js
// ADR-0009 v2 §5 ProjectDatabaseLocator（评审点 2）：权威 project.db 的唯一定位规则。
// 实现直接复用 host/registry.js 的 projectPaths（单一事实）——不在此重新发明路径算法。

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { projectPaths, storeMode, workspaceKey } from '../host/registry.js'
import { recoveryAccess } from '../application/recovery-service.js'

/**
 * 解析某工作区项目的权威数据库位置（ProjectDatabaseLocator 对象）。
 * 字段：project_id / canonical_db_path / workspace_path / storage_owner /
 *       mirror_policy / backup_policy / mode / legacy_db_path / workspace_key
 */
export function resolveProjectDatabase(workspaceRoot, options = {}) {
  const paths = projectPaths(workspaceRoot, options)
  const placement = paths.placement || {}
  const mode = placement.mode || storeMode()
  let projectId
  try {
    if (existsSync(paths.jsonPath)) {
      const json = JSON.parse(readFileSync(paths.jsonPath, 'utf8').replace(/^\uFEFF/, ''))
      projectId = json && json.projectId ? String(json.projectId) : undefined
    }
  } catch { /* 读不到就是未初始化 */ }

  const external = Boolean(paths.external)
  const mirrorPolicy = mode === 'local'
    ? 'local 模式（兼容旧库）：工作区 .project/project.db 即权威源，单写不成立，仅用于兼容旧项目'
    : 'external 模式：权威源 = canonical_db_path；工作区 .project/project.db 只是遗留镜像，禁止写入，需显式迁移'

  // ADR-0018 T06：定位结果同时给出恢复访问级别（只读判定不写任何文件；读不到控制账本时只读仍由标记判定）。
  let recovery = { readOnly: false, reasons: [], timersAllowed: true, autoPublishAllowed: true, grants: ['read'], recoveryEpoch: 0 }
  try { recovery = recoveryAccess({ root: paths.root, projectId, controlDir: options.controlDir }) } catch (error) { recovery = { readOnly: true, reasons: ['recovery_access_error'], timersAllowed: false, autoPublishAllowed: false, grants: ['read'], recoveryEpoch: 0 } }

  return {
    projectId,
    recovery,
    readOnly: Boolean(recovery.readOnly),
    timersAllowed: recovery.timersAllowed !== false,
    canonicalDbPath: paths.dbPath,
    workspacePath: paths.root,
    workspaceKey: workspaceKey(paths.root),
    storeRoot: paths.storeRoot,
    storageOwner: 'project-workbench',
    mode,
    external,
    mirrorPolicy,
    backupPolicy: '迁移前由 ProjectDb 自动备份到 <storeRoot>/_backup/（保留最近 10 份）；备份只保护 DB，不等同整体备份',
    legacyDbPath: paths.legacyLocalDir + '/project.db',
    exportsDir: paths.exportsDir,
    jsonPath: paths.jsonPath,
  }
}

/**
 * 校验一个已打开的 ProjectDb 是否指向该项目权威库；防止把记忆/控制写入错误副本。
 * @returns {{ok:boolean, reason?:string, locator:object}}
 */
export function assertCanonicalDb(db, workspaceRoot, options = {}) {
  const locator = resolveProjectDatabase(workspaceRoot, options)
  if (!db) return { ok: false, reason: 'db-unavailable', locator }
  const file = db.file || ''
  if (file === ':memory:') return { ok: true, reason: 'in-memory-test', locator }
  const same = resolve(file) === resolve(locator.canonicalDbPath)
  return same
    ? { ok: true, locator }
    : { ok: false, reason: 'db-path-mismatch', expected: locator.canonicalDbPath, actual: file, locator }
}
