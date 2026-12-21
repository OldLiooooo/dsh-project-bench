# ADR-0008：Bot 记忆 —— SQLite 为权威、按项目隔离、主会话唯一写入口

> **历史文档（2026-12-21 归档）**：本文已被 [ADR-0009](../../adr/adr-0009-bot-engineering-control-and-memory.zh.md) 统一取代，不再作为权威设计；仅作历史追溯。现行设计以 [ADR 索引](../../adr/README.md) 为准。

> 本稿已与工程控制总体设计合并；记忆与总体架构的统一决策见 [ADR-0009](../../adr/adr-0009-bot-engineering-control-and-memory.zh.md)。

> 状态：**已整合至 ADR-0009（本文保留为历史稿，不再作为权威设计）** · 2026-12-19
> 影响面（计划）：`host/bots/memory*.js`（新）、`host/schema.js`（`bot_memory_*` 表）、`host/context.js` / `host/prompts.js`（Bot 常驻记忆区块）、`host/tools/`（`memory_*` 工具）、`host/http.js` + `client.js`（记忆页）
> 关联：ADR-0004（上下文预算）、Tobs/BotHarness `docs/decisions/memory.md`（抄的是模型与规则，不是 Git 实现）
> 触发：工作台吸纳 DeepSeekBot（Tobs）Bot 运行时；用户拍板「走 SQLite」「按项目隔离」「主会话唯一写入口」

---

## 0. 一句话结论

每个项目里的每个 Bot 有自己的一份长期记忆，**存在项目库 `project.db` 的 `bot_memory_*` 表里**；
只有 **Bot 主会话**和**人**能写，Run/任务会话只读检索并可通过 `memory_propose` 提交候选；
`Soul + Core` 两份常驻记忆冻结进会话快照，只在压缩边界刷新；其余记忆按需检索，不进 prompt。

## 1. 背景

### 1.1 要吸纳的 Tobs 记忆模型（事实）

读自 `.tmp/botharness-src/DeepSeekBot-main`（commit `dd8f471`）：

| 机制 | Tobs 的做法 |
|---|---|
| 存储 | 每个 PersonaBot 一个 Git 仓库（`~/.dsh/botharness/bots/<id>/memory`），工作树即当前记忆 |
| 常驻记忆 | 仅 `SOUL.md`（人格/长期指令）+ `MEMORY.md`（核心记忆索引）进 system prompt；默认 5,000 / 3,000 字符，超限截断并提示整理 |
| 缓存 | 会话首次组装时把常驻记忆冻结成快照（`session_ownership.personaSnapshot`），会话内不变，只在 `compaction/end` 整体刷新 |
| 细节记忆 | 其他文件不注入，Bot 用原生文件/Shell/git 工具按需读；没有 `memory_*` 工具 |
| 变更通知 | 外部改动经「观察检查点」对比后写成 `memory-change` 事件进 Bot Inbox（只给路径摘要） |
| 版本/恢复 | Git 提交；隐藏 ref 检查点；恢复 = 生成新提交，不改历史；版本名用 annotated tag |
| 权限 | 每个 Bot 一份记忆、跨对话共享、无 visibility 字段；Orchestrator 读写，Assignment 默认无记忆 |

Tobs 为 Git 工作树 + 外部改动观察付出了一整套账本：`accepted-*.ts`（约 12 个文件）、
`recovery.ts`、`memory_accepted_*` / `memory_change_checkpoints` / `memory_commit_cursors` 等 6 张表、
Managed Git 回退、jail、CAS 恢复。**这些不是我们要抄的东西。**

### 1.2 为什么重新设计而不是照搬

| 约束 | 事实 | 影响 |
|---|---|---|
| 唯一事实源 | 工作台以项目库 SQLite 为唯一事实源（ADR 原则） | 记忆正文也进 SQLite，不再引入第二个权威 |
| 项目隔离 | 用户拍板 Bot 记忆按项目隔离 | 每工作区一个 `project.db`，记忆天然随项目库备份/迁移 |
| 无 Git 依赖 | Tobs 记忆依赖宿主有 Git ≥2.28 / Managed Git 下载 | SQLite 不需要 Git；Windows 上少一类运行前提 |
| 上下文预算 | 工作台每会话注入预算 2,000 token（L0/L1/L2） | 常驻记忆单独一块，不挤 L0/L1/L2；细节记忆按需检索（≤500 token） |
| 前缀缓存 | provider 缓存 system prompt 前缀 | 会话内冻结快照、只在压缩边界刷新 |
| 单写者 | 项目库已有 `ProjectDb` 单写者 + IMMEDIATE 事务 + 事件 | 每次写入 = 一个事务里的「新版本 + 事件」，不需要扫描/对账/修复 |

## 2. 决策

### D1 五层分离，项目事实不是 Bot 记忆

| 层 | 内容 | 存放 | 写权限 |
|---|---|---|---|
| 项目事实 | 项目/阶段/切片/任务/文档/决策/证据/事件 | 现有工作台表 | 按角色工具写；Bot 只读 |
| Bot 常驻记忆 | `soul`（人格、语气、长期指令）、`core`（核心记忆索引） | `bot_memory_entries` | Bot 主会话、人 |
| Bot 细节记忆 | `notes/*`（经验、约定、踩坑、决策摘要） | `bot_memory_entries` | Bot 主会话、人（Run 走提案） |
| Run 工作记忆 | 本次任务的 brief/验收/worktree/未完成事项 | 现有 `sessions.context`、交接、事件 | 执行会话 |
| 证据 | 测试、命令、评审等 | 现有 `evidence` 表 | 只追加，不算记忆 |

- 现有 `L0/L1/L2 + project_recall` 继续管「项目事实」，**不改语义**。
- Bot 记忆不写入 `documents` 表，避免污染项目文档列表。

### D2 数据模型（全部在 `project.db`，`bot_` 前缀）

```sql
CREATE TABLE bot_memory_entries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  path TEXT NOT NULL,                 -- 'soul' | 'core' | 'notes/...'（逻辑路径）
  kind TEXT NOT NULL CHECK (kind IN ('soul','core','note')),
  title TEXT,
  summary TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  current_version INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,                   -- 软归档；空 = 有效
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, bot_id, path)
);

CREATE TABLE bot_memory_versions (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES bot_memory_entries(id),
  version INTEGER NOT NULL,           -- 从 1 递增，只追加
  content TEXT NOT NULL,
  summary TEXT NOT NULL,
  sources_json TEXT NOT NULL DEFAULT '[]', -- evidence id / doc / session / URL / file:line
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('bot','human','system')),
  actor_id TEXT NOT NULL,             -- dshSessionId / 'human' / 'migration'
  cause_kind TEXT,                    -- seed | write | proposal | human-edit | restore | migration
  cause_id TEXT,                      -- run session id / proposal id / 被恢复的版本 id
  label TEXT,                         -- 可选版本名（人可命名）
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (entry_id, version)
);

CREATE TABLE bot_memory_proposals (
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
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (run_session_id, path, content_hash)
);

CREATE TABLE bot_session_memory (
  dsh_session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  session_role TEXT NOT NULL CHECK (session_role IN ('main','run')),
  soul_version INTEGER,
  core_version INTEGER,
  rendered_text TEXT NOT NULL,
  rendered_hash TEXT NOT NULL,
  frozen_at TEXT NOT NULL,
  refreshed_at TEXT
);

CREATE VIRTUAL TABLE bot_memory_fts USING fts5(entry_id UNINDEXED, path, title, content);
```

- 常驻上限放 Bot 记录：`standing_limits_json = { soul: 5000, coreMemory: 3000 }`（字符，可调）。
- 审计复用现有 `events` 表：`bot/memory-write`、`bot/memory-restore`、`bot/memory-archive`、
  `bot/memory-proposal-create`、`bot/memory-proposal-decide`（payload 含 path/version/hash/actor/cause/summary，不重复存正文）。
- 路径规则：`soul`、`core` 保留；其余必须以 `notes/` 开头；禁止 `..`、绝对路径、空段。

### D3 常驻记忆如何进上下文

1. 渲染：`renderStandingPrompt(entries)` 输出两段：`Soul`、`Core Memory`，各带
   `[百分比 — n/limit chars]` 头；超限按字符截断并附「请整理」提示（沿用 Tobs 文案与默认上限）。
2. 快照：Bot 会话（主会话与 Run 都）首次组装 prompt 时渲染一次，写入 `bot_session_memory`；
   同一 DSH 会话重启/冷恢复直接读快照，**字节一致**。
3. 刷新：`compaction/end` 时重算并比较 hash，有变化才更新（两份一起刷新）。
4. 预算：常驻记忆作为独立 systemPrompt 区块，不占工作台 L0/L1/L2 的 2,000 token 预算；
   影响上限由两条字符上限约束。
5. 会话中变化：不 patch 前缀。人类/主会话改了 `soul`/`core`/`notes` 后，给**主会话**下一次入站附一条
   变更提示（路径 + 版本 + 谁改的，**不给正文**）；Run 会话不推提示，需要最新内容用 `memory_read` 读当前版本。

### D4 工具与权限

| 工具 | 主会话 | Run/任务会话 | 说明 |
|---|---:|---:|---|
| `memory_search(query, limit≤10)` | ✅ | ✅ | FTS5（失败回退 LIKE）；片段 ≤500 token，带 path/version/updated |
| `memory_read(path)` | ✅ | ✅ | 当前版本正文；单次输出上限 8,000 字符 |
| `memory_list()` | ✅ | ✅ | 目录树：path/title/version/summary/updated |
| `memory_write(path, content, summary, sources?)` | ✅ | ❌ | 生成新版本；`summary` 必填；`sources` 可空数组 |
| `memory_archive(path)` | ✅ | ❌ | 软归档，不物理删版本 |
| `memory_propose(path, content, summary, sources?)` | — | ✅ | 写 pending 提案，不进入有效记忆/检索/prompt |
| `memory_proposals()` / `memory_decide(id, accept 或 reject)` | ✅ | ❌ | 主会话看/处理 Run 的提案 |
| 人（面板/HTTP） | — | — | 列表/读/编辑/恢复/归档/接受或拒绝提案 |

- PM、QA、普通项目会话**看不到也调不到** `memory_*` 工具。
- 权限继续走工作台的 actor 判定 + 执行前拒绝（与现有工具同一套守门），不靠提示词自觉。
- 主会话写 `soul`/`core` 的时候同样受字符上限约束（写入前校验；超限拒绝并给出当前占比）。

### D5 写入、版本、恢复

- **写入** = 一个 IMMEDIATE 事务内：`bot_memory_entries` upsert + 追加 `bot_memory_versions`（version+1）
  + 更新 FTS + 追加 `events`。不设审批门，改完即生效。
- **恢复历史版本** = 把旧正文写成一个**新版本**（`cause_kind='restore'`, `cause_id=旧版本 id`），不改历史、不删版本。
- **人编辑** = `actor_kind='human'` 的新版本；可带 `expected_version` 做乐观并发校验，版本不匹配则拒绝并提示刷新。
- **归档** = `archived_at` 置值 + FTS 删除；版本保留。
- **提案接受** = 以 `actor_kind='bot'`、`cause_kind='proposal'`、`cause_id=proposal id` 走一次普通写入，
  版本里另记 `run_session_id` 来源（放 `sources_json` 或 events payload）；拒绝只改状态 + 事件。

### D6 Run 会话：只读 + 提案（用户确认）

- Run 看得到同一份冻结 `soul + core` 快照，可以 `memory_search` / `memory_read` / `memory_list`；
- 不能直接写长期记忆（避免并发 Run 互相覆盖、把半成品写进长期记忆、失去来源追溯）；
- Run 结束前把值得长期保留的内容写成 `memory_propose`，由 Bot 主会话（或人）在接受时定稿；
- 同一 Run 同一路径同一 `content_hash` 只留一条提案（UNIQUE 去重）。

### D7 界面（工作台自己的）

Bot 详情新增「记忆」页：

- 文件树：`soul`、`core`、`notes/*`（含归档区）；
- 当前内容：只读预览 / 人类编辑（Markdown）；
- 版本历史：版本号、摘要、来源、作者、时间、与上一版的文本 diff；恢复为当前、给版本命名；
- 提案区：pending 列表 + 接受/拒绝；
- 显示当前常驻占比（如 `soul 62%` / `core 41%`）与最近一次快照/刷新时间。

## 3. 抄什么 / 不抄什么（对 Tobs 源码）

| Tobs 模块/机制 | 处理 | 说明 |
|---|---|---|
| `memory/soul.ts` | 抄并改写 | SOUL/CORE 文件名约定、模板、字符上限、截断提示、standing 渲染 |
| `memory/store.ts` 的接口形状 | 抄接口、换实现 | read/write/search/standingPrompt/history 对应 DB store |
| `memory/search.ts` 的片段预算 | 抄 | 检索返回 ≤500 token 片段 |
| `front-matter` 的 summary/sources/tags | 抄为列 | 作为 `bot_memory_versions` 字段，不用文件 front-matter |
| `systemPrompt.section` 注入 + 会话冻结 | 抄 | 改为读 `bot_session_memory` 快照 |
| `compaction/end` 刷新 | 抄 | `refreshPersonaAfterCompaction` 的 DB 版 |
| 常驻记忆只在压缩边界刷新、变更走提示 | 抄 | 省略 Git 观察检查点/Inbox 扫描 |
| 恢复 = 新版本、历史不重写、版本可命名 | 抄概念 | 用 SQLite 版本表实现 |
| 权限：主会话读写、Assignment 默认无 | 抄并增强 | Run 给只读 + `memory_propose` |
| 人类文件树 + 记忆演化（diff/恢复） | 抄概念 | 工作台面板重做 |
| `memory/git.ts`、`repository.ts`、`git-probe.ts`、`managed-git.ts`、`clone.ts` | 不抄 | 无 Git 依赖 |
| `accepted-*.ts`（约 12 文件）、`recovery.ts` | 不抄 | SQLite 事务 + 版本表替代账本/检查点/CAS 恢复 |
| `jail.ts`、`file-http.ts`、`image-http.ts`、`image.ts`、`markdown.ts` | 不抄或后置 | 记忆是 DB 行；图片/二进制与下载端点不在 v1 |
| `features/memory/prompt.ts` 的 Git 分支指令 | 不抄原文 | 改写为 SQLite 记忆工具的使用说明 |

## 4. 备选方案与不选理由

| 方案 | 不选理由 |
|---|---|
| 保留 Tobs Git 仓库记忆 | 第二个权威源；依赖 Git/Managed Git；需要 accepted ledger、扫描、检查点、修复等 5k+ 行与 6 张表 |
| 复用工作台 `documents` 表 | 文档是项目级、面向人审阅；Bot 私有记忆按 Bot 隔离，混在一起会污染文档列表与导出 |
| 每次把全部记忆注入 prompt | 破坏前缀缓存、撑爆上下文；只留 soul+core，细节按需检索 |
| 会话内实时刷新常驻记忆 | 每次改动都换 prompt 头，provider 缓存全部失效 |
| Run 直接读写记忆 | 并发覆盖、半成品污染、来源难追溯；改为只读 + 提案 |
| 无 `memory_*` 工具、让 Bot 直接写文件 | 权威在 SQLite，文件只能是副本；引入同步与冲突问题 |

## 5. 后果

### 正面

- 记忆与项目事实同库、同事务、同备份、同迁移；无 Git 依赖。
- 检索用 FTS5，预算可控；写入可追溯到 session/run/evidence。
- 前缀稳定：会话内快照不变，压缩边界才刷新。
- 权限清晰：只有主会话/人能改长期记忆，Run 只读 + 提案。

### 代价与风险

- 记忆从「普通文件」变成工具访问：Bot 不能再靠原生文件工具直接读写记忆，需要在 Bot 的 prompt 里明确「长期记忆只能用 `memory_*` 工具」。
- 常驻记忆独立于 2,000 token 项目上下文预算之外，默认上限沿用 Tobs 的 5,000 / 3,000 字符；
  对严格「每会话 ≤2k」的原则是一处例外，需在 Bot 会话的上下文诊断里单独可见，必要时调低上限。
- 变更提示只保证「主会话下一次入站可见」，不打断进行中的 Turn。
- SQLite 单写者下写入串行，但 Bot 写入频率远低于文件读写，不构成瓶颈。

## 6. 实施切片（后续）

| 切片 | 内容 | 验收 |
|---|---|---|
| S1 存储 | `host/bots/memory-store.js`：表、迁移、entries/versions/FTS、种子（建 Bot 写 `soul`/`core` 模板）、渲染与截断 | 单测：创建/写入/版本递增/恢复/归档/检索/上限 |
| S2 快照与注入 | `bot_session_memory`；第一次组装冻结；`compaction/end` 刷新；变更提示 | 单测：同会话字节不变；压缩后刷新；人类改动下一次入站提示 |
| S3 工具与权限 | `memory_search/read/list/write/archive/propose/proposals/decide`；actor 守门 | 单测：主会话写成功；Run 写被拒、提案可提交/接受；PM/QA 不可见 |
| S4 界面/HTTP | 记忆页 API + 面板（文件树/版本/diff/恢复/提案） | 手工 + 接口测试 |
| S5 迁移 | 从 `~/.dsh/botharness/bots/<id>/memory` 导入当前文件（`SOUL.md/PERSONA.md→soul`、`MEMORY.md→core`、其它→`notes/<路径>`） | 旧 Bot 记忆可读、版本 v1、不丢内容 |

## 7. 验收口径（DoD）

- 每个 Bot 在项目库里有独立记忆；不同项目同名 Bot 互不可见。
- 写入产生不可变版本；恢复产生新版本而非改写历史。
- 常驻记忆在会话内字节不变，`compaction/end` 后才刷新；细节记忆不进 prompt，只能检索/读取。
- Run 会话对 `memory_write` 被拒；`memory_propose` 产生的提案只能由主会话或人接受/拒绝。
- 人编辑/恢复后，主会话下一次入站收到变更提示（只有路径/版本/作者，不含正文）。
- 现有工作台单元测试全部通过，`project_recall` 语义不变。

## 8. 未决问题

- 常驻上限是否按工作台 2k 原则进一步压低默认值（当前沿用 Tobs 5,000 / 3,000 字符，可调）。
- 版本命名（`label`）是否进入 v1 界面，还是只保留版本号 + 摘要。
- 记忆是否需要导出为 Markdown 副本供外部 Git 审阅（只导出、不回读；默认不做）。


