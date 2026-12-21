# Bot 统一迭代 P0 落地交接

日期：2026-12-20  
范围：只交付 [Bot 统一迭代方案](../design/bot-unification-plan.zh.md) 的 **P0 先行修复**。I1–I4 未实现，方案中的最终身份/派单/界面模型仍是目标，不是本次上线内容。

## 1. 用户可见变化

### 派单不再假装已点名

- 派单界面移除了不会发送给后端的 Bot 下拉框，只剩「自动派单」；提交前明确显示自动匹配，提交后只回显接口返回的实际负责人（含重放与未返回负责人两种诚实提示）。
- 面板不再写死 `projectId: 'ui'`，项目归属由后端从项目库上下文覆盖。
- 后端在租约获取、幂等重放、Assignment/Run 写入之前统一校验模式：`mode: 'direct'`、携带 `targetBotId`，或未知 `mode` 一律 `INVALID`，不会降级成自动排序，也不会把同幂等键的旧自动派单重放冒充点名成功。
- 旧调用不带 `mode` / `targetBotId` 仍按自动匹配；旧 `prefer` 仍只影响排序。

### 打开 Bot 先查再建

- 普通 Bot 每次打开先读最新 `botSessions`；已绑定且宿主确认存活时只打开原 DSH 会话。连续打开十次的测试里，宿主创建调用与重新绑定请求均为零。
- 读取绑定失败与「从未绑定」分开：读取异常返回 `BOT_SESSION_READ_FAILED`，不创建、不绑定、不覆盖任何记录。
- 宿主状态未知只返回 `unknown`，界面提示恢复连接后重查；不会把未知当作旧会话已失效。
- 宿主确认旧会话不存在时返回 `rebuild-required`，界面说明原会话已失效且旧记录保留；用户点击「重建会话」后才调用宿主创建，并携带所确认的旧 DSH ID。
- 后端同一 Bot 重复绑定同一 DSH ID 是幂等的，不新增行、不写事件。普通绑定若企图把已有绑定悄悄换成另一个 DSH ID，返回 `CONFLICT` 且不改旧行。
- 显式重建在一个事务里归档旧行并创建新行：旧行保留原 `dsh_session_id`，状态改为 `ended`，上下文记录 `archived` / `supersededBySessionId` / `supersededByDshSessionId`；新行记录 `replacesSessionId` / `previousDshSessionId`，并写 `session/rebind` 事件。旧的 DSH 引用没有被 UPDATE 覆盖。
- 同一 Bot 出现多个 active 主会话绑定按冲突阻断，不猜、不打开、不新建。

## 2. 主要改动位置

| 位置 | 改动 |
| --- | --- |
| [dispatch-service.js](../../workbench/application/dispatch-service.js) | P0 模式闸门 `assertDispatchModeSupported`；在预演、派单、幂等重放之前生效；结果带 `mode: 'auto'` |
| [control-plane.js](../../workbench/host/control-plane.js) | `dispatchTask` 在租约前校验模式并固定库归属；`bindBotSession` 幂等/冲突/显式重建归档与指针 |
| [control-http.js](../../workbench/host/control-http.js) | HTTP 派单从已验证项目库取 `projectId`；绑定入口透传 `rebuildExisting` / `expectedDshSessionId` |
| [client.js](../../workbench/client.js) | `openBotChatFlow` 先查再建、恢复提示、显式重建；`DispatchForm` 仅自动匹配； `DispatchOutcome` 只显示接口负责人；新增纯函数测试缝 |
| [ui-client.test.mjs](../../workbench/tests/e2e/ui-client.test.mjs) | 新增 6 组 P0 UI/动作回归：十次打开、读取失败、未知/失效/重建、首次创建与多绑定冲突、自动派单标识及回显、恢复提示 |
| [bot-unification-p0.test.mjs](../../workbench/tests/unit/bot-unification-p0.test.mjs) | 新增 4 组控制面/基线回归：闸门与重复回调、HTTP 零写库与实际负责人一致、绑定归档保留引用、基线结构 |
| [control-plane-wiring.test.mjs](../../workbench/tests/unit/control-plane-wiring.test.mjs) | 旧「重复绑定直接覆盖 DSH ID」用例改为新语义：同 ID 幂等，换 ID 显式重建并保留旧行 |
| [bot-unification-baseline.v1.json](../../workbench/tests/fixtures/bot-unification-baseline.v1.json) | 脱敏合成基线：旧 PM、普通 Bot、任务、QA 四类会话；由 [capture-bot-baseline.mjs](../../workbench/tests/probes/capture-bot-baseline.mjs) 从临时库生成，可 `--check` 防漂移 |
| [workbench-design-logic.zh.md](../archive/pre-bot-v1/workbench-design-logic.zh.md) | 更新实测 catch 总数 408 → 413（空 catch 仍 184） |

## 3. 本次验证结果（2026-12-20）

环境：Windows、Node v26.11.1；测试使用工作区内 `DSH_HOME`。

| 命令 | 结果 |
| --- | --- |
| `node workbench/tests/e2e/ui-client.test.mjs` | `passed=22 failed=0 skipped=0`，含新增 6 组 P0 用例 |
| `node --test --test-isolation=none workbench/tests/unit/bot-unification-p0.test.mjs` | 4/4 通过 |
| 除 `criteria.test.mjs` 外的全部 unit 文件（`node --test --test-isolation=none --test-concurrency=1 …`） | 400 tests：397 pass、0 fail、3 skipped，退出码 0 |
| 全量 unit（`node --test --test-isolation=none --test-concurrency=1 workbench/tests/unit/`） | 408 tests：401 pass、4 fail、3 skipped。4 个失败全在既有 `criteria.test.mjs`：前两个报 `spawn EPERM`（当前工具沙箱不允许子进程再 spawn node），余下两个因执行器占位报 `EXECUTOR_BUSY`；与本次派单/Bot 绑定改动无关 |
| `node workbench/tests/e2e/negative.test.mjs` | 10/10 通过 |
| `node workbench/tests/probes/capture-bot-baseline.mjs --check` | `baseline fixture up-to-date` |
| `node workbench/scripts/check-doc-counts.mjs` | 9 条规范句一致，`RESULT: PASS` |
| 对改动 JS 执行 `node --check` | 全部退出码 0 |

说明：本次没有启动真实 DSH 实例或真机迁移。客户端用例通过真实 `apply(ctx)` 取得 `actions.openBotChat`，用假宿主会话快照与假 HTTP 端点计数；后端用例使用真实 SQLite 临时项目库。因此它们能证明当前契约与调用次数，不替代方案要求的隔离 DSH 真机验收，也不构成真实项目迁移审批。

## 4. 明确未做 / 下一步边界

- **I1 未做**：没有把旧 PM 映射为项目级 Bot/任职，没有改 `resolveActor`、会话 hook、记忆注入或频道寻址，没有统一消息页。旧 PM 打开流程保持原样，历史会话未批量转换。
- **I2 未做**：没有实现真正的 `direct` 指定执行，没有统一 PM 工具/自动化的入口契约，也没有取消手填 Session ID；本次只是让点名诚实失败，并保留自动匹配。
- **并发边界仍在**：客户端「先读后建」仍有首次打开的多窗口竞争窗口；显式重建有后端 `expectedDshSessionId` 复核与事务归档，但首次创建的服务端预留/创建凭据属于 I1。若重建已提交而响应丢失，重试可能得到绑定已变化提示；重新点击该 Bot 会读取并打开新的有效绑定。
- **I3/I4 未做**：统一 Bot 设置、任职变更、频道联动、旧调度退出与清理均未开始。
- **基线来源**：当前样本是 schema 形状的脱敏合成数据，不是真实旧项目抽样；真实项目盘点/副本演练须按方案另行授权。
