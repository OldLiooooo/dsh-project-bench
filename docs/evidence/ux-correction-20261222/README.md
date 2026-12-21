# 用户视角 UX 纠偏 · 复核、改动与真实 UI 验收

日期：2026-12-22（Asia/Shanghai）
范围：一轮有边界的 UX 纠偏（P0 统一 PM 入口、P1 收敛主路径、P2 状态文案），不做界面重做、不改 DSH 会话或 Agent Runtime。

## 0. 结论

- **P0 的两条 PM 打开路径在复核时确实仍存在**：顶部/概览走旧 `enterProjectPM`（`createPMSession` + `POST /pm`），消息页/Bot 团队走 `openBotChatFlow`，会话页又直接 `openSession`，三者对失效/未知/并发的处理不一致。
- 已统一到 `openProjectPMFlow → openBotChatFlow`：**当前项目 → 当前在任 PM Bot → 该 Bot 的唯一主会话绑定 → 打开/安全创建**。顶部、消息页、概览 PM 节点、会话页横幅/当前 PM 行、Bot 团队页都调用同一动作；旧 `enterProjectPM` 已删除。
- 复核还发现并修复了一个**真实阻断**：新的 `reserve-bot-session` 在显式重建时先把旧 active 绑定退休，随后 `complete` 撞上 active 会话约束，导致“重建会话”必然失败并可能把旧失效会话重新激活。现在旧 active 在整个新建过程保持不动，`complete` 在一个事务里归档旧行并切换，`abort` 只取消意图。
- 原先 `openBotChatFlow` 的并发第二次请求会拿到同一 credential 再调一次宿主创建；现在非创建者拿不到凭据，客户端也不会再新建。
- 真实 UI 已跑通：新项目首次开始 PM 对话、再次进入/DSH 重启后继续同一会话、5 个可达 PM 入口落在同一 DSH Session、A/B 切换隔离、默认页四类进展、中断说明与恢复指引、6 个视口宽度，以及无 PM/未初始化状态、真实换任 PM。

> 边界：真实 UI 使用**隔离的真实 DSH Web 实例 + 自有无头 Chromium**；其中模型是仅监听 loopback 的确定性替身，只用于验证会话/消息链路。它不代表真实模型质量或完整发布周期验收。

## 1. 隔离环境

所有运行工件位于 `.artifacts/ux-correction-20261222/`（gitignored，未写入用户日常 DSH profile 或会话）：

- 全新 `DSH_HOME`：`.artifacts/ux-correction-20261222/home`，由 `dev-install.mjs install --profile web` 安装当前仓库 bundle；独立 state/port `53340`。
- 独立 `chrome-headless-shell.exe`（149.0.7827.55），独立 `--user-data-dir`、CDP `9340`。
- loopback fake model（`127.0.0.1:18081`，OpenAI-compatible SSE；仅接受本次隔离请求）；`acceptance-model.patch.yml` 指到它。
- 5 个隔离工作区：A 北极星、B 南十字、C 状态样本、D 未初始化、E 暂无 PM。真实 UI 的状态夹具说明：C 的运行中 Run、待验收单元、中断会话由隔离项目库里的显式 display fixture 构造；D/E 只存在于该隔离 home。
- 原始 state 文件含 cookie/token，未复制到本目录；本目录只保留脱敏的断言 JSON 与视口截图。

## 2. 复核后成立的问题

| 编号 | 问题（基线/修复前证据） | 处理 |
| --- | --- | --- |
| P0-a | 顶部 `onEnterPM` → `enterProjectPM`（建新 `project-office` + `POST /pm`）；消息页/团队 → `openBotChatFlow`；会话页横幅/PM 行 → 裸 `runtime.openSession` | 所有入口统一到 `openProjectPMFlow`；旧函数删除；单飞 + 后端唯一预留 |
| P0-b | 显式重建：`reserveBotMainSession` 先退休旧 active，`completeBotMainProvisioning` 必撞 `ux_sessions_active_name`（普通 Bot）或“已有其他 active PM”（默认 PM）；随后 abort 只退休 provisioning；下次 reserve 又会把旧失效行 legacy 回填 | 旧绑定保留到 complete；重建意图独立存 meta；complete 原子归档/切换；abort 只清意图；已 retired/曾绑定的旧行不再从 legacy 回填 |
| P0-c | 同一个 Bot 的 provisioning 被第二次 reserve 时原样返回同一 credential，旧客户端可再调一次宿主 create，产生孤儿 DSH 会话；旧测试甚至断言了共享凭据 | 非创建者不再获得凭据；客户端只在 `created === true` 时调用宿主；返回 `provisioning` 供界面显示并重查 |
| P0-d | 旧 `enterProjectPM` 把宿主 unknown 当“仍存在”直接打开；旧 `/pm` 失败时仍 `openSession` 一个未登记会话；`completePmRotation` 吞 `bindError` 后继续打开 | 统一流程只接受明确存活；未知返回 unknown、不新建；轮换回写失败现在抛用户可读错误且不打开未登记会话 |
| P1-a | 初次进入只有“进入 PM 对话/开始对话”，无直接需求/PM 组织团队的说明；当前 PM 只在列表里；没有当前 PM 时只说“没有 Bot 成员”；未初始化工作区曾被显示成“工作区目录不存在” | 消息页首屏改为主入口卡 + 当前项目/当前 PM；新增无 PM、未初始化引导；host `listProjects`/`/projects` 区分“目录存在但未初始化” |
| P1-b | 首个普通使用页没有四类进展；`progress.inFlight` 又混了 in_progress + review | 默认消息页复用已加载的 Control Room 数据，展示 **需要我处理 / 执行中 / 待验收 / 已完成**；同一决策在两份账本出现只显示一次；待验收不混入已完成 |
| P1-c | 派单展开后匹配方式、风险、指定 Bot 与普通选择混排；Bot 设置全部平铺技术名，无角色/共享范围摘要 | 派单/风险/指定成员进嵌套高级详情；Bot 设置先给角色/模型/权限/共享范围，工具/领域/任务类型/推理强度收进“高级设置”，字段与保存 payload 全部保留 |
| P2-a | `requestJson` 丢掉服务端 `issues/hints/details`；`ErrorBanner` 只拼 `message (错误码)` 一行，无展开详情 | `ApiError` 保留载荷；统一错误条按“发生了什么/已有内容/下一步/查看技术详情”呈现；原始码与诊断只在 details |
| P2-b | 会话失败/中断仍显示 `失败 HOST_RESTART` 原始码；`failureDetail` 只截断在 title；无下一步 | `sessionFailureStory` 人话标题、保留声明、下一步；技术详情可展开；中断会话也进入默认进展的“需要我处理” |
| P2-c | 异常派单把 `probe.state` 等英文枚举直出、两处置按钮无条件显示、核对后不驱动建议 | 异常卡给 story + 推荐下一步；`host_confirmed` 不再显示会造成必然失败的“确认未启动”；仅存在关联会话时才显示“确认已启动”；技术字段进详情 |
| P2-d | 工作树绑定丢弃 `binding.reason`，仍像成功一样清空输入；单元只写“未验证” | 绑定后按 verified 给成功/未通过说明与原因；单元内显示“尚未通过核验”及可展开详情 |
| P1/P0 额外 | 全局 `localStorage` 页签记忆会让第一次进入新项目直接落到别项目的技术页；各项目局部状态（选中/展开/编辑 Bot）切项目不清 | 页签记忆按项目隔离；切项目清空 selected/expanded/settingsBot/docState；首次进入每个项目默认落“消息” |

### 未复现 / 未当作确定缺陷

- 未发现界面直接写“自动派单已经可靠实现”的原文；但原默认首选/成功色在只有 `chosen.botId`、没有 Run 时也显示成功。已改为缺 Run 时 `warn` + “尚未确认执行已启动”，并把按钮/说明改为匹配条件与拒绝边界。
- 旧的 12-20 截图早于当前未提交实现，全部只当历史参考，未用于本轮结论。
- “项目概览 PM 节点”在全新项目里没有进入树（树中的会话节点挂在切片下，当前 PM 主会话无 sliceId），因此本轮**没有在真实 UI 点到这个入口**；其代码已接同一回调，自动化覆盖走统一动作，但没有真实 UI 截图级证据。
- held-orphan 工作树锁、真实失败派单的跨刷新记录未在隔离 UI 中注入/目击；只做了代码路径复核和文案/测试补充，不声称为真实验收通过。

## 3. 行为改变 vs 仅展示改变

**实际行为改变**

- PM 入口统一：顶部、消息 hero、概览当前 PM 节点、会话页条幅/当前 PM 行、Bot 团队当前 PM 按钮，全部走 `actions.enterPM`（唯一 `openProjectPMFlow`）。历史 PM 行在会话页只作为“查看历史对话/查看会话”，不再伪装成当前 PM 入口。
- 首次创建并发安全：非创建者获得 `provisioning` 而不是重复创建；客户端 `enterProjectPM` 有同项目单飞；`openBotChatFlow` 只让 `created:true` 调 `sessions.create`。
- 显式重建协议：保持旧 active → `complete` 原子切换；旧会话行 ended + archived 指针、旧 binding retired 且保留旧引用；回执幂等；abort 保留旧绑定。回写成功后补 `markSessionStartInjection` 与 actor cache 失效。
- `reserve`/`complete` 持久化重建意图。`abort` 不再触碰旧 active。旧版本绑定过的 retired 行不会被 legacy 回填复活。
- 会话页 `openRow` 现在可打开 `kind='bot'` 等已有会话；`useSessionProjectContext` 用绑定 DSH ID 识别当前 PM，不只依赖 `kind='pm'`。
- 页签记忆按项目隔离，切项目重置选择/展开/设置 Bot/文档状态。
- 未初始化但目录存在的 workspace 在 `/projects` 返回 `exists:true, initialized:false`，从而进入初始化引导而不是“目录不存在”。
- `completePmRotation` 绑定失败时不再打开未登记会话；抛用户可读错误。
- 派单结果无 Run 时为 warning，不再以成功色报“实际负责人”。

**展示/文案/分组改变**

- 默认消息页的主入口卡、当前项目/PM 展示、四态进展（含点按跳转）。
- 未初始化、无 PM、PM 不可用/任职冲突/读取失败的说明与下一步。
- Bot 设置信息架构、Bot 团队列表摘要、派单高级分组、工作树绑定文案、会话失败条、异常派单项、错误条四段式 + 技术详情。
- 失败后重载类操作的按钮文字改为“重新读取”，不再假称“重试失败动作”；从缓存/快照读不到或未确认时不做成果保留保证。

### 主要文件

- [workbench/client.js](../../../workbench/client.js)：统一 PM 入口与单飞、四态进展、文案/组件/样式、错误载荷保留、Bot/派单高级分组、页签隔离。
- [workbench/host/bot-membership.js](../../../workbench/host/bot-membership.js)：重建意图/原子切换/回执、非创建者无凭据、legacy 防御。
- [workbench/host/control-plane.js](../../../workbench/host/control-plane.js)：回写后首步注入标记 + actor 失效。
- [workbench/host/registry.js](../../../workbench/host/registry.js)、[workbench/host/http.js](../../../workbench/host/http.js)：未初始化工作区状态修正。
- [workbench/tests/e2e/ui-client.test.mjs](../../../workbench/tests/e2e/ui-client.test.mjs)、[workbench/tests/unit/bot-main-session-lifecycle.test.mjs](../../../workbench/tests/unit/bot-main-session-lifecycle.test.mjs)、[workbench/tests/unit/bot-unification-i1.test.mjs](../../../workbench/tests/unit/bot-unification-i1.test.mjs)：新增/更新回归。

## 4. 自动化结果

| 命令 | 结果 |
| --- | --- |
| `node workbench/tests/e2e/ui-client.test.mjs` | **33/33 passed**（原 26 + 7 组 UX/P0 回归；见 [ui-client.log](checks/ui-client.log)） |
| 真实 SQLite host：`bot-main-session-lifecycle`、`bot-unification-i1/p0`、`control-plane-wiring`、`control-plane`、`api`（fresh `DSH_HOME`、并发 1） | **48/48 passed**（见 [targeted-unit.log](checks/targeted-unit.log)） |
| `node --check` 对全部改动 JS/MJS | 通过；`check-syntax` 的 JS 部分 165 parsed / 0 syntax errors（整脚本退出码 1 来自既有 `.tmp-crit*.txt` UTF-16LE 文件编码，不属于本轮改动） |
| `node workbench/scripts/check-doc-counts.mjs` | PASS（2 条规范句与代码实测一致） |
| 全量 unit（`node --test --test-isolation=none --test-concurrency=1 workbench/tests/unit/*.test.mjs`，fresh `DSH_HOME`） | **585/585 passed**（0 fail、0 skipped，575.6s；见 [full-unit.log](full-unit.log)） |

自动化覆盖新增：当前 PM 解析（任职/历史/禁用/冲突/旧快照）、重复点击/并发创建只调一次宿主、读取失败保留 details/hints、旧绑定缺失仅显式重建、四态不混账且决策去重、Bot 设置主/高级字段齐全、派单高级分组、错误条四段与技术详情、失败/中断故事、PM 换任后当前绑定、真实 host 重建原子性/失败取消保旧/回执幂等。

## 5. 真实 UI 验收（隔离实例）

通用：视口 1440×1000（响应式另见场景 7），Chromium 无头；DSH Web 真宿主；验证会话为真实 DSH Session，`/control-room`、`/snapshot` 与 UI 对照。

| 验收场景 | 实际操作与结果 | 证据 |
| --- | --- | --- |
| 1 新用户找到唯一 PM 主入口并开始 | A 初始 `botSessions=[]`；顶栏和消息 hero 都是“开始和项目 PM 对话”，文案说明可直接描述需求、PM 组织团队；点 hero → `/control-room` 出现恰好 1 个 active 主绑定（`bmb-45753e0f…`，generation 1，DSH `session-6e92ea99…`），DSH 切到会话并显示输入框；随后发送 `UX-A-01` 收到模型响应 | [10-a-first-entry.png](screenshots/10-a-first-entry.png)、[11-a-after-start-click.png](screenshots/11-a-after-start-click.png)、[flow-a-step1.json](checks/flow-a-step1.json) |
| 2 再进入继续同一会话 | 返回工作台后 A 显示“继续和项目 PM 对话”；点顶部入口，历史仍有 `UX-A-01`，发送 `UX-A-02` 收到精确回执；**重启同一隔离 DSH home** 后 hero 仍“继续”，打开后仍有 `A-01`/`A-02` 回执，bindingId/dshSessionId/generation 完全不变 | [20-a-return.png](screenshots/20-a-return.png)、[flow-a-reentry.json](checks/flow-a-reentry.json)、[flow-restart.json](checks/flow-restart.json)、[42-a-context-again.png](screenshots/42-a-context-again.png) |
| 3 所有可达 PM 入口同一 DSH Session | 在修复后逐个真实点击：顶部按钮、消息 hero、会话页条幅、会话页当前 PM 行、Bot 团队当前 PM 按钮。5 次都在主对话区看到 `A-02` 回执，`snapshot.sessions.length=1`，`botSessions` 仍只有同一 binding，DSH ID 相同 | [flow-a-entries.json](checks/flow-a-entries.json)、`screenshots/3-entry-*.png` |
| 4 A/B 切换不串上下文 | A/B 的项目名、PM 名（北极星 PM / 南十字 PM）、botId 与 DSH ID 都不同；切 B 时 hero 从“开始”变“继续”，主对话区无 A 历史，发送 `UX-B-01` 得回执；切回 A 主对话区只含 A 的 `A-01/A-02`，不含 B；之前从整个 `body` 测试把侧栏最近会话算成串上下文，已改用 DSH `_mainPanel` 主区重验并更正证据 | [40-b-context.png](screenshots/40-b-context.png)、[41-b-conversation.png](screenshots/41-b-conversation.png)、[42-a-context-again.png](screenshots/42-a-context-again.png)、[flow-ab.json](checks/flow-ab.json) |
| 5 三类状态同屏可找 | C 默认消息页四列：需要我处理 3（待拍板“上线前是否保留人工确认步骤”、中断会话、证据失效）、执行中 1（“实现登录页”/开发小北）、待验收 1（“完成首页改版”，明说实现已交付、等待独立验收）、已完成 0；同一待办不再因两账本重复显示。**注意**：独立验收受信权威未在 dev web 组合根注册，无法在真实 UI 造出 `effectiveVerification='passed'` 样本；`已完成` 列存在但此环境为 0，`verified` 归桶由自动化夹具覆盖 | [50-c-project-pulse.png](screenshots/50-c-project-pulse.png)、[flow-c-states.json](checks/flow-c-states.json) |
| 6 启动失败/中断看得懂 | 点击“执行中断”卡进入会话页：默认显示“DSH 重启后，任务会话中断了 / 已有内容：已保存的文档、证据和项目记录仍在；中断时没来得及保存的输出无法确认保留 / 下一步：先查看…再重试”，默认不出现 `HOST_RESTART`；展开技术详情才出现错误码、原始 `failureDetail`、发生时间。启动失败（`SPAWN_FAILED` 等）文案由自动化故事映射覆盖，未在真实 UI 注入一次真实启动失败 | [60-c-failure-sessions.png](screenshots/60-c-failure-sessions.png)、[61-c-failure-details-expanded.png](screenshots/61-c-failure-details-expanded.png)、[flow-c-failure.json](checks/flow-c-failure.json) |
| 7 常用/窄面板可读、可达 | 1440/1280/1024/900/760/640 六档：`.wb-root` 实际宽 1160/1000/744/844/760/640；`.wb-detail-scroll.clientWidth === scrollWidth` 全部相等，根/文档无横向溢出，`clipped=[]`、`hitFail=[]`（主入口和全部 pulse 按钮可见且命中）；四列在 ≤880 的 detail 容器降为两列（900 视口 2×399px），≤470 降单列；顶栏/主按钮在 640 仍完整可见 | [flow-responsive.json](checks/flow-responsive.json)、`screenshots/70-width-*.png` |

补充真实 UI 证据：

- **无 PM**（E）：状态条说明“这个项目还没有在任 PM / 已有记录不会删除 / 下一步去成员页”，顶栏主按钮变为“查看项目成员”，不再给假对话入口 → [90-no-pm.png](screenshots/90-no-pm.png)、[flow-edge-states.json](checks/flow-edge-states.json)。
- **未初始化**（D）：原先真实 UI 误报“工作区目录不存在”；修复 `/projects` 后显示“把这个工作区变成项目”、已有文件不删除、初始化按钮 → [91-uninitialized.png](screenshots/91-uninitialized.png)、[flow-edge-states.json](checks/flow-edge-states.json)。
- **真实换任 PM**（B）：UI 内让普通成员“南十字副手”建立自己的主会话，再到成员页点“任命为 PM”；顶栏/hero 立刻变为新 PM，消息按钮带新 PM 的 `dshSessionId` 打开新会话（无旧 PM 的 `UX-B-01`）；旧 PM 行仍在项目快照但 status=ended，旧 Bot 不再是在任 PM → [96-b-pm-changed-members.png](screenshots/96-b-pm-changed-members.png)、[97-b-pm-changed-messages.png](screenshots/97-b-pm-changed-messages.png)、[98-b-new-pm-conversation.png](screenshots/98-b-new-pm-conversation.png)、[flow-pm-change.json](checks/flow-pm-change.json)。
- **Bot 设置/派单高级详情**：真实 UI 中 Bot 设置首屏只有角色/模型/权限/共享范围摘要 + 角色说明/模型字段；展开高级设置才见工具、领域、任务类型、风险、推理强度。派单展开后只有交付单元/工作项/按钮；再展开“高级选项”才见指定成员/风险 → [81-bot-settings.png](screenshots/81-bot-settings.png)、[82-bot-settings-advanced.png](screenshots/82-bot-settings-advanced.png)、[84-dispatch-basic.png](screenshots/84-dispatch-basic.png)、[85-dispatch-advanced.png](screenshots/85-dispatch-advanced.png)、[flow-ui-details.json](checks/flow-ui-details.json)。

## 6. 遗留与需要决策

1. **“已完成”真实样本缺口（需产品/架构决策）**：dev web 组合根没有注册 `registerAcceptanceAuthority`，`trustOf` 按 ADR-0014 fail-closed，任何证据在 web 实例都 `evidence-untrusted`。这不是本轮 UX 应擅自放宽的安全边界；但结果是租户默认页四态中的“已完成”在运行时几乎恒为 0。需决定由哪个组合根/受保护宿主注册验收权威，或是否调整“已完成”的含义/标注。本轮保留“只认 verified”的诚实口径，自动化夹具覆盖了 verified 归桶。
2. **provisioning 无人回收**：首个创建者 reserve 后崩溃/响应丢失时，后续请求会得到 `provisioning` 且不再新建（安全），但没有超时回收/显式放弃入口。用户能看到“正在创建，请稍后重查，长时间无进展运行对账”。需要后续决定 stale 预留的受控回收策略，不能自动建第二条。
3. **派单失败记录的刷新后可见性/真正重试**：旧的 `bot_dispatch_requests.status='failed'` 仍不在 control-room `abnormalDispatches` 里，同表单同参数的确定性 requestKey 仍会重放原失败。本轮改了错误呈现与“不保证直接重试”的边界，没有实现 failed 历史视图/新请求键流程。
4. **held-orphan 工作树锁**：控制面快照仍不暴露锁定原因/恢复入口，本轮只改善了普通未通过核验的原因回显与文案，不能声称工作树异常恢复闭环已完成。
5. **`交接换人`旧链路**：仍使用 `POST /pm` 建立同 Bot 的新 `project-office` 会话；默认 PM 下会同步更新主绑定，非默认 PM 下会失败（现在明确报错，不再打开未登记会话）。要彻底统一到 Bot 主会话轮换需独立的协议/迁移工作，未在本轮扩大范围。
6. **新 PM 的会话标题**：经统一 `sessions.create({agentPreset:'project-task'})` 创建后，DSH 自带会话页标题显示“项目任务会话”，但 PM 徽标/项目绑定/会话面板 PM 语义已按任职识别；若要让 DSH 标题也显示 PM 名，需要扩展会话创建参数，属另一项改动。
7. **真实 UI 未逐项注入**：项目概览 PM 节点（新鲜项目树不可达）、真实启动失败（`SPAWN_FAILED`）与 held-orphan 仅自动化/代码覆盖，没有真实 UI 截图级证据；无头浏览器只代表 Chromium Web 视口，不等同原生桌面或真实手机。
