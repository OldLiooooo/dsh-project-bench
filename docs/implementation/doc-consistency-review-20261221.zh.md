# 文档一致性清理与复审报告（2026-12-21）

> **后续（2026-12-21 晚）**：用户回复「你看着弄」后，A1/A2 已按授权由 [ADR-0019](../adr/adr-0019-design-baseline-adoption-and-amendments.zh.md) 裁决，B1/B2 已处理，见 §6。§1–§5 保留为裁决前的复审快照。
>
> 范围：`docs/`、`README.md`、`README.en.md`、三处代码注释、`workbench/scripts/check-doc-counts.mjs`。
> 只是文档整理与校验，不改生产逻辑、不重跑功能测试、不 commit。复审结论以 [docs/README.md](../README.md) 与 [docs/adr/README.md](../adr/README.md) 为入口。

## 0. 结论

按 2026-12-21 用户口径 —— **设计以 Bot 化之后的设计文档为准，历史文档放回历史的位置** —— 做了三件事：

1. **现行 ADR 收敛到 [docs/adr/](../adr/)**：ADR-0009–0018 共 10 篇 + 索引。正文未改，只有随目录移动的链接路径更新。
2. **历史文档归档**：47 个文件移入 [docs/archive/pre-bot-v1/](../archive/pre-bot-v1/)（v1 设计、ADR-0001–0007、契约、旧计划/审计/交接）与 [docs/archive/superseded-bot-drafts/](../archive/superseded-bot-drafts/)（被 ADR-0009 取代的 0007-v2、0008）。每篇文首加归档横幅，说明“不是现行依据”。
3. **重建文档入口并复审**：新增 [docs/README.md](../README.md)、[docs/adr/README.md](../adr/README.md)；更新中英 README 的设计口径、事实源位置、模块数与旧测试数字、链接。

**清理后**：现行文档（不含 archive）相对链接 **0 断链**；`check-doc-counts.mjs` 从 **FAIL（6 处漂移）** 变为 **PASS**。仍然存在的不是“文档打架”，而是两项需要项目负责人拍板的**状态/权限**问题和几项已记录的快照残留，见 §4。

## 1. 清理前的冲突（复审发现）

| # | 清理前的事实 | 处理 |
|---|---|---|
| F1 | **两个 ADR-0007**：`docs/implementation/adr-0007-project-notes.zh.md`（v1）与 `docs/adr-0007-bot-engineering-control-v2.zh.md`（Bot 草案）同号；另有 `adr-0008-bot-memory` 仍混在现行目录 | 两者都归档；现行 ADR 从 `docs/adr/adr-0009` 起，不再使用旧编号 |
| F2 | **两套模型打架**：v1 的 `workbench-design-logic` / `workbench-architecture-v1` / `workbench-ui-architecture-v1` / `project-workbench-design` 写的是 `Project → Stage → Slice → Task`、24 张表、几十个工具；Bot 化后 ADR-0009 / 0011–0018 是 `DeliveryUnit` 四轴 + `WorkItem → Assignment → Run`、v19 schema | 四篇 v1 设计整体归档；现行入口只指向 ADR-0009 起 |
| F3 | 现行 ADR 分散在 `docs/` 与 `docs/implementation/`，且与已被 0009 取代的草稿混放 | 10 篇现行 ADR → `docs/adr/`；0007-v2、0008 → `archive/superseded-bot-drafts/`；`bot-unification-plan` → `docs/design/` |
| F4 | README 写「唯一事实源 `.project/project.db`」——那是 v1 的旧位置；现行默认是 `$DSH_HOME/storages/project-workbench/<workspaceKey>/project.db`（v1 设计逻辑 §决策 1 已写明，但 README 没跟上） | 中英 README 与 ASCII 图已改；`.project/exports` 才是工作区内导出投影 |
| F5 | README 的旧数字：host 模块 56（实测 60）、单测 120 例、UI 9/9、实例脚本 8/8；`check-doc-counts` 实跑 **FAIL，6 处漂移** | 都按 [证据索引](../evidence/bot-delivery-audit-followup-20261221/README.md) 改到 2026-12-21；`check-doc-counts` 改为只校验仍现行的 README（旧设计逻辑的 7 条断言随归档停用）→ PASS |
| F6 | 移动前全量相对链接：444 条中 **107 条断**（非归档 22 条、旧 archive 85 条） | 按旧→新路径重写；清理后现行文档 0 断链（见 §3） |
| F7 | ADR-0009 §20「实现与验证台账」是 2026-12-19 的快照：396 tests / schema v12 的表述，和今天的 582 测试、schema v19 对不上 | **不改 ADR 原文**（它自带日期，属快照不是现行数字）；记录为“引用需带日期”，见 §4-B1 |

## 2. 做了什么

### 2.1 现行（权威）文档

- [docs/adr/README.md](../adr/README.md)：ADR 索引、逐篇状态、配套文档、已归档清单。
- [docs/adr/adr-0009 … adr-0018](../adr/)：10 篇现行 ADR（设计口径的唯一来源）。
- [docs/design/bot-unification-plan.zh.md](../design/bot-unification-plan.zh.md)：Bot 化后的配套方案（待评审）。
- [docs/workbench-dsh-e2e-checklist.zh.md](../workbench-dsh-e2e-checklist.zh.md)：ADR-0009 端到端验收清单。
- [docs/README.md](../README.md)：文档地图 —— 现行 / 实施 / 证据 / 研究 / 归档的边界与权威顺序。
- [docs/implementation/](../implementation/)：`bot-delivery-*`、`bot-unification-*handoff`、`restricted-worker-preset-plan`、`pm-handover-template`（9 篇实施记录）。

### 2.2 归档

| 归档位置 | 数量 | 内容 |
|---|---|---|
| [docs/archive/pre-bot-v1/](../archive/pre-bot-v1/) | 34 + README | 4 篇 v1 设计（含 `workbench-design-logic`）、ADR-0001–0007（7）、v1 契约/实现笔记/交付说明（4）、旧计划审计缺陷记录（7）、旧交接（12） |
| [docs/archive/superseded-bot-drafts/](../archive/superseded-bot-drafts/) | 2 + README | `adr-0007-bot-engineering-control-v2`、`adr-0008-bot-memory`（原文自己写明“已被 ADR-0009 取代”） |
| docs/archive/memory-design-v1/ | 原样 | 2026-11-11 记忆机制初版（原来就在 archive） |
| docs/archive/README-bilingual-20261208.md | 原样 | 旧双语 README 快照 |

- 36 篇归档文档文首统一加了「**历史文档（2026-12-21 归档）**」横幅，写明不再作为现行设计/验收/实现依据。
- 归档不改正文结论；只做两类机械修订：加横幅、把相对链接改到新位置。旧数据与旧日期原样保留（历史就该是旧数字）。
- 未归档：`pm-handover-template`（运行时模板）、`docs/research/**`（研究≠设计）、`docs/evidence/**`（证据）、`docs/dsh-plugin-guide.zh.md` 与三篇背景分析。

### 2.3 机械修订（校验/引用）

- `workbench/scripts/check-doc-counts.mjs`：停用处已归档设计逻辑的 7 条计数断言，保留 README 中英两条 `host 模块数`。实测通过。
- 代码注释里的旧文档路径：`workbench/host/project-defaults.js`、`3d-tree/web/projection.js`、`workbench/presets/project-task.md`。
- 旧路径引用（已随之改到 archive）：`docs/lumio-git-ci-postmortem.zh.md`、`docs/plugin-capability-boundary.zh.md`、`docs/plugin-project-pitfalls-dryrun.zh.md`、`docs/research/governance-mechanism-comparison.zh.md`；并修了 `docs/research/tencentdb-agent-memory.zh.md` 一个指向自身 `docs/research/sources/` 的重复路径。
- README（中/英）：文档口径声明、关键文档区、DB 位置、host 模块数 60、单测 64 文件 582/582 · 2026-12-21、UI 26/26、实例脚本 10/10，并在测试表下注明 2026-12-21 结果来自证据索引、`instance-http --strict` 等真机项未跑不算通过。

## 3. 验证

| 检查 | 清理前 | 清理后 |
|---|---|---|
| 相对链接（docs + 根 README，自写 link checker；只读、临时脚本） | 444 条，断 107（非归档 22，旧 archive 85） | 641 条（含本报告），断 85 —— **全部是清理前就坏的旧 archive**（`README-bilingual-20261208.md` 70 条 + `memory-design-v1/` 15 条）；**非归档 0 断，新归档 0 断** |
| `node workbench/scripts/check-doc-counts.mjs` | FAIL（6 处漂移：60 工具 / 28 表 / 22 触发器 / 42-23-14 可见数 / 257-594 catch / host 60 模块和 README） | **PASS**（2 条规范句与实测一致，exit 0） |
| `node --check`（改过的 3 个 JS） | — | 3 个均 exit 0 |
| 现行 ADR / 旧 ADR 位置 | docs 顶层 11 篇 ADR + implementation 8 篇 = 分散（含旧 0001–0008 与两个 0007） | `docs/adr/` 10 篇（0009–0018）+ 索引；旧 ADR 全在 archive，无现行效力 |
| `git status --porcelain` | 150 条（44 tracked modified、106 untracked） | 184 条（52 modified、98 untracked、34 deleted=被移动的 tracked 文件）；**未 commit、未 reset、未 clean** |

没有重跑 582 个功能测试：本轮只改文档、注释与一个文档计数脚本，不属于行为变更；上一轮 2026-12-21 17:52 的离线全量 582/582 与真机“暂停”结论保持原样。

## 4. 重新审查：清理后仍存在的问题

### A. 需要项目负责人拍板（不是整理能解决的）

- **A1 设计“口径”≠“批准”。** [ADR-0009](../adr/adr-0009-bot-engineering-control-and-memory.zh.md) 仍是 **Proposed（待项目方批准）**、实现 Partial；[ADR-0011–0018](../adr/adr-0011-bot-delivery-assurance.zh.md) 仍是「**建议，待评审**」；只有 ADR-0010 是 Accepted。但 48 项实施与 582 个离线测试已按这些文本在做。请明确：**批准它们作为合同 / 允许按拟议试用 / 退回**。在明确之前，报告和进度里的「已实现待验」不得读成「设计已批准」。
- **A2 任务书在改 ADR。** [bot-delivery-master-plan.zh.md](../implementation/bot-delivery-master-plan.zh.md) 第 49 行写「**修订** ADR-0009 §13/14 的适用范围」「**修订** ADR-0010 §4/8」；但 ADR-0010 是 Accepted，ADR-0011 明说「**冲突处须评审通过后才替代旧条款**」。任务书没有这个权限。请裁决这是“对已批准条款的解释”（应补一份 ADR 修订记录）还是删掉「修订」措辞；在裁决前，这两处按 **未决冲突** 记账，不得按任务书静默改 Accepted 合同。

### B. 已记录、不影响“以 Bot 后文档为准”的口径

- **B1** ADR-0009 §20 的实现台账停在 2026-12-19（396 tests / 当时的 schema 编号）。它是日期化快照，不是现行数字；**引用实现状态请看 [bot-delivery-progress.zh.md](../implementation/bot-delivery-progress.zh.md) / [bot-delivery-report.zh.md](../implementation/bot-delivery-report.zh.md) / [证据索引](../evidence/bot-delivery-audit-followup-20261221/README.md)**（最新离线 64 文件 582/582，2026-12-21）。下次修订 ADR-0009 时一起补。
- **B2** README 的 DSH 版本写 `>= 0.2.2-rc.1`，而 [workbench/package.json](../../workbench/package.json) 的 `engines.dsh` 是 `^0.3.0-rc.1`。版本下限不一致，留给发布负责人统一（本轮未改，避免猜测哪个是对的）。
- **B3** 旧 archive 的 85 条断链（`memory-design-v1`、`README-bilingual-20261208.md`）是它们归档前就存在的快照引用；归档不维护外链。新归档 0 断链。
- **B4** `docs/research/governance-facts/*` 与 `docs/research/dsh-ui-extension-audit.zh.md` 正文里还有旧路径/旧数字（研究快照，非设计）。按用户口径它们不是权威，未逐字改。
- **B5** 本轮没有把项目运行时的工单/证据/时间线“补录”进 `project.db`；项目库仍是上一轮看到的状态。这里只整理文件。
- **B6** `3d-tree/` 仍按 `<root>/.project/project.db` 找库（`3d-tree/server.mjs:79` 等）；默认 home 模式下库在 `$DSH_HOME/storages/project-workbench/<workspaceKey>/`，要显式 `--db <project.db>` 才读得到。本轮只改文档，没有改 3d-tree 代码；README 的 3d-tree 一行仍描述旧的 `.project/project.db` 默认值。

## 5. 复审意见

- **文档层面的“新旧打架”已消除**：现行 ADR 只有一组（`docs/adr/adr-0009–0018`），文件入口唯一（`docs/README.md` → `docs/adr/README.md`）；历史文档全部在 `docs/archive/` 且首行声明不再有效。
- **不能据此说设计已批准**：A1/A2 仍未决。下一步只需你回答这两题；其余按已记录处理。
- 复算方法：`python` 临时 link checker（本轮用，已删）+ `node workbench/scripts/check-doc-counts.mjs`；原始数字见 §3。

## 6. 后续裁决与处置（2026-12-21 晚）

用户 2026-12-21 回复「**你看着弄**」——授权按 Bot 化设计文档处理上节待决项。已做的事：

| 项 | 处置 |
|---|---|
| A1 状态悬空 | 新增 [ADR-0019](../adr/adr-0019-design-baseline-adoption-and-amendments.zh.md)（Accepted，设计基线裁决）：ADR-0009 由 Proposed → **Accepted（v2 设计基线）**；ADR-0011–0018 由「建议，待评审」→ **Accepted（设计基线）**；ADR-0010 的 Accepted v1 不变。原文状态句作为 2026-12-19 原始记录保留，10 篇 ADR 文首加 2026-12-21 状态注。[docs/adr/README.md](../adr/README.md) 与 [docs/README.md](../README.md) 同步。**只在设计层：实现/验证状态不动**——5/48、P0 后真机暂停、自动能力关闭原样。 |
| A2 任务书改 ADR | ADR-0019 D2 按 ADR-0011 的程序把两处修订**正式采纳**：① ADR-0009 §13/14 —— 不可逆/应由人决定事项不因超时默认继续；同输入复用仅限同一有效校验轮次内幂等，绝不跨部署复用。② ADR-0010 §4/8 —— 分发、收件、最终回复、任务完成分开记账；取消按第一条文字认领。已在这两节标题下与原文嵌套注；[master plan](../implementation/bot-delivery-master-plan.zh.md#L49) 的「修订」加注改为引用 ADR-0019，任务书不再单方面改 ADR。 |
| B1 §20 台账快照 | ADR-0009 §20 前加 2026-12-21 口径更新注：原文是 12-19/20 快照；现行看 progress/report/证据索引（最新离线 64 文件 582/582，2026-12-21；真机未完成）。 |
| B2 版本下限 | 中英 README 的 DSH 下限与徽章从 `>= 0.2.2-rc.1` 对齐为 `>= 0.3.0-rc.1`（以 [workbench/package.json](../../workbench/package.json) 的 `engines.dsh: ^0.3.0-rc.1` 为准）。 |
| B6 3d-tree 旧路径 | **未修**（只记录）：`3d-tree/server.mjs:79` 等仍按 `<root>/.project/project.db` 找库；默认 home 模式下需 `--db`。属独立工具代码，不在本轮文档裁决内。 |
| B3/B4/B5 | 不变：旧 archive 85 断链不维护；research 是快照不逐字改；未把工作补录进 project.db。 |

**裁决边界**：ADR-0019 采纳设计基线 ≠ 实现/验证通过；不放行、不恢复真实 DSH/CUA、不改任何生产逻辑。用户若不同意某条，按 ADR-0011/ADR-0019 的程序发新 ADR 修订，历史保留可追溯。
