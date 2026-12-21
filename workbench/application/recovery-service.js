// workbench/application/recovery-service.js
// ADR-0018（T06/T39–T43）：恢复保护、显式项目生命周期操作、库外事实与可观察对账。
//
// 三条硬规则：
//   1. 恢复标记 / 实例归属冲突 / 归档 → 默认只读。registry 与 control-hooks 都据此跳过自动派单、
//      定时对账与日程触发；新恢复代次先只读，逐级显式开放。
//   2. 恢复控制账本（control.db）与项目库分离：实例归属、恢复代次、外部动作日志/幂等键、对账水位
//      都不在快照里。用旧备份回滚项目库不会回滚它们，旧实例迟到的回执也命中不了新代次。
//   3. 未知不是零、缺失不是完成：缺用量保留预估；缺失附件列入报告且 ok=false；单源对账失败时
//      anomalies 为 null 而非 0。
//
// 本模块不直接操作 DSH 宿主/真实外部服务：外部动作只记账与核对，重放零外部调用。
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { openLedger, ledgerSchemaReport } from '../storage/adr17-18-ledger.js'
import { ProjectDb } from '../host/db.js'
import { migrate as migrateProjectSchema, verifyMigration, SCHEMA_VERSION } from '../host/schema.js'
import { projectPaths, workspaceKey, storeMode } from '../host/registry.js'
import { newId, nowIso, sha256 } from '../host/util.js'

export const RECOVERY_MARKER = 'recovery.json'
export const PROJECT_OPERATIONS = Object.freeze(['move', 'copy', 'recover', 'archive', 'upgrade'])
export const RECOVERY_GRANTS = Object.freeze(['read', 'tasks:confirmed', 'timers', 'auto_publish', 'write'])
export const EXTERNAL_OP_STATES = Object.freeze(['prepared', 'in_flight', 'completed', 'failed', 'unknown', 'eligible_for_retry', 'not_retried'])
export const STOP_GRANTS_NOTE = 'tasks:confirmed 只开放已确认资源的任务；timers 与 auto_publish 必须另行显式授予。'

function recError(code, message, details) {
  const error = new Error(message || code)
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

function toMs(now) {
  if (now === undefined || now === null) return Date.now()
  if (typeof now === 'number' && Number.isFinite(now)) return now
  if (now instanceof Date) return now.getTime()
  const parsed = Date.parse(String(now))
  return Number.isFinite(parsed) ? parsed : Date.now()
}
const iso = (ms) => new Date(ms).toISOString()

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}'
}
function digestOf(value) { return createHash('sha256').update(stableStringify(value)).digest('hex') }
function parseJson(text, fallback) { try { return text === null || text === undefined ? fallback : JSON.parse(text) } catch { return fallback } }
function fileSha256(file) { return createHash('sha256').update(readFileSync(file)).digest('hex') }
function canonicalRoot(root) { return resolve(String(root || '')) }

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  renameSync(temp, file)
}

export function defaultControlDir() {
  const explicit = process.env.PROJECT_WORKBENCH_CONTROL_DIR || process.env.PROJECT_WORKBENCH_RECOVERY_CONTROL_DIR
  if (explicit && String(explicit).trim() !== '') return resolve(String(explicit).trim())
  const home = process.env.DSH_HOME && String(process.env.DSH_HOME).trim() !== '' ? String(process.env.DSH_HOME).trim() : join(homedir(), '.dsh')
  return join(home, 'storages', 'workbench-control')
}

export function controlDbPath(controlDir) {
  return join(resolve(controlDir || defaultControlDir()), 'control.db')
}

/** 读取工作区 `.project/recovery.json`。不存在 → {exists:false}；损坏 → {exists:true, corrupt:true}（按只读处理）。 */
export function readRecoveryMarker(root) {
  const file = join(canonicalRoot(root), '.project', RECOVERY_MARKER)
  if (!existsSync(file)) return { exists: false, file }
  try {
    const marker = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    if (!marker || typeof marker !== 'object') return { exists: true, corrupt: true, file }
    return { exists: true, file, marker }
  } catch {
    return { exists: true, corrupt: true, file }
  }
}

export function writeRecoveryMarker(root, marker) {
  const file = join(canonicalRoot(root), '.project', RECOVERY_MARKER)
  writeJsonAtomic(file, marker)
  return file
}

/** 只看恢复标记（不读账本）：registry 在未配置控制账本时也能零成本 fail-closed。 */
export function markerAccess(root, projectId) {
  const read = readRecoveryMarker(root)
  if (!read.exists) return { readOnly: false, reasons: [], timersAllowed: true, autoPublishAllowed: true, grants: ['read'], recoveryEpoch: 0 }
  if (read.corrupt) return { readOnly: true, reasons: ['recovery_marker_unreadable'], timersAllowed: false, autoPublishAllowed: false, grants: ['read'], recoveryEpoch: 0, markerFile: read.file }
  const marker = read.marker
  const reasons = []
  if (marker.projectId && projectId && String(marker.projectId) !== String(projectId)) reasons.push('identity_conflict')
  if (marker.reason === 'archived') reasons.push('archived')
  reasons.push(marker.readOnly === false ? 'recovery_marker_present' : 'recovered_read_only_pending_review')
  // 标记存在即只读：开放必须由控制账本的显式授权完成，不能靠手改标记绕过。
  return {
    readOnly: true, reasons, timersAllowed: false, autoPublishAllowed: false, grants: ['read'],
    recoveryEpoch: Number(marker.recoveryEpoch) || 0, recoveryId: marker.recoveryId ?? null,
    sourceSnapshotId: marker.sourceSnapshotId ?? null, markerReason: marker.reason ?? null, markerFile: read.file, projectId: marker.projectId ?? projectId ?? null,
  }
}

/** 读取项目库里的 projectId（只读，不迁移不写）。 */
export function peekProjectId(root) {
  const paths = projectPaths(canonicalRoot(root))
  try {
    const json = JSON.parse(readFileSync(paths.jsonPath, 'utf8').replace(/^\uFEFF/, ''))
    if (json && json.projectId) return String(json.projectId)
  } catch { /* fall through */ }
  if (!existsSync(paths.dbPath)) return undefined
  let raw
  try {
    raw = new DatabaseSync(paths.dbPath, { readOnly: true })
    const row = raw.prepare('SELECT id FROM projects LIMIT 1').get()
    return row ? String(row.id) : undefined
  } catch { return undefined } finally { try { raw && raw.close() } catch { /* */ } }
}

/** 只读打开控制账本（文件不存在时返回 undefined，不创建）。 */
function peekControl(controlDir) {
  const file = controlDbPath(controlDir)
  if (!existsSync(file)) return undefined
  try {
    const raw = new DatabaseSync(file, { readOnly: true })
    raw.exec('PRAGMA busy_timeout = 2000')
    return raw
  } catch { return undefined }
}

/**
 * 纯读的恢复访问判定（registry / locator / control-hooks 共用）。
 * 返回 readOnly / reasons / timersAllowed / autoPublishAllowed / recoveryEpoch / recoveryId。
 * 只读打开控制账本，不会因一次查询创建目录或写入。
 */
export function recoveryAccess(input = {}) {
  const root = input.root ? canonicalRoot(input.root) : undefined
  const controlDir = input.controlDir || defaultControlDir()
  const out = { readOnly: false, reasons: [], timersAllowed: true, autoPublishAllowed: true, grants: ['read'], recoveryEpoch: 0, recoveryId: null, controlDir }
  let marker = { exists: false }
  if (root) {
    marker = readRecoveryMarker(root)
    const ma = markerAccess(root, input.projectId)
    if (ma.readOnly) Object.assign(out, ma)
  }
  let pid = input.projectId || (marker.exists && !marker.corrupt ? marker.marker.projectId : undefined) || (root ? peekProjectId(root) : undefined)
  out.projectId = pid
  let raw
  try { raw = peekControl(controlDir) } catch { raw = undefined }
  if (!raw) {
    if (out.readOnly) return out
    return out
  }
  try {
    const tables = new Set(raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name))
    if (!tables.has('rc_projects')) return out
    if (pid) {
      const proj = raw.prepare('SELECT * FROM rc_projects WHERE project_id = ?').get(pid)
      if (proj) {
        out.recoveryEpoch = Math.max(Number(out.recoveryEpoch) || 0, Number(proj.current_epoch))
        if (proj.current_epoch > 0) {
          const rec = proj.current_recovery_id ? raw.prepare('SELECT * FROM rc_recoveries WHERE recovery_id = ?').get(proj.current_recovery_id) : undefined
          const grants = rec ? parseJson(rec.grants_json, ['read']) : ['read']
          if (rec && !out.reasons.includes('archived')) {
            out.recoveryId = rec.recovery_id
            out.grants = grants
            out.sourceSnapshotId = rec.source_snapshot_id ?? undefined
            const canWrite = grants.includes('tasks:confirmed') || grants.includes('write')
            const markerOnly = marker.exists && !marker.corrupt ? marker.marker.readOnly === false : false
            if (canWrite && (!marker.exists || markerOnly)) {
              out.readOnly = false
              out.reasons = out.reasons.filter((r) => r === 'identity_conflict' || r === 'archived')
            }
            out.timersAllowed = !out.readOnly && grants.includes('timers')
            out.autoPublishAllowed = !out.readOnly && grants.includes('auto_publish')
          }
        } else {
          out.timersAllowed = !out.readOnly
          out.autoPublishAllowed = !out.readOnly
        }
      }
      // 绑定冲突：同一 projectId 在别的 workspaceKey 有"家"，且那个目录还存在（移动/复制必须先显式操作）。
      const binding = tables.has('rc_bindings') ? raw.prepare('SELECT * FROM rc_bindings WHERE project_id = ?').get(pid) : undefined
      if (binding && root && binding.workspace_key !== workspaceKey(root)) {
        const boundRootExists = existsSync(binding.root)
        // 已归档或已显式迁移到本 root 时，账本绑定会同步更新；旧 root 残留才视为冲突。
        if (boundRootExists) {
          out.readOnly = true; out.reasons.push('instance_ownership_conflict')
          out.timersAllowed = false; out.autoPublishAllowed = false
          out.conflictRoot = binding.root
        }
      }
      // 实例归属只对"某个具体实例"判定（registry 总会传 instanceId）。不带 instanceId 的查询
      // 只回答标记/授权/绑定层面的访问级别，不因账本里存在其它 active 实例而误报冲突。
      if (tables.has('rc_instances') && input.instanceId) {
        const insts = raw.prepare('SELECT * FROM rc_instances WHERE project_id = ?').all(pid)
        const mine = input.instanceId ? insts.find((i) => i.instance_id === input.instanceId) : undefined
        if (mine) {
          if (mine.state !== 'active') { out.readOnly = true; out.reasons.push(mine.state === 'excluded' ? 'instance_excluded' : 'instance_ownership_unknown'); out.timersAllowed = false; out.autoPublishAllowed = false }
          if (Number(mine.recovery_epoch) < Number(out.recoveryEpoch)) { out.readOnly = true; out.reasons.push('stale_recovery_epoch'); out.timersAllowed = false; out.autoPublishAllowed = false }
        }
        const others = insts.filter((i) => i.instance_id !== input.instanceId && ['active', 'unknown'].includes(i.state))
        if (others.length > 0) {
          // 本实例尚未登记为 active，或旧实例仍 active/unknown → 归属冲突，保持只读。
          if (!mine || mine.state !== 'active' || Number(mine.recovery_epoch) < Number(out.recoveryEpoch)) {
            out.readOnly = true; out.reasons.push('instance_ownership_conflict'); out.timersAllowed = false; out.autoPublishAllowed = false
            out.conflictingInstances = others.map((i) => i.instance_id)
          }
        }
      }
    }
    if (out.readOnly) { out.timersAllowed = false; out.autoPublishAllowed = false }
    return out
  } catch (error) {
    // 控制账本读不了 = 归属不明：fail closed，只读。
    return { ...out, readOnly: true, reasons: [...new Set([...(out.reasons || []), 'control_ledger_unavailable'])], timersAllowed: false, autoPublishAllowed: false }
  } finally { try { raw.close() } catch { /* */ } }
}

// ---------------------------------------------------------------------------
// schema 兼容（T41）：旧代码面对新 schema 拒绝写入；降级/回滚保留数据与恢复路径
// ---------------------------------------------------------------------------

export function schemaCompatibility(input = {}) {
  const version = Number(input.version)
  const minWrite = input.minWrite === undefined ? SCHEMA_VERSION : Number(input.minWrite)
  const maxWrite = input.maxWrite === undefined ? SCHEMA_VERSION : Number(input.maxWrite)
  const maxRead = input.maxRead === undefined ? maxWrite : Number(input.maxRead)
  if (!Number.isFinite(version) || version < 0) return { version: input.version, canRead: false, canWrite: false, reason: 'schema_unknown', minWrite, maxWrite }
  if (version > maxRead) return { version, canRead: false, canWrite: false, reason: 'schema_too_new', recommendation: 'keep data; install a compatible (newer) build or restore the matching backup; do not write with this build', minWrite, maxWrite }
  if (version < minWrite || version > maxWrite) return { version, canRead: true, canWrite: false, reason: version < minWrite ? 'schema_too_old' : 'schema_too_new', recommendation: version < minWrite ? 'run the explicit upgrade migration (backup + dry-run + compare) before writing' : 'keep data; use compatible build', minWrite, maxWrite }
  return { version, canRead: true, canWrite: true, reason: null, minWrite, maxWrite }
}

export function readSchemaVersion(rawDb) {
  try {
    const row = rawDb.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()
    return row && row.v !== null && row.v !== undefined ? Number(row.v) : 0
  } catch { return 0 }
}

/** 写前断言：不符合当前构建的读写区间就抛错（绝不自动改数据）。 */
export function assertSchemaWritable(input = {}) {
  let version = input.version
  if (version === undefined && input.db) {
    const raw = input.db.db || input.db
    version = readSchemaVersion(raw)
  }
  const compat = schemaCompatibility({ ...input, version })
  if (!compat.canWrite) throw recError(compat.reason === 'schema_too_new' ? 'SCHEMA_TOO_NEW' : compat.reason === 'schema_too_old' ? 'SCHEMA_TOO_OLD' : 'SCHEMA_UNKNOWN', 'schema v' + String(version) + ' 不允许本构建写入（' + compat.reason + '）', compat)
  return compat
}

/** SQLite 一致快照（VACUUM INTO），而不是复制正在写入的主库文件。 */
export function consistentCopyDatabase(sourceDbPath, targetDbPath) {
  const source = resolve(sourceDbPath)
  const target = resolve(targetDbPath)
  if (!existsSync(source)) throw recError('DB_NOT_FOUND', '源数据库不存在：' + source)
  mkdirSync(dirname(target), { recursive: true })
  for (const suffix of ['', '-wal', '-shm']) { try { rmSync(target + suffix, { force: true }) } catch { /* */ } }
  const raw = new DatabaseSync(source)
  try {
    raw.exec('PRAGMA busy_timeout = 5000')
    raw.exec("VACUUM INTO '" + target.replace(/'/g, "''") + "'")
  } finally { try { raw.close() } catch { /* */ } }
  const check = new DatabaseSync(target, { readOnly: true })
  try {
    const integrity = check.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0])
    if (!(integrity.length === 1 && String(integrity[0]).toLowerCase() === 'ok')) throw recError('BACKUP_INTEGRITY_FAILED', '一致备份完整性检查失败：' + integrity.join('; '))
  } finally { try { check.close() } catch { /* */ } }
  return { source, target, sha256: fileSha256(target), bytes: statSync(target).size }
}

// ---------------------------------------------------------------------------
// 脱敏导出（T43）：默认不带私人对话、凭据、记忆正文
// ---------------------------------------------------------------------------

const CREDENTIAL_KEYS = /^(password|passwd|pwd|secret|secrets|apikey|api_key|api-key|authorization|cookie|cookies|credential|credentials|privatekey|private_key|access_token|refresh_token|session_token|accesstoken|refreshtoken|sessiontoken|client_secret|bearer)$/i
const PRIVATE_TEXT_KEYS = /^(content|body|text|messages|prompt|prompts|response|responses|conversation|conversations|dialog|dialogue|transcript|memory|memorybody|privatememory|notes|messagebody|message_content|reasoning|raw_output)$/i

function scrubString(value) {
  return String(value)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=\-]+/gi, '$1[REDACTED]')
    .replace(/\b(?:sk|ghp|gho|ghs|xoxb|xoxp)-[A-Za-z0-9_\-]{8,}\b/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization|cookie)\s*[=:]\s*)[^\s&"',;]+/gi, '$1[REDACTED]')
}
export function sanitizeText(value, maxLength = 500) {
  const text = scrubString(value === undefined || value === null ? '' : value)
  return text.length > maxLength ? text.slice(0, maxLength - 1) + '…' : text
}

/** 深拷贝并脱敏。credential 类一律替换；私人正文默认替换为 '[redacted:private]'。 */
export function redactForExport(value, options = {}, seen = new WeakSet()) {
  const includePrivate = options.includePrivateContent === true
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return scrubString(value)
  if (typeof value !== 'object') return value
  if (value instanceof Date) return value.toISOString()
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => redactForExport(item, options, seen))
  const out = {}
  for (const [key, raw] of Object.entries(value)) {
    if (CREDENTIAL_KEYS.test(key)) { out[key] = '[redacted:credential]'; continue }
    if (!includePrivate && PRIVATE_TEXT_KEYS.test(key)) { out[key] = '[redacted:private]'; continue }
    out[key] = redactForExport(raw, options, seen)
  }
  return out
}

// ---------------------------------------------------------------------------
// 控制账本与恢复服务
// ---------------------------------------------------------------------------

export function createRecoveryService(options = {}) {
  const controlDir = resolve(options.controlDir || defaultControlDir())
  const ledgerFile = controlDbPath(controlDir)
  const ledger = openLedger(ledgerFile, 'recovery')
  const raw = ledger.raw
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
  // now 可为固定时刻，也可为可注入时钟函数（同一次恢复的开始/结束各取一次，durationMs 是实测的模拟时间差）。
  const nowMs = (now) => (now === undefined || now === null ? toMs(clock()) : typeof now === 'function' ? toMs(now()) : toMs(now))
  let closed = false

  function tx(fn) {
    raw.exec('BEGIN IMMEDIATE')
    try { const result = fn(); raw.exec('COMMIT'); return result } catch (error) { try { raw.exec('ROLLBACK') } catch { /* keep original */ } throw error }
  }
  function auditLocked(at, projectId, recoveryId, kind, actor, payload = {}) {
    raw.prepare('INSERT INTO rc_audit(at_ms, project_id, recovery_id, kind, actor, payload_json) VALUES (?,?,?,?,?,?)').run(at, projectId ?? null, recoveryId ?? null, kind, actor ?? null, JSON.stringify(payload ?? {}))
  }
  function audit(at, projectId, recoveryId, kind, actor, payload = {}) {
    raw.prepare('INSERT INTO rc_audit(at_ms, project_id, recovery_id, kind, actor, payload_json) VALUES (?,?,?,?,?,?)').run(at, projectId ?? null, recoveryId ?? null, kind, actor ?? null, JSON.stringify(payload ?? {}))
  }
  function bindingOf(projectId) { return raw.prepare('SELECT * FROM rc_bindings WHERE project_id = ?').get(projectId) }
  function projectRow(projectId) { return raw.prepare('SELECT * FROM rc_projects WHERE project_id = ?').get(projectId) }
  function currentEpoch(projectId) { const r = projectRow(projectId); return r ? Number(r.current_epoch) : 0 }
  function ensureProjectRow(projectId, at) {
    raw.prepare('INSERT OR IGNORE INTO rc_projects(project_id, current_epoch, updated_ms) VALUES (?,0,?)').run(projectId, at)
  }

  // ---------- access / bindings / instances ----------

  function access(input = {}) {
    return recoveryAccess({ ...input, controlDir, root: input.root ? canonicalRoot(input.root) : undefined })
  }

  function bindProjectHome({ projectId, root, at, actor }) {
    const atMs = at ?? nowMs()
    const existing = bindingOf(projectId)
    if (existing && existing.workspace_key !== workspaceKey(root)) return { ok: false, reason: 'instance_ownership_conflict', existing: { root: existing.root, workspaceKey: existing.workspace_key } }
    if (!existing) raw.prepare('INSERT INTO rc_bindings(project_id, workspace_key, root, updated_ms) VALUES (?,?,?,?)').run(projectId, workspaceKey(root), canonicalRoot(root), atMs)
    return { ok: true, root: canonicalRoot(root), workspaceKey: workspaceKey(root) }
  }

  /**
   * 登记一个项目实例（进程内注册表）。同项目已有别的 active/unknown 实例 → 冲突，不抢占。
   * 只有显式 recover（并确认排除旧实例）后，新实例才能登记为 active。
   */
  function registerInstance(input = {}) {
    const instanceId = String(input.instanceId || '').trim()
    const projectId = String(input.projectId || '').trim()
    const root = canonicalRoot(input.root)
    if (!instanceId || !projectId) throw recError('INVALID', 'instanceId / projectId 必填')
    const at = nowMs(input.now)
    return tx(() => {
      ensureProjectRow(projectId, at)
      const epoch = currentEpoch(projectId)
      const mine = raw.prepare('SELECT * FROM rc_instances WHERE instance_id = ?').get(instanceId)
      if (mine && (mine.project_id !== projectId || mine.workspace_key !== workspaceKey(root))) throw recError('INSTANCE_ID_CONFLICT', 'instanceId 已属于其它项目/路径')
      if (mine && mine.state === 'excluded') return { ok: false, reason: 'instance_excluded', instanceId, recoveryEpoch: epoch }
      const others = raw.prepare("SELECT * FROM rc_instances WHERE project_id = ? AND instance_id != ? AND state IN ('active','unknown')").all(projectId, instanceId)
      if (others.length > 0) return { ok: false, reason: 'instance_ownership_conflict', instanceId, recoveryEpoch: epoch, conflictingInstances: others.map((o) => ({ instanceId: o.instance_id, root: o.root, state: o.state })) }
      if (mine) raw.prepare("UPDATE rc_instances SET state = 'active', recovery_epoch = ?, heartbeat_ms = ?, pid = COALESCE(?, pid) WHERE instance_id = ?").run(epoch, at, input.pid ?? null, instanceId)
      else raw.prepare("INSERT INTO rc_instances(instance_id, project_id, workspace_key, root, pid, state, recovery_epoch, started_ms, heartbeat_ms) VALUES (?,?,?,?,?,'active',?,?,?)").run(instanceId, projectId, workspaceKey(root), root, input.pid ?? process.pid, epoch, at, at)
      raw.prepare('UPDATE rc_bindings SET updated_ms = ? WHERE project_id = ?').run(at, projectId)
      auditLocked(at, projectId, null, 'instance/registered', input.actor ?? null, { instanceId, root, recoveryEpoch: epoch })
      return { ok: true, instanceId, recoveryEpoch: epoch }
    })
  }

  function heartbeatInstance(input = {}) {
    const at = nowMs(input.now)
    const mine = raw.prepare('SELECT * FROM rc_instances WHERE instance_id = ?').get(String(input.instanceId || ''))
    if (!mine) throw recError('INSTANCE_NOT_FOUND', '实例未登记')
    if (mine.state !== 'active') return { ok: false, reason: 'instance_' + mine.state }
    raw.prepare('UPDATE rc_instances SET heartbeat_ms = ? WHERE instance_id = ?').run(at, mine.instance_id)
    return { ok: true, instanceId: mine.instance_id, recoveryEpoch: Number(mine.recovery_epoch) }
  }

  function retireInstance(input = {}) {
    const at = nowMs(input.now)
    const mine = raw.prepare('SELECT * FROM rc_instances WHERE instance_id = ?').get(String(input.instanceId || ''))
    if (!mine) return { ok: false, reason: 'not_found' }
    raw.prepare("UPDATE rc_instances SET state = 'retired', heartbeat_ms = ? WHERE instance_id = ? AND state = 'active'").run(at, mine.instance_id)
    audit(at, mine.project_id, null, 'instance/retired', input.actor ?? null, { instanceId: mine.instance_id })
    return { ok: true }
  }

  /** 排除旧实例必须由人给出证据与复核人；没有证据就不能排除，旧实例无法排除时恢复保持只读。 */
  function excludeInstances({ projectId, reason, by, evidenceRef, at }) {
    if (!by || !evidenceRef) throw recError('EVIDENCE_REQUIRED', '排除旧实例需要 by 与 evidenceRef')
    const rows = raw.prepare("SELECT * FROM rc_instances WHERE project_id = ? AND state IN ('active','unknown')").all(projectId)
    const atMs = at ?? nowMs()
    for (const row of rows) raw.prepare("UPDATE rc_instances SET state = 'excluded', excluded_reason = ?, excluded_by = ?, excluded_at_ms = ? WHERE instance_id = ?").run(sanitizeText(reason || 'excluded', 200), by, atMs, row.instance_id)
    if (rows.length > 0) audit(atMs, projectId, null, 'instance/excluded', by, { instanceIds: rows.map((r) => r.instance_id), evidenceRef, reason })
    return { excluded: rows.map((r) => r.instance_id) }
  }

  function instances(projectId) {
    return raw.prepare('SELECT * FROM rc_instances WHERE project_id = ? ORDER BY started_ms ASC').all(projectId).map((i) => ({
      instanceId: i.instance_id, projectId: i.project_id, root: i.root, pid: i.pid === null ? null : Number(i.pid), state: i.state,
      recoveryEpoch: Number(i.recovery_epoch), startedAt: iso(Number(i.started_ms)), heartbeatAt: iso(Number(i.heartbeat_ms)), excludedReason: i.excluded_reason ?? undefined,
    }))
  }

  // ---------- backup / manifest / restore ----------

  function gitFacts(root) {
    try {
      const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim()
      const head = git(['rev-parse', 'HEAD'])
      let branch = ''
      try { branch = git(['symbolic-ref', '--short', '-q', 'HEAD']) } catch { branch = '' }
      const status = execFileSync('git', ['-C', root, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
      const changed = status.split(/\r?\n/).filter(Boolean).slice(0, 200)
      return { available: true, head, branch: branch || null, dirty: changed.length > 0, changedFiles: changed.map((line) => ({ status: line.slice(0, 2), path: line.slice(3) })), changedTruncated: status.split(/\r?\n/).filter(Boolean).length > 200, uncommittedProtected: true, note: '未提交改动只登记清单，不自动丢弃/提交；恢复后须人工重放并核对基线。' }
    } catch (error) { return { available: false, head: null, dirty: null, uncommittedProtected: true, reason: 'not-a-git-worktree-or-git-unavailable' } }
  }

  function tableCount(rawDb, table) {
    try { return Number(rawDb.prepare('SELECT COUNT(*) AS n FROM "' + table.replace(/"/g, '""') + '"').get().n) } catch { return null }
  }

  /**
   * T40 一致备份 + 清单：SQLite VACUUM INTO 快照、文档/附件哈希、Git 引用与脏改动保护情况、
   * 外部动作水位、未纳入备份的宿主会话与外部产物。备份失败不声称成功。
   */
  function createBackup(input = {}) {
    const root = canonicalRoot(input.root)
    if (!input.snapshotDir) throw recError('INVALID', 'snapshotDir 必填')
    const at = nowMs(input.now)
    const paths = projectPaths(root)
    if (!existsSync(paths.dbPath)) throw recError('DB_NOT_FOUND', '项目数据库不存在：' + paths.dbPath)
    const snapshotDir = resolve(input.snapshotDir)
    if (resolve(snapshotDir) === resolve(paths.storeRoot) || snapshotDir === root) throw recError('INVALID', '备份目录不能是项目目录本身')
    mkdirSync(snapshotDir, { recursive: true })
    const snapshotId = input.snapshotId || newId('snap')
    const dbCopy = consistentCopyDatabase(paths.dbPath, join(snapshotDir, 'project.db'))
    let projectJson = { present: false, file: 'project.json', sha256: null, bytes: 0 }
    if (existsSync(paths.jsonPath)) {
      copyFileSync(paths.jsonPath, join(snapshotDir, 'project.json'))
      projectJson = { present: true, file: 'project.json', sha256: fileSha256(join(snapshotDir, 'project.json')), bytes: statSync(join(snapshotDir, 'project.json')).size }
    }
    const snap = new DatabaseSync(join(snapshotDir, 'project.db'), { readOnly: true })
    let projectId, projectName, schemaVersion, documents = [], artifacts = [], counts = {}
    try {
      schemaVersion = readSchemaVersion(snap)
      const projects = snap.prepare('SELECT * FROM projects LIMIT 1').get() || {}
      projectId = projects.id || input.projectId || undefined
      projectName = projects.name || undefined
      try {
        documents = snap.prepare('SELECT id, logical_key, type, title, status, current_version, updated_at FROM documents ORDER BY logical_key ASC').all().map((d) => ({ id: d.id, logicalKey: d.logical_key, type: d.type, title: d.title, status: d.status, currentVersion: Number(d.current_version), updatedAt: d.updated_at ?? null }))
      } catch { documents = [] }
      try { artifacts = snap.prepare('SELECT id, kind, path, content_hash, bytes FROM artifacts ORDER BY created_at ASC').all() } catch { artifacts = [] }
      for (const t of ['documents', 'doc_versions', 'slices', 'tasks', 'sessions', 'decisions', 'approvals', 'evidence', 'artifacts', 'events', 'leases', 'bot_memory_entries', 'bot_schedules', 'bot_outbox']) counts[t] = tableCount(snap, t)
    } finally { try { snap.close() } catch { /* */ } }
    const attachments = []
    const seenPaths = new Set()
    const addAttachment = (sourcePath, meta) => {
      const abs = isAbsolute(sourcePath) ? sourcePath : resolve(root, sourcePath)
      const key = abs.toLowerCase()
      if (seenPaths.has(key)) return
      seenPaths.add(key)
      const rel = isAbsolute(sourcePath) ? join('attachments', basename(sourcePath)) : sourcePath.replace(/\\/g, '/')
      const safeRel = (rel.startsWith('..') || isAbsolute(rel)) ? join('attachments', basename(abs)) : rel
      const entry = { ...meta, sourcePath, restorePath: safeRel, snapshotPath: null, sha256: null, bytes: null, existsAtBackup: false }
      if (existsSync(abs) && statSync(abs).isFile()) {
        const targetRel = join('attachments', String(attachments.length + 1).padStart(3, '0') + '-' + basename(abs).replace(/[^\w.\-\u4e00-\u9fff]/g, '_'))
        mkdirSync(join(snapshotDir, 'attachments'), { recursive: true })
        copyFileSync(abs, join(snapshotDir, targetRel))
        entry.snapshotPath = targetRel.replace(/\\/g, '/')
        entry.sha256 = fileSha256(abs)
        entry.bytes = statSync(abs).size
        entry.existsAtBackup = true
      }
      attachments.push(entry)
    }
    for (const a of artifacts) addAttachment(String(a.path), { artifactId: a.id, kind: a.kind, declaredHash: a.content_hash ?? null })
    for (const extra of Array.isArray(input.attachments) ? input.attachments : []) addAttachment(String(typeof extra === 'string' ? extra : extra && extra.path), { kind: 'extra' })
    // 外部动作水位来自账本（不在快照内），只记录引用性摘要。
    const ops = projectId ? raw.prepare('SELECT operation_id, kind, state, updated_ms FROM rc_external_ops WHERE project_id = ?').all(projectId) : []
    const watermark = ops.reduce((max, o) => Math.max(max, Number(o.updated_ms)), 0)
    const manifest = {
      format: 1, snapshotId, projectId, projectName: projectName ?? null, createdAt: iso(at), createdBy: input.reviewer ?? null,
      storeMode: paths.placement.mode || storeMode(), schemaVersion,
      database: { file: 'project.db', sha256: dbCopy.sha256, bytes: dbCopy.bytes, integrity: 'ok', method: 'VACUUM INTO' },
      projectJson, counts, documents, attachments, git: gitFacts(root),
      externalWatermark: { at: watermark ? iso(watermark) : null, count: ops.length, states: ops.reduce((acc, o) => { acc[o.state] = (acc[o.state] || 0) + 1; return acc }, {}) },
      externalActionsNote: '外部动作日志与幂等键保存在恢复控制账本（恢复集之外），此清单只记录水位。',
      notIncluded: ['宿主会话/对话正文', '供应方真实调用与费用回单原件', '外部频道已发送消息', '远端 Git/部署环境状态', '账本 rc_external_ops 明细（在恢复集外单独保留）'],
      requiredForRestore: ['database', 'attachments:existsAtBackup=true'],
    }
    const manifestPath = join(snapshotDir, 'manifest.json')
    writeJsonAtomic(manifestPath, manifest)
    if (input.audit !== false && projectId) audit(at, projectId, null, 'backup/created', input.reviewer ?? null, { snapshotId, dbSha256: dbCopy.sha256, attachments: attachments.length, missingAtBackup: attachments.filter((a) => !a.existsAtBackup).map((a) => a.sourcePath) })
    return { ok: true, snapshotId, dir: snapshotDir, manifestPath, manifest }
  }

  function loadManifest(input) {
    if (input.manifest && typeof input.manifest === 'object') return { manifest: input.manifest, snapshotDir: resolve(input.snapshotDir || dirname(input.manifestPath || '.')) }
    const manifestPath = resolve(input.manifestPath || join(input.snapshotDir || '', 'manifest.json'))
    if (!existsSync(manifestPath)) throw recError('MANIFEST_NOT_FOUND', '备份清单不存在：' + manifestPath)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!manifest || manifest.format !== 1) throw recError('MANIFEST_INVALID', '备份清单格式不支持')
    return { manifest, snapshotDir: dirname(manifestPath), manifestPath }
  }

  /**
   * R4：从清单在目标隔离目录重建，并逐项核对数据库/附件/Git/外部指针。任何缺失都不是"恢复完成"。
   * 不修改源目录；不自动执行任何外部动作。
   */
  function restoreFromManifest(input = {}) {
    const { manifest, snapshotDir, manifestPath } = loadManifest(input)
    const started = nowMs(input.now)
    const reviewer = input.reviewer ?? null
    if (!input.targetRoot) throw recError('INVALID', 'targetRoot 必填')
    const targetRoot = canonicalRoot(input.targetRoot)
    mkdirSync(targetRoot, { recursive: true })
    const missing = []
    const mismatched = []
    const restored = { database: false, projectJson: false, attachments: [], git: { verified: false, expectedHead: manifest.git && manifest.git.available ? manifest.git.head : null }, externalPointers: { listed: true, applied: false } }
    const dbFile = join(snapshotDir, manifest.database.file)
    if (!existsSync(dbFile)) missing.push({ kind: 'database', path: manifest.database.file })
    else {
      const actual = fileSha256(dbFile)
      if (actual !== manifest.database.sha256) mismatched.push({ kind: 'database', path: manifest.database.file, expected: manifest.database.sha256, actual })
      else restored.database = true
    }
    if (restored.database) {
      const targetDb = projectPaths(targetRoot).dbPath
      mkdirSync(dirname(targetDb), { recursive: true })
      copyFileSync(dbFile, targetDb)
    }
    if (manifest.projectJson && manifest.projectJson.present) {
      const src = join(snapshotDir, manifest.projectJson.file)
      if (!existsSync(src)) missing.push({ kind: 'projectJson', path: manifest.projectJson.file })
      else {
        const actual = fileSha256(src)
        if (actual !== manifest.projectJson.sha256) mismatched.push({ kind: 'projectJson', path: manifest.projectJson.file, expected: manifest.projectJson.sha256, actual })
        else {
          const targetJson = projectPaths(targetRoot).jsonPath
          mkdirSync(dirname(targetJson), { recursive: true })
          copyFileSync(src, targetJson)
          restored.projectJson = true
        }
      }
    }
    for (const att of manifest.attachments || []) {
      if (!att.existsAtBackup) { missing.push({ kind: 'attachment', path: att.sourcePath, reason: 'missing_at_backup' }); continue }
      const snapFile = att.snapshotPath ? join(snapshotDir, ...att.snapshotPath.split('/')) : null
      if (!snapFile || !existsSync(snapFile)) { missing.push({ kind: 'attachment', path: att.sourcePath, reason: 'snapshot_file_missing' }); continue }
      const actual = fileSha256(snapFile)
      if (actual !== att.sha256) { mismatched.push({ kind: 'attachment', path: att.sourcePath, expected: att.sha256, actual }); continue }
      const destRel = att.restorePath || join('attachments', basename(att.sourcePath))
      const dest = resolve(targetRoot, destRel)
      const relCheck = relative(targetRoot, dest)
      if (relCheck.startsWith('..' + sep) || isAbsolute(relCheck)) { mismatched.push({ kind: 'attachment', path: att.sourcePath, reason: 'restore_path_escape' }); continue }
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(snapFile, dest)
      restored.attachments.push({ path: att.sourcePath, restoredTo: destRel, sha256: actual })
    }
    if (manifest.git && manifest.git.available) resolvedGit(restored.git, targetRoot, manifest.git)
    const finished = nowMs(input.now)
    // Git 引用也在清单里：目标目录没有核实到记录的提交时不能报告"恢复完成"（计入 unresolved，而非 missing）。
    const gitOk = !(manifest.git && manifest.git.available) || restored.git.verified === true
    const complete = restored.database && missing.length === 0 && mismatched.length === 0 && gitOk && (!manifest.projectJson || !manifest.projectJson.present || restored.projectJson)
    const report = {
      ok: complete, completed: complete, recoveryId: input.recoveryId ?? null, snapshotId: manifest.snapshotId ?? null,
      projectId: manifest.projectId ?? null, targetRoot, manifestPath: manifestPath ?? null,
      restored, missing, mismatched, gitVerified: gitOk, reviewer, startedAt: iso(started), finishedAt: iso(finished), durationMs: Math.max(0, finished - started),
      unrecoverableInterval: { from: manifest.createdAt ?? null, to: iso(finished), note: '快照之后的外部动作/消息/部署不回滚；它们的事实以恢复集外的外部动作账本为准。' },
      next: complete ? '数据与附件已按清单重建；外部事实需按账本核对后才可开放写入（见 recoverProject）。' : '存在缺失或哈希不符，未达到可声明恢复完成的条件；请补齐来源或记录为不可恢复项。',
    }
    if (!complete && input.recoveryId) { try { raw.prepare('UPDATE rc_recoveries SET report_json = ?, updated_ms = ? WHERE recovery_id = ?').run(JSON.stringify(report), finished, input.recoveryId) } catch { /* */ } }
    return report
  }

  function resolvedGit(gitReport, targetRoot, expected) {
    gitReport.expectedHead = expected.head
    gitReport.expectedBranch = expected.branch ?? null
    gitReport.expectedDirty = expected.dirty ?? null
    const actual = gitFacts(targetRoot)
    gitReport.target = { available: actual.available, head: actual.head ?? null, branch: actual.branch ?? null, dirty: actual.dirty ?? null }
    gitReport.checkedOut = Boolean(actual.available && expected.head && actual.head === expected.head)
    gitReport.verified = gitReport.checkedOut
    if (!gitReport.verified) gitReport.note = '目标目录未处于清单记录的提交：需要人工检出/克隆并复核引用，不能声称 Git 已恢复。'
    return gitReport
  }

  // ---------- explicit recover / grants ----------

  function recoverProject(input = {}) {
    const at = nowMs(input.now)
    const targetRoot = canonicalRoot(input.targetRoot)
    const recoveryId = input.recoveryId || newId('rec')
    const { manifest } = loadManifest(input)
    // 先重建数据库/附件（目标目录必须不是另一个活动项目）。
    const existingPid = peekProjectId(targetRoot)
    if (existingPid && manifest.projectId && existingPid !== manifest.projectId) throw recError('TARGET_IDENTITY_CONFLICT', '恢复目标已有另一个项目：' + existingPid)
    const report = restoreFromManifest({ ...input, manifest, targetRoot, recoveryId })
    const projectId = manifest.projectId || existingPid
    if (!projectId) throw recError('MANIFEST_INVALID', '清单缺少 projectId')
    if (!report.restored.database) throw recError('RESTORE_FAILED', '数据库快照无法重建，恢复中止', { missing: report.missing, mismatched: report.mismatched })
    const excluded = input.oldInstanceExcluded && input.oldInstanceExcluded.confirmed === true
    if (excluded && (!input.oldInstanceExcluded.reviewer || !input.oldInstanceExcluded.evidenceRef)) throw recError('EVIDENCE_REQUIRED', '排除旧实例必须提供 reviewer 与 evidenceRef')
    const result = tx(() => {
      ensureProjectRow(projectId, at)
      const before = projectRow(projectId)
      const beforeEpoch = Number(before.current_epoch)
      // 恢复代次只从恢复集外的账本递增，永远不看快照里的任何计数。
      const nextEpoch = beforeEpoch + 1
      raw.prepare('UPDATE rc_projects SET current_epoch = ?, current_recovery_id = ?, updated_ms = ? WHERE project_id = ?').run(nextEpoch, recoveryId, at, projectId)
      const unresolved = []
      if (!excluded) unresolved.push({ item: 'old_instances_not_excluded', impact: '旧实例可能仍在写入；保持只读，待人工确认排除', owner: input.reviewer || 'operator', next: '确认旧进程已隔离后重新 recover 或调用 exclude+grant' })
      if (!report.ok) {
        for (const m of report.missing) unresolved.push({ item: 'missing_attachment', path: m.path, impact: '该附件不在恢复集内，不可声称完整恢复', owner: input.reviewer || 'operator', next: '补齐来源或登记为不可恢复项' })
        for (const m of report.mismatched) unresolved.push({ item: 'mismatched_artifact', path: m.path, impact: '内容与清单哈希不符', owner: input.reviewer || 'operator', next: '保留原件并人工核对' })
      }
      if (manifest.git && manifest.git.available && !report.restored.git.verified) unresolved.push({ item: 'git_ref_unverified', impact: '目标工作区未确认检出到清单记录的提交', owner: input.reviewer || 'operator', next: '人工检出并核对 HEAD/脏改动' })
      if (excluded) excludeInstances({ projectId, reason: 'recovery:' + recoveryId, by: input.oldInstanceExcluded.reviewer, evidenceRef: input.oldInstanceExcluded.evidenceRef, at })
      // 显式恢复接管该 projectId 的"家"；没有排除旧实例时记录冲突但不覆盖（下一次 access 仍只读）。
      const binding = bindingOf(projectId)
      if (!binding) raw.prepare('INSERT INTO rc_bindings(project_id, workspace_key, root, updated_ms) VALUES (?,?,?,?)').run(projectId, workspaceKey(targetRoot), targetRoot, at)
      else if (excluded && binding.workspace_key !== workspaceKey(targetRoot)) raw.prepare('UPDATE rc_bindings SET workspace_key = ?, root = ?, updated_ms = ? WHERE project_id = ?').run(workspaceKey(targetRoot), targetRoot, at, projectId)
      raw.prepare(`INSERT INTO rc_recoveries(recovery_id, project_id, source_snapshot_id, recovery_epoch, target_root, status, grants_json, report_json, reviewer, started_ms, updated_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(recoveryId, projectId, manifest.snapshotId ?? null, nextEpoch, targetRoot, 'read_only', JSON.stringify(['read']), JSON.stringify({ ...report, unresolved }), input.reviewer ?? null, at, at)
      const marker = { format: 1, projectId, readOnly: true, reason: 'recovered-pending-review', recoveryId, recoveryEpoch: nextEpoch, sourceSnapshotId: manifest.snapshotId ?? null, createdAt: iso(at), reviewer: input.reviewer ?? null }
      writeRecoveryMarker(targetRoot, marker)
      auditLocked(at, projectId, recoveryId, 'project/recovered', input.reviewer ?? null, {
        before: { recoveryEpoch: beforeEpoch, snapshotEpoch: manifest.recoveryEpoch ?? null, snapshotCreatedAt: manifest.createdAt ?? null },
        after: { recoveryEpoch: nextEpoch, readOnly: true, grants: ['read'], oldInstancesExcluded: Boolean(excluded) },
        sourceSnapshotId: manifest.snapshotId ?? null, evidenceRef: input.oldInstanceExcluded?.evidenceRef ?? null, reviewer: input.reviewer ?? null, unresolved,
      })
      return { beforeEpoch, nextEpoch, unresolved }
    })
    return { ok: report.ok, operation: 'recover', recoveryId, projectId, recoveryEpoch: result.nextEpoch, previousEpoch: result.beforeEpoch, targetRoot, sourceSnapshotId: manifest.snapshotId ?? null, report, unresolved: result.unresolved, access: access({ root: targetRoot, projectId }) }
  }

  function recoveryRow(recoveryId) { return raw.prepare('SELECT * FROM rc_recoveries WHERE recovery_id = ?').get(recoveryId) }

  /** 分级开放：先 read → tasks:confirmed → timers → auto_publish。不能跳级或一次全开。 */
  function grantRecovery(input = {}) {
    const recovery = recoveryRow(input.recoveryId)
    if (!recovery) throw recError('RECOVERY_NOT_FOUND', '恢复记录不存在：' + String(input.recoveryId))
    const grant = input.grant
    if (!RECOVERY_GRANTS.includes(grant) || grant === 'read') throw recError('INVALID', '未知授权：' + String(grant))
    if (!input.reviewer) throw recError('INVALID', '授权需要 reviewer')
    const at = nowMs(input.now)
    const outcome = tx(() => {
      const grants = parseJson(recovery.grants_json, ['read'])
      const projectId = recovery.project_id
      if (grant === 'tasks:confirmed' || grant === 'write') {
        const active = raw.prepare("SELECT * FROM rc_instances WHERE project_id = ? AND state IN ('active','unknown')").all(projectId)
        // 恢复流程登记之后允许 0 个 active（由后续新实例登记）；任何旧实例仍 active/unknown 时拒绝开放写入。
        if (active.length > 0) throw recError('OLD_INSTANCE_NOT_EXCLUDED', '旧实例仍在活动或归属不明，不能开放写入', { instances: active.map((a) => a.instance_id) })
      }
      if ((grant === 'timers' || grant === 'auto_publish') && !(grants.includes('tasks:confirmed') || grants.includes('write'))) {
        throw recError('GRANT_ORDER_VIOLATION', grant + ' 必须在 tasks:confirmed 之后显式授予')
      }
      if (!grants.includes(grant)) grants.push(grant)
      const marker = readRecoveryMarker(recovery.target_root)
      if (marker.exists && marker.marker) {
        writeRecoveryMarker(recovery.target_root, { ...marker.marker, readOnly: !(grants.includes('tasks:confirmed') || grants.includes('write')) })
      }
      const status = grant === 'timers' || grant === 'auto_publish' ? 'open_limited' : grant === 'tasks:confirmed' || grant === 'write' ? 'write_confirmed_resources' : 'read_only'
      raw.prepare('UPDATE rc_recoveries SET grants_json = ?, status = ?, updated_ms = ? WHERE recovery_id = ?').run(JSON.stringify(grants), status, at, recovery.recovery_id)
      auditLocked(at, projectId, recovery.recovery_id, 'recovery/grant', input.reviewer, { grant, grants, resources: input.resources ?? null, evidenceRef: input.evidenceRef ?? null })
      return { recoveryId: recovery.recovery_id, projectId, grants, status }
    })
    // 事务提交后再用独立只读连接重新判定访问（读连接看不到未提交的授权）。
    return { ...outcome, access: access({ root: recovery.target_root, projectId: outcome.projectId }) }
  }

  function recoveryStatus(projectId) {
    const proj = projectRow(projectId)
    const rec = proj && proj.current_recovery_id ? recoveryRow(proj.current_recovery_id) : undefined
    return {
      projectId, recoveryEpoch: proj ? Number(proj.current_epoch) : 0,
      recoveryId: rec ? rec.recovery_id : null, status: rec ? rec.status : 'normal',
      grants: rec ? parseJson(rec.grants_json, ['read']) : null, sourceSnapshotId: rec ? rec.source_snapshot_id ?? null : null,
      unresolved: rec ? parseJson(rec.report_json, {}).unresolved ?? [] : [], reviewer: rec ? rec.reviewer ?? null : null,
      updatedAt: rec ? iso(Number(rec.updated_ms)) : null, report: rec ? parseJson(rec.report_json, {}) : null,
    }
  }

  // ---------- external action ledger (outside recovery set) ----------

  function opRow(operationId) { return raw.prepare('SELECT * FROM rc_external_ops WHERE operation_id = ?').get(String(operationId || '')) }
  function opView(row) {
    if (!row) return undefined
    return {
      operationId: row.operation_id, projectId: row.project_id, kind: row.kind, requestDigest: row.request_digest, state: row.state,
      createdEpoch: Number(row.created_epoch), createdAt: iso(Number(row.created_ms)), updatedAt: iso(Number(row.updated_ms)),
      result: parseJson(row.business_result_json, null), unresolvedReason: row.unresolved_reason ?? undefined, resolvedBy: row.resolved_by ?? undefined,
      attempts: raw.prepare('SELECT * FROM rc_external_attempts WHERE operation_id = ? ORDER BY attempt_no ASC').all(row.operation_id).map((a) => ({
        attemptId: a.attempt_id, attemptNo: Number(a.attempt_no), recoveryEpoch: Number(a.recovery_epoch), ownerInstance: a.owner_instance ?? undefined,
        ownerEpoch: Number(a.owner_epoch), state: a.state, result: parseJson(a.result_json, null), errorCode: a.error_code ?? undefined,
        startedAt: iso(Number(a.started_ms)), endedAt: a.ended_ms === null ? null : iso(Number(a.ended_ms)),
      })),
    }
  }

  function prepareExternalAction(input = {}) {
    const operationId = String(input.operationId || '').trim()
    const projectId = String(input.projectId || '').trim()
    const kind = String(input.kind || '').trim()
    if (!operationId || !projectId || !kind) throw recError('INVALID', 'operationId / projectId / kind 必填')
    const at = nowMs(input.now)
    const request = input.request ?? {}
    const digest = input.requestDigest ? String(input.requestDigest) : digestOf(request)
    return tx(() => {
      ensureProjectRow(projectId, at)
      const existing = opRow(operationId)
      if (existing) {
        if (existing.project_id !== projectId || existing.request_digest !== digest || existing.kind !== kind) throw recError('OPERATION_CONFLICT', '同一 operationId 的请求摘要/项目/类型不同，拒绝覆盖', { operationId, existingDigest: existing.request_digest, digest })
        return { ...opView(existing), duplicate: true, created: false }
      }
      raw.prepare(`INSERT INTO rc_external_ops(operation_id, project_id, kind, request_digest, request_json, state, created_epoch, created_ms, updated_ms)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(operationId, projectId, kind, digest, JSON.stringify(request), 'prepared', currentEpoch(projectId), at, at)
      auditLocked(at, projectId, null, 'external/prepared', input.actor ?? null, { operationId, kind, requestDigest: digest })
      return { ...opView(opRow(operationId)), duplicate: false, created: true }
    })
  }

  /**
   * 调用前持久化一次真实尝试。业务幂等键 operationId 永不因恢复而更换；
   * recoveryEpoch 不是当前账本代次 → 拒绝（旧实例不能在新时代发起动作）。
   */
  function beginExternalAttempt(input = {}) {
    const operationId = input.operationId
    const at = nowMs(input.now)
    return tx(() => {
      const op = opRow(operationId)
      if (!op) throw recError('OPERATION_NOT_FOUND', '外部动作未登记：' + String(operationId))
      const epochNow = currentEpoch(op.project_id)
      const epoch = input.recoveryEpoch === undefined ? epochNow : Number(input.recoveryEpoch)
      if (epoch !== epochNow) {
        raw.prepare('INSERT INTO rc_stale_receipts(at_ms, operation_id, attempt_id, recovery_epoch, reason, payload_json) VALUES (?,?,?,?,?,?)').run(at, operationId, input.attemptId ?? null, epoch, 'stale_recovery_epoch', JSON.stringify({ currentEpoch: epochNow, phase: 'begin' }))
        throw recError('STALE_RECOVERY_EPOCH', '恢复代次已变化，旧实例不能发起/重试外部动作', { operationId, supplied: epoch, current: epochNow })
      }
      if (op.state === 'completed') return { called: false, alreadyCompleted: true, operation: opView(op) }
      if (op.state === 'in_flight') {
        // 上一尝试没有最终回执：结果不明，不得直接再发，必须先对账。
        return { called: false, outcomeUnknown: true, reason: 'OPERATION_IN_DOUBT', operation: opView(op) }
      }
      if (op.state === 'unknown') return { called: false, outcomeUnknown: true, reason: 'OPERATION_UNKNOWN_NEEDS_VERIFY', operation: opView(op) }
      const attemptId = String(input.attemptId || newId('att')).trim()
      const existing = raw.prepare('SELECT * FROM rc_external_attempts WHERE attempt_id = ?').get(attemptId)
      if (existing) {
        if (existing.operation_id !== operationId) throw recError('ATTEMPT_ID_CONFLICT', 'attemptId 已属于其它 operationId')
        return { called: false, duplicate: true, attemptId, attemptNo: Number(existing.attempt_no), operation: opView(op) }
      }
      const last = raw.prepare('SELECT COALESCE(MAX(attempt_no), 0) AS n FROM rc_external_attempts WHERE operation_id = ?').get(operationId)
      const attemptNo = Number(last.n) + 1
      raw.prepare('INSERT INTO rc_external_attempts(attempt_id, operation_id, attempt_no, recovery_epoch, owner_instance, owner_epoch, state, started_ms) VALUES (?,?,?,?,?,?,?,?)')
        .run(attemptId, operationId, attemptNo, epochNow, input.ownerInstance ?? null, requestedOwnerEpoch(input), 'in_flight', at)
      raw.prepare("UPDATE rc_external_ops SET state = 'in_flight', updated_ms = ? WHERE operation_id = ?").run(at, operationId)
      auditLocked(at, op.project_id, null, 'external/attempt_started', input.actor ?? null, { operationId, attemptId, attemptNo, recoveryEpoch: epochNow })
      return { called: true, duplicate: false, attemptId, attemptNo, recoveryEpoch: epochNow, operation: opView(opRow(operationId)) }
    })
  }
  function requestedOwnerEpoch(input) { return Number.isFinite(Number(input.ownerEpoch)) ? Number(input.ownerEpoch) : 1 }

  /**
   * 回执：只接受当前恢复代次、当前尝试。重复回执幂等；旧代次/旧 ownerEpoch 进入隔离表，不改任何状态。
   */
  function recordExternalReceipt(input = {}) {
    const operationId = input.operationId
    const attemptId = input.attemptId
    const at = nowMs(input.now)
    return tx(() => {
      const op = opRow(operationId)
      if (!op) throw recError('OPERATION_NOT_FOUND', '外部动作未登记：' + String(operationId))
      const epochNow = currentEpoch(op.project_id)
      const attempt = raw.prepare('SELECT * FROM rc_external_attempts WHERE attempt_id = ?').get(String(attemptId || ''))
      if (!attempt || attempt.operation_id !== operationId) throw recError('ATTEMPT_NOT_FOUND', '外部动作尝试未登记：' + String(attemptId))
      const suppliedEpoch = input.recoveryEpoch === undefined ? Number(attempt.recovery_epoch) : Number(input.recoveryEpoch)
      if (suppliedEpoch !== epochNow || Number(attempt.recovery_epoch) !== epochNow) {
        raw.prepare('INSERT INTO rc_stale_receipts(at_ms, operation_id, attempt_id, recovery_epoch, reason, payload_json) VALUES (?,?,?,?,?,?)').run(at, operationId, attemptId, suppliedEpoch, 'stale_recovery_epoch', JSON.stringify({ result: input.result ?? null, currentEpoch: epochNow }))
        return { applied: false, stale: true, reason: 'stale_recovery_epoch', currentEpoch: epochNow, suppliedEpoch }
      }
      if (input.ownerEpoch !== undefined && Number(input.ownerEpoch) !== Number(attempt.owner_epoch)) {
        raw.prepare('INSERT INTO rc_stale_receipts(at_ms, operation_id, attempt_id, recovery_epoch, reason, payload_json) VALUES (?,?,?,?,?,?)').run(at, operationId, attemptId, suppliedEpoch, 'owner_epoch_mismatch', JSON.stringify({ suppliedOwnerEpoch: input.ownerEpoch, expected: Number(attempt.owner_epoch) }))
        return { applied: false, stale: true, reason: 'owner_epoch_mismatch', expectedOwnerEpoch: Number(attempt.owner_epoch) }
      }
      const result = ['completed', 'failed', 'unknown'].includes(input.result) ? input.result : 'unknown'
      const receipt = input.receipt ?? null
      const digest = digestOf({ result, receipt })
      if (attempt.state !== 'in_flight') {
        // 已经结束的尝试：同回执幂等；不同回执只留痕不改状态。
        const body = opView(op)
        const existingAttempt = body.attempts.find((a) => a.attemptId === attemptId)
        if (existingAttempt && digestOf({ result, receipt: existingAttempt.result }) === digest) return { applied: false, duplicate: true, stale: false, operation: body }
        raw.prepare('INSERT INTO rc_stale_receipts(at_ms, operation_id, attempt_id, recovery_epoch, reason, payload_json) VALUES (?,?,?,?,?,?)').run(at, operationId, attemptId, suppliedEpoch, 'receipt_conflict', JSON.stringify({ result, receipt }))
        return { applied: false, duplicate: false, conflict: true, reason: 'receipt_conflict', operation: body }
      }
      raw.prepare('UPDATE rc_external_attempts SET state = ?, result_json = ?, ended_ms = ? WHERE attempt_id = ?').run(result === 'completed' ? 'succeeded' : result === 'failed' ? 'failed' : 'unknown', JSON.stringify(receipt), at, attemptId)
      if (result === 'completed') raw.prepare("UPDATE rc_external_ops SET state = 'completed', business_result_json = ?, updated_ms = ?, unresolved_reason = NULL WHERE operation_id = ?").run(JSON.stringify({ receipt, attemptId, recoveryEpoch: epochNow, at: iso(at) }), at, operationId)
      else if (result === 'failed') raw.prepare("UPDATE rc_external_ops SET state = 'failed', updated_ms = ? WHERE operation_id = ?").run(at, operationId)
      else raw.prepare("UPDATE rc_external_ops SET state = 'unknown', unresolved_reason = ?, updated_ms = ? WHERE operation_id = ?").run('receipt_unknown', at, operationId)
      auditLocked(at, op.project_id, null, 'external/receipt', input.actor ?? null, { operationId, attemptId, result, recoveryEpoch: epochNow })
      return { applied: true, duplicate: false, stale: false, result, operation: opView(opRow(operationId)) }
    })
  }

  function externalAction(operationId) { return opView(opRow(operationId)) }
  function externalActions(projectId) { return raw.prepare('SELECT operation_id FROM rc_external_ops WHERE project_id = ? ORDER BY created_ms ASC').all(projectId).map((r) => opView(opRow(r.operation_id))) }
  function staleReceipts(operationId) {
    const rows = operationId ? raw.prepare('SELECT * FROM rc_stale_receipts WHERE operation_id = ? ORDER BY id ASC').all(operationId) : raw.prepare('SELECT * FROM rc_stale_receipts ORDER BY id ASC').all()
    return rows.map((r) => ({ id: Number(r.id), at: iso(Number(r.at_ms)), operationId: r.operation_id ?? undefined, attemptId: r.attempt_id ?? undefined, recoveryEpoch: r.recovery_epoch ?? null, reason: r.reason, payload: parseJson(r.payload_json, {}) }))
  }

  /**
   * 恢复后按库外事实核对（先查看，不调用外部）。返回零外部调用。
   *  - completed → 补回执/更新账本；已完成的不会重放。
   *  - not_happened 且原意图仍有效 → 仅标记 eligible_for_retry（仍需显式重新申请，不自动重试）。
   *  - unknown / 矛盾 → 待核对；不改写为失败，不自动重发。
   */
  function reconcileAfterRecovery(input = {}) {
    const at = nowMs(input.now)
    const recovery = input.recoveryId ? recoveryRow(input.recoveryId) : undefined
    if (input.recoveryId && !recovery) throw recError('RECOVERY_NOT_FOUND', '恢复记录不存在')
    const checks = Array.isArray(input.checks) ? input.checks : []
    const projectId = input.projectId || (recovery ? recovery.project_id : undefined)
    const summary = { recoveryId: input.recoveryId ?? null, projectId, reconciledCompleted: [], eligibleForRetry: [], stillUnknown: [], conflicts: [], alreadyCompleted: [], externalCallsMade: 0, unresolved: [] }
    return tx(() => {
      for (const check of checks) {
        const op = opRow(check.operationId)
        if (!op) { summary.unresolved.push({ operationId: check.operationId ?? null, reason: 'operation_not_in_ledger', source: check.source ?? null, evidenceRef: check.evidenceRef ?? null }); continue }
        const status = check.status
        if (status === 'completed') {
          if (op.state === 'completed') { summary.alreadyCompleted.push(op.operation_id); continue }
          // 补回执：保留原 operationId，不改业务幂等键；不产生新的外部尝试。
          raw.prepare("UPDATE rc_external_ops SET state = 'completed', business_result_json = ?, updated_ms = ?, resolved_by = ?, unresolved_reason = NULL WHERE operation_id = ?")
            .run(JSON.stringify({ reconciled: true, source: check.source ?? null, evidenceRef: check.evidenceRef ?? null, observedAt: check.at ?? iso(at), priorState: op.state }), at, input.reviewer ?? 'reconcile', op.operation_id)
          auditLocked(at, op.project_id, input.recoveryId ?? null, 'external/reconciled_completed', input.reviewer ?? null, { operationId: op.operation_id, source: check.source ?? null, evidenceRef: check.evidenceRef ?? null, priorState: op.state })
          summary.reconciledCompleted.push(op.operation_id)
        } else if (status === 'not_happened') {
          if (op.state === 'completed') {
            summary.conflicts.push({ operationId: op.operation_id, reason: 'ledger_completed_but_source_says_not_happened', source: check.source ?? null })
            raw.prepare('UPDATE rc_external_ops SET unresolved_reason = ?, updated_ms = ? WHERE operation_id = ?').run('conflict: ledger completed but ' + String(check.source || 'source') + ' says not_happened', at, op.operation_id)
            summary.unresolved.push({ operationId: op.operation_id, reason: 'completed_vs_not_happened_conflict', impact: '不自动重发；保留已完成事实并人工核对', owner: input.reviewer ?? 'operator', next: '核对来源证据后人工裁决' })
            continue
          }
          if (check.intentStillValid === true) {
            raw.prepare("UPDATE rc_external_ops SET state = 'eligible_for_retry', unresolved_reason = ?, updated_ms = ?, resolved_by = ? WHERE operation_id = ?")
              .run('not_happened_confirmed; awaits explicit retry authorization', at, input.reviewer ?? 'reconcile', op.operation_id)
            auditLocked(at, op.project_id, input.recoveryId ?? null, 'external/eligible_for_retry', input.reviewer ?? null, { operationId: op.operation_id, source: check.source ?? null, evidenceRef: check.evidenceRef ?? null })
            summary.eligibleForRetry.push(op.operation_id)
          } else {
            raw.prepare("UPDATE rc_external_ops SET state = CASE WHEN state = 'completed' THEN state ELSE 'unknown' END, unresolved_reason = ?, updated_ms = ? WHERE operation_id = ?")
              .run('not_happened_but_intent_not_reconfirmed', at, op.operation_id)
            summary.stillUnknown.push(op.operation_id)
            summary.unresolved.push({ operationId: op.operation_id, reason: 'not_happened_but_intent_not_reconfirmed', impact: '不自动重试；旧意图/审批不能在恢复后自行续跑', owner: input.reviewer ?? 'operator', next: '重新确认意图后再申请新尝试' })
          }
        } else {
          if (op.state === 'completed') { summary.alreadyCompleted.push(op.operation_id); continue }
          raw.prepare("UPDATE rc_external_ops SET state = 'unknown', unresolved_reason = ?, updated_ms = ? WHERE operation_id = ?").run('no_evidence:' + String(check.source || 'unknown'), at, op.operation_id)
          summary.stillUnknown.push(op.operation_id)
          summary.unresolved.push({ operationId: op.operation_id, reason: 'outcome_unknown', impact: '查不到不等于失败；保持待核对，不重发', owner: input.reviewer ?? 'operator', next: '按原 operationId 向宿主/频道/Git/部署查证' })
        }
      }
      if (recovery) {
        const report = parseJson(recovery.report_json, {})
        report.unresolved = [...(report.unresolved || []).filter((u) => !u.resolved), ...summary.unresolved]
        report.lastReconcile = { at: iso(at), reconciledCompleted: summary.reconciledCompleted.length, eligibleForRetry: summary.eligibleForRetry.length, stillUnknown: summary.stillUnknown.length, conflicts: summary.conflicts.length }
        raw.prepare('UPDATE rc_recoveries SET report_json = ?, updated_ms = ? WHERE recovery_id = ?').run(JSON.stringify(report), at, recovery.recovery_id)
      }
      auditLocked(at, projectId ?? null, input.recoveryId ?? null, 'external/reconciled', input.reviewer ?? null, { checks: checks.length, reconciledCompleted: summary.reconciledCompleted, eligibleForRetry: summary.eligibleForRetry, stillUnknown: summary.stillUnknown, conflicts: summary.conflicts.length, externalCallsMade: 0 })
      return summary
    })
  }

  // ---------- reconcile observability ----------

  function recordReconcileSource(input = {}) {
    const sourceId = String(input.sourceId || '').trim()
    if (!sourceId) throw recError('INVALID', 'sourceId 必填')
    const at = nowMs(input.at ?? input.now)
    return tx(() => {
      const existing = raw.prepare('SELECT * FROM rc_reconcile_sources WHERE source_id = ?').get(sourceId)
      if (!existing) raw.prepare('INSERT INTO rc_reconcile_sources(source_id, project_id) VALUES (?,?)').run(sourceId, input.projectId ?? null)
      if (input.ok === true) {
        const counts = { anomalies: Number(input.anomalies) || 0, ...(input.counts && typeof input.counts === 'object' ? input.counts : {}) }
        raw.prepare('UPDATE rc_reconcile_sources SET project_id = COALESCE(?, project_id), last_attempt_ms = ?, last_success_ms = ?, last_error = NULL, last_error_code = NULL, last_counts_json = ?, last_counts_ms = ? WHERE source_id = ?')
          .run(input.projectId ?? null, at, at, JSON.stringify(counts), at, sourceId)
      } else {
        // 失败：保留最近成功时间/计数作为历史；当前异常数未知（不更新成 0）。
        raw.prepare('UPDATE rc_reconcile_sources SET project_id = COALESCE(?, project_id), last_attempt_ms = ?, last_error = ?, last_error_code = ? WHERE source_id = ?')
          .run(input.projectId ?? null, at, sanitizeText(input.error ?? 'scan failed', 500), input.errorCode ?? 'SCAN_FAILED', sourceId)
      }
      return reconcileSourceView(raw.prepare('SELECT * FROM rc_reconcile_sources WHERE source_id = ?').get(sourceId))
    })
  }

  function reconcileSourceView(row) {
    const hasSuccess = row.last_success_ms !== null && row.last_success_ms !== undefined
    const attempt = row.last_attempt_ms === null || row.last_attempt_ms === undefined ? null : Number(row.last_attempt_ms)
    const success = hasSuccess ? Number(row.last_success_ms) : null
    const failing = Boolean(row.last_error) && (success === null || (attempt !== null && attempt > success)) && attempt !== null
    let status = 'never'
    if (failing) status = 'error'
    else if (attempt !== null) status = 'ok'
    const counts = parseJson(row.last_counts_json, null)
    return {
      sourceId: row.source_id, projectId: row.project_id ?? undefined, status,
      lastAttemptAt: attempt === null ? null : iso(attempt),
      lastSuccessAt: success === null ? null : iso(success),
      lastSuccessCounts: hasSuccess && counts ? counts : null,
      lastCountsAt: row.last_counts_ms === null || row.last_counts_ms === undefined ? null : iso(Number(row.last_counts_ms)),
      error: failing ? row.last_error : null,
      errorCode: failing ? row.last_error_code ?? 'SCAN_FAILED' : null,
      anomalies: status === 'ok' && counts ? Number(counts.anomalies) : null,
      staleSuccessAvailable: failing && hasSuccess,
    }
  }

  function reconcileSummary(input = {}) {
    let rows = raw.prepare('SELECT * FROM rc_reconcile_sources ORDER BY source_id ASC').all()
    if (input.projectId) rows = rows.filter((r) => r.project_id === input.projectId)
    const sources = rows.map(reconcileSourceView)
    const unknownSources = sources.filter((s) => s.anomalies === null)
    const known = sources.filter((s) => s.anomalies !== null)
    const latest = sources.reduce((max, s) => Math.max(max, s.lastAttemptAt ? Date.parse(s.lastAttemptAt) : 0), 0)
    return {
      collectedAt: iso(nowMs(input.now)), sources,
      totals: {
        sources: sources.length, healthy: sources.length > 0 && unknownSources.length === 0,
        anomalies: unknownSources.length > 0 ? null : known.reduce((sum, s) => sum + Number(s.anomalies), 0),
        anomaliesKnownSources: known.reduce((sum, s) => sum + Number(s.anomalies), 0),
        unknownSources: unknownSources.length, failingSources: sources.filter((s) => s.status === 'error').map((s) => s.sourceId),
        neverScanned: sources.filter((s) => s.status === 'never').map((s) => s.sourceId),
        lastScannedAt: latest ? iso(latest) : null,
      },
    }
  }

  // ---------- read-only trace replay + redacted export ----------

  /** 按 projectId + traceId 只读回放事件；不调用外部、不写库。 */
  function replayTrace(input = {}) {
    const dbPath = input.dbPath || (input.root ? projectPaths(canonicalRoot(input.root)).dbPath : undefined)
    if (!dbPath || !existsSync(dbPath)) throw recError('DB_NOT_FOUND', '找不到用于回放的项目库')
    const traceId = String(input.traceId || '')
    if (!traceId) throw recError('INVALID', 'traceId 必填')
    const replay = new DatabaseSync(dbPath, { readOnly: true })
    try {
      let rows
      if (input.projectId) rows = replay.prepare('SELECT * FROM events WHERE project_id = ? AND (correlation_id = ? OR idempotency_key = ? OR causation_id = ?) ORDER BY seq ASC LIMIT ?').all(input.projectId, traceId, traceId, traceId, Number(input.limit) || 500)
      else rows = replay.prepare('SELECT * FROM events WHERE correlation_id = ? OR idempotency_key = ? OR causation_id = ? ORDER BY seq ASC LIMIT ?').all(traceId, traceId, traceId, Number(input.limit) || 500)
      return rows.map((r) => ({ id: r.id, projectId: r.project_id, seq: Number(r.seq), at: r.at, kind: r.kind, subjectType: r.subject_type ?? undefined, subjectId: r.subject_id ?? undefined, causationId: r.causation_id ?? undefined, correlationId: r.correlation_id ?? traceId, traceId: r.correlation_id ?? traceId, payload: parseJson(r.payload_json, {}) }))
    } finally { try { replay.close() } catch { /* */ } }
  }

  /** 脱敏导出：不含对话正文、凭据、记忆正文；只含计数、状态、水位与证据引用。 */
  function buildRedactedExport(input = {}) {
    const projectId = input.projectId
    const at = nowMs(input.now)
    const out = { format: 1, generatedAt: iso(at), projectId: projectId ?? null, redaction: 'default: private conversation/memory bodies and credentials removed' }
    if (input.root) {
      const root = canonicalRoot(input.root)
      out.project = { rootName: basename(root), readOnlyAccess: access({ root, projectId, instanceId: input.instanceId }) }
      const paths = projectPaths(root)
      if (existsSync(paths.dbPath)) {
        const ro = new DatabaseSync(paths.dbPath, { readOnly: true })
        try {
          const p = ro.prepare('SELECT id, name FROM projects LIMIT 1').get()
          if (p) out.project = { ...out.project, projectId: p.id, name: p.name }
          const counts = {}
          for (const table of ['documents', 'doc_versions', 'evidence', 'artifacts', 'events', 'decisions', 'approvals', 'sessions', 'leases', 'bot_memory_entries', 'bot_memory_proposals', 'bot_schedules', 'bot_outbox', 'tasks', 'slices']) counts[table] = tableCount(ro, table)
          out.project.counts = counts
        } finally { try { ro.close() } catch { /* */ } }
      }
    }
    if (projectId) {
      out.recovery = recoveryStatus(projectId)
      out.externalActions = externalActions(projectId).map((op) => ({ operationId: op.operationId, kind: op.kind, state: op.state, createdAt: op.createdAt, updatedAt: op.updatedAt, attemptCount: op.attempts.length, unresolvedReason: op.unresolvedReason }))
    }
    out.reconcile = reconcileSummary({ projectId: projectId ?? undefined, now: at })
    if (input.capacityService) {
      try { out.capacity = input.capacityService.report({ projectId: projectId ?? undefined, now: at }) } catch { out.capacity = { unavailable: true } }
    }
    if (options_includeAudit(input)) {
      out.audit = raw.prepare('SELECT * FROM rc_audit ' + (projectId ? 'WHERE project_id = ? ' : '') + 'ORDER BY seq DESC LIMIT 200').all(...(projectId ? [projectId] : [])).map((a) => ({ seq: Number(a.seq), at: iso(Number(a.at_ms)), kind: a.kind, actor: a.actor ?? undefined, recoveryId: a.recovery_id ?? undefined, payload: parseJson(a.payload_json, {}) })).reverse()
    }
    return redactForExport(out, { includePrivateContent: input.includePrivateContent === true })
  }
  function options_includeAudit(input) { return input.includeAudit !== false }

  function auditLog(projectId) {
    const rows = projectId ? raw.prepare('SELECT * FROM rc_audit WHERE project_id = ? ORDER BY seq ASC').all(projectId) : raw.prepare('SELECT * FROM rc_audit ORDER BY seq ASC').all()
    return rows.map((a) => ({ seq: Number(a.seq), at: iso(Number(a.at_ms)), projectId: a.project_id ?? undefined, recoveryId: a.recovery_id ?? undefined, kind: a.kind, actor: a.actor ?? undefined, payload: parseJson(a.payload_json, {}) }))
  }

  // ---------- project operations: copy / move / archive ----------

  /** 复制成新项目：新 ID；只导入用户选定的文档（或 Bot 模板）；不继承任何私密/运行状态。 */
  function copyProject(input = {}) {
    const at = nowMs(input.now)
    const sourceRoot = canonicalRoot(input.sourceRoot)
    const targetRoot = canonicalRoot(input.targetRoot)
    if (sourceRoot === targetRoot) throw recError('INVALID', 'copy 的目标不能与源相同')
    const sourcePaths = projectPaths(sourceRoot)
    const targetPaths = projectPaths(targetRoot)
    if (!existsSync(sourcePaths.dbPath)) throw recError('DB_NOT_FOUND', '源项目数据库不存在')
    if (existsSync(targetPaths.dbPath) || existsSync(targetPaths.jsonPath)) throw recError('TARGET_EXISTS', '目标目录已有项目运行时，拒绝覆盖')
    const opts = input.import && typeof input.import === 'object' ? input.import : {}
    const wantDocs = opts.documents !== undefined ? opts.documents : true
    const wantBots = opts.botTemplates === true
    const source = new DatabaseSync(sourcePaths.dbPath, { readOnly: true })
    let sourceProject, sourceDocs = [], sourceVersions = [], sourceSections = [], sourceBots = []
    try {
      sourceProject = source.prepare('SELECT * FROM projects LIMIT 1').get() || {}
      const docRows = source.prepare('SELECT * FROM documents ORDER BY logical_key ASC').all()
      const selected = wantDocs === true ? docRows : Array.isArray(wantDocs) ? docRows.filter((d) => wantDocs.includes(d.logical_key) || wantDocs.includes(d.id)) : []
      for (const d of selected) {
        sourceDocs.push(d)
        sourceVersions.push(...source.prepare('SELECT * FROM doc_versions WHERE document_id = ? ORDER BY version ASC').all(d.id))
        sourceSections.push(...source.prepare('SELECT * FROM doc_sections WHERE document_id = ? ORDER BY version ASC, ordinal ASC').all(d.id))
      }
      if (wantBots) { try { sourceBots = source.prepare('SELECT * FROM project_bots ORDER BY bot_id ASC').all() } catch { sourceBots = [] } }
    } finally { try { source.close() } catch { /* */ } }
    if (!sourceProject.id) throw recError('DB_INVALID', '源项目库没有 project 行')
    const newProjectId = input.newProjectId ? String(input.newProjectId) : newId('proj')
    if (newProjectId === sourceProject.id) throw recError('INVALID', '复制必须分配新的 projectId')
    mkdirSync(dirname(targetPaths.dbPath), { recursive: true })
    mkdirSync(join(targetRoot, '.project'), { recursive: true })
    const target = new ProjectDb(targetPaths.dbPath, { projectId: newProjectId, projectName: String(sourceProject.name || 'project') + ' (copy)', root: targetRoot })
    try {
      target.tx(() => {
        for (const d of sourceDocs) {
          target.db.prepare('INSERT INTO documents(id, project_id, slice_id, type, logical_key, title, status, current_version, owner_session, stage, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(d.id, newProjectId, null, d.type, d.logical_key, d.title, d.status, d.current_version, null, d.stage ?? null, d.created_at, d.updated_at)
        }
        for (const v of sourceVersions) {
          target.db.prepare('INSERT INTO doc_versions(id, document_id, version, content, content_hash, author_session, event_id, frozen, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
            .run(newId('docv'), v.document_id, v.version, v.content, v.content_hash, null, null, v.frozen, v.created_at)
        }
        for (const s of sourceSections) {
          target.db.prepare('INSERT INTO doc_sections(id, document_id, version, ordinal, heading, content, content_hash) VALUES (?,?,?,?,?,?,?)')
            .run(newId('sec'), s.document_id, s.version, s.ordinal, s.heading, s.content, s.content_hash)
        }
        for (const b of sourceBots) {
          target.db.prepare('INSERT INTO project_bots(project_id, bot_id, display_name, source, legacy_pm_session_id, status, config_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
            .run(newProjectId, b.bot_id, b.display_name, 'template-copy', null, 'active', b.config_json ?? '{}', iso(at), iso(at))
        }
        const excluded = ['main_session_bindings', 'private_memory', 'pending_approvals', 'schedules', 'outbox', 'leases', 'deployment_targets', 'sessions', 'runs', 'dispatch_requests']
        target.setMeta('copiedFrom', JSON.stringify({ projectId: sourceProject.id, at: iso(at), reviewer: input.reviewer ?? null }))
        target.appendEvent({ kind: 'project/copied', subjectType: 'project', subjectId: newProjectId, payload: { sourceProjectId: sourceProject.id, newProjectId, imported: { documents: sourceDocs.length, docVersions: sourceVersions.length, botTemplates: sourceBots.length }, excluded } })
      })
      const template = input.copyConfig === true && existsSync(sourcePaths.jsonPath) ? parseJson(readFileSync(sourcePaths.jsonPath, 'utf8'), {}) : {}
      writeJsonAtomic(targetPaths.jsonPath, { format: 1, projectId: newProjectId, name: String(sourceProject.name || 'project') + ' (copy)', root: '.', createdAt: iso(at), ...(input.copyConfig === true && template.stageTemplate ? { stageTemplate: template.stageTemplate } : {}), copiedFrom: { projectId: sourceProject.id, at: iso(at), reviewer: input.reviewer ?? null } })
      bindProjectHome({ projectId: newProjectId, root: targetRoot, at })
      audit(at, newProjectId, null, 'project/copy', input.reviewer ?? null, { sourceProjectId: sourceProject.id, targetRoot, importedDocuments: sourceDocs.length, importedBotTemplates: sourceBots.length })
      return { ok: true, operation: 'copy', projectId: newProjectId, newProjectId, sourceProjectId: sourceProject.id, targetRoot, imported: { documents: sourceDocs.length, docVersions: sourceVersions.length, botTemplates: sourceBots.length }, excluded: ['主会话绑定', '私有记忆', '未决审批', '日程', '发件箱', '写租约', '部署目标'] }
    } finally { try { target.close() } catch { /* */ } }
  }

  /** 显式移动：人确认同一 projectId 与仓库关系；记录旧/新路径；未核实/仍活动的旧实例不会被当成已排除。 */
  function moveProject(input = {}) {
    const at = nowMs(input.now)
    const fromRoot = canonicalRoot(input.fromRoot)
    const toRoot = canonicalRoot(input.toRoot)
    if (fromRoot === toRoot) throw recError('INVALID', 'fromRoot 与 toRoot 相同')
    if (!input.confirmProjectId) throw recError('CONFIRM_REQUIRED', '移动必须由人确认同一 projectId（confirmProjectId）')
    const fromPid = peekProjectId(fromRoot)
    if (fromPid && fromPid !== input.confirmProjectId) throw recError('IDENTITY_CONFLICT', '源目录项目 ID 与确认值不一致', { actual: fromPid, confirmed: input.confirmProjectId })
    // 所有授权/证据校验必须在任何 rename 之前完成：失败的移动不能已改路径或留下半执行副作用。
    const excluded = input.oldInstancesExcluded === true
    if (excluded && (!input.reviewer || !input.evidenceRef)) throw recError('EVIDENCE_REQUIRED', '排除旧实例需要 reviewer 与 evidenceRef')
    const sourcePaths = projectPaths(fromRoot)
    const sourceExists = existsSync(sourcePaths.dbPath)
    if (input.relocate === true) {
      if (!sourceExists) throw recError('DB_NOT_FOUND', '源项目数据库不存在')
      if (existsSync(toRoot)) throw recError('TARGET_EXISTS', '目标路径已存在，不能覆盖')
      mkdirSync(dirname(toRoot), { recursive: true })
      renameSync(fromRoot, toRoot)
    }
    const targetPaths = projectPaths(toRoot)
    if (!existsSync(targetPaths.dbPath)) throw recError('DB_NOT_FOUND', '目标路径没有项目数据库；如已手工移动请检查路径', { toRoot, dbPath: targetPaths.dbPath })
    const targetPid = peekProjectId(toRoot)
    if (targetPid !== input.confirmProjectId) throw recError('IDENTITY_CONFLICT', '目标目录项目 ID 与确认值不一致', { actual: targetPid, confirmed: input.confirmProjectId })
    const projectId = input.confirmProjectId
    const boundElsewhere = raw.prepare('SELECT * FROM rc_bindings WHERE project_id = ?').get(projectId)
    if (boundElsewhere && boundElsewhere.workspace_key !== workspaceKey(fromRoot) && boundElsewhere.root !== fromRoot && boundElsewhere.root !== toRoot) {
      throw recError('IDENTITY_CONFLICT', '该项目 ID 已登记在另一个路径，先核对身份', { boundRoot: boundElsewhere.root })
    }
    return tx(() => {
      ensureProjectRow(projectId, at)
      // 记录旧→新路径；未确认排除时旧实例标 unknown（不是 retired），新路径据此保持只读。
      const oldInstances = raw.prepare("SELECT * FROM rc_instances WHERE project_id = ? AND state IN ('active','unknown')").all(projectId)
      if (excluded) excludeInstances({ projectId, reason: 'move:' + fromRoot + '->' + toRoot, by: input.reviewer, evidenceRef: input.evidenceRef, at })
      else for (const inst of oldInstances) raw.prepare("UPDATE rc_instances SET state = 'unknown', heartbeat_ms = ? WHERE instance_id = ?").run(at, inst.instance_id)
      raw.prepare(`INSERT INTO rc_bindings(project_id, workspace_key, root, updated_ms) VALUES (?,?,?,?)
        ON CONFLICT(project_id) DO UPDATE SET workspace_key = excluded.workspace_key, root = excluded.root, updated_ms = excluded.updated_ms`).run(projectId, workspaceKey(toRoot), toRoot, at)
      // 运行中租约不随移动继承：清空旧写租约（仅限目标库内的 leases 表），保留证据在审计。
      let leasesCleared = 0
      try {
        const moved = new DatabaseSync(targetPaths.dbPath)
        try { moved.exec('PRAGMA busy_timeout = 5000'); leasesCleared = Number(moved.prepare('DELETE FROM leases WHERE project_id = ?').run(projectId).changes || 0) } finally { try { moved.close() } catch { /* */ } }
      } catch { leasesCleared = 0 }
      let oldMarkerReadOnly = true
      if (oldInstances.length === 0) oldMarkerReadOnly = false
      if (!excluded && existsSync(toRoot)) {
        const m = readRecoveryMarker(toRoot)
        if (!m.exists || !m.marker || m.marker.readOnly !== true) writeRecoveryMarker(toRoot, { format: 1, projectId, readOnly: true, reason: 'moved-awaiting-old-instance-exclusion', createdAt: iso(at), reviewer: input.reviewer ?? null })
      }
      auditLocked(at, projectId, null, 'project/move', input.reviewer ?? null, { projectId, fromRoot, toRoot, fromWorkspaceKey: workspaceKey(fromRoot), toWorkspaceKey: workspaceKey(toRoot), oldInstancesExcluded: excluded, oldInstances: oldInstances.map((i) => i.instance_id), leasesCleared, evidenceRef: input.evidenceRef ?? null, gitRelation: input.gitRelation ?? null })
      return { ok: true, operation: 'move', projectId, fromRoot, toRoot, oldInstancesExcluded: excluded, leasesCleared, access: access({ root: toRoot, projectId }) }
    })
  }

  /** 归档/停用：先只读、列出可回收候选与必须保留项；不删除任何历史、用户树、证据或备份。 */
  function archiveProject(input = {}) {
    const at = nowMs(input.now)
    const root = canonicalRoot(input.root)
    const projectId = input.projectId || peekProjectId(root)
    if (!projectId) throw recError('DB_NOT_FOUND', '找不到要归档的项目')
    const paths = projectPaths(root)
    let pending = { sessions: [], activeLeases: 0, pendingDecisions: 0, pendingDelivery: 0, unfinishedRuns: 0, schedules: 0, outboxPending: 0 }
    if (existsSync(paths.dbPath)) {
      const ro = new DatabaseSync(paths.dbPath, { readOnly: true })
      try {
        const count = (sql, ...params) => { try { return Number(ro.prepare(sql).get(...params).n) } catch { return 0 } }
        pending = {
          sessions: (() => { try { return ro.prepare("SELECT id, name, status FROM sessions WHERE status = 'active' LIMIT 50").all() } catch { return [] } })(),
          activeLeases: count('SELECT COUNT(*) AS n FROM leases'),
          pendingDecisions: count("SELECT COUNT(*) AS n FROM decisions WHERE status = 'pending'"),
          unfinishedRuns: count("SELECT COUNT(*) AS n FROM control_runs WHERE status IN ('queued','running')"),
          pendingDelivery: count("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'open'"),
          schedules: count('SELECT COUNT(*) AS n FROM bot_schedules'),
          outboxPending: count("SELECT COUNT(*) AS n FROM export_outbox WHERE status != 'done'"),
        }
      } finally { try { ro.close() } catch { /* */ } }
    }
    const excluded = Boolean(input.capacityService)
    if (input.capacityService) { try { input.capacityService.pauseProject({ projectId, reason: 'archived', now: at }) } catch { /* ledger optional */ } }
    const existing = readRecoveryMarker(root)
    const marker = { format: 1, projectId, readOnly: true, reason: 'archived', archivedAt: iso(at), archivedBy: input.reviewer ?? null, recoveryEpoch: existing.exists && existing.marker ? Number(existing.marker.recoveryEpoch) || 0 : currentEpoch(projectId), previousReason: existing.exists && existing.marker ? existing.marker.reason ?? null : null }
    writeRecoveryMarker(root, marker)
    audit(at, projectId, null, 'project/archived', input.reviewer ?? null, { projectId, root, pending: { activeSessions: pending.sessions.length, activeLeases: pending.activeLeases, pendingDecisions: pending.pendingDecisions, unfinishedRuns: pending.unfinishedRuns, pendingDelivery: pending.pendingDelivery, schedules: pending.schedules, outboxPending: pending.outboxPending }, reason: input.reason ?? null })
    const reclaimable = [
      { kind: 'build-cache', path: join(root, '.project', 'cache'), requiresReview: true, note: '派生缓存，可重建；需确认无引用' },
      { kind: 'worktree-candidate', path: join(root, '.worktrees'), requiresReview: true, note: '仅列候选；未提交改动/用户工作树不得自动删除' },
      { kind: 'temp-exports', path: paths.exportsDir, requiresReview: true, note: '导出投影可重建；唯一的未上传产物须保留' },
    ].filter((c) => existsSync(c.path))
    const retained = [
      { kind: 'project-database', path: paths.dbPath, reason: '唯一权威数据' },
      { kind: 'project-json', path: paths.jsonPath, reason: '项目身份' },
      { kind: 'documents', reason: '历史文档版本链' },
      { kind: 'evidence', reason: '验收证据与签字' },
      { kind: 'memory-versions', reason: '记忆版本历史（含已归档）' },
      { kind: 'backups', reason: '唯一备份不得自动清理' },
      { kind: 'user-worktrees', reason: '用户工作树与未提交改动' },
    ]
    return { ok: true, operation: 'archive', projectId, root, readOnly: true, pending, reclaimable, retained, deleted: [], automaticDeletion: false, unfinishedLeasesCleared: false, note: '归档已使项目进入只读并暂停新增工作；不自动删除历史/工作树/唯一证据/备份，在途项先核对。' }
  }

  // ---------- migration dry-run (T41) ----------

  /**
   * 在独立副本上执行迁移（可注入 faultAfterExec 模拟写到一半退出/空间不足）。
   * 原库只用于一致复制，永不被本函数写入。重跑幂等。
   */
  function runMigrationWithFault(input = {}) {
    const targetDbPath = input.targetDbPath
    if (!targetDbPath) throw recError('INVALID', 'targetDbPath 必填')
    const at = nowMs(input.now)
    if (input.sourceDbPath) consistentCopyDatabase(input.sourceDbPath, targetDbPath)
    else if (!existsSync(targetDbPath)) throw recError('DB_NOT_FOUND', '迁移副本不存在')
    const rawDb = new DatabaseSync(targetDbPath)
    try {
      rawDb.exec('PRAGMA busy_timeout = 5000')
      rawDb.exec('PRAGMA foreign_keys = ON')
      const before = readSchemaVersion(rawDb)
      let execCount = 0
      const fault = input.faultAfterExec === undefined || input.faultAfterExec === null ? null : Number(input.faultAfterExec)
      const wrapped = fault === null ? rawDb : new Proxy(rawDb, {
        get(target, prop) {
          if (prop === 'exec') {
            return (sql) => {
              execCount += 1
              if (execCount > fault) { const error = new Error('injected fault: process exit / disk full after ' + fault + ' statements'); error.code = 'INJECTED_FAULT'; throw error }
              return target.exec(sql)
            }
          }
          const value = target[prop]
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      let migrated = false
      let failure = null
      try { migrateProjectSchema(wrapped, iso(at)); migrated = true } catch (error) { failure = { message: sanitizeText(error && error.message || error), code: error && error.code || 'MIGRATION_FAILED' } }
      const after = readSchemaVersion(rawDb)
      let verify = null
      try { verify = verifyMigration(rawDb) } catch (error) { verify = { ok: false, issues: [String(error && error.message || error)] } }
      return { targetDbPath, beforeVersion: before, afterVersion: after, migrated, failure, verify, statementsExecuted: execCount }
    } finally { try { rawDb.close() } catch { /* */ } }
  }

  /** 迁移前/后对比：行数、关联完整性、当前版本指针、已知冲突。只读源库；差异阻断不覆盖。 */
  function compareProjectDatabases(sourceDbPath, migratedDbPath) {
    const open = (file) => new DatabaseSync(file, { readOnly: true })
    const src = open(sourceDbPath)
    const dst = open(migratedDbPath)
    try {
      const tablesOf = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name)
      const sourceTables = tablesOf(src)
      const rowCounts = []
      const diffs = []
      for (const table of sourceTables) {
        if (table === 'schema_migrations') continue
        const before = tableCount(src, table)
        const after = tableCount(dst, table)
        rowCounts.push({ table, before, after, equal: before === after })
        if (before !== after) diffs.push({ kind: 'row_count_changed', table, before, after })
      }
      const conflicts = []
      // 已知冲突（旧库历史脏数据）：重复预占 / 同主会话多绑定 / 终态不同步。发现即列为阻断差异，不擅自取最新行。
      // 两侧都要查：已迁移副本上的脏数据同样不能因为源已清理或源本身干净而被放行；每条冲突标明 side 便于处置。
      for (const [side, conn] of [['source', src], ['target', dst]]) {
        try {
          const duplicates = conn.prepare("SELECT work_item_id, COUNT(*) AS n FROM bot_dispatch_requests WHERE status IN ('pending_host','starting_host','host_confirmed','unknown') GROUP BY work_item_id HAVING COUNT(*) > 1").all()
          for (const d of duplicates) conflicts.push({ kind: 'duplicate_inflight_reservation', workItemId: d.work_item_id, count: Number(d.n), resolution: 'blocked_for_human', side })
        } catch { /* table absent in older schema */ }
        try {
          const dupBind = conn.prepare("SELECT project_id, bot_id, COUNT(*) AS n FROM bot_main_bindings WHERE status IN ('provisioning','active') GROUP BY project_id, bot_id HAVING COUNT(*) > 1").all()
          for (const d of dupBind) conflicts.push({ kind: 'multiple_main_bindings', projectId: d.project_id, botId: d.bot_id, count: Number(d.n), resolution: 'blocked_for_human', side })
        } catch { /* */ }
        try {
          const badSessions = conn.prepare("SELECT COUNT(*) AS n FROM sessions s JOIN bot_main_bindings b ON b.session_id = s.id WHERE s.status = 'active' AND b.status = 'retired'").get()
          if (Number(badSessions.n) > 0) conflicts.push({ kind: 'terminal_state_desync', count: Number(badSessions.n), detail: 'active session bound to retired main binding', resolution: 'blocked_for_human', side })
        } catch { /* */ }
      }
      const docPtr = src.prepare('SELECT d.id, d.current_version, COALESCE(MAX(v.version), 0) AS max_version FROM documents d LEFT JOIN doc_versions v ON v.document_id = d.id GROUP BY d.id').all()
      const ptrDst = new Map(dst.prepare('SELECT d.id, d.current_version, COALESCE(MAX(v.version), 0) AS max_version FROM documents d LEFT JOIN doc_versions v ON v.document_id = d.id GROUP BY d.id').all().map((r) => [r.id, r]))
      const pointerMismatch = []
      for (const p of docPtr) {
        const q = ptrDst.get(p.id)
        if (!q || Number(q.current_version) !== Number(p.current_version) || Number(q.max_version) !== Number(p.max_version)) pointerMismatch.push({ documentId: p.id, before: { currentVersion: Number(p.current_version), maxVersion: Number(p.max_version) }, after: q ? { currentVersion: Number(q.current_version), maxVersion: Number(q.max_version) } : null })
      }
      for (const m of pointerMismatch) diffs.push({ kind: 'current_version_pointer_mismatch', documentId: m.documentId })
      const fkViolations = dst.prepare('PRAGMA foreign_key_check').all()
      return {
        ok: diffs.length === 0 && conflicts.length === 0 && fkViolations.length === 0,
        sourceVersion: readSchemaVersion(src), targetVersion: readSchemaVersion(dst), rowCounts, diffs, conflicts, fkViolations: fkViolations.length,
        blocked: conflicts.length > 0 || diffs.length > 0 || fkViolations.length > 0,
        note: '有差异即阻断自动完成；原库保持不变，由人裁定。',
      }
    } finally { try { src.close() } catch { /* */ } try { dst.close() } catch { /* */ } }
  }

  /**
   * T41 显式升级：备份 → 副本干跑 → 对比 → 干跑二次执行（幂等）→ 有冲突则阻断（原库不动）→ 可选 apply。
   * 迁移前/中/后任一步失败，原库仍可用（只有副本或备份被动过）。
   */
  function upgradeProject(input = {}) {
    const root = canonicalRoot(input.root)
    const at = nowMs(input.now)
    const paths = projectPaths(root)
    if (!existsSync(paths.dbPath)) throw recError('DB_NOT_FOUND', '项目数据库不存在：' + paths.dbPath)
    const workDir = resolve(input.workDir || join(dirname(paths.dbPath), '_upgrade-' + Date.now()))
    mkdirSync(workDir, { recursive: true })
    const sourceVersion = (() => { const r = new DatabaseSync(paths.dbPath, { readOnly: true }); try { return readSchemaVersion(r) } finally { try { r.close() } catch { /* */ } } })()
    const backupDb = join(workDir, 'before.db')
    consistentCopyDatabase(paths.dbPath, backupDb)
    const dryDb = join(workDir, 'dryrun.db')
    consistentCopyDatabase(paths.dbPath, dryDb)
    const dry = runMigrationWithFault({ targetDbPath: dryDb, now: at, faultAfterExec: input.faultAfterExec })
    if (dry.failure) {
      // 脏数据（如同工作项两条未决预占）可能让新唯一索引在干跑里直接失败；先列出可读差异供人处置。
      let dirtyCompare = null
      try { dirtyCompare = compareProjectDatabases(paths.dbPath, dryDb) } catch { /* ignore */ }
      if (dirtyCompare && dirtyCompare.conflicts && dirtyCompare.conflicts.length > 0) {
        return { ok: false, phase: 'blocked_by_diff', applied: false, originalUntouched: true, backupDb, dryRun: dry, compare: dirtyCompare, rerun: null, idempotent: false, message: '干跑发现旧库冲突（如重复预占），已阻断；不取最新覆盖，原库未修改' }
      }
      return { ok: false, phase: 'dry_run_failed', applied: false, originalUntouched: true, backupDb, dryRun: dry, message: '干跑失败；原库未修改' }
    }
    const compare = compareProjectDatabases(paths.dbPath, dryDb)
    const rerun = runMigrationWithFault({ targetDbPath: dryDb, now: at })
    const compareSecond = compareProjectDatabases(paths.dbPath, dryDb)
    const idempotent = rerun.migrated && compareSecond.ok && compareSecond.rowCounts.every((r) => r.equal)
    let targetVersion = dry.afterVersion
    try { const roDry = new DatabaseSync(dryDb, { readOnly: true }); try { targetVersion = readSchemaVersion(roDry) } finally { roDry.close() } } catch { /* keep afterVersion */ }
    const base = { ok: false, operation: 'upgrade', root, sourceVersion, targetVersion, backupDb, dryRun: dry, compare, rerun, idempotent }
    if (!compare.ok || !idempotent) return { ...base, ok: false, phase: 'blocked_by_diff', originalUntouched: true, applied: false, message: '干跑发现差异/冲突，已阻断；原库可用且未修改' }
    if (input.apply !== true) return { ...base, ok: true, phase: 'dry_run_ok', originalUntouched: true, applied: false }
    // 真正应用：先保留迁移前备份与副本；在原库文件中迁移（失败时原库+备份均保留，可用备份恢复）。
    const applied = runMigrationWithFault({ targetDbPath: paths.dbPath, now: at })
    if (applied.failure) return { ...base, ok: false, phase: 'apply_failed', applied: false, originalUntouched: false, backupDb, failure: applied.failure, message: '应用迁移失败；迁移前备份仍在，可用备份恢复' }
    const verify = compareProjectDatabases(backupDb, paths.dbPath)
    audit(at, peekProjectId(root) || null, null, 'project/upgraded', input.reviewer ?? null, { fromVersion: sourceVersion, toVersion: applied.afterVersion, backupDb, idempotent, ok: verify.ok })
    return { ...base, ok: verify.ok, phase: verify.ok ? 'applied' : 'verify_failed', applied: true, originalUntouched: false, afterApply: verify, afterVersion: applied.afterVersion }
  }

  function close() {
    if (closed) return
    closed = true
    try { raw.close() } catch { /* */ }
  }

  return {
    controlDir, ledgerFile, ledgerVersion: ledger.version, schemaReport: () => ledgerSchemaReport(raw, 'recovery'),
    access, registerInstance, heartbeatInstance, retireInstance, excludeInstances, instances, bindProjectHome,
    createBackup, restoreFromManifest, recoverProject, grantRecovery, recoveryStatus,
    prepareExternalAction, beginExternalAttempt, recordExternalReceipt, externalAction, externalActions, staleReceipts, reconcileAfterRecovery,
    recordReconcileSource, reconcileSummary,
    replayTrace, buildRedactedExport,
    copyProject, moveProject, archiveProject,
    runMigrationWithFault, compareProjectDatabases, upgradeProject,
    auditLog, close, _raw: raw,
  }
}

export default createRecoveryService
