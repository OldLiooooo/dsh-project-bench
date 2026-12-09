// 命令闸门（G1 审计留痕 + G2 QA/调研 worktree 清理防护）
//
// 事故（2026-12-09，审计见 report/qa-overbroad-worktree-remove-audit）：
//   QA 会话在收尾时执行
//     Get-ChildItem .tmp -Directory -Filter 'qa-*' | ForEach-Object { git worktree remove --force $_.FullName }
//   真的摘掉 15 条已注册 worktree，其中 12 条属于别的会话（8 条整棵删除 + 4 条挖空）。
// 根因不是「git worktree remove 危险」，而是**目标来自枚举而不是静态单路径**：
// 命令看起来只是一条，实际删多少、删谁的，平台在执行前完全看不出来。
//
// 闸门挂在 tools/pre-execute（.runtime/dsh-tools/lib/pipeline.js:386），命令文本在 exec.arguments：
//   - pwsh / bash / pwsh_persistent / bash_persistent：args.command
//   - terminal_send：args.text（敲进已存在终端里的命令；无法拿到该终端 cwd，归属按会话根判断）
// 裁决契约：返回 { kind: 'deny', reason } 直接成为 tool error；返回 next() 则放行。
//
// G1（所有项目会话）：命中破坏性 git 命令就写 events（kind=guard/git-destructive）+ logger.warn，
//   但**不改变行为**（放行）。解决「事后查不到谁在什么时候删了什么」——事故里 72 行打印
//   有 57 行是空操作、stderr 被吞、单条退出码丢失，根因就是没有平台侧留痕。
//
// G2（QA / 调研角色）：只拦「目标无法静态确认」与「不属于本会话」的 worktree 清理，以及
//   QA/调研没有正当用途的破坏性命令（prune / reset --hard / clean -f / checkout -- / branch -D /
//   push --force / stash drop|clear）。不是简单禁动词：会话必须能清自己的树，否则临时树只会越堆越多，
//   下一次又会有人写更宽的 glob。
//
// 归属判据（按强度从高到低）：
//   1. 本会话本进程用 `git worktree add <path>` 创建过（内存登记）；
//   2. 目标等于本会话当前 cwd（create_worktree 会把会话 cwd 切到新树）；
//   3. 路径名包含本会话 id 的 UUID 前 8 位（DSH 生成的 worktree 名形如 `<prefix><uuid8>-<4hex>`）。
// 都不满足 → deny，reason 直接给正确做法（一次一棵、字面路径、先用
// `git worktree list --porcelain` 核对归属；批量/他人目录报 PM）。
import { resolve as resolvePath } from 'node:path'
import { resolveActor, isProjectActor } from '../orchestration.js'

/** 能携带命令文本的工具。terminal_open 只有 cwd，不在此列。 */
export const COMMAND_TOOL_NAMES = Object.freeze([
  'pwsh', 'bash', 'ops_bash', 'pwsh_persistent', 'bash_persistent', 'terminal_send',
])

/** 事件 kind：所有破坏性 git 命令的审计行。 */
export const GUARD_EVENT_KIND = 'guard/git-destructive'

/** 命令原文写事件时的上限：审计要能复核，但不能让一条巨长脚本把 events 撑爆。 */
export const COMMAND_AUDIT_MAX_CHARS = 4000

/**
 * 「目标不是静态单路径」的信号。命中任意一个就不做归属比对，直接按「过宽」处理。
 * 这些正是事故命令的形态：枚举目录（Get-ChildItem）、循环（foreach/ForEach-Object）、
 * 变量（$_.FullName / $d.）、通配（*）。
 */
const ENUMERATION_MARKERS = [
  /\bGet-ChildItem\b/i,
  /\bGet-Item\b/i,
  /\bGet-ItemProperty\b/i,
  /\bResolve-Path\b/i,
  /\bSelect-Object\b/i,
  /\bWhere-Object\b/i,
  /\bForEach-Object\b/i,
  /\bforeach\s*\(/i,
  /\bfor\s+\w+\s+in\b/i,
  /\bwhile\s+read\b/i,
  /\bxargs\b/i,
  /\bfind\b[^\n;]*\s-exec\b/i,
  /\$\(/,
  /\bgci\b/i,
]

/** 每条命令里「git 子命令」的出现位置：要求前面有 git，避免 echo "worktree remove" 也算。 */
function gitVerbPattern(verbPattern) {
  return new RegExp('\\bgit(?:\\.exe)?\\b[^\\n;|]{0,160}?\\b' + verbPattern, 'gi')
}

const WORKTREE_REMOVE_RE = gitVerbPattern('worktree\\s+remove\\b')
const WORKTREE_PRUNE_RE = gitVerbPattern('worktree\\s+prune\\b')
const WORKTREE_ADD_RE = gitVerbPattern('worktree\\s+add\\b')

/** QA/调研之外的角色不拦的破坏性命令：命中只进审计（G1）。 */
const DESTRUCTIVE_PATTERNS = [
  { op: 'reset-hard', re: /\bgit(?:\.exe)?\b[^\n;|]{0,160}?\breset\b[^\n;]*?\s--hard\b/i, label: 'git reset --hard' },
  { op: 'clean-force', re: /\bgit(?:\.exe)?\b[^\n;|]{0,160}?\bclean\b[^\n;]*?\s(?:--force\b|-[A-Za-z]*f[A-Za-z]*\b)/i, label: 'git clean -f' },
  { op: 'checkout-paths', re: /\bgit(?:\.exe)?\b[^\n;|]{0,160}?\bcheckout\b[^\n;]*?(?:\s--\s|\s--$|\s\.(?:\s|;|$))/i, label: 'git checkout -- <路径>' },
  { op: 'restore-paths', re: /\bgit(?:\.exe)?\b[^\n;|]{0,160}?\brestore\b[^\n;]*?(?:\s--\s|\s--$|\s\.(?:\s|;|$))/i, label: 'git restore <路径>' },
  { op: 'branch-delete', re: /\bgit(?:\.exe)?\b[^\n;|]{0,160}?\bbranch\b[^\n;]*?\s-[dD]\b/i, label: 'git branch -D' },
  { op: 'push-force', re: /\bgit(?:\.exe)?\b[^\n;|]{0,160}?\bpush\b[^\n;]*?\s(?:--force(?:-with-lease)?\b|-f\b)/i, label: 'git push --force' },
  { op: 'stash-destroy', re: /\bgit(?:\.exe)?\b[^\n;|]{0,160}?\bstash\s+(?:drop|clear)\b/i, label: 'git stash drop/clear' },
]

const OP_LABELS = {
  'worktree-remove': 'git worktree remove',
  'worktree-prune': 'git worktree prune',
  'reset-hard': 'git reset --hard',
  'clean-force': 'git clean -f',
  'checkout-paths': 'git checkout -- <路径>',
  'restore-paths': 'git restore <路径>',
  'branch-delete': 'git branch -D',
  'push-force': 'git push --force',
  'stash-destroy': 'git stash drop/clear',
}

/** 本进程内「哪个会话 add 了哪棵工作树」的登记表。key 见 ownerKey()。 */
const ownedWorktrees = new Map()

/**
 * 从工具调用参数里取命令文本。取不到就不归本闸门管。
 * @param {string} toolName
 * @param {object} args
 * @returns {string|undefined}
 */
export function extractCommandText(toolName, args) {
  if (!COMMAND_TOOL_NAMES.includes(toolName)) return undefined
  if (!args || typeof args !== 'object') return undefined
  if (typeof args.command === 'string' && args.command.trim() !== '') return args.command
  if (typeof args.text === 'string' && args.text.trim() !== '') return args.text
  return undefined
}

/**
 * 扫描一条命令里的破坏性 git 操作。
 * 返回 findings（可能多条）；空数组表示不是本闸门关心的命令。
 * @param {string} commandText
 * @returns {{op:string, targets:string[], dynamic:boolean, count:number}[]}
 */
export function scanDestructiveGit(commandText) {
  const text = String(commandText || '')
  if (!/\bgit\b/i.test(text)) return []
  const findings = []

  const removeMatches = [...text.matchAll(WORKTREE_REMOVE_RE)]
  if (removeMatches.length > 0) {
    const targets = removeMatches.map((match) => firstPositionalToken(text, match.index + match[0].length))
    // 一次命令里出现多条 remove（循环体），或目标带变量/通配/枚举，都算「目标不唯一」。
    const dynamic = removeMatches.length > 1 || targets.some((target) => targetLooksDynamic(text, target))
    findings.push({ op: 'worktree-remove', targets, dynamic, count: removeMatches.length })
  }

  const pruneMatches = [...text.matchAll(WORKTREE_PRUNE_RE)]
    // --dry-run / -n 只打印将被清理的注册，不写任何东西：对 QA/调研是合法的核对动作。
    .filter((match) => !/\s(?:--dry-run|-n)\b/.test(text.slice(match.index, match.index + 160)))
  if (pruneMatches.length > 0) {
    findings.push({ op: 'worktree-prune', targets: [], dynamic: true, count: pruneMatches.length })
  }

  for (const pattern of DESTRUCTIVE_PATTERNS) {
    if (pattern.re.test(text)) findings.push({ op: pattern.op, targets: [], dynamic: true, count: 1 })
  }

  return findings
}

/**
 * QA/调研/测试角色判定（G2 的适用口径）。三类都属于「只读验收/调研」：
 * - QA 会话：kind === 'qa'（会话表 role 是「测试」）；
 * - 登记成 task 的验收会话：kind === 'task' + role === '测试'（2026-12-09 事故复查发现
 *   库里有 14 个这种会话；旧口径只认 kind === 'qa'，它们整批落在 G2 护栏外）；
 * - 调研：只读角色 task，role === '调研'。
 * 码农/发布等实现角色不在此列（它们要能清自己的树，不能被误杀）。
 */
export function isQaLikeActor(actor) {
  if (!actor) return false
  return actor.kind === 'qa' || actor.role === '调研' || actor.role === '测试'
}

/**
 * 归属判断：这棵 worktree 能不能算当前会话自己的。
 * @param {object} actor resolveActor 的结果
 * @param {string|undefined} baseDir 相对路径的解析基准（工具 workdir 或会话 cwd）
 * @param {string} rawTarget 命令里的原始目标
 * @returns {{owned:boolean, target:string|undefined}}
 */
export function worktreeOwnership(actor, baseDir, rawTarget) {
  const target = normalizeTarget(baseDir, rawTarget)
  if (!target) return { owned: false, target: undefined }
  const cwd = normalizedPath(actor && (actor.cwd || actor.root))
  if (cwd && target === cwd) {
    return { owned: true, target }
  }
  const owned = ownedWorktrees.get(ownerKey(actor))
  if (owned && owned.has(target)) return { owned: true, target }
  const uuid8 = sessionUuid8(actor)
  if (uuid8 && target.includes(uuid8)) return { owned: true, target }
  return { owned: false, target }
}

/**
 * 裁决（纯函数，便于单测）。只有 findings 非空且 actor 是 QA/调研/测试时才可能 deny。
 * @param {object} actor
 * @param {object[]} findings scanDestructiveGit 的结果
 * @param {string|undefined} baseDir
 * @returns {{deny:boolean, reason?:string}}
 */
export function decideDestructiveCommand(actor, findings, baseDir) {
  if (!Array.isArray(findings) || findings.length === 0) return { deny: false }
  if (!isQaLikeActor(actor)) return { deny: false }

  for (const finding of findings) {
    if (finding.op === 'worktree-remove') {
      if (finding.dynamic) {
        return {
          deny: true,
          reason: 'QA/调研/测试 角色不能执行「目标不唯一」的 worktree 清理：这条命令用枚举/循环/通配/变量拼出目标'
            + '（Get-ChildItem / foreach / ForEach-Object / $_. / * 之类），平台无法在执行前确认这些树属于本会话。'
            + '2026-12-09 的事故正是这样真删了 15 条 worktree，其中 12 条属于别的会话。'
            + '正确做法：一次只清一棵，路径写全，并先 `git worktree list --porcelain` 核对归属；'
            + '需要批量清理或清理他人目录 → 用 session_task_report 报 PM，由实现/发布会话处理。',
        }
      }
      const target = finding.targets[0]
      if (!target) {
        return {
          deny: true,
          reason: 'QA/调研/测试 角色的 worktree 清理没有可静态确认的目标路径。'
            + '请一次只清一棵，并把路径写全：`git worktree remove <字面路径>`；批量/他人目录报 PM。',
        }
      }
      const ownership = worktreeOwnership(actor, baseDir, target)
      if (!ownership.owned) {
        return {
          deny: true,
          reason: 'QA/调研/测试 角色只能清理本会话自己的工作树：' + target + ' 既不等于本会话 cwd，'
            + '也不是本会话 `git worktree add` 创建或带本会话 id 的树。'
            + '先 `git worktree list --porcelain` 核对归属；要清理别的会话的树 → 用 session_task_report 报 PM。',
        }
      }
      continue
    }
    if (finding.op === 'worktree-prune') {
      return {
        deny: true,
        reason: 'QA/调研/测试 角色不得执行 `git worktree prune`：它会一次性摘掉所有失效 worktree 的注册信息，'
          + '无法限定到单棵。要清理自己的树请用 `git worktree remove <字面路径>`；'
          + '批量/归属不明的问题用 session_task_report 报 PM。',
      }
    }
    return {
      deny: true,
      reason: 'QA/调研/测试 角色不得执行破坏性 git 命令 `' + (OP_LABELS[finding.op] || finding.op) + '`：'
        + '验收/调研会话不改工作树、分支或远端历史。'
        + '确需执行 → 用 session_task_report 报 PM，由实现/发布会话处理。',
    }
  }
  return { deny: false }
}

/**
 * 记录本会话 `git worktree add <path>` 的产物，供后续 remove 的归属判断。
 * 只在命令里出现 worktree add 时解析；解析失败静默忽略（宁可漏记，不误杀删除）。
 */
export function recordWorktreeAdds(actor, commandText, baseDir) {
  const text = String(commandText || '')
  if (!/\bworktree\s+add\b/i.test(text)) return
  const key = ownerKey(actor)
  const owned = ownedWorktrees.get(key) || new Set()
  for (const match of text.matchAll(WORKTREE_ADD_RE)) {
    const target = worktreeAddTarget(text, match.index + match[0].length)
    const normalized = normalizeTarget(baseDir, target)
    if (normalized) owned.add(normalized)
  }
  if (owned.size > 0) ownedWorktrees.set(key, owned)
}

/** 测试用：清空本进程的归属登记（避免用例之间互相污染）。 */
export function resetOwnedWorktreesForTests() {
  ownedWorktrees.clear()
}

/**
 * 注册 G1/G2 闸门。返回 disposer。
 * @param {object} ctx 需 ctx.on（waterfall：返回值非 undefined 即为决策）
 * @param {object} deps resolveActor 依赖（registry/store）
 */
export function registerCommandGuard(ctx, deps) {
  if (!ctx || typeof ctx.on !== 'function') return function () {}
  const handler = async function (exec, next) {
    try {
      const toolName = exec && typeof exec.name === 'string' ? exec.name : ''
      const args = exec && exec.arguments
      const command = extractCommandText(toolName, args)
      if (command && /\bgit\b/i.test(command)) {
        const actor = resolveActor(deps, exec.agent)
        if (isProjectActor(actor)) {
          const baseDir = baseDirOf(actor, args)
          recordWorktreeAdds(actor, command, baseDir)
          const findings = scanDestructiveGit(command)
          if (findings.length > 0) {
            const decision = decideDestructiveCommand(actor, findings, baseDir)
            auditCommand(ctx, actor, toolName, command, findings, decision)
            if (decision.deny) {
              try {
                ctx.logger?.warn?.('project-workbench: 已拒绝破坏性 git 命令（' + (actor.role || actor.kind)
                  + ' / ' + toolName + '）：' + clip(command, 300))
              } catch (error) { /* logger 不可用 */ }
              return { kind: 'deny', reason: decision.reason }
            }
          }
        }
      }
    } catch (error) {
      // 解析失败不拦截：宁可漏拦一条，不可让闸门自己把正常命令卡死。
    }
    return next()
  }
  ctx.on('tools/pre-execute', handler)
  return function () { try { ctx.off?.('tools/pre-execute', handler) } catch (error) { /* ignore */ } }
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

/** 写审计事件 + warn。事件写失败不影响裁决（尤其 deny 必须生效）。 */
function auditCommand(ctx, actor, toolName, command, findings, decision) {
  const payload = {
    tool: toolName,
    role: actor.role,
    roleKind: actor.kind,
    dshSessionId: actor.dshSessionId,
    sliceId: actor.sliceId,
    cwd: actor.cwd || actor.root,
    command: clip(command, COMMAND_AUDIT_MAX_CHARS),
    decision: decision.deny ? 'deny' : 'allow',
    reason: decision.deny ? decision.reason : undefined,
    findings: findings.map((finding) => ({
      op: finding.op,
      dynamic: finding.dynamic,
      count: finding.count,
      targets: finding.targets,
    })),
  }
  try {
    if (actor.db && typeof actor.db.appendEvent === 'function') {
      const append = () => actor.db.appendEvent({
        kind: GUARD_EVENT_KIND,
        subjectType: 'session',
        subjectId: actor.session ? actor.session.id : undefined,
        role: actor.role,
        sliceId: actor.sliceId,
        payload,
      })
      // appendEvent 的 seq 来自 MAX(seq)+1：标准做法是包在 tx() 里，避免并发命令撞唯一约束丢审计。
      if (typeof actor.db.tx === 'function') actor.db.tx(append)
      else append()
    }
  } catch (error) { /* 事件写失败不影响拒绝 */ }
  try {
    ctx.logger?.warn?.('project-workbench: 破坏性 git 命令 ' + payload.decision + '（'
      + (actor.role || actor.kind) + ' / ' + toolName + '）：' + clip(command, 300))
  } catch (error) { /* logger 不可用 */ }
}

function ownerKey(actor) {
  if (!actor) return 'unknown'
  const sessionId = actor.session && actor.session.id ? actor.session.id : actor.dshSessionId
  return String(sessionId || 'unknown')
}

/** 会话 id 里的 UUID 前 8 位；DSH 生成的 worktree 名会带上它。 */
function sessionUuid8(actor) {
  const id = String((actor && actor.dshSessionId) || '')
  const match = /([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(id)
  return match ? match[1].toLowerCase() : undefined
}

function baseDirOf(actor, args) {
  const cwd = actor && (actor.cwd || actor.root)
  if (!cwd) return undefined
  const workdir = args && typeof args.workdir === 'string' ? args.workdir : undefined
  if (!workdir) return cwd
  if (isAbsolutePath(workdir)) return workdir
  return resolvePath(cwd, workdir)
}

function isAbsolutePath(value) {
  return typeof value === 'string' && (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\'))
}

function normalizedPath(value) {
  if (!value) return undefined
  try {
    const resolved = resolvePath(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  } catch (error) {
    return undefined
  }
}

/** 相对路径按 baseDir 解析；绝对路径原样规范化。解析不出返回 undefined。 */
function normalizeTarget(baseDir, rawTarget) {
  if (!rawTarget || typeof rawTarget !== 'string') return undefined
  const target = rawTarget.trim()
  if (target === '' || target.startsWith('~')) return undefined
  if (isAbsolutePath(target)) return normalizedPath(target)
  if (!baseDir) return undefined
  return normalizedPath(resolvePath(baseDir, target))
}

/**
 * 读 `worktree remove` 之后的第一个非选项 token 作为目标。
 * 遇到语句分隔符（; | ) } 换行 &&）就停，避免把后一条命令的参数算进来。
 * 引号内的空格保留（路径带空格必须写全引号）。
 */
function firstPositionalToken(text, start) {
  const tokens = readTokens(text, start)
  for (const token of tokens) {
    if (token === '--') continue
    if (token.startsWith('-')) continue
    return token
  }
  return undefined
}

/** `worktree add` 的目标：跳过 -b/-B/--reason 的参数，第一个非选项 token 是路径。 */
function worktreeAddTarget(text, start) {
  const tokens = readTokens(text, start)
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '--') continue
    if (token === '-b' || token === '-B' || token === '--reason') {
      index += 1
      continue
    }
    if (token.startsWith('-')) continue
    return token
  }
  return undefined
}

function readTokens(text, start) {
  const tokens = []
  let current = ''
  let quote = null
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index]
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = '' }
      continue
    }
    if (ch === ';' || ch === '|' || ch === ')' || ch === '}' || ch === '\n' || ch === '\r') break
    if (ch === '&' && text[index + 1] === '&') break
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

/** 目标里出现变量/通配/子表达式，或整条命令出现枚举/循环标记 → 目标不唯一。 */
function targetLooksDynamic(commandText, target) {
  if (!target) return true
  if (/[$*?`[\]()]/.test(target) || target.includes('%')) return true
  return ENUMERATION_MARKERS.some((marker) => marker.test(commandText))
}

function clip(text, max) {
  const value = String(text || '')
  return value.length <= max ? value : value.slice(0, max) + '…[truncated ' + (value.length - max) + ' chars]'
}
