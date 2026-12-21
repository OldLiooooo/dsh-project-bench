// workbench/memory/paths.js
// ADR-0009 §9.2（路径只允许 soul、core、notes/...；拒绝绝对路径、..、空段和越权项目路径）
// 层：memory — 逻辑路径校验与规范化。

import { RESERVED_PATHS, NOTES_PREFIX } from './constants.js'

/** 路径错误：带稳定 code，供上层映射，不靠字符串匹配。 */
export function pathError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * 规范化并校验记忆逻辑路径。
 * 合法：'soul'、'core'、'notes/foo'、'notes/a/b.md'
 * 非法：绝对路径、'..'、空段、控制字符、非 notes/ 前缀、反斜杠（统一用 /）。
 * @returns {string} 规范化后的路径
 */
export function normalizeMemoryPath(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw pathError('MEMORY_PATH_EMPTY', '记忆路径不能为空')
  }
  let path = input.trim()
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw pathError('MEMORY_PATH_INVALID', '记忆路径含控制字符')
  }
  if (path.includes('\\') || path.startsWith('/')) {
    throw pathError('MEMORY_PATH_INVALID', '记忆路径必须使用 notes/ 形式的相对路径，拒绝绝对路径与反斜杠')
  }
  const segments = path.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw pathError('MEMORY_PATH_INVALID', '记忆路径含空段或 . / .. 段')
  }
  if (segments.length === 1) {
    if (!RESERVED_PATHS.includes(path)) {
      throw pathError('MEMORY_PATH_INVALID', '顶层路径只保留 soul、core；细节记忆请使用 notes/ 前缀')
    }
    return path
  }
  if (!path.startsWith(NOTES_PREFIX)) {
    throw pathError('MEMORY_PATH_INVALID', '细节记忆必须以 notes/ 开头')
  }
  return path
}

/** 由路径推断 kind（soul / core / note）。 */
export function kindOfPath(path) {
  const normalized = normalizeMemoryPath(path)
  if (normalized === 'soul') return 'soul'
  if (normalized === 'core') return 'core'
  return 'note'
}

/** 是否为常驻记忆路径。 */
export function isStandingPath(path) {
  return path === 'soul' || path === 'core'
}
