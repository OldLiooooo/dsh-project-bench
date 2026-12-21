# Bot 化前（v1）文档归档 · 2026-12-21

> **这是历史归档，不是现行设计。** 现行设计以 [../../adr/README.md](../../adr/README.md)（ADR-0009 起）为准；完整文档地图见 [../../README.md](../../README.md)。

为什么在这里：2026-12-21 用户决定 —— **设计以 Bot 化之后的设计文档为准，历史文档放回历史的位置**。Bot 化（2026-12-19，ADR-0009 起）之前的 v1 设计、契约、实施记录整体移到这里，只作追溯；内容未改写，仅在文首加了归档横幅、并把指向被移动文件的相对链接改成新位置。

## 为什么它们会“打架”

- v1 的模型是 `Project → Stage → Slice → Task/Session → 文档/决策/证据/验收`；Bot 化后（ADR-0009 / 0011–0018）是 `DeliveryUnit` 四轴 + `WorkItem → Assignment → Run` + 工作树绑定 + 版本化证据。同一件事有两套说法。
- v1 文档里的数字（表数、工具数、触发器数、单测数）是 2026-11 的快照，和 Bot 化后的 schema v19 对不上。
- v1 有 `adr-0007-project-notes`，Bot 草案也有 `adr-0007-bot-engineering-control-v2` —— **同一个 ADR 编号有两篇**。两者都归档，现行 ADR 从 `docs/adr/adr-0009` 起。

## 清单

### v1 设计（4）
| 文件 | 原位置 |
|---|---|
| [project-workbench-design.zh.md](project-workbench-design.zh.md) | docs/ |
| [workbench-architecture-v1.zh.md](workbench-architecture-v1.zh.md) | docs/ |
| [workbench-ui-architecture-v1.zh.md](workbench-ui-architecture-v1.zh.md) | docs/ |
| [workbench-design-logic.zh.md](workbench-design-logic.zh.md) | docs/ |

### v1 ADR（7）
| 文件 | 原位置 |
|---|---|
| [adr-0001-checker-trust-model.zh.md](adr-0001-checker-trust-model.zh.md) | docs/implementation/ |
| [adr-0002-transaction-compensation.zh.md](adr-0002-transaction-compensation.zh.md) | docs/implementation/ |
| [adr-0003-failure-fencing-scope.zh.md](adr-0003-failure-fencing-scope.zh.md) | docs/implementation/ |
| [adr-0004-pm-session-memory.zh.md](adr-0004-pm-session-memory.zh.md) | docs/implementation/ |
| [adr-0005-pm-rotation.zh.md](adr-0005-pm-rotation.zh.md) | docs/implementation/ |
| [adr-0006-acceptance-bound-execution.zh.md](adr-0006-acceptance-bound-execution.zh.md) | docs/implementation/ |
| [adr-0007-project-notes.zh.md](adr-0007-project-notes.zh.md) | docs/implementation/ |

### v1 契约、笔记、交付说明（4）
| 文件 | 原位置 |
|---|---|
| [contracts-v1.zh.md](contracts-v1.zh.md) | docs/implementation/ |
| [implementation-notes.zh.md](implementation-notes.zh.md) | docs/implementation/ |
| [delivery.zh.md](delivery.zh.md) | docs/ |
| [kickoff-implementation-prompt.zh.md](kickoff-implementation-prompt.zh.md) | docs/ |

> 运行时仍在用的 [pm-handover-template.zh.md](../../implementation/pm-handover-template.zh.md) **没有**归档。

### v1 计划、审计、缺陷记录（7）
| 文件 | 原位置 |
|---|---|
| [BACKLOG.zh.md](BACKLOG.zh.md) | docs/implementation/ |
| [business-logic-review.zh.md](business-logic-review.zh.md) | docs/implementation/ |
| [delivery-audit-2026-11-21.zh.md](delivery-audit-2026-11-21.zh.md) | docs/implementation/ |
| [COORDINATION-20261209.zh.md](COORDINATION-20261209.zh.md) | docs/implementation/ |
| [repair-plan-20261209.zh.md](repair-plan-20261209.zh.md) | docs/implementation/ |
| [platform-defect-issues-10-s5-20261206.zh.md](platform-defect-issues-10-s5-20261206.zh.md) | docs/ |
| [platform-defect-issues-26-s4-20261129.md](platform-defect-issues-26-s4-20261129.md) | docs/ |

### v1 交接（12）
| 文件 | 原位置 |
|---|---|
| [handoff-2026-11-14-gate-precheck.zh.md](handoff-2026-11-14-gate-precheck.zh.md) | docs/implementation/ |
| [handoff-2026-11-14-governance-e2e.zh.md](handoff-2026-11-14-governance-e2e.zh.md) | docs/implementation/ |
| [handoff-2026-11-14-live-governance.zh.md](handoff-2026-11-14-live-governance.zh.md) | docs/implementation/ |
| [handoff-2026-11-14-live-instance.zh.md](handoff-2026-11-14-live-instance.zh.md) | docs/implementation/ |
| [handoff-2026-11-14-m0-external-store.zh.md](handoff-2026-11-14-m0-external-store.zh.md) | docs/implementation/ |
| [handoff-2026-11-19-official-commands.zh.md](handoff-2026-11-19-official-commands.zh.md) | docs/implementation/ |
| [handoff-2026-11-20-v4-hardening.zh.md](handoff-2026-11-20-v4-hardening.zh.md) | docs/implementation/ |
| [handoff-2026-11-23-research-role.zh.md](handoff-2026-11-23-research-role.zh.md) | docs/implementation/ |
| [handoff-2026-11-23-role-cards.zh.md](handoff-2026-11-23-role-cards.zh.md) | docs/implementation/ |
| [handoff-2026-11-24-lumio-feedback-v6.3.zh.md](handoff-2026-11-24-lumio-feedback-v6.3.zh.md) | docs/implementation/ |
| [handoff-2026-11-24-v6.6-gate-stage-worktree.zh.md](handoff-2026-11-24-v6.6-gate-stage-worktree.zh.md) | docs/implementation/ |
| [handoff-2026-12-09-pm-rotation.zh.md](handoff-2026-12-09-pm-rotation.zh.md) | docs/implementation/ |

> 归档文件里的相对链接已尽量改为新位置；截断/损坏的历史链接不保证可解析，归档不维护外链有效性。
