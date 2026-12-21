# 文档地图（docs/）

> 最后校对：2026-12-21。
> **设计口径：以 Bot 化之后（2026-12-19 起，ADR-0009 起）的设计文档为准。** 2026-12-21 晚 [ADR-0019](adr/adr-0019-design-baseline-adoption-and-amendments.zh.md) 把 ADR-0009–0018 正式采纳为 **v2 设计基线**（设计层；实现/验证状态不动）。
> Bot 化之前的设计与已被取代的 Bot 草案都在 [archive/](archive/)，只作历史追溯，**不是现行设计或验收依据**。
> 本次清理的复审记录：[文档一致性清理与复审报告（2026-12-21）](implementation/doc-consistency-review-20261221.zh.md)。

## 1. 现行设计（先看这里）

| 位置 | 是什么 | 现行状态（2026-12-21） |
|---|---|---|
| [adr/README.md](adr/README.md) | **ADR 索引**：ADR-0009–0020 的标题、状态与关系 | 入口 |
| [adr/adr-0009-bot-engineering-control-and-memory.zh.md](adr/adr-0009-bot-engineering-control-and-memory.zh.md) | v2 实现规格：Bot 团队、SQLite 记忆、证据驱动控制 | **Accepted（设计基线，ADR-0019）**；实现 Partial |
| [adr/adr-0010-bot-channels-schedules.zh.md](adr/adr-0010-bot-channels-schedules.zh.md) | Bot 频道 / 群聊 / 日程 | Accepted v1；§4/§8 修订见 ADR-0019 D2 |
| [adr/adr-0011-bot-delivery-assurance.zh.md](adr/adr-0011-bot-delivery-assurance.zh.md) | 交付保障组入口；下含 ADR-0012–0018 | **Accepted（设计基线，ADR-0019）** |
| [adr/adr-0019-design-baseline-adoption-and-amendments.zh.md](adr/adr-0019-design-baseline-adoption-and-amendments.zh.md) | 设计基线采纳 + 两处修订的正式记录（用户授权） | **Accepted（设计基线裁决）** |
| [adr/adr-0020-t32-preset-native-tool-allowlist.zh.md](adr/adr-0020-t32-preset-native-tool-allowlist.zh.md) | T32 根因纠偏：专用 preset 用原生 root allowlist 限定声明与调用（不是 Agent 级 inherited restrict） | **执行侧技术决策（2026-12-21，含 R12/R13/R14/R15/R16 补充）**；P1 修复后当前版已重跑 R12–R16 五探针与 P1 卸载 attempt7 全部通过；隔离真机组件 R01–R09、R12 普通正例、R13 恢复约束、R14 guard 故障注入、R15 正式统一派单通过，R16 正常完成与取消/DSH 释放已验证，T32 全矩阵未完、非生产放行 |
| [design/bot-unification-plan.zh.md](design/bot-unification-plan.zh.md) | Bot 统一迭代方案：PM 是职位、Bot 是成员 | 待评审（配套方案） |
| [workbench-dsh-e2e-checklist.zh.md](workbench-dsh-e2e-checklist.zh.md) | ADR-0009 端到端验收清单 | 验收清单 |

**设计基线已采纳 ≠ 实现/验证通过**：ADR-0019 只动设计层。现行进度仍是 **5 项已验证 / 43 项未达最终状态**；本轮经授权执行隔离 T32 组件探针（R01–R09）、正式统一派单（R15）、R16 取消/DSH 释放、R12 普通正例对照与 R13 恢复约束、R14 guard 故障注入夹具，均使用真实 DSH + 正式插件/受限 preset + 假 provider。受限写仅为显式 `execution.restrictedWrite=1` 项目的 runtime-attested opt-in 候选（默认不启用、非生产放行），其他真实 DSH/CUA/UI 验证仍需逐项授权，其他自动能力保持关闭。「已实现待验 / 单测通过」是实现状态，不是验收通过。T32 最新证据见 [本轮索引](evidence/t32-surface-correction-20261221/README.md)。

## 2. 实施与状态（Bot 之后）

| 文档 | 内容 |
|---|---|
| [bot-delivery-master-plan.zh.md](implementation/bot-delivery-master-plan.zh.md) | 48 张工单的总计划/任务书（不是设计合同，也不是放行批准） |
| [bot-delivery-progress.zh.md](implementation/bot-delivery-progress.zh.md) | 48 项实施进度（唯一进度表；执行口径见文首） |
| [bot-delivery-report.zh.md](implementation/bot-delivery-report.zh.md) | 实施与自主验收报告（含审计后口径、限制与未做项） |
| [bot-delivery-remediation-plan.zh.md](implementation/bot-delivery-remediation-plan.zh.md) | 风险优先的整改行动计划 |
| [bot-unification-p0-handoff.zh.md](implementation/bot-unification-p0-handoff.zh.md) · [i1-i4](implementation/bot-unification-i1-i4-handoff.zh.md) · [reliability](implementation/bot-unification-reliability-handoff.zh.md) | Bot 统一迭代的交接记录 |
| [restricted-worker-preset-plan.zh.md](implementation/restricted-worker-preset-plan.zh.md) | T32 受限写 worker 预置的旧计划；最新状态以 ADR-0020 与本轮证据为准（A 已落地，全项未通过） |
| [pm-handover-template.zh.md](implementation/pm-handover-template.zh.md) | PM 交接的 10 节模板（运行时用） |

## 3. 证据、研究、指南

| 位置 | 内容 |
|---|---|
| [evidence/](evidence/) | 审计后证据索引、宿主能力探针、真机验收记录、[2026-12-20 事故范围复核](evidence/dsh-home-incident-20261220/incident-scope.zh.md) |
| [research/](research/) | 调研资料（不是设计，不作为契约） |
| [dsh-plugin-guide.zh.md](dsh-plugin-guide.zh.md) | DSH 插件开发与发布指南 |
| [plugin-capability-boundary.zh.md](plugin-capability-boundary.zh.md) · [plugin-project-pitfalls-dryrun.zh.md](plugin-project-pitfalls-dryrun.zh.md) · [lumio-git-ci-postmortem.zh.md](lumio-git-ci-postmortem.zh.md) | 背景分析与复盘（非设计） |

## 4. 归档（历史，不作为现行依据）

| 位置 | 内容 |
|---|---|
| [archive/pre-bot-v1/](archive/pre-bot-v1/) | **Bot 化前的 v1 设计与实施记录**：ADR-0001–0007（v1）、v1 设计提案/施工图/设计逻辑/UI 架构、v1 契约与实现笔记、旧计划/审计/交接 |
| [archive/superseded-bot-drafts/](archive/superseded-bot-drafts/) | 已被 ADR-0009 取代的 Bot 草案：ADR-0007（Bot 工程控制 v2 稿）、ADR-0008（Bot 记忆） |
| [archive/memory-design-v1/](archive/memory-design-v1/) | 2026-11-11 记忆机制初版 |
| [archive/README-bilingual-20261208.md](archive/README-bilingual-20261208.md) | 2026-12-08 的双语 README 快照 |

## 5. 维护约定

- 设计口径冲突时，以 [adr/](adr/) 的现行 ADR 为准；归档文档不得被引作现行依据。
- 改 ADR 的状态、结论或数字，要在本文或 [adr/README.md](adr/README.md) 同步；不要改归档文档。
- 旧文档里的数字（工具/表/触发器/测试数）是当时的快照，**不再要求与今天的代码一致**。当前 README 的计数用 `node workbench/scripts/check-doc-counts.mjs` 校验。
