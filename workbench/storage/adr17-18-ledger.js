// workbench/storage/adr17-18-ledger.js
// ADR-0017 / ADR-0018：共享容量账本与恢复控制账本的 DDL + 可重入迁移。
//
// 这两本账都刻意放在项目库之外（共享 SQLite 文件，位于操作者配置的目录）：
//   - 容量账本：只存资源池、匿名占用引用（projectId / runId / ownerRef）、代次与用量；
//     不存消息正文、提示词或凭据。多个项目库共享同一文件，因此预留可以原子完成。
//   - 恢复控制账本：保存实例归属、恢复代次、恢复审计、外部动作日志与幂等键、对账水位。
//     它不在项目数据库备份/快照集合内 —— 用旧备份回滚项目库不会把它一起回滚，
//     恢复代次也不会依赖快照里的单调计数。
//
// 迁移规则（T41）：版本只增；每一步幂等（IF NOT EXISTS / 列存在性检查）；
// 账本版本高于本代码支持的版本时拒绝打开（旧代码不写新 schema）。
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export const CAPACITY_LEDGER_VERSION = 1
export const RECOVERY_LEDGER_VERSION = 1

export const CAPACITY_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS cap_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS cap_pools (
    pool_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('concurrency','exclusive','rpm','tpm','cost','disk')),
    capacity REAL NOT NULL,
    soft_limit REAL,
    window_ms INTEGER,
    reserve_interactive REAL NOT NULL DEFAULT 0,
    soft_notified INTEGER NOT NULL DEFAULT 0,
    updated_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cap_projects (
    project_id TEXT PRIMARY KEY,
    paused INTEGER NOT NULL DEFAULT 0,
    pause_reason TEXT,
    updated_ms INTEGER NOT NULL
  )`,
  // 一个 capacityRequestId = 一条逻辑请求（一次准入 + 可含多次真实 attempt）。
  `CREATE TABLE IF NOT EXISTS cap_requests (
    request_id TEXT PRIMARY KEY,
    reservation_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    run_id TEXT,
    direction TEXT,
    owner_ref TEXT,
    lane TEXT NOT NULL DEFAULT 'normal',
    priority INTEGER NOT NULL DEFAULT 0,
    policy_version TEXT,
    request_digest TEXT,
    channel_id TEXT,
    estimate_tokens REAL NOT NULL DEFAULT 0,
    estimate_cost REAL NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    cancel_state TEXT NOT NULL DEFAULT 'none',
    owner_epoch INTEGER NOT NULL DEFAULT 1,
    queue_seq INTEGER NOT NULL DEFAULT 0,
    wait_reason TEXT,
    wait_detail_json TEXT,
    lease_state TEXT NOT NULL DEFAULT 'ok',
    external_result INTEGER NOT NULL DEFAULT 0,
    unknown_usage INTEGER NOT NULL DEFAULT 0,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL,
    reserved_ms INTEGER,
    last_confirmed_ms INTEGER,
    expires_ms INTEGER,
    settled_ms INTEGER,
    released_ms INTEGER,
    stop_requested_ms INTEGER,
    stop_deadline_ms INTEGER,
    stopped_ms INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS ix_cap_requests_state ON cap_requests(state, lane, queue_seq)`,
  `CREATE INDEX IF NOT EXISTS ix_cap_requests_project ON cap_requests(project_id, state)`,
  `CREATE TABLE IF NOT EXISTS cap_reservations (
    request_id TEXT NOT NULL,
    pool_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    units REAL NOT NULL DEFAULT 1,
    held INTEGER NOT NULL DEFAULT 1,
    acquired_ms INTEGER NOT NULL,
    released_ms INTEGER,
    PRIMARY KEY (request_id, pool_id)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_cap_reservations_pool ON cap_reservations(pool_id, held)`,
  // 项目间轮转：记录每个项目最近一次获准的全局序号（越小越久没轮到，优先）。
  `CREATE TABLE IF NOT EXISTS cap_project_turns (
    project_id TEXT PRIMARY KEY,
    last_granted_seq INTEGER NOT NULL DEFAULT 0,
    last_granted_ms INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS cap_attempts (
    attempt_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    channel_id TEXT,
    state TEXT NOT NULL,
    outcome TEXT,
    estimate_tokens REAL NOT NULL DEFAULT 0,
    estimate_cost REAL NOT NULL DEFAULT 0,
    actual_tokens REAL,
    actual_cost REAL,
    tokens_known INTEGER NOT NULL DEFAULT 0,
    cost_known INTEGER NOT NULL DEFAULT 0,
    usage_state TEXT NOT NULL DEFAULT 'pending',
    started_ms INTEGER NOT NULL,
    settled_ms INTEGER,
    receipt_key TEXT,
    receipt_digest TEXT,
    UNIQUE (request_id, attempt_no)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_cap_attempts_request ON cap_attempts(request_id, started_ms)`,
  `CREATE TABLE IF NOT EXISTS cap_stop_evidence (
    request_id TEXT NOT NULL,
    dimension TEXT NOT NULL,
    confirmed INTEGER NOT NULL DEFAULT 1,
    evidence_ref TEXT,
    at_ms INTEGER NOT NULL,
    PRIMARY KEY (request_id, dimension)
  )`,
  `CREATE TABLE IF NOT EXISTS cap_channel_health (
    channel_id TEXT PRIMARY KEY,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    total_failures INTEGER NOT NULL DEFAULT 0,
    paused INTEGER NOT NULL DEFAULT 0,
    pause_reason TEXT,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    next_retry_ms INTEGER,
    last_error_code TEXT,
    updated_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cap_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at_ms INTEGER NOT NULL,
    project_id TEXT,
    request_id TEXT,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE INDEX IF NOT EXISTS ix_cap_events_request ON cap_events(request_id, seq)`,
  `CREATE TABLE IF NOT EXISTS cap_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at_ms INTEGER NOT NULL,
    request_id TEXT,
    attempt_id TEXT,
    kind TEXT NOT NULL,
    receipt_key TEXT,
    digest TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE TABLE IF NOT EXISTS cap_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at_ms INTEGER NOT NULL,
    project_id TEXT,
    pool_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}'
  )`,
])

export const RECOVERY_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS rc_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // 一个 projectId 只登记一个"家"（workspaceKey）。不同路径出现同一 ID = 身份冲突，默认只读。
  `CREATE TABLE IF NOT EXISTS rc_bindings (
    project_id TEXT PRIMARY KEY,
    workspace_key TEXT NOT NULL,
    root TEXT NOT NULL,
    updated_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rc_instances (
    instance_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    workspace_key TEXT NOT NULL,
    root TEXT NOT NULL,
    pid INTEGER,
    state TEXT NOT NULL CHECK (state IN ('active','excluded','unknown','retired')),
    recovery_epoch INTEGER NOT NULL DEFAULT 0,
    started_ms INTEGER NOT NULL,
    heartbeat_ms INTEGER NOT NULL,
    excluded_reason TEXT,
    excluded_by TEXT,
    excluded_at_ms INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS ix_rc_instances_project ON rc_instances(project_id, state)`,
  `CREATE TABLE IF NOT EXISTS rc_projects (
    project_id TEXT PRIMARY KEY,
    current_epoch INTEGER NOT NULL DEFAULT 0,
    current_recovery_id TEXT,
    updated_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rc_recoveries (
    recovery_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    source_snapshot_id TEXT,
    recovery_epoch INTEGER NOT NULL,
    target_root TEXT,
    status TEXT NOT NULL,
    grants_json TEXT NOT NULL DEFAULT '["read"]',
    report_json TEXT NOT NULL DEFAULT '{}',
    reviewer TEXT,
    started_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_rc_recoveries_project ON rc_recoveries(project_id, recovery_epoch DESC)`,
  `CREATE TABLE IF NOT EXISTS rc_audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at_ms INTEGER NOT NULL,
    project_id TEXT,
    recovery_id TEXT,
    kind TEXT NOT NULL,
    actor TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}'
  )`,
  // ---- 库外事实：外部动作日志 + 幂等键。不随项目快照回滚 ----
  `CREATE TABLE IF NOT EXISTS rc_external_ops (
    operation_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    request_json TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL,
    business_result_json TEXT,
    created_epoch INTEGER NOT NULL DEFAULT 0,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL,
    resolved_by TEXT,
    unresolved_reason TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_rc_external_ops_project ON rc_external_ops(project_id, state)`,
  `CREATE TABLE IF NOT EXISTS rc_external_attempts (
    attempt_id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    recovery_epoch INTEGER NOT NULL,
    owner_instance TEXT,
    owner_epoch INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL,
    result_json TEXT,
    error_code TEXT,
    started_ms INTEGER NOT NULL,
    ended_ms INTEGER,
    UNIQUE (operation_id, attempt_no)
  )`,
  `CREATE TABLE IF NOT EXISTS rc_stale_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at_ms INTEGER NOT NULL,
    operation_id TEXT,
    attempt_id TEXT,
    recovery_epoch INTEGER,
    reason TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}'
  )`,
  // ---- 日常对账可观察性：每源最近成功 / 最近尝试 / 错误，失败绝不折算成 0 异常 ----
  `CREATE TABLE IF NOT EXISTS rc_reconcile_sources (
    source_id TEXT PRIMARY KEY,
    project_id TEXT,
    last_attempt_ms INTEGER,
    last_success_ms INTEGER,
    last_error TEXT,
    last_error_code TEXT,
    last_counts_json TEXT,
    last_counts_ms INTEGER
  )`,
])

function readVersion(rawDb, table) {
  try {
    const row = rawDb.prepare('SELECT MAX(version) AS v FROM ' + table).get()
    return row && row.v !== null && row.v !== undefined ? Number(row.v) : 0
  } catch { return 0 }
}

function applySteps(rawDb, table, steps, target, metaTable) {
  rawDb.exec('CREATE TABLE IF NOT EXISTS ' + table + ' (version INTEGER PRIMARY KEY, applied_ms INTEGER NOT NULL)')
  const current = readVersion(rawDb, table)
  if (current > target) {
    const error = new Error('ledger schema v' + current + ' is newer than supported v' + target + '; refusing to write')
    error.code = 'SCHEMA_TOO_NEW'
    error.ledgerVersion = current
    error.supportedVersion = target
    error.details = { ledgerVersion: current, supportedVersion: target, table }
    throw error
  }
  for (let version = current + 1; version <= target; version += 1) {
    const step = steps[version]
    if (typeof step !== 'function') throw new Error('missing ledger migration step v' + version)
    // 每一步一个 IMMEDIATE 事务：中断时该步整体回滚，重跑从头做且幂等。
    rawDb.exec('BEGIN IMMEDIATE')
    try {
      step(rawDb)
      rawDb.prepare('INSERT OR IGNORE INTO ' + table + '(version, applied_ms) VALUES (?, ?)').run(version, Date.now())
      rawDb.exec('COMMIT')
    } catch (error) {
      try { rawDb.exec('ROLLBACK') } catch { /* keep original error */ }
      throw error
    }
  }
  if (metaTable) {
    rawDb.prepare('INSERT INTO ' + metaTable + '(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('schema.version', String(target))
  }
  return target
}

/** 容量账本迁移（幂等；可重复调用）。 */
export function migrateCapacityLedger(rawDb) {
  const steps = { 1: (db) => { for (const sql of CAPACITY_DDL) db.exec(sql) } }
  return applySteps(rawDb, 'cap_schema_migrations', steps, CAPACITY_LEDGER_VERSION, 'cap_meta')
}

/** 恢复控制账本迁移（幂等；可重复调用）。 */
export function migrateRecoveryLedger(rawDb) {
  const steps = { 1: (db) => { for (const sql of RECOVERY_DDL) db.exec(sql) } }
  return applySteps(rawDb, 'rc_schema_migrations', steps, RECOVERY_LEDGER_VERSION, 'rc_meta')
}

/** 打开（并在需要时迁移）一本共享账本。rawDb 可注入，便于测试故障。 */
export function openLedger(file, kind, options = {}) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const raw = options.rawDb || new DatabaseSync(file)
  raw.exec('PRAGMA busy_timeout = 5000')
  raw.exec('PRAGMA journal_mode = WAL')
  raw.exec('PRAGMA synchronous = NORMAL')
  const version = kind === 'capacity' ? migrateCapacityLedger(raw) : migrateRecoveryLedger(raw)
  return { raw, file, kind, version }
}

export function ledgerSchemaReport(rawDb, kind) {
  const table = kind === 'capacity' ? 'cap_schema_migrations' : 'rc_schema_migrations'
  const supported = kind === 'capacity' ? CAPACITY_LEDGER_VERSION : RECOVERY_LEDGER_VERSION
  const current = readVersion(rawDb, table)
  return { kind, current, supported, ok: current === supported, canWrite: current === supported, reason: current > supported ? 'schema_too_new' : current < supported ? 'schema_too_old' : undefined }
}
