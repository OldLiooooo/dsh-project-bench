// ProjectDb: the single-writer SQLite handle. Every mutation runs in one IMMEDIATE transaction
// together with its append-only event, so the timeline can always be replayed (architecture invariant 1).
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { migrate, SCHEMA_VERSION, verifyMigration as schemaVerify } from './schema.js'
import { newId, nowIso, jsonText, parseJson } from './util.js'

/**
 * 迁移前备份（P0，2026-11-22）。
 *
 * 为什么必须有：v5 上线时，真实 lumio 库在**没有任何备份**的情况下被就地迁移了。
 * 那次恰好成功，但这不是策略 —— 迁移是不可逆的（SQLite 不支持删列回退），
 * 而真实项目数据没有第二份。生产环境下「打开就迁移」等于拿唯一的数据做一次不可撤销的手术。
 *
 * 规则：
 *   ① 只在真的要跨版本迁移时备份（current < SCHEMA_VERSION），日常打开零成本；
 *   ② 备份放在同目录 _backup/ 下（不能放别处 —— 同一块盘但不同路径，仍能挡住逻辑性写坏；
 *      真要防磁盘故障得靠外部备份，那是运维的事，插件不假装能解决）；
 *   ③ 保留最近 BACKUP_KEEP 份，避免无限增长；
 *   ④ 备份失败就**不迁移**并抛错 —— 宁可这次打不开，也不能在没有退路时动数据。
 */
const BACKUP_KEEP = 10

/** 读出当前库的 schema 版本（没有表就是 0）。 */
function currentSchemaVersion(rawDb) {
  try {
    const row = rawDb.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()
    return row && row.v !== null && row.v !== undefined ? Number(row.v) : 0
  } catch (error) {
    // schema_migrations 不存在 = 全新库或 v1 之前的库
    return 0
  }
}

/** 备份 db 文件（含 -wal 内容：先 checkpoint 再拷，否则 WAL 里的数据不在 .db 里）。 */
export function backupDatabase(rawDb, file, fromVersion) {
  const dir = join(dirname(file), '_backup')
  mkdirSync(dir, { recursive: true })
  const stamp = nowIso().replace(/[:.]/g, '-')
  const target = join(dir, basename(file) + '.bak-v' + fromVersion + '-' + stamp)
  // 把 WAL 合并进主文件，保证拷出来的 .db 是完整快照
  try { rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch (error) { /* 只读/无 WAL 时忽略 */ }
  copyFileSync(file, target)
  pruneBackups(dir, basename(file))
  return target
}

/** 只保留最近 BACKUP_KEEP 份备份（按文件名里的时间戳排序，与 mtime 无关）。 */
function pruneBackups(dir, baseName) {
  try {
    const files = readdirSync(dir)
      .filter((name) => name.startsWith(baseName + '.bak-'))
      .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const extra of files.slice(BACKUP_KEEP)) {
      try { unlinkSync(join(dir, extra.name)) } catch (error) { /* 删不掉就留着 */ }
    }
  } catch (error) { /* 清理失败不影响迁移 */ }
}

/**
 * ProjectError factory. Domain modules throw plain Error objects with a stable `code`;
 * tool/HTTP layers translate them to `{error:{code,message}}` without string matching.
 */
export function fail(code, message, details) {
  const error = new Error(message || code)
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

/** Every domain write must know which project row it belongs to. */
export function requireProjectId(db) {
  if (!db || !db.projectId) throw fail('INVALID', 'project database is not initialised (no project row)')
  return db.projectId
}

/** Project root of the .project/ directory that owns this database. */
export function projectRootOf(db) {
  if (!db) return undefined
  if (db.root) return db.root
  return inferProjectRoot(db.file)
}

function inferProjectRoot(file) {
  if (!file || file === ':memory:') return undefined
  const dir = dirname(file)
  if (basename(dir) === '.project') return dirname(dir)
  return dir
}

export class ProjectDb {
  constructor(file, options = {}) {
    if (file && file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
    this.file = file
    this.txDepth = 0
    // ADR-0018：恢复保护 / 实例冲突时 registry 返回只读句柄。只读连接由 SQLite 自身拒绝一切写入，
    // 且不跑迁移/PRAGMA journal_mode，避免「以读为名先写了库」。
    this.readOnly = options.readOnly === true
    // ADR-0018/T06：可在打开后由 registry 注入动态写守卫，每次事务/元数据/事件写前重读恢复标记与实例归属。
    // 解决“打开时无账本→旧句柄缓存后恢复只读/被排除，却仍能写”的冷启动缺口。
    this.writableGuard = typeof options.writableGuard === 'function' ? options.writableGuard : null
    if (this.readOnly) {
      this.db = new DatabaseSync(file, { readOnly: true })
      this.db.exec('PRAGMA busy_timeout = 5000')
      this.db.exec('PRAGMA foreign_keys = ON')
      this.migration = { fromVersion: null, rawFromVersion: null, toVersion: SCHEMA_VERSION, backupPath: null, verified: null, readOnly: true }
      const only = this.db.prepare('SELECT id FROM projects LIMIT 1').get()
      this.projectId = options.projectId || (only && only.id)
      this.root = options.root || inferProjectRoot(file)
      return
    }
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    // P0：迁移前备份 + 迁移后自检。顺序不能换 —— 备份必须在 migrate 之前，
    // 因为 migrations 是不可逆的；自检必须在 migrate 之后，因为要确认新结构真的立起来了。
    const fromVersion = file === ':memory:' ? SCHEMA_VERSION : currentSchemaVersion(this.db)
    // ADR-0018 T41：旧构建面对更新的 schema 不写入（不降级、不"顺手"迁移）。只读连接在上面已返回。
    if (fromVersion > SCHEMA_VERSION) {
      try { this.db.close() } catch (error) { /* ignore */ }
      throw fail('SCHEMA_TOO_NEW',
        '数据库 schema v' + fromVersion + ' 高于本构建支持的 v' + SCHEMA_VERSION + '：拒绝打开写入，请保留数据并使用兼容版本或匹配备份。',
        { file, fromVersion, supported: SCHEMA_VERSION })
    }
    // 全新库（fromVersion===0，表都还没建）不需要备份：没有数据可保护，备份出来也是空文件。
    // 只有「已有数据、且需要跨版本升级」才备份 —— 这也是日常打开零成本的原因。
    this.migration = { fromVersion: fromVersion === 0 ? SCHEMA_VERSION : fromVersion, rawFromVersion: fromVersion, toVersion: SCHEMA_VERSION, backupPath: null, verified: null }
    if (file && file !== ':memory:' && fromVersion > 0 && fromVersion < SCHEMA_VERSION) {
      try {
        this.migration.backupPath = backupDatabase(this.db, file, fromVersion)
      } catch (error) {
        // 没有退路就不动数据。这条比「这次能打开」重要得多。
        throw fail('MIGRATION_BACKUP_FAILED',
          '数据库需要从 v' + fromVersion + ' 迁移到 v' + SCHEMA_VERSION + '，但备份失败，已中止迁移（数据未被修改）：'
          + String(error && error.message ? error.message : error),
          { file: file, fromVersion: fromVersion, toVersion: SCHEMA_VERSION })
      }
    }
    migrate(this.db)
    if (this.migration.backupPath) {
      // 迁移后自检：结构没立起来就明确报错，并告诉人备份在哪。
      const check = schemaVerify(this.db)
      this.migration.verified = check
      if (!check.ok) {
        throw fail('MIGRATION_VERIFY_FAILED',
          '迁移到 v' + SCHEMA_VERSION + ' 后自检失败，请用备份恢复：' + this.migration.backupPath
          + '（原因：' + check.issues.join('；') + '）',
          { backupPath: this.migration.backupPath, issues: check.issues })
      }
    }
    if (options.projectId) {
      this.ensureProject(options)
    } else {
      const row = this.db.prepare('SELECT id FROM projects LIMIT 1').get()
      if (row) this.projectId = row.id
    }
    this.root = options.root || inferProjectRoot(file)
  }

  close() { try { this.db.close() } catch (e) { /* already closed */ } }

  ensureProject(options) {
    const row = this.db.prepare('SELECT id FROM projects LIMIT 1').get()
    if (row) { this.projectId = row.id; return this.projectId }
    const id = options.projectId
    this.projectId = id
    this.db.prepare('INSERT INTO projects(id, name, root, stage_template_json, config_json, created_at) VALUES (?,?,?,?,?,?)')
      .run(id, options.projectName || 'project', options.root || '', '[]', '{}', nowIso())
    return id
  }

  /** Current committed revision (max event seq) for client change detection. */
  revision() {
    const row = this.db.prepare('SELECT MAX(seq) AS s FROM events WHERE project_id = ?').get(this.projectId)
    return row && row.s ? Number(row.s) : 0
  }

  project() { return this.db.prepare('SELECT * FROM projects WHERE id = ?').get(this.projectId) }
  /**
   * 写前核对：只读句柄或动态守卫（恢复标记/实例被排除/归属冲突）任一拒绝即抛 PROJECT_READ_ONLY。
   * 不使用缓存布尔作长期授权；恢复/排除可在旧进程仍持有句柄时发生。
   */
  assertWritable() {
    if (this.readOnly) throw fail('PROJECT_READ_ONLY', 'project is read-only (recovery protection / instance conflict): ' + (this.file || ''))
    if (typeof this.writableGuard === 'function') {
      let verdict
      try { verdict = this.writableGuard() } catch (error) {
        throw fail('PROJECT_READ_ONLY', 'project readonly guard unavailable: ' + String(error && error.message || error), { reason: 'guard_unavailable' })
      }
      if (verdict === false || (verdict && (verdict.readOnly === true || verdict.ok === false))) {
        // 保持原 SQLite 连接句柄不变但永久降级本句柄；调用方需重新 open 获取只读句柄。
        this.readOnly = true
        throw fail('PROJECT_READ_ONLY', 'project is read-only (recovery protection / instance conflict): ' + (this.file || ''), { reasons: verdict && verdict.reasons || ['guard_denied'] })
      }
    }
  }

  setMeta(key, value) {
    this.assertWritable()
    this.db.prepare('INSERT INTO project_meta(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value))
  }

  getMeta(key) {
    try {
      const row = this.db.prepare('SELECT value FROM project_meta WHERE key = ?').get(key)
      return row ? row.value : undefined
    } catch (e) { return undefined }
  }

  /** Run fn inside BEGIN IMMEDIATE; nested calls reuse the outer transaction. */
  tx(fn) {
    this.assertWritable()
    if (this.txDepth > 0) return fn()
    this.txDepth = 1
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch (e) { /* rollback failure is reported through the original error */ }
      throw error
    } finally { this.txDepth = 0 }
  }

  /**
   * Append one event. Must be called inside tx() for atomicity with the write it records.
   * seq is allocated from MAX(seq)+1 in the same transaction (append-only, no gaps).
   */
  appendEvent(input) {
    this.assertWritable()
    const at = input.at || nowIso()
    // v12：幂等键。外部事实/重试可能重复投递同一事件——同 (project, idempotency_key) 只落一条，
    // 重复调用返回已有事件（duplicate:true），不推进 revision。
    if (input.idempotencyKey) {
      const existing = this.db.prepare('SELECT id, seq, at FROM events WHERE project_id = ? AND idempotency_key = ?').get(this.projectId, input.idempotencyKey)
      if (existing) return { id: existing.id, seq: Number(existing.seq), at: existing.at, duplicate: true }
    }
    const last = this.db.prepare('SELECT MAX(seq) AS s FROM events WHERE project_id = ?').get(this.projectId)
    const seq = (last && last.s ? Number(last.s) : 0) + 1
    const id = newId('evt')
    this.db.prepare('INSERT INTO events(id, project_id, seq, at, kind, actor_session, role, slice_id, subject_type, subject_id, payload_json, schema_version, idempotency_key, causation_id, correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, this.projectId, seq, at, input.kind ?? 'event/unknown', input.actorSession ?? null, input.role ?? null, input.sliceId ?? null,
        input.subjectType ?? null, input.subjectId ?? null, jsonText(input.payload ?? {}),
        Number.isFinite(Number(input.schemaVersion)) ? Number(input.schemaVersion) : 1,
        input.idempotencyKey ?? null, input.causationId ?? null, input.correlationId ?? input.traceId ?? null)
    return { id, seq, at, duplicate: false }
  }

  listEvents(options = {}) {
    const afterSeq = options.afterSeq || 0
    const limit = Math.max(1, Math.min(Number(options.limit) || 50, 500))
    let sql = 'SELECT * FROM events WHERE project_id = ? AND seq > ?'
    const params = [this.projectId, afterSeq]
    if (options.kinds && options.kinds.length > 0) {
      sql += ' AND kind IN (' + options.kinds.map(() => '?').join(',') + ')'
      params.push(...options.kinds)
    }
    if (options.excludeKinds && options.excludeKinds.length > 0) {
      sql += ' AND kind NOT IN (' + options.excludeKinds.map(() => '?').join(',') + ')'
      params.push(...options.excludeKinds)
    }
    if (options.sliceId) { sql += ' AND slice_id = ?'; params.push(options.sliceId) }
    if (options.subjectType) { sql += ' AND subject_type = ?'; params.push(options.subjectType) }
    if (options.subjectId) { sql += ' AND subject_id = ?'; params.push(options.subjectId) }
    sql += ' ORDER BY seq DESC LIMIT ?'
    params.push(limit)
    return this.db.prepare(sql).all(...params).map(mapEvent)
  }

  findEvent(id) {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id)
    return row ? mapEvent(row) : undefined
  }
}

export function mapEvent(row) {
  return {
    id: row.id,
    seq: Number(row.seq),
    at: row.at,
    kind: row.kind,
    actorSession: row.actor_session ?? undefined,
    role: row.role ?? undefined,
    sliceId: row.slice_id ?? undefined,
    subjectType: row.subject_type ?? undefined,
    subjectId: row.subject_id ?? undefined,
    causationId: row.causation_id ?? undefined,
    correlationId: row.correlation_id ?? undefined,
    traceId: row.correlation_id ?? row.causation_id ?? undefined,
    payload: parseJson(row.payload_json, {}),
  }
}

/** Human labels for event kinds (timeline markdown / UI fallback). Keep keys identical to contracts §3. */
export const EVENT_KIND_LABELS = {
  'project/init': '项目初始化',
  'stage/change': '阶段变更',
  'slice/create': '创建切片',
  'slice/status': '切片状态',
  'task/create': '创建任务',
  'task/status': '任务状态',
  'session/create': '会话开始',
  'session/end': '会话结束',
  'doc/create': '创建文档',
  'doc/version': '文档新版本',
  'doc/freeze': '冻结文档',
  'doc/export': '导出文档',
  'decision/create': '创建决策',
  'decision/resolve': '决策落定',
  'gate/submit': '提交门禁',
  'gate/approve': '门禁通过',
  'gate/reject': '门禁驳回',
  'evidence/add': '新增证据',
  'artifact/add': '新增产物',
  'lease/acquire': '获取租约',
  'lease/release': '释放租约',
  // v6.3：收工/验收的作用域判定与离场都是**事实**，必须进时间线。
  // 为什么：被拒的收工原先在 endSession 之前就 throw，既不写 events 也不写 failure_code，
  // 于是 lumio 真库搜 8 类作用域错误码命中 0 —— 误报几次、哪些文件触发，事后完全不可复核。
  'scope/finish': '收工作用域判定',
  'scope/reject': '收工被拒（作用域）',
  'project/config': '项目配置变更',
  'import/inbox': '导入外部产物',
  'export/snapshot': '导出快照',
  'context/downgrade': '上下文降级',
}

/** Event page in the shape the cockpit/timeline expects: newest first, seq continuation. */
export function timeline(db, options = {}) {
  return db.listEvents(options)
}

function summarizePayload(payload) {
  if (payload === undefined || payload === null) return ''
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  if (!text || text === '{}' || text === 'null') return ''
  return text.length > 160 ? text.slice(0, 157) + '…' : text
}

function timelineLine(event) {
  const bits = ['-', `#${event.seq}`, event.at, `${event.kind}`]
  if (event.role) bits.push(`[${event.role}]`)
  else if (event.actorSession) bits.push(`[${event.actorSession}]`)
  if (event.sliceId) bits.push(`slice:${event.sliceId}`)
  const subject = event.subjectType ? `${event.subjectType}:${event.subjectId ?? ''}` : ''
  if (subject) bits.push(subject)
  const summary = summarizePayload(event.payload)
  if (summary) bits.push(summary)
  return bits.join(' · ')
}

/**
 * Markdown rendering of the append-only timeline: DB -> text only (never read back).
 * Deterministic for a given event set so re-export produces the same bytes.
 */
export function timelineMarkdown(db, options = {}) {
  const events = db.listEvents({
    afterSeq: options.afterSeq ?? 0,
    limit: options.limit ?? 500,
    kinds: options.kinds,
    excludeKinds: options.excludeKinds,
    sliceId: options.sliceId,
  }).reverse()
  const project = db.project()
  const lines = []
  lines.push('# 项目时间线')
  lines.push('')
  lines.push('- 项目：' + ((project && project.name) || '') + '（' + (db.projectId || '') + '）')
  lines.push('- 事件数：' + events.length)
  lines.push('- 说明：本文件由项目数据库 events 表导出，按 seq 升序排列；只写文件，不回读。')
  lines.push('')
  if (events.length === 0) {
    lines.push('（暂无事件）')
  } else {
    for (const event of events) lines.push(timelineLine(event))
  }
  lines.push('')
  return lines.join('\n')
}
