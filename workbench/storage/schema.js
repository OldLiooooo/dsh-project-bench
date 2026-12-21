// workbench/storage/schema.js
// ADR-0009 §5（领域模型）、§9.2（SQLite 记忆数据模型）、§14、§15
// 层：storage — Schema 定义与版本登记。
// 职责：承载 ADR-0009 新领域表与 bot_memory_* 表的建表/索引/FTS 定义。
// 约束：FTS 是可重建索引，不是权威内容；敏感数据不得落表（见 §15）。
// 边界：现有 host/schema.js 的旧表与迁移暂不在此重复；合并/迁移策略在实现时确定。

import { TABLES } from '../memory/constants.js'
import { BOT_WAKE_DELIVERY_DDL } from './wake-schema.js'

/**
 * Bot 记忆 DDL（v10，ADR-0009 §9.2）。
 * 全部幂等（IF NOT EXISTS），references 与唯一约束在此声明。
 * 由 host/schema.js 的 STATEMENTS 引用，走同一套项目库迁移机制。
 */
export const BOT_MEMORY_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS ${TABLES.entries} (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    path TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('soul','core','note')),
    title TEXT,
    summary TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    current_version INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'inferred',
    confidence REAL,
    reviewed_by TEXT,
    reviewed_at TEXT,
    status_reason TEXT,
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_id, bot_id, path)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_memory_entries_bot ON ${TABLES.entries}(project_id, bot_id, kind)`,
  `CREATE TABLE IF NOT EXISTS ${TABLES.versions} (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    entry_id TEXT NOT NULL REFERENCES ${TABLES.entries}(id),
    version INTEGER NOT NULL,
    content TEXT NOT NULL,
    summary TEXT NOT NULL,
    sources_json TEXT NOT NULL DEFAULT '[]',
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('bot','human','system')),
    actor_id TEXT NOT NULL,
    cause_kind TEXT NOT NULL,
    cause_id TEXT,
    label TEXT,
    content_hash TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'inferred',
    confidence REAL,
    reviewed_by TEXT,
    reviewed_at TEXT,
    status_reason TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (entry_id, version)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_memory_versions_entry ON ${TABLES.versions}(entry_id, version DESC)`,
  `CREATE TABLE IF NOT EXISTS ${TABLES.proposals} (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    run_session_id TEXT NOT NULL,
    path TEXT NOT NULL,
    content TEXT NOT NULL,
    summary TEXT NOT NULL,
    sources_json TEXT NOT NULL DEFAULT '[]',
    content_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
    category TEXT NOT NULL DEFAULT 'experience',
    base_version INTEGER,
    expected_version INTEGER,
    conflict_status TEXT NOT NULL DEFAULT 'none' CHECK (conflict_status IN ('none','conflict','superseded')),
    superseded_by TEXT,
    accepted_version INTEGER,
    decided_by TEXT,
    decided_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (run_session_id, path, content_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_memory_proposals_status ON ${TABLES.proposals}(project_id, bot_id, status, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS ${TABLES.sessionMemory} (
    dsh_session_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    session_role TEXT NOT NULL CHECK (session_role IN ('main','run')),
    soul_version INTEGER,
    core_version INTEGER,
    rendered_text TEXT NOT NULL,
    rendered_hash TEXT NOT NULL,
    renderer_version TEXT NOT NULL DEFAULT '1',
    prompt_contract_version TEXT NOT NULL DEFAULT '1',
    policy_version TEXT NOT NULL DEFAULT '1',
    budget_config_hash TEXT,
    frozen_at TEXT NOT NULL,
    refreshed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_session_memory_bot ON ${TABLES.sessionMemory}(project_id, bot_id)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS ${TABLES.fts} USING fts5(entry_id UNINDEXED, project_id UNINDEXED, bot_id UNINDEXED, path, title, content, tokenize = 'trigram')`,
])

/** 拼接成可执行 DDL（分号分隔）。 */
export const BOT_MEMORY_DDL_SQL = BOT_MEMORY_DDL.join(';\n') + ';'

/**
 * 工程控制 DDL（v11，ADR-0009 §4/§5/§7/§8/§10）。
 * DeliveryUnit / WorkItem / Assignment / Run / WorkspaceBinding / Decision / 对账异常。
 * 状态存 JSON（四轴状态机由 domain/delivery-unit.js 校验），领域对象 ↔ SQLite 行由仓储层转换。
 */
export const ENGINEERING_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS project_goals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL DEFAULT '',
    phase TEXT NOT NULL DEFAULT 'current',
    status TEXT NOT NULL DEFAULT 'active',
    delivery_unit_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_project_goals_project ON project_goals(project_id, status, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS delivery_units (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    goal_id TEXT,
    title TEXT NOT NULL,
    state_json TEXT NOT NULL,
    facts_json TEXT NOT NULL DEFAULT '{}',
    worktree_json TEXT,
    acceptance_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_delivery_units_project ON delivery_units(project_id, status, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS work_items (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    delivery_unit_id TEXT NOT NULL,
    title TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    data_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_work_items_unit ON work_items(project_id, delivery_unit_id, status)`,
  `CREATE TABLE IF NOT EXISTS assignments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    delivery_unit_id TEXT,
    work_item_id TEXT,
    owner_bot_id TEXT,
    data_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_assignments_project ON assignments(project_id, owner_bot_id, status)`,
  `CREATE TABLE IF NOT EXISTS control_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    assignment_id TEXT NOT NULL,
    dsh_session_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    idempotency_key TEXT,
    data_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ended_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_control_runs_idem ON control_runs(project_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS ix_control_runs_assignment ON control_runs(project_id, assignment_id, status)`,
  `CREATE TABLE IF NOT EXISTS workspace_bindings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    run_id TEXT,
    absolute_path TEXT NOT NULL,
    branch TEXT,
    baseline_sha TEXT,
    head_sha TEXT,
    dirty_state INTEGER NOT NULL DEFAULT 0,
    granted_json TEXT NOT NULL DEFAULT '[]',
    verified INTEGER NOT NULL DEFAULT 0,
    unresolved INTEGER NOT NULL DEFAULT 0,
    data_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_workspace_bindings_project ON workspace_bindings(project_id, run_id)`,
  `CREATE TABLE IF NOT EXISTS control_decisions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    question TEXT NOT NULL,
    data_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    irreversible INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    decided_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_control_decisions_pending ON control_decisions(project_id, status, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS reconcile_anomalies (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    check_name TEXT NOT NULL,
    severity TEXT NOT NULL,
    data_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_reconcile_anomalies ON reconcile_anomalies(project_id, status, check_name)`,
])

export const ENGINEERING_DDL_SQL = ENGINEERING_DDL.join(';\n') + ';'

// ---- v15：Bot 频道 / 群聊 / 日程（ADR-0010）----
export const BOT_CHAT_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS bot_channels (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'group',
    name TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_channels_project ON bot_channels(project_id, status, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS bot_channel_members (
    channel_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    member_type TEXT NOT NULL,
    member_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at TEXT NOT NULL,
    PRIMARY KEY (channel_id, member_type, member_id)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_channel_members_member ON bot_channel_members(project_id, member_type, member_id)`,
  `CREATE TABLE IF NOT EXISTS bot_messages (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    sender_type TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    content TEXT NOT NULL,
    mentions_json TEXT NOT NULL DEFAULT '[]',
    reply_to TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_messages_channel ON bot_messages(project_id, channel_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS bot_schedules (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    channel_id TEXT,
    bot_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'once',
    cron_expr TEXT,
    run_at TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    status TEXT NOT NULL DEFAULT 'active',
    next_run_at TEXT,
    last_run_at TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_schedules_due ON bot_schedules(project_id, status, next_run_at)`,
  `CREATE TABLE IF NOT EXISTS bot_schedule_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    schedule_id TEXT NOT NULL,
    due_at TEXT NOT NULL,
    fired_at TEXT NOT NULL,
    message_id TEXT,
    status TEXT NOT NULL DEFAULT 'fired',
    UNIQUE(schedule_id, due_at)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_schedule_runs_schedule ON bot_schedule_runs(schedule_id, due_at)`,
  // ---- v16（ADR-0010 §8）：Bot 回复回流待处理队列 + 频道已读游标 + 线程查询索引 ----
  `CREATE TABLE IF NOT EXISTS bot_wake_pending (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    dsh_session_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    consumed_at TEXT,
    state TEXT NOT NULL DEFAULT 'queued',
    delivered_at TEXT,
    error TEXT,
    stage TEXT DEFAULT 'queued',
    attempt_id TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    outbound_message_id TEXT,
    binding_id TEXT,
    binding_generation INTEGER,
    session_row_id TEXT,
    review_reason TEXT,
    reply_message_id TEXT,
    updated_at TEXT,
    retryable INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_wake_pending_session ON bot_wake_pending(project_id, dsh_session_id, state, created_at DESC)`,
  // v17：事务发件箱（DB 提交成功后才投递宿主 Agent，避免回滚后重复唤醒）
  `CREATE TABLE IF NOT EXISTS bot_outbox (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    sent_at TEXT,
    last_error TEXT,
    UNIQUE(project_id, dedupe_key)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_outbox_pending ON bot_outbox(project_id, state, created_at)`,
  `CREATE TABLE IF NOT EXISTS bot_channel_reads (
    channel_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    member_type TEXT NOT NULL,
    member_id TEXT NOT NULL,
    last_read_at TEXT NOT NULL,
    last_read_message_id TEXT,
    PRIMARY KEY (channel_id, member_type, member_id)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_channel_reads_project ON bot_channel_reads(project_id, channel_id)`,
  `CREATE INDEX IF NOT EXISTS ix_bot_messages_reply ON bot_messages(project_id, channel_id, reply_to)`,
  ...BOT_WAKE_DELIVERY_DDL,
])

export const BOT_CHAT_DDL_SQL = BOT_CHAT_DDL.join(';\n') + ';'

// ---- v18：Bot 统一架构（成员 / 任职 / 主会话绑定 / 统一派单意图）----
// 旧 PM 行与旧 kind=bot 行不被改名或复制；映射表只追加身份、任职与版本化绑定。
export const BOT_UNIFICATION_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS project_bots (
    project_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'project',
    legacy_pm_session_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, bot_id)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_project_bots_active ON project_bots(project_id, status, display_name)`,
  `CREATE TABLE IF NOT EXISTS project_appointments (
    project_id TEXT NOT NULL,
    role TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
    appointed_by TEXT,
    appointed_at TEXT NOT NULL,
    ended_at TEXT,
    PRIMARY KEY (project_id, role, generation)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_project_appointments_active ON project_appointments(project_id, role) WHERE status = 'active'`,
  `CREATE TABLE IF NOT EXISTS bot_main_bindings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    session_id TEXT,
    dsh_session_id TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('provisioning','active','retired')),
    credential TEXT,
    generation INTEGER NOT NULL DEFAULT 1,
    previous_binding_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    activated_at TEXT,
    retired_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_bot_main_bindings_live ON bot_main_bindings(project_id, bot_id) WHERE status IN ('provisioning','active')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_bot_main_bindings_credential ON bot_main_bindings(project_id, credential) WHERE credential IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS ix_bot_main_bindings_session ON bot_main_bindings(project_id, session_id, status)`,
  `CREATE TABLE IF NOT EXISTS bot_dispatch_requests (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('auto','direct')),
    target_bot_id TEXT,
    work_item_id TEXT NOT NULL,
    delivery_unit_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending_host',
    chosen_bot_id TEXT,
    session_id TEXT,
    dsh_session_id TEXT,
    result_json TEXT NOT NULL DEFAULT '{}',
    error_code TEXT,
    error_message TEXT,
    host_confirmed_at TEXT,
    host_session_row_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, request_key)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_bot_dispatch_requests_status ON bot_dispatch_requests(project_id, status, updated_at DESC)`,
  // I6：同一工作项同时最多一个未决派单（预留/启动中/宿主已确认待回填/结果未知）；失败或正常收工后不再占用。
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_bot_dispatch_requests_inflight_item ON bot_dispatch_requests(project_id, work_item_id) WHERE status IN ('pending_host','starting_host','host_confirmed','unknown')`,
])

export const BOT_UNIFICATION_DDL_SQL = BOT_UNIFICATION_DDL.join(';\n') + ';'
