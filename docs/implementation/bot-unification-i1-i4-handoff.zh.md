# Bot 统一架构 I1–I4 落地交接

日期：2026-12-20  
范围：在 P0 基础上继续落地 [Bot 统一迭代方案](../design/bot-unification-plan.zh.md) 的 I1–I4 源码实现与回归。已在工作区内隔离的 `.devhome` 用真实 DSH Web 实例补做端到端验收、旧项目工件迁移/备份恢复演练，以及自有 headless Chromium 的真实 UI 操作/截图验收（§8，见 [真机验收记录](../evidence/bot-unification-live-20261220/acceptance.md) 与 [真实浏览器 UI 验收记录](../evidence/bot-unification-live-ui-20261220/README.md)）；**真实生产项目迁移与完整发布周期观察仍未执行**，见文末边界。

## 1. 唯一事实模型

新增 schema v18（迁移 `migrateV18`），只追加表/列，不重命名或复制旧会话：

| 表/列 | 用途 |
| --- | --- |
| `project_bots` | 项目成员目录：稳定 `botId`、显示名、来源（新项目/旧 PM/项目注册）、启停状态、版本化配置 JSON |
| `project_appointments` | 项目任职；`(project_id, role)` 的 active 唯一，含 generation、任命人、起止时间 |
| `bot_main_bindings` | `(projectId, botId)` 的主会话版本化绑定：`provisioning → active / retired`，创建凭据、generation、前一代引用 |
| `bot_dispatch_requests` | 统一派单意图：请求幂等键、内容 hash、mode/target、选中 Bot、真实 session/DSH 回填、成功/失败状态与原因 |
| `sessions.run_key` + 部分唯一索引 | 统一派单的执行会话按 Run 键唯一；旧路径 `run_key IS NULL` 仍受原「同切片同角色 active 唯一」约束 |

实现集中在 [bot-membership.js](../../workbench/host/bot-membership.js)、[unified-dispatch.js](../../workbench/host/unified-dispatch.js)、[control-plane.js](../../workbench/host/control-plane.js)、[control-http.js](../../workbench/host/control-http.js)、[client.js](../../workbench/client.js)。

## 2. I1 身份、主会话与授权

- **新项目**：仅全新数据库在 `registry.ensure` 时建立默认项目级 PM Bot（`pm:<projectId>`）与唯一 PM 任职，零主会话允许；首次显式打开才预留并创建。
- **旧项目**：旧库重开不改写历史、不自动切调度模式。`preflightBotUnification` 只读盘点，列出 `actions/conflicts/info`；多个 active 旧 PM、旧 PM 与另一任职并存、多 active Bot 主会话、同 Bot 多绑定均阻断。
- **显式版本化迁移**：`migrateBotUnification({apply:true, expectedRevision})` 校验预检版本，在一个事务中把唯一旧 PM 行关联到项目 Bot + PM 任职 + 主绑定，写 `project/bot-appointed`、`bot/session-bound`、`bot/unification-migrated`。旧 `sessions.id`、`kind='pm'`、名称、`dsh_session_id` 原样保留，不插入 `kind='bot'` 副本；重复提交零增量、零事件。HTTP：`bot-unification-preflight` / `migrate-bot-unification`（默认干跑）。
- **首次创建唯一写入者**：`reserve-bot-session` 先持久预留换取一次性 credential，再调用 DSH，最后 `complete-bot-session(botId, credential, dshSessionId)` 在事务中创建/认领 sessions 行并激活绑定；重复回调只确认已有结果，错误凭据拒绝；创建失败 `abort-bot-session` 只退休本次预留。客户端 `provisionBotChatSession` 已改用该协议。
- **统一成员解析**：`resolveSessionMember` / `resolveActor` 给出 `botId / appointmentRoles / botSessionRole / mainSession`；旧 PM、被任命 Bot 主会话、普通 Bot、任务、QA 各有明确结果。未任命同名 Bot、已结束旧会话、已停用成员、关系冲突不获 PM 工具面；任职变化时缓存命中只重查成员关系并失效角色。
- **记忆与唤醒**：`bot-memory-prompt` 统一按解析出的 `botId` 注入/刷新，旧 PM 也能获得项目隔离记忆；`wake-adapters` 与 assistant 回流改用 `findBotMainSessionRow` 和统一解析，只有主会话可回流频道。PM 会话轮换只替换同一 Bot 的 binding（旧绑定 retired、旧行保留），不更换任职。
- **仍未做**：未为旧项目做真实数据迁移；迁移入口需要人工显式 apply。

## 3. I2 统一派单

- `dispatch_work_item` 为 PM 新增工具（PM 可见 40）；`session_spawn_task` / `session_spawn_qa` 在 unified 模式做参数转换并转发到 `executeUnifiedDispatch`，不再自己直启；旧项目传新参数会明确拒绝，不忽略。
- **direct**：只认可项目 active 成员；校验能力/风险、可用性、文件/资源冲突、独立验收；不合格返回 `TARGET_NOT_ELIGIBLE` / `INDEPENDENCE_CONFLICT`，列出可选替代者供另行确认，**零意图、零启动、零改派**。点名 B 时即使自动排序首选 A，也只由 B 执行。
- **auto**：禁止 `targetBotId`；只从项目 active 成员中按既有确定性路由排序；排除与本交付单元存在实现/验收角色冲突的 Bot（例如实现者不会被自动选为 QA）；无候选零写入。
- **顺序**：选人 → 单事务写 draft intent（`start_pending`） → 复用 `spawnTaskSession` / `spawnQaSession`（工作树、租约、preset、隔离执行会话） → 拿真实 DSH ID 后在事务中回填 Assignment/Run 并置 succeeded。`starting_host` 只表示宿主启动中，不展示为执行中；确认失败标 failed、释放本次租约、会话 failed、WorkItem 不推进。
- **幂等/并发**：同项目同 requestKey 同内容返回首次成功或同一失败；内容变化 `CONFLICT`；同工作项已有 active Assignment 拒绝第二负责人（`WORK_ITEM_ALREADY_ASSIGNED`），改派需先停旧执行；不同工作项可并行，即使同一 Bot。`sessions.run_key` 让同一 Bot 的多个 Run 各自独立、不占用主会话。
- **重启对账**：`reconcileUnifiedDispatch` 只查已落库的执行会话/失败记录并补绑定，绝不重新调用宿主；完全无记录标 `HOST_START_UNKNOWN`，不自动重发。
- **旧映射**：旧 slice/task 经 `migration.idmap` 持久映射到交付单元/工作项，重复可重放；纯新 WorkItem 会建桥接切片承载旧租约与角色工具面，不改写旧表。
- **缺口**：统一派单当前由宿主 live PM Agent 作为父 Agent 启动（面板/HTTP 适配器在 [index.js](../../workbench/index.js) 注册）；没有 live PM 时明确 `HOST_UNAVAILABLE` / `NO_LIVE_PM`，没有新增常驻调度器进程。没有真实 DSH 的端到端执行验证。

## 4. I3 设置、管理与四入口界面

- 一级导航改为 **消息（默认）/ Bot / 项目 / 交付**；旧页 id（team/channels/sessions/schedule/botmemory/overview/board/decisions/documents/timeline/control/dispatch/review）保留，`people`/`records` 旧分组名有兼容映射；上次所在页用本地存储记忆（无存储时仅当前会话）。
- **消息**：`MessagesTab` 加载 Control Room，`messageDirectory` 将当前 PM 置顶、同一 Bot 一行、全局模板不混入；继续对话走统一 `openBotChat`，行内「设置」一键进入 Bot 配置；从未绑定显示可首次开始，旧 PM 未迁移时以快照 `norm.pm.botId` 合成展示、不写库；加载不自动发消息。频道、历史会话为同组子页。
- **Bot**：`team` 为我的 Bot/创建/配置；`BotSettingsForm` 提供显示名、状态、provider/model/推理强度、能力 domain/taskTypes/maxRisk/tools、全局 `deniedTools`、角色人格 `rolePrompt`。稳定 ID 不在可编辑 payload；模型必须成对。
- **配置生效**：`updateBot` 同步项目目录与 Registry、递增 `configVersion`、写 `bot/config-updated`；停用/撤权立即生效（`resolveSessionMember` 不再给身份，工具守门拒绝），模型/人格在下一个新 Run 的 `executeUnifiedDispatch` 冻结（provider/model/reasoningEffort 传给宿主启动参数，rolePrompt 进入执行输入，Run context 记录 configVersion）；旧 Run 快照不被后续编辑改写。
- **权限守门**：`botToolDecision` + `registerToolVisibilityGuard` + 执行入口第二道检查：全局显式禁用优先于能力清单，通配支持；能力清单限制实际工具。
- **停用影响**：`botImpact` 返回在任 PM、活动任务、活动日程、频道、待投递；任一阻断则 `BOT_DISABLE_BLOCKED` 并回滚资料/Registry，不静默停用。
- **PM 任命**：`appointPm` 要求新 Bot 为 active 成员且有可用主会话；事务内结束旧任职、撤旧 PM 权限、提升 `permissions.version`、写 `project/pm-appointed`；新成员不可用则保持原 PM 与原版本。旧 kind=pm 行归档保留、旧绑定退休；旧 Bot 私人记忆留在原 botId，不迁移给新 PM。不是靠改显示名或换会话来换 PM。
- **项目**组新增 `members` 成员与 PM 任职页；原文档/时间线仍可从项目组深链访问。记忆与定时任务为 Bot 组的既有子页。
- **缺口**：没有在真实桌面窄面板/DSH 原生侧栏做定位验收；全局模板作为当前项目成员的一键复用未做单独入口（当前注册时可同时写全局模板与项目成员需分别操作）；「上次会话」目前是上次所在页而非持久化每项目最后会话。

## 5. I4 旧路径退出与审计

- 全新项目库在 `registry.ensure`（仅 `dbExisted=false`）设 `scheduler.mode='unified'`；已有旧库缺该键保持 `legacy`，经 `ensure` 重开也不改写。
- `setSchedulerMode`：旧项目可经 `scheduler-mode` 显式 `mode=unified, expectedMode=legacy` 启用；切回 legacy 必须 `confirmed:true`，且仍有 pending/starting_host 意图或已有成功统一派单历史时 `CONFLICT`（后者要求先冻结写入并核对，不提供盲目回退覆盖）；切换写 `scheduler/mode-changed` 审计。
- unified 下 `plane.dispatchTask`（旧同步直派）抛 `LEGACY_PATH_DISABLED`；旧工具工具层转发到统一服务，不会双派；`session_send_task` 仍是给已有执行发消息，不是派单入口。legacy 下 `dispatch_work_item` 与统一 HTTP 写入被拒。
- `schedulerAudit` 返回真实写入模式、成功/失败/待决意图计数、Assignment 总数与生效约束；HTTP `scheduler-audit` 可读。`dispatch/requested`、`host-starting`、`bound`、`failed` 等事件只记入口/成员/键/原因/结果，不写聊天或交代正文。
- **未达到的退出条件**：未在隔离 DSH 环境跑新项目/旧项目/故障恢复真机三组；未选实际旧项目试用并观察完整发布周期；没有实际样本证明旧直接启动计数为零、错投/跨项目记忆为零。因此 I4 代码闸门已落地，但不能宣称正式退出验收通过。

## 6. 最终验证命令与结果（2026-12-20，Windows / Node v26.11.1，工作区内 DSH_HOME）

权限放宽后重跑全量，沙箱导致的既有 `criteria` 失败消失：

| 命令 | 结果 |
| --- | --- |
| P0 + I1–I4 新增回归文件（4+8+6+5+3） | 26/26 通过 |
| `node workbench/tests/e2e/ui-client.test.mjs` | **25/25 通过**；含四入口、统一派单表单、消息目录、Bot 设置、旧 PM 兼容、安全重建、成员页 null 首帧、显式 sessions.create 等 |
| `node workbench/tests/e2e/negative.test.mjs` | 10/10 通过 |
| 全量 unit：`node --test --test-isolation=none --test-concurrency=1 workbench/tests/unit/` | **430 tests：430 pass、0 fail、0 skipped**，退出码 0 |
| `node workbench/scripts/check-doc-counts.mjs` | 通过（9 条规范句一致；工具 56、PM 可见 40、host 模块 55、空 catch 194/448 已同步） |
| 改动 JS `node --check` | 通过 |
| 真实隔离实例验收 | 见 §8 与 [真机验收记录](../evidence/bot-unification-live-20261220/acceptance.md) |

## 7. 自动化测试本身能证明什么

1. 单测注入 `ctx.subagents.startActivation` 替身并捕获参数、使用真实 SQLite 临时库与真实领域/仓储，证明服务选择、幂等、状态与补偿规则；它不能替代真实宿主。
2. 客户端用真实 `apply(ctx)` 装配后的 actions、假宿主/假 HTTP 验证 UI 数据流与调用次数；不等同于浏览器截图/真实桌面侧栏验收。
3. 真实隔离实例上的结果单列于 §8；不将生产环境或真实用户项目写成已验证。

## 8. 真实隔离 DSH 实例验收补记（放宽权限后执行）

环境：工作区内 `.devhome`（不是用户 `~/.dsh`），真实 DSH Web profile 经 `workbench/scripts/dev-instance.mjs start --port 53310 --home .devhome --patch workbench/tests/e2e/devhome-model.patch.yml` 启动；真实 cookie 鉴权、真实 RPC `workspace/create`、`session/create`、`session/prompt`、`session/page`、`session/state`、真实模型回合、真实 `ctx.subagents.startActivation`。测试实例已停止、端口已释放。详细结果见 [acceptance.md](../evidence/bot-unification-live-20261220/acceptance.md)。

### 8.1 新项目 / 主会话 / 重启
- `workspace/create` + HTTP `/init` 新项目：控制面 `scheduler.mode=unified`；默认 `pm:<projectId>` Bot 已入库并唯一任 PM，主绑定零条。
- 真实 `reserve-bot-session` → 真实 RPC `session/create(project-task)` 得到 `session-c5b3…` → `complete-bot-session` 回填产生 `kind='pm'` 行「项目办公室」、active 绑定、真实 DSH ID；再次预留返回 `mode=existing, created=false` 同一绑定。
- 真实 PM 回合（先「只回复 OK」）后重启实例：原绑定 `dshSessionId` 不变、`mode=unified`；`session/page` 仍返回历史记录（20 条事件记录，含 `user/message`/`assistant/message`）；重启后再次真实提示 PM，实际调用 `project_status` 工具并成功返回，结果 `actorKind=pm`。

### 8.2 统一派单真实宿主结果
- **真机抓到并修复的缺陷 1**：HTTP 面板派单初版没有 `AbortSignal`，真实宿主 `startActivation` 报 `throwIfAborted`。HTTP 返回 `SPAWN_FAILED`；实际落库 failed intent、failed task session，Assignment/Run 0、WorkItem 仍 pending。修复：`executeUnifiedDispatch` 在无 `exec.signal` 时创建真实 `AbortController().signal`。
- 修复后 `mode=direct,targetBotId=b-bot,risk=quick` 经真实 HTTP 成功：`chosen.botId=b-bot`、Assignment owner=b-bot、Run status=running、返回真实宿主子会话 `dshSessionId=195a2d41…`，`ctx` 记录 configVersion=1。随后真实自动匹配同风险档位选择 `c-bot`（快修，maxRisk 命中 quick），证明直接点名没有按自动排序换人。
- 幂等真实重放同请求键：`replayed=true, created=false`，Run/DSH ID 完全一致；同键改 brief 返回 `400 CONFLICT`。确认未再调用宿主。
- 更新 `a-bot`（人格标记 `REAL-PERSONA-A: 真机人格标记。`）到 configVersion=2；真实 `mode=auto,risk=standard` 派单选中 `a-bot`（严格能力候选），Run context `botId=a-bot, configVersion=2`、Assignment owner=a-bot。此前 b-bot 的 Run 仍保留 configVersion=1。
- `mode=direct,targetBotId=c-bot,risk=standard`（c-bot 只有 quick 能力）：真实 HTTP `400 TARGET_NOT_ELIGIBLE`，scheduler-audit 请求总数前后不变，被拒工作项维持 pending。
- 对仍有活动 Assignment 的 `b-bot` 发停用：真实 HTTP `400 BOT_DISABLE_BLOCKED`；错误 `details.impact={activeAssignments:1,blocked:true,...}`（补齐了控制面错误详情转发）。
- **真机权限撤回**：给真实 PM Bot 写 `globalPolicy.deniedTools=['project_status']`（configVersion=2）后提示真实模型调用 `project_status`：工具调用实际被拒，工具结果正文 `Error: Bot pm:proj-… 的全局策略明确禁止工具 project_status`，模型回复确认“全局策略明确禁止”。随后恢复 `deniedTools=[]`（configVersion=3）。
- **真机抓到并修复的缺陷 2**：宿主重启后旧实现只把 sessions 标 interrupted，真实控制面仍显示 Run=running、Assignment active、WorkItem in_progress。修复 `syncUnifiedRunOnInterrupt`：在 `handleDisposed` 与 `reconcileStaleSessions` 同步 Run/Assignment 为 failed、WorkItem 释放为 pending、写 `dispatch/run-interrupted`；对旧版本已 interrupted 但 Run 仍 active 的遗留数据也按 session context.runId 补同步。再次真实重启后控制面显示 3 个旧 Run failed（failureCode=INTERRUPTED/INTERRUPTED/HOST_RESTART）、工作项全部 pending、时间线 3 条 `dispatch/run-interrupted`。
- 重启后审批过的 PM 会话先处于离线：`control dispatch` 返回 `400 PM_AGENT_UNAVAILABLE`，scheduler-audit 总数 4→4 零写入。真实提示重新物化 PM 后，以新请求键 `real-retry-after-restart` 重试：生成**新** Run `run-dr-08feb60c…`、新真实子会话 `5aeaac69…`、owner b-bot，旧失败 Run 保留；最终 scheduler-audit：succeeded=4、failed=1、total=5、totalAssignments=4。

### 8.3 旧项目工件迁移与备份恢复演练
对象是隔离工件 `workbench/tests/e2e/.artifacts/instance-project` 的真实历史 SQLite（25 条旧 sessions，`mode=legacy`），**不是用户生产项目**。
- 停止实例后备份外部 store（含 db/wal/shm）到测试工件备份目录，原/备份 `project.db` SHA256 一致；从备份复制到 `restore-check` 用 `node:sqlite` 打开 `PRAGMA integrity_check=ok`，sessions=25，`project_bots/project_appointments/bot_main_bindings` 均为 0。
- 真实 HTTP 只读预检 `revision=150`：`ok=true`、`conflicts=[]`、`actions=[map-legacy-pm(意图项目经理), adopt-legacy-bot(ui-bot)]`；预检后 appointments=0、bindings=0，证明零写入。
- 无 apply 的迁移调用：`dryRun=true, applied=undefined, actions=2`；显式 `apply=true, expectedRevision=150`：`applied=true, changed=2, revision=154`。
- 迁移后：active PM 原 `sessions.id=sess-06f90b25…`、DSH ID=`session-a28f6538…`、名称 `项目办公室`、`kind=pm` 与总 sessions=25 均不变；`scheduler.mode` 仍为 `legacy`（旧项目不自动切写路径）。`project_bots`：默认 PM Bot `source=legacy-pm` + ui-bot `source=legacy-project`；唯一 active 任职为 PM 默认 Bot；ui-bot 是项目成员但 appointments=[]；绑定只有默认 PM 一条 `status=active, generation=1`，指向原 PM 行/原 DSH ID。
- 重复 apply：`applied=false, changed=0, revision=154`；过期 revision=150：`400 CONFLICT`。
- 停止后比较备份还原库与迁移后正式隔离库：两者 `PRAGMA integrity_check=ok`；`sessions` 25 行全部列 JSON 完全一致（SHA256 前 16 位均为 `5466bd3b393d32da`）。备份可用于回滚本次映射事务，未覆盖任何真实用户数据。

### 8.4 真实浏览器 UI 验收（继续自行测试所得）

用自有 headless Chromium（独立 user-data-dir，CDP，1440×1000）打开同一个隔离 DSH 实例，真实 DOM 点击/输入/选择/截屏，未操作用户已有浏览器窗口。截图与完整操作记录见 [真实浏览器 UI 验收记录](../evidence/bot-unification-live-ui-20261220/README.md)。

- **通过的真实操作**：四入口「消息/Bot/项目/交付」加载；默认消息页 PM 置顶且每 Bot 一行；PM 行「继续对话」打开原会话并读回历史；消息行「设置」一跳进入 Bot 设置；在 UI 编辑 c-bot 显示名/人格并保存，API 回读 `configVersion=2`；UI 指定不合格 c-bot 显示 `TARGET_NOT_ELIGIBLE` 原因、不显示负责人；UI 合法 `direct → b-bot` 显示「实际负责人：小周（b-bot）」，API 新 Run running、真实 DSH 子会话；UI `auto` 标准/快速匹配显示实际负责人 `c-bot`，新 Run `configVersion=2`；未绑定 a-bot 点「开始对话」新建真实主会话，返回后再点「继续对话」binding 完全不变；成员页真实任命 a-bot 为 PM、旧默认 PM 归档保留 DSH ID、a-bot 主会话不变，之后把默认 PM 作为普通成员重新建立主会话再通过 UI 任命回来，最终 a-bot 为普通 active 成员且保有自己的主会话。
- **真机抓到并修复的 UI 缺陷 1（P0）**：进入「成员与 PM 任职」时整块工作台消失。浏览器 console 捕获 `TypeError: Cannot read properties of null (reading 'appointments') at ControlTab`。原因：Control Room 首次 `data=null` 时新增分支直接读 `data.appointments`。修复 `page === 'members' && data && …`，新增 UI 首帧 null 回归；reload 后真实页面正常显示成员页。
- **真机抓到并修复的 UI 缺陷 2**：403 `MISSING_PREREQUISITE` 被 `errorText` 一律显示为「没有权限执行该操作。」，掩盖了「新 PM 候选没有可用的主会话」。修复为仅真正权限类 403 使用统一无权限文案，有明确业务码的 403 显示真实消息+错误码；真实 UI 复验显示 `新 PM 候选没有可用的主会话；先打开/恢复其主会话再任命 (错误码 MISSING_PREREQUISITE)`，原任职未变。
- **真机抓到并修复的 UI 缺陷 3**：先建立 a-bot 主会话（一个空白 DSH 会话）后，再为另一个 Bot 点「开始对话」时，`uiWorkspace.connectWorkspace` 按真实 DSH 语义复用了该 blank，导致回写被后端正确拒绝 `CONFLICT`。修复 `createBotSession` 优先调用宿主 `sessions.create` 显式新建，不再复用任何 UI blank；兼容回退仍受服务端校验。真实 UI 重试成功建立新的 `generation=3 active` 绑定与全新真机 DSH 会话；失败预留保留为 retired；新增针对真实复用语义的 UI 回归（UI 测试替身改为提供 sessions.create 并单独计数 connectWorkspace）。
- **最终回归**：全量 unit **430/430**；UI 契约 **25/25**；负向 **10/10**；文档计数守卫 PASS。自有 Chromium 与 DSH 实例均已停止，9333/53310 无监听。

### 8.5 仍未完成的验收边界
1. **生产项目迁移/真实用户数据**：只对隔离工件做了迁移演练；未对任何真实旧项目执行 apply，也未替你批准真实项目切换。
2. **完整发布周期与生产退出指标**：未选真实旧项目试点并观察一个完整发布周期；I4 的正式退出门槛不能据本次冒烟宣告全部通过。
3. **原生桌面/窄屏视觉**：本轮用自有 headless Chromium 真实点击/输入/截屏验证了 1440×1000 下的主要流程；未在用户的原生 DSH 桌面窗口、窄侧栏/小屏、不同 DPR 下做完整响应式验收，也未验证真实鼠标指针/键盘导航可达性。
4. **真实业务执行闭环**：真实宿主已成功启动指定/自动隔离子会话并返回实际会话；UI 冒烟没有让模型完整完成「实现→证据→独立 QA 签字→门禁发布」全流程，也未在 UI 中真实执行频道投递/定时唤醒。
5. **历史工作区基线**：仓库原本有大量前序未提交修改/未跟踪文件；本轮也未提交/发布，且真实验收产生的会话/项目仅在 `.devhome` 与 `workbench/tests/e2e/.artifacts/bot-unification-real/`，实例与自有浏览器已停止。不要整体回滚前序工作或其他人的改动。
