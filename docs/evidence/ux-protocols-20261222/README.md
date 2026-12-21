# 协议收口：受信验收、预留回收、派单新尝试、工作树解锁与 PM 轮换

日期：2026-12-22（Asia/Shanghai）
范围：按上一轮报告的遗留项做一轮**协议级**修复，不提交、不 reset/clean/stash，保留所有既有用户改动。

## 0. 结论

| 遗留项 | 本轮结果 |
| --- | --- |
| “已完成”真实样本 | **已实现受保护宿主显式 opt-in 注册路径**；默认仍 fail-closed。带 `DSH_WORKBENCH_TRUST_ACCEPTANCE_AUTHORITY=1` 的隔离真实 DSH Web 实例中，真实 observed 证据验签后 `effectiveVerification='passed'`，默认消息页“已完成”列显示 **1** 和“已通过独立验收”。 |
| provisioning 无人回收 | **stale 只标记不自动释放**；新增宿主所有者显式放弃动作，必须 `confirmedNotCreated:true` 且达到核对时限，服务端记录确认人/证据引用/原因。旧 active 绑定永不被放弃动作改动。真实 UI 点击释放过期预留后，再点主入口成功创建唯一新主会话并收到回复。 |
| 失败派单不可见/重试重放失败 | 新增 `failedDispatches` Control Room 读模型和默认页“需要我处理”入口；派单页持久展示失败记录。每次显式派单生成独立 `requestKey`，失败后的新尝试带 `retryOf`，旧失败记录不可覆盖；同一次尝试重复点击仍复用同键。真实 UI 走通“旧失败保留 → 新尝试 → 再新尝试启动成功/返回负责人”。 |
| held-orphan 无恢复入口 | `releaseWorkspace` 对 held-orphan **强制**要求 `human-confirmed` stopProof，不接受口头/缺字段或错 owner/epoch；新增 `recoverHeldOrphanWorkspace` + Control Room snapshot + HTTP + UI。仅已验证所有者可确认；服务端从持久绑定取 owner/epoch 构造 proof，记录审计，不改工作树文件。真实 UI 释放成功，磁盘锁移除，原文件内容原样保留。 |
| 交接换人旧 `/pm` | `completePmRotation` 改为同一 Bot 的主会话原子轮换：读取当前任职与主绑定 → `forceRebuild` 预留 → 宿主创建 → 事务归档旧会话/退休旧绑定/激活新绑定 → 打开新会话；不再调用旧 `POST /pm`。真实 UI 用 fake model 调用 `session_rotate_pm` 写出交接文档后自动完成轮换；原 Bot 任职不变，旧会话归档保留且仍可从“查看历史对话”打开，新会话打开且不混旧历史。 |

**额外发现并修复**：真实 UI 首次派单新尝试暴露宿主 `ctx.workingDirectory` 未 inject 直接访问导致 `cannot get property "workingDirectory" without inject`（`hostSupportsChildCwd` 与 orchestration 的可选服务读取）。已改为统一经 `ctx.get` 读取、普通对象测试替身保持兼容，并补回归；修复后新尝试能真实进入宿主启动并回填负责人。

## 1. 受保护验收权威

实现：
- `workbench/index.js`：`TRUSTED_ACCEPTANCE_AUTHORITY_ENV='DSH_WORKBENCH_TRUST_ACCEPTANCE_AUTHORITY'`；`trustedAcceptanceAuthorityOptIn` **只接受严格字符串 `'1'`**（`'true'/'yes'/'0'/' 1'` 都关闭）；`configureTrustedAcceptanceAuthority` 由 `apply(ctx)` 调用；日志只含启用状态/已登记数量，无密钥。
- `workbench/host/registry.js`：`registerTrustedAcceptanceAuthority(db)` 对可写句柄取 `controlPlaneFor(db).provenanceAuthority` 并通过 `registerAcceptanceAuthority` 登记同一实例；registry 新方法 `enableTrustedAcceptanceAuthority()` 登记已打开句柄，`open/ensure` 新句柄返回前自动登记。只读且已有密钥文件时可登记同密钥等效权威；无密钥跳过，绝不在只读打开时写库/造密钥。
- 默认无 flag：不登记、不改 `adr14-local-authority-denied` 的 fail-closed 行为；不是 UI 开关，也不是 agent 工具。

真实 UI：
- 全新隔离 home 以 `DSH_WORKBENCH_TRUST_ACCEPTANCE_AUTHORITY=1` 启动；在隔离项目 A 通过 `issueObserved` 签发证据（绑定 SHA/标准/环境/独立 QA）并 `recordVerification`。
- seed 进程与实际 Web 进程分别读取 `effectiveVerification` 均为 `passed`（见 [verified-result.json](checks/verified-result.json)）；默认消息页 [01-trusted-verified-done.png](screenshots/01-trusted-verified-done.png) 中“已完成 1 / 完成验收演示 / 已通过独立验收”。见 [trusted-verified.json](checks/trusted-verified.json)。

## 2. provisioning：过期只标记，显式确认才释放

实现：
- [bot-membership.js](../../../workbench/host/bot-membership.js)：`BOT_PROVISIONING_TTL_MS=120000`；`listPendingBotProvisioning` 返回非凭据读视图含 `expiresAt/stale`；reserve 非创建者响应带 `stale/expiresAt` 与只读 `binding`（无 credential）。`abandonBotMainProvisioning` 仅接受达到核对时限的 provisioning 或重建意图，必须 `confirmedNotCreated===true`、`expectedBindingId` 匹配、`actor` 非空；生成 `evidenceRef`，记录 `humanConfirmedNotCreated/confirmedBy/evidenceRef/reason` 事件。
- 重建意图的放弃只清 intent，旧 active 绑定、旧会话行、旧 DSH ID 原样保留；首次 provisioning 放弃将预留置 retired；旧凭据后续 complete 被拒。
- Control Plane snapshot 增加 `pendingBotProvisioning`；HTTP `abandon-bot-provisioning` 的确认人只取认证上下文，不信任 body.actor。客户端默认消息页/Bot 团队在刷新后仍显示 stale 提示；只有 stale 才显示“已确认未创建，释放预留”，弹确认框说明不确定时不要释放。
- 没有自动超时释放：如果宿主会话实际已创建而只是回执丢失，自动释放后重试会产生第二条；这需要宿主创建幂等键/对账回收协议，当前仍需人工核对。**显式放弃若误确认，可能留下未绑定的宿主会话**，UI 已警告，不声称自动清理。

真实 UI（隔离项目 B）：
1. 直接 reserve 制造 provisioning，并把隔离行 `created_at` 调到 10 分钟前 → API `pendingBotProvisioning[0].stale=true`，无 credential。
2. UI 出现 [02-provisioning-stale.png](screenshots/02-provisioning-stale.png) 的“预留已超时 / 没有重复创建也没有自动释放 / 已确认未创建，释放预留”。
3. 真实点击 → 解除确认框后 API pending 为空、原预留行 `retired`、botSessions 为空（[03-provisioning-abandoned.png](screenshots/03-provisioning-abandoned.png)）。
4. 再点主操作“开始和项目 PM 对话” → 真实宿主创建唯一新 active 绑定 generation 2；在 PM 对话发送 `UX-PROV-01` 收到 `验收回执：已收到 UX-PROV-01`。见 [04-provisioning-new-attempt-conversation.png](screenshots/04-provisioning-new-attempt-conversation.png)、[provisioning-ui.json](checks/provisioning-ui.json)。

## 3. 失败派单持久展示 + 新尝试协议

实现：
- [unified-dispatch.js](../../../workbench/host/unified-dispatch.js)：`listFailedDispatches(db,{limit,workItemId,deliveryUnitId})` 只读，默认 20/上限 100，按 updated_at DESC；返回失败记录完整原因、工作项标题、choice、retryOf、attempts 谱系。`mapRequest` 暴露 `retryOf`。
- `executeUnifiedDispatch` 支持可选 `retryOf`：只接受同项目、同 workItem、目标状态为 `failed` 的 requestKey；否则 `INVALID` 且零写入；通过后写入 `result_json.retryOf` 并保留到 succeeded；不自动重试；同 key 失败仍幂等重放旧失败、旧 raw row 不变。
- `buildPanelDispatchInput` 透传 `retryOf`；Control Plane snapshot 增 `failedDispatches`；控制台 `ControlTab` 默认派单页展示“未成功的派单”，默认进展“需要我处理”也直达。
- 客户端 `newDispatchAttempt`：每次**显式**提交生成独立 `requestKey`（基础确定性键 + `:try:<nonce>`），同一次尝试重复点击/加载中复用同键；失败后再次显式提交才生成新键并带 `retryOf`。旧失败一直保留；只有 `chosen.botId` 没有 Run 的返回仍为 warning 不报成功。

真实 UI（隔离项目 A）：
- 先由隔离 SQLite 夹具插入一条 `status='failed'` 显示记录（**明确是显示夹具，不是真实模型失败**）；随后两个新尝试均由真实 UI 表单和宿主 dispatch 产生。
- 默认页出现“需要我处理 → 实现协议重试演示：派单失败”，见 [08a-failed-dispatch-attention.png](screenshots/08a-failed-dispatch-attention.png)；派单页刷新后仍可见失败记录，见 [08-failed-dispatch-persisted.png](screenshots/08-failed-dispatch-persisted.png)。
- 选择该失败工作项后按钮变为“再次尝试派单（新尝试）”，并有“上次派单失败…不会覆盖旧记录”说明，见 [09-failed-dispatch-new-attempt-ready.png](screenshots/09-failed-dispatch-new-attempt-ready.png)。
- 第一次真实新尝试暴露并记录了宿主 ctx 注入 bug，requestKey 新、`retryOf=旧夹具键`、错误 `SPAWN_FAILED / cannot get property "workingDirectory" without inject`；修复后第二次新尝试使用另一个新键、`retryOf=第一次真实新尝试键`，DSH 请求状态 `succeeded`，表单显示“实际负责人：开发 A（dev-a）”，见 [10-failed-dispatch-after-new-attempt.png](screenshots/10-failed-dispatch-after-new-attempt.png) 与 [failed-dispatch-ui.json](checks/failed-dispatch-ui.json)。
- 原始夹具失败记录仍为原错误消息，未被覆盖；三次请求形成 `seed → retry1 → retry2` 链（见 JSON `requests`）。

边界：隔离 fake model 下，子任务会话在宿主启动后又被标记 `INTERRUPTED`，所以对应 Run 最终 failed；本协议验收只证明“失败记录持久 + 显式新尝试独立落库/关联 + 宿主启动返回负责人”，**不证明真实任务执行成功**，也不把 `done/succeeded` 混为已验收。

## 4. held-orphan 工作树受控人工恢复

实现：
- [workspace-admission.js](../../../workbench/application/workspace-admission.js)：`releaseWorkspace` 对 `status='held-orphan'` 强制校验 stopProof：必须 `kind='human-confirmed'`、owner/epoch 与持久绑定及磁盘锁一致、`evidenceRef`/`confirmedBy` 非空、`observedAt` 合法；拒绝路径不写库不改锁。成功时落 `orphanRecovery` 摘要和事件。
- 新增 `recoverHeldOrphanWorkspace(db,id,{confirmed:true,actor,evidenceRef|note})`：只对 held-orphan；服务端从持久绑定取 owner/epoch、生成 human-confirmed proof；释放后追加 `workspace/orphan-recovered` 审计；不 stage/commit/clean/delete/reset 任何文件。
- Control Plane snapshot `orphanedWorkspaces`；HTTP `recover-orphan-workspace` 要求已验证宿主所有者，actor 取自认证上下文；ControlTab 默认在交付页展示保护状态、原因、保留声明与“我已确认旧执行已停止并释放”，需二次确认，技术详情含路径/owner/epoch/orphanReason。
- 正常 confirmed 收工释放不变；held-orphan 未解除前新写者仍被拒。自动化覆盖 5 个新真实 git/DB 用例，包含误确认/错代次/错 proof 类型/锁校验/高 epoch 新写者与文件原样保留。

真实 UI（隔离项目 B，真实 git worktree + 磁盘锁）：
- 隔离夹具 admission 后 `markWorkspaceOrphanHeld(HOST_RESTART...)`。
- 默认进展出现“工作树占用待确认”，见 [05-held-orphan-attention.png](screenshots/05-held-orphan-attention.png)；交付页显示原因与按钮，见 [06-held-orphan-recovery-before.png](screenshots/06-held-orphan-recovery-before.png)。
- 真实点击并通过二次确认 → Control Room `orphanedWorkspaces` 从 1→0，binding `released`，磁盘锁移除，真实文件 `src/keep.txt` 内容仍是 `original user content must survive`；事件 actor/confirmedBy=`authenticated-owner`、evidenceRef=`human-note:35c3a0fafe494472002fa56e`。见 [07-held-orphan-released.png](screenshots/07-held-orphan-released.png)、[orphan-ui.json](checks/orphan-ui.json)。

边界：人工确认本身是信任决定，若明知旧写者仍活着却确认，仍可能并发写；系统不会把心跳超时/TTL 到期当证明，也不会自动解除。首次读写者可造假时不存在 UI 能替代操作者判断。

## 5. 交接换人统一到 Bot 主会话轮换

实现：
- 客户端 `openBotChatFlow` 新增 `forceRebuild` 语义：当前主会话仍存活时，只有显式轮换才走原子重建；普通打开仍只复用，不重新绑定。
- `completePmRotation`：读取最新 Control Room + snapshot → `projectPmState` 解析当前在任 Bot 与其唯一主绑定 → `openProjectPMFlow({forceRebuild:true, expectedDshSessionId:当前DSH, botId})` → 同一 Bot 的 `reserve rebuildExisting → create → complete`。成功后新会话打开；`provisioning`/`changed`/非 opened 返回明确错误，不打开未登记会话。旧 `/pm` 不再由此 UI 路径调用。
- host `completeBotRebuild` 原子归档旧会话行（保留旧 DSH ID、archive 指针）、retired 旧 binding、active 新 binding；`markSessionStartInjection` + actor 失效已在上一轮接好。默认 PM 用 `kind=pm`，其他任 PM Bot 用 `kind=bot`；真实不换任职。

真实 UI（隔离项目 C）：
- 通过消息页主操作首次建立 PM 主会话和绑定 generation 1，模型是 loopback 替身。
- 在 PM composer 出现并点击“交接换人”；fake provider 在收到含 `【交接请求】` 且工具列表有 `session_rotate_pm` 时返回该工具调用（见 [provider-requests.json](checks/provider-requests.json)）；DSH 执行后交接文档 version 1 出现。
- 客户端自动调用新轮换：Control Room `botSessions` 同一 botId、新 DSH ID、generation 2、新 bindingId；`appointments` 仍为同一在任 Bot；旧 binding retired；旧行 raw DB `status='ended'`、context `archived:true`、`supersededByDshSessionId=新 DSH`，新行 `replacesSessionId=旧行`。见 [rotation-ui.json](checks/rotation-ui.json)（含 raw 审计字段）。
- 轮换后 UI 打开新会话为空白（不含旧 `UX-ROTATE-START`），新主会话有输入框；见 [12-handover-after.png](screenshots/12-handover-after.png)。回“会话”页，旧 PM 行标为“历史”，当前 PM 行可“和项目 PM 对话”；点旧行“查看历史对话”仍能看到原 `UX-ROTATE-START`，见 [13-handover-history-list.png](screenshots/13-handover-history-list.png)、[14-handover-old-history-preserved.png](screenshots/14-handover-old-history-preserved.png)、[rotation-history-ui.json](checks/rotation-history-ui.json)。

边界：真实 UI 轮换验证的是默认在任 PM；非默认成员 Bot 任 PM 的同一事务重建由 `bot-main-session-lifecycle` 真实 SQLite 回归覆盖。旧 `POST /pm` 路由仍保留做旧调用兼容（不是当前 UI 交接路径）；历史第三方/脚本若直接调用仍需另行迁移。

## 6. 真实宿主可选服务访问修复（真实 UI 暴露）

- 现象：真实 UI 新尝试返回 `SPAWN_FAILED / cannot get property "workingDirectory" without inject`；没有新状态机绕过，失败被持久化且未伪成功。
- 原因：Cordis 插件 `ctx` 只允许直接读取 `inject` 声明服务；`hostSupportsChildCwd`、`orchestration.declaredChildCwdSupport/activatedCwdOf/assertActivatedWorkspace` 直接读 `ctx.workingDirectory`。测试替身普通对象不会抛，单测未发现。
- 修复：新增本地 `optionalHostService(ctx,name)`/`service` 经 `ctx.get` 读可选服务，普通对象替身回退属性；显式能力标记/属性访问包 try/catch。新增 [ux-host-service-access.test.mjs](../../../workbench/tests/unit/ux-host-service-access.test.mjs) 用“只允许 get、其余抛错的 Proxy”回归，真实 UI 再次尝试成功拿到 owner/Run。未改 DSH Runtime/会话模型。

## 7. 自动化结果

| 命令/范围 | 结果 |
| --- | --- |
| `node workbench/tests/e2e/ui-client.test.mjs`（本轮最终） | **36/36 passed**（原 33 + 3 组协议 UI；见 [ui-client.log](checks/ui-client.log)） |
| 新增/改动 host 定向：`ux-provisioning-recovery`、`ux-orphan-recovery`、`ux-failed-dispatch`、`ux-acceptance-authority`、`bot-main-session-lifecycle` | **20/20 passed**，74.5s（见 [targeted-unit.log](checks/targeted-unit.log)） |
| `ux-host-service-access.test.mjs` | **1/1 passed**（真实 Cordis 风格代理只允许 `ctx.get`，普通对象替身兼容保留） |
| 全量首次运行暴露的 `stale-inflight.test.mjs` 回归：测试替身有 `get()` 但服务只挂在直接属性上 | 调整 helper 为“`ctx.get` 返回 undefined 时回退显式属性”；单独重跑 **8/8 passed**（见 [stale-inflight.log](checks/stale-inflight.log)），随后重跑全量 |
| 既有验收/恢复相关回归（子任务执行） | acceptance authority + adr14-local / adr14 / audit-fixes **15/15**；api **17/17**；DB+coldstart **56/56**；adr18 env=1 **14/14**；adr13 组 **36/36**；i2/reliability **18/18**；adr15/17 **16/16** |
| 全量 unit（fresh `DSH_HOME`，`node --test --test-isolation=none --test-concurrency=1 workbench/tests/unit/*.test.mjs`） | **603/603 passed**（0 fail、0 skipped，632.3s，exit 0；含全部新增协议测试与既有回归；见 [full-unit.log](full-unit.log)） |

## 8. 遗留与仍需决策/风险

1. **受信验收权威默认仍关闭**：本仓库现在支持受保护宿主通过环境 flag 显式启用，且真实 SQLite/Web 链路通过；但正式 Desktop/生产发布是否、由谁设置该 flag 仍是部署安全决定，不能默认给所有安装开。未设置时“已完成”仍会因 fail-closed 不显示不经验签的验收。
2. **provisioning 不自动回收**：会话创建本身尚无跨重启幂等键/宿主对账回收；stale 仅提示人工核对。显式放弃要求人工确认“宿主未创建”，误确认仍可能留下未绑定宿主会话。
3. **派单新尝试**：面板 HTTP 路径已透传 `retryOf`；PM 工具入口（`dispatch_work_item` / `session_spawn_*`）没有新增 retryOf 参数，它们仍按自己的 key/逻辑；如需统一需另改工具契约。真实 UI 中 loopback 子任务启动后 `INTERRUPTED`，Run 最终 failed，说明启动成功不等于执行完成；这部分不属于本轮“新尝试协议”，未作修复承诺。
4. **held-orphan**：只支持人工确认释放，不提供自动回收/强制接管；原有 CLI/测试探针依赖旧“owner+epoch 无 proof 直接释放”的路径已改（`t32-r16-restart-recover.mjs` 更新但本轮未重跑该长探针）。其他潜在脚本若绕过 `recoverHeldOrphanWorkspace` 会收到 `STOP_PROOF_REQUIRED`。
5. **旧 `/pm`**：UI 的进入与轮换都不再调用它，但 HTTP 路由仍兼容旧调用；未来可删除或委托统一服务，需单独迁移评审。

## 9. 证据索引

- 真实 UI 脚本与状态 JSON 在 `.artifacts/ux-protocols-20261222/`（gitignored，含原始 state/cookie 不复制到 docs）；本目录仅放脱敏结果与视口截图。
- 本目录：[checks/](checks/)（断言 JSON、日志）、[screenshots/](screenshots/)（18 张真实视口截图，不含地址栏/token）。
- 上一轮报告：[../ux-correction-20261222/README.md](../ux-correction-20261222/README.md)。
