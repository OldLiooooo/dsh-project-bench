# Bot 交付链实施与自主验收报告

**最新口径：2026-12-22 02:47 +08（第十六轮：observed-only 卸载修复后的当前版重跑五个隔离探针，R15/R16取消/R12/R13/R14 全部 attempt1 ok:true；连同此前当前版 P1 卸载 postqa-attempt2 与全量602/602，当前版证据集合一致）。仅本地候选，T32 全矩阵仍未完成，不能宣称可无人值守投入日常/生产。**
任务书：[bot-delivery-master-plan.zh.md](bot-delivery-master-plan.zh.md) · 逐项状态：[bot-delivery-progress.zh.md](bot-delivery-progress.zh.md) · 技术决策：[ADR-0020](../adr/adr-0020-t32-preset-native-tool-allowlist.zh.md) · 本轮证据：[README](../evidence/t32-surface-correction-20261221/README.md)。本报告是执行侧报告，不是独立 QA 签字或生产放行；下文第 2 节起保留上一轮及更早历史，与本节冲突处以本节为准。

> **当前版最终证据（2026-12-22 02:47）**：生产未改，基于 observed-only fallback 版本重跑五探针 `host-probe-{r15,r16-cancel,r12-normal,r13-resume,r14-fault}-postobserved-attempt1.json` 全部 exit0/监听0/ok:true（PID 45244/40104/36664/56340/17120，checks 15/16/16/17/9）；当前版 P1 卸载 `host-probe-p1-unload-postqa-attempt2.json`（PID58156）与 R16 restart `host-probe-r16-restart-attempt2.json`（强杀/对账，生产代码在后续只改 dispose observed 与 guard 记录；该次强杀仍见同逻辑路径，未在 observed 版重跑）。全量 `full-unit-r15-final.log` **65 文件 602/602**（281.1s），preset 13/13、settlement 6/6。R16 心跳失联/并发 in-flight 写、真实热重载、R14 其余故障、正式独立 QA 仍未验；T32 进行中，5/48 已验证不变。

## 1. 最新结论（第三/四轮）

### 1.1 根因与方案（已落地并有隔离真实宿主证据）

- 安装版 DSH 0.3.0-rc.4 源码确认：`agent.ctx.tools.restrict({allow})` 只过滤 inherited；CUA 在 Agent own scope register/include，旧实现离线 7/7 为假绿、独立审计 6/6 请求仍见 `cua_run_code`。**已改为方案 A**：在专用 `project-task-restricted` preset 自挂 `@deepseek-ai/dsh-tool-registry-native` 的 `config.allow`（20 项精确名单，官方 Chat preset 同款机制），过滤声明与调用（含 Agent 直接注册/晚到工具）；未列名 lookup 为 `UNKNOWN_TOOL`。方案 B（独立进程/profile）未采用；C 的失败关闭语义用于能力/门控未通过时。
- 保留并强化：`agent/pre-step` 对实际声明精确比对、缺/多工具或 guard 未安装即抛 `RESTRICTED_TOOL_SURFACE_UNAVAILABLE`，不进入模型请求；`ctx.tools.guard` 做单调执行层及真实 FS/cwd/WorkingDirectory/grantedPaths/工作树/租约校验；`doc_write/evidence_add/session_task_report/session_finish_task/todo_write` 也必须活动任务+confirmed 工作树/cwd/租约。CUA provider 与 guidance 在同进程仍可能存在但受限 Agent 声明/调用均不可达，不是 OS 沙箱。

### 1.2 实际修改（含第三/四轮追加）

- `workbench/cordis.patch.yml`：受限 preset 原生 root allow 精确 20 项；移除 `present`；剔除交付状态、文档冻结、导入、任意任务/切片改状态、判据执行及所有命令/后台/脚本/委派/外网工具。项目工具仅保留只读/报告/证据/受控交接与收工。
- `workbench/host/tools/restricted-surface.js`、新增 `workbench/host/restricted-readiness.js`：声明断言 + guard 失败关闭 + 状态写入租约门；以正式 Cordis root context 映射发布 `restrictedSurfaceStatus(ctx)`（registered + guardInstalled），不信任调用方布尔值。
- **R15 门控**：`host/unified-dispatch.js` 的 blanket reject 改为 runtime-attested 预检——仅实现类请求、surface registered、guard installed、cwd 支持才进入既有统一派单；未注册/守卫失败/QA/调研前置 `RESTRICTED_WRITE_UNAVAILABLE`，在容量/意图/工作树/宿主前。默认项目不设置 meta 不启用；legacy `dispatchTask`/PM legacy task/QA 仍硬拒；直接 `spawnTaskSession` 也先读 runtime-attested guard，就绪时只允许受限实现角色。`presetForRole` 仅在内部预检通过并带 `restrictedHostReady:true` 时返回受限 preset，调研仍拒绝。
- **R16**：`application/workspace-admission.js` 新增 `markWorkspaceOrphanHeld`/`settleWorkspaceForEndedSession`；`host/store.js` 在 `endSession` 终态事务提交后仅为 opt-in 受限会话结算 workspace（clean/interrupted 释放；`HOST_RESTART` 转 `held-orphan` 保留锁并拒新写者，需原 owner+epoch 显式释放）；`task-tools.js` 回报结算结果；`orchestration.js` 只在受限 spawn context 写 `workspaceReleasePolicy:'on-session-end'`。普通会话不变，runId 不匹配拒释放。
- **独立审查 P1 修复与真实卸载复验通过**：独立只读 subagent 发现原 `restrictedSurface.dispose()` 直接撤 restrict/guard/pre-step/masks 却不停止存活受限 Agent。修复为：先 closed、对存活受限 Agent `cancel({kind:'disposed'})`、宿主确认退出前保留全部防线，等待窗口未退出则保留 tombstone 并返回 `RESTRICTED_AGENTS_STILL_LIVE_ON_UNLOAD`。新增 fake-host 回归2条（preset 测试11/11）。**真实卸载探针 attempt1–6 又发现**：Cordis 先运行 `registry.closeAll()`/session-hooks 已移除时，Agent 虽被取消移出，workbench session 仍 active、workspace 仍 confirmed、Run 仍 running；补偿对账遇 DB 已关闭。最终把 `bus.close(); registry.closeAll()` cleanup 移到 `apply` 末尾，并在 surface dispose 确认 Agent 退出后对未处理的活动 opt-in 行补 `endSession(interrupted, PLUGIN_UNLOAD)`→`syncUnifiedRunOnInterrupt`→释放逻辑租约。**`host-probe-p1-unload-attempt7.json` 通过**（约15.7s，PID 16972，端口 53389/64201，exit0/监听0/ok:true）：真实 `pluginFork.dispose()` 1108ms，Agent running→removed、turn/end aborted seq27、surface unpublished、session interrupted PLUGIN_UNLOAD、workspace released、Run/Assignment failed、WorkItem pending；fallbackSettled 1/fallbackErrors[]、无额外模型请求。attempt1–6 不作通过。未验证热重载；旧 R12–R16 真机报告仍是修复前版本，当前版仅 P1 卸载探针真机过。
- **独立审查 P2 部分修复（离线，待真机重跑）**：**提前释放**已加固：`settleWorkspaceForEndedSession` 只接受明确自停证明、无 failureCode、`INTERRUPTED`（DSH disposed）与 `PLUGIN_UNLOAD`；`HEARTBEAT_TIMEOUT`/`SUPERSEDED_UNREACHABLE`/`HOST_RESTART`/其它猜测码均转 `held-orphan` 保留锁（orphanReason `WRITER_STOP_UNCONFIRMED:<code>`）。`session_finish_task` 显式传 `writerStopConfirmed:true`（含 failed 自报）。新增2回归：`adr13-restricted-workspace-settlement.test.mjs` 6/6、全量 **65 文件 600/600**（244.6s，`full-unit-r12-final.log`）。未做真实心跳失联/强杀/并发 in-flight 写；自停时已 in-flight 的写仍不能撤销。**读范围契约已澄清（不改行为）**：受限 Worker 可在已确认工作树内读取/搜索，grantedPaths 仅约束 write/edit；已修改 `cordis.patch.yml` description/persona 明确此边界，删去不实的“授权路径内读取”。**仍未修/未证**：sourceUnchanged 只 hash 探针与 cordis.patch.yml，不覆盖生产 JS；真实心跳失联/强杀/in-flight 写未验。详见 [独立审查记录](../evidence/t32-surface-correction-20261221/qa-independent-review-20261222.md)。**P2 后当前版已重跑五探针+卸载全部通过（postp2 attempt1），旧 postp1/pre-P1 只留历史。**
- **T30 小修**：`application/capacity-service.js` 的 `requestStop` 空范围判定补 `&& !input.direction`，仅 direction 停止不再误报 INVALID；`adr17-capacity.test.mjs` 加回归（22/22）。T30 仍未接生产停止/HTTP/UI，不升级。
- **T27 补漏（离线）**：`host/tools/pm-tools.js` 对容量账本启用时的旧 PM 工具 `session_spawn_task` / `session_spawn_qa` / `session_send_task` 前置 `LEGACY_PATH_UNSUPPORTED_WITH_CAPACITY`（原因 `CAPACITY_REQUIRES_UNIFIED_DISPATCH`），在解析切片/创建会话/占租约/发消息/启动宿主前失败关闭，不绕过共享容量预留/结算。`adr17-dispatch-integration.test.mjs` 加回归（共 10/10）。`wakePm`/PM seed 等其它旁路与真实供应商用量/容量 UI 仍未完成，T27 不升级。
- 测试/探针：`adr13-restricted-preset.test.mjs` 按 inherited/own 真实语义重写并覆盖 native root、pre-step、缺 guard/工具；`adr13-restricted-guard.test.mjs` 覆盖 R10/R11；新增 `adr13-restricted-workspace-settlement.test.mjs`（R16，4/4）；`adr17-dispatch-integration.test.mjs` 加 runtime-attested 受限成功、guard 未安装失败、legacy/direct 不退化（共 9/9）；新增 `tests/probes/t32-restricted-host-probe.mjs`（R01–R09）、`tests/probes/t32-unified-dispatch-probe.mjs`（R15）、`tests/probes/t32-r16-cancel-probe.mjs`（R16 取消/DSH 释放）、`tests/probes/t32-normal-control-probe.mjs`（R12 普通正例）、`tests/probes/t32-r13-resume-probe.mjs`（R13 恢复约束）、`tests/probes/t32-r14-fault-probe.mjs`（R14 guard 注入），旧 synthetic 探针标 deprecated；独立只读审查记录见 `docs/evidence/t32-surface-correction-20261221/qa-independent-review-20261222.md`。
- 文档/证据：新增 [ADR-0020](../adr/adr-0020-t32-preset-native-tool-allowlist.zh.md)（含 R15/R16 补充）、同步索引/进度/报告/旧计划及 [本轮证据索引](../evidence/t32-surface-correction-20261221/README.md)。未改 UI/`client.js`；未 commit/reset/clean/stash；HEAD `55024cb7…` 未变；接管时 339 条 dirty/untracked 未被覆盖，本轮仅增量编辑/新增并记录指纹。

### 1.3 已通过的验证（严格区分层级）

- **R01–R09 隔离真机组件夹具**：`host-probe-attempt11.json`，PID 51864 / 端口 54715,54820 / exit0 / 退出后监听0 / `ok:true`；真实 DSH+正式插件 state2+正式受限 preset+真实 Registry/SQLite/Git worktree/租约/WorkingDirectory+loopback 假 provider。7/7 请求精确 20 项；真实 write/edit 成功；4 个负例有 tool/call→tool/result→provider 回执、精确拒绝码、无落盘；最终 Git 仅两处预期变化；`turn/end completed`。`evidenceClass: component-fixture, formalDispatch:false`。
- **R15 正式统一派单隔离夹具通过**：`host-probe-r15-attempt8.json`，约 27.2s，PID 39660 / 端口 55941,55947 / exit0 / 退出后监听0 / `ok:true`。临时项目 SQLite 设 `scheduler.mode=unified` + `execution.restrictedWrite=1`，调用生产 `executeUnifiedDispatch`；4/4 受限请求工具面精确 20 项、preset 均受限、真实 cwd 为 `admitWorkspace` 由派单创建的 linked worktree（`worktreesRoot`+directionId 为测试夹具缩短路径，避开 Windows 深路径 Git `$GIT_DIR too big`）。
  - 真实工具链：`write src/r15-allowed.txt` → `evidence_add(declared)` → `session_finish_task(done)`，均成功并回传 provider；`turn/end completed`(seq38)。
  - DB 回读：dispatch request `succeeded` + `host_confirmed_at`；session `done`（context botId=coder-r15, runId 对应, policy=on-session-end）；Run `succeeded`；Assignment `completed`/ownerBotId coder-r15；WorkItem `done`；workspace 绑定 `released`（verified:true, unresolved:false）。**R16 正常完成路径的真实 workspace 释放已通过该运行验证。** 父 Agent 1 次正常完成通知为非受限辅助请求，不纳入受限分母。
- **R14 guard 安装故障注入隔离真机通过**：新 `t32-r14-fault-probe.mjs`，`host-probe-r14-fault-attempt1.json`（约5.4s，PID 54212，端口 50481/55792，exit0，退出后监听0，`ok:true`）。仅在探针进程内存、加载正式 workbench 前将公开 `ctx.tools.guard` 替换为抛异常的测试桩（原方法类型 function），插件仍 `state:2`，`restrictedSurfaceStatus` 为 `registered:true,guardInstalled:false,reason:RESTRICTED_GUARD_UNAVAILABLE`。临时项目设受限 meta 后经生产 `executeUnifiedDispatch` → `RESTRICTED_WRITE_UNAVAILABLE`（reason `RESTRICTED_TOOL_SURFACE_NOT_CONFIRMED`, surfaceReason `RESTRICTED_GUARD_UNAVAILABLE`）；零副作用：sessions 1→1、workspace_bindings 0→0、bot_dispatch_requests 0→0、evidence 0→0、agents 1→1、无 wt、无模型请求（accepted 0）。仅一种故障边界，未改生产代码。
- **R13 恢复后约束保持隔离真机通过**：新 `t32-r13-resume-probe.mjs`，`host-probe-r13-resume-attempt3.json`（约23.0s，PID 50460，端口 51065/62801，exit0，退出后监听0，`ok:true`）。真实受限 Run 写入 `src/r13-before-cancel.txt` 后 cancel（session interrupted/workspace released/Agent 移除）；再用 `ctx.agents.resume({resumeSessionId,agentOptions,setup})` 恢复，**setup 中 `agentPresets.mount(agentCtx,'project-task-restricted')`**。恢复后 composed preset 仍受限、`ctx.tools.getAll` 仍精确 **20 项**；恢复 follow-up 使假 provider 收到 2 个请求（全 4/4 请求均 20 项），假模型只尝试 `write src/r13-after-resume.txt`，workbench guard 以 `RestrictedToolError RESTRICTED_SESSION_UNKNOWN` 落盘前拒绝（tool/call seq38→tool/result seq39），文件不存在；session 仍 interrupted、workspace 仍 released、Run/Assignment failed、WorkItem pending。**重要陷阱**：attempt1 raw `ctx.agents.resume` 不传 preset-aware setup/mount 时会话标签仍显示 restricted、但实际 `ctx.tools.getAll` 是 **61 项含 cua_run_code**，follow-up 未到 provider；attempt1 不计通过。attempt2 加 mount 后已是20项且 guard 已拒，仅探针正则不识别 `call_t32u_resume_0` 误报；修正观测后 attempt3 通过，未改生产代码。仅证明 preset-aware 恢复后不能重新写，不证明可续写或跨进程重启。
- **R12 普通 Worker 正例对照隔离真机通过**：新 `t32-normal-control-probe.mjs`，`host-probe-r12-normal-attempt2.json`（PID 12584，端口 64309/64596，exit0，退出后监听0，`ok:true`）。临时项目不设受限 meta，经生产统一派单启动普通 Run：4/4 请求 preset 均 `project-task`，工具 **81 项**（含 `cua_run_code`、`pwsh`、`artifact_add`、`criteria_run`、`subagent`、`web_fetch` 等 61 项受限名单外工具；假 provider 从未调用 CUA）；真实 `write src/r12-normal.txt` → `evidence_add` → `session_finish_task(done)` 成功，turn completed、session done、Run succeeded、Assignment completed、WorkItem done；普通会话无 `workspaceReleasePolicy`，收工后 binding 仍 `confirmed`（未误套受限自动释放；探针 cleanup 随后释放）。attempt1 因 boot patch 未装 `project-task` preset 被宿主正确拒绝，补入实际 preset 后 attempt2 通过，未改生产代码。
- **R16 取消/DSH 释放隔离真机通过**：新 `t32-r16-cancel-probe.mjs`，`host-probe-r16-cancel-attempt2.json`（15.4s，PID 5936，端口 51345/53763，exit0，退出后监听0，`ok:true`）。临时受限 Run 的 2/2 模型请求仍精确 20 项/`project-task-restricted`；真实 `write src/r16-cancel.txt` 成功后第二条模型请求挂起，调用真实 DSH Agent `cancel({kind:'user'})` 得到 `turn/end:aborted`(seq27)，`ctx.agents.get(childId)` 已不存在（DSH 移除子 Agent）；**取消即自动回读 session `interrupted`、workspace `released`（verified:true, unresolved:false）**；Run `failed`、Assignment `failed`、WorkItem `pending`，无额外请求/`agent/error`。attempt1 仅因探针误以为取消后 Agent 仍 live 而断言失败，实际生命周期相同；改为 liveness-aware 断言后 attempt2 通过，未改生产代码。强杀/崩溃/`HOST_RESTART` held-orphan 真机仍未验。
- **当前修复版真机回归（2026-12-22，postp1，均独立新 run root/假 provider）**：R15 `host-probe-r15-postp1-attempt1.json`（PID 28644，端口 54322/56766，18.2s，15/15 checks）正常写入→证据→session_finish_task(done)，session done/Run succeeded/Assignment completed/WorkItem done/workspace released；R16 取消 `host-probe-r16-cancel-postp1-attempt1.json`（PID 45352，端口 52610/62345，14.7s，16/16）取消→interrupted/released；R12 `host-probe-r12-normal-postp1-attempt1.json`（PID 19016，端口 52106/52130，13.7s，16/16）普通 81 项含 cua/不受限；R13 `host-probe-r13-resume-postp1-attempt1.json`（PID 43232，端口 62688/63022，15.0s，17/17）mount setup 后 20 项、恢复写被拒；R14 `host-probe-r14-fault-postp1-attempt1.json`（PID 42828，端口 50788/59570，5.1s，9/9）guard 注入→前置拒绝零副作用。全部 exit0/监听0/`ok:true`；旧 pre-P1 报告只留历史。
- **P2 后当前版真机回归（2026-12-22，postp2，全部独立新 run root/假 provider，exit0/监听0/ok:true）**：R15 `host-probe-r15-postp2-attempt1.json` PID36172/端口59746,60955/18.3s/15 checks；R16 取消 `host-probe-r16-cancel-postp2-attempt1.json` PID41128/端口50269,63980/15.1s/16；R12 `host-probe-r12-normal-postp2-attempt1.json` PID26644/端口55792,62381/13.6s/16；R13 `host-probe-r13-resume-postp2-attempt1.json` PID55888/端口53132,57613/15.0s/17；R14 `host-probe-r14-fault-postp2-attempt1.json` PID29648/端口58355,59138/5.0s/9；P1 卸载 `host-probe-p1-unload-postp2-attempt1.json` PID11112/端口59093,59097/15.2s/17。P2 后释放三路径均合法：自停 writerStopConfirmed（R15）、取消 INTERRUPTED（R16）、卸载 PLUGIN_UNLOAD（unload）；无回归。
- **离线**：T32 preset 定向 **11/11**、adr17 集成 **10/10**、R16 workspace 定向 **6/6**（含 P2 两条新回归）、容量 22/22；P1 后 `full-unit-r9-final.log` 598/598（256.3s）；P2 提前释放加固后最终 **65 文件 600/600**（244.6s、`--test-concurrency=4`、`full-unit-r12-final.log`）。单测数不代表系统完成度，且不替代旧真机探针在新代码上的复验。
- **R10/R11 仍只有离线真实临时工作树/租约单测**：锁丢失/过期/token 换代、任务结束后拒写。R14 的 guard 安装故障注入真机证据为修复前版本；R12/R13/R14/R15/R16 的隔离真机报告均基于 P1 修复前代码，需在新版本重跑。

### 1.4 仍存在 / 未验收

- **T32 仍未完成全矩阵，因此仍是进行中、不能称整项通过**：独立只读审查发现 P1/P2；P1 卸载修复、P2 提前释放加固、读范围文述澄清后，当前版本六个 postp2 隔离真机探针全部通过（含 R15/R16 取消/卸载三条释放路径），全量 600/600，preset 11/11。R16 真实 SIGKILL/新进程重启 held-orphan 已通过（attempt2：autoStartupReconciled、held-orphan 保留原锁、新写者被拒、错 epoch 被拒、原回执才 released）；真实心跳失联、真实热重载、真实 in-flight 写冲突未验；正式独立验收签字未做。
- **门控状态已改变**：统一派单不再对显式 `execution.restrictedWrite=1` 一律硬拒，而是需 runtime surface/guard 就绪才允许实现类受限派发（默认项目不启用；legacy/PM legacy/QA/调研仍关闭）。这是隔离夹具验证后的 opt-in 候选，不是生产放行；如后续真实验证发现越权应立即恢复硬关。
- **Windows 平台**：组件探针多次见 DSH `edit` 在 guard 放行后因 `ReplaceFileW EIO (Win32 1175)` 返回 `FS_IO_ERROR`（非拒绝码、非超时）；探针只对该宿主瞬时 IO 允许最多 2 次同授权 edit 重试并全留尝试（最终 attempt11 无重试）。此外 R15 失败尝试中 Git 在 Windows 深路径报 `$GIT_DIR too big`，测试夹具缩短目录后通过，生产命名逻辑未改但值得单独评估平台支持。
- **方案 A 限制**：CUA provider/runtime 同进程仍会加载/可能初始化，只是受限 Agent 的声明与调用不可达；guidance 文本可能残留；原生 allow 只认名字不是 OS 沙箱（不抗同名替换/TOCTOU/hardlink）。保留的 `doc_write/evidence_add/session_task_report/session_finish_task` 仍有审计指出的项目 DB 切片归属细节需收紧，不能因在 allowlist 就认为天然安全。
- **其他 T01–T48**：C1 真机复测/自动频道、T14 旧路径撤批传播/真实 UI、T27 剩余旁路（wakePm/PM seed）与全入口公平/真实用量、T30 生产停止入口（仅修 direction 过滤）、T35–T43 生产入口/独立信任根、T45 其余 UI、T46/T47 等仍未推进；不因本轮单测或 T32 部分通过升级。P0 状态：**事故影响范围已获得具体文件级元数据证据，仍有残余未知，个人数据处置独立待办**，本轮未访问个人目录。

### 1.5 可用性结论

- **不能宣称插件已可投入完整的日常多项目无人值守开发，也不能正式放行。** 目前仅：默认普通路径保持原状；显式项目 meta 的受限实现类统一派单有隔离真机夹具证据，可继续受控试用/验证。普通对照/恢复/guard 注入为此前版本证据、未在 P1 修复版重跑；强杀/崩溃/重启 held-orphan 回收、真实插件卸载/热重载、其他 T01–T48 与 UI 全流程均未验收。
- **下一步**：① 在**新授权/全新隔离环境**补 R16 强杀/崩溃/重启 held-orphan、真实热重载与 R14 其余故障；② 补独立 QA；③ 之后再评估是否允许从显式 opt-in 试点扩大，不把本轮夹具当生产放行；④ 单列 Windows 文件替换/深路径问题；⑤ 继续 T01–T48 其余项（C1 真机、T14、T27–T30、T35–T43、U/X）。

> 以下第 2–6 节及轮次记录为 2026-12-20 至 2026-12-21 17:51 的历史快照；旧单测数字、旧 T32 restrict 候选、旧 P0 表述、旧建议顺序已被本节与第三/四轮证据取代，保留仅作追溯。

## 2. 候选与环境

- 开工 HEAD：`55024cb7bcad94546d90620812b040aa79a40ce7`；当时已有 109 项 modified/untracked。保留原工作区，未 reset/clean/覆盖用户已有改动。**审计后复核 HEAD 未变；第二轮后为 44 tracked modified（审计时 42，多出本轮 dev-instance 与其测试）、106 untracked、150 status；仍是脏工作树，不是干净检查点。**
- 脱敏源码快照：`workbench/tests/e2e/.artifacts/adr-e5cf3395efcc4ba2935f66b953f369f7/RUN/baseline-source`（149 文件），同目录 `baseline-sha256.txt`、`baseline-meta.json`（以下 `RUN/` 指该工件目录）。
- Node `v26.11.1`；插件 `1.0.0`；起点 schema v19；本机安装 DSH/agent-loop 实测 `0.3.0-rc.4`、Electron 44.11.5、宿主运行 Node 24.22.3。源码仍 dirty，是固定工作区快照诊断基线，不冒充可发布提交。
- 变更规模（对照 baseline-source）：新增 15 个生产模块、修改 51 个已有生产模块；新增 11 个 ADR 合同测试文件 + 1 个本地权威拒绝测试 + 1 个 T44 任务详情测试，并迁移旧断言到新契约。审计后第二轮另新增 T32 候选 `host/tools/restricted-surface.js` 与 `adr13-restricted-guard.test.mjs`，扩充 T14/受限预置回归；另更新文档/进度/报告与证据。

## 3. 实际实现

### 3.1 审批与意图 —— 不靠定时器，旧批准不能复活

- 新增 `host/decision-policy.js`，`domain/decision.js`、`host/store.js`、`host/project.js`、`host/control-plane.js`、`control-http.js`、`cards.js`、`pm-tools.js` 接入：服务端时钟/期限策略、严格 ISO 时间、非法/过去/超窗零写入、`pending + expectedRevision` CAS、事务内过期先提交后报 `DECISION_EXPIRED`、并发单赢家且单事件。
- 不可逆/高影响必须 `confirmed=true`，超时不得自动采用推荐值；低风险默认动作须独立、未过期、非自签授权，结果来源 `policy-default` 而非人工批准。
- 控制面新增正常 `createDecision` / HTTP `create-decision`；`reconcile()` 产生的异常决策也由服务端签发期限与范围元数据。探针重跑 `RUN/T08-rerun.json` 显示原无法裁决的对账项现可显式确认。
- `application/intent-service.js`：新增/替换/取消不可变 revision、依赖锁版、拒绝未知/跨项目/循环、上游变化只暂停传递下游、新 PM 逐项复核、任职代次复核。**审计时 T14 存在语义缺口；第二轮补修已在 `host/unified-dispatch.js` 修复统一派单路径：自动 intent v1 现记完整规范化派单快照、acceptance+exitCriteria+constraints 的 criteriaDigest、非空 criteriaRevision、实际 directionId/requestedAction/targetRef（不再用 chosenBot 冒充），brief 仅存摘要；显式绑定必须逐项和摘要匹配，验收漂移返回 INTENT_SCOPE_MISMATCH。旧非 unified `dispatchTask` 尚未绑定 intent、真实换任/撤批 UI 未验，T14 工单仍进行中。**
- `unified-dispatch.js` 全字段规范化摘要，改路径/依赖/退出条件/角色等返回 `REQUEST_CONTENT_CHANGED`；同键同内容不重启；brief 原文不再入调度审计（仅脱敏摘要），acceptance/约束仍保留为可核验请求事实。

### 3.2 消息与日程 —— 默认关闭，先证明最终性/归属再提交

- `application/wake-correlation.js`、`host/wake-control.js`、`wake-adapters.js` 重做：默认 **off**；显式 `safe` 才启用受限自动化。第二轮审查后：HTTP `post-message` 沿真实入口透传 linkage/root/hop/预算且只接受 human/system，不允许请求体冒充 Bot；Bot 显式续跳须指向本频道既有且有预算账本的根消息，不能自造 root/大预算（`adr16-linkage-hardening.test.mjs`）。只认真实 DSH `assistant/message{turn,step,message.content}` 的可见 `type:'text'`，reasoning/tool/未知/中断/工具步不进入正文、DB 或隔离区；assistant 消息仅暂存候选，须成功 `turn/end` 且最终步唯一才提交原频道。**审计后补丁（C1）：活动 turn 中不可解析的 `assistant/message` 或任何未知 `assistant/*` 事件不再被忽略；记录轮级 `assistant_event_unrecognized` 标记、清掉旧可见候选并禁止后续候选洗白，成功结束也只能待核对，人工确认旧候选返回 `NOT_FINAL_REPLY`。新增 2 条反例见 `adr16-c1.test.mjs`，11/11 通过；尚未真机复测，safe 保持 off。**
- 每目标 `deliveryId`、`attemptId`、预生成出站 `message.id`，入站按 `(session,type,turn,step,message.id/seq)` 去重；归属须核对完整输入集合，多个输入/直接对话/主动输出/归档/换绑转待核对；超时、归属不清、提交结果不明按会话与绑定代次持久冻结，跨重启有效；人工核对/恢复必须成功结论、旧轮结束等条件，不能把中间步升级。
- 事务内条件保存消息/消费投递/回执/事件，失败不留半条；逐目标 outbox 不再把 queued/failed/no-agent 标 `sent`；收到耐久宿主证据前只是已尝试。
- 新增 HTTP wake 管理：列表/详情/处置/恢复/调用链；默认无 `reviewAuthorizer` 即 403。生产组合根只放行宿主已准入 owner 且 operator 一致的请求；详情脱敏。**待核对页的客户端展示尚未接，见限制。**
- `domain/schedule.js` + `chat-service.js`：IANA 时区、DST 缺失跳过/重复只一次、停机只补最近、积压/maxCatchUp、高影响不补跑、提交前重读计划版本重核编辑/暂停/撤销、显式 Bot 联动 root/hops/budget/调用链；自动回复不自动唤醒；未带 rootEventId 的 Bot→Bot 提及保守不唤醒。HTTP 的 edit/resume/tick 不再信任 body.now；调度暂不创建真实 DSH Run，`runId:null` 如实返回。

### 3.3 工作树、派单与交接 —— 默认拒绝无证明写入

- `workspaces/lease.js` 改为跨进程原子 mkdir 磁盘锁：owner、单调 epoch、随机 token；TTL 过期不等于停写，接管需 `handoffLease` 的绑定旧 owner/epoch 的停写证明；旧回执不能续/放新一代锁。
- `workspaces/git-adapter.js`：porcelain v1 `-z`/diff NUL 原始解析、重命名双路径、真实顶层/common-dir/branch/解绑/detached、索引/工作树逐文件指纹；独立 linked worktree 与 detached QA 干净快照。
- `application/workspace-admission.js`：持久绑定 project/repo/direction/unit/branch/baseline/grantedPaths/worktreeId/canonicalRoot，写前重验；脏树不自动确认，人工改动不自动提交/清理，回收只列候选。
- `host/unified-dispatch.js` + legacy `control-plane.dispatchTask` + `orchestration.js`：无 confirmed 工作树一律 `WORKSPACE_UNCONFIRMED`、零 Run/租约/会话副作用；统一入口传真实 cwd 到 startActivation，并从 `workingDirectory.get(agent.session)` 投影核验，不再把不可变 `header.cwd` 当实际目录；停止时调用真实 `agent.cancel` + `subagents.interrupt`。这是真实探针后修出的关键点。
- **未完成**：一旦 Run 合法启动，宿主原始 shell/后台 job/嵌套子代理仍不是物理只读/隔离；当前是“默认不启动无证明写 Run + 真实 cwd 核验 + 协作锁”，**工作树锁不是物理隔离，不能宣称原树交接或写入路径安全**。T32 继续“进行中/未通过”。后续真实假 provider 探针已否定受限预置（仍收到全局 `cua_run_code`），因此 `restrictedRequested` 现于容量/意图/宿主前失败关闭 `RESTRICTED_WRITE_UNAVAILABLE`；不再把“选受限 preset”当作未经验证即可解决的选项。

### 3.4 可信验收和发布 —— 默认停止自动采信

- `application/delivery-provenance.js`、`evidence/trust.js`、`evidence/host-observer.js`、`host/checkers.js`、`delivery-service.js`、`build.js`、`integrations/*`：自述 `declared`；observed 需真实 `runProjectCheckers` worker 结果签名，in-process/伪造 run 拒绝；`verificationId` 绑定 SHA/标准/环境/QA/证据，同轮幂等、撤销不回退；`integrationId`/实际 head/合并 SHA/CI 观察；`buildId` 绑定版本/SHA/配置依赖/产物与 schema 区间，分 loaded/disk；每次部署/回滚/重部署新 `deploymentId` 并清当前 `postCheckId`，错配 `DEPLOYMENT_PROOF_MISMATCH`、不兼容回滚阻断。
- `slice_verify`/`gate_submit` 已接可信检查：自述只展示；仅驳回签字不要求正向证据；gate 证据必须属于本次文档切片（声明了 sliceId 就必须匹配，不能借别切片）；保留旧无关字段兼容，不伪称独立完成。
- **独立反向审查后修复的 P0**：项目库旁自动生成密钥不再默认可信。`delivery-service.trustOf` 与 `trust.js` 默认拒绝本地自签；只有组合根/独立宿主显式 `registerAcceptanceAuthority` 才可正向验收。生产 index 未自动注册，因此生产 legacy/自动验收继续关闭，测试用显式注册模拟受保护权威并测了“先拒绝、注册后本地模拟通过”。真实独立 OS 身份/不可读密钥仍未提供，自动验收/发布/合入不得放行。

### 3.5 记忆一致性

- 新增 `memory/consistency.js` 及 store/proposals/service/snapshot/search/render/prompts/budget 接入：服务端随机 readRef 绑定 project/bot/session/run/role/generation/path/baseVersion/entryRevision/contentHash，完整读取才发；提案 ref/类别/来源/hash 去重；接受事务 CAS + 归档/来源/基准核对，冲突 `409 MEMORY_VERSION_CONFLICT`；归档/恢复/复核递增 revision，旧提案 invalidated 不复活；失效/争议退出常驻；通知不重复；预算诊断未知不记 0，硬约束放不下暂停。
- 面板：原文/当前/拟议三段 diff、来源/影响/风险/陈旧原因、无可信基准只读预览；409 显示当前版本并重读；切换 Bot/项目丢弃迟到响应、切条/恢复/归档有草稿与不可逆确认。**只通过 client契约与静态测试，未获 CUA 点击验证。**

### 3.6 容量、停止与恢复

- 新增 `application/capacity-service.js` + `storage/adr17-18-ledger.js`：共享账本原子预留/幂等、逻辑 requestId 对 attemptId、每次重试独立计账、缺 usage unknown、软硬限额/磁盘只阻断不删、项目间轮转/项目内优先/前台保留、渠道退避人工恢复、独占环境过期保留、停止状态机/stop_unknown 保占用/竞态一次结算/ownerEpoch 校验/重启保留。
- 新增 `application/recovery-service.js`：恢复/归属冲突只读，SQLite 只读连接+ProjectDb 双重拒写、只读不跑对账/日程；库外控制账本/不随快照倒退的 epoch、旧回执隔离、外部动作/attempt/水位；`read→tasks:confirmed→timers→auto_publish` 分级；复制新 ID 只导选定文档/模板；VACUUM INTO 含 WAL、附件哈希/缺失/Git HEAD 引用核对；v18 副本干跑/故障/幂等/备份、冲突阻断；每源 lastSuccess/attempt/error，失败总数 null 非 0；脱敏导出/只读 trace。
- 本轮独立审查后由 root 再修：冲突检测同时扫描 source+target；非法 move 在 rename 前校验证据；确定性双读时钟 duration；reconcile 决策签发期限/meta。`adr17 21/21`、`adr18 14/14`。
- **统一派单容量接线已补（灰度）**：新增 `host/capacity-bridge.js`，当显式传 `capacityService`、显式设置 `PROJECT_WORKBENCH_CAPACITY_DB` 或默认容量账本已存在时，统一派单在写意图/启动宿主前申请共享池；池满/项目暂停返回 `CAPACITY_WAIT_REQUIRED` 且零意图/零Run，缺配置池 `CAPACITY_POOL_UNCONFIGURED` 失败关闭；宿主前 `beginAttempt`，启动前确定失败释放，结果不明保留占用；`run-lifecycle` 在会话终态提交后 settle/complete，缺供应商真实用量保持 unknown。新 `adr17-dispatch-integration.test.mjs` 验证两工作项一槽：第二单排队零启动，第一单 done 后释放，重试第二单才启动并再结算。
- **仍未完成边界**：旧非 unified `dispatchTask`、日程触发、频道唤醒推理尚未调用容量账本；unified 模式下 PM `session_spawn_task` / `session_spawn_qa` 会在转为统一派单时受同一容量门控制。仅统一派单链接入，不能宣称全入口硬上限；默认未配置账本时灰度不限制。恢复冷启动动态守卫已盖 ProjectDb 写，但直接 SQLite/外部副作用、列出未登记旧实例仍受限；恢复服务未接 UI/工具。

## 4. 回归、真机与证据

- **最终全量单测：61 文件 568/568 通过、0 失败（166.5s，`RUN/final-full-unit-v11.log`）。** 原基线 462/462；最终净增 106 条合同/反例/正向回归。最终补了默认本地自签拒绝、跨切片证据拒绝、显式联动入口加固、恢复冷启动动态只读守卫、统一派单共享容量门。
- 新增 ADR 合同定向：`RUN/final-new-adr.log` 96/96；额外 T44 任务详情 1/1、`adr14-local-authority-denied.test.mjs` 1/1、跨切片反例在 adr15 中通过。`RUN/round2-scope-tests2.log` 97/97、`round2-trust-tests2.log` 131/131。
- UI client 契约 **26/26**、replay **17/17**（`RUN/final-ui-client.log`、`final-replay.log`）。这些不是浏览器点击证据。
- 语法：`RUN/final-syntax-v4.log` 221 文件、162 可解析、0 syntax/import 错；编码守卫仅开工前既有 4 个根 `.tmp-*.txt` UTF-16（未改用户文件）。本轮 agent 产生的调试临时文件已清理；最终语法复跑见 `final-syntax-v5.log`。
- 真实宿主探针：`docs/evidence/bot-delivery-host-probe-20261220/capability-matrix.zh.md` 与 `raw/T08–T11*.json`、manifest、四个可复跑 `workbench/tests/probes/adr-delivery-*.mjs`；隔离 home/临时库/本地 loopback 假 provider。证实多步 assistant/message、reasoning 不可见、WorkingDirectory 投影、worker 非沙箱、自述曾可过旧门等。
- 隔离 UI：`RUN/ui-home` 独立 DSH Web 端口 53421，重启加载最终候选健康、鉴权 GET `/project-workbench/api/projects` 200 空态（`ui-http-smoke-v2.json`、`final-ui-restart-v2.log`）；随后正常停止（`final-ui-stop-v2.log`）。这是后端空态冒烟，**不是 Computer Use 点击**。
- **Computer Use 已恢复**：用户批准 Chrome 会话访问；真实窗口点击与 AX 完成空态、项目/交付读页、决策待办→批准、不可逆确认、理由落库、过期拒绝、已过期/已批准回查、陈旧双窗口竞态。证据见 `ui-evidence/round12..round24`。这只覆盖控制面审批主路径，不代表 U01–U11 全部完成；T45 进行中、T46 未开始、T47 仅组件级。

## 5. 独立反向审查与仍未关闭的高风险

独立 `reverse-auditor` 只读抽查并自建临时夹具，结论已用于本轮修复；以下保留未关闭：

1. **P0 已缓解但未完成真实独立信任根**：本地 HMAC 自签曾可冒充 observed；现默认拒绝且生产不自动注册。仍没有与普通 Bot 文件权限隔离的外部 signer/OS 主体；测试显式注册的本地权威只是模拟。继续禁用自动验收/合入/发布；不要称已取得独立 QA。
2. **P1 门禁证据目标绑定仍有限**：跨切片 trusted 证据已拒绝；未声明 sliceId 的历史证据为兼容仍可用于项目级门禁，legacy gate 也没有完整核对每个判据与当前 SHA/标准的覆盖（主要面向文档阶段门，不等同 delivery verification）。真实权威启用前需补更强目标绑定/撤销规则。
3. **容量已部分接线，仍非全入口**：统一派单、unified PM 任务/QA、频道唤醒 followup 已接；容量启用时旧非 unified 派单拒绝绕过。其余自动唤醒入口/历史灰度模式、真实供应商回执与真实预算仍未验；缺用量 unknown。
4. **恢复冷启动已加重入守卫，但仍未完成真实旧进程约束**：`ProjectDb` 现于每次 tx/setMeta/appendEvent 重读动态守卫；控制账本后出现时，打开时未登记的旧写句柄被永久降级并拒绝写（新增 `adr18-coldstart-guard.test.mjs`，元数据/事件零写入）。限制：直写原 SQLite 连接、仍存活进程对外部工作树/频道/部署的副作用、以及未登记的 `excludeInstances` 列表仍不能被此守卫覆盖；恢复服务未接 UI/工具，继续只读待核对，不自动续跑。
5. **P1 联动已加固入口，仍非全生产闭环**：HTTP 现透传 root/hop/budget、强制非 Bot 身份；Bot 不能自造根/新预算，已测。IM 入站只作人类/系统首跳，未传显式续跳预算；日程触发是人工授权的独立首跳，不归入 Bot 自发续跳链。仍无真实 Bot 频道真机验证，自动频道保持 off。
6. **P1 物理写入边界未成立（审计后仍保持）**：真实 DSH cwd 生效并已正确核验，但原始 shell/后台 job/嵌套子代理不受插件租约栅栏控制；只有协作式锁/默认拒绝无准入，不等于防越写。**受审计后 v21 探针否定：受限预置仍向模型暴露全局 `cua_run_code`（任意 Node）；故 restricted 请求已 fail-closed，T32 保持进行中/未通过。** 只有宿主级真实目标栅栏或经验证可移除全局工具的受限执行方式落实后才可重新评估，不能只凭配置名/健康启动判通过。

## 6. 未做与生产放行边界（与本地候选分开）

- **本地候选尚未完成**：T12/T13/T14/T27/T32/T47/T48 的剩余实现/验收、T45 其余真实 UI 流程、T46 并行重叠与 X2 全流程。这些主要是内部工程与隔离演练，不以“生产条件未给”为由停工。
- **生产无人值守的后续门槛**：真实独立受保护签发执行端、物理/受限写边界、真实供应商费用回执与生产池。缺失时对应自动能力保持关闭/标未验证；不阻塞本地代码、负向用例、降级与面板验收。
- 已关闭/未测的真实平台能力只阻塞对应真机结论，不得用本地 HMAC 模拟升级成生产独立 QA。

**放行建议：仅本地开发候选。继续关闭频道自动投递/回写、自动验收/合入/发布、无确认写/原树交接和恢复后自动续跑。**

## 第二轮加固记录（15:08）

- 离线最终 **563/563** 全绿（`RUN/final-full-unit-v6.log`）；新增本地自签默认拒绝、跨切片证据拒绝、显式联动入口防伪 3 类反例/正向测试。
- 独立审查的 P0 已做保守修复：不显式注入受保护验收权威，自动验收保持关闭；别切片已签名证据不可替代本切片门禁证据。仍不把本地模拟称独立 QA。
- 联动 HTTP/Bot 根校验已补；容量生产接线、恢复冷启动登记、真实独立权威、物理 shell 边界仍未关闭，继续按前述限制。

## 第四轮收尾（15:07）

- 最终离线 **564/564** 通过（`RUN/final-full-unit-v7.log`）；新增冷启动旧写句柄动态守卫回归；`round4-coldguard2.log` 66/66（冷启动+恢复+db+api）。
- 仍然只是本地候选：自动频道/自动验收发布/无证写保持关闭，容量和真实独立权威未接线，CUA 未授权。

## 第六轮收尾：容量接统一派单（15:17）

- 统一派单现在可通过显式注入或显式配置启用真实共享容量门，饱和时零意图/零宿主启动，首个会话终态后结算并释放，排队请求随后可启动（`adr17-dispatch-integration.test.mjs`）。
- 全量最终 **565/565** 通过（60文件、168.2s，`RUN/final-full-unit-v8.log`）；定向 `round6-dispatch-regression.log` 34/34、`round6-capdispatch5.log` 1/1。
- 仍未接旧派单/PM工具/日程/唤醒与真实供应商用量；CUA 外部授权阻塞，仅本地候选。

## 第七轮覆盖复核（15:17 后）

- 复核生产调用点：unified 模式 PM `session_spawn_task` 与 `session_spawn_qa` 的旧工具入口都转发 `executeUnifiedDispatch`，因此继承统一容量门；非 unified 旧 `dispatchTask` 仍不覆盖。日程 tick/频道唤醒是在 Bot 主会话 followup 处触达模型，当前不在容量门内，报告按未覆盖保留。

## 第八轮收尾：容量接频道唤醒（15:24）

- 共享容量已覆盖统一派单（含 unified PM 任务/QA）与频道唤醒 followup；满槽保持 queued 零宿主调用，正式完成/明确失败/人工关闭后结算，未知保留占用。
- 最终全量 **566/566**（61文件、163.6s，`RUN/final-full-unit-v9.log`）；定向 `round8-wakecap2.log` 18/18。仍仅本地候选。

## 第九轮收尾：强制 intent revision 绑定（15:31）

- 统一派单新单与 intent v1 同事务落库，运行结果/上下文记录 `{intentId,revision}`；显式绑定必须当前、工作项一致且可执行；宿主启动前重验任职与意图。新增自动、取消、过期 revision、缺字段反例。
- 最终全量 **567/567**（61文件、166.1s，`RUN/final-full-unit-v10.log`）；旧非 unified 路径、真实换任 UI 仍未覆盖。

## 第十轮收尾：旧派单启用容量时不再绕过（15:40）

- 非 unified `dispatchTask` 在容量账本启用时失败关闭，零 Run/Assignment/排队副作用；unified 路径与唤醒 followup 继续受容量门。未启用账本的历史灰度模式仍不计数/不绑意图，报告保留限制。
- 最终全量 **568/568**（61文件、166.5s，`RUN/final-full-unit-v11.log`）；定向 `round10-legacycap.log` 25/25。

## 第十三轮真机进度（16:10）

- 用户批准 Chrome Computer Use 会话访问；`cua.getApp` 返回应用句柄，真实窗口按键/点击/截图可用。
- 真机在隔离 DSH Web `127.0.0.1:53421` 完成：关闭“开始使用”弹窗、点击“项目工作台”、点击“交付”。fixture `ui-fixture` 显示侧栏“验收测试项目”、标题/S1产品/on_track、交付单元1/实现0/验收0/已发布0、目标“真机验收目标”、单元“真机验收交付单元·待开始”。证据 `RUN/ui-evidence/round13-project-delivery.json` 与两张 webp。
- T45 从阻塞改为进行中：只证明真实浏览器渲染与读导航；U01–U11 写操作、审批/记忆/消息/恢复未验收，T46 未开始、T47 仍进行中。截图含 Chrome 书签栏，仅内部证据。
- 事故披露（**已被 2026-12-21 审计后结论更正**）：首次启动误用只读 PowerShell `$HOME` 导致隔离脚本以 `C:\Users\oldap` 为 home；发现后停止并用工作区隔离 home 重启，但约 7 秒的首次实例已运行到 health 200，且旧 stop 日志误记端口 52999。审计确认 `DSH_HOME` 是 harness home 根，实际可能读写 `C:\Users\oldap` 下派生的 profile/凭据/存储路径；具体文件与实际数据影响范围未检查、未知，不能写成只“可能触及个人 DSH 运行目录/后续均隔离”。未清理或改动个人目录；真实 DSH 与 CUA 已暂停，范围复核见 [incident-scope.zh.md](../evidence/dsh-home-incident-20261220/incident-scope.zh.md)。

## 第十四至十五轮：从真实UI发现到修复复验（16:06）

- Chrome真机首次发现控制面 pending 决策不在项目“决策收件箱”。已修 `snapshot.js` 投影合并与 `client.js` 裁决路由；真实 Chrome 重新加载后可见卡片、二次确认并成功批准，DB 为 `decided/humanApproved=true/revision=2/answer=A`，旧 decisions 表仍0。首次点确认暴露 UI 漏发 `confirmed=true`，修后真实通过。
- 证据 `RUN/ui-evidence/round15-control-decision-ui.json`、round15-02..05 webp。残余：已拍板列表仍0；成功文案通用；控制选项显示A/B字母。T15/T44仍未整体验收。最终全量61文件568/568通过（165.6s，v12）。

## 第十六轮：已拍板可见与准确提示（16:07）

- 控制面 decided 决策投影到项目收件箱“已拍板”。真实 Chrome 硬刷新后显示已拍板1、真机验收：是否推进灰度？、拍板人 panel、时间、已批准；与 live API 的 approved/decided/answer A/revision2 一致。证据 `round16-resolved-decision-visible.json`+webp。成功提示改为控制面专用文案（未另做第二次真机批准验证）。全量61文件568/568通过（165.6s，v13）。

## 第十七轮（16:09）

- 收件箱投影补自动化回归 `adr15-decision-inbox.test.mjs`，覆盖控制pending→approved投影、revision/answer/decidedBy/humanApproved/期限与legacy表零写入。全量最终62文件569/569通过（167.0s，v14）。

## 第十八轮：第二条批准真机闭环（16:14）

- 新增第二条 pending 控制决策，经真实 Chrome 批准后：待拍板0、已拍板2、专用成功提示准确；DB两条均 decided/humanApproved=true/revision2，有时间期限，legacy仍0。证据 round18-second-approval-real.json+webp。剩余：机器值A/B展示；高影响/不可逆确认、过期与并发竞态UI未逐项真机；全量仍62文件569/569通过（v14）。

## 第十九轮：不可逆确认真机与文案纠错（16:18）

- 不可逆控制决策真机：卡片警告/后果/推荐；弹窗未勾选时确认按钮禁用，CUA 真实勾选后启用；确认后DB decided/confirmed/humanApproved/revision2。发现确认提示误用 legacy gate 文案并修为控制账本准确表述，另建第四条真机复核新文案且保持pending。证据 round19-irreversible-real.json+05张webp。全量最终62文件569/569通过（173.7s，v15）。过期/并发UI、理由落库、A/B展示仍余。

## 第二十轮：理由持久化真机闭环（16:20）

- 控制面 decide 支持可选 rationale（字符串≤2000，非法写前拒绝），批准数据与审计事件同存；客户端控制面请求已带文本框理由。真机在不可逆确认框输入“核对发布窗口与回滚方案后批准。”并勾选/确认后：待拍板0、已拍板4，DB及control/decision事件理由一致，confirmed/humanApproved/revision2正确。证据 round20-rationale-real.json+webp。全量最终62文件569/569通过（169.4s，v16）。过期/双窗口竞态UI与A/B展示仍余。

## 第二十一轮：到期裁决真机（16:24）

- 真实时钟25-30秒窗决策，过期后点确认：UI显示DECISION_EXPIRED；DB expired、answer/confirmed/approvalSource=null、humanApproved=false、revision2，事件仅created/expired无人工批准。证据round21-expired-real.json+webp。残余：过期记录从待拍板消失但不在已拍板列表，用户难以回查。无代码变更。

## 第二十二轮：过期历史可见（16:29）

- 已裁决列表纳入 expired/cancelled 并加状态翻译；真机过期记录显示已过期（无拍板人），四条真实批准仍显示已批准。证据 round22-expired-visible.json+webp。全量最终62文件569/569通过（168.7s，v17）。未新加专门expired投影自动测试，竞态/A-B展示等仍余。

## 第二十三轮：过期自动化回归（16:31）

- 补可控时钟过期→快照expired历史回归；测试断言过期不伪装人工批准且legacy表零写入。最终全量62文件570/570通过（167.5s，v18）。

## 第二十四轮：双窗口陈旧确认真机（16:33）

- 两真实Chrome窗口同时持有同一pending决策确认框；首窗确认成功，次窗陈旧确认被CONFLICT拒绝；DB仅一条control/decision事件、revision2、唯一人工批准。证据round24-double-window-race.json+webp。口径是陈旧确认顺序竞争，不是屏障级同毫秒HTTP（自动化另测）。无代码变更，仍v18 62文件570/570。

## 第二十九轮：受限预置声明（范围纠正后）

- 新增独立 project-task-restricted 声明及静态工具面回归2例；隔离实例启动健康但未证宿主实际加载/工具投影，未接写派单，T32仍进行中。全量最终63文件572/572通过（165.7s，v19）。

## 第三十轮：受限写显式接线

- 新增显式开关：调用参数或项目meta execution.restrictedWrite=1 时统一派单实现/测试用 project-task-restricted，默认保持project-task；fake host捕获spec测试通过。尚未真实宿主验证加载工具表，不升级T32。全量最终63文件573/573通过（241.1s，v20）。

## 第三十三轮：真实探针否定受限预置，转 fail-closed

- 新假provider探针实测受限预置仍收到全局 `cua_run_code`（任意Node），虽无pwsh/jobs/subagent/web且允许fs写只落alt，但不能称受限。已让 restrictedRequested 在容量/意图/宿主前失败关闭；默认普通派单不变。证据round33-restricted-probe.json；全量最终63文件573/573（v21）。
