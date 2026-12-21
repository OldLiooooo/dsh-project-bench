# ADR 索引 · Bot 化之后（现行设计基线）

> 口径（2026-12-21）：用户明确「**设计以 Bot 化之后的设计文档为准**」，并授权「**你看着弄**」。
> [ADR-0019](adr-0019-design-baseline-adoption-and-amendments.zh.md) 按此把 **ADR-0009–0018 正式采纳为 v2 设计基线**。原文的 `Proposed` / `建议，待评审` 状态句保留在各自文首，作为 2026-12-19 的原始记录；文首另有 2026-12-21 的现行状态注。
> **设计采纳 ≠ 实现/验证通过**：实现/验证状态见 [bot-delivery-progress.zh.md](../implementation/bot-delivery-progress.zh.md)（5/48 已验证）与 [bot-delivery-report.zh.md](../implementation/bot-delivery-report.zh.md)（P0 后真机暂停）。
> Bot 化之前的设计与已被取代的 Bot 草案在 [docs/archive/](../archive/)，只作历史追溯。

## 现行 ADR（设计基线）

| ADR | 标题 | 现行状态（2026-12-21） | 说明 |
|---|---|---|---|
| [ADR-0009](adr-0009-bot-engineering-control-and-memory.zh.md) | Bot 工程团队、SQLite 记忆与证据驱动控制（v2 实现规格） | **Accepted（v2 设计基线，ADR-0019）**；实现 Partial；验证未真机 | 底座与统一规格；**统一取代**已归档的 ADR-0007（Bot 工程控制 v2）与 ADR-0008（Bot 记忆） |
| [ADR-0010](adr-0010-bot-channels-schedules.zh.md) | Bot 频道 / 群聊 / 日程 | **Accepted v1**（2026-12-19）；§4/§8 修订见 ADR-0019 D2 | 频道、群聊、日程；原由任务书提出的两处修订现正式由 ADR-0019 采纳 |
| [ADR-0011](adr-0011-bot-delivery-assurance.zh.md) | 按完整交付链验收 Bot 团队，而不以模块通过代替系统可用 | **Accepted（设计基线，ADR-0019）** | 交付保障组入口；下含 0012–0018，逐篇可分别引用 |
| [ADR-0012](adr-0012-memory-consistency.zh.md) | 以实际读取版本审核记忆，按职责组装上下文 | **Accepted（设计基线，ADR-0019）** | 记忆一致性：readRef、CAS、归档与换任 |
| [ADR-0013](adr-0013-run-workspace.zh.md) | 执行前证明工作树归属，按真实写入位置互斥 | **Accepted（设计基线，ADR-0019）** | 工作树绑定、真实 cwd、租约与交接 |
| [ADR-0014](adr-0014-delivery-provenance.zh.md) | 把验收、构建与发布验证绑定到具体版本 | **Accepted（设计基线，ADR-0019）** | verificationId / integrationId / buildId / deploymentId / postCheckId |
| [ADR-0015](adr-0015-intent-and-approval.zh.md) | 批准只适用于当时的任务版本和有效范围 | **Accepted（设计基线，ADR-0019）** | 意图 revision、决策有效期与重检 |
| [ADR-0016](adr-0016-wake-correlation.zh.md) | 按原始投递关联回复，日程触发与任务完成分开记账 | **Accepted（设计基线，ADR-0019）** | 回复归属、投递回执、日程 |
| [ADR-0017](adr-0017-shared-capacity.zh.md) | 跨项目按共享资源限流，确认停止后再释放 | **Accepted（设计基线，ADR-0019）** | 共享容量、停止证明、费用与磁盘 |
| [ADR-0018](adr-0018-recovery-and-migration.zh.md) | 恢复项目时先核对身份与外部结果，再恢复写入 | **Accepted（设计基线，ADR-0019）** | 恢复、迁移、备份与只读核对 |
| [ADR-0019](adr-0019-design-baseline-adoption-and-amendments.zh.md) | 采纳 Bot 化设计基线，并正式修订 ADR-0009 §13/14、ADR-0010 §4/8 | **Accepted（设计基线裁决，2026-12-21）** | 记录用户授权；D1 采纳 0009–0018 为设计基线；D2 两处修订正式生效；实现/验证状态不动 |
| [ADR-0020](adr-0020-t32-preset-native-tool-allowlist.zh.md) | T32 受限 Worker 用 preset 级原生工具根 allowlist，而非 Agent 级 inherited restrict | **执行侧技术决策（2026-12-21，含 R12/R13/R14/R15/R16 补充）**：安装版源码复核 + P1修复前真机：隔离组件 R01–R09、R12 普通正例、R13 恢复约束、R14 guard 注入、R15 正式统一派单通过；R16 正常完成与取消/DSH 释放真实验证；P1 修复后当前版已重跑 R12–R16 五探针与 P1 卸载 attempt7，全部通过；T32 全矩阵未完成、非生产放行 | 采用方案 A；统一派单对显式 `execution.restrictedWrite=1` 改为 runtime-attested opt-in（默认不启用）；R12 普通对照与 R16 取消/DSH 释放已真机通过；R14 其余故障类型、R16 强杀/崩溃/重启 held-orphan 与独立 QA 未完成 |

**已采纳的设计基线就是上面这组。** 设计已被采纳只表示“设计以它为准”，不代表实现通过验收：最新口径仍是 **5 项已验证 / 43 项未达最终状态**；本轮经用户批准执行了隔离 T32 组件探针、R15 正式统一派单、R16 取消/DSH 释放、R12 普通正例对照与 R13 恢复约束、R14 guard 故障注入夹具，其他真实 DSH/CUA/UI 验证仍需逐项授权；受限写仅为显式项目 opt-in 的 runtime-attested 候选，其他自动能力保持关闭。实现与验收状态只看 [bot-delivery-progress.zh.md](../implementation/bot-delivery-progress.zh.md)、[bot-delivery-report.zh.md](../implementation/bot-delivery-report.zh.md) 与 [证据索引](../evidence/t32-surface-correction-20261221/README.md)。

## 配套（Bot 之后，非 ADR）

| 文档 | 状态 | 说明 |
|---|---|---|
| [Bot 统一迭代方案](../design/bot-unification-plan.zh.md) | 待评审 | PM 是项目职位、Bot 是成员；被 ADR-0011 引用为任职模型 |
| [ADR-0009 端到端验收清单](../workbench-dsh-e2e-checklist.zh.md) | 验收清单 | 真实 DSH 端到端逐项核对用 |
| [受限写 worker 预置落地计划](../implementation/restricted-worker-preset-plan.zh.md) | 待实现 | 对应 ADR-0013 / T32 的一个允许方案 |
| [Bot 交付总计划](../implementation/bot-delivery-master-plan.zh.md) · [进度](../implementation/bot-delivery-progress.zh.md) · [报告](../implementation/bot-delivery-report.zh.md) | 执行记录 | 任务书/进度/自评报告，**不是设计合同，也不是放行批准** |

## 已归档（不再作为现行设计依据）

| 文档 | 归档位置 | 原因 |
|---|---|---|
| ADR-0001–0007（v1，含 0007 项目指令） | [archive/pre-bot-v1/](../archive/pre-bot-v1/) | Bot 化前的 v1 设计 |
| ADR-0007：Bot 化软件工程团队与证据驱动的工程控制（v2 稿） | [archive/superseded-bot-drafts/](../archive/superseded-bot-drafts/) | 已被 ADR-0009 统一取代 |
| ADR-0008：Bot 记忆 | [archive/superseded-bot-drafts/](../archive/superseded-bot-drafts/) | 已并入 ADR-0009 |
| v1 设计提案 / 施工图 / 设计逻辑 / UI 架构 / 契约 / 实现笔记 / 旧交接 | [archive/pre-bot-v1/](../archive/pre-bot-v1/) | Bot 化前的 v1 设计或实施记录 |

> 历史上曾有 **两个 ADR-0007**（`adr-0007-project-notes` 与 `adr-0007-bot-engineering-control-v2`）。两者均已归档；现行编号从 ADR-0009 开始，不再引用旧编号指代现行设计。
