# ADR-0006：判据采信 —— 把执行绑定到验收

> **历史文档（2026-12-21 归档）**：本文属于 Bot 化之前的 v1 设计或实施记录，不再作为现行设计、验收或实现依据；仅作历史追溯。现行设计以 [ADR 索引](../../adr/README.md)（ADR-0009 起）为准，文档地图见 [docs/README.md](../../README.md)。

> 状态：**已批准（2026-12-09）**。用户拍板：① 采用 C1（删掉模型自填退出码，签字必须绑执行）+ C2 人为阀门；② criteria 多条白名单、声明权在 PM/人；③ 存量补齐自动派单，带 dry-run / 配额 / 熔断。
> 影响面：`host/criteria.js`（新）、`host/store.js`、`host/schema.js`（v9）、`host/tools/*`、`host/health.js`、`host/project-defaults.js`、`workbench/skills/*`、`client.js`
> 关联：[ADR-0001 判据信任模型](adr-0001-checker-trust-model.zh.md)、[修复计划](repair-plan-20261209.zh.md) 的 v8 F8、能力边界盘点 L2-A1

## 1. 问题

三行事实，都能在代码里指到行：

| 事实 | 位置 |
|---|---|
| `evidence.exit_code` 的值由模型传入 | [task-tools.js:238](../../../workbench/host/tools/task-tools.js) 的参数定义、[store.js:936](../../../workbench/host/store.js) 落库 |
| 门禁只校验「有 command 且 exitCode=0」 | [pm-tools.js:854](../../../workbench/host/tools/pm-tools.js) |
| 验收不要求任何证据或执行 | [store.js:336](../../../workbench/host/store.js) `verifySlice` |

合起来的后果是**假绿有两条通路，且都没堵**：

1. 模型没跑，直接写 `exitCode: 0` → 门禁放行；
2. 模型跑了但记错命令 → 库里无法分辨「跑的是哪条」；
3. 验收会话不跑、只写一段 summary → 照样能签 `verified`。

v8 的 F8 解决了「有没有这一列」，没解决「这一列可不可信」。

### 1.1 为什么不在「写证据」处加约束

备选 A（每条证据只认执行器）与备选 B（分 executor / self 两级）都要求**每条证据跑一次**：成本随证据数线性增长，而且都不解决「验收空签」——那才是最后一公里。

真正的「他证」点只有验收（独立会话 + 建造者不验收 + 签名留痕），所以约束放在那里。

## 2. 决策

### D1 执行绑定验收（C1）

**只有一次执行算数，它发生在验收那一刻。**

1. **新增 Host 执行器**：`criteria_run` / `criteria_wait`。由 Host 进程 `child_process.spawn` 执行，取真实退出码、耗时、输出尾段与 hash，写一条 `evidence(source=executor)`，同时落 `criteria/run` 事件（含 argv、cwd、head_sha、exitCode、durationMs、outputHash）。
2. **删除模型自填能力**：`evidence_add` 的 `exitCode` 参数下线。模型仍可写「叙述型证据」（kind=review / note），但永远不带退出码。
3. **签字必须绑执行**：`verifySlice` 增加硬前置 —— 必须给一条满足全部四条的证据 id，否则 `VERIFY_WITHOUT_EXECUTION`：
   - `source = executor`
   - `exit_code = 0`
   - `head_sha` 等于验收时的当前 HEAD
   - `created_by` = 本次验收会话（`sessionId`）
4. **人为阀门 C2**：允许 `slice_verify(..., allowManualSign: true, reason: "...")`，但必须同时满足「验收人不是建造者」+「理由非空」+「二次确认」，并写 `slice/manual-sign` 事件；该切片在面板与进度卡上永久标 **人工放行**，且不进 `executorCoverage` 分子。
5. **adopt（采用）**：允许复用同 `head_sha` 的既有执行记录，但必须显式 `adoptEvidenceId`，落 `criteria/adopt` 事件并记录「原执行会话」；`head_sha` 不等 → `ADOPT_HEAD_MISMATCH`。

> 为什么 adopt 也要留痕：否则「跑一次、十个切片复用」会变成新的默认路径，而 head 相同才安全这一点只有机器能判。

### D2 criteria 声明与权限

1. **声明在项目侧**：`project.json` 新增
   ```json
   { "criteria": [
       { "name": "gate",  "argv": ["node","tools/engineering/verify.mjs","--tier=gate","--json"], "timeoutMs": 300000 },
       { "name": "code",  "argv": ["node","tools/engineering/verify.mjs","--tier=code","--json"], "timeoutMs": 900000 }
   ] }
   ```
   `cwd` 缺省为项目根；`tier` 可选，仅作展示分组。
2. **运行期只能选名字**：`criteria_run({ name })`，不接受 argv/cwd/timeout 覆盖。未声明 → `CRITERIA_NOT_DECLARED`；试图传 argv → `CRITERIA_ARGV_FORBIDDEN`。
3. **声明权**：`criteria` 只能由 PM（`project_scope_config` 一类的配置写入口）或人改；任务会话与验收会话**只读**。每次变更落 `project/config` 事件（before/after 摘要）。
4. **为什么声明权这么严**：谁能加白名单，谁就能加一条 `exit 0` 造绿。这是本 ADR 里权限最硬的一条。

> 一条也没声明的项目不报错：`criteria_run` 明确回 `CRITERIA_NOT_DECLARED` 并给出该项目的 `project.json` 路径 —— 让「没配」成为可见状态，而不是静默跳过。

### D3 存量补齐自动派单

1. **清单来源**：`project_reconcile` 新增一条判据 `VERIFY_WITHOUT_EXECUTION`，按切片聚合，输出「待补切片 + 建议 criteria 名 + 最近一次实现会话」。
2. **派单**：PM 可按清单批量 `session_spawn_task`，一个任务会话只补一个切片（跑 `criteria_run` → 报告 exitCode → 收工）。
3. **三道闸**：首次默认 **dry-run**（只打印会开几个会话、跑哪条命令，不真跑）；单批上限 `N=5`；**连续 2 个失败即熔断**并把原因（判据红 / 环境坏）报给 PM，不继续烧。
4. **不追溯已 verified**：v8 之前已 verified 的切片（lumio 活库 178 个）不回填、不改状态，只在面板显示「历史验收（无执行记录）」角标。
5. **回执三数**：每次派单回执必须给「已补 / 待补 / 失败」三个数字，PM 汇报时直接引用，不许自己拼。

## 3. 备选方案与不选理由

| 备选 | 做法 | 为什么不选 |
|---|---|---|
| **A** 每条证据只认执行器 | `evidence_add` 只收执行器写的退出码，手填一律拒 | 每条证据跑一次，成本随证据数线性增长；且完全不解决验收空签 |
| **B** 分 executor / self 两级 | 手填的存但标「未采信」，门禁不认 | 同上成本；库里多一批噪声，面板还得解释「这两条为什么不一样」；仍不解决验收空签 |
| **D** 只改提示词 / 角色卡 | 在 PM 与 QA 角色卡里写「必须真跑」 | 不可复算：模型可以声称跑了；这正是假绿的老路 |
| **E** 把 git / CI / PR 搬进 DB | 由 DB 直接驱动合并 | 违反 R2：等于重造 GitHub，成本无上限；且不可 review |
| **F** 用项目自己的 verify 直连 DB | 让 verify.mjs 写库 | 判据进程与 DB 同权限，等于把「谁能写判据」扩到项目脚本；插件必须自己持有写路径 |

## 4. 后果

### 正面

1. **只有一个权威数字**：`exit_code` 只能由 Host 执行器产生，且只在验收时被采信。
2. **验收有了牙齿**：不跑不能签（或必须显式人工放行并留理由）。
3. **两条判据合并为一条**：代码类门禁改为要求「关联切片已 verified」，不再要求「命令证据」；不再出现「门禁说绿但没验收」的组合。
4. **成本可控**：每切片一次权威执行，而不是每条证据一次。

### 代价

1. **验收会话变重**：长判据（lumio code 档实测 136–526 秒）必须走异步 `criteria_wait`，验收会话可能跨回合。角色卡与技能卡要改写。
2. **存量异构**：178 个已 verified 切片没有执行记录，只能标注、不能回填（回填等于伪造验收）。看板里会长期存在「历史验收」与「验收（有执行）」两档。
3. **判据恒红时验收无法通过**：需要一条明确的升级路径（环境问题 / 判据写错 / 代码真红），否则会表现为「切片卡在 review」。这条写进 QA 角色卡。
4. **C2 阀门有退化风险**：人工放行一旦成为习惯，整套机制回到原点。用面板标记 + `process_health` 采样（人工放行占比）来控制，超过阈值必须复盘。

## 5. 风险与边界

| 项 | 处理 |
|---|---|
| **执行器是特权** | argv 只来自 `criteria[]`；cwd 锁在项目根；`timeoutMs` 上限（建议 30 分钟）；stdout 只留尾段 16 KB；并发上限 2；每次执行落 `criteria/run` 审计事件 |
| **不是安全沙箱** | 与 [ADR-0001](adr-0001-checker-trust-model.zh.md) T1 同一口径：解决「跑挂 / 跑飞」，不解决「恶意判据偷数据」。配置里写清，不假装 |
| **沙箱事实** | 会话侧 `child_process.spawn` 是 EPERM；Host 侧可行（`scope.js` 已用 `execFileSync` 跑 git）。这正是「必须由插件做」的架构理由 |
| **执行中被打断** |  criteria_runs 表记 `running` 状态；Host 重启后对账把 running 标 `interrupted`，绝不当作 `exit_code=0` |
| **同 head 多切片** | 允许 adopt，但显式、留痕、只认 head 相等 |
| **判据需要密钥 / 环境** | 执行器只继承受限环境变量白名单；缺变量时明确回 `EXECUTOR_ENV_MISSING`，不静默失败 |

## 6. 实施切片

依赖顺序：S1 → S2 → S3 → S4。S3 可与 S2 并行（改的是门禁口径，不依赖执行器细节）。

### S1 执行器与声明（`criteria_run` / `criteria_wait`）

- `host/criteria.js`：解析 `project.json.criteria`、校验 name、spawn、超时、输出截断、写 evidence + 事件。
- `schema v9`：`evidence` 加 `source TEXT`、`head_sha TEXT`；`criteria_runs` 表（id / criteria_name / argv_json / cwd / head_sha / exit_code / duration_ms / output_hash / state / started_at / ended_at / session_id）。
- 工具：`criteria_run`（qa 可用；pm 只读列表）、`criteria_wait`、`criteria_list`。
- 失败码：`CRITERIA_NOT_DECLARED` / `CRITERIA_ARGV_FORBIDDEN` / `CRITERIA_UNKNOWN_NAME` / `EXECUTOR_TIMEOUT` / `EXECUTOR_BUSY` / `EXECUTOR_ENV_MISSING`。
- 负例：未声明跑 → 拒；传 argv → 拒；超时 → 记 `EXECUTOR_TIMEOUT` 且不写 exit_code=0；并发 3 个 → 第 3 个 `EXECUTOR_BUSY`。

### S2 签字绑定执行（`verifySlice` 硬前置）

- 四条校验（source / exit_code / head_sha / 同会话）+ C2 阀门 + adopt。
- 事件：`slice/verify`（带 evidenceId 与 headSha）、`slice/manual-sign`、`criteria/adopt`。
- 面板：verified 行显示「有执行 / 人工放行 / 历史验收（无执行）」三态。
- 负例：无证据签 → `VERIFY_WITHOUT_EXECUTION`；head 变了 → `EXECUTOR_HEAD_MISMATCH`；用别人的执行记录 → 拒（除非显式 adopt 且 head 相等）；C2 无理由 → 拒。

### S3 门禁口径统一

- 代码类门禁：要求「关联切片 `verified`」；文档类门禁：保留交付物校验 + 机检。
- 删除 `NO_COMMAND_EVIDENCE` 对「模型填 command + exitCode」的依赖（保留对 `source=executor` 的检查作为过渡期兼容）。
- `process_health`：`executorCoverage`（verified 中带执行的比例）+ `manualSignRate`（C2 占比）。
- 负例：切片 review 未验收 → 代码门禁拒（`SLICE_NOT_VERIFIED`）；C2 放行的切片 → 门禁回执显式标注「人工放行」。

### S4 reconcile 编排与存量补齐

- `project_reconcile` 新增 `VERIFY_WITHOUT_EXECUTION` 判据（按切片聚合）。
- 自动派单：dry-run 默认、`N=5`、连续 2 失败熔断、回执三数（已补 / 待补 / 失败）。
- 技能卡：`workbench/skills/acceptance-execution.md`（QA 怎么跑、怎么等、红了怎么升级）。
- 负例：dry-run 不真开会话；超配额不再派；熔断后给原因；重复派同一批 → 幂等（已有 open 会话则跳过）。

## 7. 验收口径（DoD）

每个切片必须同时满足四条，缺一条不算完成：

1. **负例完整**：第 6 节列出的每条失败路径都有用例，且用例走真实入口（不是绕过入口直调 store）。
2. **真机执行一次**：在 lumio 库副本上真跑一次 `criteria_run`（gate 档），产出真实 `exit_code` 与 `output_hash`，落到 evidence 里可查。
3. **不回归**：既有 215 例单测全绿；`gate2-real-project.mjs` 的 26 项按新口径仍全绿。
4. **可复算**：把 `criteria/run` 事件的 argv、exitCode、head_sha 贴进证据，任何人按同一 HEAD 重跑能得到同结论。

## 8. 迁移说明（对存量项目的影响）

| 项目状态 | 升级后的表现 | 需要做什么 |
|---|---|---|
| 已 verified（v8 之前） | 仍 verified，标「历史验收（无执行）」 | 不需要动。想补执行就补，补了角标消失 |
| review / done 未验收 | 验收时必须跑一次判据 | 无：QA 会话按新技能卡做 |
| 未声明 criteria | `criteria_run` 回 `CRITERIA_NOT_DECLARED` | PM 在 `project.json` 加 `criteria[]`（一次性，2 分钟） |
| 代码类门禁 | 改为要求「关联切片已验证」 | 已验收的切片不受影响；review 切片需先验收 |

> 与修复计划里那条风险（「解冻后所有门禁突然全红」）的关系：本 ADR 把硬门槛从「命令证据」换成「切片已验证」，**存量全红的风险反而消失** —— 已 verified 的不用重跑，未 verified 的本来就该走验收。

## 9. 未决问题

| # | 问题 | 建议 |
|---|---|---|
| U1 | 单批配额 N | 5（先小后大，按实际耗时调） |
| U2 | 熔断阈值 | 连续 2 个失败即停 |
| U3 | `manualSignRate` 告警线 | 单项目 > 20% 必须复盘 |
| U4 | 执行器超时上限 | 30 分钟（lumio code 档实测上限 526 秒，余量足够） |
| U5 | 是否允许 QA 在新 head 上复用旧执行 | 不允许；必须重跑或显式 adopt 且 head 相等 |

## 10. 一句话

**判据只能由 Host 产生一次，且只在验收签字时被采信；其余一切写入都是 claims。**

