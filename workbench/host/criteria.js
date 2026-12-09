// 判据执行器（ADR-0006 D1 / S1）：把命令判据从模型自述变成 Host 真实执行。
//
// 边界（与 ADR-0006 §5 一致，别在这里放宽）：
//   - argv 只来自 project.json 的 criteria[]，运行期只能按名字选；传 argv/cwd/timeout 直接拒；
//   - cwd 锁在项目根（相对路径必须落在根内）；
//   - 输出只留尾段，全量算 hash：尾段给人看，hash 用来判是不是同一次输出；
//   - 环境变量按白名单继承，判据要密钥就往白名单加，不整份继承；
//   - 它不是安全沙箱：与 ADR-0001 的 T1 同一口径，解决跑挂/跑飞，不解决恶意判据偷数据。
//
// 为什么必须在 Host 里跑：会话侧 PTC/沙箱里 child_process.spawn 是 EPERM（checkers.js 已记录），
// 而 Host 进程不受会话沙箱约束（scope.js 一直用 execFileSync 跑 git）。这就是只有插件能做的部分。
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isAbsolute, resolve, relative } from 'node:path'
import { fail } from './db.js'
import { newId, nowIso } from './util.js'
import { addEvidence } from './store.js'

export const MAX_CONCURRENT = 2
export const DEFAULT_TIMEOUT_MS = 300000
export const MAX_TIMEOUT_MS = 1800000
export const OUTPUT_TAIL_CHARS = 16384

// 只继承跑判据需要的东西：整份 env 继承会把凭据顺手喂给判据（判据是项目代码，不该默认拿到密钥）。
const ENV_ALLOW = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL', 'NODE_OPTIONS']

let runningCount = 0
const activeChildren = new Map()

export function tailText(text, limit) {
  const value = text === undefined || text === null ? '' : String(text)
  if (value.length <= limit) return value
  return '[...output truncated, showing last ' + limit + ' chars]' + String.fromCharCode(10) + value.slice(value.length - limit)
}

function buildEnv() {
  const env = {}
  for (const key of ENV_ALLOW) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * 读 project.json 的 criteria[]。容错但不假装：非法条目跳过并记 valid:false，
 * 让调用方在 requireCriteria 时看到「声明了但不可用」，而不是静默当成没声明。
 */
export function normalizeCriteria(projectJson) {
  const raw = projectJson && Array.isArray(projectJson.criteria) ? projectJson.criteria : []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (!name || seen.has(name)) continue
    seen.add(name)
    const argv = Array.isArray(item.argv) ? item.argv.map(function (part) { return String(part) }) : []
    out.push({
      name: name,
      argv: argv,
      cwd: typeof item.cwd === 'string' && item.cwd.trim() ? item.cwd.trim() : undefined,
      timeoutMs: Number.isFinite(Number(item.timeoutMs)) && Number(item.timeoutMs) > 0 ? Math.min(Number(item.timeoutMs), MAX_TIMEOUT_MS) : undefined,
      tier: typeof item.tier === 'string' ? item.tier : undefined,
      valid: argv.length > 0,
    })
  }
  return out
}

export function listCriteria(projectJson) {
  return normalizeCriteria(projectJson).map(function (item) {
    return { name: item.name, argv: item.argv, cwd: item.cwd, timeoutMs: item.timeoutMs || DEFAULT_TIMEOUT_MS, tier: item.tier, valid: item.valid }
  })
}

export function requireCriteria(projectJson, name) {
  const declared = normalizeCriteria(projectJson)
  if (declared.length === 0) {
    throw fail('CRITERIA_NOT_DECLARED', '项目还没有声明判据：project.json 里加 criteria[] 才能跑（形如 [{name, argv}]）。这不是跳过，是没配。', { hint: 'project.json#criteria' })
  }
  const found = declared.find(function (item) { return item.name === name })
  if (!found) {
    throw fail('CRITERIA_UNKNOWN_NAME', '未声明的判据名：' + name + '；已声明：' + declared.map(function (item) { return item.name }).join(', '), { declared: declared.map(function (item) { return item.name }) })
  }
  if (!found.valid) throw fail('CRITERIA_INVALID', '判据 argv 为空，无法执行：' + name)
  return found
}

export function guardRunnerArgs(args) {
  const forbidden = ['argv', 'args', 'cwd', 'timeoutMs', 'timeout']
  for (const key of forbidden) {
    if (args && args[key] !== undefined) {
      throw fail('CRITERIA_ARGV_FORBIDDEN', '判据只能按名字选：运行期传 ' + key + ' 等于绕过白名单（谁能改 argv，谁就能造一条 exit 0）。')
    }
  }
}

export function headShaOf(root) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 5000 }).trim() || undefined
  } catch (error) {
    return undefined
  }
}

function resolveCwd(root, relativeOrAbsolute) {
  if (!root) throw fail('INVALID', '判据执行缺少项目根目录')
  if (!relativeOrAbsolute) return root
  if (isAbsolute(relativeOrAbsolute)) throw fail('CRITERIA_PATH_FORBIDDEN', '判据 cwd 必须是项目内相对路径：' + relativeOrAbsolute)
  const target = resolve(root, relativeOrAbsolute)
  const rel = relative(root, target)
  if (rel.startsWith('..')) throw fail('CRITERIA_PATH_FORBIDDEN', '判据 cwd 越出项目根：' + relativeOrAbsolute)
  return target
}

function mapCriteriaRun(row) {
  if (!row) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    criteriaName: row.criteria_name,
    argv: JSON.parse(row.argv_json || '[]'),
    cwd: row.cwd || undefined,
    headSha: row.head_sha || undefined,
    exitCode: row.exit_code === null || row.exit_code === undefined ? undefined : Number(row.exit_code),
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? undefined : Number(row.duration_ms),
    outputHash: row.output_hash || undefined,
    outputTail: row.output_tail || undefined,
    state: row.state,
    evidenceId: row.evidence_id || undefined,
    sessionId: row.session_id || undefined,
    sliceId: row.slice_id || undefined,
    taskId: row.task_id || undefined,
    startedAt: row.started_at,
    endedAt: row.ended_at || undefined,
  }
}

export function getCriteriaRun(db, runId) {
  if (!runId) return undefined
  return mapCriteriaRun(db.db.prepare('SELECT * FROM criteria_runs WHERE id = ? AND project_id = ?').get(runId, db.projectId))
}

export function listCriteriaRuns(db, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 10, 1), 50)
  const rows = db.db.prepare('SELECT * FROM criteria_runs WHERE project_id = ? ORDER BY started_at DESC LIMIT ?').all(db.projectId, limit)
  return rows.map(mapCriteriaRun)
}

function updateRun(db, runId, patch) {
  const fields = []
  const values = []
  for (const key of Object.keys(patch)) {
    if (patch[key] === undefined) continue
    fields.push(key + ' = ?')
    values.push(patch[key])
  }
  if (fields.length === 0) return
  values.push(runId, db.projectId)
  const sql = 'UPDATE criteria_runs SET ' + fields.join(', ') + ' WHERE id = ? AND project_id = ?'
  db.db.prepare(sql).run(...values)
}

export async function waitCriteriaRun(db, runId, options = {}) {
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || 30000, 100), 1800000)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const run = getCriteriaRun(db, runId)
    if (!run) throw fail('NOT_FOUND', '判据执行记录不存在：' + runId)
    if (run.state !== 'running') return run
    if (Date.now() >= deadline) return { ...run, waitedMs: timeoutMs, stillRunning: true }
    await new Promise(function (resolveFn) { setTimeout(resolveFn, 200) })
  }
}

/**
 * 起一次判据执行。默认异步：立刻返回 { runId, state: running }，用 criteria_wait 取终态；
 * waitMs > 0 时最多等这么久（短命令可以不写两次调用）。
 */
export async function startCriteriaRun(input = {}) {
  const db = input.db
  const root = input.root
  const projectJson = input.projectJson
  if (!db) throw fail('INVALID', '判据执行缺少 db')
  guardRunnerArgs(input)
  const criteria = requireCriteria(projectJson, input.name)
  if (runningCount >= MAX_CONCURRENT) {
    throw fail('EXECUTOR_BUSY', '执行器已满（并发上限 ' + MAX_CONCURRENT + '）：等正在跑的判据结束后再试，不要并行压测判据。', { running: runningCount, limit: MAX_CONCURRENT })
  }
  const cwd = resolveCwd(root, criteria.cwd)
  const headSha = headShaOf(root)
  const argv = criteria.argv.slice()
  const timeoutMs = criteria.timeoutMs || DEFAULT_TIMEOUT_MS
  const runId = newId('critrun')
  const startedAt = nowIso()
  const startedMs = Date.now()
  db.db.prepare('INSERT INTO criteria_runs(id, project_id, criteria_name, argv_json, cwd, head_sha, state, session_id, slice_id, task_id, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(runId, db.projectId, criteria.name, JSON.stringify(argv), cwd, headSha === undefined ? null : headSha, 'running', input.sessionId === undefined ? null : input.sessionId, input.sliceId === undefined ? null : input.sliceId, input.taskId === undefined ? null : input.taskId, startedAt)
  db.appendEvent({ kind: 'criteria/run', sliceId: input.sliceId, subjectType: 'criteria_run', subjectId: runId, actorSession: input.sessionId, payload: { name: criteria.name, argv: argv, state: 'started', headSha: headSha, timeoutMs: timeoutMs } })
  runningCount += 1
  const child = spawn(argv[0], argv.slice(1), { cwd: cwd, env: buildEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  activeChildren.set(runId, child)
  let output = ''
  let settled = false
  let timedOut = false
  const timer = setTimeout(function () {
    timedOut = true
    try { child.kill('SIGKILL') } catch (error) { /* 已经在退出 */ }
  }, timeoutMs)
  const takeOutput = function (chunk) {
    output += String(chunk)
    if (output.length > OUTPUT_TAIL_CHARS * 4) output = output.slice(-OUTPUT_TAIL_CHARS * 2)
  }
  if (child.stdout) child.stdout.on('data', takeOutput)
  if (child.stderr) child.stderr.on('data', takeOutput)
  const finished = new Promise(function (resolveFn) {
    const finalize = function (exitCode, state, errorText) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeChildren.delete(runId)
      runningCount = Math.max(0, runningCount - 1)
      const durationMs = Date.now() - startedMs
      const outputHash = sha256(output)
      const state2 = state
      const evidence = db.tx(function () {
        const ev = addEvidence(db, {
          sliceId: input.sliceId,
          taskId: input.taskId,
          kind: 'command',
          uri: 'criteria/' + runId,
          command: argv.join(' '),
          contentHash: outputHash,
          resultSummary: tailText(output, 4000) || (errorText ? String(errorText) : '(no output)'),
          createdBy: input.sessionId,
          exitCode: exitCode === undefined ? undefined : exitCode,
          source: 'executor',
          headSha: headSha,
        })
        updateRun(db, runId, {
          exit_code: exitCode === undefined ? null : exitCode,
          duration_ms: durationMs,
          output_hash: outputHash,
          output_tail: tailText(output, OUTPUT_TAIL_CHARS),
          state: state2,
          evidence_id: ev.id,
          ended_at: nowIso(),
        })
        db.appendEvent({ kind: 'criteria/run', sliceId: input.sliceId, subjectType: 'criteria_run', subjectId: runId, actorSession: input.sessionId, payload: { name: criteria.name, state: state2, exitCode: exitCode === undefined ? undefined : exitCode, durationMs: durationMs, outputHash: outputHash, error: errorText } })
        return ev
      })
      resolveFn({ run: getCriteriaRun(db, runId), evidence: evidence })
    }
    child.on('error', function (error) { finalize(undefined, 'error', error && error.message ? error.message : String(error)) })
    child.on('close', function (code) {
      if (timedOut) return finalize(undefined, 'timeout', '判据超时：' + timeoutMs + 'ms')
      if (code === null || code === undefined) return finalize(undefined, 'error', '子进程异常退出，没有退出码')
      finalize(Number(code), Number(code) === 0 ? 'ok' : 'failed')
    })
  })
  const waitMs = Number(input.waitMs)
  if (Number.isFinite(waitMs) && waitMs > 0) {
    const settledRun = await Promise.race([
      finished.then(function (result) { return result.run }),
      new Promise(function (resolveFn) { setTimeout(function () { resolveFn(undefined) }, Math.min(waitMs, MAX_TIMEOUT_MS)) }),
    ])
    if (settledRun) return { run: settledRun, waited: true }
    return { run: getCriteriaRun(db, runId), waited: false }
  }
  finished.catch(function () { /* 结果在 run 行里，异步路径不抛 */ })
  return { run: getCriteriaRun(db, runId), waited: false }
}
