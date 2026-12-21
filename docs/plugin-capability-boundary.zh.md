# 能力归属：哪些是本插件的能力，哪些是 lumio 项目自己造的

> 2026-12-09 · 只读盘点（未改 lumio，未改 workbench 代码）。对象：第三代 `lumio`（813 commits，`origin/main` 截至 2026-12-07）与 `workbench` 插件（`@local/dsh-project-workbench` 1.0.0）。
> 本文只回答一个问题：lumio 推进得还行，其中**哪些成绩不是插件的功劳**；这些项目自造的工具与约束里，**哪些应该升格为插件能力**。先不修改，只给归属与顺序。

## 0. 一句话结论

lumio 这段能推得动，主要靠**仓库侧自己造的一套工具链**：`tools/engineering/` 20 个脚本、`.githooks` 的两道钩子、`docs/{decisions,work-items,evidence}` 三件套。插件在其中提供的其实是**过程状态与验收口径**：切片、任务、会话、租约、决策卡、verified。

所以分三句话说：

1. 真实分工是「**插件管过程、仓库管交付**」，但两边**各写一份**、靠人记得同步 —— 这是下一次事故的温床。
2. 项目自造的工具里约**一半是通用件**（发号、认领、收尾对账、交付唯一性、证据编号、判据留痕），换任何项目都要再造一遍 —— 这部分应该收进插件。
3. 另一半（目录不变量、module-map 与 DDL、specs 索引、PR 合并顺序、Gitee 语义）是**领域判据**，留在项目；插件只提供接缝。

还有一句不太好听但必须先说的：**接管之前，插件得先补三个前提** —— 权威搬出工作区、DB 层约束、判据只认机器原文。否则"接管"只是把"靠自觉"换个地方。

## 1. 判定原则（四条，后面所有判断都按它）

| # | 原则 | 含义 | 踩过的反例 |
|---|---|---|---|
| R1 | **下次读者决定权威位置** | 要被 git / CI / 人 review 的（代码、契约、发布记录）留仓库；要被多个会话并发读写、需要 CAS 与租约的（切片、任务、会话、决策）放 DB | 两边各存一份正文，`COUNT_STALE` / `MEMORY_BEHIND` 反复报 |
| R2 | **git 语义不进 DB** | commit / push / PR / merge / check-run 由仓库侧做；插件只存 `external_ref` 与 `hash` | 曾有人提议"把 PR 也搬进 DB"= 重造 GitHub |
| R3 | **判据必须机器可复算** | 插件不生产判据，只负责采信、留痕、拒绝；人只做批准 | `gate/approve` 曾只证明"人点了按钮"，不证明代码能跑 |
| R4 | **一个机制只许一个实现** | 项目已有且跑通的，插件要么接过来、要么封成接口，不许两边并行 | 两代收尾工具并存 → 同一主题重复收尾 8 次、同标题 PR 连发 |

## 2. 分层总览

| 层 | 是什么 | 归谁 | 条数 | 处置 |
|---|---|---|---|---|
| **L1** | 插件已经做到的 | 插件 | 10 | 保持，别再往项目里抄一份 |
| **L2** | 项目自造、但换个项目还要再造的**通用件** | **应升格为插件** | 9 | 按优先级接管，项目侧删除旧实现 |
| **L3** | 项目自造、且必须留在项目的**领域判据** | 项目 | 6 | 插件只提供接缝（命令 + 退出码 + 原文归档） |
| **L4** | 谁都做不到，卡在 DSH 平台 | 上游 | 5 | 写进边界，不假装已有 |

> 判断标准很朴素：**把项目换掉，这件东西还要不要重新写一遍？** 要 → L2；不要、但换掉项目就不成立 → L3；插件与项目都写不了 → L4。

## 3. L1：插件已经做到的（这 10 条不必再"项目自造"）

| # | 能力 | 落点 |
|---|---|---|
| 1 | **过程实体与事件流**：切片、任务、会话、文档版本、决策、证据、租约、导出，写操作与 `appendEvent` 同事务，seq 无空洞 | `workbench/host/schema.js`、`db.js` |
| 2 | **verified 状态机**：`done` 与 `verified` 分列；唯一写入路径 `store.verifySlice`；建造者不验收；DB 触发器兜底 | `schema v5`、`BACKLOG.zh.md` B1 |
| 3 | **租约**：按「切片 × 通道」独占，带 TTL 与接替 | `host/leases.js`、`orchestration.js` |
| 4 | **决策卡**：问题 / 选项 / 推荐 / 不返工后果 / 不可逆标记，人批准是唯一出口，不可逆需二次确认 | `project.js`、`http.js` |
| 5 | **门禁**：提交与批准两端校验阶段、集合、版本；批准后冻结 + 导出 + 推进阶段同事务 | 同上 |
| 6 | **导出单向**：DB → `docs/*.md` 带 generated 头，只写不回读 | `export.js`、`indexer.js` |
| 7 | **上下文预算**：L0 400 / L1 300 / L2 900，硬上限 2000，超限降级 | `context.js` |
| 8 | **独立验收会话**：第三个 preset、`kind=qa`、`session_spawn_qa`、自己的离场出口 `session_finish_qa` | v5 + v6.3 |
| 9 | **存活信号**：`last_seen_at` 心跳 + 四档 liveness，stale 自动接替 | v7 |
| 10 | **scope 归因**：spawn 拍 baseline、收工再拍、只算本次改动（`attribution` 三档） | v6.4 |

> 这 10 条是插件的真实资产。要注意的是：**它们都是"过程状态"，没有一条在判断"代码对不对"** —— 那正是 L2 要补的位置。

## 4. L2：项目自造、但应该是插件能力的 9 条

| # | 能力 | 现在谁在做（证据） | 为什么是通用件 | 插件里应该长什么样 | 优先级 |
|---|---|---|---|---|---|
| **A1** | **判据采信**：绿灯的原文进证据，而不是叙述 | lumio `verify.mjs` 四档 + `gate.mjs` + `check-runs.mjs`；插件 `gate_submit` 只收 evidenceIds | 任何项目都要回答"凭什么说它过了" | `evidence_add` 增加 `command` / `exit_code` / `output_hash`；`gate_submit` 硬校验至少一条 `kind=command` 证据；面板显示退出码 | **P0** |
| **A2** | **编号发号器**：WI / EV / DEC | `coordinate.mjs start` 扫全 ref 发号；WI 抢号 3 次（#17），EV 撞号第 9 次（P2-8） | 编号是典型的中心化分配问题，靠"扫一遍再写"必然并发撞号 | DB 内事务发号（序列或 `max+1` 加唯一索引），`evidence_add` 自动发号，冲突即拒并返回已占用者 | **P1** |
| **A3** | **认领与写作用域（路径级）** | `claims.json` 目录级认领（宽认领锁死全仓）；插件 `leases` 是切片级，scope 只比自述 | 多会话并行写同一仓库，是所有项目的共性 | `slice_scope` 支持 glob + 过期；收工按 baseline diff 交集判定（attribution 已有），区分"手工改"与"merge 带入" | **P1** |
| **A4** | **交付尝试唯一性**：一个切片只许一条开放交付链 | `ai-finish --pr`；两代工具并存 → 重复收尾 8 次、同标题 PR 连发、7 条滞留分支 | 幂等收尾是通用需求，不幂等就必然分叉 | `delivery` 实体（slice / branch / pr / head_sha / state）+ 唯一索引「每切片一个 open」；不接管 git，只存引用；提供 `markMerged(sha)` | **P1** |
| **A5** | **收尾对账**：EV 缺失 / 记忆落后 / 计数漂移 | `closeout.mjs` 的 `EV_MISSING` / `MEMORY_BEHIND` / `COUNT_STALE`；宿主 checker 曾被 `.project` 钉红 | 任何项目的"收尾"都要回答"该写的都写了吗" | `project_reconcile` 服务 + 面板"对账"卡片；比对 exports 与 artifacts 的 hash；差异逐条可下钻 | **P1** |
| **A6** | **证据回写**：合并后把 merge sha 写回证据 | 现在靠人补；!72 / !69 的 merge sha 在 EV 里查不到（#21） | 证据与交付物的绑定是通用的追溯需求 | `delivery.markMerged` 自动回写 `evidence.merge_sha`，并落 `delivery/merged` 事件 | **P1** |
| **A7** | **派生视图防漂移**：文档里的数字不许手写 | `check-doc-counts.mjs`（8 条规范句对照实测）；README 里手写数字曾漂移 | 只要导出文档，就会有人手改数字 | 导出段落打 generated 标记 + `doc_check` 比对；手改即报 `DRIFT` | P2 |
| **A8** | **工作树隔离校验** | 主工作树混入他人 188 个文件（`WORKTREE_NOT_ISOLATED`） | 多会话共享工作区是 DSH 的默认形态 | spawn 记录 worktree + 收工校验 cwd 未漂移；不一致直接拒签并给 `git worktree` 命令 | P2 |
| **A9** | **批准人身份** | `decidedBy` 固定字符串 `user`；无 RBAC | 一旦多人/共享实例，追责就断 | 决策卡记录 approver（DSH 用户或凭据 id），面板显示"谁、何时、批了哪一版" | P2 |

**如果只做三条**：A1（判据原文）+ A2（发号）+ A4（交付唯一性）。理由：这三条各自对应一类"每晚都在发生"的损失 —— 假绿、撞号、重复收尾；而且都不依赖平台改造。

**A3 的关键不是加锁，是判定口径**：现在插件已经会拍 baseline 了，缺的是"哪些算我改的"四种形态（上游带入、导出物、陈旧 pattern、删除）。口径不统一，加了路径级锁只会把假阳性放大。

## 5. L3：项目自造、且应该留在项目的 6 条（插件只做接缝）

| # | 能力 | 为什么留项目 | 插件该做什么 |
|---|---|---|---|
| **B1** | **判据编排与本地闸门**：`verify.mjs` 四档（fast / gate / code / full）+ `pre-commit` / `pre-push` | 档位与 `pnpm`、`uv`、镜像能力绑定，换项目就变 | 提供"判据执行器"接口：任意命令 + 超时 + 退出码 + 原文归档；**不内置档位** |
| **B2** | **目录不变量**：`policy.json`（108 目录、95 模块 README、35 必填文件） | 目录结构是项目自己的骨架 | 把 checker 的退出码与原文收进证据；`project_reconcile` 只问"跑过没有"，不问"规则是什么" |
| **B3** | **模块规则**：`checker.mjs` 的 `module-map` 与 DDL、`data_owned` 一致性 | 领域模型，只有项目知道 | 同上：判据原文入库，规则解析留在项目 |
| **B4** | **规格索引**：`specs/index.json` 与生成物 `--check` | 规格体系是项目方法论 | 把"生成物是否落后"的结果当证据 |
| **B5** | **合并语义**：`merge-pr.mjs` 的 review→test→merge、check-run 名字与档位、`PUT merge` 的两个复选框 | GitHub / Gitee 的平台细节，且 R2 明确不进 DB | 存 `external_ref`（PR / check-run id / head_sha）；`delivery` 实体引用它 |
| **B6** | **交付动作**：`ai-finish` 的 commit / push / 建 PR、`codex/` 分支前缀、Gitee 凭据位置 | 凭据与远端账号是环境属性 | 只记"尝试了什么、结果如何、head 是哪个"，并提供幂等键 |

> 一句话：**L3 的判据由项目生产，插件只负责"它真的跑过、结果原文在这"**。这也正是 R3 的落地方式。

## 6. L4：谁都做不到的 5 条（卡在 DSH 平台）

| # | 缺口 | 证据 | 目前绕法 |
|---|---|---|---|
| **C1** | **没有投递前钩子**：会话收工后工具面已关闭，但仍能收到消息并空转 | S5 P0-1；插件只能注入"你已收工"的提示 | 提示层闸 + 投递回执告警 |
| **C2** | **`list_agents` 只有回合级状态**：无 pid / lastHeartbeatAt / startedAt / sessionId | S5 P0-2 实测字段 | 插件自建 `last_seen_at` 心跳 |
| **C3** | **没有 session dispose API** | S5 P2-10、坑位预演 4.5 | 重启对账 + 心跳超时接替 |
| **C4** | **`run_code` 的裸 `fs` 绕过工具层**，沙箱只有 allow-list 没有 deny-list | 坑位预演 §2、`dsh-tools/lib/index.js:463` | 把权威搬出工作区（`~/.dsh/storages/` 实测 EPERM），而不是指望"禁止写" |
| **C5** | **single 槽不可影子覆盖**：覆盖会静默杀掉官方能力 | 坑位预演 3.1、`SlotOwnershipError` | 只加不减，在 list 槽追加 |

## 7. 先别接管：插件"以为自己有、其实没有"的 6 条

> 这一段是给接管者看的。不先把这些补上，L2 迁进来只会把"靠自觉"换个地方。

| # | 以为有 | 实测 | 影响 |
|---|---|---|---|
| **D1** | 单写者 | 只是"单实例"；`.project/project.db` 仍在工作区内，任务会话带 bash + fs write，可直写库 | A2 / A3 / A5 迁进来照样能被绕过 |
| **D2** | DB 层约束 | 唯一索引 2 条；`CREATE TRIGGER` 只有 v5 的两条 `guard_verified_*`；`CHECK(` 仍为 0 | 状态枚举、重复证据、重复 artifact 都不拦 |
| **D3** | 写作用域硬校验 | v6.4 已改为 baseline diff，但上游带入、导出物、陈旧 pattern、删除四种形态未覆盖 | A3 的前提 |
| **D4** | 门禁批准代表质量 | `gate/approve` 只证明人点了按钮 | A1 就是修这个 |
| **D5** | 流程健康指标 | `process_health` 未实现，治理提交占比 / 重复收尾 / 未验收积压无面板 | L2 的效率收益无法度量 |
| **D6** | UI 已验证 | `ui-client.test.mjs` 只验槽位注册与纯函数，浏览器交互靠人眼 | 对账卡片、退出码展示都要真机验收 |

## 8. 如果要做，按这个顺序（只排序，不含排期）

**阶段 0 · 前提（不做完不要迁 L2）**

1. **权威搬出工作区**：`.project/` 从 workspace 移到 `$DSH_HOME/storages/<project>/`（实测 agent 为 EPERM）；工作区只留 `docs/` 导出与 `.project/inbox`。解的正是 D1。
2. **DB 层补约束**：唯一索引（evidence uri、artifact path+kind、doc logical_key）、状态枚举 CHECK。解的正是 D2。
3. **判据三列**：`evidence` 增加 `command` / `exit_code` / `output_hash`。解的正是 D4 的前半。

**阶段 1 · L2 的 P0 / P1**

4. A1 判据采信：`gate_submit` 硬校验至少一条 `kind=command` 证据。
5. A2 发号器：事务内发号，冲突即拒。
6. A4 + A6：`delivery` 实体 + `markMerged` 回写。
7. A5 收尾对账：`project_reconcile` + 面板卡片。
8. A3 scope 四形态补齐（不加锁先补口径）。

**阶段 2 · P2**

9. A7 派生视图防漂移、A8 工作树隔离、A9 approver 身份。
10. D5 `process_health`：治理提交占比、重复收尾、未验收积压 —— 没有它就无法判断"接管"到底有没有省时间。

## 9. 每条接管的门槛（Definition of Ready）

| 门槛 | 说明 |
|---|---|
| **有实体** | 能在 DB 里找到一个承载它的表 + 唯一索引，而不是又一个脚本 |
| **有失败路径用例** | 拒签、越界、撞号、重复收尾、上游带入，各自一条；只测 happy path 不算 |
| **单向绑定** | 插件只存 `external_ref` 与 `hash`，正文留在仓库（R1 / R2） |
| **旧实现要被删掉** | 迁移带清扫：新入口上线后，旧脚本改重定向或删除，不能并存（R4） |
| **真项目跑过一轮** | 除 `gate2-real-project.mjs` 之外，至少一个真实仓库从开工到合并走完 |

## 10. 明确不要做的（沿用本仓库既有结论）

- ❌ 不把 git / PR / check-run 搬进 DB（R2）。
- ❌ 不让 DB 成为唯一权威后再导出给人看 —— 不可 review 的权威出事故时无法复盘。
- ❌ 不在同一条约束上两边各写一份、靠"记得同步"维持（`COUNT_STALE` / `MEMORY_BEHIND` 全出自这个模式）。
- ❌ 不在 §12.2 十条硬规则落地前继续扩写设计文档 —— 文档先行会把"设计过"误当"已实现"。

## 11. 附录：lumio 侧自造构件逐个归属

> 共 20 个 `tools/engineering/*.mjs` + 2 个钩子 + `policy.json` + 文档三件套。这一张表回答"到底哪些工具是项目造的"。

| 构件 | 作用 | 归属 |
|---|---|---|
| `verify.mjs` | 四档验证编排，唯一本地验证入口 | L3-B1（插件做执行器与归档） |
| `gate.mjs` | 快速闸（gate 档） | L3-B1 |
| `checker.mjs` | 目录、模块 README、必填文件不变量 | L3-B2 / B3 |
| `integrity.mjs` | 一致性与完整性检查 | L3-B3 |
| `closeout.mjs` | 收尾对账（EV 缺失 / 记忆落后 / 计数漂移） | **L2-A5** |
| `coordinate.mjs` | 认领、编号分配、写范围锁 | **L2-A2 + A3** |
| `ai-finish.mjs` | 唯一交付入口（commit / push / 建 PR） | L3-B6（回报 A4 / A6） |
| `create-pr.mjs` | 建 PR | L3-B5 |
| `check-runs.mjs` | check-run 发布与档位 | L3-B5 |
| `merge-pr.mjs` | 受控合并（review → test → merge） | L3-B5 |
| `trunk-health.mjs` | 主干健康、滞留分支 | L3-B5（指标侧并入 A5 / D5） |
| `ci-rehearsal.mjs` | 合并前预演 | L3-B5 |
| `delivery-branch.mjs` | 交付分支命名与清理 | L3-B6 |
| `slice-status.mjs` | **读 workbench DB 判切片是否 verified** | **接缝样例**：插件给真值、项目做判断，已实现单向绑定 |
| `workbench-db-doctor.mjs` | 体检 workbench 库 | 接缝 / 诊断 |
| `read-transcript.mjs` | 读会话 transcript 还原现场 | L3（观测） |
| `spawn-capture.mjs` | 捕获子进程输出 | L3（观测） |
| `verify-receipt.mjs` | 验证回执 | L3 |
| `integration-db.mjs` | 集成测试用库 | L3 |
| `http-client.mjs` | 远端 API 客户端 | L3 |
| `.githooks/pre-commit`、`pre-push` | 本地闸门（可被 `--no-verify` 绕过） | L3-B1 |
| `policy.json` | 108 目录、95 模块 README、35 必填文件 | L3-B2 |
| `docs/{decisions,work-items,evidence}` | 决策、工作项、证据正文 | R1：正文留仓库，插件只存 `external_ref` 与 `hash` |

> 读这张表的方法：**凡是"判据怎么算"的（L3），插件别碰；凡是"谁在什么时候把它记下来、且不许重复"的（L2），插件该管**。

## 12. 证据索引（本文引用的原始材料）

| 材料 | 位置 | 用到的结论 |
|---|---|---|
| 平台缺陷清单 S4（26 条） | [platform-defect-issues-26-s4-20261129.md](archive/pre-bot-v1/platform-defect-issues-26-s4-20261129.md) | 撞号、目录级认领、租约冲突、截断、frozen 单向 |
| 平台缺陷清单 S5（10 条） | [platform-defect-issues-10-s5-20261206.zh.md](archive/pre-bot-v1/platform-defect-issues-10-s5-20261206.zh.md) | 收工后仍能收消息、`list_agents` 无心跳、截断、子进程超时 |
| Git / CI 治理复盘 | [lumio-git-ci-postmortem.zh.md](lumio-git-ci-postmortem.zh.md) | 治理反噬、重复收尾、分支滞留、远端不可信 |
| 插件坑位预演 | [plugin-project-pitfalls-dryrun.zh.md](plugin-project-pitfalls-dryrun.zh.md) | 12 种假绿、槽位、沙箱无 deny-list |
| 两套治理对比 | [research/governance-mechanism-comparison.zh.md](research/governance-mechanism-comparison.zh.md) | 分层双权威、C1–C6 冲突、5 个前提 |
| 插件约束实测 | [research/governance-facts/plugin-constraint-audit.zh.md](research/governance-facts/plugin-constraint-audit.zh.md) | 应用层 6 条、DB 层 0 条 |
| lumio 反馈回执 v6.3 / v6.4 | [implementation/handoff-2026-11-24-lumio-feedback-v6.3.zh.md](archive/pre-bot-v1/handoff-2026-11-24-lumio-feedback-v6.3.zh.md) | 33 个工具、QA 离场、scope 归因三档 |
| BACKLOG | [implementation/BACKLOG.zh.md](archive/pre-bot-v1/BACKLOG.zh.md) | verified 三道闸、N1–N6 缺口 |

## 13. 一句话收尾

插件该长成**通用过程骨架**（谁在做、做到哪、凭什么算做完、接下来谁批），项目该留**判据与交付语义**（什么算过、怎么进主干）。现在的状态是：骨架有了七成，判据一条都没进来 —— 所以下一轮最值得做的不是加功能，而是把 **A1（判据原文）、A2（发号）、A4（交付唯一性）** 这三条口径统一；在它们之前，任何"接管"都只是在扩大那张"靠自觉"的网。
## 14. 状态更新（2026-12-09 09:4x）

本文写于 12-09 04:19，此后同一天内已有两批落地，读本文时必须带上这一节：

| 条目 | 现在 | 证据 |
|---|---|---|
| A1 判据采信 | 已落地（F8 `evidence.exit_code`），但**口径被 ADR-0006 取代**：自填退出码下线，只认执行器 | [ADR-0006](archive/pre-bot-v1/adr-0006-acceptance-bound-execution.zh.md) |
| A3 scope 四形态 | 前三种已落地（F9），第三种按原设计保留「只计数不阻断」 | 修复计划 §3 F9 |
| A4 交付唯一性 / A6 merge 回写 | 已落地（F11 `deliveries`） | 修复计划 §4 F11 |
| A5 收尾对账 | 已落地（F12 `project_reconcile`） | 修复计划 §5 F12 |
| D2 DB 层约束 | 已落地（F10：状态枚举触发器 + `documents(project_id, logical_key)` 唯一） | 修复计划 §4 F10 |
| D5 流程健康 | 已落地（F13 `process_health`） | 修复计划 §5 F13 |
| A2 发号器 | **决定不做**（F15）：`coordinate.mjs` 已是 `O_EXCL` 原子占位，编号随文件走 | 修复计划 §5 F15 |
| D1 权威位置 | 已满足：活库在 `~/.dsh/storages/project-workbench/`，agent 为 EPERM | 实测 |
| D6 UI 真机 | **未做**（F14） | 修复计划 §5 |

所以本文第 13 节那句「判据一条都没进来」已经过期；准确的现状是：**判据进来了，但入口在验收，不在写证据**。
