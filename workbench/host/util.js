// 通用工具：ID、哈希、时间、token 估算、路径、原子写。被 host 各模块共享。
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export function newId(prefix) {
  return prefix ? prefix + '-' + randomUUID() : randomUUID()
}

export function nowIso() {
  return new Date().toISOString()
}

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

export function jsonText(value) {
  return JSON.stringify(value ?? null)
}

export function parseJson(text, fallback) {
  if (text === null || text === undefined || text === '') return fallback
  try { return JSON.parse(text) } catch { return fallback }
}

/** 保守 token 估算：CJK 每字 1 token，其余按 4 字符 1 token。用于 2k 装载预算硬裁剪。 */
export function estimateTokens(text) {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (const ch of String(text)) {
    const code = ch.codePointAt(0)
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) ||
        (code >= 0xff00 && code <= 0xffef) || (code >= 0x3400 && code <= 0x4dbf)) cjk += 1
    else other += 1
  }
  return cjk + Math.ceil(other / 4)
}

/** 按 token 预算截断文本（保留头尾，尾部更重要时传 preferTail=true）。 */
export function truncateToTokens(text, budget, preferTail = false) {
  if (!text) return ''
  if (estimateTokens(text) <= budget) return text
  const chars = [...String(text)]
  let lo = 0
  let hi = chars.length
  const build = (n) => preferTail ? chars.slice(chars.length - n).join('') : chars.slice(0, n).join('')
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(build(mid)) <= budget) lo = mid
    else hi = mid - 1
  }
  const cut = build(lo)
  return preferTail ? '…' + cut : cut + '…'
}

/**
 * 读「这个目录是不是 git 工作树」，返回它的 git 目录（不含则 undefined）。
 *
 * 两种形态都要认：
 *   - 主树：<dir>/.git 是目录；
 *   - 工作树（git worktree）：<dir>/.git 是**文件**，内容是 `gitdir: <主树>/.git/worktrees/<name>`。
 * 只读文件、不 spawn git —— 沙箱里 spawn 可能被禁，而「找项目根」不能依赖外部进程。
 */
function gitDirOf(dir) {
  const marker = join(dir, '.git')
  let stat
  try { stat = statSync(marker) } catch { return undefined }
  if (stat.isDirectory()) return marker
  if (!stat.isFile()) return undefined
  try {
    const text = readFileSync(marker, 'utf8')
    const match = text.match(/^gitdir:\s*(.+)$/m)
    if (!match) return undefined
    return resolve(dir, match[1].trim())
  } catch { return undefined }
}

/** 这个 gitdir 是不是工作树（形如 <主树>/.git/worktrees/<name>）——主树自己的 .git 不算。 */
function isWorktreeGitDir(gitDir) {
  const normalized = String(gitDir).replace(/\\/g, '/')
  return normalized.indexOf('/.git/worktrees/') >= 0 || normalized.endsWith('/.git/worktrees')
}

/** 工作树的 gitdir（<主树>/.git/worktrees/<name>）→ 主树的 .git 目录。 */
function commonGitDirOf(gitDir) {
  if (!gitDir) return undefined
  // 标准形态：gitdir 里有 commondir 文件（内容通常是 ../..）。
  let commonDirText = ''
  try { commonDirText = readFileSync(join(gitDir, 'commondir'), 'utf8').trim() } catch (error) { commonDirText = '' }
  if (commonDirText) return resolve(gitDir, commonDirText)
  // 推断形态（没有 commondir 的旧 git）：<主树>/.git/worktrees/<name> → 上两级即 <主树>/.git。
  const worktreesParent = dirname(dirname(gitDir))
  if (/\.git$/i.test(worktreesParent) && worktreesParent.length < gitDir.length) return worktreesParent
  return undefined
}

/**
 * 从 cwd 向上查找项目根（含 .project/project.json 的目录）。
 *
 * v6.6（lumio 问题 #4）：**工作树也要能找到项目**。
 * 旧实现只向上找 .project/project.json，而 .project/project.json 不入 git —— 工作树里根本没有它，
 * 于是：
 *   - 工作树在主树下面（lumio 的 .agents/worktrees/...）→ 一路向上撞到主树，**看起来能用**，
 *     但那是巧合：项目根定位事实上依赖了「主树正好是祖先」这个与语义无关的目录形状；
 *   - 工作树在主树旁边（git worktree add ../lumio-wt，完全合法）→ 向上找不到任何 .project，
 *     返回 undefined → computeActor 判定不出项目会话 → **整个项目工具面消失**。
 * 现在：遇到 .git 文件（工作树标记）就解析出主树的 .git，再回到主树目录。找不到才继续向上。
 *
 * 注意：这里只负责「项目根在哪」。**判定在哪个工作树里干活**是另一件事（用会话 cwd），
 * 见 task-tools 的 scopeRoot —— 两者混用正是 P1-2 的成因。
 */
export function findProjectRoot(cwd) {
  if (!cwd) return undefined
  let dir = isAbsolute(cwd) ? cwd : resolve(cwd)
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, '.project', 'project.json'))) return dir
    // 工作树：本目录是 git 工作树根，但 .project 在主树（不入 git）。
    // 只认「工作树」这一种形态：主树的 .git 是目录，此时 commonGitDirOf 会拿到自己的 .git，
    // dirname 后指向主树的**父目录** —— 那不是任何意义上的项目根，必须排除。
    const gitDir = gitDirOf(dir)
    if (gitDir && isWorktreeGitDir(gitDir)) {
      const common = commonGitDirOf(gitDir)
      const mainTree = common ? dirname(common) : undefined
      if (mainTree && mainTree !== dir && existsSync(join(mainTree, '.project', 'project.json'))) return mainTree
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

export function isDirectory(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}

export async function atomicWriteFile(file, content) {
  await mkdir(dirname(file), { recursive: true })
  const temp = file + '.' + process.pid + '.tmp'
  await writeFile(temp, content, 'utf8')
  await rename(temp, file)
}

/** 将文档标题变成可检索的章节标题列表：按 #/##/### 切分 markdown。 */
export function parseMarkdownSections(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/)
  const sections = []
  let current = { heading: '', body: [] }
  const flush = () => {
    const content = current.body.join('\n').trim()
    if (current.heading || content) sections.push({ heading: current.heading || '正文', content })
    current = { heading: '', body: [] }
  }
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.*)$/.exec(line)
    if (m) { flush(); current.heading = m[2].trim() }
    else current.body.push(line)
  }
  flush()
  return sections.filter((s) => s.content.length > 0 || s.heading !== '正文')
}
