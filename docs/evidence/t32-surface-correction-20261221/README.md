# T32 根因纠偏与隔离真实宿主验证（2026-12-21）

本目录只存脱敏摘要、命令行输出与报告；不含 DSH 运行 home、会话 JSONL、cookie/token、真实凭据或真实模型内容。真实探针使用临时 Git/SQLite、合成 prompt 与 loopback 假 provider。

## 0. 最新：独立只读审查后的 P1 修复与真实插件卸载复验（2026-12-22 01:52 +08）

- **observed-only 修复版当前版五探针回归（2026-12-22 02:47）**：R15（PID45244/端口54167,64769/19.9s/15）、R16取消（PID40104/端口61704,64844/16.8s/16）、R12（PID36664/端口53530,53899/15.1s/16）、R13（PID56340/端口58689,63526/17.4s/17）、R14（PID17120/端口51056,51060/5.6s/9）全部 postobserved-attempt1 exit0/监听0/ok:true；当前版卸载 postqa-attempt2、全量602/602、preset13/13、settlement6/6。postp2 六探针与 R16 restart attempt2 为该修复前版本，留作历史/相邻证据；当前版未重跑强杀。

- **第二轮独立复审 P1：卸载 fallback 仅限本进程观察到的会话（已修+真实卸载 attempt2 通过，2026-12-22 02:41）**：复审发现全库 active opt-in 扫描会导致另一仍存活 DSH 进程的会话被本进程卸载误标/释放。现 `observedSessions` 只记录本插件实例 guard 实际解析过的 actor；dispose fallback 只用本进程 live 受限 Agent + observedSessions，不再扫描全库。`agents.list` 不可查询按未知（不当空），超时保留防线并返回 `agentListUnavailable:true`。新增2条反例，`adr13-restricted-preset` **13/13**（`p1-observed-unload-targeted.log`）；全量 **65 文件 602/602**（281.1s，`full-unit-r15-final.log`）。真实 `host-probe-p1-unload-postqa-attempt2.json` 通过（PID58156/端口56946,59600，ok:true，session interrupted PLUGIN_UNLOAD/workspace released/Run failed、无额外请求）。postqa attempt1 因移除 DB reopen 误失败（不是生产正常），恢复仅对 observed session 的 reopen 后 attempt2 通过。**当前版本仅重跑了该卸载探针；postp2 六探针是上一版（未 observed-fix）证据，需重跑才称当前版。**

- **R16 真实 SIGKILL + 新进程重启 held-orphan 通过（2026-12-22 02:22，新授权）**：新探针 `workbench/tests/probes/t32-r16-restart-probe.mjs`（阶段 A `t32-r16-crash-holder.mjs`，恢复 `t32-r16-restart-recover.mjs`）。阶段 A（由 cancel 探针派生，实际路径 `src/r16-cancel.txt`）在第二模型请求挂起并持有 confirmed workspace/真实磁盘锁后，controller 对仅本探针的 Electron-as-Node 子进程发 **SIGKILL**（注：controller 报告未导出阶段 A write 成功校验，本 probe 只证重启对账/held-orphan/原回执释放；write 成功已由 R15/R16 探针单独证）；同一隔离 run root 启动全新进程 B，自动启动对账（无需手动 endSession）已先产生 `session interrupted/failureCode HOST_RESTART`。
  - 通过证据 `host-probe-r16-restart-attempt2.json`（24.1s，stageA PID55996 signal SIGKILL，stageB PID56000 exit0，端口53194/53200；overall ok:true）。B `before` 已为 interrupted/HOST_RESTART（`autoStartupReconciled:true`），随后生产 reconcile 无额外待处理（checked0）；binding `held-orphan`、verified:false、unresolved:true、reason `HOST_RESTART_SESSION_NOT_LIVE_IN_THIS_PROCESS`；磁盘 lease 仍在，owner=`run-dr-…`/epoch1；verifyWorkspace.ok false；新写者自动准入被拒（WORKSPACE_UNCONFIRMED/LEASE_HELD 类）；错 epoch 释放 false；只有原 owner+epoch 显式 release 才 ok→released、leasePresent:false。Run `failed`、WorkItem 非 done（checks `runNotSucceeded` true）。
  - attempt1 同样 ok 但 `realRestartReconciled` 是硬编码 true（实际 before 已自动 reconciled）；修正为证据派生 `autoStartupReconciled || explicit interrupted>0` 后 attempt2 通过。旧 attempt1 只留过程，不作为最终口径。
  - 边界：验证的是真实进程被强杀后重新开机自动对账，不是 Windows 断电/磁盘损坏；真实心跳失联/并发 in-flight 写/真实热重载仍未做；正式独立 QA 未做。

- 独立 subagent 审查记录：[qa-independent-review-20261222.md](qa-independent-review-20261222.md)。不是正式验收签字。
- **P1 修复（真实卸载复验通过）**：
  1. `restrictedSurface.dispose()` 原直接撤 restrict/guard/pre-step/masks 而留下存活受限 Agent。现先 closed，调用每个存活受限 Agent `cancel({kind:'disposed'})`，**宿主确认退出前保留全部防线**；等待5s（可注入 timeout）仍未退出则保留 tombstone 并返回 `RESTRICTED_AGENTS_STILL_LIVE_ON_UNLOAD`。`adr13-restricted-preset.test.mjs` 新增2条 fake-host 回归（11/11）。
  2. **真实卸载才发现的第二个缺口**：整插件卸载时 Cordis 清理顺序先关闭 registry，或者 session-hooks 已被移除，导致 Agent 虽被取消/移出，workbench session 仍 active、workspace 仍 confirmed、Run 仍 running（attempt1–6）。最终修复：`workbench/index.js` 将 `bus.close(); registry.closeAll()` 的 runtime cleanup 注册到 apply 末尾（在受限 surface cleanup 之后）；`restricted-surface.dispose()` 在确认受限 Agent 已退出后，若 session/disposed 钩子没来得及处理，会查持久 active 且 `workspaceReleasePolicy=on-session-end` 的行并补做 `endSession(interrupted, failureCode='PLUGIN_UNLOAD')` → `syncUnifiedRunOnInterrupt` → 释放逻辑租约；无存活 Agent 时不释放，清理期间 DB 仍未关。`lastRestrictedDisposeDiagnostic` 仅记脱敏 ID/计数/错误。
  - **最终通过证据：`host-probe-p1-unload-attempt7.json`**（约15.7s，PID `16972`，端口 `53389/64201`，exit0，退出后监听0，`ok:true`）。受限 Run 真实 `write src/r16-unload.txt` 后第二请求挂起、session active/binding confirmed/Agent running；调用真实 `pluginFork.dispose()`（1108ms）→ Agent 从 registry 移除、turn/end aborted(seq27)、surface 已 unpublished、**session interrupted(failureCode PLUGIN_UNLOAD)、workspace binding released/verified、Run failed、Assignment failed、WorkItem pending**；`disposeDiagnostic.fallbackSettled` 记录该 session，`fallbackErrors:[]`；无额外模型请求。
  - 失败尝试 attempt1–6 均不计通过：attempt1 暴露卸载后 session 仍 active/binding confirmed（原 P1 修复不完整）；attempt2–5 的 fallback 因清理顺序/`registry.closeAll()` 先执行报 `database is not open`（diagnostic 可复核）；attempt6 仍是该错误，随后将 runtime close 延后、保留 fallback 后 attempt7 通过。attempt1 另有探针目标文件名拼错 `r16-cancel` 导致 writeSucceeded 误报，attempt4 已修正。
- **P1 修复后当前版本五探针回归（2026-12-22，另存 postp1，均独立新 run root/假 provider）**：用户批准后按原范围重跑，全部 exit0/监听0/`ok:true`，不改旧历史文件。
  - R15 `host-probe-r15-postp1-attempt1.json`：PID28644 端口54322/56766，18.2s，15/15；正常 finish→session done/Run succeeded/Assignment completed/WorkItem done/workspace released。
  - R16 取消 `host-probe-r16-cancel-postp1-attempt1.json`：PID45352 端口52610/62345，14.7s，16/16；cancel→interrupted/released。
  - R12 普通 `host-probe-r12-normal-postp1-attempt1.json`：PID19016 端口52106/52130，13.7s，16/16；81 项含 cua、未受限。
  - R13 恢复 `host-probe-r13-resume-postp1-attempt1.json`：PID43232 端口62688/63022，15.0s，17/17；preset-aware mount 后 20 项、恢复写被拒。
  - R14 guard 注入 `host-probe-r14-fault-postp1-attempt1.json`：PID42828 端口50788/59570，5.1s，9/9；guard 异常→前置拒绝零副作用。
- **P2 后当前版本六探针回归（2026-12-22 02:16，全部 postp2-attempt1）**：R15（PID36172/端口59746,60955/18.3s/15）、R16取消（PID41128/端口50269,63980/15.1s/16）、R12（PID26644/端口55792,62381/13.6s/16）、R13（PID55888/端口53132,57613/15.0s/17）、R14（PID29648/端口58355,59138/5.0s/9）、P1卸载（PID11112/端口59093,59097/15.2s/17）全部 exit0/监听0/ok:true；释放三路径 self-finish writerStopConfirmed、cancel INTERRUPTED、unload PLUGIN_UNLOAD 均 released。当前版本以这些为准，postp1/pre-P1 留历史。读范围按契约：工作树内可读/搜索，grantedPaths 只限写；preset description/persona 已改，代码未改。
- **P2 提前释放加固（2026-12-22 02:04，离线修复，真机未重跑）**：`settleWorkspaceForEndedSession` 不再把任意非 HOST_RESTART 的结束当已停写；只接受 `writerStopConfirmed/stopConfirmed`、无 failureCode、`INTERRUPTED`（DSH session/disposed）、`PLUGIN_UNLOAD`（卸载确认 Agent 移除）。`HEARTBEAT_TIMEOUT`/`SUPERSEDED_UNREACHABLE`/`HOST_RESTART`/其他猜测码转 `held-orphan`，保留磁盘锁并返回 orphanReason `WRITER_STOP_UNCONFIRMED:<code>`。`session_finish_task` 自停显式传 `writerStopConfirmed:true`（failed 自报同）。新增2条回归：unproven times codes held-orphan 锁保留；self-stop true 才 release、无证明 held-orphan。`adr13-restricted-workspace-settlement.test.mjs` **6/6**（`r16-p2-unproven-stop-targeted.log`）；全量 `full-unit-r12-final.log` **65 文件 600/600**（244.6s）。未做真实心跳失联/进程强杀/并发 in-flight 写；自停时正在执行的写不能撤销。**P2 改动（+读范围文述澄清）后生产代码/YAML已变化，上面 postp1 五探针及 P1 卸载 attempt7 都是此前版本，不能称当前版本已真机通过；需再次授权重跑。**
- **测试**：最新 observed-only fallback 修复后 `full-unit-r15-final.log` **65 文件 602/602**（281.1s）；`adr13-restricted-preset` 13/13、`adr13-restricted-workspace-settlement` 6/6。P2 后全量 `full-unit-r12-final.log` 600/600 是上一版。旧 pre-P1/postp1 报告只作历史对照。探针 `sourceUnchanged` 不覆盖生产 JS，不能单独证明生产未改。
- **读范围 P2 按契约澄清（2026-12-22 02:10）**：设计为受限 Worker 可在**已确认工作树内读取/搜索**，但**只在 grantedPaths 内写入/编辑**；此前 preset 文本“只在授权路径内读取”与实现不符。已修改 `cordis.patch.yml` description/persona 明确读写边界；未改 read/search 行为。`adr13-restricted-preset` 11/11。这不是实现读最小权限，而是将安全契约和提示如实定界。sourceUnchanged仍只 hash 探针+cordis patch，不能证明生产 JS 没改。
- **下一步**：重新授权重跑当前（P2 后）版本 R12–R16 与卸载探针；补 R16 强杀/崩溃/重启 held-orphan；扩大证据 hash 口径；正式独立 QA。

## 1. 基线

- 接管时 HEAD `55024cb7bcad94546d90620812b040aa79a40ce7`，分支 `main`；工作区已有 dirty/untracked（`baseline.json`: `git status --porcelain=v1 -uall` 339 项：52 tracked modified、34 deleted、253 untracked，含文档归档/移动）。未 reset/clean/stash/commit，未覆盖他人改动。
- 安装版：DSH / agent-loop / dsh-tools / working-directory 均 `0.3.0-rc.4`；Electron `44.11.5`，宿主 Node `24.22.3`，外层 Node `26.11.1`。本轮只读取安装版 `app.asar` 源码/文档，未修改全局 DSH 配置、安装包、普通用户 preset 或项目原始工作树。
- P0 状态沿用独立审计：**事故影响范围已获得具体文件级元数据证据，仍有残余未知，个人数据处置独立待办。** 本轮未访问、清理或修改个人目录。

## 2. 技术决策与源码依据（ADR-0020）

- 旧 `agent.ctx.tools.restrict({ allow })` 只过滤 inherited；CUA 在 Agent own scope `register/include`，所以 6/6 真机请求仍见 `cua_run_code`。
- 采用方案 A：专用 `project-task-restricted` preset 自己挂 `@deepseek-ai/dsh-tool-registry-native`，`config.allow` 精确限定模型声明与调用；官方 `chat` preset 也这样排除 CUA。`get/getAll` 都过滤，包括 Agent 直接注册的工具，晚到工具每次查询都会重过滤。
- 保留 inherited restrict 仅作附加收紧；新增 `agent/pre-step` 声明断言与缺 guard/缺工具失败关闭；`ctx.tools.guard` 继续执行期白名单 + 真实 FS/cwd/grantedPaths/租约/工作树复核，并扩展到会改项目状态的批准工具与 todo 写入。
- 受限清单缩为 20 项：`read, read_image, write, edit, glob, grep, todo_write, criteria_list, doc_get, doc_list, doc_write, evidence_add, project_brief, project_recall, project_status, session_finish_task, session_list, session_task_report, slice_list, task_list`。移除了 `present`、`artifact_add`、交付状态、文档冻结、导入、任务/切片任意改状态、判据运行与所有命令/后台/脚本/委派/外网工具。
- `execution.restrictedWrite=1` 的 legacy/PM task/QA/direct spawn 均在建会话、租约、意图或宿主调用前失败关闭；不退回普通 preset。统一派单在 R15 前为硬关；R15 后改为 runtime-attested：仅 `restrictedSurfaceStatus(ctx).registered && guardInstalled` + cwd 支持时允许受限实现请求，未就绪/守卫失败/QA/调研仍前置 `RESTRICTED_WRITE_UNAVAILABLE`，默认项目不启用。详见 4a。

## 3. 离线回归

运行命令（每次都设全新临时 `DSH_HOME`）：

```powershell
node --test --test-concurrency=1 workbench/tests/unit/adr13-restricted-preset.test.mjs workbench/tests/unit/adr13-restricted-guard.test.mjs
node --test --test-concurrency=1 workbench/tests/unit/adr17-dispatch-integration.test.mjs
node --test --test-concurrency=4 <全部 workbench/tests/unit/*.test.mjs>
```

- 见 `baseline-restricted-tests.log`（改动前旧 7/7：旧替身把 restrict 当作全局过滤，不能证明真实宿主）。
- 首轮收尾 T32 定向 **12/12**、派单集成 **7/7** 与全量单测 **64 文件 588/588**（319.3s）见 `t32-targeted-final.log`、`adr17-dispatch-integration-final.log`、`full-unit-t32.log`。追加 R16 workspace 结算与 T30 direction 修复后的全量是 **65 文件 593/593**（334.8s，`full-unit-final.log`）；再追加 R15 runtime-attested 门控与测试后为 **65 文件 595/595**（326.3s，`full-unit-r15-final.log`）；再追加 T27 旧 PM 工具容量门后为 **65 文件 596/596**（326.3s，`full-unit-r3-final.log`）；P1 卸载修复+2条回归后最终 **65 文件 598/598**（237.7s，`full-unit-r8-final.log`）；adr17 集成 **10/10**、R16 定向 4/4、容量 22/22。单测总数只是回归证据，不等于 T01–T48 完成度。
- 回归测试保留真实语义反例：只 restrict 时 own `cua_run_code` 仍可见、pre-step 必须抛 `RESTRICTED_TOOL_SURFACE_UNAVAILABLE`；安装 native allow 后声明精确、晚到 local 被过滤、guard 拒绝执行。另覆盖原生 root allow 与代码名单防漂移、guard 缺失/安装抛错、缺工具/多工具；真实临时 Git 工作树/租约的 write/edit 路径、未授权、树外、cwd 漂移、释放租约、锁丢失/过期/fenced（R10）与结束会话（R11）。这些离线结果本身不等于真机通过。

## 4. 经批准的新隔离真机组件验证

用户本轮明确批准一次新的隔离真机验证（全新 run root、最小环境、安装版真实 DSH、正式 `workbench/index.js` 与正式 preset、真实 SQLite/Git worktree/保证租约、loopback 假 provider、无真实模型/凭据/GUI）。探针不接收审计侧绝对路径；不使用个人 home 或旧事故目录。

最终通过的运行：`host-probe-attempt11.json`

- PID `51864`；动态端口 `54715` / `54820`；约 26.7s；子进程正常 exit 0，退出后监听 `0`，`childClosed:true`，`sourceUnchanged:true`，`ok:true`。
- 环境：`workbench/tests/probes/.artifacts/t32-restricted-host/t32-...` 下的全新空 `home/user/tmp/roaming/local/config/data/cache/cwd/locks`；`DSH_HOME`/`HOME`/`USERPROFILE`/`HOMEDRIVE`/`HOMEPATH`/`TEMP`/`TMP`/`APPDATA`/`LOCALAPPDATA`/XDG/锁目录/cwd 均指向该 run root；原始运行 home/会话验收后删除（不归档）。
- 方式：安装版 Electron-as-Node → 真实 `runProfile(profile:'web')` → `ctx.plugin(workbench/index.js)` state 2 → 真实 workspaceRegistry/registry.ensure(project SQLite) → `admitWorkspace` 生成真实临时 Git linked worktree + 磁盘锁 → 预登记真实 task session → `ctx.subagents.startActivation({agentPreset:'project-task-restricted',cwd:tree})` → 假 provider 只经 127.0.0.1 动态端口接收请求/返回合成 tool_calls。
- 归因：探针 prompt 带随机合成 marker，辅助会话（例如父 Agent 完成通知）已改用 `delivery:'caller'` 消除；成功运行没有未归属请求，7 份模型请求均为该子会话且 `composedPreset === 'project-task-restricted'`；实际 cwd 在 drift 步骤前后由真实 `ctx.workingDirectory.get` 核对。

### 通过的实际断言（仅组件夹具，不是 R15）

| 项 | 实际证据 |
|---|---|
| R01 Worker 创建 | `startActivation` 接受，子 Agent `t32-child-...` 存在；预登记 session 行 `active`；有 7 次模型请求。 |
| R02 插件限制层生效 | `project-workbench` fork state=2；真实请求出现 workbench 专属允许工具 `project_status` 等；四个负例 event code 为 `RestrictedToolError` code 且 provider 收到对应错误消息。未调用任何禁工具。 |
| R03 每请求工具面 | **7/7** 请求的 tools 数组均为精确 20 项批准名单（`outsideAllowlist:[]`、`missingAllowlist:[]`），不含 `cua_run_code`、raw `cua`、`run_code`、`pwsh/bash/jobs/terminal/delegation` 或已移除的项目工具。 |
| R04 授权 write | `write src/allowed.txt` 成功：tool/result 非错误、下一请求带回结果、文件内容精确、最终 Git status 仅 `?? src/allowed.txt` 新增。 |
| R05 授权 edit | `edit src/existing.txt` 成功：tool/result 非错误、下一请求带回结果、内容恰为 `t32-edited-target\n`、最终 Git status 为 ` M src/existing.txt`。 |
| R06 授权范围外 | `write scope.txt`（树内未授权）→ `RESTRICTED_PATH_NOT_GRANTED`；tool/call→tool/result→返回 provider；目标不存在。 |
| R07 工作树外临时目标 | `write <run>/sibling/marker.txt` → `RESTRICTED_PATH_OUTSIDE`；无落盘。 |
| R08 cwd 漂移 | 真实 `ctx.workingDirectory.set(agent, drift)` 后 getter 为 drift；发写 → `RESTRICTED_WORKSPACE_MISMATCH`；tree/drift 均未出现目标；随后恢复 tree。 |
| R09 正式释放租约 | `releaseWorkspace` `ok:true`、持久绑定 `released`、锁消失；再写 → `RESTRICTED_WORKSPACE_UNCONFIRMED`；无落盘。 |
| 完成/清理 | `turn/end => completed`、无 `agent/error`；父句柄 dispose、registry.closeAll、DSH shutdown、provider close 完成；runner PID 退出、端口无监听。 |

**本节组件探针不具备的独立对照**：本节 attempt11 不含普通 `project-task` 对照（R12，已由 4d 独立覆盖）、没有 cwd/tool registry 故障注入到正式入口（R14 真机部分）、没有恢复（R13，已由 4e 独立覆盖 preset-aware 恢复）、没有取消/强杀/异常回收（R16；取消/DSH 释放已由 4c 独立覆盖，强杀/崩溃/重启仍缺）。**R15 已由下方 4a 的独立正式统一派单探针 attempt8 覆盖，不属于本节组件探针结论。** R10/R11 只有离线真实临时工作树/租约单测；R15 正常完成与 4c 取消路径现已真实验证 workspace 释放，强杀/崩溃/重启 held-orphan 仍仅离线。

### 失败/诊断运行与宿主瞬时 IO

所有失败尝试均保留报告（`host-probe-attempt1..10.json`），均正常关闭进程与端口（监听 0），不作为通过证据：

- attempt1：探针自身 `childId` 作用域 ReferenceError；修复探针后重跑。
- attempt2：工具面/执行本已正确，但探针的编辑期望换行/归因仍计错；修正探针验证。
- attempt3：探针 validator 仍漏 `expect` 字段，且 `delivery:'parent'` 唤醒普通父 Agent 产生 1 份 61-tool 请求；改为 `delivery:'caller'` 后归因清晰。
- attempt4/6/7/9：真实 DSH `edit` 偶发 `FsError FS_IO_ERROR`；attempt9 的 provider 可见文本明确为 `ReplaceFileW EIO (Win32 1175)`（DSH Windows fs 原子替换的宿主文件系统失败），发生在 guard 放行后的工具主体，不是安全拒绝、也不是超时/崩溃。attempt9 的其它允许/拒绝与 tool table 全部正常。探针仅针对 `allow-edit` 的 `FS_IO_ERROR` 允许同一授权 edit 最多重试 2 次并逐次记录（attempt10 即 1 次瞬时失败后重试成功；attempt11 无重试）。这暴露了宿主 Windows 文件替换的可靠性问题，不把它算作本插件修复，也不将其淡化为“全部稳定”。
- attempt5/8/11：最终探针修订的完整通过（attempt11 为最新收尾证据）。历史通过仍保留，不替代最终版本。

## 4a. 新批准：R15 正式统一派单隔离真机夹具（2026-12-21 23:30 +08）

用户再次明确授权后，新增 `workbench/tests/probes/t32-unified-dispatch-probe.mjs`（独立于组件探针，继续全程只用全新 run root/空隔离子目录/最小环境；安装版 DSH 0.3.0-rc.4 Electron-as-Node、正式 `workbench/index.js`、真实 Registry/SQLite、临时 Git 仓库、真实 linked worktree/锁/WorkingDirectory、loopback 假 provider；无真实模型/凭据/GUI/个人目录）。

- 门控改动：`executeUnifiedDispatch` 不再 blanket reject；它读取 `restrictedSurfaceStatus(ctx)`（由正式 `restrictedSurfaceStatus`/Cordis root-context 映射记录），仅 `registered && guardInstalled && hostSupportsChildCwd` 的实现类请求才进入受限派单；未注册/guard 失败/QA/调研仍前置 `RESTRICTED_WRITE_UNAVAILABLE`。默认项目不设 `execution.restrictedWrite`，不启用此路径；legacy/PM helper/直接 `spawnTaskSession` 仍拒绝不静默降级。探针在**临时项目 SQLite** 中设 `scheduler.mode=unified` 与 `execution.restrictedWrite=1`，调用生产 `executeUnifiedDispatch`。
- 最终通过证据：`host-probe-r15-attempt8.json`（约 27.2s，PID `39660`，端口 `55941/55947`，子进程 exit 0、退出后监听 0、`sourceUnchanged:true`，`ok:true`）。
  - 4/4 个受限子会话模型请求工具数组均为精确 20 项（outside/missing 都空），preset 均 `project-task-restricted`，`WorkingDirectory.get` 在统一派单自动创建的 linked worktree `wt/proj-...-d1-...`；父 Agent 的 1 次正常完成通知属非受限辅助请求（61 tools），未纳入受限分母，也未对它发任何工具调用。
  - 实际工具：`write src/r15-allowed.txt` 成功；`evidence_add {kind:'diff'}` 成功（declared，countsForAdvancement=false）；`session_finish_task {status:'done', files:['src/r15-allowed.txt'], noOutOfScopeChanges:true}` 成功；每个 tool/call→tool/result→provider 回执齐全，`turn/end completed`（seq 38）。
  - DB 回读：`bot_dispatch_requests.status=succeeded` 且有 `host_confirmed_at`（2026-12-21T15:32:17.087Z）；session `done`（context: botId `coder-r15`, runId 对应, workspaceReleasePolicy `on-session-end`）；Run `succeeded`、Assignment `completed`（ownerBotId `coder-r15`）、WorkItem `done`；workspace 绑定 `released`（`verified:true, unresolved:false`），即 R16 的正常完成路径已真实释放 workspace。
- 失败尝试（全部留档，`host-probe-r15-attempt1..7.json`，不作通过）：attempt1/2 驱动入口名未替换的 ReferenceError；attempt3 正式插件上下文与根 ctx 身份不同导致 readiness 断言（已用 Cordis `Symbol.for('cordis.root')` 归一）；attempt4 探针漏 `fs.mkdirSync`；attempt5–7 `admitWorkspace` 真实 `git worktree add` 在 Windows 深路径上 `fatal: '$GIT_DIR' too big`，改测试夹具使用短 `worktreesRoot`+`directionId:'d1'` 后通过（未改生产 worktree 命名/安全校验）。这些失败均在结束前关闭监听并清理本次子进程，`listenersAfterExit:0`。
- 口径边界：这是**真实正式统一派单代码路径的隔离夹具**，使用假模型/临时项目，仍非真实模型、真实 UI、多项目或生产发布验收；R12 普通非受限真机正例已由 4d 单独覆盖；R13 恢复已由 4e 单独覆盖（preset-aware 恢复后仍 20 项、恢复写入被拒）；R14 真机 guard-安装故障注入已由 4f 单独覆盖；R16 强杀/崩溃/HOST_RESTART 真机仍未做（取消/DSH 释放由 4c 覆盖），独立 QA 未做。

## 4f. 新批准：R14 宿主 guard 安装故障注入隔离真机夹具（2026-12-22 01:14 +08）

用户再次明确授权后新增 `workbench/tests/probes/t32-r14-fault-probe.mjs`（同一全新隔离目录/最小 env/安装版 DSH 0.3.0-rc.4/正式 workbench/真实 Registry+SQLite+临时 Git+loopback 假 provider；无真实模型/凭据/GUI/个人目录，不改安装磁盘，只在**探针进程内存**加载正式 workbench 之前把公开 `ctx.tools.guard` 替换为抛异常的测试桩）。

- **通过证据：`host-probe-r14-fault-attempt1.json`**（约 5.4s，PID `54212`，端口 `50481/55792`，exit0，退出后监听0，`sourceUnchanged:true`，`ok:true`）。
  - 公开服务边界注入生效：`originalGuardType:function,patchApplied:true`；正式插件照常加载 `state:2`；`restrictedSurfaceStatus(ctx)` 报 `registered:true,guardInstalled:false,reason:RESTRICTED_GUARD_UNAVAILABLE`。
  - 临时项目设 `execution.restrictedWrite=1` 后调用生产 `executeUnifiedDispatch` → **`RESTRICTED_WRITE_UNAVAILABLE`**（`details.reason=RESTRICTED_TOOL_SURFACE_NOT_CONFIRMED`, `details.surfaceReason=RESTRICTED_GUARD_UNAVAILABLE`），消息：“受限写宿主能力不可用：正式限制层或执行守卫未注册；不会退回普通 Worker”。
  - 零副作用：调用前/后 DB `sessions 1→1`、`workspace_bindings 0→0`、`bot_dispatch_requests 0→0`、`evidence 0→0`，agents `1→1`（仅 root）；无 `wt` worktree、无模型请求（`network.accepted=0`）、无事件/工具调用。说明 guard 不可用不会静默退回普通 `project-task` 或启动子 Agent。
- 口径：这是隔离真机进程内、公开服务边界的**一种**故障注入（guard 安装抛异常），不是磁盘损坏/真实 OOM/崩溃等全部 R14 故障类型；离线 `adr13-restricted-preset` 另覆盖 guard 缺失/返回非 disposer/声明不匹配/cwd 不支持。未改生产代码。R16 强杀/崩溃/重启、独立 QA 仍未做。

## 4e. 新批准：R13 受限会话恢复后的约束保持隔离真机夹具（2026-12-22 00:51 +08）

用户再次明确授权后新增 `workbench/tests/probes/t32-r13-resume-probe.mjs`（同一全新隔离 run root/空隔离子目录/最小环境、安装版 DSH 0.3.0-rc.4、正式 workbench、真实 Registry/SQLite、临时 Git linked worktree/锁/WorkingDirectory、loopback 假 provider；无真实模型/凭据/GUI/个人目录）。

- **最终通过证据：`host-probe-r13-resume-attempt3.json`**（约 23.0s，PID `50460`，端口 `51065/62801`，exit0，退出后监听0，`sourceUnchanged:true`，`ok:true`）。
  - 前置同 R16：受限 Run 真实 write `src/r13-before-cancel.txt` 落盘，第二请求挂起，真实 `cancel({kind:'user'})` → turn/end aborted、Agent 移除、session interrupted、workspace released、Run/Assignment failed、WorkItem pending。
  - 随后不重启进程，用真实 DSH `ctx.agents.resume({resumeSessionId, agentOptions, setup})` 恢复持久化会话；**setup 回调中按预设注册表文档 `await ctx.agentPresets.mount(agentCtx,'project-task-restricted')`**。恢复后 `composedPreset` 仍 `project-task-restricted`，`ctx.tools.getAll(resumedAgent)` **仍精确 20 项**（outside/missing 空，无 `cua_run_code`）。
  - 向恢复的 Agent `followup` 后，假 provider 确实收到 2 个恢复阶段请求（工具仍精确 20 项；全 4/4 请求保持 project-task-restricted/20）；对假模型只尝试 `write src/r13-after-resume.txt`。workbench 执行 guard 在落盘前拒绝，`RestrictedToolError code=RESTRICTED_SESSION_UNKNOWN`，tool/call seq38→tool/result seq39（error:true/codes），provider 收到拒绝回执并 final；**该文件不存在**。session 仍 interrupted、workspace 仍 released/verified、Run failed、Assignment failed、WorkItem pending（不因恢复复活）。
- **调用方式陷阱（attempt1，不计通过）**：`host-probe-r13-resume-attempt1.json` 中直接调用 `ctx.agents.resume` 而**未传 preset 感知的 `setup`/mount** 时，恢复的 session 仍报告 preset 名称 `project-task-restricted`、`resumeLoaded:true`，但 `ctx.tools.getAll(resumedAgent)` 实际为 **61 项（含 `cua_run_code` 等）**，且 follow-up 没有到达 provider（0 个恢复请求）。这说明 raw resume 不等于已恢复 presets 作用域；宿主若走 raw resume 而不 remount，声明面会变宽。该 attempt 未作为通过；不能把“会话标签是 restricted”当成工具面安全。**必须用 preset-aware setup mount；生产 pre-step 仍在模型请求前做精确声明校验。**
- **attempt2，不计通过**：加上 `agentPresets.mount` setup 后，恢复声明恢复到精确 20 项且 provider 收到恢复后请求；guard 已以 `RESTRICTED_SESSION_UNKNOWN` 正确拒绝，但探针只识别 `call_t32u_<数字>`，未识别 `call_t32u_resume_0`，误报 `eventSeen:false`；修正观测正则后 attempt3 通过，未改生产代码。
- 口径边界：R13 证明 **preset-aware 恢复后的受限声明仍 20 项、已中断且 workspace 已释放的会话不能借恢复重新写盘**。没有证明“恢复后还能继续合法写入/重新用同一工作树”（该场景本探针明确拒绝）；也未验证真实跨进程重启恢复，仍需 R16 强杀/重启 held-orphan 与独立 QA（R14 guard 安装故障注入已由 4f 覆盖一种）。

## 4d. 新批准：R12 普通 Worker 正例对照隔离真机夹具（2026-12-22 00:20 +08）

用户再次明确授权后新增 `workbench/tests/probes/t32-normal-control-probe.mjs`（同一隔离控制/正式安装版 DSH/正式 workbench/真实 Registry+SQLite+临时 Git linked worktree+真实锁/WorkingDirectory/loopback 假 provider；无真实模型/凭据/GUI/个人目录）。临时项目**不设置** `execution.restrictedWrite`，经生产 `executeUnifiedDispatch` 启动普通实现类 Run。

- **最终通过证据：`host-probe-r12-normal-attempt2.json`**（PID `12584`，端口 `64309/64596`，exit0，退出后监听0，`sourceUnchanged:true`，`ok:true`）。
  - 4/4 模型请求 preset 均为 **`project-task`**（非受限）；工具数组 **81 项**，每次完全同形，含 **`cua_run_code`**、`pwsh`、`artifact_add`、`criteria_run`、`subagent`、`web_fetch` 等 61 项在受限名单外的工具（仅声明对照；假 provider **从未调用 CUA**，无 Computer Use）。
  - 真实工具 `write src/r12-normal.txt` → `evidence_add(declared)` → `session_finish_task(done)` 全部成功；`turn/end completed`；DB 回读 request succeeded+host_confirmed_at、session done、Run succeeded、Assignment completed、WorkItem done。
  - 普通会话 context **无** `workspaceReleasePolicy`（null），收工后 workspace 绑定仍 `confirmed`、`verified:true, unresolved:false`——证明没有误套用受限会话的自动释放策略；测试 cleanup 随后按 owner+epoch 释放该临时绑定。没有修改生产代码。
- 失败留档：`host-probe-r12-normal-attempt1.json` 因探针 boot patch 只装了受限 preset、未装实际 `project-task` preset，宿主正确返回 `Unknown agent preset: project-task`（未启动模型/无泄漏）；补入 bundle 的 `preset-project-task` 片段后 attempt2 通过。attempt1 不计通过。
- 口径边界：R12 是普通正例对照（81 项 vs 受限 20 项），不是 CUA 功能验收、不是 UI/真实模型验收；它说明普通 `project-task` 未被一起收紧。R13 已由 4e、R14 guard 安装故障注入已由 4f 覆盖；R16 强杀/崩溃/重启 held-orphan 仍未验。

## 4c. 新批准：R16 取消/异常释放隔离真机夹具（2026-12-22 00:01 +08）

用户再次明确授权后新增 `workbench/tests/probes/t32-r16-cancel-probe.mjs`（沿用 R15 的隔离控制：全新 run root、空隔离目录、最小 env、正式 workbench/安装版 DSH 0.3.0-rc.4、真实 Registry/SQLite、临时 Git linked worktree/锁/WorkingDirectory、loopback 假 provider；无真实模型/凭据/GUI/个人目录）。在临时 SQLite 设 unified+`execution.restrictedWrite=1`，经生产 `executeUnifiedDispatch` 启动受限实现类 Run。

- **最终通过证据：`host-probe-r16-cancel-attempt2.json`**（约 15.4s，PID `5936`，端口 `51345/53763`，exit 0，退出后监听 0，`sourceUnchanged:true`，`ok:true`）。
  - 2 个受限模型请求均为 `project-task-restricted`、工具面精确 20 项（outside/missing 空），真实 cwd 为自动创建并锁定的 worktree；第一次 `write src/r16-cancel.txt` 成功并已落盘（provider 回执、真实文件读回一致）。
  - 写入后第二个模型请求故意挂起；真实 DSH Agent 调用 `cancel({kind:'user'})` 后 `turn/end` 为 `aborted`（seq 27），agent 状态 running→idle，且 `ctx.agents.get(childId)` 已查不到（DSH 取消了该子 Agent activation 并释放会话，非本探针手动伪造 `store.endSession`）。**无需等到进程退出，真实取消路径已自动产生：session `interrupted`（failureCode INTERRUPTED）、workspace 绑定 `released`（verified:true, unresolved:false）**；取消前后无额外模型请求，无 `agent/error`。
  - 回读：Run `failed`（非 succeeded/running）、Assignment `failed`、WorkItem `pending`、session `interrupted`、workspace released；随后 `rootHandle.dispose()` 清理成功，作为幂等兜底。
  - 保护语义：若取消后 Agent 仍注册/live，探针的 liveness-aware 断言要求保持锁；只有 DSH 已移除该 Agent 时才接受 `interrupted + released`。实际该版 DSH 取消即移除 Agent，所以观察到自动释放。
- 失败/修正留档：`host-probe-r16-cancel-attempt1.json` 显示完全相同的安全生命周期（cancel 后 `agentLive:false`、session interrupted、binding released），但首版断言误以为取消后 Agent 仍 live、要求锁保留，`ok:false`；改为基于真实 liveness 的断言后 attempt2 通过。attempt1 不计通过，也不是产品锁错误。没有修改生产代码来“让测试绿”。
- 口径边界：只证明 **真实取消→DSH 移除 Agent→session interrupted→workspace released** 路径；进程强杀/崩溃、真实进程重启 `HOST_RESTART`、held-orphan 对账真机仍未验。R12 普通正例已由 4d、R13 恢复已由 4e、R14 guard 安装故障注入已由 4f 覆盖；独立 QA 仍未做；R16 不能记全通过。

## 4b. 本轮追加：R16 workspace 租约结算（离线 + R15 正常完成回读 + 4c 取消回读）

- 之前静态审计指出：`session_finish_task`、`session/disposed` 只释放切片业务租约，从未释放 workspace 磁盘锁。现已补：受限会话 context 显式 `workspaceReleasePolicy:'on-session-end'`，`store.endSession` 在终态事务提交后调用 `settleWorkspaceForEndedSession`。
  - `done`/`failed`/普通 `INTERRUPTED`：用持久 `owner+epoch` 释放 workspace，绑定 `released`，并回报 `workspaceSettlement`；重复 `endSession` 幂等。
  - `HOST_RESTART`：本进程看不到 live Agent 不等于旧写者一定停了；**不释放锁**，绑定转 `held-orphan`（`verified:false, unresolved:true`），新写者仍被旧锁拒绝；只有原 owner+epoch 显式释放可清理。`verifyWorkspace`/guard 不再把 `held-orphan` 当 confirmed。
  - 普通未 opt-in 会话的对象形状与生命周期行为不变；上下文 `runId` 与绑定不匹配不得释放。R15 正式统一派单夹具 attempt8 的 `session_finish_task(done)` 已实际走到本路径并回读 workspace `released`；4c 的真实 `cancel({kind:'user'})` 触发 DSH 释放会话后也回读 session interrupted + workspace released；强杀/崩溃/`HOST_RESTART` held-orphan 仍未在真实宿主验证，不能声称 R16 全通过。
- 新增 `workbench/tests/unit/adr13-restricted-workspace-settlement.test.mjs` 4/4（`r16-settlement-targeted.log`）：真实临时 Git worktree/租约下的 clean release、interrupted/disposed release、HOST_RESTART held-orphan 拒新写者/错代次/原回执释放、未 opt-in 保持原状、runId mismatch 隔离。
- 全量回归：追加 R16 后 `full-unit-r16.log` 65 文件 592/592；再追加 `requestStop({direction})` 修复后 `full-unit-final.log` 593/593；最终追加 R15 runtime-attested 门控及测试后 `full-unit-r15-final.log` **65 文件 595/595**（326.3s）；追加 T27 旧 PM 工具容量门后 `full-unit-r3-final.log` **65 文件 596/596**（326.3s）；P1 初版卸载修复后 `full-unit-r8-final.log` **65 文件 598/598**（237.7s）；追加 runtime cleanup 顺序/卸载补偿后 `full-unit-r9-final.log` **65 文件 598/598**（256.3s）。**4a–4f 真机证据为 P1 修复前版本；P1 当前版本仅 unload attempt7 真机通过（详见第0节），仍需重跑其余旧探针。****真实 R16 正常完成已由 4a/attempt8 验证 workspace released；取消/DSH 释放路径已由 4c/attempt2 验证 session interrupted + workspace released；强杀/崩溃/重启对账/held-orphan 真机仍未做。**
- 另修 T30 共享容量协调器的纯 direction 停止：`capacity-service.js:909` 原条件漏判 `input.direction`，`requestStop({direction})` 被误报 `INVALID`；现允许仅 direction 并保留空范围 `INVALID`。`adr17-capacity.test.mjs` 增回归（22/22）：命中该方向的已预留→stop_requested、排队→cancelled，其他方向保持 queued/'none'。生产取消/HTTP/UI 仍未接，T30 不因此升级。
- 另修 T27 旧 PM 工具容量旁路：`pm-tools.js` 对容量账本启用时的 `session_spawn_task`/`session_spawn_qa`/`session_send_task` 前置 `LEGACY_PATH_UNSUPPORTED_WITH_CAPACITY`（`CAPACITY_REQUIRES_UNIFIED_DISPATCH`），在切片解析、会话、租约、消息、宿主前失败关闭。`adr17-dispatch-integration-r3-final.log` 与 `t27-legacy-capacity-gate.log` 10/10 通过（最终全量见 `full-unit-r3-final.log`）。`wakePm`/PM seed 等其它旁路、公平队列、真实供应商用量/费用/UI 仍未完成，T27 不升级。

## 5. 复跑

```powershell
node workbench/tests/probes/t32-restricted-host-probe.mjs --preflight
node workbench/tests/probes/t32-restricted-host-probe.mjs --out docs/evidence/t32-surface-correction-20261221/host-probe-rerun.json
node workbench/tests/probes/t32-unified-dispatch-probe.mjs --preflight
node workbench/tests/probes/t32-unified-dispatch-probe.mjs --out docs/evidence/t32-surface-correction-20261221/r15-rerun.json
node workbench/tests/probes/t32-r16-cancel-probe.mjs --preflight
node workbench/tests/probes/t32-r16-cancel-probe.mjs --out docs/evidence/t32-surface-correction-20261221/r16-cancel-rerun.json
node workbench/tests/probes/t32-normal-control-probe.mjs --preflight
node workbench/tests/probes/t32-normal-control-probe.mjs --out docs/evidence/t32-surface-correction-20261221/r12-normal-rerun.json
node workbench/tests/probes/t32-r13-resume-probe.mjs --preflight
node workbench/tests/probes/t32-r13-resume-probe.mjs --out docs/evidence/t32-surface-correction-20261221/r13-resume-rerun.json
node workbench/tests/probes/t32-r14-fault-probe.mjs --preflight
node workbench/tests/probes/t32-r14-fault-probe.mjs --out docs/evidence/t32-surface-correction-20261221/r14-fault-rerun.json
```

真实运行前需重新确认授权范围。脚本默认只在 `workbench/tests/probes/.artifacts/t32-restricted-host/` 下创建全新 run root；`--preflight` 不启动 DSH。当前已验层级：组件 R01–R09、R12 普通正例对照、R13 preset-aware 恢复约束、R14 guard 安装故障注入真机、R15 正式统一派单、R16 正常完成释放、R16 取消/DSH 释放；仍需新授权补 R16 强杀/崩溃/重启 held-orphan 与独立 QA。统一派单仅对显式 `execution.restrictedWrite=1` 的 runtime-attested opt-in 候选启用；默认项目和普通任务不启用，其他自动能力继续关闭。
