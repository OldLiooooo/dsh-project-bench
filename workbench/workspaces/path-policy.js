// workbench/workspaces/path-policy.js
// ADR-0013 §5：工作树授权与 host/scope.js 共用同一套路径语义。
// - 精确字面路径：只命中该文件；若它是目录声明（无 glob、无扩展名/尾部斜杠），同时覆盖其下文件（兼容旧 scope 目录语义）。
// - glob：* 不跨目录，** 跨目录（**/ 可匹配零层），? 匹配一个非分隔符，支持 [abc]。
// - 规范化统一为 POSIX 相对路径；绝对路径与 .. 一律拒绝。

import { domainError, CODES } from '../domain/errors.js'

export function normalizePath(input) {
  const text = String(input ?? '').replace(/\\/g, '/').trim()
  if (!text) throw domainError(CODES.INVALID, '路径不能为空')
  if (text.startsWith('/') || /^[A-Za-z]:\//.test(text)) throw domainError(CODES.INVALID, '路径必须是工作树内相对路径：' + text)
  const parts = text.split('/')
  if (parts.some((p) => p === '..')) throw domainError(CODES.INVALID, '路径不能包含 .. 逃逸：' + text)
  const out = parts.filter((p) => p && p !== '.').join('/')
  if (!out) throw domainError(CODES.INVALID, '路径不能为空')
  return out
}

function normalizeLoose(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function globToRegExp(pattern) {
  let out = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i += 1
        if (pattern[i + 1] === '/') { i += 1; out += '(?:.*/)?' } else out += '.*'
      } else out += '[^/]*'
    } else if (ch === '?') out += '[^/]'
    else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end > i + 1) { out += '[' + pattern.slice(i + 1, end).replace(/\\/g, '\\\\') + ']'; i = end } else out += '\\['
    } else if ('\\.^$|+(){}'.includes(ch)) out += '\\' + ch
    else out += ch
  }
  return new RegExp(out + '$')
}

/** 精确文件或明确 glob（不再把所有裸前缀当目录；目录语义只对无通配符的目录名保留）。 */
export function matchesPattern(path, pattern) {
  let p
  let g
  try { p = normalizePath(path); g = normalizeLoose(pattern) } catch { return false }
  if (!g) return false
  const hasGlob = /[*?[]/.test(g)
  if (!hasGlob) {
    if (p === g) return true
    // 兼容旧 scope：声明目录名（无扩展名）覆盖该目录；声明具体文件名时仍为精确匹配。
    const last = g.slice(g.lastIndexOf('/') + 1)
    const looksDirectory = String(pattern).endsWith('/') || !last.includes('.')
    return looksDirectory && p.startsWith(g + '/')
  }
  try { return globToRegExp(g).test(p) } catch { return false }
}

/** 校验改动路径是否都在 granted_paths 内；空授权不允许任何改动。 */
export function checkGrantedPaths(changedPaths, grantedPaths) {
  const granted = Array.isArray(grantedPaths) ? grantedPaths : []
  const violations = []
  for (const file of changedPaths || []) {
    let path
    try { path = normalizePath(file) } catch (error) { violations.push(String(file)); continue }
    const ok = granted.some((pattern) => matchesPattern(path, pattern))
    if (granted.length === 0 || !ok) violations.push(path)
  }
  return { allowed: violations.length === 0, violations }
}

/** 授权模式本身必须是合法相对模式；拒绝空串、绝对路径和 ..，防止“看似授权实则无界”。 */
export function normalizeGrantedPaths(patterns) {
  if (!Array.isArray(patterns)) throw domainError(CODES.INVALID, 'grantedPaths 必须是相对路径模式数组')
  return patterns.map((raw) => {
    if (typeof raw !== 'string' || raw.trim() === '') throw domainError(CODES.INVALID, 'grantedPaths 不能包含空模式')
    let text = raw.trim().replace(/\\/g, '/')
    if (text.startsWith('/') || /^[A-Za-z]:\//.test(text)) throw domainError(CODES.INVALID, '授权模式必须是相对路径：' + raw)
    if (text.split('/').some((part) => part === '..')) throw domainError(CODES.INVALID, '授权模式不能包含 ..：' + raw)
    text = text.replace(/^\.\//, '').replace(/\/+$/, '')
    if (!text) throw domainError(CODES.INVALID, '授权模式不能为空')
    // 连续 ** 归一，避免不同写法生成不同但等价的模式串。
    return text.replace(/\*{3,}/g, '**')
  })
}
