// workbench/workspaces/git-adapter.js
// ADR-0013 §5：只读 Git 事实采集。所有可能含空格的路径都按 NUL 记录原样解析，禁止整体 trim。
// 采集失败/仓库损坏必须返回 verified:false（未知），调用方不得将空数组当成“无改动”。

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

function runGitBuffer(root, args, timeoutMs = 12000) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: root, encoding: 'buffer', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false,
  })
}
function runGit(root, args, timeoutMs) { return runGitBuffer(root, args, timeoutMs).toString('utf8') }
function sha256(value) { return createHash('sha256').update(value).digest('hex') }
function canonicalPath(value) {
  try { return realpathSync.native ? realpathSync.native(value) : realpathSync(value) } catch { return resolve(value) }
}
function gitPath(root, value) {
  const text = String(value || '').trim()
  if (!text) return ''
  return canonicalPath(resolve(root, text))
}
function tryGit(root, args, timeoutMs) {
  try { return { ok: true, out: runGit(root, args, timeoutMs) } } catch (error) { return { ok: false, error: String(error && error.message || error) } }
}

export function gitAvailable() {
  try { runGit(process.cwd(), ['--version']); return true } catch { return false }
}

/** 目录是否为 Git 仓库（含 linked worktree：.git 是文件）。 */
export function isGitRepo(root) {
  if (!root || !existsSync(root)) return false
  try { return runGit(root, ['rev-parse', '--is-inside-work-tree']).trim() === 'true' } catch { return false }
}

/** 解析 porcelain v1 -z：XY<space>PATH NUL；重命名/复制再跟一个 NUL 的旧路径。绝不 trim PATH。 */
export function parsePorcelainZ(bufferOrString) {
  const raw = Buffer.isBuffer(bufferOrString) ? bufferOrString.toString('utf8') : String(bufferOrString || '')
  const tokens = raw.split('\0')
  const entries = []
  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i]
    if (!record) continue
    if (record.length < 4 || record[2] !== ' ') throw new Error('invalid porcelain record: ' + JSON.stringify(record.slice(0, 32)))
    const x = record[0]
    const y = record[1]
    let path = record.slice(3)
    let origPath
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = tokens[i + 1]
      if (origPath === undefined) throw new Error('rename record missing source path')
      i += 1
    }
    const untracked = x === '?' && y === '?'
    const ignored = x === '!' && y === '!'
    const unmerged = ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(x + y)
    entries.push({
      x, y, path, origPath, untracked, ignored, unmerged, raw: record,
      indexStatus: x, worktreeStatus: y,
      staged: !untracked && !ignored && x !== ' ' && x !== '?',
      unstaged: !untracked && !ignored && y !== ' ' && y !== '?',
      status: untracked ? 'untracked' : unmerged ? 'conflict' : x === 'R' || y === 'R' ? 'renamed' : x === 'C' || y === 'C' ? 'copied'
        : x === 'D' || y === 'D' ? 'deleted' : x === 'A' ? 'added' : 'modified',
    })
  }
  return entries
}

/** 解析 `git diff --name-status -z`：STATUS NUL path [NUL path]；R/C 有旧、新两个路径。 */
export function parseNameStatusZ(buffer) {
  const tokens = (Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || '')).split('\0')
  const entries = []
  let i = 0
  while (i < tokens.length) {
    const code = tokens[i]
    if (!code) { i += 1; continue }
    const status = code[0]
    if (status === 'R' || status === 'C') {
      const from = tokens[i + 1]; const to = tokens[i + 2]
      if (from === undefined || to === undefined) throw new Error('truncated rename diff record')
      entries.push({ status, from, path: to, origPath: from }); i += 3
    } else {
      const path = tokens[i + 1]
      if (path === undefined) throw new Error('truncated diff record')
      entries.push({ status, path, origPath: path }); i += 2
    }
  }
  return entries
}

function fingerprintFile(abs) {
  try {
    const stat = lstatSync(abs)
    if (stat.isSymbolicLink()) return { type: 'symlink', targetHash: sha256(readlinkSync(abs)), size: stat.size }
    if (stat.isFile()) return { type: 'file', contentHash: sha256(readFileSync(abs)), size: stat.size }
    return { type: 'other', mode: stat.mode }
  } catch { return null }
}

function parseLsFilesZ(buffer) {
  const entries = new Map()
  for (const record of buffer.toString('utf8').split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const [mode, sha, stage] = record.slice(0, tab).split(' ')
    const path = record.slice(tab + 1)
    if (!entries.has(path)) entries.set(path, [])
    entries.get(path).push({ mode, sha, stage: Number(stage) })
  }
  return entries
}

/**
 * 采集完整工作树事实。返回 verified:false 表示未知（不得按干净处理）。
 * changed paths 包含重命名两端（旧路径的删除与新路径的写入都必须经过授权）。
 */
export function inspectWorktree(root) {
  if (!root || !existsSync(root)) return { available: false, verified: false, root, reason: 'root-missing' }
  if (!isGitRepo(root)) return { available: false, verified: false, root, reason: 'not-a-git-worktree' }
  try {
    const canonicalRoot = canonicalPath(root)
    const topRaw = runGit(root, ['rev-parse', '--show-toplevel']).trim()
    const topLevel = canonicalPath(resolve(root, topRaw))
    const gitDirRaw = runGit(root, ['rev-parse', '--absolute-git-dir']).trim()
    const gitDir = canonicalPath(resolve(root, gitDirRaw))
    const commonRaw = runGit(root, ['rev-parse', '--git-common-dir']).trim()
    const commonDir = gitPath(root, commonRaw)
    const headCheck = tryGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'])
    const head = headCheck.ok ? headCheck.out.trim() : null
    const sym = tryGit(root, ['symbolic-ref', '-q', 'HEAD'])
    const branchRef = sym.ok ? sym.out.trim() : null
    const detached = !branchRef
    const branch = branchRef && branchRef.startsWith('refs/heads/') ? branchRef.slice('refs/heads/'.length) : (branchRef || null)
    const treeCheck = head ? tryGit(root, ['rev-parse', '--verify', 'HEAD^{tree}']) : { ok: false }
    const headTree = treeCheck.ok ? treeCheck.out.trim() : null
    const statusBuffer = runGitBuffer(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    const entries = parsePorcelainZ(statusBuffer)
    const ls = parseLsFilesZ(runGitBuffer(root, ['ls-files', '--stage', '-z']))
    const fingerprints = {}
    const changedSet = new Set()
    for (const entry of entries) {
      for (const p of entry.origPath ? [entry.path, entry.origPath] : [entry.path]) changedSet.add(p)
      fingerprints[entry.path] = {
        index: ls.get(entry.path) || null,
        worktree: fingerprintFile(join(topLevel, entry.path)),
        x: entry.x, y: entry.y,
      }
      if (entry.origPath && !fingerprints[entry.origPath]) fingerprints[entry.origPath] = { index: ls.get(entry.origPath) || null, worktree: fingerprintFile(join(topLevel, entry.origPath)), x: entry.x, y: entry.y }
    }
    const indexRows = runGitBuffer(root, ['ls-files', '--stage', '-z'])
    const indexFingerprint = sha256(indexRows)
    let worktrees = []
    const wtList = tryGit(root, ['worktree', 'list', '--porcelain'])
    if (wtList.ok) {
      let current
      for (const line of wtList.out.split(/\r?\n/)) {
        if (line.startsWith('worktree ')) { if (current) worktrees.push(current); current = { path: line.slice(9) } }
        else if (!line.trim()) { if (current) { worktrees.push(current); current = undefined } }
        else if (current && line.startsWith('HEAD ')) current.head = line.slice(5)
        else if (current && line.startsWith('branch ')) current.branchRef = line.slice(7)
        else if (current && line === 'detached') current.detached = true
        else if (current && line === 'bare') current.bare = true
      }
      if (current) worktrees.push(current)
      worktrees = worktrees.map((w) => ({ ...w, canonicalPath: canonicalPath(w.path) }))
    }
    const registered = worktrees.find((w) => w.canonicalPath.toLowerCase() === canonicalRoot.toLowerCase())
    const isMain = canonicalPath(commonDir).toLowerCase() === canonicalPath(gitDir).toLowerCase()
    const worktreeName = isMain ? 'main' : basename(gitDir)
    const repoId = 'repo:' + sha256(canonicalPath(commonDir).toLowerCase())
    const worktreeId = 'wt:' + sha256((canonicalPath(commonDir) + '\0' + worktreeName).toLowerCase())
    /** 相对 baseline 的提交差异（NUL）。Git 失败返回 {ok:false}，不能当空差异。 */
    const diffSince = (baselineSha, compareHead = 'HEAD') => {
      if (!baselineSha) return { ok: false, reason: 'no-baseline', entries: [], paths: [] }
      try {
        const buf = runGitBuffer(root, ['diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', baselineSha, compareHead])
        const list = parseNameStatusZ(buf)
        const paths = []
        for (const d of list) { if (!paths.includes(d.path)) paths.push(d.path); if (d.origPath && d.origPath !== d.path && !paths.includes(d.origPath)) paths.push(d.origPath) }
        return { ok: true, entries: list, paths }
      } catch (error) { return { ok: false, reason: 'git-diff-failed:' + String(error && error.message || error).slice(0, 200), entries: [], paths: [] } }
    }
    return {
      available: true, verified: true, ok: true, root: canonicalRoot, topLevel, canonicalRoot, gitDir, commonDir, repoId, worktreeId,
      isMainWorktree: isMain, branchRef, branch, detached, detachedHead: detached, head, headSha: head, headTree,
      indexFingerprint, entries, dirty: entries.length > 0, changedFiles: [...changedSet], fingerprints,
      status: { entries, indexFingerprint, head, headTree, dirty: entries.length > 0 },
      worktrees, registered: Boolean(registered), registeredFacts: registered || null, diffSince,
    }
  } catch (error) {
    return { available: true, verified: false, ok: false, root, reason: String(error && error.message || error).slice(0, 500) }
  }
}

/** 兼容旧调用：读取事实；unverified 时 verified=false。 */
export function inspectFacts(root) { return inspectWorktree(root) }

export function commitExists(root, sha) {
  if (!sha || !isGitRepo(root)) return false
  try { runGit(root, ['rev-parse', '--verify', String(sha) + '^{commit}']); return true } catch { return false }
}

export function isAncestor(root, ancestor, descendant = 'HEAD') {
  if (!ancestor || !descendant || !isGitRepo(root)) return { ok: false, value: false }
  try {
    runGit(root, ['merge-base', '--is-ancestor', String(ancestor), String(descendant)])
    return { ok: true, value: true }
  } catch (error) {
    // merge-base --is-ancestor：exit 1 = 否；其他退出=未知
    if (error && Number(error.status) === 1) return { ok: true, value: false }
    return { ok: false, value: false, reason: String(error && error.message || error) }
  }
}

export function resolveCommit(root, ref) {
  try { return runGit(root, ['rev-parse', '--verify', String(ref) + '^{commit}']).trim() || null } catch { return null }
}

export function changedFilesBetween(root, base, head) {
  try {
    return parseNameStatusZ(runGitBuffer(root, ['diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', base, head || 'HEAD'])).map((e) => e.path)
  } catch { return [] }
}

/** 当前相对基线的全部改动（提交差异 + 工作树/索引未提交差异）；重命名两端均保留。 */
export function changedSince(root, baselineSha) {
  const facts = inspectWorktree(root)
  if (!facts.verified) return []
  const out = new Set(facts.changedFiles)
  if (baselineSha) {
    const d = facts.diffSince(baselineSha)
    if (!d.ok) return [...out]
    for (const p of d.paths) out.add(p)
  }
  return [...out]
}

/** 创建 detached HEAD 的独立干净快照树，只供 QA/只读分析使用；不创建/切换任何分支，不碰源树。 */
export function createSnapshotWorktree(input = {}) {
  const repoRoot = String(input.repoRoot || '')
  const targetPath = String(input.worktreePath || input.snapshotPath || '')
  if (!repoRoot || !targetPath) throw new Error('createSnapshotWorktree 需要 repoRoot 与 worktreePath')
  if (!isGitRepo(repoRoot)) throw new Error('快照源不是 Git 仓库')
  if (existsSync(targetPath)) throw new Error('快照目录已存在：' + targetPath)
  const baseline = resolveCommit(repoRoot, input.baselineSha || input.commit || 'HEAD')
  if (!baseline) throw new Error('快照提交不存在：' + String(input.baselineSha || 'HEAD'))
  runGit(repoRoot, ['worktree', 'add', '--detach', targetPath, baseline])
  return { worktreePath: canonicalPath(targetPath), baselineSha: baseline, detached: true, readonlySnapshot: true }
}

/** 原子创建独立分支 + linked worktree（默认写任务的落点）。不触碰主树文件或索引。 */
export function createLinkedWorktree(input = {}) {
  const repoRoot = String(input.repoRoot || '')
  const targetPath = String(input.worktreePath || '')
  const branch = String(input.branch || input.branchRef || '').replace(/^refs\/heads\//, '')
  const startPoint = String(input.baselineSha || input.startPoint || 'HEAD')
  if (!repoRoot || !targetPath || !branch) throw new Error('createLinkedWorktree 需要 repoRoot、worktreePath、branch')
  if (!isGitRepo(repoRoot)) throw new Error('repoRoot 不是 Git 仓库')
  if (existsSync(targetPath)) throw new Error('worktreePath 已存在：' + targetPath)
  const check = tryGit(repoRoot, ['check-ref-format', '--branch', branch])
  if (!check.ok) throw new Error('非法分支名：' + branch)
  const baseline = resolveCommit(repoRoot, startPoint)
  if (!baseline) throw new Error('起始提交不存在：' + startPoint)
  runGit(repoRoot, ['worktree', 'add', '-b', branch, targetPath, baseline])
  return { worktreePath: canonicalPath(targetPath), branchRef: 'refs/heads/' + branch, baselineSha: baseline }
}
