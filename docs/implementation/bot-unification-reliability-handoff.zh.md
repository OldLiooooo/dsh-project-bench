# Bot 统一架构可靠性迭代交接（I5–I8）

日期：2026-12-20  
输入：仓库实现复审发现的 5 个逻辑问题（3 个 P0、2 个 P1）与产品补充规则「并行单位是任务/方向，不限于插件；同一 Bot 能否同时承担多个方向由 PM 决定」。

## 1. 修复结果

| 审计项 | 处理 |
| --- | --- |
| **P0-1 正常完成被重启判失败** | 新增 [run-lifecycle.js](../../workbench/host/run-lifecycle.js)，在 `store.endSession` 的同一事务里同步 Session → Run → Assignment → WorkItem：`done → succeeded/completed/done`，`failed → failed/failed/pending`，`ended → cancelled/cancelled/pending`，中断仍为 `failed/failed/pending`。QA 的 `session_finish_qa`、任务的 `session_finish_task`、只读调研的 `session_report` 收工都走这一入口；旧路径无 `context.runId` 自动跳过。重启对账只扫 active 会话，已 done 的任务不再改判，也不会因残留 active Assignment 阻塞下一次派单。 |
| **P0-2 重复派单 / 自建自验** | 派单在写意图的同一 `BEGIN IMMEDIATE` 事务内做原子预占：`bot_dispatch_requests` 增加未决工作项唯一索引；`workItemOccupant` 同时检查活动 Assignment 与未决意图；`assertIndependent` 把 `pending_host/starting_host/host_confirmed/unknown` 意图按 `result_json.kind` 纳入交付单元角色关系。同一工作项第二请求（实现或 QA）一律 `WORK_ITEM_ALREADY_ASSIGNED`；同一 Bot 同单位先实现后 QA 或先 QA 后实现都 `INDEPENDENCE_CONFLICT`，均零宿主启动。 |
| **P0-3 未确认即成功** | 明确状态：`pending_host`（已预占）→ `starting_host`（正在调用宿主）→ `host_confirmed`（`startActivation` 已明确返回并持久化 `host_confirmed_at/host_session_row_id`）→ `succeeded`（真实 DSH ID 回填 Assignment/Run）。同键在启动中重复提交返回 `DISPATCH_START_PENDING`，不再返回 succeeded；不同键同工作项在启动中返回 `WORK_ITEM_ALREADY_ASSIGNED`。重启后遗留 `pending_host/starting_host` 即使有本地预建 active 会话，也只标 `unknown` 并保留预占，不生成 Assignment/Run、不自动重发；只有 `host_confirmed` 才能由对账补绑定。 |
| **P1-1 首轮身份/记忆时间差** | `spawnTaskSession` / `spawnQaSession` 在任何宿主调用前预登记会话，`executeUnifiedDispatch` 把 `botId/botRole/unifiedRequestId/assignmentId/runId/configVersion/provider/model/standingLimits/configSnapshot` 直接写入预登记上下文。`startActivation` 当下 `resolveSessionMember`/`resolveActor` 即可解析 botId，`bot-memory-prompt` 首轮 prompt 已能注入该 Bot 长期记忆；任务与 QA 均验证。配置快照（含 rolePrompt）随会话冻结，旧 Run 不受后续编辑影响。 |
| **P1-2 全局 Bot 只是资料不是团队** | `ControlPlane.adoptGlobalBot(botId)` / `join-bot-from-template`：把全局模板资料复制为当前项目成员，幂等、不改全局模板、不自动授 PM；加入后才可派单。界面 Bot 列表对未加入模板显示「加入项目」，项目成员显示设置/打开对话。 |
| **产品规则：PM 决定多方向并行** | 新增项目策略 `execution.parallelSameBot`（默认 `false`，按项目隔离）。PM 工具 `configure_work_policy(parallelSameBot, reason)`、HTTP `set-work-policy`、面板「启用/关闭多方向并行」均写 `team/work-policy-changed` 审计。关闭时同一 Bot 在本项目同时只接一个方向（活动 Assignment 或未决意图都算占用），点名直接 `PARALLEL_WORK_DISABLED`，自动匹配跳过忙 Bot 或选空闲者；开启后同一 Bot 可并行多个不同 WorkItem/方向，不限插件；但同一工作项仍唯一负责人、同一交付单元仍禁止自建自验。关闭只影响新派单，不中断已运行 Run。 |

## 2. 新增工具与数据迁移

- 工具总数 56 → 58：PM 新增 `join_bot_from_template`、`configure_work_policy`；PM 可见 40 → 42。
- schema v19（`migrateV19`）：`bot_dispatch_requests` 增加 `host_confirmed_at`、`host_session_row_id`；增加未决工作项唯一索引 `ux_bot_dispatch_requests_inflight_item`、`ix_bot_dispatch_requests_bot_status`。迁移幂等。
- 新增 [run-lifecycle.js](../../workbench/host/run-lifecycle.js)，并把 `orchestration.syncUnifiedRunOnInterrupt` 改为调用它，避免两套收工语义。

## 3. 自动化验证（2026-12-20，Windows / Node v26.11.1）

| 验证 | 结果 |
| --- | --- |
| `node --test --test-isolation=none workbench/tests/unit/bot-unification-reliability.test.mjs` | **12/12 通过**：正常收工、QA 通过/拒签真实工具、失败/取消、启动前原子预占与双向独立验收、启动确认门/失败释放/unknown 遗留、任务与 QA 首轮身份记忆、全局模板加入/PM 并行策略/跨项目隔离，以及提前收工、旧遗留 done 恢复、unknown 人工释放/恢复、未决状态阻止回退 |
| 全量 unit（`--test-isolation=none --test-concurrency=1 workbench/tests/unit/`） | **442 tests：442 pass、0 fail、0 skipped** |
| `node workbench/tests/e2e/ui-client.test.mjs` | 25/25 通过（前端策略按钮与模板加入改动后） |
| `node workbench/tests/e2e/negative.test.mjs` | 10/10 通过 |
| `node workbench/scripts/check-doc-counts.mjs` | PASS（58 工具、PM 42、host 56 模块、catch 197/465 已同步） |
| 真实隔离 DSH HTTP 冒烟（53310，`new-unified` 工件） | schema v19 迁移加载成功；`set-work-policy true/false` 两次 200 且 control-room `workPolicy` 同步变化并恢复 false；`register-global-bot` 后模板 `projectMember=false`，`join-bot-from-template` 后 `projectMember=true, appointments=[]`；时间线出现 `team/work-policy-changed` 与 `bot/joined-from-template`。实例已停止，53310 无监听 |

新增/更新测试说明：
- 旧「双击并发」用例改为断言第二次提交在宿主未确认时得到 `DISPATCH_START_PENDING`，只有确认完成后同键重放才返回同一 Run。
- 旧 I2/I3 同 Bot 多任务用例显式设置 PM 并行策略后才并行，符合新的产品默认。
- P0-3 用例覆盖 `starting_host + 本地 active 会话` 不再被当成功，以及只有 `host_confirmed_at` 才能补绑定。

## 3.1 复审追加修复（提前收工 / 人工恢复 / 切换遗漏）

- **P0 提前收工**：`finalizeFromSession` 在绑定完成后读取会话最新状态；若收工工具早于宿主确认已把 Session 置为 `done/failed/ended/interrupted`，先建立关联再按真实终态调用 `syncUnifiedRunOnSessionEnd`，不再一律留下 `running/active/in_progress`。`finalizeFromSession` 在会话已终态时也不会先把 WorkItem 写成 `in_progress`。
- **P0 旧遗留恢复**：`reconcileStaleSessions` 对 `openRuns` 中关联的非 active 会话改为按 `srow.status` 调 `syncUnifiedRunOnSessionEnd`：`done→succeeded/completed/done`、`failed/interrupted→failed`、`ended→cancelled`，不再统一 `HOST_RESTART`。`result.runsRecovered` 统计按终态恢复的成功数，`runsInterrupted` 只计真实失败/中断。
- **P1 异常任务人工入口**：`unknown` / `host_confirmed` 派单出现在 `control-room.abnormalDispatches`，工作项列表内嵌「异常任务」详情：占用原因、负责人、关联会话（名称/状态/DSH ID）。提供三个动作：
  - `recheck-dispatch`：只读核对宿主 live Agent（`index.js` 注册 probe；不重发、不改状态），写 `dispatch/recheck` 事件；
  - `resolve-dispatch decision=not_started`：仅 `unknown` 且无已生成 Run 可用；结束预建会话、释放租约、意图标 `failed/RELEASED_NOT_STARTED`、工作项回 `pending`，写 `dispatch/occupancy-released`，之后可用新请求键重新派单；
  - `resolve-dispatch decision=started`：用关联会话恢复绑定（必要时按真实终态同步），写 `dispatch/manual-recovered`。
  - 另提供 `list-dispatch-exceptions` 只读 HTTP 动作；UI 在现有「工作项与派单」页工作项详情内展示，不需要新页面。
- **P1 调度切换遗漏**：`setSchedulerMode` 切回 legacy 改用 `INFLIGHT_DISPATCH_STATUSES`（`pending_host/starting_host/host_confirmed/unknown`）统计，任一未决都 `CONFLICT` 并返回 `byStatus`；`schedulerAudit` 也计入 `host_confirmed/unknown`。

追加验证：`bot-unification-reliability.test.mjs` **12/12** 通过（新增提前收工、旧遗留 done 恢复、unknown 人工释放/恢复/核对、unknown/host_confirmed 阻止回退 4 个用例）；全量 unit **442/442** 通过；UI 契约 **26/26** 通过（新增异常任务详情渲染）；负向 10/10；文档守卫 PASS。

## 4. 仍未完成 / 边界

- 以上为真实 SQLite 临时库 + 真实领域/仓储/工具 + 可控宿主启动替身回归；本轮未重新启动隔离 DSH 实例验证新修复在真实模型/真实宿主下的表现，也未做三个真实插件/方向同时开发的长时验收。
- `unknown` 遗留意图仍不会自动释放或自动重发；现在由工作项详情内的「异常任务」入口人工核对后选择释放或恢复关联。宿主探测只报告当前是否有 live Agent；`not-live` 不等于证明从未启动，最终由人确认。未在真实 DSH 实例上重演本轮的提前收工/unknown 人工入口。
- 全局模板加入目前从已有 Registry 模板复制资料；跨项目统一配额/公平调度尚未实现。
- 工作区仍有前序未提交修改和未跟踪核心文件；本轮未提交/发布，提交时必须把新增的 `workbench/host/run-lifecycle.js`、`workbench/host/unified-dispatch.js`、`workbench/host/bot-membership.js`、`workbench/storage/schema.js` 等核心文件完整纳入。
