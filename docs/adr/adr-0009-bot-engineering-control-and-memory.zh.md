# ADR-0009：Bot 工程团队、SQLite 记忆与证据驱动控制（v2 实现规格）

> **2026-12-21 状态更新（ADR-0019）**：设计状态由原文的 **Proposed** 采纳为 **Accepted（v2 设计基线）**；§0 的「Proposed（待项目方批准）」是 2026-12-19 的原始记录，保留不改。**实现状态仍 Partial；验证状态未变（单元测试通过；未真机验收）**——设计采纳不等于实现验收。§13/14 的适用范围修订见 [ADR-0019](adr-0019-design-baseline-adoption-and-amendments.zh.md) D2。

## 0. 文档状态（三层分开，禁止混写）

| 维度 | 状态 | 说明 |
|---|---|---|
| 设计状态 | **Proposed（v2，待项目方批准）** | 本文件是可实现的规格稿；批准前不得当作冻结合同 |
| 实现状态 | **Partial** | 领域内核与运行内核已落地（§20 台账列明范围），外部适配器与真机验收未完成 |
| 验证状态 | **单元测试通过；未真机验收** | 见 §20 的测试命令与结果；未在真实 DSH/Lumio 端到端验收 |

评审修订记录：v2（2026-12-19）按评审意见逐条补齐——状态治理、ProjectDatabaseLocator、状态语义与转移表、
数据库落地与迁移映射、权限边界、事件模型、记忆状态/来源结构/提案并发/快照版本、自动修复白名单、
Decision 协议、Token 指标与预算策略、适配器契约。

## 1. 决策摘要

将 DSH Project Workbench 设计为完整的软件工程 Bot 控制系统：支持任意数量的专业 Bot，各自拥有稳定身份、
独立执行上下文和受控记忆；同时围绕 `DeliveryUnit` 管理目标、工作项、验收、代码集成、发布和证据。

核心规则（不变）：

1. **Bot 可有独立记忆，项目只能有一套可追溯的工程事实。**
2. **Session 是一次运行，不是 Bot 身份，也不是项目交付本身。**
3. **工程状态由可验证证据推进，Agent 自述不能单独标记完成。**
4. **Bot 记忆正文和版本由项目 SQLite 管理；不引入 Git-backed memory，也不依赖 Tobs 内部存储。**
5. **调度、权限、状态转换和对账尽量确定性实现；LLM 只用于需要推理的任务。**

## 2. 背景

一期已有 Project、Stage、Slice、Task、Session、Lease、Evidence、Gate、Delivery 等对象与独立 QA 证据链，
但存在：工程事项与产品目标混计、Session/Task/Slice/Delivery 职责交叠、Worktree 与 SHA 绑定不足、
验收与合入/发布混淆、Bot 上下文交接依赖长对话、项目库与 Git/PR/CI 漂移。

v2 同时解决：Bot 团队运行（身份/上下文/记忆/委派/暂停恢复/权限）与工程交付控制（目标/工作树/版本/证据/
独立验收/集成/发布/对账）。

## 3. 目标与非目标

**目标**：任意数量专家 Bot；身份跨 Session 持续；Run 可暂停/恢复/重试；DeliveryUnit 四轴状态；
绑定 Worktree/Branch/SHA；证据带来源、版本、有效期；Bot 记忆按项目隔离、版本化、可检索、可恢复；
事件驱动、预算控制；未知/冲突/失败/过期显式呈现。

**非目标**：不把专家收束为固定 4 个 Bot；不重写 DSH 会话引擎；不把 Bot 记忆当项目规范/QA 结果/证据；
不让 PM 凭自然语言维护数据库；不要求所有任务走同一重型流程；不承诺完全无人监督。

## 4. 权威来源与系统边界

| 事实 | 权威来源 | Workbench 职责 |
|---|---|---|
| 产品目标、范围、验收标准、人工决策 | Workbench 项目账本 | 版本化、关联、展示、审批 |
| Bot 全局身份、能力与工具策略 | Bot Registry 配置 | 绑定 `bot_id`，校验能力权限 |
| Bot 项目记忆与会话记忆快照 | 对应项目 SQLite `project.db` | 版本、隔离、检索、快照、审计 |
| DSH Session 执行历史 | DSH 原生运行时 | 只保存 Session ID、订阅事件、生成投影 |
| 代码、分支、Commit | Git | 绑定工作树并采集来源事实 |
| PR、CI、合入 | 代码托管与 CI 系统 | 同步与对账，保留外部引用 |
| 部署与线上验证 | 部署/运行环境 | 关联发布事实和证据 |
| 工作状态与证据关联 | SQLite `project.db` | 事务更新、事件审计、可重建投影 |

“SQLite 是记忆权威”只表示 Bot 记忆正文不以 Git 文件为权威，不取代 Git/文档/外部发布系统。

## 5. ProjectDatabaseLocator（评审点 2）

### 5.1 权威位置规则

一个工作区对应一个项目库；**权威 DB 由 `PROJECT_WORKBENCH_STORE` 模式决定**（实现：`host/registry.js` 的
`projectPaths` / `projectStore` / `workspaceKey`，`storage/locator.js` 封装为 Locator）：

| 模式 | `PROJECT_WORKBENCH_STORE` | 权威 `project.db` 路径 | 工作区 `.project/project.db` |
|---|---|---|---|
| `home`（默认） | 空 / `home` | `$DSH_HOME/storages/project-workbench/<workspaceKey>/project.db` | **遗留镜像：禁止写入**，仅可显式迁移后读取 |
| `custom` | 绝对路径 | `<自定义根>/project.db` | 同上（遗留镜像） |
| `local`（兼容旧库） | `local` | `<workspace>/.project/project.db` | 即权威源（单写不成立，仅兼容旧项目） |

`workspaceKey = sha256(realpath(workspace))` 前 16 位（Windows 转小写）；不同工作区不会共享同一个权威库
（custom 模式下同一目录只服务一个工作区）。

### 5.2 Locator 对象（必须字段）

```text
ProjectDatabaseLocator {
  project_id, canonical_db_path, workspace_path, workspace_key,
  store_root, storage_owner='project-workbench', mode: 'home'|'local'|'custom',
  external: boolean,
  mirror_policy,        // 见上表
  backup_policy,        // 迁移前备份到 <store_root>/_backup/；不替代整体备份
  legacy_db_path, json_path, exports_dir
}
```

写入前必须校验 `canonical_db_path` 一致（`assertCanonicalDb`）：打开的 `ProjectDb.file` 必须等于 Locator
的 `canonical_db_path`（`:memory:` 仅测试允许）；不一致拒绝写入。**任何记忆/控制写入不得落到遗留镜像。**

### 5.3 备份与镜像

- 迁移前自动备份（`ProjectDb` 构造时，版本升级触发，保留最近 10 份于 `_backup/`）。
- 工作区 `docs/` 是导出投影，**只写不回读**；`docs/` 内的任何数据库副本都不是权威源。
- 迁移（legacy → store）必须显式触发、可重跑、复制并保留原件（见 `host/registry.js` 迁移检测）。

## 6. 领域模型与数据库落地（评审点 6）

### 6.1 表清单（v11/v12，项目库）

| 新表 | 用途 | 主键/唯一 |
|---|---|---|
| `project_goals`（v14） | ProjectGoal（产品目标，进度分母） | `id`；索引 `(project_id,status,updated_at)` |
| `delivery_units` | DeliveryUnit 聚合根（四轴 `state_json`、`facts_json`、`worktree_json`、验收标准） | `id`；索引 `(project_id,status,updated_at)` |
| `work_items` | 交付单元内工作项（类型/状态/依赖/验收标准） | `id` |
| `assignments` | Bot 对 WorkItem 的持续责任 | `id` |
| `control_runs` | Run（一次执行尝试，绑定 DSH Session、幂等键） | `id`；唯一 `(project_id,idempotency_key)` |
| `workspace_bindings` | 工作树绑定（绝对路径/分支/baseline/head/授权路径/verified/unresolved） | `id`；索引 `(project_id,run_id)` |
| `control_decisions` | 待用户决策（Decision 协议字段在 `data_json`） | `id`；索引 `(project_id,status,created_at)` |
| `reconcile_anomalies` | 对账异常（`check_name`/severity/status） | `id`；索引 `(project_id,status,check_name)` |
| `bot_memory_*` | Bot 记忆（§10） | 见 §10 |
| `events`（既有表，v12 扩展） | 唯一 append-only 事件/审计日志 | `id`；唯一 `(project_id,seq)`；唯一 `(project_id,idempotency_key)` |

### 6.2 旧对象映射（迁移规则）

| 旧对象 | 新归属 | 规则 |
|---|---|---|
| Stage | 规划分组 | 保留，不进入 DeliveryUnit 状态机 |
| Slice（`type=module`） | 容器 | **只作为分组，不进入产品进度分母** |
| Slice（`type=workitem`） | DeliveryUnit 或 WorkItem | 一个旧 Slice 默认映射 1 个 DeliveryUnit；若需拆分，必须新建 DeliveryUnit 并在映射表记录 1→N，旧 ID 保留 |
| Task | WorkItem（执行项） | 旧 `slice_id`/`task_id` 保留引用 |
| Session | Run | 旧 sessions 行不删；新 Run 用 `control_runs` 存 `dsh_session_id` 关联 |
| Delivery（旧 `deliveries`） | 外部引用 + control_run 交付事实 | 旧 `deliveries` 行保留为历史记录；新交付事实走 DeliveryUnit 四轴 + 证据 |
| Lease | 执行/工作树租约 | 旧租约逻辑保留；工作树租约见 `workspaces/lease.js` |

- 映射关系存 `project_meta['migration.idmap']`（JSON），迁移必须可重跑、不静默丢弃，旧 ID 可反查。
- 新旧并存期：旧 API 继续兼容读取旧表；新写入只走新表；切换点由显式迁移版本标记决定。

### 6.3 事务边界与不变量

- 一个 DeliveryUnit 的状态/事实变更 = 一个 `IMMEDIATE` 事务内：领域校验 → 写表 → 追加审计事件；失败全部回滚。
- 唯一约束：`(project_id, bot_id, path)`（记忆条目）、`(entry_id, version)`（版本）、`(project_id, idempotency_key)`（事件/Run）。
- 禁止“半个版本”或“有写入无事件”：`storage/transactions.js` 提供 `writeWithEvent`。

## 7. 状态机与维度拆分（评审点 4、5）

### 7.1 四轴生命周期状态（正式枚举）

```text
implementation: pending | active | complete | blocked
verification:   pending | passed | rejected
integration:    not_started | pr_open | merged | conflict
release:        not_released | deployed | release_verified | rolled_back
```

### 7.2 其他概念不塞进生命周期枚举

| 概念 | 归属 | 定义 |
|---|---|---|
| `stale` | **证据有效性轴**（不是生命周期状态） | `evidence.validity ∈ valid｜stale｜revoked｜unknown`；`verification` 的“当前是否仍有效”由证据计算，投影可显示 `verification_effective: passed｜stale`，不把 stale 写成第二套状态机。v1 代码里 verification 的 `stale` 值仅允许由失效规则产生，禁止人工调用推进为 stale |
| `unknown` | **数据质量：事实缺失** | 外部事实（PR/CI/部署/证据）缺失或不可读时为 `null/unknown`，**绝不默认成功**；展示为 unknown 并阻断相应晋级 |
| `needs_reconciliation` | **数据质量标记（异常）** | `reconcile_anomalies` 中的问题项；不是状态轴的枚举值；阻断“受控完成”展示，直到解决 |
| `blocked`（implementation 轴内） | 业务阻塞 | 必须带 `blocked_reason` 与 `blocked_by`（人等外部依赖）；系统卡死/失联归 Run 状态与对账异常，不改 implementation |
| 人工决策状态 | Decision 独立对象 | `pending｜decided｜cancelled｜expired`（§13） |

### 7.3 转换规则（谁能触发、前提、失败、回退）

| 轴 | 转换 | 触发者 | 前提（不满足则拒绝） | 结果/审计 |
|---|---|---|---|---|
| implementation | pending→active | 调度/主会话 | 存在 Assignment/Run | 事件 `delivery/transition` |
| implementation | active→complete | 主会话/工具 | 受控 Worktree：verified + branch + commit SHA + 授权路径校验通过（`checkImplementationComplete`） | 需绑定 SHA |
| implementation | *→blocked | 人/主会话 | 给 `blocked_reason` | 系统阻塞不写这里 |
| implementation | blocked→active | 人/主会话 | 解除阻塞理由 | — |
| implementation | complete→*（回退） | **禁止** | 需新建 DeliveryUnit/Rework WorkItem | 人工覆盖须 §7.5 |
| verification | pending→passed | QA/验收 | 目标 SHA 等于当前被测 SHA；至少一条 valid 且绑定该 SHA 的证据；覆盖全部验收标准 | 记录 evidence 关联 |
| verification | pending→rejected | QA | 必须关联 `reworkWorkItemId` 或 `issueIds` | 建返工项 |
| verification | rejected→pending | 调度/QA | 返工 Run 就绪 | — |
| verification | passed→rejected | 复验 QA | 新证据否定结论 | 保留历史签字 |
| integration | not_started→pr_open | 发布/主会话 | PR 引用存在 | — |
| integration | pr_open→merged | 对账/发布 | `pr.merged && ci.passed && mergeSha`（外部权威） | merge SHA 落库 |
| integration | pr_open→not_started | 对账 | PR 被关闭未合并（`pr_closed_unmerged` 事实） | 不记为失败，记录事实 |
| integration | pr_open→conflict | 对账 | mergeable=false 或本地 merge-tree 冲突 | 冲突需处理 |
| integration | merged→* | **禁止** | 回滚走 release 轴；重新合入需新 PR/新 merge SHA | — |
| release | not_released→deployed | 发布/对账 | 部署记录存在 | — |
| release | deployed→release_verified | 发布/对账 | 部署记录 + 发布后验证通过 | — |
| release | *→rolled_back→deployed | 发布/人 | 回滚/重新部署记录 | 保留 merged 不变 |

失败处理：前置不满足抛 `MISSING_PREREQUISITE` / `STALE_EVIDENCE` / `INVALID_TRANSITION`，**状态不变**，
记录拒绝原因（不静默降级）；非法的调用不会产生部分写入（事务回滚）。

### 7.4 失效规则（证据何时变 stale）

默认规则（v2，可配置但必须显式）：
1. **目标 SHA 改变**：证据绑定 `commitSha` ≠ 当前被测 SHA → `stale`（保守默认：任何 HEAD 变化都失效）。
2. **路径级配置**（后续可选）：仅当变更文件与证据声明范围相交才失效；默认关闭（仍按 1）。
3. **依赖/环境指纹变化**：证据记录 `environment` / 依赖锁 hash，变化 → `stale`。
4. **验收标准变化**：被修改/撤销标准的关联证据 → `stale`（整条或按 criterion 粒度）。
5. **supersede/revoke**：新证据 supersede 旧证据 → 旧证据标记 `supersededBy` → `stale`；人工撤销 → `revoked`。
6. 失效是**事件**（`evidence/invalidated`），不删除历史；计算是只读函数（`domain/evidence.computeValidity`）。

### 7.5 人工覆盖（规则 8）

只能通过 `domain/decision.makeOverride`：必须记录 `operator/reason/originalValue/sourceFact`，缺一拒绝；
覆盖必须留事件与决策记录，不得静默改写历史。

## 8. Worktree 与权限控制

每个代码写入 Assignment/Run 创建或绑定 `WorkspaceBinding`：
`absolute_path, branch, baseline_sha, current_head_sha, dirty_state, granted_paths, verified, unresolved, lease_owner`。
通过 Git/文件系统适配器验证（`workspaces/git-adapter.js`、`worktree.js`）；**Prompt 中的路径声明不算验证**；
不可验证 → `unresolved`，不得显示受控完成。写入租约（`workspaces/lease.js`）防并发，epoch 单调（栅栏令牌）。
清理/删除工作区需策略授权，不得静默删除用户数据。

## 9. Bot 主会话、Run 与批准权限边界（评审点 5、8）

### 9.1 身份与生命周期

- **Bot 身份 = `bot_id`（持久）**；主会话是绑定到该 `bot_id` 的 DSH 会话，可替换。
- 主会话是不是永久 Session：**不是硬绑定**；它承载该 Bot 的长期上下文与记忆快照，可由新 DSH 会话接替（读回快照）。
- 一个主会话可管理多个 Run（Assignment→Run）；用户可直接与主会话交互。
- 主会话崩溃：新 DSH 会话按 `bot_id` + 记忆快照 + Run Checkpoint 恢复；旧快照保留（§10.5）。
- Run 结束把结构化报告/Checkpoint 回传主会话；主会话 **不直接推进工程状态**——状态只能通过工具/证据/验收规则推进。
- 主会话与用户意见冲突：**以记录在案的 Decision 为准；用户决定优先**；冲突必须落 `control_decisions`。

### 9.2 四种角色分离

| 角色 | 谁 | 可做什么 |
|---|---|---|
| 记忆写入者 | Bot 主会话（core/notes）、人（全部） | 直接写版本 |
| 记忆提案者 | Run（core/notes）、主会话（可选） | `memory_propose`（pending）；soul 只能人写/人接受 |
| 记忆审核者 | 人（soul 与项目约定/架构/安全/验收理解/产品决策类）；主会话仅可接受低风险经验笔记且须有合法来源 | `memory_decide` |
| 项目事实批准者 | **仅人**（范围/验收标准/产品决策/发布） | Decision / Gate 批准 |

**硬规则**：Bot 主会话不得批准自己体系下产生的“项目约定/架构判断/安全结论/验收理解/产品决策”类记忆提案；
这些必须人批准；主会话接受提案前必须校验来源、重复、版本冲突（base_version）。

## 10. SQLite 记忆设计

### 10.1 隔离与分层（不变）

- 记忆以 `(project_id, bot_id)` 隔离；同名专家在不同项目独立；跨项目通用经验只能由人整理到 BotProfile 受控规则，不自动汇总。
- 分层：全局策略（配置，Agent 不可改）/ 项目事实（现有表）/ soul / core / notes/* / Run 工作记忆 / Evidence。
- 所有长期记忆带作者、时间、版本、摘要、来源；事实性内容应附 Evidence/Decision/项目资料引用；禁止密钥/敏感数据。

### 10.2 表字段（v12 补齐，评审点 9、10、11、12）

- `bot_memory_entries` / `bot_memory_versions` 增加：`state`（`verified|inferred|stale|disputed`）、`confidence`、
  `reviewed_by`、`reviewed_at`、`status_reason`（评审点 9：状态字段落表，不是只写文档）。
- `sources_json`：**结构化来源引用**，规范化函数 `memory/sources.js::normalizeSources`：
  每项 `{kind, id, version?, sha?, url?}`，`kind ∈ evidence|decision|doc|session|file|url|legacy`；
  纯字符串按 `legacy` 兼容保存；非法结构拒绝。引用存在性/撤销由上层在写入前校验（应用层）。
- `bot_memory_proposals` 增加：`base_version`（提案基于的版本）、`expected_version`、`conflict_status`
  （`none|conflict|superseded`）、`superseded_by`、`accepted_version`、`category`
  （`experience|project-convention|architecture|security|acceptance|product-decision`；高敏类别仅人可接受）。接受前校验当前版本 == base_version；
  不一致 → `conflict_status='conflict'`，**不写入**，返回 `conflict:true`；接受成功写 `accepted_version`，
  同 `(bot,path)` 其他 pending 标 `superseded_by`。
- `bot_session_memory` 增加：`renderer_version`、`prompt_contract_version`、`policy_version`、`budget_config_hash`
  （评审点 12：能解释“同一记忆版本下行为为何不同”）。
- FTS5 是可重建索引；重建只索引未归档条目（修复过：归档条目不得被重建回索引）。

### 10.3 权限矩阵

| 操作 | 主会话 | Run | 人 |
|---|---:|---:|---:|
| search/read/list | ✅ | ✅ | ✅ |
| 直接写 soul | ❌ | ❌ | ✅ |
| 直接写 core/notes | ✅ | ❌ | ✅ |
| propose | 可选 | ✅ | — |
| accept/reject | ✅（仅低风险且校验来源/冲突；不得接受 soul/项目约定/架构/安全/验收/产品决策） | ❌ | ✅ |
| restore/archive/edit | 按策略（soul 仅人） | ❌ | ✅ |

授权由工具执行器（`application/memory-service.js` + 工具层）校验，不依赖 Prompt；Run 只能提案，候选接受前不进检索/Prompt。

### 10.4 记忆状态与来源校验

写入时可带 `state`（verified/inferred/stale/disputed）、`confidence`、`reviewed_by/at`、`status_reason`；
`verified` 必须有人复核记录（`reviewed_by` 非空）才合规；`disputed/stale` 必须带 `status_reason`。
应用层校验来源引用存在性（evidence/decision/doc/session 存在且属于本项目；无法确认 → 拒绝或标记 `inferred`）。

### 10.5 MemorySnapshotPolicy（评审点 13：不押注单一宿主事件）

| 触发 | 行为 |
|---|---|
| 首次组装 prompt | 冻结 `soul+core` 快照（字节一致）；记录版本与 renderer/contract/policy/budget hash |
| 压缩边界 `compaction/end`（可选触发） | 重算并比对 hash，有变化才刷新；事件不可靠时由受控边界兜底 |
| 新 Run / 新 Session | 新会话重新冻结快照（读取当时最新 soul+core） |
| 恢复/冷启动 | 读回已有快照；快照不可重建则用当前记忆重建并记录 `rebuilt:true` |
| 异常退出/崩溃 | 保留旧快照；不因缺 end 事件而改写 |
| 变更通知 | 会话内不 patch 前缀；主会话下一次安全入站边界收到路径/版本/作者提示（不含正文） |

待实现确认：DSH `compaction/end` 合同语义用合同测试验证；未验证前以“新 Run/新 Session 刷新”为主保证。

## 11. Prompt 快照、刷新与 Token 预算（评审点 17）

### 11.1 总预算与分配（`application/context-budget.js` 实现）

所有块纳入总预算（**Bot 记忆不再是 2k 之外的例外**）：

| 块 | 默认 token |
|---|---:|
| systemPolicy | 800 |
| botMemory（soul+core） | 2000 |
| L0 | 400 |
| L1 | 300 |
| L2 | 900 |
| taskBrief | 600 |
| toolHistory | 2000 |
| **hardLimit（总计）** | **8000** |

截断优先级（从先裁到后裁）：toolHistory → taskBrief → L2 → L1 → botMemory → L0 → systemPolicy（安全/系统策略永不裁）。
每次截断写诊断（`context/downgrade` 事件/诊断表），预算按模型可覆盖（不同模型窗口不同）。

### 11.2 Token 与质量指标（可量化）

- `tokens_per_accepted_delivery` = 期间总 token / 验收通过 DeliveryUnit 数
- `tokens_per_merged_delivery` = 总 token / 已合入数
- `tokens_per_rejected_qa` = 总 token / QA 拒签次数
- `context_reuse_rate` = 命中缓存 token / 总输入 token
- `duplicate_retrieval_rate` = 重复检索次数 / 检索总次数
- `retry_token_ratio` = 重试 Run 消耗 token / 总 token
- `human_intervention_count` = 人工决策/介入次数

评价以“通过交付/最终合入的单位成本、时长、缺陷率和人工负担”为准，不单独优化最低 token。

## 12. Evidence、适配器契约与对账（评审点 14、15）

### 12.1 适配器统一契约

外部事实适配器必须实现（不可用返回 `{status:'unknown', reason}`，不得抛“假成功”）：

| 方法 | 返回 |
|---|---|
| `getBranchState(repo, branch)` | `{headSha, exists, status:'known'|'unknown'}` |
| `getPullRequest(repo, ref)` | `{state, merged, mergedAt, headSha, mergeSha, status}` |
| `getChecks(repo, ref)` | `{conclusion:'success'|'failure'|'pending'|'unknown', checks[]}` |
| `getMergeState(repo, ref)` | `{mergeable, conflict, mergeSha}` |
| `getDeployment(ref)` | `{deployed, version, environment, postReleaseVerified, at, status}` |

- 不可用/超时：返回 `unknown`，**不推进状态**、不自动修复；指数退避重试（1m/5m/30m），连续 3 次失败通知用户；
  保留最后一次已知事实并标 `stale`（带 checkedAt）。
- 现状实现：`integrations/git-hosting.js`、`deploy.js`、`project-adapter.js` 提供规范化与工厂（注入查询函数）；
  Lumio 具体实例（Gitee API / `tools/engineering/*` 复用）是后续集成项（§20）。
- 项目侧契约：提供机器可读（JSON）`verify`/`checker` 命令、Work Item ID、DeliveryUnit ID、PR 元数据、部署验证结果
  （`integrations/project-adapter.js::parseProjectCheck` 解析）。

### 12.2 Reconciler 自动修复白名单（v2，实现 `reconcile/auto-fix.js`）

**允许自动修复**：重新抓取 PR/CI/部署状态、补齐外部事实引用（如 `merged-missing-sha` 补 merge SHA 冻结事实）、
重建 FTS、重新生成状态投影、解决纯格式/索引类异常。
**禁止自动修复**：改验收结论（verification）、改范围/验收标准、接受/拒绝记忆提案、关闭 QA 拒签、
宣布发布完成、任何生产/不可逆操作。禁止项进入 `FORBIDDEN_AUTO_FIX`（失败返回 `fixed:false`，升级给 Decision）。
高风险异常（`state-contradiction` 等）必须 `escalate` 成 Decision，不替用户拍板。

## 13. 人机交互与 Decision 协议（评审点 16）

> **2026-12-21 修订（[ADR-0019](adr-0019-design-baseline-adoption-and-amendments.zh.md) D2）**：本节 `defaultAction` 的适用有边界——**不可逆及应由人决定的事项不因超时默认继续**；`proceed-recommended` 等默认动作只适用于低风险且经显式授权的动作。其余照原文。

Decision 最小结构（`domain/decision.js::makeDecision`，字段落库 `control_decisions.data_json`）：
`decision_id(id)`、`question`、`options`、`recommendation`、`evidenceIds`、`impact(consequences)`、
`deadline`、`defaultAction`（`none｜proceed-recommended｜abort｜escalate`）、`requester`、`blockingScope`。
- 用户不回复：到期按 `defaultAction` 处理（`none` 只标 `expired` 不替用户决定；`abort` 取消；`proceed-recommended` 采用推荐）。
- 用户拒绝：记录 `answer` 与 `decidedBy/decidedAt`，回退由重新派单/重做 Run 处理，不重写历史。
- 决策可撤回（`pending` → `cancelled`），终态不可改；多个 Bot 可等待同一决策（`blockingScope` 标明阻塞范围）；
  同 `project+kind+question` 的 pending 决策可合并去重（`mergeDuplicates`）。
- 不可逆决策需二次确认（`needsDoubleConfirm`）。
- 主界面 Control Room 默认呈现：目标进度 / 当前交付与阻塞 / 待决策 / 状态漂移与过期证据；工程细节折叠。

## 14. Token 与质量效率

> **2026-12-21 修订（[ADR-0019](adr-0019-design-baseline-adoption-and-amendments.zh.md) D2）**：本节「同 SHA/环境/输入可复用验证结果」**仅限同一有效校验轮次内幂等，绝不跨部署复用**；新部署/回滚/重部署按 ADR-0014 清当前验证指针。

见 §11.2 指标；事件驱动而非高频轮询；Run 使用机器生成短任务包+可追溯引用；按任务类型/风险/能力/文件冲突路由；
同 SHA/环境/输入可复用验证结果；记录 token、模型、上下文复用、重复读取、失败重试、QA 拒签、人工介入。

## 15. Tobs/DeepSeekBot 的参考与边界

借鉴：稳定 Persona 身份、角色与 Session 分离、Run/Assignment 责任、常驻记忆+按需细节分层、冻结 Prompt 快照、
有限检索片段、版本历史与恢复思路、明确访问授权。
**不采用** Git 工作树作为权威记忆存储，不引入其 Managed Git/内部数据库，不作为运行时硬依赖；代码复用仅限
可隔离纯逻辑模块并保留版权/许可声明。

## 16. 目标代码模块边界（v2 已落地清单）

```text
workbench/storage/        schema（v10/v11/v12 DDL）、repositories（SQLite 仓储）、locator（ProjectDatabaseLocator）、
                          transactions、events、migrations、projections、index
workbench/domain/         errors、delivery-unit（四轴状态机）、run、evidence、project-goal、work-item、
                          acceptance-criterion、decision（Decision 协议）、index
workbench/application/    delivery-service、assignment-service、dispatch-service、permission-service、
                          memory-service、context-budget
workbench/bots/           registry、capabilities、routing、checkpoint、assignment、run、index
workbench/memory/         store、render、snapshot、search、proposals、sources、audit、constants、paths、migrate-tobs
workbench/workspaces/     worktree、git-adapter、path-policy、lease、index
workbench/evidence/       store、validity、collector、index
workbench/integrations/   project-adapter、git-hosting、deploy、index（规范化 + 注入式查询工厂）
workbench/reconcile/      checks（六类漂移）、auto-fix（白名单/禁止清单）、reconciler、index
workbench/ui/             control-room、memory-page、decision-queue、evidence-view、index（视图数据模型）
workbench/runtime/dsh/    session-adapter、compaction、inbox、agent-presets、tool-bridge、index
workbench/host/           control-plane（装配）、control-http、control-hooks（定时/事件对账）、
                          bot-memory-prompt、bot-memory-http、tools/memory-tools 等
```

UI、Prompt、外部提供方不得直接写核心表：经 application 服务与版本化契约访问。

## 17. 安全、失败与恢复

- 最小权限按 Project/Bot/Assignment/Workspace/工具范围授权；外部凭据不进 Prompt 或记忆。
- 仓库文本/工具输出/测试日志/Agent 输出均不可信，不能覆盖系统策略。
- 外部副作用：幂等键（`events.idempotency_key`、`control_runs.idempotency_key`）、回执与查询后重试。
- SQLite 写入用事务+唯一约束；失败不得产生半个版本/无事件版本；FTS 可从版本表重建。
- 外部系统不可用：保留最后确认时间并显示 `stale/unknown`，不把缓存当新事实。
- 敏感记忆拒绝/脱敏；归档软删除，恢复写新版本，历史不重写。
- 备份：迁移前自动备份；`project.db` 与 Schema 版本一起备份；记忆历史与项目事实一致迁移。

## 18. 事件模型（评审点 3）

- **唯一事件存储**：现有 `events` 表（append-only，不删不改）是审计日志 + 领域事件总线；不另建第二套事件系统。
- 事件字段：`id`（uuid）、`seq`（项目内单调递增，`UNIQUE(project_id,seq)`）、`at`、`kind`、`actor_session`、`role`、
  `slice_id`、`subject_type/subject_id`、`payload_json`、`schema_version`、`idempotency_key`（唯一，外部事件去重）、
  `causation_id`、`correlation_id`。
- 领域事件 kind 命名：`delivery/*`、`evidence/*`、`memory/*`、`bot/memory-*`、`reconcile/*`、`decision/*`、
  `session/*`、`gate/*`、`doc/*` 等；审计/日志类用 `audit/*`、`log/*`、`pm/*` 等——实现时按 kind 前缀区分用途。
- 投影：`storage/projections.js` 从权威表/事件构建只读投影（`buildControlProjection` / Control Room view）；
  投影可重建，重建后从权威表核对；游标/重建接口为后续补充项（当前投影直接由仓储读当前行，非增量消费）。
- 重放/校验：事件重放从 `seq > cursor` 读取；幂等由 `idempotency_key` 保证；投影失败可重试（只读投影无副作用）。

## 19. 验收标准（DoD）

1. 每个 Bot 的项目记忆隔离；不同项目同名 Bot 不能互读写。
2. DSH Session 断线恢复后沿用正确 Run/快照；重复派单不产生重复副作用（幂等键）。
3. 代码任务必须确认 Worktree/Branch/Baseline/Current SHA；无法确认不显示受控完成。
4. QA 证据绑定准确 SHA；SHA 变化即 stale；QA 拒签可追溯修复项与新 Run。
5. 已合并 PR 能被对账发现并关联 merge SHA；Webhook 丢失不造成永久漂移。
6. 记忆版本追加、恢复产生新版本、提案拒绝不污染检索；Run 直接写入被工具层拒绝；并发提案冲突不覆盖。
7. soul/core 快照可重启复现；刷新事件行为通过合同测试；Token 诊断统计完整 Prompt。
8. 所有完成结论可追溯证据、SHA、责任 Run；unknown/冲突/过期不显示成功。
9. 主界面分开回答实现、验收、合入、发布并展示来源证据与待决策。
10. 自动对账修复产生审计事件；高风险/范围/产品选择不被自动替用户决定（禁止清单）。
11. 检索、版本、迁移、并发冲突、崩溃恢复、权限隔离、SQLite FTS 重建均有自动化测试。
12. Token 效率以通过交付为单位评测，不以单纯减少调用数牺牲 QA/证据质量。

## 20. 实现与验证台账（评审点 1：实现状态不能只写在 ADR 里）

**测试命令**（工作区根目录，PowerShell）：

```powershell
$env:DSH_HOME=Join-Path $PWD ('.tmp-review-dsh-'+[guid]::NewGuid().ToString('N'))
$env:PROJECT_WORKBENCH_STORE='home'
$files = Get-ChildItem workbench/tests/unit/*.test.mjs | Where-Object { $_.Name -ne 'criteria.test.mjs' }
node --test --test-reporter=spec --test-isolation=none $files.FullName
```

> **2026-12-21 口径更新（ADR-0019）**：§20 是 2026-12-19/20 的台账快照，保留原文；现行实现/验证状态看 [bot-delivery-progress.zh.md](../implementation/bot-delivery-progress.zh.md)、[bot-delivery-report.zh.md](../implementation/bot-delivery-report.zh.md) 与 [证据索引](../evidence/bot-delivery-audit-followup-20261221/README.md)。最新离线回归为 64 文件 582/582（2026-12-21）；真机验收未完成（P0 后暂停）。

**最近结果**（2026-12-19，v12 修订后）：

- 实测：**396 tests / 396 pass / 0 fail / 0 skipped**（当前会话 git 可用，原 skip 的真实 git 用例已执行通过；不含既有 criteria.test.mjs 沙箱 EPERM）。
- 真机 UI 验证（2026-12-20）：隔离 dev-instance web profile + Chrome CDP 实际点测控制台/Bot记忆/打开对话/Worktree 绑定/派单/日程；真实 Git 两提交验证对账自动刷新 HEAD → stale；等价路径 `repo` vs `repo\.` 租约互斥；验收标准缺覆盖被拒。报告与截图见 `docs/evidence/live-ui-20261220/`。真机发现并修复：面板 soul 被误设只读、`/bot-memory` write 未转发 reviewedBy、派单卡片过期提示。
- 第二轮审计可靠性整改（2026-12-20，schema v17，`tests/unit/reliability-fixes.test.mjs` 8 用例）：
  多频道唤醒串行队列（`bot_wake_pending.state` queued/in_flight/consumed/failed，回复只归 in_flight）；
  对账前刷新真实 Git 事实 + 总览/目标进度统一 `effectiveVerification`；
  验收标准取权威交付单元、证据优先取持久化 evidence 表；租约键规范化（realpath/Windows 大小写）+ 幂等派单先查 key 不递增 epoch；
  日程/消息唤醒改事务发件箱 `bot_outbox`（提交后投递、回滚不重复唤醒）；晋级 facts/worktree/临时证据持久化；
  缺 dshSessionId 在建 Assignment 前拒绝；创建频道/发消息纳入事务边界。
- 收尾补齐（2026-12-19，`tests/unit/closing-gaps.test.mjs` 5 用例）：宿主 `assistant/message` usage 自动写 `metrics/sample`（幂等键防重）；决策到期/重复合并在 `reconcileAll` 定时执行；`compileContext` 改走 `applyBudget`（块预算 + hardLimit 真截断）；投影游标真实消费（`getProjectionCursor` + `replayEvents` 分批重放、seq 连续性校验、`cursorConsumed`）；记忆 `state=verified` 强制 `reviewedBy`，读路径 `sourceIssues` 复查 evidence 撤销/supersede/删除。
- 审计修复（2026-12-19）：幂等派单（Run 保存 idempotencyKey，dispatch 建 Assignment 前查重）；
  `/control advance` 参数契约（facts 放 options.facts）+ UI 晋级事实 JSON 输入；仓储读回真实 evidence 表、
  worktree SHA 兜底、`effectiveVerification` 派生 stale（快照/UI 显示、对账报 stale-evidence、禁止带失效验收合入）；
  归档 soul/core 不注入快照（历史版本仍可读）；compaction/end 读 `row.context.botId`；
  自动修复真实落库（worktree/merge_sha 回填）且已修复异常标 resolved；升级决策按异常幂等去重。
  新增 `tests/unit/audit-fixes.test.mjs` 7 用例。
- 后续补齐（2026-12-19）：profile 级共享 BotProfile 存储 `bots/profile-store.js`（`$DSH_HOME/storages/project-workbench/bot-profiles.json`，
  全局先加载、项目同 id 覆盖；`register-global-bot/remove-global-bot`）；真机验收清单
  `docs/workbench-dsh-e2e-checklist.zh.md` + 假宿主合同测试 `tests/unit/dsh-host-contract.test.mjs`；
  ADR-0010 频道/群聊/日程 v1（schema v15 五张表、chat-service、cron 计算、`/control` action、控制台 UI、`tests/unit/chat-schedules.test.mjs`）。
  ADR-0010 v1.1 已补宿主唤醒适配器（`host/wake-adapters.js`：channel/wake → Bot 主会话 agent.followup/send，失败记 `channel/wake-delivery`）与日程定时器（control-hooks 默认每 60s `tickSchedulesAll`）；
  ADR-0010 v1.2 已补线程（reply_to 扁平化 + list-thread）、已读回执（bot_channel_reads + mark-read/list-reads/unread-count）、Bot 回复回流（bot_wake_pending + assistant/message → 写回频道线程）、IM 适配器契约（`integrations/im-bridge.js`，假适配器测试）；仅真实厂商 IM 连接器、富媒体/告警/重试等外部或增强项未做。
- 子会话并行补齐（2026-12-19）：旧数据迁移 `storage/legacy-migration.js`（幂等 idmap + 事件）；
  证据失效规则（SHA/环境/验收标准版本/撤销/supersede，`effectiveVerification` 派生、verification 轴禁止人工 `stale`）；
  预算裁剪 `applyBudget` + prompt `budgetDiagnostics` + `recordMetricsSample/collectDeliveryMetrics` 采集；
  control-plane 对账读真实 `deliveries` 表、派单租约、决策到期/去重、投影游标；`/control` 增 `expire-decisions/merge-decisions/migrate-legacy`。
- 新增 `workbench/tests/unit/adr-v2-governance.test.mjs`：14 用例（schema v12/v13 列、事件幂等/游标重放、来源结构
  与存在性、记忆状态元数据、提案冲突/supersede、快照版本、Decision 协议、自动修复白名单、ProjectDatabaseLocator、
  高敏提案守卫、维护执行器、Token 指标、BotProfile 持久化）。
- 其余覆盖：bot-memory（13）、engineering-control（14）、bot-team（8）、control-plane（9）、
  control-plane-wiring（3）、runtime-adapters（3）等。
- 未运行：`criteria.test.mjs` —— 沙箱内 spawn 子进程 `EPERM`（环境限制，早于被测代码），非本次改动引入。
- 新增表/迁移：schema v12（详见 §6.1、§10.2）；新文件 `storage/locator.js`、`memory/sources.js`。

**覆盖范围**：§4/§5 模型与定位、§6 Bot 团队与调度、§7 四轴状态机/失效规则、§8 Worktree、§9 记忆权限、
§10 记忆存储/版本/检索/快照/提案/状态元数据、§11 预算诊断、§12 对账/自动修复白名单、§13 Decision 协议、
§14 模块边界已实现并有单测。

**v2 补齐记录（原台账 8 项中已关闭 6 项）**：
- BotProfile 持久化：注册落 `project_meta['bots.profiles']`，重开库自动加载（control-plane）；
- 投影游标/事件重放：`storage/events.js` 的 `getProjectionCursor/setProjectionCursor/replayEvents`；
- 来源存在性校验：`memory/sources.js::assertSourceRefs`（evidence/decision/doc/session 必须存在）；
- 自动修复执行器：`reconcile/maintenance.js`（`rebuild-fts` / `regenerate-projections`）+ HTTP `control` 的 `maintenance` action；
- Token 指标计算器：`application/metrics.js::computeDeliveryMetrics`（7 项口径）；
- 高敏提案类别：`category` 字段 + `HUMAN_ONLY_CATEGORIES` 守卫（security 等主会话接受即拒）。

**未实现/未验证范围（诚实声明，剩余 2 项 + 1 项部分）**：
1. Lumio 真实 PR/CI/部署适配器实例（Gitee API / `tools/engineering` 复用）尚未接入；当前仅有规范化+注入式工厂；
2. 真实 DSH 会话端到端验证（`compaction/end` 合同测试、Control Room 面板实机操作）；
3. BotProfile 的全局来源（DSH 级 Registry 配置）未接；目前仅项目级 `project_meta` 持久化。

## 21. 未决项

- DSH `compaction/end`、Session restore 的正式契约与排序语义，需实现前以宿主 API/合同测试确认。
- BotProfile 的全局人格模板与每项目 `soul` 的继承/覆盖规则需明确；项目记忆不得覆盖全局安全策略。
- FTS5 检索排序、版本保留期限、单项目记忆容量上限需由真实使用数据设定。
- PR/CI/部署适配器首发提供方及权限范围按 Lumio 实际环境确定（Gitee / Lumio tools 的凭证约定已确认可复用）。
- 是否需要可读 Markdown 导出（只导出、不回读、非第二权威）。

## 22. 一句话原则

**多 Bot 独立思考和执行，SQLite 记住各自的项目经验，Workbench 统一管理交付，外部系统提供工程事实，只有可追溯证据才能让状态前进。**

---

## 23. Bot 运行时与对话会话设计（v3 补全）

### 23.1 BotProfile 持久化

- 存储：`project_meta['bots.profiles']`（JSON 数组）；`control-plane` 启动时预加载，`register-bot` 写入。
- 字段：`id`（稳定）、`displayName`、`capabilities[]`（domain / taskTypes / tools / access / maxRisk）、
  `globalPolicy`（deniedTools 等，Agent 不可改）、`status`。
- 外部 DSH 级 Registry 接入仍为后续项；当前项目级配置即可运行。

### 23.2 Bot 主会话（kind='bot'）

- **身份绑定**：`sessions.kind='bot'`，`role='bot-main'`，`context_json = { botId, botRole: 'main' }`，
  一个 Bot 同一时刻最多一个 active 主会话。
- **Actor 解析**：`resolveActor` 将 `kind='bot'` 映射为 actor kind `'bot'`，加入 `PROJECT_ACTOR_KINDS`。
- **工具面**：Bot 主会话可见 `read-tools`（project_status/brief/recall/doc/slice/task 等只读）与
  `memory_*` 记忆工具；`memory_*` 的 actors 为 `['task','bot']`。
- **常驻记忆注入**：`workbench:bot-memory` 对 `task` 与 `bot` 且带 `botId` 的会话注入冻结的 soul+core 快照。
- **与会话的关系**：Bot 主会话不是永久 Session；DSH 会话可重建，重建后通过 `bind-bot-session` 更新
  同一 Bot 会话行的 `dsh_session_id`，记忆快照/上下文由 `bot_id` 与项目库恢复。
- **对话入口**：控制台「打开对话」→ 前端 `runtime.createBotSession(workspaceId)`（宿主
  `connectWorkspace(workspaceId,{agentPreset:'project-task'})` 或 `sessions.create`）→ `POST /control
  {action:'bind-bot-session', botId, dshSessionId}` → `openSession(sessionId)` 进入 DSH 聊天界面。
- **与 Run 的关系**：Run 是独立 Assignment 会话；Run 结束通过既有 `session_task_report` / Checkpoint
  把结果交回主会话或 PM；主会话不直接改工程状态（状态只能由工具/证据推进）。
- **冲突规则**：用户决定（Decision）优先于主会话判断。

### 23.3 控制台与记忆页信息架构（借鉴 Tobs，不搬其 React 代码）

| 页面 | 内容 | 操作 |
|---|---|---|
| 控制台 · 产品目标 | ProjectGoal 列表 + 四阶段进度 | 新建目标 |
| 控制台 · Bot 团队 | BotProfile 列表（能力/风险档位） | 注册 Bot、打开对话 |
| 控制台 · 交付单元 | 四轴状态、worktree 状态 | 新建单元、选轴+目标状态推进 |
| 控制台 · Worktree 绑定 | 选单元 + 路径/分支/baseline/授权 glob | 绑定（验证 git 事实） |
| 控制台 · 工作项 | WorkItem 列表 | 新建（选单元/类型） |
| 控制台 · 派单 | Bot/单元/工作项/风险/DSH Session | 派单（幂等键；沿用单元 worktree） |
| 控制台 · 状态异常/待决策 | 对账异常、Decision 队列 | 已处理、批准推荐/驳回、运行对账 |
| Bot 记忆页 | Bot 下拉选择、记忆文件树、内容编辑、版本历史、恢复、提案 | 写入/恢复/归档/接受拒绝提案 |

## 24. Worktree 绑定设计（v3 补全）

- **绑定入口**：`POST /control {action:'bind-worktree', unitId, absolutePath, branch?, baselineSha?, grantedPaths?, workItemId?, runId?}`。
- **验证**（`workspaces/worktree.js::bindWorktree`）：读取 git 事实（HEAD/branch/脏状态/commit 存在性），
  校验声明分支（不符 → unresolved）、baseline 有效性、授权路径（`grantedPaths` glob 对比改动文件）；
  返回 `{verified, unresolved, headSha, commitSha, branch, actualBranch, allowedScopeVerified, scopeViolations}`。
- **落地**：绑定保存到 `workspace_bindings`，并写入 DeliveryUnit `facts.worktree`（`u.worktree`），
  供 `implementation=complete` 晋级前置校验使用（要求 verified + branch + commitSha + allowedScopeVerified）。
- **派单复用**：`dispatchTask` 在 task 未显式给 worktree 时沿用单元的受控 worktree；standard/strict 风险无受控
  worktree 时拒绝派单（`MISSING_PREREQUISITE`）。
- **并发与租约**：`workspaces/lease.js` 提供按 worktree 的写入租约（epoch 单调栅栏）；同一工作树并发写入需先取租约。
- **未验证不算完成**：unresolved 工作树不得显示受控完成；Prompt 中的路径声明不算验证。

## 25. 操作契约汇总（v3）

| HTTP `POST /control` action | 参数 | 返回 | 说明 |
|---|---|---|---|
| `register-bot` | `profile` | `{bot}` | 注册并持久化 BotProfile |
| `bind-bot-session` | `botId, dshSessionId` | `{session}` | 绑定/更新 Bot 主会话 |
| `create-goal` | `title, scope?, outcome?` | `{goal}` | 新建产品目标 |
| `create-unit` | `title, goalId?, acceptanceCriteria?` | `{unit}` | 新建交付单元（挂目标） |
| `create-work-item` | `deliveryUnitId, title, type` | `{workItem}` | 新建工作项 |
| `bind-worktree` | `unitId, absolutePath, branch?, baselineSha?, grantedPaths?` | `{binding}` | 绑定受控工作树 |
| `dispatch` | `task{deliveryUnitId, workItemId, taskType, risk, dshSessionId, idempotencyKey}` | `{chosen, run, created, flow}` | 派单创建 Assignment/Run |
| `advance` | `unitId, axis, to, facts?, options?` | `{state, changed}` | 四轴状态推进（含前置校验） |
| `decide` | `id, answer, decidedBy` | `{decision}` | 裁决待决策 |
| `resolve-anomaly` | `id` | `{ok}` | 标记异常已处理 |
| `reconcile` | `externalFacts?` | `{summary, anomalies}` | 运行对账 |
| `maintenance` | `kind: 'rebuild-fts'|'regenerate-projections'` | `{result}` | 白名单维护修复 |

`GET /control-room` 返回 `{projection, view, goals, units, runs, anomalies, decisions, bots, workItems, botSessions}`，
面板只消费接口字段，不直接查表。全流程有 `control-plane-wiring` 单测覆盖。

## 26. 仍需外部环境/后续的项（v3 诚实声明）

1. Lumio 真实 PR/CI/部署适配器实例（Gitee API / `tools/engineering` 复用）——需环境凭据与部署记录源；
2. 真实 DSH Host 端到端验证（compaction/end 合同测试、Control Room / Bot 对话实机操作）；
3. DSH 级全局 BotRegistry 来源（当前仅项目级 `project_meta`）。
4. Bot 群聊/日程 v1 见 ADR-0010（schema v15 + chat-service + 控制台 UI + cron/tick）；宿主唤醒真实 Bot 会话、定时器、外部 IM 与线程/已读等仍属后续切片。
