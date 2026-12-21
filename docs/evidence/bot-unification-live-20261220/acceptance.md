# Bot 统一架构：真实隔离 DSH 实例验收记录

日期：2026-12-20（Asia/Shanghai）  
对象：`workbench` 当前工作树的 Bot 统一 I1–I4 实现。  
结论：**真实隔离实例的 I1/I2/I3/I4 关键路径已通过；随后又用自有 headless Chromium 完成了主要真实 UI 操作与截图验收（见 [真实浏览器 UI 验收记录](../bot-unification-live-ui-20261220/README.md)，并据此修复 3 个前端缺陷）。生产项目迁移、完整发布周期观察、原生桌面/窄屏验收与完整业务交付闭环仍未执行。**

## 1. 环境与边界

- OS：Windows；Node v26.11.1；真实 DSH Web profile，由 `node workbench/scripts/dev-instance.mjs start --port 53310 --home .devhome --patch workbench/tests/e2e/devhome-model.patch.yml` 启动。
- `DSH_HOME` 为工作区内的 `.devhome`（隔离测试环境），未连接或修改 `C:\Users\oldap\.dsh` 的 desktop profile/真实项目。
- 真实验证经过 cookie 鉴权后的 HTTP `/project-workbench/api/*`、真实 DSH RPC（`workspace/create`、`session/create`、`session/prompt`、`session/page`、`session/state`）与真实 `ctx.subagents.startActivation`。真实模型回合成功完成（provider `a` / model `gpt-6.1-sol`），没有使用模型响应替身。
- 验收后测试实例已 `dev-instance.mjs stop`，端口 53310 无监听。
- 新项目数据：`.devhome` 外部 store 与 `workbench/tests/e2e/.artifacts/bot-unification-real/projects/new-unified`。旧项目工件：`workbench/tests/e2e/.artifacts/instance-project`（历史测试工件，不是生产项目）；备份在 `workbench/tests/e2e/.artifacts/bot-unification-real/backup/instance-project-store-pre-migration`。
- 日志不记录登录 token 或凭据；实际 cookie/token 保存在被 git 忽略的 `.artifacts` 实例状态中，本报告不复制。

## 2. 真实实例补丁（真机先暴露、后补回归）

| 缺陷 | 真机表现 | 修复与回归 |
| --- | --- | --- |
| HTTP/面板统一派单未提供真实 `AbortSignal` | 真实 `ctx.subagents.startActivation` 报 `Cannot read properties of undefined (reading 'throwIfAborted')`，HTTP 400 `SPAWN_FAILED`；但 intent=trace failed、执行会话 failed、Assignment/Run=0、WorkItem 仍 pending，未泄漏租约 | `executeUnifiedDispatch` 缺省使用 `new AbortController().signal`；真机重试成功，单测继续覆盖 |
| 重启只对账 sessions，未同步统一 Run/Assignment/WorkItem | 真实重启后 sessions 已 interrupted，但控制面 Run 仍 `running`、Assignment active、WorkItem `in_progress`，工作项被永久占用 | `syncUnifiedRunOnInterrupt` 在 dispose 与启动对账时同步 failed/pending 并写 `dispatch/run-interrupted`；另补扫历史遗留「session 已中断但 Run 还 active」，由 context.runId 精确匹配。真机再次重启后 3 个旧 Run 全部 failed、工作项 pending，新键重试成功 |
| 控制面错误丢弃 details，前端拿不到结构化拒绝原因 | HTTP 只返回 code/message，`impact` 不可读 | `http.js` 两处 control 适配保留 `error.details`，DETAIL_KEYS 增加 reason/alternatives/impact 等；真机 `BOT_DISABLE_BLOCKED` 返回 `impact.activeAssignments=1` |
| 旧项目级 `bots.profiles` 未纳入统一成员 | 旧工件中的 `ui-bot` 在迁移预检中缺席 | preflight 增加 `adopt-legacy-bot`，apply 采纳为项目成员 `source=legacy-project`、不授 PM；真机旧工件迁移实际产生两项 action 并成功 |

## 3. 真实主会话/重启证据

- 新项目 `/init` 后 `control-room`：`scheduler.mode="unified"`，`project_bots` 有 `pm:proj-1dcbca60-…`「项目经理」，唯一 active 任职 `role=PM, appointedBy=project-default`，`botBindings=[]`、`botSessions=[]`。
- `POST /control {action:"reserve-bot-session",botId:pm}` → `200`，`reservation.mode="provisioning"`、绑定 generation=1；真实 `POST /api/session/create {cwd,agentPreset:"project-task"}` → `session-c5b3b779-ed72-45ec-b401-c0f8e7b543b0`；`complete-bot-session` → `200`，创建项目行 `session-c2d5ed00-…`，`kind=pm,name=项目办公室,dshSessionId=session-c5b3…`，绑定 active。
- 已 active 后再 `reserve-bot-session`：`mode:"existing", created:false`，仍为同一绑定/Dsh ID。错误凭据 `complete-bot-session` 返回 `404 NOT_FOUND`。
- 真实模型一轮后重启：控制面仍为同一 PM Bot、同一 `dshSessionId=session-c5b3…`、generation=1、`mode=unified`；`session/page` 仍读到 20 条历史 records（含 `user/message`、`assistant/message`）。
- 重启后真实提示 PM：`session/prompt` accepted，`session/state` 最终 running=false、cursor 前进；`session/page` 记录真实 `tool/call: project_status`，tool result 正常 JSON 且 `self.actorKind=pm`。

## 4. 真实统一派单与权限证据

| 场景 | 实际结果 |
| --- | --- |
| 首次真实 direct（未修 signal） | HTTP 400 `SPAWN_FAILED`；`scheduler-audit` failed=1,totalAssignments=0；WorkItem pending、执行会话 failed，后续新键可恢复 |
| `direct → b-bot`, risk quick | HTTP 200；`mode=direct, chosen.botId=b-bot`；Assignment.ownerBotId=b-bot；真实 Run `run-dr-5295f7cf…` running，真实宿主子会话 `195a2d41-32b6-4f98-9421-d14c5e4350fc`；Run.context botId=b-bot,configVersion=1 |
| 同时间段真实 `auto`, risk quick | 选中 `c-bot`（maxRisk=quick 与风险匹配；现有确定性路由），Assignment/Run owner=c-bot；没有按调用方期望伪装，也没有把 direct b-bot 改派 |
| 同请求键 `real-direct-2` 真机重放 | HTTP 200；`replayed=true, created=false`，同 Run、同 DSH ID；无第二次宿主启动 |
| 同键不同 brief | HTTP 400 `CONFLICT` |
| 更新 a-bot：rolePrompt `REAL-PERSONA-A: 真机人格标记。` | HTTP 200，configVersion=2；旧 b-bot Run.context.configVersion 仍=1 |
| `auto`, risk standard | 选中 `a-bot`；Assignment owner=a-bot；真实 Run `run-dr-b5123ab6…`，context `botId=a-bot, configVersion=2`；新 Run 使用更新后的配置版本 |
| `direct → c-bot`, risk standard（c-bot 最高 quick） | HTTP 400 `TARGET_NOT_ELIGIBLE`；错误说明指定成员不具备能力/风险资格、不会降级；scheduler-audit 请求总数不增；该工作项保持 pending |
| 停用仍有活动 Assignment 的 b-bot | HTTP 400 `BOT_DISABLE_BLOCKED`；`details.impact={botId:"b-bot",activeAssignments:1,blocked:true,activeSchedules:0,channelCount:0,...}` |
| PM Bot `deniedTools=["project_status"]` | HTTP update 200，configVersion=2。真实提示 PM 调用 `project_status`；模型确实发出两次 `tool/call: project_status`，工具结果原文：`Error: Bot pm:proj-… 的全局策略明确禁止工具 project_status`；模型回答“调用失败：全局策略明确禁止使用 project_status 工具”。恢复 `deniedTools=[]` → configVersion=3 |
| PM 离线（刚重启）时调用统一派单 HTTP | HTTP 400 `PM_AGENT_UNAVAILABLE`；信息“在任 PM 当前没有 live Agent；未写派单意图、未启动会话”；audit total 4→4 |
| 重启后的真实对账 | 控制面 3 个旧 Run 均 failed：b-bot/c-bot 为 `INTERRUPTED`，a-bot 为 `HOST_RESTART`（历史孤儿 Run 补同步结果）；对应 assignments failed；4 个「真机」WorkItem 全部 pending；`dispatch/run-interrupted` 事件 3 条；PM 主绑定仍 active 未受影响 |
| 重新提示物化 PM 后真机重试 | 请求键 `real-retry-after-restart` 返回 HTTP 200，新 Run `run-dr-08feb60c-2c56-419e-8bb7-faa005f9ef03`、新真实子会话 `5aeaac69…`、owner b-bot；旧失败 Run 保留。最终 audit `{succeeded:4,failed:1,total:5,totalAssignments:4}`；`real-direct-2` 对应旧 Run 仍 failed |

观察到的真实会话产物：隔离 `.devhome/sessions` 有对应项目目录；`.devhome/storages/session_projcache/sessions` 找到实际子会话 `195a2d41…`、`97a0f334…` 等文件。未直接通过 `session/page` 读取子会话：DSH 对该调用返回 `session/agent-busy`（要求通过 durable parent address/subagent delivery 访问），本报告不把未读取内容写成已验证。子会话实际模型输出未纳入断言。

## 5. 旧项目工件迁移与备份恢复证据

- 被测旧库：`instance-project` 外部 store `…/.devhome/storages/project-workbench/764f8ec7b1bb5bea/project.db`，实际历史 25 条 sessions、`scheduler.mode=legacy`；真实 PM active 行 `id=sess-06f90b25-b7eb-46ec-abaf-f1c3fb24d239`、`dsh_session_id=session-a28f6538-edbe-4df6-917a-03df9387e8d3`、`context_json={"source":"project-workbench"}`，DSH 侧实际存在 `ui-bot` 主会话。
- 停止实例后复制整个 store 到 `backup/instance-project-store-pre-migration`；原/备份 `project.db` SHA256 一致。复制备份到 `backup/restore-check`：`PRAGMA integrity_check=ok`、sessions=25、`project_bots=0/project_appointments=0/bot_main_bindings=0`。
- 预检（实际 HTTP POST `/control` `bot-unification-preflight`）：
  - HTTP 200、`ok=true`、`conflicts=[]`、`revision=150`、`dryRun=true,writes=0`；
  - `actions`：`map-legacy-pm`（默认 `pm:<projectId>`，sessionId=sess-06…）、`adopt-legacy-bot`（`ui-bot`，active）；
  - 预检前后控制面 appointments 0、bindings 0。
- 干跑 `migrate-bot-unification`（不带 apply）：HTTP 200，`dryRun=true, applied=undefined, actions=2`。
- 正式提交 `apply=true, expectedRevision=150`：HTTP 200，`applied=true, changed=2, revision=154`。
- 提交后：
  - 旧 PM 行 id/DSH ID/名称/kind/status 来自原行，`sessions` 总数仍 25；active 任职仅默认 PM Bot generation=1，`appointedBy=legacy-pm-migration`；
  - `project_bots`：`pm:<id>, source=legacy-pm, legacy_pm_session_id=sess-06…` 与 `ui-bot, source=legacy-project`；ui-bot 无 appointments；
  - `bot_main_bindings`：仅默认 PM `session_id=sess-06…, dsh_session_id=session-a28…, status=active, generation=1`；
  - 控制面 `scheduler.mode` 仍为 `legacy`；PM `snapshot.pm` id/DSH ID 不变；
  - `botSessions` 同时包含默认 PM（有 generation）与既有 ui-bot 主会话（旧行兼容无新 binding）。
- 重放：`apply=true, expectedRevision=154` → `applied=false, changed=0, revision=154`；过期 `expectedRevision=150` → HTTP 400 `CONFLICT`。
- 停止实例后读取迁移后正式隔离库与备份还原库：两者 integrity ok；25 条 `sessions` 全列 JSON 完全一致，SHA256 前 16 位均为 `5466bd3b393d32da`；迁移库新增 `project_bots` 两行、appointments 一 active、bindings 一 active。证明本次映射事务没有改写旧会话历史，备份可用于启用前回滚。

## 6. 正式回归（权限放宽后的最终结果）

| 命令 | 结果 |
| --- | --- |
| `node --test --test-isolation=none --test-concurrency=1 workbench/tests/unit/` | 430 tests / 430 pass / 0 fail / 0 skipped；含 `criteria.test.mjs` 8/8（此前沙箱 EPERM 已消失） |
| `node workbench/tests/e2e/ui-client.test.mjs` | **25/25 pass**（真机 UI 后新增成员页 null 首帧、显式 sessions.create 回归及 errorText 403 断言） |
| `node workbench/tests/e2e/negative.test.mjs` | 10/10 pass |
| `node workbench/scripts/check-doc-counts.mjs` | RESULT PASS（9 条规范句；工具 56、PM 可见 40、host modules 55、tables 28、triggers 22、catchEmpty 194/catchTotal 448） |

最终新增回归中与真机发现直接对应的用例：`bot-unification-i2.test.mjs` 的「重启对账：已启动 Run 的执行会话失联 → Run/Assignment failed、工作项释放，可新键重试」覆盖 active 会话中断与旧版遗留 orphan Run 两种路径；`bot-unification-i1.test.mjs` 的「旧项目注册的普通 Bot 随迁移成为项目成员，保留能力但不获得 PM 任职」。

## 7. 仍未验证 / 限制

- 未对真实用户项目执行 migration apply；仅对隔离历史测试工件演练，且未动 `C:\Users\oldap\.dsh` 或用户源码仓库。
- 未选择真实旧项目完成一个完整发布周期观察；I4 正式退出指标（如长期旧直接启动计数、错投、跨项目记忆）不能由一次冒烟替代。
- HTTP/RPC 轮次未覆盖真实点击；后续独立轮次已用自有 headless Chromium 在 1440×1000 完成消息页、PM 历史、Bot 设置保存、派单失败/成功回显、开始/继续对话、PM 任命往返的真实 DOM 操作（见 UI 验收记录）。仍未在用户原生 DSH 桌面窗口、窄屏/小侧栏、不同 DPR 或键盘无障碍路径下逐屏验收。
- 真实子会话只完成宿主启动与简短模型回合；未完整跑「实现工作项→提交证据→独立 QA 签名→门禁发布」的真实业务闭环，未验证实际频道投递/定时唤醒的真实端到端。
- 所有真实运行产生的数据都在 `.devhome` 与 `workbench/tests/e2e/.artifacts/bot-unification-real/` 隔离目录；未提交/发布代码。
