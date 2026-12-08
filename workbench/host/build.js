// 构建标识（P0-2）：让「现在装的是哪版」变成可核对的一行。
//
// 为什么必须有：插件是 junction 安装（profiles/desktop/node_modules/@local/... → 本仓 workbench/），
// 改文件立刻生效，但没有版本号。于是「这份修复到底跑没跑」只能靠进程启动时间 + git HEAD 间接推断，
// 而工作树可能还是脏的（2026-12-09 前的状态就是：活库已经是 schema v7，修复却一条提交都没有）。
//
// 口径：
//   version  —— workbench/package.json 的 version（发版号）
//   commit   —— 插件仓 HEAD 的短 sha（从 .git 直接读，不 spawn git：沙箱里 spawn 可能是 EPERM）
//   dirty    —— 有 git spawn 能力时用 status 判断；拿不到就如实返回 null（不猜）
//   schema   —— 当前代码里的 SCHEMA_VERSION（库该升到哪一版）
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { SCHEMA_VERSION } from './schema.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKBENCH_DIR = resolve(HERE, '..')
const REPO_ROOT = resolve(HERE, '..', '..')

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (error) { return undefined }
}

/** 从 .git 目录直接读 HEAD：不 spawn、不受沙箱限制。 */
function readGitHead(repoRoot) {
  try {
    const gitDir = join(repoRoot, '.git')
    if (!existsSync(gitDir)) return { commit: null, branch: null }
    const headFile = join(gitDir, 'HEAD')
    if (!existsSync(headFile)) return { commit: null, branch: null }
    const head = readFileSync(headFile, 'utf8').trim()
    if (head.startsWith('ref:')) {
      const ref = head.slice(4).trim()
      const refFile = join(gitDir, ...ref.split('/'))
      if (existsSync(refFile)) return { commit: readFileSync(refFile, 'utf8').trim().slice(0, 12), branch: ref.replace(/^refs\/heads\//, '') }
      // 打包引用（git gc 后 refs 会进 packed-refs）
      const packed = join(gitDir, 'packed-refs')
      if (existsSync(packed)) {
        for (const line of readFileSync(packed, 'utf8').split(/\r?\n/)) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue
          const match = /^([0-9a-f]{7,40})\s+(.+)$/.exec(line.trim())
          if (match && match[2] === ref) return { commit: match[1].slice(0, 12), branch: ref.replace(/^refs\/heads\//, '') }
        }
      }
      return { commit: null, branch: ref.replace(/^refs\/heads\//, '') }
    }
    return { commit: head.slice(0, 12), branch: null }
  } catch (error) {
    return { commit: null, branch: null }
  }
}

/** 工作树是否脏。拿不到 git 就返回 null —— 「不知道」不能写成「干净」。 */
function isDirty(repoRoot) {
  try {
    const result = spawnSync('git', ['status', '--porcelain', '--', 'workbench'], { cwd: repoRoot, encoding: 'utf8', timeout: 3000 })
    if (result.error || result.status !== 0) return null
    return String(result.stdout || '').trim() !== ''
  } catch (error) {
    return null
  }
}

let cached
/**
 * @param {{refresh?:boolean}} [options]
 * @returns {{plugin:string, version:string, commit:string|null, branch:string|null, dirty:boolean|null, schemaVersion:number, workbenchDir:string}}
 */
export function readBuildInfo(options = {}) {
  if (cached && options.refresh !== true) return cached
  const pkg = readJson(join(WORKBENCH_DIR, 'package.json')) || {}
  const head = readGitHead(REPO_ROOT)
  cached = {
    plugin: String(pkg.name || '@local/dsh-project-workbench'),
    version: String(pkg.version || 'unknown'),
    commit: head.commit,
    branch: head.branch,
    dirty: isDirty(REPO_ROOT),
    schemaVersion: SCHEMA_VERSION,
    workbenchDir: WORKBENCH_DIR,
  }
  return cached
}

/** 一行可读串，用于启动日志与回执。 */
export function describeBuild(info) {
  const value = info || readBuildInfo()
  return value.plugin + '@' + value.version
    + ' commit=' + (value.commit || 'unknown')
    + (value.branch ? '(' + value.branch + ')' : '')
    + (value.dirty === true ? ' +dirty' : value.dirty === false ? '' : ' +dirty?')
    + ' schema=v' + value.schemaVersion
}
