# 工作台插件修复计划（2026-12-09）

> **历史文档（2026-12-21 归档）**：本文属于 Bot 化之前的 v1 设计或实施记录，不再作为现行设计、验收或实现依据；仅作历史追溯。现行设计以 [ADR 索引](../../adr/README.md)（ADR-0009 起）为准，文档地图见 [docs/README.md](../../README.md)。

> **执行状态（2026-12-09 06:50）**
> - 阶段 0：P0-1 提交脏树 ✅（7c5e98c / 33accdd）、P0-2 构建标识 ✅（build.js + project_status.build）
> - 阶段 1：F1 导出覆盖 ✅、F2 导入阶段 ✅、F3 收工只读 ✅、F4 计数 ✅、F5 租约续期 ✅、F6 模型配对 ✅（70be70b）
> - 阶段 2：F7 追加签字 ✅、F8 exit_code + 门禁命令证据 ✅、F10 DB 约束 ✅、F11 delivery ✅
> - 阶段 3：F9 部分做（①手写 docs 检测 / ②陈旧 pattern / ④上游文件入事件 ✅；③删除保持"计数不阻断"的原设计）、
>   F12 project_reconcile ✅、F13 process_health ✅；**F14 UI 真机未做**；F15 按计划不做
> - 真数据冒烟（lumio 库副本）：229 切片 / 178 verified（77.7%）/ 943 会话失败率 24.7% /
>   **20 个切片存在重复收尾（最高 16 次）** / 大量 EXPORT_FILE_MISSING / exitCodeCoverage=0（存量不追溯）
> - 验证：单元 12 个文件 215 用例全绿；真库副本迁移演练通过（v8、22 触发器、5 唯一索引、4178 条证据不动、verifyMigration ok）
> - 移交：L1/L2（#15/#16）留给 lumio 仓，P1（N6）属 DSH 平台
>
> **已知风险 / 待办（下一轮先看这里）**
> 1. **F9 改了做法（需要你确认）**：没有采用「按 export_outbox 动态忽略」——它会把历史导出被清理的路径漏掉，
>    docs/ 在设计上本就是投影。改为**静态忽略 + 看见**：被忽略的 docs 路径逐个看首行，generated 记 ignoredExports，
>    非 generated 记 handwrittenDocs 并给 DOC_OUTSIDE_DB 警告（不阻断）。另补了陈旧 pattern 与上游文件入事件。
>    如果你更希望「手写 docs 直接阻断收工」，改成进 issues 即可（一行）。
> 2. **门禁新口径会立刻影响存量项目**：lumio 那 11 个 review / 37 个 open 切片下次 gate_submit 时，
>    如果证据里没有「命令 + 退出码 0」，会被 NO_COMMAND_EVIDENCE 拒。这是刻意 fail-closed，
>    但要在 lumio 侧补一轮证据收集脚本，否则表现为「解冻后所有门禁突然全红」。
> 3. ~~probes / e2e 的 gate_submit 调用点未跟改~~ ✅ 已补：governance-e2e.mjs、gate2-real-project.mjs、
>    live-governance-http.mjs 现在都带一条「命令 + 退出码 0」的证据（这三处不在单测范围，跑真机探针时才生效）。
> 4. **delivery 工具没有面板入口**：目前只有模型可见工具，PM 面板还看不到交付链状态。
> 5. check-syntax.mjs 的两条 import error 是环境依赖（live-research 缺 cookie、live-governance 清理 ENOTEMPTY），不是本次改动引入。

> 复核口径：插件源码 = 本仓 `workbench/`（**HEAD 7824552 / 2026-11-29，另有 20+ 个未提交文件**）；项目事实 = lumio 活库 `~/.dsh/storages/project-workbench/8aad783e7d4011f2/project.db`（只读打开）。
> 本文只排"改什么、按什么顺序、怎么验收"，不含排期。

---

## 0. 先纠正三件事（它们直接决定这份计划的形状）

1. **s3 报告的原文不在 lumio 仓**，在 `C:\Users\oldap\Documents\lumio-checkpoints\workbench-plugin-issues-s3-20261127.md`（该文件第 3 行自述"只写仓库外 1 个 Markdown"）。所以它天然不可被 lumio 的 git 审计，引用时应写绝对路径。
2. **插件现在跑的是未提交工作树**。`workbench/` 有 20 多个 `M`（含 `schema.js` v7、`scope.js` v6.4、`shared-tools.js` 的 `doc_unfreeze`）。lumio 活库 `schema_migrations` 已到 **7（2026-12-05）**，说明 lumio 用的就是这份脏树。**"已修"目前只存在于一个目录里**。
3. **老 13 条里 4 条已修、2 条不是插件缺陷**。逐条见 §1。若按"13 条未修"排期，第一周会花在确认三件已经做完的事上。

---

## 1. 平台 19 条的最终归属

| # | 结论 | 依据（文件:行） | 处置 |
|---|---|---|---|
| 5 | 已修 | `host/tools/spec-helpers.js:50-51` 8000/2000 + 截断标注 | 无需改，补回归 |
| 6 | **未修** | `host/orchestration.js:139-141` | F3 |
| 7 | **未修（结构）** | `host/tools/pm-tools.js:758` `actors:['pm']` | F7（需拍板） |
| 8 | 半修 | `host/scope.js:514` 只在 declared+attributable 时拒 | F11 |
| 9 | 已修 | `host/scope.js:287` `isIgnored` | 无需改 |
| 10 | 已修 | `host/scope.js:261-297` HEAD 剔除 | 无需改，补回归 |
| 11 | 半修 | `host/scope.js:498-511` unresolved 不阻断 | F11 |
| 12 | **未修** | 活库 `guard_verified_slice_terminal` 在 | F9 |
| 13 | **未修** | `host/export.js:148-153` 无碰撞校验 | F1 |
| 14 | **未修** | `host/docs.js:84` 只校验 type | F2 |
| 15 | 不是插件缺陷 | lumio `tools/engineering/ai-finish.mjs` | 移交 L1 |
| 16 | 不是插件缺陷 | 同上 `scopeAllows`；插件 `slice_scope` 展开 glob | 移交 L2 |
| 17 | 已修 | `host/tools/shared-tools.js:118-136`、`host/docs.js:214` | 无需改 |
| N1 | **未修** | `host/project.js:760` 只存不校验 | F6 |
| N2 | 大部分已修 | `host/orchestration.js:642` + `last_seen_at` | F4 残量 |
| N3 | **未修** | `host/leases.js:39` 30min，无 renew | F5 |
| N4 | 已修 | `sessions.failure_code/detail` | 无需改 |
| N5 | **未修** | `host/tools/read-tools.js:116` 仍按 active 计 | F4 |
| N6 | 平台侧 | DSH 会话搜索 | 移交 P1 |

**净待办：插件 11 项、lumio 2 项、平台 1 项。**

---

## 2. 阶段 0 · 止血与可复现（无 schema 改动，当天可完成）

### P0-1 提交脏树（最高优先，其它一切的前提）
- 现状：`git status -- workbench` 20+ 文件；v6.7/v7 的修复没有任何提交承接。
- 做法：按主题拆 2–3 个提交（`fix: 截断与离场` / `feat: v7 心跳` / `fix: scope 归因`），提交前跑 `node --test workbench/tests/unit/*.mjs`。
- 验收：`git status -- workbench` 干净；`schema.js` 的 `SCHEMA_VERSION=7` 与活库 `schema_migrations` 最大值一致。
- 风险：提交后若发现半成品，用 `git revert` 而不是再叠一层改动。

### P0-2 让"装的是哪版"可核对
- 现状：junction 安装（`*.dsh/profiles/desktop/node_modules/@local/...` → 本仓 `workbench/`），改文件立刻生效，但**没有版本号**。s3 报告只能靠"进程启动时间 + HEAD"间接判断。
- 做法：插件启动时写一次 `project_meta.build`（`git rev-parse --short HEAD` + dirty 标记 + `SCHEMA_VERSION`），README 与 `project_status` 各暴露一处。
- 验收：`project_status` 返回值里能读到 build 串；dirty 时显示 `+dirty`。

---

## 3. 阶段 1 · v7.1（不改 schema，逐条可独立发布）

| 编号 | 症状 | 改法（文件级） | 负例（必须新增） | 风险 |
|---|---|---|---|---|
| **F1** | 导出静默覆盖正文（#13） | `export.js:applyOutboxRow` 写盘前：目标存在且首行不含 `<!-- generated: true` → 失败 `EXPORT_COLLISION`，写 outbox `failed`，不 rename；批量导出时该条失败不牵连整批 | 预置一个手写 `docs/report.md`，导出同路径 → 必须失败且原文件字节不变 | 低；老项目首次导出会红，需在 README 写升级说明 |
| **F2** | `import_inbox` 绕过阶段白名单（#14） | `import.js:importInboxFile` 在 `createDocument` 前校验 `stage ∈ stages.key`，且 `type ∈ stage.deliverableTypes`（与 `doc_write` 共用同一函数） | 用 `stage:'S9'` 导入 → `GATE_STAGE_INVALID`；用 `type:'prd'` 进 S4 → 拒 | 低；会暴露存量脏数据，先跑一遍只读体检 |
| **F3** | 收工后项目工具整组消失（#6） | `orchestration.computeActor`：`row.status !== 'active'` 时返回 `kind:'ended'`（保留 `rootInfo/db/session`），注册表按 `ended` 只暴露只读工具（`project_status`/`project_brief`/`project_recall`/`doc_list`/`doc_get`/`slice_list`/`task_list` —— 现有 35 个工具里的只读子集） | 结束后调 `doc_write` → `PERMISSION_DENIED`；调 `doc_list` → 成功 | 中；必须保证 `ended` 不进租约/不写事件，否则等于复活会话 |
| **F4** | 会话计数含死会话（N5） | `read-tools.project_status` 拆 `counts.sessionsActive` / `sessionsLive`（`liveness==='alive'`）；`context.js:269` 同步出一个 live 数 | 造一个 `last_seen_at` 超阈值的 active 行 → live 少 1、active 不变 | 低 |
| **F5** | 租约 30 分钟无续期（N3） | `leases.js` 新增 `renewLease(db,{sliceId,sessionId,channel})`：仅持租者、剩余 TTL < 50% 时顺延 30min，epoch 不变；在 `assertWriteScope` 成功路径里调用（节流：每次写入最多一次 UPDATE） | 他人调 renew → `LEASE_HELD`；过期后 renew → 拒，需重新 acquire | 中；renew 不能改 epoch，否则会踢掉在途写 |
| **F6** | 派单不校验 provider/model 配对（N1） | `orchestration.spawnTaskSession` 前校验：①两者必须同时给或同时空；②有 `ctx` 模型注册表时校验配对，无注册表则记 `modelUnverified:true` 并在派单回执里显式标注；③spawn 失败落 `SPAWN_FAILED` + 原文 | 传 `provider:'x', model:'不存在的'` → 派单前拒绝并给出可用列表（不可用时明确说"无法校验"） | 中；不能假装校验了 |

---

## 4. 阶段 2 · v8（需要迁移，按依赖排序）

### F7（#12）verified 后追加签字的承载方式 —— **需拍板 D-2**
- 现状：`guard_verified_slice_terminal` 把 `slices.status` 钉死在 verified，第二次验收结论无处放。
- 方案（推荐）：新增 `slice_signatures(id, project_id, slice_id, kind, subject, verdict, summary, evidence_id, signed_at)`，**append-only**（`BEFORE UPDATE/DELETE` 触发器 RAISE），`slice_verify` 写第一行，复验/复审写后续行；`slices.verified_by` 保持向后兼容不动。
- 负例：对 verified 切片再 `slice_verify` → 不报错，但产生第 2 行且 `slices.status` 不变；`UPDATE slice_signatures` → 触发器 ABORT。

### F8（A1）判据采信：`evidence.exit_code`
- 现状：活库 `evidence` 4163 条，3606 条有 `command`（87%），**无 `exit_code` 列**。
- 迁移：`ALTER TABLE evidence ADD COLUMN exit_code INTEGER` + `output_hash` 已有（`content_hash`）。
- 工具：`evidence_add` 增加必填对（`command` + `exitCode`）；`gate_submit` 校验 **至少一条 `kind='command' AND exit_code=0`** 的证据，否则 `NO_COMMAND_EVIDENCE`。
- **存量兼容**：规则只对 `created_at >= 迁移时刻` 的证据生效，旧证据不回溯（否则所有历史门禁永久变红），并在 `gate_submit` 回执里标注"本条门禁按新口径/含 N 条历史证据"。
- 负例：只交 `kind='review'` 证据 → 拒；`exit_code=1` → 拒。

### F9（#8/#11/A3）scope 归因四形态
- 现状：`docs/` 被静态忽略（`scope.js:39`），上游已剔除，删除有无主统计但未入判定。
- 改法：
  1. **导出物**：从静态 `docs/` 前缀改为"按 `export_outbox.path` 动态忽略"，避免把项目手写文档一起放过；
  2. **陈旧 pattern**：收工时用当前 `slice_scopes` 重新分类，并对"声明了但 0 命中"的 pattern 打 `STALE_SCOPE`（只警告不阻断）；
  3. **删除**：`removed` 进入 `counts` 的同时，进 `issues` 的条件是"该路径曾属于任一声明范围"；
  4. **上游带入**：把 `upstreamFiles` 落库到 `scope/finish` 事件，PM 可复核"剔了哪些"。
- 负例：merge 带入 10 个文件 → 0 个进本会话改动；导出 1 个文件 → 不算改动；删一个片内文件 → 计入 removed。

### F10（D2）DB 层约束补齐
- 现状（活库实测）：唯一索引 **4**、触发器 **13**、`CHECK(` **0**。
- 改法（SQLite 不能给已有表加 CHECK，用触发器等价实现）：
  - `slices.status ∈ {open,review,blocked,verified,archived,abandoned}`
  - `documents.status ∈ {draft,review,approved,frozen}`
  - `sessions.status ∈ {active,done,failed,interrupted}`
  - 唯一索引：`documents(project_id, logical_key)`（现状无，重复文档可创建）
  - `evidence`/`artifact` 唯一索引已存在，不重复造
- 负例：`UPDATE slices SET status='随便什么'` → ABORT；同 `logical_key` 建第二个文档 → 拒。

### F11（A4/A6）交付尝试唯一性 + merge 回写
- 现状：活库 29 张表，**无 `deliveries`**。
- 表：`deliveries(id, project_id, slice_id, branch, pr_ref, head_sha, merge_sha, state, opened_by, opened_at, merged_at)`；唯一索引 `(project_id, slice_id) WHERE state='open'`。
- 同时给 `evidence` 加 `merge_sha TEXT`（v8 的第二列改动，A6 回写落点）。
- 工具：`delivery_open`（记录 branch/pr/head，不碰 git）、`delivery_mark_merged(sha)`（自动写 `evidence.merge_sha` + `delivery/merged` 事件）。
- 负例：同切片开第二条 open → `DELIVERY_ALREADY_OPEN`；markMerged 的 sha 不存在于 `git ls-remote` → 拒绝（或标注 unverified）。

---

## 5. 阶段 3 · 结构件（有真实价值，但不阻塞）

| 编号 | 内容 | 说明 |
|---|---|---|
| **F12**（A5） | `project_reconcile` | 把 lumio `closeout.mjs` 的三条判据（EV 缺失 / 记忆落后 / 计数漂移）做成服务 + 面板卡片；判据算法留项目，插件只做"跑过没有 + 原文归档" |
| **F13**（D5） | `process_health` | 治理提交占比、重复收尾、未验收积压；数据全在 events/slices，先出视图再谈面板 |
| **F14**（D6） | UI 真机验收 | 现有 `ui-client.test.mjs` 只验槽位注册；用桌面驱动把"门禁卡片 / 退出码 / 对账卡片"实际点一遍 |
| **F15**（A2） | 发号器 | **建议不搬**。lumio 的 `coordinate.mjs` 已是共享目录 + `O_EXCL` 原子占位，符合 R1（编号随文件走）；插件发号会让 DB 成为交付硬依赖。只在 `evidence_add` 侧提供"冲突即拒"的可选钩子 |

---

## 6. 不属于本仓（移交）

| 编号 | 去向 | 具体位置 |
|---|---|---|
| L1（#15） | lumio | `tools/engineering/ai-finish.mjs` 的 `inspectWorktree`/`assertWorkItemIsolated`。**不要放宽**（DEC-20261109-005），要改的是"给出可执行 worktree 命令 + 失败即退出码" |
| L2（#16） | lumio | 同文件 `parseWorkItemScopes`/`scopeAllows`：按 `ai-finish` 自己的注释，只做精确与前缀匹配；要么实现 glob，要么在 WI 校验阶段拒收通配写法（后者更安全） |
| P1（N6） | DSH 平台 | 会话搜索 `storage unavailable`，插件侧无法伪造 |

---

## 7. 需要拍板的三个问题（建议做成决策卡）

1. **D-1 `gate_submit` 是否对任务会话开放（#7）**
   - A. 保持 `pm` only（现状）：治理清晰，但 PM 变成串行瓶颈；
   - B. 开放 `task` 且限定「本切片任务 + 持租约」，人批准不变；
   - C. 新增 `gate_request`（task → PM 转发）。
   - 推荐 **C**，理由：不改变"谁批准"的语义，只消灭转述损耗。
2. **D-2 verified 后追加签字的承载（#12）**：推荐 `slice_signatures` append-only（F7）。
3. **D-3 已结束会话的读权范围（F3）**：只读 7 个工具 vs 完全隐藏。推荐前者，且**明确不写事件**。

---

## 8. 验收基线（每条修复都要过）

1. 单元：`node --test workbench/tests/unit/*.mjs`（现有 9 个文件，`plugin-fixes.test.mjs` 是回归主入口）。
2. 失败路径：每条修复必须有负例（拒签 / 越界 / 撞号 / 重复收尾 / 上游带入），只测 happy path 不算完成。
3. 真项目探针：`workbench/tests/probes/gate-real-checkers.mjs`、`gate2-real-project.mjs`。
4. 真库迁移演练：先复制活库到临时目录，用 `probes/w1-migrate-realdb.mjs` 跑一遍 v8，确认存量 4163 条证据不阻塞门禁。
5. 迁移自检：备份 → 迁移 → 校验唯一索引/触发器数量（4 → 5+、13 → 17+）。

---

## 9. 排序（只画依赖，不排期）

```
P0-1 提交脏树 ─┬─> F1 导出覆盖 ─┐
               ├─> F2 import 阶段 ├─> 可独立发布 v7.1
               ├─> F3 ended 只读  │
               ├─> F4 计数        │
               ├─> F5 租约续期    │
               └─> F6 模型校验 ───┘
                          │
P0-2 build 串 ────────────┘
                          │
                          v
              v8 迁移（F7 签字 → F8 exit_code → F10 约束 → F11 delivery → F9 scope 四形态）
                          │
                          v
              F12 reconcile → F13 process_health → F14 UI 真机
```

**一句话**：先让"已修的"变成可复现（提交），再让"仍然坏的"变成可拒绝（F1/F2/F3/F5），最后才动 schema（F7/F8/F10/F11）。F15 不要做，L1/L2 把文件与理由原样带回 lumio。
## 11. 后续：ADR-0006 取代 F8 的自填口径（2026-12-09）

- [ADR-0006](adr-0006-acceptance-bound-execution.zh.md) 已批准：**`evidence_add` 的 `exitCode` 参数下线**，退出码只由 Host 执行器产生，且只在验收签字时被采信。
- 因此本文件 §4 的 F8「`evidence_add` 增加必填对（command + exitCode）」只保留**过渡期**语义；新口径以 ADR-0006 为准。
- 「门禁新口径会立刻影响存量」这条风险随之改变：代码类门禁改为要求「关联切片已验证」，已 verified 的存量切片不需要重跑。
