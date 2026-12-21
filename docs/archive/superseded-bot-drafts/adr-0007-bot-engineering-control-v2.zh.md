# ADR-0007：Bot 化软件工程团队与证据驱动的工程控制

> **历史文档（2026-12-21 归档）**：本文已被 [ADR-0009](../../adr/adr-0009-bot-engineering-control-and-memory.zh.md) 统一取代，不再作为权威设计；仅作历史追溯。现行设计以 [ADR 索引](../../adr/README.md) 为准。

> 本稿已整合并由 [ADR-0009](../../adr/adr-0009-bot-engineering-control-and-memory.zh.md) 统一取代；请以 ADR-0009 为准。

- 状态：已整合至 ADR-0009（本文保留为历史稿，不再作为权威设计）
- 日期：2026-12-19
- 范围：DSH Project Workbench 插件 V2
- 首个目标项目：Lumio
- 运行宿主：DeepSeek Harness（DSH）
- 参考实现：BotHarness/DeepSeekBot（选择性复用，不作为硬依赖）

## 1. 摘要

本 ADR 定义插件的目标架构：将现有 Workbench 演进为面向软件交付的 Bot 工程控制系统。系统允许任意数量的专家 Bot 拥有独立身份、记忆与执行上下文，同时以一个项目交付账本、可验证证据和显式权限控制工程状态。

控制中心是 `DeliveryUnit`（可独立验收、合入、发布的交付单元），不是 Bot、会话或 Slice。DSH 负责原生会话执行；Git、代码托管、CI 和部署系统是代码与发布事实的来源；本插件负责目标、工作项、调度、证据关联、状态机、人类决策和跨系统对账。

本 ADR 描述最终目标，不要求限制专家数量，也不把运行时、工程项目管理和记忆混为一层。

## 2. 背景与问题

一期已具备 Project、Stage、Slice、Task、Session、Lease、Evidence、Gate、Delivery 等核心构件，但实际工程控制仍依赖人工和 Agent 自述补齐。主要风险包括：

- Bot/Session/任务/交付语义重叠，状态中心不清晰；
- QA 通过、代码合入、发布验证被混淆；
- Worktree、Branch、Baseline、Commit 与任务缺乏强绑定；
- 证据可能没有绑定被测代码版本，代码变化后仍被当作有效；
- 插件、项目仓库、PR/CI 各维护一份状态，容易漂移；
- 长上下文、重复交接和人工对账消耗 Token 与用户注意力；
- 进度分母混入调研、治理、清理、过期事项，无法代表产品交付。

本设计保留“证据优先、独立 QA、可追溯”的一期原则，但将其做成系统不变量，而非依赖团队记忆。

## 3. 目标

1. 允许任意数量、能力各异的专家 Bot，具备稳定身份和独立上下文。
2. Bot 可委派、暂停、恢复、重试；执行记录映射到 DSH 原生 Session。
3. 每个工程状态都可追溯到来源事实与证据；Agent 自述不能单独推进状态。
4. Worktree、分支、代码 SHA、验收结果、PR、CI、合入及发布可关联并自动核对。
5. 项目记忆、Bot 记忆、Run 检查点、证据相互隔离，避免记忆污染项目事实。
6. 通过事件驱动、渐进式上下文装配和按风险调度减少无效 Token，而不以牺牲质量为代价。
7. 人类主要处理产品决策、范围变更和高风险异常；一般状态维护由系统完成。

## 4. 非目标

- 不将专家收束成固定四个 Bot；角色分类是治理和权限边界，不是数量限制。
- 不复制 DSH 的会话执行引擎、代码托管、CI 或部署系统。
- 不把 Bot 的自然语言记忆当成项目权威资料或验收证据。
- 不强求每个任务执行完整流程；验证强度按风险档位配置。
- 不把“完成率”定义为已完成 Slice / 全部 Slice。
- 不承诺零错误或完全无人监督；系统必须暴露未知、冲突和证据过期状态。

## 5. 架构决策

### 5.1 控制平面、执行平面与事实来源分离

| 领域事实 | 权威来源 | 插件职责 |
|---|---|---|
| 产品目标、范围、验收标准、决策 | Workbench 项目账本及被引用的项目资料 | 版本化、权限控制、展示与关联 |
| Bot 身份、能力、权限、记忆范围 | Bot Registry | 生命周期、策略校验、能力路由 |
| Session 的执行历史 | DSH 原生运行时 | 保存关联 ID、订阅事件、构造活动投影；不复制完整会话真相 |
| 代码、分支、Commit | Git | 校验工作树绑定并采集事实 |
| PR、CI、合入 | 代码托管和 CI 提供方 | 同步、关联、对账；不伪造来源状态 |
| 部署与发布验证 | 部署/运行环境 | 采集发布证据并关联交付单元 |
| 交付状态 | Workbench 状态机投影 | 根据权威来源事实和验收规则计算，不接受无证据的任意状态写入 |

数据库中的活动状态是可重建投影；来源事件和证据保留审计链。需要覆盖来源事实时，必须记录操作者、原因、时间和原事实，不能静默覆盖。

### 5.2 目标领域模型

```text
Project
  └─ ProjectGoal
       └─ DeliveryUnit
            ├─ AcceptanceCriterion[]
            ├─ WorkItem[]
            │    └─ Assignment
            │         └─ Run (DSH native Session)
            ├─ WorkspaceBinding / WorktreeLease
            ├─ Evidence[]
            ├─ Decision[]
            └─ Integration / Release references

BotProfile
  ├─ Capability[]
  ├─ Policy / Tool grants
  ├─ Memory repository
  └─ Assignments

Append-only Event Log → 状态投影 / 项目视图 / 对账器
```

- `ProjectGoal`：用户可理解的目标与结果指标。
- `DeliveryUnit`：产品或工程上可独立验收的交付边界，是进度和证据聚合根。
- `WorkItem`：为完成交付而拆分的实现、调研、设计、测试、发布等工作。
- `BotProfile`：持久专家身份，不等于某次 Session。
- `Assignment`：Bot 对 WorkItem 的持续责任关系，含输入快照、授权、目标和退出条件。
- `Run`：一次执行尝试，关联唯一 DSH Session ID、上下文清单、Checkpoint 和结果。
- `WorkspaceBinding`：实际工作区、Worktree、分支、基准 SHA、权限快照及当前状态。
- `Evidence`：来源明确、不可静默修改、可判定有效/过期/撤销的工程证据。
- `Decision`：需要人类选择的范围、产品行为、风险或冲突。
- `Event`：状态变化及外部事实的追加式记录，用于审计、恢复和重建投影。

旧模型需按语义迁移：Project 保留；Stage 作为规划分组；Slice/Task 归一为 DeliveryUnit/WorkItem/验收项的明确职责，禁止同一事实双重登记；Session 映射 Run；Lease 映射执行租约或 Worktree 租约；Evidence、Gate、Delivery 保留其有效数据并迁移到新关联。迁移必须可审计、可重跑、可核对总量，不直接丢弃旧记录。

### 5.3 状态机

Run 执行状态与交付生命周期分离。

```text
Run: queued → claimed → running → waiting_human / paused
                         ├→ succeeded
                         ├→ failed
                         └→ cancelled

DeliveryUnit (独立状态轴):
implementation: pending | active | complete | blocked
verification:   pending | passed | rejected | stale
integration:    not_started | pr_open | merged | conflict
release:        not_released | deployed | release_verified | rolled_back
```

关键状态晋级规则：

1. `implementation=complete`：存在绑定目标 Worktree/Branch 和 Commit SHA 的实现结果。
2. `verification=passed`：验收证据覆盖验收标准，并绑定精确代码 SHA；开发者不得自我签署独立 QA 结果。
3. `integration=merged`：有可验证的 PR/合并记录和 merge SHA。
4. `release=release_verified`：有部署引用及发布后验证证据。
5. 代码 SHA 变化使依赖该 SHA 的验证证据自动转为 `stale`。
6. 事实缺失或来源冲突时显示 `unknown` / `needs_reconciliation`，不得推断为成功。
7. 人工覆盖必须留下显式 override 事件与理由；原始来源事实仍保留。

进度视图按 ProjectGoal → DeliveryUnit 的承诺状态统计，并分别展示实现、验收、合入、发布和工程治理事项。权重必须由目标定义，不以任务数量冒充产品百分比。

### 5.4 Bot、Assignment 与运行时

- Bot 数量开放，以能力注册表描述领域、工具、权限、风险能力和可承担工作类型。
- 调度器是确定性策略代码；LLM 可推荐拆分和 Bot，但不能自行改权限或确认交付。
- 多个专家可针对同一 DeliveryUnit 协作；每个代码写入 Assignment 默认使用隔离分支/Worktree。
- Assignment 使用稳定 ID 和幂等操作键，断线重试不得重复创建任务或执行副作用。
- Run 绑定 DSH 原生 Session ID；DSH 仍是 Session 执行历史的权威来源。
- Run 的开始、暂停、恢复、结束、超时和取消均有事件与结构化结果。
- QA/安全/性能等检查使用独立 Run 和明确权限，避免开发上下文污染独立验收。
- 任务按 Quick / Standard / Strict 风险配置选择检查链，不要求所有专家全量参与。

### 5.5 Worktree 与作用域控制

代码写入前必须创建或显式绑定 `WorkspaceBinding`，记录：

```text
project_id, delivery_unit_id, work_item_id, assignment_id,
run_id, absolute_path, branch, baseline_sha, granted_paths,
created_at, current_head_sha, dirty_state, lease_owner
```

插件通过 Git/文件系统适配器验证实际目录、分支、HEAD 和授权范围。Prompt 中写了工作路径不构成验证证据。无法验证时状态为 `unresolved`，不显示“受控执行”。

并发写入采用 Worktree/文件范围租约；同一文件的冲突任务必须串行或显式协调。Run 退出时采集未提交变更、Commit、测试和工作区状态。清理工作树需经策略授权，不能静默删除用户数据。

### 5.6 证据模型

每条 Evidence 至少包含：

```text
id, type, source_system, source_ref, delivery_unit_id,
work_item_id, run_id, bot_id, worktree_id, commit_sha,
criterion_ids, command_or_check, exit_code, artifact_uri/hash,
started_at, completed_at, environment, validity, supersedes_id
```

Evidence 类型包括代码检查、测试、人工/自动 QA、Review、CI、PR、Merge、部署和运行验证。Evidence 内容不可原地覆盖；更正采用新记录并关联 `supersedes_id`。对外部系统无法查询或权限不足时明确报告来源不可用，不能用 Agent 摘要替代原始结果。

### 5.7 记忆机制

| 层级 | 内容 | 写入规则 |
|---|---|---|
| 系统规则 | 安全、权限、硬性门禁 | 版本化发布，不由 Agent 修改 |
| 项目事实 | 架构、规范、产品决策 | 权威资料或 Decision；每项有来源和版本 |
| Bot 记忆 | 专家方法、角色经验、偏好 | Bot 隔离、Git 版本化，可审查和回滚；不得作为交付事实 |
| Delivery Context | 当前目标、验收、依赖、风险、相关代码、既往失败 | 从权威源按需构建，只读快照附来源引用 |
| Run Checkpoint | 已完成步骤、观察、失败、下一步、未决问题 | 结构化且有大小上限，可用于恢复执行 |
| Evidence | 测试、SHA、PR、CI、发布事实 | 独立不可变账本，不属于自然语言记忆 |

Bot 可以提出项目事实/记忆更新，但系统需做来源校验、重复/冲突检测、版本记录。对话全文不自动升级为长期记忆。新 Run 只加载任务相关资料；完整历史按需检索。

### 5.8 工程控制与对账

Reconciler 订阅 DSH、Git、PR、CI、部署事件，并定期做全量核对。至少检查：

- 验收通过却缺少交付/Worktree/Commit 关联；
- PR 已合并但插件状态未更新，或记录了错误 merge SHA；
- QA 证据绑定的 SHA 已过期；
- QA 拒签后没有修复 WorkItem/新 Run；
- Run 使用未授权/未绑定工作区；
- 任务状态与 DeliveryUnit 状态矛盾；
- 交付已发布但 ProjectGoal 仍显示未完成；
- 多个系统对同一 PR、Commit 或发布状态报告不一致。

Reconciler 先以可解释报告呈现“异常、影响、证据、建议、是否需要用户决定”。符合确定性策略的低风险事实同步可自动执行并留下 Event；范围改变、验收改变、生产危险操作和无法确定的冲突必须请求用户决策。

### 5.9 人机交互

主界面是一个 Project Control Room：

1. **目标与交付**：已实现、已验收、已合入、已发布各自展示。
2. **正在推进/阻塞**：当前 Bot、Run、Worktree、阻塞原因、下一动作。
3. **待决策**：只呈现需要人类判断的问题，提供证据、选项、影响和推荐。
4. **异常对账**：来源矛盾、过期证据、失败租约和建议修复。
5. **证据抽屉**：从任何进度结论直达原始证据和代码版本。

默认隐藏会话噪音和内部 Agent 对话。自然语言请求解析为可预览操作；涉及范围、权限、验收或生产操作时显示变更 diff 并要求批准。用户始终可以暂停、取消、重试或更改优先级。

### 5.10 Token 与调度效率

- 事件驱动，不以持续轮询和重复总结维持“在线感”。
- 使用结构化交付简报和 Checkpoint，不重复注入长聊天记录。
- 按任务类型/风险选择专家和模型；只并行无依赖、文件范围不冲突的工作。
- 上下文按目标、验收、相关文件、相关决策、历史失败渐进加载；完整资料按需取用。
- 缓存只复用输入版本和代码 SHA 都一致的结果；代码变化即失效。
- 记录 Token/调用、上下文复用、重试、有效证据和人工介入；以“每个验收通过交付的成本与质量”评估，而非单纯追求最少 Token。

## 6. 参考仓库的选择性复用

评估从 BotHarness/DeepSeekBot（Tobs）中选择性移植以下组件/模式：

- Persona/Bot 注册与身份生命周期；
- Bot 记忆仓库的隔离、Git 版本历史与恢复机制；
- Session 所有权、活动状态投影与 DSH 原生运行时边界；
- Workspace Grant / 权限快照；
- Assignment 幂等、持久交接和结构化结果投递。

不把 Tobs 整体作为运行时依赖，不直接复用其内部数据库作为 Workbench 事实源，不照搬与本项目无关的渠道、社交或 Marketplace 功能。代码复用前逐文件审查许可、版权声明、依赖和适配边界；保留要求的 MIT 与第三方 Notices。优先移植可隔离、测试充分、能由 DSH 公开 API 支持的模块。

## 7. 安全与权限原则

- 默认最小权限，按 Project、Assignment、Worktree 和工具范围授权。
- 开发、QA、合并、发布职责可分离；关键验收需独立主体或明确人类批准。
- 高风险工具调用需要策略检查、可审计审批和可恢复操作设计。
- DSH、Git、CI、部署凭据不得进入 Bot 记忆或普通 Evidence 文本；秘密只由安全凭据提供器注入。
- 任何 Bot 输出、仓库文本、测试日志均视为不可信输入，不能覆盖系统策略。
- 外部操作使用幂等键、操作回执和超时恢复；不确定是否成功时先查询事实，再决定是否重试。

## 8. 目标模块边界

```text
workbench/domain/       目标、交付、工作项、状态机、不变量
workbench/application/  用例、调度策略、命令、权限与幂等
workbench/runtime/dsh/  DSH Session/事件适配
workbench/bots/         Bot Registry、能力路由、Assignment、记忆接口
workbench/workspaces/   Worktree、路径授权、租约、Git 适配
workbench/evidence/     证据采集、校验、失效、存储与来源适配
workbench/integrations/ Git/PR/CI/部署/项目 CLI 适配
workbench/reconcile/    事件消费、状态投影、异常检查和安全修复
workbench/memory/       记忆分层、检索、Checkpoint 与审计
workbench/ui/           Control Room、待决策、证据与异常视图
workbench/storage/      持久化、迁移、事务、事件和投影
```

模块之间通过应用接口和版本化事件交互；UI、Bot Prompt 和外部提供方不能直接写数据库核心表。

## 9. 必须满足的质量属性

1. **可追溯**：每个完成状态可到达来源证据、代码 SHA 和责任 Run。
2. **可恢复**：进程或会话中断后可恢复 Assignment，不重复副作用。
3. **可隔离**：Bot 记忆、项目事实、不同项目工作区互不越权/污染。
4. **可判伪**：系统能指出状态所依据的证据及证据失效条件。
5. **可对账**：DSH、Git、PR、CI、部署与 Workbench 状态冲突会显式暴露。
6. **可审计**：所有状态迁移、批准、自动修复和覆盖均有操作者及原因。
7. **Token 有效**：相同 SHA/上下文不重复做昂贵验证；低价值唤醒和无关上下文可度量、可减少。
8. **不误报完成**：无证据、证据过期、运行环境未知或外部来源不可用时，状态不能为通过/已发布。

## 10. 验收测试场景

- 创建 Assignment 后断开运行，重启插件可找到原 Assignment 并安全恢复；重复请求不会创建双份 Run。
- Bot 在错误项目、错误路径或错误分支时被拒绝/标记 `unresolved`，不能产生受控完成状态。
- 同一验收证据绑定 SHA-A；代码推进到 SHA-B 后，SHA-A 的结果显示过期。
- QA 拒签后必须关联缺陷/返工项；开发 Bot 修复后需新 Run 和新证据。
- PR 已合并但 Webhook 丢失时，Reconciler 通过来源查询发现并修复投影，保留修复记录。
- 两个 Bot 记忆互不可写；项目资料变更不被错误记作 Bot 个人经验。
- 项目进度能够分别回答“实现/验收/合入/发布到哪一步”，并逐项展示来源证据。
- 冲突、外部系统不可用、超时和凭据错误表现为明确异常，不会默认为成功。
- 给定等价上下文和代码 SHA 的重复验证可复用有效结果；SHA 或环境变化会使缓存失效。

## 11. 后果

### 正面

- 专家数量可扩展，身份与执行上下文独立；
- 工程状态从会话叙述转为交付对象与可验证证据；
- 项目进度、Agent 活动、代码集成和发布事实边界明确；
- 用户主要处理真实产品决策和高风险异常；
- 记忆可审查、可恢复，Token 与质量能按结果衡量。

### 成本与风险

- 数据模型、迁移、事件投影和外部系统适配复杂度显著增加；
- Worktree 与多 Bot 并发需要严谨租约/冲突处理；
- 证据保留和事件审计需要存储策略；
- 外部 API、Webhook、权限和版本差异会造成暂时 `unknown` 状态；
- 选择性代码移植需要许可、依赖、API 与测试逐项审查。

## 12. 设计原则总结

1. Bot 可以有独立记忆，项目只能有一套可追溯事实。
2. Agent 可以提出完成结论，只有证据和状态机能确认交付。
3. DSH 管执行会话，Git/CI/部署管代码与发布事实，Workbench 管工程交付与决策。
4. 任何无法验证的状态都显式显示未知，不伪造确定性。
5. 调度与控制尽量确定性，LLM 用于需要推理的部分。
6. 以交付质量为目标优化 Token，不以最低 Token 数替代质量。


