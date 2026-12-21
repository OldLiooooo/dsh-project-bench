// SQLite schema for the project runtime (single writer). One workspace = one project = one DB.
// All DDL is idempotent; migrations are linear and recorded in schema_migrations.
//
// 版本历史：
//   v2  W1：append-only 触发器 + 唯一事实约束 + 状态枚举
//   v3  decisions.answer（人到底选了哪个选项）
//   v4  失败状态 / 租约栅栏 / 切片作用域 / 导出 outbox / 身份（见 §V4）
//   v5  Verified Done：slices 增 verified 状态与验收人 / 证据增 verified_at；触发器防「未验证冒充已完成」
//   v6  租约通道化（平台缺陷 #18）：leases 主键 slice_id -> (slice_id, channel)
//   v7  会话存活心跳（平台缺陷 P0-2 / P2-10）：sessions.last_seen_at
//   v8  判据采信与交付唯一性（#12 / A1 / A4 / A6）：evidence.exit_code + merge_sha、
//       slice_signatures（verified 后仍可追加签字）、deliveries（每切片一条 open 交付链）
//   v10 Bot 记忆（ADR-0009 §9.2）：bot_memory_entries / versions / proposals /
//       bot_session_memory / bot_memory_fts（SQLite 为权威，按项目隔离）
//   v11 工程控制（ADR-0009 §4/§5/§7/§8/§10）：delivery_units / work_items / assignments /
//       control_runs / workspace_bindings / control_decisions / reconcile_anomalies
//   v12 治理补齐（ADR-0009 评审修订）：事件幂等/因果字段；记忆状态元数据（confidence/reviewed_*）；
//       提案并发字段（base_version/conflict_status/superseded_by/accepted_version）；快照版本字段（renderer/policy）
//   v13 高敏提案类别（ADR-0009 v2 §9.2）：bot_memory_proposals.category（高敏类别仅人可接受）
//   v14 ProjectGoal 持久表（ADR-0009 §5/§7）：project_goals（目标进度分母与四轴聚合）
//   v15 Bot 频道/群聊/日程（ADR-0010）：bot_channels / bot_channel_members / bot_messages / bot_schedules / bot_schedule_runs
//   v16 ADR-0010 §8：bot_wake_pending（Bot 回复回流）、bot_channel_reads（已读游标）、线程查询索引
//   v17 可靠性整改：bot_wake_pending 串行队列状态（state/delivered_at/error）+ bot_outbox 事务发件箱
//   v18 Bot 统一架构：project_bots / project_appointments / bot_main_bindings / bot_dispatch_requests
import { BOT_MEMORY_DDL, ENGINEERING_DDL, BOT_CHAT_DDL, BOT_UNIFICATION_DDL } from '../storage/schema.js'

export const SCHEMA_VERSION = 19

const STATEMENTS = [
  "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS project_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, root TEXT NOT NULL, stage_template_json TEXT NOT NULL DEFAULT '[]', config_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS stages (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', gate TEXT, started_at TEXT, ended_at TEXT, position INTEGER NOT NULL DEFAULT 0, UNIQUE(project_id, key))",
  "CREATE TABLE IF NOT EXISTS slices (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'workitem', key TEXT NOT NULL, title TEXT NOT NULL, parent_id TEXT, status TEXT NOT NULL DEFAULT 'open', owner_role TEXT, owner_session TEXT, current_handoff TEXT, acceptance_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, key))",
  "CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slice_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', assignee_session TEXT, acceptance_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS ix_tasks_slice ON tasks(project_id, slice_id, status)",
  "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, role TEXT, slice_id TEXT, dsh_session_id TEXT, parent_session_id TEXT, provider TEXT, model TEXT, reasoning_effort TEXT, status TEXT NOT NULL DEFAULT 'active', started_at TEXT NOT NULL, ended_at TEXT, handoff_id TEXT, context_json TEXT NOT NULL DEFAULT '{}', run_key TEXT, UNIQUE(project_id, dsh_session_id))",
  "CREATE INDEX IF NOT EXISTS ix_sessions_kind ON sessions(project_id, kind, status)",
  "CREATE INDEX IF NOT EXISTS ix_sessions_slice ON sessions(project_id, slice_id, status)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_active_name ON sessions(project_id, name) WHERE status = 'active'",
  "CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slice_id TEXT, type TEXT NOT NULL, logical_key TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', current_version INTEGER NOT NULL DEFAULT 0, owner_session TEXT, stage TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, logical_key))",
  "CREATE INDEX IF NOT EXISTS ix_documents_slice ON documents(project_id, slice_id, status)",
  "CREATE TABLE IF NOT EXISTS doc_versions (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL, author_session TEXT, event_id TEXT, frozen INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, UNIQUE(document_id, version))",
  "CREATE TABLE IF NOT EXISTS doc_sections (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, version INTEGER NOT NULL, ordinal INTEGER NOT NULL, heading TEXT NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL, UNIQUE(document_id, version, ordinal))",
  "CREATE INDEX IF NOT EXISTS ix_doc_sections_doc ON doc_sections(document_id, version, ordinal)",
  "CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(document_id UNINDEXED, version UNINDEXED, heading, content, tokenize = 'trigram')",
  "CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slice_id TEXT, kind TEXT NOT NULL DEFAULT 'decision', title TEXT NOT NULL, question TEXT NOT NULL, options_json TEXT NOT NULL DEFAULT '[]', recommended TEXT, consequences TEXT, status TEXT NOT NULL DEFAULT 'pending', irreversible INTEGER NOT NULL DEFAULT 0, deadline TEXT, decided_by TEXT, rationale TEXT, stage TEXT, gate TEXT, created_by TEXT, created_at TEXT NOT NULL, decided_at TEXT)",
  "CREATE INDEX IF NOT EXISTS ix_decisions_status ON decisions(project_id, status, created_at DESC)",
  "CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, stage TEXT, gate TEXT, decision_id TEXT, status TEXT NOT NULL DEFAULT 'pending', evidence_ids_json TEXT NOT NULL DEFAULT '[]', snapshot_json TEXT NOT NULL DEFAULT '{}', approved_by TEXT, approved_at TEXT)",
  "CREATE INDEX IF NOT EXISTS ix_approvals_gate ON approvals(project_id, gate, status)",
  "CREATE TABLE IF NOT EXISTS evidence (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slice_id TEXT, task_id TEXT, kind TEXT NOT NULL, uri TEXT, content_hash TEXT, command TEXT, result_summary TEXT NOT NULL DEFAULT '', created_by TEXT, verified_by TEXT, created_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS ix_evidence_slice ON evidence(project_id, slice_id, created_at DESC)",
  "CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slice_id TEXT, kind TEXT NOT NULL, path TEXT NOT NULL, content_hash TEXT, bytes INTEGER, metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS ix_artifacts_slice ON artifacts(project_id, slice_id, created_at DESC)",
  "CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, actor_session TEXT, role TEXT, slice_id TEXT, subject_type TEXT, subject_id TEXT, payload_json TEXT NOT NULL DEFAULT '{}', schema_version INTEGER NOT NULL DEFAULT 1, idempotency_key TEXT, causation_id TEXT, correlation_id TEXT, UNIQUE(project_id, seq))",
  "CREATE INDEX IF NOT EXISTS ix_events_seq ON events(project_id, seq DESC)",
  "CREATE INDEX IF NOT EXISTS ix_events_kind ON events(project_id, kind, at DESC)",
  "CREATE INDEX IF NOT EXISTS ix_events_subject ON events(project_id, subject_type, subject_id, seq DESC)",
  "CREATE TABLE IF NOT EXISTS links (src_type TEXT NOT NULL, src_id TEXT NOT NULL, dst_type TEXT NOT NULL, dst_id TEXT NOT NULL, rel TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(src_type, src_id, dst_type, dst_id, rel))",
  // v6：租约按 (切片, 写通道) 独占。主键不再是 slice_id —— 一个切片可以同时有实现(code)与
  // 发布(release)两把锁，但同一通道内仍然只有一个写者（见 host/leases.js 的缺陷 #18 说明）。
  "CREATE TABLE IF NOT EXISTS leases (slice_id TEXT NOT NULL, project_id TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'code', session_id TEXT NOT NULL, expires_at TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(slice_id, channel))",
  "CREATE TABLE IF NOT EXISTS exports (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, content_hash TEXT, version INTEGER, exported_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ok')",
  "CREATE INDEX IF NOT EXISTS ix_exports_project ON exports(project_id, exported_at DESC)",
  "CREATE TABLE IF NOT EXISTS imports (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, source_path TEXT NOT NULL, content_hash TEXT NOT NULL, document_id TEXT, version INTEGER, kind TEXT NOT NULL DEFAULT 'inbox', imported_by TEXT, imported_at TEXT NOT NULL)",
  // ---- v4 新表（建表即幂等；迁移只补列/回填，不改这些 CREATE） ----
  // 切片写作用域：领域声明 + 路径模式；收工时用真实 git diff 校验（见 host/scope.js）。
  "CREATE TABLE IF NOT EXISTS slice_scopes (slice_id TEXT NOT NULL, project_id TEXT NOT NULL, path_pattern TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'glob', added_by TEXT, created_at TEXT NOT NULL, PRIMARY KEY(slice_id, path_pattern))",
  // 导出 outbox：文件系统与 DB 不在同一事务里，所以「要写哪些文件」先落盘成意图，
  // 写完再回填各自 hash/状态。崩溃后由 replayPendingExports 补偿（见 host/export.js）。
  "CREATE TABLE IF NOT EXISTS export_outbox (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, batch_id TEXT NOT NULL, doc_id TEXT, version INTEGER, kind TEXT NOT NULL DEFAULT 'document', path TEXT NOT NULL, content_hash TEXT, desired_hash TEXT, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, settled_at TEXT)",
  "CREATE INDEX IF NOT EXISTS ix_outbox_batch ON export_outbox(project_id, batch_id, status)",
  // 人身份：单机单用户时只有一个 'local' 行；共享实例按登录主体逐行（见 host/identity.js）。
  "CREATE TABLE IF NOT EXISTS identities (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, subject TEXT NOT NULL, display_name TEXT, kind TEXT NOT NULL DEFAULT 'human', source TEXT NOT NULL DEFAULT 'local', created_at TEXT NOT NULL, UNIQUE(project_id, subject))",
  // 审批签名的结构化身份（approvals.approved_by 保持字符串向后兼容）。
  "CREATE TABLE IF NOT EXISTS approval_signers (approval_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, identity_id TEXT, subject TEXT NOT NULL, display_name TEXT, source TEXT NOT NULL DEFAULT 'local', client_hint TEXT, signed_at TEXT NOT NULL)",
  // v8：验收签字。slices.verified_by 只有一个字段，verified 又是终态 —— 复验/复审的结论无处可放
  // （平台缺陷 #12）。签字是 append-only 的事实流，第一行是 slice_verify，之后可以是复验/复审。
  "CREATE TABLE IF NOT EXISTS slice_signatures (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slice_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'verify', subject TEXT NOT NULL, verdict TEXT, summary TEXT, evidence_id TEXT, session_id TEXT, signed_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS ix_signatures_slice ON slice_signatures(project_id, slice_id, signed_at)",
  // v8：交付尝试。一个��切片同时只能有一条 open 链（A4）。插件只存引用，不接管 git（R2）。
  "CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slice_id TEXT NOT NULL, branch TEXT, pr_ref TEXT, head_sha TEXT, merge_sha TEXT, state TEXT NOT NULL DEFAULT 'open', opened_by TEXT, opened_at TEXT NOT NULL, merged_at TEXT, last_error TEXT)",
  "CREATE INDEX IF NOT EXISTS ix_deliveries_slice ON deliveries(project_id, slice_id, state)",
  // v9：判据执行（ADR-0006 D1）。一条 run 一行：argv / head / 退出码 / 耗时 / 输出 hash 都在这里，
  // evidence 是它的读数投影（uri = criteria/<runId>）；run 有生命周期（running -> ok/failed/timeout/error），
  // evidence 是一次性事实；混在一张表里会让「跑到一半」没有载体。
  "CREATE TABLE IF NOT EXISTS criteria_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, criteria_name TEXT NOT NULL, argv_json TEXT NOT NULL, cwd TEXT, head_sha TEXT, exit_code INTEGER, duration_ms INTEGER, output_hash TEXT, output_tail TEXT, state TEXT NOT NULL DEFAULT 'running', evidence_id TEXT, session_id TEXT, slice_id TEXT, task_id TEXT, started_at TEXT NOT NULL, ended_at TEXT)",
  "CREATE INDEX IF NOT EXISTS ix_criteria_runs_project ON criteria_runs(project_id, started_at DESC)",
  // ---- v10：Bot 记忆（ADR-0009 §9.2），DDL 定义于 storage/schema.js ----
  ...BOT_MEMORY_DDL,
  // ---- v11：工程控制（ADR-0009 §4/§5/§7/§8/§10），DDL 定义于 storage/schema.js ----
  ...ENGINEERING_DDL,
  // ---- v15：Bot 频道 / 群聊 / 日程（ADR-0010），DDL 定义于 storage/schema.js ----
  ...BOT_CHAT_DDL,
  // ---- v18：Bot 统一架构（成员/任职/绑定/派单意图），DDL 定义于 storage/schema.js ----
  ...BOT_UNIFICATION_DDL
]

export const DDL = STATEMENTS.join(';\n') + ';'

export function migrate(db, at = new Date().toISOString()) {
  db.exec(DDL)
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()
  const current = row && row.v !== null && row.v !== undefined ? Number(row.v) : 0
  if (current < 2) {
    // v1 -> v2：先去重再加约束。幂等：重复执行时去重删 0 行、DDL 全部 IF NOT EXISTS。
    migrateV2(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(2, at)
  }
  if (current < 3) {
    // v2 -> v3：补 decisions.answer —— 「人到底选了哪个选项」。
    // 设计文档 §7.2 的决策卡是「[批准 A] [选 B]」，但 v1/v2 的表里只有 approved/rejected，
    // 选项是纯展示，裁决结果根本记不下来选的是哪一条。这一列补上这个语义。
    migrateV3(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(3, at)
  }
  if (current < 4) {
    // v3 -> v4：失败原因 / 租约栅栏 / 切片作用域 / 导出 outbox / 身份。
    migrateV4(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(4, at)
  }
  if (current < 5) {
    // v4 -> v5：Verified Done。设计 §6.2 定「唯一进度口径 = 已验证完成」，但 v4 的 slices 状态枚举里
    // 根本没有 verified —— 进度、验证吞吐、一次验收通过率全都算不出来（没有分母）。
    migrateV5(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(5, at)
  }
  if (current < 6) {
    // v5 -> v6：租约通道化（缺陷 #18）。必须重建表：SQLite 不能改主键。
    migrateV6(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(6, at)
  }
  if (current < 7) {
    // v6 -> v7：会话存活心跳（平台缺陷 P0-2 / P2-10）。
    //
    // 为什么必须有一列而不是只靠「DB 里 status='active'」：2026-12-05 夜，PM 对
    // 「看起来在跑」的会话重复派单 6 次（!195×4、!196×2、!225×2），每次都是发给
    // 一个已经死了、但 DB 行还是 active 的会话。平台的 list_agents 只给回合级
    // running/inactive，不暴露 pid 也不暴露心跳，所以存活判据只能由工作台自己攒。
    //
    // last_seen_at 由 agent/pre-step（每一步都会过）更新，粒度是「回合」而不是秒级：
    // 会话只要还在干活就一定会持续刷新它；反过来，超过阈值没刷新 = 要么死了、
    // 要么卡在等输入 —— 两种都该让 PM 看见，而不是让 PM 靠猜。
    migrateV7(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(7, at)
  }
  if (current < 8) {
    // v7 -> v8：判据采信（A1）与交付唯一性（A4/A6）。
    migrateV8(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(8, at)
  }
  if (current < 9) {
    // v8 -> v9：判据执行（ADR-0006 D1）：evidence.source / head_sha + criteria_runs。
    migrateV9(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(9, at)
  }
  if (current < 10) {
    // v9 -> v10：Bot 记忆表（ADR-0009 §9.2）。DDL 全部幂等，已在 STATEMENTS 中执行；
    // 这里只登记迁移版本，纯新增表无存量数据需要回填。
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(10, at)
  }
  if (current < 11) {
    // v10 -> v11：工程控制表（ADR-0009 §4/§5/§7/§8/§10）。DDL 幂等，已在 STATEMENTS 执行；
    // 纯新增表，无存量回填。
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(11, at)
  }
  if (current < 12) {
    // v11 -> v12：评审修订补齐（ADR-0009 v2）：
    //   1) events 幂等/因果字段（外部事实去重、可重放）；
    //   2) 记忆状态元数据（confidence/reviewed_*/status_reason）；
    //   3) 提案并发字段（base_version/expected_version/conflict_status/superseded_by/accepted_version）；
    //   4) 快照渲染版本字段（renderer_version/prompt_contract_version/policy_version/budget_config_hash）。
    // 全部 ALTER，幂等；新库在建表 DDL 里已含这些列。
    migrateV12(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(12, at)
  }
  if (current < 13) {
    // v12 -> v13：提案类别（高敏类别仅人可接受，ADR-0009 v2 §9.2）。
    migrateV13(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(13, at)
  }
  if (current < 14) {
    // v13 -> v14：ProjectGoal 持久表（ADR-0009 §5/§7）。DDL 幂等，已在 STATEMENTS 中执行。
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(14, at)
  }
  if (current < 15) {
    // v14 -> v15：Bot 频道/群聊/日程表（ADR-0010）。DDL 幂等，已在 STATEMENTS 中执行。
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(15, at)
  }
  if (current < 16) {
    // v15 -> v16：Bot 回复回流待处理队列 + 频道已读游标 + 线程索引（ADR-0010 §8）。DDL 幂等。
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(16, at)
  }
  if (current < 17) {
    // v16 -> v17：wake_pending 串行状态列 + bot_outbox 事务发件箱（可靠性整改）。
    migrateV17(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(17, at)
  }
  if (current < 18) {
    // v17 -> v18：Bot 统一架构的成员、任职、主会话绑定与派单意图表（DDL 已在上方幂等执行）；
    // 任务会话加 run_key：统一派单的执行会话可并行，旧路径 run_key=NULL 仍受原唯一约束保护。
    migrateV18(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(18, at)
  }
  if (current < 19) {
    // v18 -> v19：可靠性迭代 I5/I6——统一派单意图增加宿主确认证据列与工作项未决预占唯一索引。
    migrateV19(db)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(19, at)
  }
  if (current < SCHEMA_VERSION) {
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(SCHEMA_VERSION, at)
  }
  // 防线「每次打开都补齐」而不是「只在新库建一次」：
  // v4 之前 GUARD_TRIGGERS 只在 current<2 时执行，于是 v3 库永远拿不到后来新增的触发器。
  // 全部语句都是 IF NOT EXISTS，重复执行无副作用；放在迁移之后，保证引用的列已存在。
  ensureGuards(db)
  return SCHEMA_VERSION
}

/** v17 -> v18：追加 sessions.run_key，并把旧路径的「同切片同角色唯一」索引限定到 run_key IS NULL。 */
export function migrateV18(db) {
  const cols = db.prepare('PRAGMA table_info(sessions)').all().map((row) => String(row.name))
  if (!cols.includes('run_key')) db.exec('ALTER TABLE sessions ADD COLUMN run_key TEXT')
  db.exec('DROP INDEX IF EXISTS ux_sessions_active_role')
  db.exec("CREATE UNIQUE INDEX ux_sessions_active_role ON sessions(project_id, slice_id, role) WHERE status = 'active' AND kind = 'task' AND run_key IS NULL")
  db.exec('CREATE INDEX IF NOT EXISTS ix_sessions_run_key ON sessions(project_id, run_key)')
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_active_run_key ON sessions(project_id, run_key) WHERE status = 'active' AND run_key IS NOT NULL")
}

/** v18 -> v19：统一派单请求增加宿主确认时间/会话行证据与未决工作项唯一预占索引（幂等）。 */
export function migrateV19(db) {
  const cols = db.prepare('PRAGMA table_info(bot_dispatch_requests)').all().map((row) => String(row.name))
  if (!cols.includes('host_confirmed_at')) db.exec('ALTER TABLE bot_dispatch_requests ADD COLUMN host_confirmed_at TEXT')
  if (!cols.includes('host_session_row_id')) db.exec('ALTER TABLE bot_dispatch_requests ADD COLUMN host_session_row_id TEXT')
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ux_bot_dispatch_requests_inflight_item ON bot_dispatch_requests(project_id, work_item_id) WHERE status IN ('pending_host','starting_host','host_confirmed','unknown')")
  db.exec('CREATE INDEX IF NOT EXISTS ix_bot_dispatch_requests_bot_status ON bot_dispatch_requests(project_id, chosen_bot_id, status)')
}

/**
 * 幂等补齐 v2+v4 的全部防线（触发器 + 唯一索引）。
 * 必须在列迁移之后调用：v4 触发器引用 lease/approval 的 epoch 列。
 * @returns {{triggers:number, indexes:number}}
 */
export function ensureGuards(db) {
  let triggers = 0
  let indexes = 0
  for (const statement of GUARD_INDEXES) { db.exec(statement); indexes += 1 }
  for (const statement of GUARD_TRIGGERS) { db.exec(statement); triggers += 1 }
  for (const statement of STATUS_GUARD_TRIGGERS) { db.exec(statement); triggers += 1 }
  return { triggers, indexes }
}

/**
 * v4 迁移：把「失败状态、栅栏、作用域、补偿、身份」这五件事需要的列补上。
 *
 * 为什么每一条都要有列而不是只写进 payload：
 *   - sessions.failure_*  —— 会话失败不记原因时，重启对账只能标 interrupted，人无法知道为什么；
 *                           「失败」必须是一个可查询的状态，而不是时间线里的一句自由文本。
 *   - sessions.attempt     —— 同一 (切片,角色) 的多次派活要能区分「第几次」，
 *                           否则重试与对账会把新旧两次混成一次。
 *   - leases.epoch         —— 租约抢占后旧持有者的写入必须被挡（见 host/leases.js 的 fence）。
 *   - approvals.epoch/…    —— 审批是对「某一版快照」的签名；快照换了一次就必须换 epoch。
 *   - exports.status/error —— 导出的部分失败要能被看见并补偿，而不是静默丢文件。
 *
 * 幂等：全部按列存在性跳过，重复执行不报错、不改数据。
 * @returns {{addedColumns:string[], backfilled:{sessionsEpoch:number, leasesEpoch:number}}}
 */
export function migrateV4(db) {
  const summary = { addedColumns: [], backfilled: { sessionsEpoch: 0, leasesEpoch: 0 } }
  const addColumn = (table, column, ddl) => {
    const columns = db.prepare('PRAGMA table_info(' + table + ')').all().map((row) => String(row.name))
    if (columns.includes(column)) return false
    db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl)
    summary.addedColumns.push(table + '.' + column)
    return true
  }
  // 会话：失败原因与派活次数
  addColumn('sessions', 'failure_code', 'failure_code TEXT')
  addColumn('sessions', 'failure_detail', 'failure_detail TEXT')
  addColumn('sessions', 'failure_at', 'failure_at TEXT')
  addColumn('sessions', 'attempt', 'attempt INTEGER NOT NULL DEFAULT 1')
  // 租约：栅栏令牌（每次抢占 +1，旧令牌的写一律拒绝）
  const leasesEpochAdded = addColumn('leases', 'epoch', 'epoch INTEGER NOT NULL DEFAULT 1')
  // 审批：快照代次 + 驳回/过期原因（重提时旧审批要能说明为什么不再有效）
  addColumn('approvals', 'epoch', 'epoch INTEGER NOT NULL DEFAULT 1')
  addColumn('approvals', 'superseded_reason', 'superseded_reason TEXT')
  addColumn('approvals', 'superseded_by', 'superseded_by TEXT')
  // 导出：状态与错误（ok / pending / failed），既有行一律视为 ok
  addColumn('exports', 'error', 'error TEXT')
  addColumn('exports', 'batch_id', 'batch_id TEXT')
  // 切片：写作用域是否已声明（未声明 = 只能靠显式模式，不能默默放行）
  addColumn('slices', 'scope_declared', 'scope_declared INTEGER NOT NULL DEFAULT 0')
  if (leasesEpochAdded) {
    const row = db.prepare('SELECT COUNT(*) AS n FROM leases').get()
    summary.backfilled.leasesEpoch = Number(row && row.n ? row.n : 0)
  }
  return summary
}

/**
 * 迁移后自检（P0）：确认「本该立起来的结构」真的立起来了。
 *
 * 为什么需要它：迁移函数是幂等的、每一步都 try 不了全局（SQLite DDL 不支持事务回滚 DDL 的部分场景），
 * 所以「迁移跑完没报错」不等于「结构对」。真出问题时最糟的表现是**静默半迁移**：
 * 库能打开、能读写，但某个触发器没建上 —— 于是一条本该被拒的非法写会悄悄成功。
 *
 * 检查项（都便宜，都是结构级事实）：
 *   ① schema_migrations 的 MAX(version) == SCHEMA_VERSION
 *   ② 13 个触发器全在（缺一个 = 一条不变量失守）
 *   ③ v4/v5 的关键列存在（列缺失会让读侧静默 undefined，最难查）
 *
 * @returns {{ok:boolean, issues:string[], version:number, triggers:number, columns:number}}
 */
export function verifyMigration(db) {
  const issues = []
  let version = 0
  try {
    const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()
    version = row && row.v !== null && row.v !== undefined ? Number(row.v) : 0
  } catch (error) { issues.push('读不到 schema_migrations：' + String(error.message || error)) }
  if (version !== SCHEMA_VERSION) issues.push('版本应到 v' + SCHEMA_VERSION + '，实际 v' + version)

  let triggers = 0
  try {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map((row) => String(row.name))
    triggers = names.length
    const expected = GUARD_TRIGGERS.map((sql) => {
      const match = /CREATE TRIGGER IF NOT EXISTS (\w+)/.exec(sql)
      return match ? match[1] : null
    }).filter(Boolean)
    for (const name of expected) {
      if (!names.includes(name)) issues.push('缺触发器 ' + name)
    }
  } catch (error) { issues.push('读不到触发器：' + String(error.message || error)) }

  const REQUIRED_COLUMNS = {
    sessions: ['failure_code', 'failure_detail', 'failure_at', 'attempt'],
    leases: ['epoch', 'channel'],
    approvals: ['epoch'],
    exports: ['error', 'batch_id'],
    slices: ['scope_declared', 'verified_by', 'verified_at', 'verified_session'],
    evidence: ['verified_at'],
    decisions: ['default_option'],
  }
  let columns = 0
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    try {
      const names = db.prepare('PRAGMA table_info(' + table + ')').all().map((row) => String(row.name))
      columns += names.length
      for (const column of required) {
        if (!names.includes(column)) issues.push('缺列 ' + table + '.' + column)
      }
    } catch (error) { issues.push('读不到 ' + table + ' 的列：' + String(error.message || error)) }
  }
  // v10/v11：Bot 记忆表与工程控制表必须存在（ADR-0009 §9.2 / §4/§5）。
  for (const statement of [...BOT_MEMORY_DDL, ...ENGINEERING_DDL]) {
    const match = /CREATE (?:VIRTUAL )?TABLE IF NOT EXISTS (\w+)/.exec(statement)
    const name = match && match[1]
    if (!name) continue
    try {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)
      if (!row) issues.push('缺表 ' + name)
    } catch (error) { issues.push('读不到表 ' + name + '：' + String(error.message || error)) }
  }
  return { ok: issues.length === 0, issues, version, triggers, columns }
}

/**
 * v5 迁移：Verified Done —— 把「已验证完成」变成数据模型里的一等状态。
 *
 * 为什么必须有这一步：设计 §6.2 定「唯一进度口径 = 已验证完成」，但 v4 的 slices 状态枚举是
 * open/in_progress/review/blocked/done/archived/cut，**没有 verified**。于是：
 *   - 进度百分比没有分子（done ≠ verified）；
 *   - evidence.verified_by 列存在却从没被写入，「谁验收的」不可追溯；
 *   - 「建造者不验收」只靠角色卡里一句提示词 —— 而提示词不算约束（设计逻辑 §8 第 1 条）。
 *
 * 语义约定（不做静默映射）：
 *   - 存量 done 行**保持 done**，不自动升级成 verified。done = 交付方自认完成；verified = 独立验收通过。
 *     自动升级等于伪造验收记录，而 events 是 append-only、事后无法纠正。
 *   - verified 是终态：guard_verified_slice_terminal 禁止 verified 回退（返工走新切片或 archived）。
 *
 * 幂等：全部按列存在性跳过。
 * @returns {{addedColumns:string[], backfilled:{verified:number}}}
 */
export function migrateV5(db) {
  const summary = { addedColumns: [], backfilled: { verified: 0 } }
  const columnsOf = (table) => db.prepare('PRAGMA table_info(' + table + ')').all().map((row) => String(row.name))
  const addColumn = (table, column, ddl) => {
    if (columnsOf(table).includes(column)) return false
    db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl)
    summary.addedColumns.push(table + '.' + column)
    return true
  }
  // 切片：谁在什么时候、从哪个会话验收的。
  addColumn('slices', 'verified_by', 'verified_by TEXT')
  addColumn('slices', 'verified_at', 'verified_at TEXT')
  addColumn('slices', 'verified_session', 'verified_session TEXT')
  // 证据：验收人（v4 只有列、没有写入点，见 BACKLOG B5）。
  addColumn('evidence', 'verified_at', 'verified_at TEXT')
  // 决策：超时后默认采用的选项（设计 §6.3；deadline 列 v1 就有，但一直没有写入入口与消费方）。
  addColumn('decisions', 'default_option', 'default_option TEXT')
  // 周期（设计 §5.4）：period 元数据此前从未被写入，route 图/燃起图没有分母。
  // 这里只补「能存」；推进周期是显式动作（period_roll），不做日历自动滚动 —— 自动滚动会让
  // 「这一周期做了什么」变成不可复核的推测。
  // 存量统计（只报告，不改数据）。
  const row = db.prepare("SELECT COUNT(*) AS n FROM slices WHERE status = 'verified'").get()
  summary.backfilled.verified = Number(row && row.n ? row.n : 0)
  return summary
}

/**
 * v5 -> v6 迁移：租约通道化（平台缺陷 #18）。
 *
 * 为什么必须重建表而不是 ALTER：旧表的主键就是 slice_id，一个切片全局只能有一行租约。
 * 想允许「同切片、不同通道各一把锁」，主键必须是 (slice_id, channel) —— SQLite 不支持改主键，
 * 只能「建新表 → 拷数据 → 换名」。
 *
 * 数据迁移语义：
 *   - 存量租约全部归到 'code' 通道（旧实现没有通道概念，且它保护的就是「写代码」那一域）；
 *   - epoch 原样保留（栅栏令牌只增不减，回退会让已失效的写重新合法）；
 *   - 迁移在事务内完成，失败则整体回滚，不会留下「新表建好、旧表还在」的半迁移。
 *
 * 幂等：已经迁移过的库（有 channel 列且主键正确）直接跳过。
 * @returns {{rebuilt:boolean, migrated:number}}
 */
export function migrateV6(db) {
  const columns = db.prepare('PRAGMA table_info(leases)').all().map((row) => String(row.name))
  // 已经通道化（channel 列存在且是复合主键）就跳过：PRAGMA 的 pk 序号 >0 表示主键成员。
  const pkColumns = db.prepare('PRAGMA table_info(leases)').all().filter((row) => Number(row.pk) > 0).map((row) => String(row.name))
  const alreadyChannelled = columns.includes('channel') && pkColumns.includes('channel') && pkColumns.includes('slice_id')
  if (alreadyChannelled) return { rebuilt: false, migrated: 0 }
  let migrated = 0
  // 注意：migrate() 传进来的是原生连接（没有 ProjectDb 的 .tx 包装），
  // 所以这里必须自己显式开事务，失败时回滚，不能留下「新表建好、旧表还在」的半迁移。
  db.exec('BEGIN IMMEDIATE')
  try {
    // 旧表可能存在（老库），也可能不存在（新库刚由 DDL 建好，但 DDL 已是新结构）。
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='leases'").get()
    if (exists && columns.includes('channel')) {
      // 中间态：列加了但主键还是老的（理论上不会出现，防御性处理）。
      migrated = Number(db.prepare('SELECT COUNT(*) AS n FROM leases').get().n || 0)
    } else if (exists) {
      migrated = Number(db.prepare('SELECT COUNT(*) AS n FROM leases').get().n || 0)
    }
    db.exec('DROP TABLE IF EXISTS leases_v6')
    db.exec("CREATE TABLE leases_v6 (slice_id TEXT NOT NULL, project_id TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'code', session_id TEXT NOT NULL, expires_at TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(slice_id, channel))")
    if (exists && columns.includes('slice_id')) {
      const hasEpoch = columns.includes('epoch')
      db.exec('INSERT INTO leases_v6(slice_id, project_id, channel, session_id, expires_at, reason, created_at' + (hasEpoch ? ', epoch' : '') + ') '
        + 'SELECT slice_id, project_id, \'code\', session_id, expires_at, reason, created_at' + (hasEpoch ? ', epoch' : '') + ' FROM leases')
    }
    db.exec('DROP TABLE leases')
    db.exec('ALTER TABLE leases_v6 RENAME TO leases')
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch (rollbackError) { /* 事务可能已因错误自动回滚 */ }
    throw error
  }
  return { rebuilt: true, migrated: migrated }
}

/**
 * v7 迁移：sessions.last_seen_at（会话存活心跳）。
 *
 * 存量行为 NULL —— **不回填**。回填成「迁移那一刻」等于伪造一次心跳，会让所有历史
 * 会话在面板上同时显示「刚刚活跃」，正好把这一列要解决的问题变成它的反面。
 * 读侧必须把 NULL 当「从未观测到心跳」处理（见 store.sessionLiveness）。
 *
 * 幂等：列存在即跳过。
 * @returns {{added:boolean}}
 */
export function migrateV8(db) {
  const summary = { addedColumns: [], commandEvidenceSince: null }
  const columnsOf = (table) => db.prepare('PRAGMA table_info(' + table + ')').all().map((row) => String(row.name))
  const addColumn = (table, column, ddl) => {
    if (columnsOf(table).includes(column)) return false
    db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl)
    summary.addedColumns.push(table + '.' + column)
    return true
  }
  // A1：判据必须能回答「跑没跑、退出码几」。command 列 v1 就有（实测 3606/4163 条已有），
  // 缺的只是 exit_code —— 没有它，「绿灯」仍然只能靠叙述。
  addColumn('evidence', 'exit_code', 'exit_code INTEGER')
  // A6：合并后把 merge sha 写回证据，证据与交付物才真正绑在一起。
  addColumn('evidence', 'merge_sha', 'merge_sha TEXT')
  // 门禁新口径的生效时刻：只对「这条线之后」的证据硬性要求 exit_code=0，
  // 存量证据不追溯（否则所有历史门禁会永久变红，谁也批不过）。
  const key = 'gate/commandEvidenceSince'
  let existing = null
  try { existing = db.prepare('SELECT value FROM project_meta WHERE key = ?').get(key) } catch (error) { existing = null }
  if (!existing) {
    const at = new Date().toISOString()
    db.prepare('INSERT OR REPLACE INTO project_meta(key, value) VALUES (?, ?)').run(key, at)
    summary.commandEvidenceSince = at
  } else {
    summary.commandEvidenceSince = String(existing.value)
  }
  return summary
}

export function migrateV9(db) {
  const summary = { addedColumns: [] }
  const columns = db.prepare('PRAGMA table_info(evidence)').all().map((row) => String(row.name))
  const add = (name, ddl) => { if (columns.includes(name)) return; db.exec('ALTER TABLE evidence ADD COLUMN ' + ddl); summary.addedColumns.push('evidence.' + name) }
  add('source', 'source TEXT')
  add('head_sha', 'head_sha TEXT')
  return summary
}

/**
 * v12 迁移（ADR-0009 v2 评审修订）：给既有库补齐治理字段。
 * 全部按列存在性跳过，幂等；新库在建表 DDL 里已包含这些列。
 */
export function migrateV12(db) {
  const summary = { addedColumns: [] }
  const addColumn = (table, column, ddl) => {
    let columns
    try { columns = db.prepare('PRAGMA table_info(' + table + ')').all().map((row) => String(row.name)) } catch (error) { return false }
    if (columns.includes(column)) return false
    db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl)
    summary.addedColumns.push(table + '.' + column)
    return true
  }
  // 1) 事件：幂等键 + 因果/关联 + 事件版本
  addColumn('events', 'schema_version', 'schema_version INTEGER NOT NULL DEFAULT 1')
  addColumn('events', 'idempotency_key', 'idempotency_key TEXT')
  addColumn('events', 'causation_id', 'causation_id TEXT')
  addColumn('events', 'correlation_id', 'correlation_id TEXT')
  // 幂等唯一索引只能在列补齐之后建（存量库升级路径；新库同样由这里建）。
  try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_events_idempotency ON events(project_id, idempotency_key) WHERE idempotency_key IS NOT NULL') } catch (error) { /* 索引已存在或列缺失时跳过 */ }
  // 2) 记忆状态元数据（entries + versions）
  for (const table of ['bot_memory_entries', 'bot_memory_versions']) {
    addColumn(table, 'confidence', 'confidence REAL')
    addColumn(table, 'reviewed_by', 'reviewed_by TEXT')
    addColumn(table, 'reviewed_at', 'reviewed_at TEXT')
    addColumn(table, 'status_reason', 'status_reason TEXT')
  }
  // 3) 提案并发字段
  addColumn('bot_memory_proposals', 'base_version', 'base_version INTEGER')
  addColumn('bot_memory_proposals', 'expected_version', 'expected_version INTEGER')
  addColumn('bot_memory_proposals', 'conflict_status', "conflict_status TEXT NOT NULL DEFAULT 'none'")
  addColumn('bot_memory_proposals', 'superseded_by', 'superseded_by TEXT')
  addColumn('bot_memory_proposals', 'accepted_version', 'accepted_version INTEGER')
  // 4) 快照渲染版本字段
  addColumn('bot_session_memory', 'renderer_version', "renderer_version TEXT NOT NULL DEFAULT '1'")
  addColumn('bot_session_memory', 'prompt_contract_version', "prompt_contract_version TEXT NOT NULL DEFAULT '1'")
  addColumn('bot_session_memory', 'policy_version', "policy_version TEXT NOT NULL DEFAULT '1'")
  addColumn('bot_session_memory', 'budget_config_hash', 'budget_config_hash TEXT')
  return summary
}

/** v13 迁移：提案类别（高敏类别只能人接受）。幂等。 */
export function migrateV13(db) {
  const summary = { addedColumns: [] }
  try {
    const columns = db.prepare('PRAGMA table_info(bot_memory_proposals)').all().map((row) => String(row.name))
    if (!columns.includes('category')) {
      db.exec("ALTER TABLE bot_memory_proposals ADD COLUMN category TEXT NOT NULL DEFAULT 'experience'")
      summary.addedColumns.push('bot_memory_proposals.category')
    }
  } catch (error) { /* 表不存在时忽略 */ }
  return summary
}

/** v17 迁移：wake_pending 串行队列状态列（新库 DDL 已建全；旧库补列）。幂等。 */
export function migrateV17(db) {
  const summary = { addedColumns: [] }
  try {
    const columns = db.prepare('PRAGMA table_info(bot_wake_pending)').all().map((row) => String(row.name))
    if (columns.length === 0) return summary
    if (!columns.includes('state')) {
      db.exec("ALTER TABLE bot_wake_pending ADD COLUMN state TEXT NOT NULL DEFAULT 'queued'")
      summary.addedColumns.push('bot_wake_pending.state')
    }
    if (!columns.includes('delivered_at')) {
      db.exec('ALTER TABLE bot_wake_pending ADD COLUMN delivered_at TEXT')
      summary.addedColumns.push('bot_wake_pending.delivered_at')
    }
    if (!columns.includes('error')) {
      db.exec('ALTER TABLE bot_wake_pending ADD COLUMN error TEXT')
      summary.addedColumns.push('bot_wake_pending.error')
    }
  } catch { /* 表不存在时忽略 */ }
  return summary
}

export function migrateV7(db) {
  const columns = db.prepare('PRAGMA table_info(sessions)').all().map((row) => String(row.name))
  if (columns.includes('last_seen_at')) return { added: false }
  db.exec('ALTER TABLE sessions ADD COLUMN last_seen_at TEXT')
  return { added: true }
}

/**
 * v3 迁移：给 decisions 加 answer 列（幂等 —— 已存在则跳过）。
 * 值域与写入约定：
 *   - answer 存**选项的 value**（A/B/C/D 或自定义 value），不存整句，便于机器读；
 *   - 无选项的决策（例如门禁只问「批准/驳回」）answer 为 NULL；
 *   - 兼容旧库：老行 answer 为 NULL，读侧按「未记录选哪项」处理，不报错。
 * @returns {{added:boolean, column:boolean}}
 */
export function migrateV3(db) {
  const columns = db.prepare('PRAGMA table_info(decisions)').all().map((row) => String(row.name))
  if (columns.includes('answer')) return { added: false, column: true }
  db.exec('ALTER TABLE decisions ADD COLUMN answer TEXT')
  return { added: true, column: true }
}

// ---------------------------------------------------------------------------
// v2：数据库层防线（W1）
//
// 为什么要有这一层：应用层（store/docs/leases）已经有 6 条会真的拒绝的写前校验，
// 但它们是"参与者自愿走应用层"才生效。任务会话带 bash + fs write，绕过应用层直连
// SQLite 时，上面那些规则一条都拦不住（实测见 docs/research/governance-facts/
// plugin-constraint-audit.zh.md）。
//
// 这里只钉「单调不变量」——它们的否定式永远不会是合法写入：
//   1. events / doc_versions 追加后不可改（append-only、版本只增）；
//   2. events.seq 必须连续（时间线可重放的前提）；
//   3. decision 终态不可回退、approval 通过后不可改判；
//   4. artifacts / evidence 一个事实一行（同 project+kind+path / project+kind+uri）。
//
// 刻意不做：「pending → approved 只能由人触发」。SQLite 触发器只认数据，不认发起者，
// 加这样的规则挡不住伪造首次批准，却会给人虚假的安全感（见计划的 W1「不做」一节）。
// ---------------------------------------------------------------------------

export const IMMUTABLE_TABLES = ['events', 'doc_versions']

/** v2 追加的触发器：全部 BEFORE 级 RAISE(ABORT)，错误信息即拒绝码。 */
export const GUARD_TRIGGERS = [
  // events：append-only
  `CREATE TRIGGER IF NOT EXISTS guard_events_no_update BEFORE UPDATE ON events
   BEGIN SELECT RAISE(ABORT, 'EVENT_IMMUTABLE'); END`,
  `CREATE TRIGGER IF NOT EXISTS guard_events_no_delete BEFORE DELETE ON events
   BEGIN SELECT RAISE(ABORT, 'EVENT_IMMUTABLE'); END`,
  // events.seq：必须是该项目的 MAX(seq)+1（禁止跳号与倒填）
  `CREATE TRIGGER IF NOT EXISTS guard_events_seq_contiguous BEFORE INSERT ON events
   WHEN NEW.seq != (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE project_id = NEW.project_id)
   BEGIN SELECT RAISE(ABORT, 'SEQ_NOT_CONTIGUOUS'); END`,
  // doc_versions：版本行不可删、正文与 hash 不可改（frozen 仍可被 freezeDocument 更新）
  `CREATE TRIGGER IF NOT EXISTS guard_doc_versions_no_delete BEFORE DELETE ON doc_versions
   BEGIN SELECT RAISE(ABORT, 'DOCVERSION_IMMUTABLE'); END`,
  `CREATE TRIGGER IF NOT EXISTS guard_doc_versions_body_immutable BEFORE UPDATE OF content, content_hash ON doc_versions
   BEGIN SELECT RAISE(ABORT, 'DOCVERSION_IMMUTABLE'); END`,
  // decisions：终态不可回退（pending -> approved/rejected 允许，反向不允许）
  `CREATE TRIGGER IF NOT EXISTS guard_decisions_terminal BEFORE UPDATE OF status ON decisions
   WHEN OLD.status IN ('approved', 'rejected') AND NEW.status != OLD.status
   BEGIN SELECT RAISE(ABORT, 'DECISION_TERMINAL'); END`,
  // approvals：已通过的审批行不可改判
  `CREATE TRIGGER IF NOT EXISTS guard_approvals_terminal BEFORE UPDATE OF status ON approvals
   WHEN OLD.status IN ('approved', 'rejected') AND NEW.status != OLD.status
   BEGIN SELECT RAISE(ABORT, 'APPROVAL_TERMINAL'); END`,
  // ---- v4：栅栏与终态（同样只认数据，不认发起者）----
  // 租约 epoch 只能单调增：栅栏令牌一旦被回退，旧持有者就能重新写（这就是 fencing token 的意义）。
  `CREATE TRIGGER IF NOT EXISTS guard_lease_epoch_monotonic BEFORE UPDATE OF epoch ON leases
   WHEN NEW.epoch < OLD.epoch
   BEGIN SELECT RAISE(ABORT, 'LEASE_EPOCH_REGRESSION'); END`,
  // 任务会话终态不可复活：复活会让「租约已释放 + 又持租」与 attempt 账同时错位。
  `CREATE TRIGGER IF NOT EXISTS guard_task_session_terminal BEFORE UPDATE OF status ON sessions
   WHEN OLD.kind = 'task' AND OLD.status != 'active' AND NEW.status = 'active'
   BEGIN SELECT RAISE(ABORT, 'SESSION_TERMINAL'); END`,
  // 审批 epoch 只能单调增：批准必须对「提交时那一代快照」签名。
  `CREATE TRIGGER IF NOT EXISTS guard_approval_epoch_monotonic BEFORE UPDATE OF epoch ON approvals
   WHEN NEW.epoch < OLD.epoch
   BEGIN SELECT RAISE(ABORT, 'APPROVAL_EPOCH_REGRESSION'); END`,
  // 已完成的导出意图不可回退成 pending：否则补偿会无限重放已成功的写。
  `CREATE TRIGGER IF NOT EXISTS guard_outbox_done_terminal BEFORE UPDATE OF status ON export_outbox
   WHEN OLD.status = 'done' AND NEW.status != 'done'
   BEGIN SELECT RAISE(ABORT, 'OUTBOX_TERMINAL'); END`,
  // ---- v5：Verified Done ----
  // 已验收的切片不可回退成未验收：验收是一次人/独立验证者签的字，
  // 允许回退等于允许「悄悄撤回」一次验收结论，而 events 是 append-only、撤不回记录。
  // 返工的正确路径是：新切片，或先 archived 再开新切片。
  `CREATE TRIGGER IF NOT EXISTS guard_verified_slice_terminal BEFORE UPDATE OF status ON slices
   WHEN OLD.status = 'verified' AND NEW.status != 'verified'
   BEGIN SELECT RAISE(ABORT, 'SLICE_VERIFIED_TERMINAL'); END`,
  // 未验收不能冒充已验证：verified_by 为空时不允许写 verified（防止代码路径漏填）。
  `CREATE TRIGGER IF NOT EXISTS guard_verified_requires_signer BEFORE UPDATE OF status ON slices
   WHEN NEW.status = 'verified' AND (NEW.verified_by IS NULL OR TRIM(NEW.verified_by) = '')
   BEGIN SELECT RAISE(ABORT, 'VERIFY_REQUIRES_SIGNER'); END`
]

/** v2 追加的唯一索引：一个事实一行。 */
export const GUARD_INDEXES = [
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_artifacts_fact ON artifacts(project_id, kind, path)`,
  // uri 允许 NULL（运行期证据可能没有文件），非 NULL 时必须唯一
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_evidence_fact ON evidence(project_id, kind, uri) WHERE uri IS NOT NULL`,
  // v8（A4）：一个切片只允许一条 open 交付链。重复收尾 8 次、同标题 PR 连发的根因就是没有这条。
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_delivery_open ON deliveries(project_id, slice_id) WHERE state = 'open'`,
]

/**
 * v8：数据库层状态枚举（D2）。
 *
 * SQLite 不能给已存在的表加 CHECK，所以用 BEFORE INSERT/UPDATE 触发器做等价的事。
 * 为什么只钉这三张表：它们的 status 决定「进度怎么算、能不能写、算不算交付」——
 * 一个拼错的字符串会让整个面板静默错位，而应用层校验对「绕过工具直连 DB」无效。
 *
 * 注意 slices 的白名单包含 abandoned：lumio 活库里真实存在 2 条，枚举不能比现实窄。
 */
export const STATUS_GUARD_TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS guard_slices_status_insert BEFORE INSERT ON slices
   WHEN NEW.status NOT IN ('open','in_progress','review','blocked','done','verified','archived','cut','abandoned')
   BEGIN SELECT RAISE(ABORT, 'SLICE_STATUS_INVALID'); END`,
  `CREATE TRIGGER IF NOT EXISTS guard_slices_status_update BEFORE UPDATE OF status ON slices
   WHEN NEW.status NOT IN ('open','in_progress','review','blocked','done','verified','archived','cut','abandoned')
   BEGIN SELECT RAISE(ABORT, 'SLICE_STATUS_INVALID'); END`,
  `CREATE TRIGGER IF NOT EXISTS guard_documents_status_insert BEFORE INSERT ON documents
   WHEN NEW.status NOT IN ('draft','review','approved','frozen')
   BEGIN SELECT RAISE(ABORT, 'DOCUMENT_STATUS_INVALID'); END`,
  `CREATE TRIGGER IF NOT EXISTS guard_documents_status_update BEFORE UPDATE OF status ON documents
   WHEN NEW.status NOT IN ('draft','review','approved','frozen')
   BEGIN SELECT RAISE(ABORT, 'DOCUMENT_STATUS_INVALID'); END`,
  `CREATE TRIGGER IF NOT EXISTS guard_sessions_status_insert BEFORE INSERT ON sessions
   WHEN NEW.status NOT IN ('active','done','failed','interrupted','ended')
   BEGIN SELECT RAISE(ABORT, 'SESSION_STATUS_INVALID'); END`,
  `CREATE TRIGGER IF NOT EXISTS guard_sessions_status_update BEFORE UPDATE OF status ON sessions
   WHEN NEW.status NOT IN ('active','done','failed','interrupted','ended')
   BEGIN SELECT RAISE(ABORT, 'SESSION_STATUS_INVALID'); END`,
  // 签字是事实流：只增不改不删。
  `CREATE TRIGGER IF NOT EXISTS guard_signatures_no_update BEFORE UPDATE ON slice_signatures
   BEGIN SELECT RAISE(ABORT, 'SIGNATURE_APPEND_ONLY'); END`,
  `CREATE TRIGGER IF NOT EXISTS guard_signatures_no_delete BEFORE DELETE ON slice_signatures
   BEGIN SELECT RAISE(ABORT, 'SIGNATURE_APPEND_ONLY'); END`,
  // 交付链是状态机：merged 之后不再回退（回到 open 等于允许同一切片第二次交付）。
  `CREATE TRIGGER IF NOT EXISTS guard_delivery_terminal BEFORE UPDATE OF state ON deliveries
   WHEN OLD.state = 'merged' AND NEW.state != 'merged'
   BEGIN SELECT RAISE(ABORT, 'DELIVERY_MERGED_TERMINAL'); END`,
]

/** v2 的状态枚举：每个实体一张白名单，迁移时用它校验存量数据。 */
export const STATUS_ENUMS = {
  // v5 加 verified：交付方自认完成（done）与独立验收通过（verified）是两件事，
  // 设计 §6.2 的「唯一进度口径」只认后者。
  slices: ['open', 'in_progress', 'review', 'blocked', 'done', 'verified', 'archived', 'cut', 'abandoned'],
  tasks: ['pending', 'in_progress', 'review', 'blocked', 'done', 'failed'],
  decisions: ['pending', 'approved', 'rejected', 'superseded', 'hang'],
  approvals: ['pending', 'approved', 'rejected'],
  documents: ['draft', 'review', 'approved', 'frozen'],
  sessions: ['active', 'done', 'failed', 'interrupted', 'ended'],
  // retired：换阶段模板时被替换掉的旧阶段（保留行与历史事件，不删除）。
  stages: ['pending', 'active', 'done', 'retired'],
  // v4：导出的三种结果（部分失败要能被看见，而不是静默丢文件）。
  exports: ['ok', 'pending', 'failed'],
  export_outbox: ['pending', 'done', 'failed'],
}

/**
 * v2 迁移：先降噪（去重）再加约束，任何一步失败都整体回滚。
 * 去重策略：保留最早创建的一行（rowid 最小），删除其后完全重复的行。
 * @returns {{dedupedArtifacts:number, dedupedEvidence:number, triggers:number, indexes:number}}
 */
export function migrateV2(db) {
  const summary = { dedupedArtifacts: 0, dedupedEvidence: 0, triggers: 0, indexes: 0 }
  const dupArtifacts = db.prepare(
    `SELECT COUNT(*) AS n FROM artifacts WHERE rowid NOT IN (
       SELECT MIN(rowid) FROM artifacts GROUP BY project_id, kind, path)`,
  ).get()
  const dupEvidence = db.prepare(
    `SELECT COUNT(*) AS n FROM evidence WHERE uri IS NOT NULL AND rowid NOT IN (
       SELECT MIN(rowid) FROM evidence WHERE uri IS NOT NULL GROUP BY project_id, kind, uri)`,
  ).get()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`DELETE FROM artifacts WHERE rowid NOT IN (
      SELECT MIN(rowid) FROM artifacts GROUP BY project_id, kind, path)`)
    db.exec(`DELETE FROM evidence WHERE uri IS NOT NULL AND rowid NOT IN (
      SELECT MIN(rowid) FROM evidence WHERE uri IS NOT NULL GROUP BY project_id, kind, uri)`)
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch (rollbackError) { /* 保留原始错误 */ }
    throw error
  }
  summary.dedupedArtifacts = Number(dupArtifacts && dupArtifacts.n ? dupArtifacts.n : 0)
  summary.dedupedEvidence = Number(dupEvidence && dupEvidence.n ? dupEvidence.n : 0)
  // 约束与索引各自独立提交：SQLite 的 DDL 可回滚，但分开执行便于报错定位。
  for (const statement of GUARD_INDEXES) { db.exec(statement); summary.indexes += 1 }
  for (const statement of GUARD_TRIGGERS) { db.exec(statement); summary.triggers += 1 }
  return summary
}

/**
 * 存量数据的状态校验：迁移前后都可用，返回越界行（不抛错，由调用方决定）。
 * 接受 ProjectDb 包装器或裸 DatabaseSync —— 前者是调用方最常见的手上对象。
 */
export function auditStatuses(db) {
  const raw = db && db.db ? db.db : db
  const findings = []
  for (const [table, allowed] of Object.entries(STATUS_ENUMS)) {
    let rows = []
    try { rows = raw.prepare('SELECT status, COUNT(*) AS n FROM ' + table + ' GROUP BY status').all() } catch (error) { continue }
    for (const row of rows) {
      if (!allowed.includes(String(row.status))) findings.push({ table, status: String(row.status), count: Number(row.n) })
    }
  }
  return findings
}
