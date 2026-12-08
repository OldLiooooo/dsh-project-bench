#!/usr/bin/env node
// 编码守卫（v6.8）：拒绝 BOM、拒绝非 UTF-8、拒绝 UTF-16。
//
// 为什么需要它：PowerShell 文本 cmdlet 在 Windows 上有四个会**静默**改坏仓库文件的行为，
// 本机实测（PS 5.1.26100 / 系统 ANSI 代码页 936）：
//
//   1. `Set-Content -Encoding UTF8`           → 加 EF BB BF 前缀，`JSON.parse` 直接抛
//                                                `Unexpected token ''`
//   2. `Out-File` / `>` 默认                  → 写成 UTF-16LE + FF FE，任何 UTF-8 读取器全废
//   3. `Set-Content`（不带 -Encoding）         → 按 ANSI(GBK) 写，中文不可逆损坏
//   4. `Get-Content | Set-Content -Encoding UTF8` → 先按 ANSI 解码再按 UTF-8 编码，
//                                                产生私用区字符 + BOM + CRLF 三处污染
//
// 这四种在字节层面各有特征，一个文件读三个字节就能判出来：
//   - BOM（EF BB BF / FF FE / FE FF）→ 违规
//   - 无法按严格 UTF-8 解码            → 违规（GBK/UTF-16 无 BOM 都落这里）
//
// 为什么放在 CI/门禁里而不是只写进文档：本仓与 lumio 仓此前都只有「流程约定」，
// 没有任何机器判据 —— 而约定挡不住下一个人顺手用 PS 改文件。
//
// 用法：node workbench/scripts/check-encoding.mjs [--json] [--root DIR] [--quiet]
// 退出码：0 干净；1 有违规。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import process from 'node:process'

export const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = dirname(SCRIPT_DIR)

/** 只检查文本类文件；二进制（png/ico/svg 之外）不进来。 */
export const TEXT_EXTENSIONS = [
  '.js', '.mjs', '.cjs', '.ts', '.tsx',
  '.json', '.jsonc', '.yml', '.yaml',
  '.md', '.txt', '.sh', '.ps1', '.psm1',
  '.css', '.html', '.svg', '.patch',
]

/**
 * 不扫描的目录：运行时/依赖/产物。
 * 刻意**不**跳过 `docs/` —— 文档正是历史上被 PS 改坏最多的地方。
 */
export const SKIP_DIRS = new Set([
  'node_modules', '.git', '.artifacts', '.runtime', '.tmp', '.devhome',
  '.poc', '.pnpm-store', '.dsh-poc', '.sandbox', 'undefined', 'dist',
  'coverage', '.venv', '__pycache__', 'test-results', 'playwright-report', '.next',
])

const BOM_UTF8 = [0xef, 0xbb, 0xbf]
const BOM_UTF16LE = [0xff, 0xfe]
const BOM_UTF16BE = [0xfe, 0xff]

/**
 * 判一个文件的编码问题。
 * @param {Buffer} buffer 文件内容
 * @returns {{code:string, detail:string} | null} 违规时返回原因，干净返回 null
 */
export function diagnoseEncoding(buffer) {
  if (buffer.length === 0) return null
  const head = Array.from(buffer.subarray(0, 3))
  if (head[0] === BOM_UTF8[0] && head[1] === BOM_UTF8[1] && head[2] === BOM_UTF8[2]) {
    return {
      code: 'BOM_UTF8',
      detail: '文件以 UTF-8 BOM（EF BB BF）开头：JSON.parse 会失败；PowerShell `Set-Content -Encoding UTF8` 与 `Get-Content|Set-Content` 往返都会产生它',
    }
  }
  if (head[0] === BOM_UTF16LE[0] && head[1] === BOM_UTF16LE[1]) {
    return {
      code: 'BOM_UTF16LE',
      detail: '文件是 UTF-16LE（FF FE）：PowerShell `Out-File` 与 `>` 重定向的默认输出就是它，任何 UTF-8 读取器都会读到 NUL 间隔的乱码',
    }
  }
  if (head[0] === BOM_UTF16BE[0] && head[1] === BOM_UTF16BE[1]) {
    return { code: 'BOM_UTF16BE', detail: '文件是 UTF-16BE（FE FF）：同上，非 UTF-8 编码' }
  }
  // 严格 UTF-8 解码：GBK/ANSI（PowerShell `Set-Content` 不带 -Encoding 的默认行为）
  // 与「无 BOM 的 UTF-16」都会在这里失败。用 fatal 才不会把坏字节悄悄换成 U+FFFD。
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    // 定位第一个坏字节，报出来才好修。
    const at = firstInvalidUtf8Offset(buffer)
    return {
      code: 'NOT_UTF8',
      detail: '文件不是合法 UTF-8' + (at >= 0 ? '（首个非法字节位于偏移 ' + at + '）' : '')
        + '：PowerShell `Set-Content` 不带 -Encoding 时按系统 ANSI 代码页（本机 936/GBK）写，中文会不可逆损坏',
    }
  }
  return null
}

/** 找第一个非法 UTF-8 序列的起始偏移；找不到返回 -1。 */
export function firstInvalidUtf8Offset(buffer) {
  let index = 0
  while (index < buffer.length) {
    const byte = buffer[index]
    if (byte < 0x80) { index += 1; continue }
    let need
    if (byte >= 0xc2 && byte <= 0xdf) need = 1
    else if (byte >= 0xe0 && byte <= 0xef) need = 2
    else if (byte >= 0xf0 && byte <= 0xf4) need = 3
    else return index
    if (index + need >= buffer.length) return index
    for (let step = 1; step <= need; step += 1) {
      const next = buffer[index + step]
      if (next < 0x80 || next > 0xbf) return index
    }
    index += need + 1
  }
  return -1
}

/** 递归列出待检查的文本文件（按路径排序，输出稳定）。 */
export function listTextFiles(root = REPO_ROOT, options = {}) {
  const skipDirs = options.skipDirs ?? SKIP_DIRS
  const extensions = options.extensions ?? TEXT_EXTENSIONS
  const files = []
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue
        walk(full)
      } else if (entry.isFile() && extensions.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
        files.push(full)
      }
    }
  }
  walk(root)
  return files.sort()
}

/**
 * 扫描并返回违规清单。
 * @returns {{checked:number, violations:Array<{file:string,code:string,detail:string}>, ok:boolean}}
 */
export function checkEncoding(options = {}) {
  const root = options.root || REPO_ROOT
  const files = options.files || listTextFiles(root, options)
  const violations = []
  let checked = 0
  for (const file of files) {
    let buffer
    try {
      buffer = readFileSync(file)
    } catch {
      continue // 读不到（权限/竞态）不算编码违规，交给别的检查
    }
    checked += 1
    const problem = diagnoseEncoding(buffer)
    if (problem) violations.push({ file: relative(root, file) || file, ...problem })
  }
  return { checked, violations, ok: violations.length === 0 }
}

export function renderReport(result) {
  const lines = []
  lines.push('checked text files: ' + String(result.checked))
  lines.push('encoding violations: ' + String(result.violations.length))
  for (const item of result.violations) lines.push('  [' + item.code + '] ' + item.file + ' :: ' + item.detail)
  if (result.ok) lines.push('RESULT: PASS')
  else {
    lines.push('RESULT: FAIL')
    lines.push('修复：用 Node 重写该文件（fs.writeFileSync(p, text, "utf8")），不要用 PowerShell 文本 cmdlet。')
  }
  return lines.join('\n')
}

export function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json')
  const quiet = argv.includes('--quiet')
  const rootArg = argv.indexOf('--root')
  const root = rootArg >= 0 && argv[rootArg + 1] ? argv[rootArg + 1] : REPO_ROOT
  const result = checkEncoding({ root })
  if (json) {
    console.log(JSON.stringify({ checked: result.checked, ok: result.ok, violations: result.violations }, null, 2))
  } else if (!quiet || !result.ok) {
    console.log(renderReport(result))
  }
  return result.ok ? 0 : 1
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === pathToFileURL(fileURLToPath(import.meta.url)).href
if (isMain) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}
