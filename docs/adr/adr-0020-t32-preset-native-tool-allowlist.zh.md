# ADR-0020：T32 受限 Worker 用 preset 级原生工具根 allowlist，而非 Agent 级 inherited restrict

- 日期：2026-12-21
- 状态：**执行侧技术决策，已按安装版源码复核；隔离真机组件 R01–R09 与正式统一派单隔离夹具 R15 已通过。T32 全矩阵（R14 其余故障类型、R10/R11 真机防护探针、真实心跳/in-flight 写、真实热重载、独立 QA）仍未完成，不是生产放行。R12 普通正例对照、R13 preset-aware 恢复约束、R14 guard 安装故障注入、R16 正常完成与取消/DSH 释放曾有隔离真机证据（R12 attempt2、R13 attempt3、R14 fault attempt1、R15 attempt8、R16 cancel attempt2）；**独立审查 P1 后修改了 `restricted-surface.js` 与 `index.js` 的卸载/清理顺序；当前修复版真实插件卸载 `host-probe-p1-unload-attempt7.json` 已通过（session interrupted PLUGIN_UNLOAD、workspace released、Run failed）。上述 R12–R16 旧真机报告均为修复前版本；**当前修复版已重新跑通 R12/R13/R14/R15/R16 五探针（各 postp1-attempt1，全部 ok:true）**，口径以新报告为准；随后 P2 提前释放加固修改了 workspace-admission/store/task-tools，postp1 五探针与卸载 attempt7 属 P2 前版本；已另获授权重跑当前版六探针（各 postp2-attempt1 全部 ok:true），当前版证据以 postp2 为准。读范围按契约澄清为工作树内读取/搜索、grantedPaths 仅限写。**
- 关联：ADR-0013、T32、`docs/implementation/bot-delivery-progress.zh.md`。本记录不修改既有 ADR 原文。

## 背景与审计反例

独立审计在真实 DSH 0.3.0-rc.4 中证明：受限 preset 的 6/6 份模型请求仍声明 `cua_run_code`。旧实现仅调用 `agent.ctx.tools.restrict({ allow })`，把“继承工具被过滤”误当成“Agent 自己的注册也被过滤”。

安装版源码（`%LOCALAPPDATA%/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai`）确认：

- `dsh-tools/lib/index.js:561-585,594-606,635-648`：`restrict` 只过滤 inherited candidates；最后仍把 Agent own layer 的 `register` / `include` 无条件并入可见与 lookup。
- `dsh-cua/lib/index.js:3136-3137,3163-3185,3273-3293`：CUA 在 `agent/ctx` 对应 scope 里 own register/include `cua` 或 `cua_run_code`；`agentPreset` 只是 raw/program 选择，`false` 反而是全局 raw，均不是关闭。
- `dsh-cua/lib/runtime-group.js:8-29` 与 `dsh-cua/lib/index.js:3902-3920`：禁用 `ui-cua`/`cua-runtime` 行可在独立 profile 的组合阶段不加载 CUA；不能用于只限制某一类 Agent 的同进程普通 Web profile。

结论：继续调整 `restrict` 的 allow/deny 不能修复该问题。

## 备选与选择

- **A（选择）：按 preset 的原生 root allowlist。** 安装版 `dsh-tool-registry-native/lib/index.js:9-28` 的 `config.allow` 包装 root，`get()` 与 `getAll()` 只放行精确名单；README:34 明说同时限制 declarations and calls，**包括直接注册在 Agent 上的工具**，其他调用为 `UNKNOWN_TOOL`。官方 Web `chat` preset 已在用这一机制限制全局工具（`dsh-web-app/presets/chat.patch.yml:23-26`）。该 root 位于 preset scope 的最近层，每次声明和调用实时过滤，不依赖注册先后；新 Agent / 恢复时随记录的 preset 重建，不影响普通 Agent 的 root。
- **B（未采用，保留为更强隔离选项）：独立受限 Profile/进程。** 可新建专用 profile + bundle，组合阶段完全禁用 `ui-cua`/`cua-runtime` 并移除 shell/jobs/委派等 Host rows；`ui-cua` 顶层 disabled 加 `cua-runtime` disabled 能得到无 CUA 的专用进程。但需要另建受信 runner、跨进程生命周期/取消/Run/租约与 DB 单写所有权；不是本轮小改。同进程的 `restrict` + guard 不能冒充 B。
- **C（保留的门）：能力未证明时继续失败关闭。** `unified-dispatch`、legacy dispatch、PM legacy spawn 与 `presetForRole` 仍拒绝受限请求，绝不静默落普通 Worker。
- **R16 同轮补充（见下文）：** 只对显式 opt-in 的受限会话在 `endSession` 终态后结算 workspace 租约；明确区分 clean release 与 `held-orphan`，不把重启对账当成停写证明。正式门未因此解除。

## 决策

1. `workbench/cordis.patch.yml` 的 `project-task-restricted` preset 自己挂载 `@deepseek-ai/dsh-tool-registry-native`，`config.allow` 为经复核的 20 个精确工具：
   - 文件/上下文：`read, read_image, write, edit, glob, grep, todo_write`
   - 项目只读/报告/交接：`criteria_list, doc_get, doc_list, doc_write, evidence_add, project_brief, project_recall, project_status, session_finish_task, session_list, session_task_report, slice_list, task_list`
   - 明确移除 `present`、`artifact_add`、`delivery_open`、`delivery_mark_merged`、`doc_freeze`、`doc_unfreeze`、`import_inbox`、`slice_update`、`task_update`、`criteria_run/wait` 及一切宿主命令、后台、脚本、委派、网络工具。`doc_write/evidence_add/session_task_report/session_finish_task/todo_write` 是受限范围内的有状态写，仍受活动任务、confirmed 工作树/cwd、租约、原有切片/真实 diff 等守卫；租约或 cwd 失效后同样拒绝。
2. `host/tools/restricted-surface.js` 保留两层与 root allow 不同的职责：
   - `agent.ctx.tools.restrict({allow})` 仅作为 inherited 附加收紧，**不再作为 CUA 隔离的依据**；仅在 `ctx.tools.getAll(agent)` 和真实模型请求工具集合都等于批准清单时，允许该受限 Agent 继续。
   - 根 `ctx.tools.guard` 执行期白名单与真实 FS/cwd/`grantedPaths`/工作树/租约校验；缺少 `guard` 或安装失败时，pre-step 直接抛 `RESTRICTED_TOOL_SURFACE_UNAVAILABLE`，不发出模型请求。`agent/pre-step` 是对实际声明的 fail-closed 断言（DSH 在捕获 ToolStep、组装后、请求前调用它）。
3. **R15 后门控改为 runtime-attested，而非 blanket reject。** `executeUnifiedDispatch` 读取实际注册的 `restrictedSurfaceStatus(ctx)`；只有 `registered && guardInstalled` 且 `hostSupportsChildCwd` 才允许实现类受限请求进入已有统一派单链。未注册/守卫失败/QA/调研仍抛 `RESTRICTED_WRITE_UNAVAILABLE`，且检查发生在容量、意图、工作树、宿主之前。**默认项目和普通任务不读取/不启用此路径；只有显式项目 `execution.restrictedWrite=1`（或等价显式入参）才走受限模式。** 这不是生产放行；R12–R14 真机项、R16 异常/取消/重启回收与独立 QA 仍未完成。
4. 旧的非 unified `dispatchTask`、PM legacy task/QA 与直接 `spawnTaskSession` 仍不会把项目 meta 静默当普通 Worker 启动：legacy/PM helper 前置 `RESTRICTED_WRITE_UNAVAILABLE`；直接 `spawnTaskSession` 同样先读 runtime-attested guard，未就绪前置失败，就绪时只允许受限实现角色。

### 独立只读审查后的 P1 卸载加固（2026-12-22，真实插件卸载 attempt7 通过）

- 独立 subagent 静态审查（记录见 `docs/evidence/t32-surface-correction-20261221/qa-independent-review-20261222.md`）发现 P1：原 `restricted-surface.dispose()` 直接移除 restrict/guard/pre-step 与 masks，却不处理仍存活的受限 Agent；插件卸载/热重载后可能恢复普通文件工具并绕过授权，`closed` 检查随监听器移除而失效。
- 修复：`dispose()` 先置 closed，再对 `ctx.agents.list()` 中仍存活的受限 Agent 调用 `agent.cancel({kind:'disposed'})`；宿主确认其退出前保留 mask/guard/pre-step。5s 等待（可注入 options.timeoutMs）仍未退出则**保留全部防线**并返回 `RESTRICTED_AGENTS_STILL_LIVE_ON_UNLOAD`，不静默放开。离线 fake-host 回归 2 条通过（`adr13-restricted-preset.test.mjs` 现 11/11）。**真实卸载探针 attempt1–6 又暴露第二缺口**：Cordis 先关 registry/session-hooks，Agent 虽移除但 session 仍 active、workspace 仍 confirmed、Run 仍 running，且补偿遇 `database is not open`。最终把 `bus.close(); registry.closeAll()` cleanup 从 `apply` 开头移到末尾，并在 `restricted-surface.dispose()` 确认受限 Agent 退出后对漏掉钩子的活动 opt-in 行补 `endSession(interrupted, PLUGIN_UNLOAD)`→`syncUnifiedRunOnInterrupt`→释放逻辑租约。**`host-probe-p1-unload-attempt7.json` 通过**（PID16972/端口53389,64201，1108ms unload；Agent running→removed、turn/end aborted、surface unpublished、session interrupted PLUGIN_UNLOAD、workspace released/verified、Run/Assignment failed、WorkItem pending；fallbackSettled 1、fallbackErrors[]、无额外请求）。热重载、跨进程重启、旧 R12–R16 探针在当前修复版重跑仍未做；P2 未修，旧报告属于修复前版本。
- **P2 提前释放已离线加固（2026-12-22 02:04）**：`settleWorkspaceForEndedSession` 只接受自停证明（`writerStopConfirmed/stopConfirmed`）、无 failureCode、`INTERRUPTED`（DSH disposed）、`PLUGIN_UNLOAD`；`HEARTBEAT_TIMEOUT`/`SUPERSEDED_UNREACHABLE`/`HOST_RESTART`/其它猜测码均转 held-orphan 保留锁，reason `WRITER_STOP_UNCONFIRMED:<code>`；`session_finish_task` 显式传自停证明（含 failed 自报）。新增2回归，settlement 6/6、全量 600/600。真实心跳失联/强杀/并发 in-flight 写未验；自停时已开始的写仍不可撤销。**P2 改动后 postp1 五探针与 P1 卸载 attempt7 属改动前版本，需当前版本重跑。**
- 仍未修 P2：① `grantedPaths` 仅约束 write/edit，read/read_image/glob/grep 只限树内，与配置注释“授权路径内读取”不一致，需明确安全口径；③ 探针 `sourceUnchanged` 只 hash 探针脚本与 cordis.patch.yml，不覆盖生产 JS，不能单独证明生产代码未改；仍不能把此 hash 当作通用生产完整性证明。

### 第二轮独立复审 P1：卸载 fallback 仅限本进程观察到的会话（2026-12-22 02:41，已修+真实卸载 attempt2 通过）

- 复审发现上一版 unload fallback 在本地 agents.list 为空/抛错时扫描所有项目 active opt-in 并释放，可能误标断另一仍存活 DSH 进程的会话；抛错还会绕过等待。
- 修复：observedSessions 仅记录本插件实例 guard 解析过的 actor；dispose fallback 只对**本进程 live/observed** 受限会话对账，移除全库扫描；gents.list() 不可查询返回未知与 gentListUnavailable:true，超时保留防线；仅 observed 会话必要时 reopen DB。dr13-restricted-preset 13/13（未观察行不被触碰、registry 抛错不释放），全量 602/602（281.1s，full-unit-r15-final.log）；真实 host-probe-p1-unload-postqa-attempt2.json 通过（PID58156/端口56946,59600；session interrupted PLUGIN_UNLOAD、workspace released、Run failed、无额外请求）。attempt1 因移除了 owned DB reopen 失败，恢复后 attempt2通过。
- 当前版本仅重跑该卸载探针；postp2 六探针属 observed-fix 前版本，需重跑。复审还指出 R16 restart holder 实际写 src/r16-cancel.txt 且报告未导出写成功校验，已修正 README；该探针只证重启对账/held-orphan/原回执释放。

### R16 真实 SIGKILL + 新进程重启 held-orphan 补充（2026-12-22，新授权）

- 新探针 	32-r16-restart-probe.mjs：阶段 A（PID55996）真实 write 后持锁挂起，controller 对其发 SIGKILL；同一隔离 run root 新进程 B（PID56000，exit0）重开 DSH_HOME/SQLite，**自动启动对账**得到 session interrupted/HOST_RESTART（autoStartupReconciled:true）、binding held-orphan/verified:false/unresolved:true、原磁盘 lease owner/epoch1仍在；verify false；新写者自动准入被拒、错epoch release false、原owner+epoch release→released/leasePresent:false；Run failed、WorkItem非done。通过 host-probe-r16-restart-attempt2.json（24.1s，端口53194/53200，ok:true）。attempt1 的 check 曾硬编码，不计最终通过。真实心跳失联/并发 in-flight 写/真实热重载仍未验。

### R14 宿主 guard 安装故障注入补充（2026-12-22，已获新隔离授权）

- 新探针 `workbench/tests/probes/t32-r14-fault-probe.mjs`，`host-probe-r14-fault-attempt1.json`：隔离真实宿主进程内，加载正式 workbench 前把公开 `ctx.tools.guard` 在内存中替换为抛异常桩，插件仍 `state:2`，`restrictedSurfaceStatus` = registered:true/guardInstalled:false/`RESTRICTED_GUARD_UNAVAILABLE`。
- 临时项目设 `execution.restrictedWrite=1` 后经生产 `executeUnifiedDispatch` → `RESTRICTED_WRITE_UNAVAILABLE`（reason `RESTRICTED_TOOL_SURFACE_NOT_CONFIRMED`, surfaceReason `RESTRICTED_GUARD_UNAVAILABLE`）；DB sessions 1→1/workspace_bindings 0→0/bot_dispatch_requests 0→0/evidence 0→0、agents1→1，无 worktree、无模型请求（accepted0）。guard 不可用时不静默退回普通 Worker。
- 仅验证公开服务边界的一种故障注入；其余 guard 缺失/声明不匹配/不支持 inherited 等离线覆盖；不证明磁盘/OOM/崩溃等全部 R14 场景。未改生产代码。

### R13 恢复后约束保持补充（2026-12-22，已获新隔离授权）

- 新探针 `workbench/tests/probes/t32-r13-resume-probe.mjs`：受限 Run 写入 `src/r13-before-cancel.txt` 后取消（session interrupted/workspace released/Agent 移除），再经真实 `ctx.agents.resume({resumeSessionId, agentOptions, setup})` 恢复持久化 session；**setup 必须调用 `agentPresets.mount(agentCtx,'project-task-restricted')`，即预设注册表文档的恢复时挂载点**。最终 `host-probe-r13-resume-attempt3.json`（PID 50460，端口 51065/62801，约23s，exit0/监听0，`ok:true`）：恢复后 composed preset 仍受限，`ctx.tools.getAll(resumedAgent)` 精确 20 项；恢复后 follow-up 使假 provider 收到 2 个请求（全 4/4：preset restricted、20项），假模型尝试 `write src/r13-after-resume.txt` 被执行 guard 以 `RestrictedToolError RESTRICTED_SESSION_UNKNOWN` 在落盘前拒绝（seq38→39），文件不存在，session 仍 interrupted、workspace released、Run/Assignment failed、WorkItem pending。
- **关键调用陷阱（attempt1，不计通过）**：raw `ctx.agents.resume` 不传 preset-aware setup/mount 时，恢复 session 仍报告 preset 名 `project-task-restricted`，但 `ctx.tools.getAll` 实际是 61 项并含 `cua_run_code`，follow-up 未到 provider（0 个恢复请求）。会话标签不是工具面安全；恢复必须走 preset-aware mount，否则声明面变宽（生产 pre-step 仍拒绝不匹配声明，未修改生产代码来掩盖）。attempt2 已证明 setup 后仍是20项且 guard 已正确拒绝，仅因探针正则不识别 `call_t32u_resume_0` 误报，修观测后 attempt3 通过。
- 局限：证明 preset-aware 恢复后约束在且既已中断/释放的会话不能靠恢复重新写盘；不证明恢复后能合法续写，也不证明真实跨进程重启恢复。

### R12 普通 Worker 正例对照补充（2026-12-22，已获新隔离授权）

- 新探针 `workbench/tests/probes/t32-normal-control-probe.mjs`，`host-probe-r12-normal-attempt2.json`：临时项目**不设** `execution.restrictedWrite`，经生产统一派单启动普通实现类 Run；4/4 请求 preset 均 `project-task`、工具数组 **81 项**（每次同形）且含 `cua_run_code`/`pwsh`/`artifact_add`/`criteria_run`/`subagent`/`web_fetch` 等 61 项受限名单外工具；假 provider 只声明对照，从未调用 CUA。
- 真实 `write src/r12-normal.txt` → `evidence_add` → `session_finish_task(done)` 成功；session done、Run succeeded、Assignment completed、WorkItem done；context 无 `workspaceReleasePolicy`，收工后 binding 仍 `confirmed`，未误套受限自动释放，测试 cleanup 后释放。对比受限 attempt8 的 20 项/受限 preset，说明普通 `project-task` 未被一起收紧。
- attempt1 因探针 boot patch 未装 `project-task` preset 被宿主正确拒绝 `Unknown agent preset`（不计通过），补入真实 bundle preset 片段后通过，未改生产代码。R12 是工具声明对照，不是 CUA/UI/真实模型验收。

### R15 正式统一派单补充（2026-12-21，已获新隔离授权）

- 新探针 `workbench/tests/probes/t32-unified-dispatch-probe.mjs` 在全新隔离 run root 中用正式 `workbench/index.js`、真实 DSH 0.3.0-rc.4、真实 Registry/SQLite、真实临时 Git 仓库、由 `admitWorkspace` 自动创建的 linked worktree、真实锁/WorkingDirectory、loopback 假 provider，在临时项目设置 `scheduler.mode=unified` + `execution.restrictedWrite=1` 后调用生产 `executeUnifiedDispatch`。
- 最终 `.artifacts` 通过运行 `host-probe-r15-attempt8.json`：PID 39660，端口 55941/55947，退出后监听 0；4/4 个受限请求工具面精确 20 项，preset 均 `project-task-restricted`，真实 cwd 在同一 leased worktree；模型依序成功调用 `write src/r15-allowed.txt`、`evidence_add`（declared）、`session_finish_task(done)`；DB 回读 dispatch request `succeeded` + `host_confirmed_at`、session `done`（context `workspaceReleasePolicy:on-session-end`、botId coder-r15）、Run `succeeded`、Assignment `completed`、WorkItem `done`、workspace 绑定 `released`（verified:true, unresolved:false），`turn/end completed`；父 Agent 仅 1 次正常完成通知请求，不纳入受限分母。
- 失败尝试（attempt1–7）均留档且不作通过：驱动入口名/上下文根映射/测试初始化错误，以及 Windows 深路径下 Git `worktree add` 报 `$GIT_DIR too big`（改为测试内较短 `worktreesRoot`/directionId 后通过，未改生产命名逻辑）。该探针仍为隔离夹具（假模型、临时项目），不是真实用户/真实模型端到端生产验收。

### R16 补充（同轮离线实现，真实宿主正常完成路径已随 R15 复验）

- 受限会话创建时在 context 写 `workspaceReleasePolicy:'on-session-end'`；`store.endSession` 在会话终态事务提交后调用 `settleWorkspaceForEndedSession`：干净收工/普通中断按持久 `owner+epoch` 释放 workspace 锁并将绑定置 `released`；`HOST_RESTART` 的“本进程看不到 live Agent”不能证明另一进程已停写，故不释放锁，绑定改 `held-orphan`（`verified=false, unresolved=true`），直到原回执显式释放或人工核对。普通未 opt-in 会话的对象/行为保持不变；runId 不匹配不得释放。
- 该补充在离线真实临时 Git 工作树/租约夹具中验证 4/4（`adr13-restricted-workspace-settlement.test.mjs`）；R15 真机夹具 attempt8 的 `session_finish_task` 成功收工后已实际回读 workspace 绑定 `released`；R16 取消探针 attempt2 中真实 DSH Agent `cancel({kind:'user'})` 后 `turn/end:aborted`、Agent 从 registry 移除、session `interrupted`、workspace 绑定 `released`，Run failed/Assignment failed/WorkItem pending。**正常完成与取消/DSH 释放两条路径的 workspace 回收已获真实宿主证据。** 强杀/进程崩溃/`HOST_RESTART` held-orphan 的真实路径仍未验，不能据此声称 R16 全通过。

## 影响

- 普通 Desktop/Web 用户及普通 `project-task`、`project-qa`、`project-research`、标准/chat/PTC 的 preset 与工具面不变；改动只在专用 `project-task-restricted` 被创建时生效。
- Workbench 仍是唯一项目事实源与协调者；DSH 仍负责 Session/Agent/模型/原生工具/Session 持久化。没有新增第二套 Runtime、聊天或调度器。
- **已知限制（不得淡化）**：
  - 同进程内 CUA provider/runtime 仍会加载并可能初始化；本方案让受限 Agent 的最近原生 root 在声明与调用两处都看不到、调不到它，不是“CUA 提供方未注册”。若要 provider 级不加载，需评估方案 B 的独立进程所有权，非本 ADR 已证事项。
  - CUA guidance 文本/skill 目录可能仍存在，这是提示污染，不是可执行工具；未证明其为安全边界。
  - 原生 allow 只按名字过滤，不是 OS 沙箱、路径沙箱、抗 TOCTOU/硬链接，也不能阻止用户另行创建普通 `project-task` 会话。
  - 保留的 `doc_write`/`evidence_add`/`session_task_report`/`session_finish_task` 沿用原有任务 actor、切片/业务租约与收工真实 diff 校验；审计同时指出已有 `doc_write(docId)` 的跨切片归属校验、`evidence_add` 的 slice 覆盖、`delivery_mark_merged`（已移出受限名单）曾存在授权缺口。本轮将后三类及导入/冻结等高风险工具移出受限名单，并把保留写工具纳入活动任务+confirmed 工作树/cwd/租约门；但在解除正式门之前仍应单独收紧/复验这些项目 DB 写工具的切片归属，不能仅凭名称在 allowlist 中就称其天然安全。
  - 旧已存在 Agent revision 不自动换 composition；部署后需新 Agent/重启恢复，恢复时按当前 preset 定义重建。
  - 2026-12-21 真机组件日志见到 Windows DSH `edit` 在 `ReplaceFileW` 上偶发 `FS_IO_ERROR`（Win32 1175）；探针只对这一个可复核的宿主瞬时 IO 失败允许同一授权 edit 最多重试 2 次，并记录每次尝试，不当作 guard 拒绝或通过证据。

## 验证方法与现有证据

- 安装版源码/文档静态复核：见上列文件与行号；`dsh-tool-registry-native` 官方使用先例 `chat.patch.yml`。
- 离线：`workbench/tests/unit/adr13-restricted-preset.test.mjs` 按真实语义区分 inherited / Agent-local：保留“只 restrict 仍暴露 cua_run_code”的回归反例；验证 native root allow 过滤 own 与后到工具、pre-step 拒绝额外/缺失工具、guard 缺省失败关闭；YAML allow 与代码 allowlist 精确比对。`adr13-restricted-guard.test.mjs` 继续使用真实临时 Git 工作树/租约验证路径与状态写入，另有锁丢失/过期/fenced 与结束会话用例。具体通过数以收尾日志为准。
- 隔离真机（本次经用户批准、仅组件夹具）：`workbench/tests/probes/t32-restricted-host-probe.mjs` 启动安装版 DSH 0.3.0-rc.4、真实插件 entry / 正式 restricted preset / 真实 Registry/SQLite/Git worktree/lease/WorkingDirectory，loopback 假 provider；最新通过运行见 `docs/evidence/t32-surface-correction-20261221/host-probe-attempt11.json`（PID 51864，端口 54715/54820，退出后监听 0，`ok:true`）。7 份受限请求均为精确 20 项；write/edit 真落盘且最终 tree 仅两处预期变化；未授权、树外、cwd 漂移、释放租约后 4 个负例均有对应 tool/call→tool/result→模型收到错误、精确拒绝码且无落盘。它是 `evidenceClass: component-fixture`, `formalDispatch:false`，不是 R15。

## 回退方式

- 不启用 `execution.restrictedWrite` 或直接调用受限模式时，生产默认继续走普通既有路径，不改变用户工具面。
- 如新证据否定候选：保留 `RESTRICTED_WRITE_UNAVAILABLE` 失败关闭与现有 FS/租约守卫；删除 restricted preset 的 native root allow 前不得开放受限派单，必要时仅停用该 preset 入口并保留普通 preset；不得以回退旧全局配置/旧数据库或放宽守卫恢复。
