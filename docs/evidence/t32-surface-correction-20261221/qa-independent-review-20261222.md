# T32 独立只读审查记录（2026-12-22）

审查方式：独立 subagent `t32-qa-review` 仅静态读取工作区代码/文档/探针与证据，不写文件、不运行真实 DSH/CUA、不访问个人目录。**这是独立审查意见，不是完整验收签字，也不替代后续真机复验。**

> **后续更新（2026-12-22 01:52）**：下列 P1 除“卸载先 cancel + 退出前保留防线”外，在真实卸载探针中又发现 registry 先关闭/竞态导致 session 仍 active、workspace 仍 confirmed（attempt1–6）。已进一步把 runtime close 移到最后并增加卸载补偿对账；`host-probe-p1-unload-attempt7.json` 当前修复版真机通过（session interrupted PLUGIN_UNLOAD/workspace released/Run failed、无额外请求）。
>
> **后续更新（2026-12-22 02:04）**：P2 的**提前释放**已做离线加固：`settleWorkspaceForEndedSession` 只接受自停证明（`writerStopConfirmed/stopConfirmed`）、无 failureCode、`INTERRUPTED`（DSH disposed）、`PLUGIN_UNLOAD`；`HEARTBEAT_TIMEOUT`/`SUPERSEDED_UNREACHABLE`/`HOST_RESTART`/其它猜测码均转 `held-orphan` 保留锁。`session_finish_task` 显式传 `writerStopConfirmed:true`（含 failed 自报）。新增2条单元测试（adr13-restricted-workspace-settlement 6/6），全量 600/600。**未做真实进程强杀/心跳失联/并发 in-flight 写复验；自停时已 in-flight 的写仍是边界。**
>
> **后续更新（2026-12-22 02:10）**：**读范围 P2 按契约澄清处理**：受限 Worker 的读/搜索设计为**已确认工作树内可读**（用于理解上下文），`grantedPaths` 只约束 write/edit；已修改 `cordis.patch.yml` 的 preset description/persona，删去“只在授权路径内读取”的不实表述，明确“工作树内读取和搜索；仅授权路径内写入和编辑”。未改 read/search 行为。修 P2 与本次文本变更后，旧 postp1 五探针/卸载 attempt7 属此前版本，需当前版本重跑。

## 发现

1. **P1 — 插件卸载会让受限 Agent 失去保护（已在工作区修复，待真机重验）**
   - `workbench/host/tools/restricted-surface.js` 的 `dispose()` 原先直接移除 inherited restrict、执行 guard 与 pre-step 监听并清掉 masks，但不会停止存活受限 Agent。插件卸载/热重载后，仍活着的受限 Worker 可能恢复 inherited/own file 工具并可写授权外文件；`closed` 检查随 guard 被移除而失效。
   - 修复：`dispose()` 先置 `closed`，对 `ctx.agents.list()` 里仍存活的受限 Agent 调用 `agent.cancel({kind:'disposed'})`，在宿主确认其退出前保留 mask/guard/pre-step；若等待 5s（可注入 options.timeoutMs）仍未退出，则保留全部防线作为 tombstone 并返回 `RESTRICTED_AGENTS_STILL_LIVE_ON_UNLOAD`，不静默放开。
   - 离线回归：`adr13-restricted-preset.test.mjs` 新增两条（异步退出时防线保留到退出、超时仍保留），文件内共 11/11 通过。**尚未用真实宿主插件卸载/热重载复验**；P1 不能仅凭 fake-host 单测称真机通过。
2. **P2 — 读/搜索范围比 grantedPaths 宽**
   - `checkRestrictedFsPath` 的 `grantedPaths` 检查只对 `write`/`edit`（`MUTATING_FS_TOOLS`）执行；`read`/`read_image`/`glob`/`grep` 仅限制在 worktree 内，可读取树内但授权写路径之外的文件。`cordis.patch.yml` 的说明文字有“授权路径内读取”的表述，两者不一致。本轮未改变读语义；需产品/安全口径拍板并补反例与实现，不应宣称已满足严格读最小权限。
3. **P2 — 提前释放的证明边界**
   - `settleWorkspaceForEndedSession` 仅对 `HOST_RESTART`/`stopUnconfirmed` 转 `held-orphan`；HEARTBEAT_TIMEOUT、SUPERSEDED_UNREACHABLE 等外部判死与 `session_finish_task` 会走直接释放。guard 只在工具调用前检查，已经 in-flight 的写工具不受撤销影响；若旧写实际还在运行，存在释放时旧写未停的窗口。本轮未改；需区分“旧写已停的证明”并补并发/超时/替换路径的 held-orphan 或显式证明回归。
4. **证据口径**
   - 探针的 `sourceUnchanged` 只 hash 探针脚本与 `cordis.patch.yml`，不覆盖生产 JS；它只能辅助说明该探针文件未被改写，不能单独证明“生产代码未改”。本轮 P1 修复确实修改了生产 `restricted-surface.js`，之后旧真机证据属于修复前版本；应重跑相关真机或用更广 hash 并重新收集证据。
   - 报告曾残留“R12–R14 未验 / R14 仅离线”的旧句（与同节新证据矛盾），已在本轮同步修正。R15/R16 假 provider 与夹具边界原已披露，无额外越权绿灯。

## 下一步优先级

1. 对 P1 的 `dispose` 修复做真实宿主插件卸载/热重载探针（需新授权），检查存活受限 Agent 在卸载窗口无法执行写、超时分支不放开。
2. 明确 grantedPaths 是写域还是读写域；若读域也受限，补 read/glob/grep 约束与反例。
3. 对超时/supersede/self-finish 的释放条件补 held-orphan 与 in-flight 并发回归。
4. 修正/扩大证据 hash 口径，之后再做完整独立 QA 与 R16 强杀/重启真机。
