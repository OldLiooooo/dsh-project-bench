// 构建标识（P0-2 + ADR-0014 T37）：让「现在装的是哪版、从哪棵树、哪个产物来的」变成可核对的身份。
//
// 口径（ADR-0014 T37）：
//   buildId     —— 由「项目版本 + 完整源 SHA + 构建配置指纹 + 依赖指纹 + 不可变产物摘要 + schema 兼容区间」推导。
//                  版本号和 Tag 只是标签，不能替代产物身份；同样输入得到同一 buildId，任一输入变化得到新 buildId。
//   source      —— 完整源 SHA（40/64 位，不截断）；支持主仓、linked worktree（.git 文件）、detached HEAD、无 Git 的打包安装。
//   dirty       —— 有 git 时可判定 true/false；没有 git 或拿不到结果 → null（「不知道」不能写成「干净」）。
//   loaded/disk —— 进程已加载的版本快照 vs 磁盘当前版本：磁盘被改动时 loaded != disk，明确标 staleLoaded。
//   schemaRange —— 该代码兼容的库 schema 区间（min..max）与当前 SCHEMA_VERSION 分列。
//
// 注意：spawn git 在受限沙箱可能 EPERM，此时 dirty=null、worktreeKind 仍可依据 .git 文件结构判定。
import { existsSync, readFileSync, statSync, readdirSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { SCHEMA_VERSION } from './schema.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKBENCH_DIR = resolve(HERE, '..')
const REPO_ROOT = resolve(HERE, '..', '..')

const EXCLUDED_ARTIFACT_DIRS = new Set(['node_modules', '.git', '.project', '.cache', 'coverage', 'tests', '.artifacts', 'dist', '.tmp', '.nyc_output'])
const LOCK_FILES = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lockb']

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (error) { return undefined }
}

function sortValue(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortValue)
  const out = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue
    out[key] = sortValue(value[key])
  }
  return out
}

export function canonicalJson(value) {
  return JSON.stringify(sortValue(value))
}

export function sha256Hex(input) {
  return createHash('sha256').update(typeof input === 'string' ? input : Buffer.from(input)).digest('hex')
}

function appendRefLines(packedFile, ref, out) {
  if (!existsSync(packedFile)) return
  try {
    for (const line of readFileSync(packedFile, 'utf8').split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue
      const match = /^([0-9a-f]{7,64})\s+(.+)$/i.exec(line.trim())
      if (match && match[2] === ref) out.push(match[1])
    }
  } catch { /* 忽略不可读 packed-refs */ }
}

function readRef(gitDir, commonDir, ref) {
  const candidates = []
  for (const base of [gitDir, commonDir]) {
    if (!base) continue
    const direct = join(base, ...ref.split('/'))
    if (existsSync(direct)) {
      try { candidates.push(readFileSync(direct, 'utf8').trim()) } catch { /* */ }
    }
  }
  appendRefLines(join(gitDir || '', 'packed-refs'), ref, candidates)
  if (commonDir && commonDir !== gitDir) appendRefLines(join(commonDir, 'packed-refs'), ref, candidates)
  return candidates.find((v) => /^[0-9a-f]{7,64}$/i.test(v)) || null
}

/**
 * 读取 Git 源信息：主仓 / linked worktree（.git 文件）/ detached HEAD / 无 Git 打包安装。
 * 不 spawn git 也能拿到完整 SHA/分支；只有 dirty 需要 git status（拿不到 → null）。
 */
export function inspectGitSource(repoRoot) {
  const base = { sha: null, branch: null, detached: false, dirty: null, kind: 'no-git', gitDir: null, commonDir: null, root: repoRoot }
  if (!repoRoot) return base
  try {
    const dotGit = join(repoRoot, '.git')
    if (!existsSync(dotGit)) return { ...base, kind: 'no-git' }
    let gitDir = null
    let linked = false
    if (statSync(dotGit).isDirectory()) {
      gitDir = dotGit
    } else {
      const content = readFileSync(dotGit, 'utf8').trim()
      const match = /^gitdir:\s*(.+)$/i.exec(content)
      if (!match) return { ...base, kind: 'unknown' }
      linked = true
      gitDir = resolve(repoRoot, match[1].trim())
    }
    if (!existsSync(gitDir)) return { ...base, kind: 'unknown' }
    let commonDir = gitDir
    const commonFile = join(gitDir, 'commondir')
    if (existsSync(commonFile)) {
      try { commonDir = resolve(gitDir, readFileSync(commonFile, 'utf8').trim()) } catch { /* */ }
    }
    const headFile = join(gitDir, 'HEAD')
    if (!existsSync(headFile)) return { ...base, kind: 'unknown', gitDir, commonDir }
    const head = readFileSync(headFile, 'utf8').trim()
    let sha = null
    let branch = null
    let detached = false
    if (head.startsWith('ref:')) {
      const ref = head.slice(4).trim()
      branch = ref.replace(/^refs\/heads\//, '')
      sha = readRef(gitDir, commonDir, ref)
    } else if (/^[0-9a-f]{7,64}$/i.test(head)) {
      sha = head
      detached = true
    }
    const kind = linked ? (detached ? 'detached' : 'linked') : (detached ? 'detached' : 'main')
    return { sha: sha ? sha.toLowerCase() : null, branch, detached, dirty: null, kind, gitDir, commonDir, root: repoRoot }
  } catch {
    return { ...base, kind: 'unknown' }
  }
}

/** 脏树判定：只看 workbenchDir（相对仓库）；git 不可用/非仓库 → null。 */
export function gitDirty(repoRoot, workbenchDir, source) {
  if (!source || source.kind === 'no-git' || source.kind === 'unknown') return null
  try {
    const rel = relative(repoRoot, workbenchDir).split(sep).join('/')
    const args = ['status', '--porcelain', '--untracked-files=all']
    if (rel && !rel.startsWith('..')) args.push('--', rel)
    const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', timeout: 4000 })
    if (result.error || result.status !== 0) return null
    return String(result.stdout || '').trim() !== ''
  } catch {
    return null
  }
}

/** 遍历产物目录（排除 node_modules/.git/tests/临时目录等），返回排序后的相对路径。 */
function listArtifactFiles(dir) {
  const out = []
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const name = entry.name
    if (entry.isDirectory()) {
      if (EXCLUDED_ARTIFACT_DIRS.has(name) || name.startsWith('.tmp')) continue
      out.push(...listArtifactFiles(join(dir, name)))
    } else if (entry.isFile()) {
      if (/\.(log|tmp|bak)$/i.test(name)) continue
      out.push(join(dir, name))
    }
  }
  return out
}

/** 不可变产物摘要：按相对路径排序后对「路径 + 内容」逐文件 sha256 再整体 sha256。 */
export function computeArtifactDigest(workbenchDir) {
  const files = listArtifactFiles(workbenchDir).sort((a, b) => {
    const ra = relative(workbenchDir, a).split(sep).join('/')
    const rb = relative(workbenchDir, b).split(sep).join('/')
    return ra < rb ? -1 : ra > rb ? 1 : 0
  })
  const hash = createHash('sha256')
  for (const file of files) {
    const rel = relative(workbenchDir, file).split(sep).join('/')
    let content
    try { content = readFileSync(file) } catch { continue }
    hash.update(rel, 'utf8'); hash.update('\0'); hash.update(sha256Hex(content)); hash.update('\n')
  }
  return { digest: 'sha256:' + hash.digest('hex'), fileCount: files.length }
}

function configSourceOf(pkg) {
  return {
    name: pkg.name, version: pkg.version, type: pkg.type, main: pkg.main, module: pkg.module, exports: pkg.exports,
    scripts: pkg.scripts, files: pkg.files, dsh: pkg.dsh, engines: pkg.engines, peerDependencies: pkg.peerDependencies,
    optionalDependencies: pkg.optionalDependencies, build: pkg.build,
  }
}

function dependencyFingerprintOf(repoRoot, workbenchDir, pkg) {
  const found = []
  const seen = new Set()
  for (const dir of [workbenchDir, repoRoot]) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    for (const name of LOCK_FILES) {
      const file = join(dir, name)
      if (!existsSync(file) || seen.has(file)) continue
      seen.add(file)
      try { found.push({ name, content: readFileSync(file) }) } catch { /* */ }
    }
  }
  if (found.length > 0) {
    const hash = createHash('sha256')
    for (const item of found.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      hash.update(item.name, 'utf8'); hash.update('\0'); hash.update(item.content); hash.update('\n')
    }
    return { fingerprint: 'sha256:' + hash.digest('hex'), source: 'lockfile:' + found.map((f) => f.name).sort().join(',') }
  }
  const deps = { dependencies: pkg.dependencies || {}, devDependencies: pkg.devDependencies || {} }
  return { fingerprint: 'sha256:' + sha256Hex(canonicalJson(deps)), source: 'package.json:dependencies' }
}

/**
 * 收集磁盘当前构建身份（不读写全局缓存）。
 * @param {object} [options] { repoRoot?, workbenchDir?, artifactDigest?, projectVersion?, now?, schemaMin?, schemaMax? }
 */
export function collectBuildIdentity(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const workbenchDir = resolve(opts.workbenchDir || WORKBENCH_DIR)
  const repoRoot = resolve(opts.repoRoot || (opts.workbenchDir ? dirname(workbenchDir) : REPO_ROOT))
  const pkg = readJson(join(workbenchDir, 'package.json')) || {}
  const source = inspectGitSource(repoRoot)
  source.dirty = gitDirty(repoRoot, workbenchDir, source)
  const plugin = String(pkg.name || '@local/dsh-project-workbench')
  const projectVersion = String(opts.projectVersion || pkg.version || 'unknown')
  const configFingerprint = 'sha256:' + sha256Hex(canonicalJson(configSourceOf(pkg)))
  const dep = dependencyFingerprintOf(repoRoot, workbenchDir, pkg)
  let artifactDigest
  let artifactFileCount = null
  let artifactSource = 'computed'
  if (typeof opts.artifactDigest === 'string' && opts.artifactDigest.trim() !== '') {
    artifactDigest = opts.artifactDigest.trim()
    artifactSource = 'provided'
  } else {
    const computed = computeArtifactDigest(workbenchDir)
    artifactDigest = computed.digest
    artifactFileCount = computed.fileCount
  }
  const pkgRange = pkg.schemaRange || (pkg.workbench && pkg.workbench.schemaRange) || {}
  let schemaMin = Number(opts.schemaMin !== undefined ? opts.schemaMin : (pkgRange.min !== undefined ? pkgRange.min : (pkg.schemaMin !== undefined ? pkg.schemaMin : 1)))
  let schemaMax = Number(opts.schemaMax !== undefined ? opts.schemaMax : (pkgRange.max !== undefined ? pkgRange.max : SCHEMA_VERSION))
  if (!Number.isFinite(schemaMin)) schemaMin = 1
  if (!Number.isFinite(schemaMax)) schemaMax = SCHEMA_VERSION
  if (schemaMin > schemaMax) schemaMin = schemaMax
  const schemaRange = { min: schemaMin, max: schemaMax }
  const identity = {
    projectVersion,
    sourceSha: source.sha,
    configFingerprint,
    dependencyFingerprint: dep.fingerprint,
    artifactDigest,
    schemaRange,
  }
  const buildId = 'build-' + sha256Hex(canonicalJson(identity)).slice(0, 32)
  const generatedAt = typeof opts.now === 'function' ? new Date(opts.now()).toISOString() : new Date().toISOString()
  return {
    buildId,
    plugin,
    version: projectVersion,
    projectVersion,
    commit: source.sha ? source.sha.slice(0, 12) : null,
    sourceSha: source.sha,
    branch: source.branch,
    detached: source.detached,
    dirty: source.dirty,
    worktreeKind: source.kind,
    schemaVersion: SCHEMA_VERSION,
    schemaRange,
    configFingerprint,
    dependencyFingerprint: dep.fingerprint,
    dependencyFingerprintSource: dep.source,
    artifactDigest,
    artifactDigestAlgorithm: 'sha256',
    artifactDigestSource: artifactSource,
    artifactFileCount,
    generatedAt,
    workbenchDir,
    repoRoot,
    source: { ...source },
  }
}

const loadedSnapshots = new Map()
const diskCache = new Map()

/**
 * 读取构建身份：顶层镜像磁盘当前版本（兼容旧调用方），同时显式给出 loaded / disk。
 * loaded 在第一次看到该 (repoRoot, workbenchDir) 时固定；refresh:true 重读磁盘并与 loaded 对比。
 */
export function readBuildInfo(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const workbenchDir = resolve(opts.workbenchDir || WORKBENCH_DIR)
  const repoRoot = resolve(opts.repoRoot || (opts.workbenchDir ? dirname(workbenchDir) : REPO_ROOT))
  const key = repoRoot + '|' + workbenchDir
  if (opts.refresh !== true && diskCache.has(key) && !opts.projectVersion) return diskCache.get(key)
  const disk = collectBuildIdentity(opts)
  let loaded = loadedSnapshots.get(key)
  if (!loaded) {
    loaded = disk
    loadedSnapshots.set(key, loaded)
  }
  const info = {
    ...disk,
    loaded,
    disk,
    loadedBuildId: loaded.buildId,
    diskBuildId: disk.buildId,
    matchesDisk: loaded.buildId === disk.buildId,
    staleLoaded: loaded.buildId !== disk.buildId,
  }
  diskCache.set(key, info)
  return info
}

/** 一行可读串，用于启动日志与回执。 */
export function describeBuild(info) {
  const value = info || readBuildInfo()
  const kind = value.worktreeKind ? ' tree=' + value.worktreeKind : ''
  return value.plugin + '@' + value.version
    + ' commit=' + (value.commit || 'unknown')
    + (value.branch ? '(' + value.branch + ')' : '')
    + (value.dirty === true ? ' +dirty' : value.dirty === false ? '' : ' +dirty?')
    + ' schema=v' + value.schemaVersion
    + (value.buildId ? ' build=' + value.buildId : '')
    + kind
}

/** 测试辅助：清空 loaded/disk 快照缓存（模拟进程重启后重新加载）。 */
export function resetBuildInfoCache() {
  loadedSnapshots.clear()
  diskCache.clear()
}

export { WORKBENCH_DIR, REPO_ROOT, LOCK_FILES }
