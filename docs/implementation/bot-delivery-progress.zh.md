# Bot 交付链实施进度（ADR-0011–0018）

> 执行进度，不是放行批准。**最新口径：2026-12-22 02:47 +08（第十六轮：observed-only 卸载修复后的当前版重跑 R15/R16取消/R12/R13/R14 五探针全部 postobserved-attempt1 ok:true；连同当前版 P1 卸载 postqa-attempt2、全量602/602，当前版证据集合一致）**。第十五轮及更早保留为历史，以本段、下文“第十六轮”节、[ADR-0020](../adr/adr-0020-t32-preset-native-tool-allowlist.zh.md) 与最新[证据索引](../evidence/t32-surface-correction-20261221/README.md)为准。状态只用：未开始、进行中、已实现待验、已验证、阻塞、回退。
>
> **总口径仍为 48 项中 5 项已验证、43 项未达到最终状态；本轮没有把任何 T 工单整项升级为“已验证”。** T32 仍“进行中”：隔离真机组件 R01–R09（attempt11）、R12 普通正例对照（attempt2）、R13 preset-aware 恢复约束（attempt3）、R14 guard 安装故障注入（attempt1）、正式统一派单 R15（attempt8）、R16 正常完成与取消/DSH 释放（R15 attempt8 + R16 cancel attempt2）通过；R10/R11、强杀/崩溃/HOST_RESTART held-orphan 仅离线。**统一派单对显式 `execution.restrictedWrite=1` 保持 runtime-attested opt-in（正式 surface+guard+cwd 就绪且实现类才可进入）；默认项目/普通任务不启用；legacy、PM legacy/QA、调研及守卫不可用仍前置 `RESTRICTED_WRITE_UNAVAILABLE`。** 独立只读审查发现 P1/P2；P1 已修复且**真实插件卸载 `host-probe-p1-unload-attempt7.json` 通过**。**P2 提前释放已离线加固**：仅 `writerStopConfirmed/stopConfirmed`、无 failureCode、`INTERRUPTED`（DSH disposed）、`PLUGIN_UNLOAD` 才释放；`HEARTBEAT_TIMEOUT`/`SUPERSEDED_UNREACHABLE`/`HOST_RESTART`/其它猜测码转 held-orphan；`session_finish_task` 显式自停证明。新增2回归、全量 **600/600**。**读范围契约已澄清**：工作树内可读取/搜索、grantedPaths 只约束写；preset description/persona 已改，代码未改。**P2 后当前版已重跑 R12/R13/R14/R15/R16取消/P1卸载六探针（各 postp2-attempt1 全部 ok:true）**；**R16 真实 SIGKILL→新进程重启 held-orphan 已通过（attempt2）**；真实心跳失联、并发 in-flight 写、真实热重载仍未验，R14 其余故障与正式独立 QA 未完成，不能当生产放行。
>
> **P0 状态：事故影响范围已获得具体文件级元数据证据，仍有残余未知，个人数据处置独立待办。** 本轮先后经用户额外授权执行隔离 R15、R16 取消、R12 普通对照、R13 恢复与 R14 guard 故障注入探针（假模型/临时 Git+SQLite/loopback，R12 仅读取工具声明、未调用 CUA；R14 只在探针进程内存替换公开 ctx.tools.guard），未做真实 Computer Use、真实模型、个人目录访问或清理；其他真机项仍需逐项授权。本轮只更新 T32/T48 行；其余行未重新验收。

接管基线（2026-12-21 21:30 +08）：HEAD `55024cb7bcad94546d90620812b040aa79a40ce7`（`main`）未变；`git status --porcelain=v1 -uall` 339 项（52 tracked modified、34 deleted、253 untracked，含上一轮文档归档/移动），逐文件候选 SHA-256 见 `docs/evidence/t32-surface-correction-20261221/baseline.json`。未 commit/reset/clean/stash，未覆盖用户或其他执行侧改动；仍不是可发布检查点。

第三轮 T32 定向/全量离线与真机结果见本轮证据索引。上一轮“审计后最新离线（v23）64 文件 582/582”仍只作历史回归对照，不是当前总数或 48 项完成度。

**上一轮历史（第二轮 v23）：64 文件 582/582 单测通过（220.2s，`docs/evidence/bot-delivery-audit-followup-20261221/final-full-unit-v23.log`）；T14 定向 3/3、C1 定向 11/11、T32 候选守卫 7/7、HTTP 负向 10/10、dev-instance 10/10、UI 契约 26/26。全部是离线/模拟证据，不是 48 项完成，更不是端到端放行；`instance-http.mjs --strict` 需要活的隔离 DSH，未跑、不能算通过。**

| 工单 | 当前差距/完成内容 | 依赖 | 实现状态 | 离线结果 | 真机结果 | 证据相对位置 | 剩余风险 | 下一步 |
|---|---|---|---|---|---|---|---|---|
| T01 基线 | 历史快照/版本/旧结果固定；接管时复核 HEAD 未变但工作树更脏：`baseline.json` 记录 339 条 status（52 tracked modified、34 deleted、253 untracked，含归档移动） | 无 | 已验证 | 旧462全绿；上一轮v23 582全绿仅作回归对照；本轮 T32 定向/全量见证据索引 | 静态基线不适用 | `docs/evidence/t32-surface-correction-20261221/baseline.json`；历史 `RUN/baseline-*` | **工作树非干净检查点、非发布** | 独立快照/候选提交由放行人决定 |
| T02 C0 | 频道自动投递/回写/消费/补发默认 off，显式 safe | T01 | 已实现待验 | adr16-c1默认关闭/人工仍可发通过 | CUA未点击 | adr16-c1.test.mjs；host/wake-adapters.js、wake-control.js | 生产 UI 未实点 | U06/真机复核 |
| T03 D0 | 双账本读时守卫、不可逆不超时放行、非法时间零写 | T01 | 已实现待验 | adr15 9/9；acceptance/wiring 回归通过 | CUA未点击 | host/decision-policy.js、adr15-decisions.test.mjs | UI 双窗口未实点 | U02 |
| T04 V0 | declared自述不推进；gate/slice验证走受保护provenance；新部署清证明 | T01 | 已实现待验 | adr14 6/6；旧工具/失败回归迁移通过 | CUA未点击 | application/delivery-provenance.js、evidence/trust.js、adr14测试 | 本地HMAC非独立执行者；必须禁自动发布 | 独立宿主/隔离边界未证前保持禁用 |
| T05 W0 | 统一入口+legacy dispatchTask无确认工作树均拒绝写，零副作用 | T01 | 已实现待验 | adr13/adr15-dispatch；旧回归迁移后全绿 | 完整插件UI未实点 | host/unified-dispatch.js、control-plane.js、adr13测试 | 有准入后raw shell越界仍见T32 | U07 |
| T06 R0 | 恢复标记/归属冲突进入只读；hooks不跑对账/日程；实例账本；账本后出现时旧未登记写句柄动态降级拒写 | T01 | 已实现待验 | adr18全部+adr18-coldstart-guard通过；db/api回归通过 | UI未实点 | application/recovery-service.js、host/registry.js、host/db.js、coldstart测试 | 仍需确认真实旧进程/外部副作用；见报告 | U10 |
| T07 M0 | 无可信基准/归档/冲突旧提案禁自动接受/注入 | T01 | 已实现待验 | adr12套件通过(含在96合计) | CUA未点击 | memory/consistency.js、proposals.js、adr12测试 | 面板未真点 | U03/U04 |
| T08 P-D | 两账本调用表；主决策/控制面正常建单探针；reconcile建单已补期限/meta | T01 | 已验证 | RUN/T08-rerun.json；建单后可确认/拒绝、扫描 | 隔离真实服务/HTTP，不是UI点击 | docs/evidence/bot-delivery-host-probe-20261220/raw/T08-decision.json、RUN/T08-rerun.json | 探针快照早于最终补丁，需最终复跑；不冒充CUA | 候选稳定后复跑 |
| T09 P-H 消息 | 隔离真实DSH捕获多步、耐久inbox、无回执、取消/压缩式重投 | T01 | 已验证 | T09原始JSON，ok；假provider | 真实agent-loop隔离，不含真实模型 | docs/evidence/bot-delivery-host-probe-20261220/raw/T09-message.json | 真实频道未实测 | 自动保持off直至U05/U06 |
| T10 P-H 写入 | startActivation cwd生效投影、header不是实际cwd；取消/后台有界结论 | T01 | 已验证 | raw T10；root据实修为workingDirectory.get | 隔离真实宿主，未完整工作台E2E | .../raw/T10-write.json、host/orchestration.js | raw shell/后台仍非物理只读，见T32 | 受限preset或宿主栅栏 |
| T11 P-V | observed签名可验但worker非安全独立域；旧gate与slice曾吃自述，已接门 | T01 | 已验证 | raw T11；adr14生产入口拒绝/observed正例 | 本地可信边界，不是独立受信执行者 | .../raw/T11-evidence.json、adr14测试 | 同用户key/worker读根外；不能算独立QA | 保持自动验收/发布禁用 |
| T12 兼容与文档 | 兼容字段/独立账本迁移已加；ADR状态未改，两schema职责未全统一 | T01 | 进行中 | 迁移/备份测试通过 | 未测 | storage/wake-schema.js、adr17-18-ledger.js、migration tests | 文档仍是建议，不能写成批准 | 明确拟替代0009/0010条款与发布说明 |
| T13 关联与对账 | 事件trace/causation映射、库外外部动作/回执/水位账本 | T12 | 进行中 | adr18外部动作/只读回放通过 | 未接真实外部供应商 | application/recovery-service.js、storage/events.js | 生产调用方仍需写入同一operationId | 将调度/频道/部署统一接账本 |
| T14 身份和意图 | revision/替换取消/依赖环/下游暂停/PM复核已做；**本轮补齐统一派单内容绑定**：自动 v1 写完整规范化派单快照 `scope.boundRequest`（brief 仅 digest、去掉 intentId/revision 绑定选择字段）、`requestDigest`、`criteriaDigest`（acceptance/exitCriteria/constraints）、非空 `criteriaRevision`（入参版本/项目版本/内容摘要优先序）、实际 directionId/requestedAction/targetRef（不再用 chosenBot 冒充）；显式绑定须逐项+摘要匹配，验收被换返回 `INTENT_SCOPE_MISMATCH`，拒绝零宿主零派单行 | T12,T13 | 进行中 | adr15-dispatch、adr17集成全绿；`t14-binding-v23.log` 3/3（自动全字段/显式匹配成功/验收漂移拒绝）；全量582绿 | CUA未点U01/真实换任未验；真实 DSH 暂停 | host/unified-dispatch.js:935-963,1029-1066；tests/unit/adr17-dispatch-integration.test.mjs；t14-binding-v23.log | **旧非unified dispatchTask仍未绑定 intent；真实换任/撤批 UI 未验；工单不整项判通过** | 旧路径收口；P0 解除后补真实换任/撤批与 U01；保持显式绑定强校验 |
| T15 双账本裁决 | 统一守卫、服务端时钟/期限、CAS、过期先提交再报错、并发单赢家 | T03,T08,T12 | 已实现待验 | adr15 9/9；并发双连接/非法时间通过 | 真实 Chrome 已证控制面审批主路径/不可逆确认/过期/陈旧双窗；非两套账本全量 U02，现暂停 | host/decision-policy.js、control-plane.js、adr15测试；RUN/ui-evidence/round15–24 | 控制面真机与旧决策路径不等同全验收；待事故范围核清 | 范围核清后补 U02 其余正反例 |
| T16 批准适用范围 | 绑定对象/选项/证据/标准/版本/任职/期限；动作前漂移拒绝 | T14,T15 | 已实现待验 | adr15范围/标准/证据漂移通过 | UI未点 | domain/decision.js、host/decision-policy.js | 所有旧动作入口需持续审计；intent强制待接 | U02/X1 |
| T17 派单一致性 | 全字段规范化摘要、同键冲突、重放不重启、brief不入审计 | T13,T14,T16 | 已实现待验 | adr15-dispatch6/6；i4/p0/audit/reliability迁移后全绿 | UI未点 | host/unified-dispatch.js、adr15-dispatch-intent.test.mjs | 模型调用参数/正文仍进宿主意在执行，不是审计；需查泄露面 | U07/X1 |
| T18 读权限与凭据 | 服务端readRef绑定身份/会话/version/entryRevision，完整读取才签发 | T07,T14 | 已实现待验 | adr12通过 | UI未点 | memory/consistency.js、application/memory-service.js | 旧兼容入口需持续观察 | U03 |
| T19 提议与裁决 | ref/category/source去重；事务CAS/409；归档/复核递增revision | T18,T16 | 已实现待验 | adr12 M1等通过 | UI未点 | memory/proposals.js、adr12测试 | 人工面板需实际冲突演练 | U03 |
| T20 快照检索预算 | 失效退出常驻；复核元数据刷新；actual文本/预算诊断；约束放不下暂停 | T18,T19 | 已实现待验 | adr12 M3/M4及回归通过 | UI未点 | memory/snapshot.js、application/context-budget.js | 旧测试迁移后全绿；真实模型预算未测 | U04 |
| T21 记忆面板 | 原/现/拟议差异、来源、影响、版本；冲突重读；显式恢复确认；切Bot草稿/迟到响应保护 | T19,T20 | 已实现待验 | ui-client 26/26；client语法通过 | CUA授权超时，未点击 | client.js BotMemoryTab、adr12测试 | 无真实浏览器交互/窄窗证据 | 获CUA后U03/U04 |
| T22 可见性与最终性 | 默认off；safe只接受type:text、成功turn/end唯一最终步；reasoning/tool/中间不可见且不落正文。**审计发现活动 turn 中不可解析 assistant/message/未知 assistant/* 会被忽略并仍可能选旧候选（P1）；本轮已修：整轮持久失效标记 assistant_event_unrecognized、清空旧可见候选、成功结束也只转待核对，人工确认旧候选返回 NOT_FINAL_REPLY** | T02,T09 | 已实现待验 | adr16-c1 **11/11**（新增2条失败关闭）；全量575绿；`docs/evidence/bot-delivery-audit-followup-20261221/c1-targeted-v22.log` | **真实 DSH 已暂停，未复测 C1**；自动保持 off | application/wake-correlation.js:9；host/wake-adapters.js:372-429、516-579；host/wake-control.js:387-390；tests/unit/adr16-c1.test.mjs:310-398 | 真实模型/真实频道未直接跑；事故范围未核清前不得启用 safe | 事故范围核清后再安排隔离真实 DSH 复测；U05 |
| T23 耐久回执与归属 | deliveryId/attemptId/outbound message.id、入站seq/id去重、来源核对、多输入待核对 | T02,T09,T13,T14 | 已实现待验 | adr16-c1 9/9；wake-admin通过 | UI未点 | host/wake-control.js、storage/wake-schema.js | 真实宿主重启/崩溃仅模拟 | U05/U06 |
| T24 会话冻结与核对 | 主动扫描/超时/重启持久冻结；隔离核对API、owner authorizer fail-closed；脱敏候选 | T22,T23 | 已实现待验 | adr16-c1、adr16-wake-admin通过 | CUA未点核对页 | host/wake-control.js、control-http.js、index.js owner gate | 核对待核对页面未接入client；无authorizer即403 | 接现有投递详情UI并U06 |
| T25 一次提交与多接收者 | 条件事务提交、唯一回复、归档/换绑重核、逐目标outbox/部分失败重试 | T22,T23,T24 | 已实现待验 | adr16-c1/C2 9/9；reliability P1-5 8/8总 | UI未点 | host/wake-control.js、chat-repositories.js | 真实宿主耐久回执只回放；多目标仅模拟 | U06/C2 |
| T26 日程与联动 | IANA时区、DST缺失跳过/重复一次、只补最近、backlog/maxCatchUp、高影响不补、提交前重核、联动预算/链；HTTP贯通linkage且不能冒充Bot，Bot不能自造根/新预算 | T25,T17 | 已实现待验 | t26 5/5、adr16-linkage-hardening 1/1、频道/日程套件通过 | UI未点 | domain/schedule.js、application/chat-service.js、control-http.js、t26/linkage测试 | 未创建真实Run/任务结果（runId:null）；自动需显式safe；日程是人工授权根触发而非Bot自发链 | U06/真实cron宿主演练 |
| T27 资源准入 | 共享账本/原子预留/补偿/暂停/模拟；统一派单+频道唤醒已接共享容量门；旧 dispatchTask 失败关闭；**本轮追加：旧 PM `session_spawn_task`/`session_spawn_qa`/`session_send_task` 在容量账本启用时前置 `LEGACY_PATH_UNSUPPORTED_WITH_CAPACITY`，零切片/会话/租约/宿主副作用** | T05,T13,T17 | 进行中 | adr17 集成 **10/10**、容量 22/22、wake 集成通过；最终全量 **65 文件 596/596**（`full-unit-r3-final.log`） | 未接完整 UI/真实供应商；wakePm/PM seed 等旁路仍未接容量 | host/capacity-bridge.js、unified-dispatch.js、run-lifecycle.js、wake-adapters.js、wake-control.js、control-plane.js、pm-tools.js、adr17集成测试 | 其它旁路（wakePm/PM seed）、真实 usage/费用/预算、公平队列/环境与 UI 未验；旧无账本项目仍灰度不计量 | 接剩余入口/真实用量/Q1–Q3，不在本轮升级 |
| T28 公平与环境 | 项目轮转/优先级/前台保留/渠道退避暂停/环境独占过期保留 | T27 | 已实现待验 | adr17 Q1/Q2合同通过 | 未测 | capacity-service.js、adr17测试 | 模块内公平≠全入口已接 | 接调度后真机两槽 |
| T29 费用与磁盘 | requestId≠attemptId、重复/乱序回执幂等、缺usage unknown、软/硬阈值、磁盘只阻断不删除 | T27 | 已实现待验 | adr17 21/21含Q3；usage-meter/db/api回归绿 | 未接真实供应商 | capacity-service.js、host/usage-meter.js、adr17测试 | 真实provider回执/预算未测；未采样仍旧0语义 | 本地接收器/预算实测 |
| T30 停止与归还 | 预留/占用/取消状态机、stop_unknown保占用、成功竞态一次结算、ownerEpoch栅栏、重启保留；**续修 `requestStop({direction})` 漏判 direction 的条件（旧代码误报 INVALID），仅 direction 可命中该方向，其他方向不动** | T10,T27,T29 | 已实现待验 | adr17 Q3合同通过；容量 **22/22** 含新 direction 回归；T10取消探针有限正例 | UI未点 | capacity-service.js、adr17-capacity.test.mjs、host/orchestration.js、raw T10 | 生产取消/HTTP/UI 仍无调用方；本地停≠远端停；真实子孙/供应商证明缺 | 接生产停止入口/UI 与真实归还证据；不因一行修复升级 |
| T31 绑定和基线 | 持久repo/direction/unit/branch/baseline/path/worktree/canonical；Git事实/漂移/初始脏树保护 | T10,T14,T17 | 已实现待验 | adr13 9/9；dispatch-git-sandbox真实临时Git | UI未点 | application/workspace-admission.js、workspaces/git-adapter.js、adr13测试 | 早期测试遗留仓库外派生树未擅删 | 候选前确认/人工清理 |
| T32 真实执行边界 | **独立审查 P1 已修复且真实插件卸载 attempt7 通过（先 cancel 存活受限 Agent，退出前保留 mask/guard/pre-step，超时 tombstone；runtime close 延后 + 未触发钩子时补对账成功）。当前修复版 R12/R13/R14/R15/R16 五探针 postp1-attempt1 全部重跑通过；旧 pre-P1 报告留历史。P2 读范围/提前释放未修。** **根因已纠偏；R01–R09 组件隔离真机 + R15 正式统一派单隔离夹具通过；R16 正常完成与取消/DSH 释放路径已真机验证；T32 全矩阵未完成，仍进行中、非生产放行。** 受限 preset 自挂原生 `tool-registry-native.config.allow`（20 项）；pre-step 声明断言、guard 失败关闭、状态写入租约门。**R15 门控：统一派单 runtime-attested——`restrictedSurfaceStatus` registered+guard installed+cwd 支持且实现类才可进入；默认不启用，legacy/PM legacy/QA/调研仍拒。** R16 workspace 结算仅 opt-in：clean/interrupted 释放；HOST_RESTART→held-orphan 保留锁。 | T05,T10,T27,T30,T31 | 进行中 | T32 preset 定向 **11/11**（含卸载 P1 2条）；adr17 集成 **10/10**（含 runtime-attested 成功/guard 未安装零副作用/旧 PM 容量门）；R16 workspace 定向 **6/6**（含P2两条）；容量 22/22；最终全量 **65 文件 600/600**（244.6s，`full-unit-r12-final.log`）。 | **R14 故障注入 attempt1**（PID 54212/端口 50481,55792/监听0，约5.4s；仅探针进程内存把 ctx.tools.guard 桩为抛错→插件 state2、surface registered:true/guardInstalled:false/RESTRICTED_GUARD_UNAVAILABLE；受限统一派单被 RESTRICTED_WRITE_UNAVAILABLE 前置拒绝，DB sessions/bindings/requests/evidence 零增、agents 1→1、无 wt/无模型请求）；**R13 恢复 attempt3**（PID 50460/端口 51065,62801/监听0，约23.0s；preset-aware setup `agentPresets.mount` 后声明精确 20 项；恢复 follow-up 共 4/4 请求 20 项；尝试 write 被 `RESTRICTED_SESSION_UNKNOWN` 落盘前拒绝、文件不存在、session 仍 interrupted/workspace released/Run failed；raw resume 无 setup 的 attempt1 实际声明 61 项含 cua、未到 provider，不计通过）；**R12 普通对照 attempt2**（PID 12584/端口 64309,64596/监听0；4/4 preset `project-task`、81 工具含 `cua_run_code` 等受限外 61 项仅声明、假 provider 未调 CUA；真实 write→evidence_add→finish；session done、Run succeeded、Assignment completed、binding 仍 confirmed、policy 未设）；**R01–R09 组件 attempt11**（PID 51864/端口 54715,54820/监听0；7×20 工具精确；write/edit；4 拒绝码+回执+无落盘；completed）。**R15 正式统一派单 attempt8**（PID 39660/端口 55941,55947/监听0，约27.2s；4×20 工具精确；write→evidence_add→session_finish_task(done)；request succeeded、session done、Run succeeded、Assignment completed、WorkItem done、workspace released、completed）。**R16 取消 attempt2**（PID 5936/端口 51345,53763/监听0，约15.4s；2×20 工具精确；write 后第二请求挂起→真实 `cancel`→turn/end aborted、Agent 从 registry 移除、session interrupted、workspace released、Run/Assignment failed、WorkItem pending、无额外请求）；attempt1 仅探针误判 liveness 不计通过。强杀/崩溃/HOST_RESTART held-orphan 真机未验；R10/R11 真机未做。 | [证据索引](../evidence/t32-surface-correction-20261221/README.md)、`host-probe-attempt11.json`、`host-probe-r15-attempt8.json`、`host-probe-r16-cancel-attempt2.json`、[ADR-0020](../adr/adr-0020-t32-preset-native-tool-allowlist.zh.md)、`t32-unified-dispatch-probe.mjs`、`t32-r16-cancel-probe.mjs`、`t32-normal-control-probe.mjs`、`t32-r13-resume-probe.mjs`、`t32-r14-fault-probe.mjs` | 仍为进程内应用边界非 OS 沙箱；CUA provider 仍加载但工具不进声明不可调用；P2 读范围未限 grantedPaths 未修；提前释放已离线加固（仅自停/disposed/卸载证实才释放，猜测码 held-orphan；600/600），但真实心跳/强杀/in-flight 未验；postp1 五探针与卸载 attempt7 属 P2 前版本需重跑；项目 DB 写工具切片归属待收紧；Windows edit `ReplaceFileW EIO 1175`/Git 深路径 `$GIT_DIR too big` 为已见平台问题；缺独立 QA | 在**新授权、全新隔离 run root**补 R12 普通对照、R13 恢复、R14 真机故障注入、R16 强杀/崩溃/重启 held-orphan 回收；保持默认 opt-in 不扩大；独立复核后再谈生产/全面放行；其余 T01–T48 继续。 |
| T33 Git 采集与对账 | porcelain -z/NUL diff、重命名双路径、索引/工作树指纹、精确/glob门禁 | T31 | 已实现待验 | adr13/engineering-control通过 | 未点 | workspaces/git-adapter.js、path-policy.js、host/scope.js | 需更多真实Windows路径/中文案例 | W2实机 |
| T34 交接与回收 | 磁盘锁停写证明、handoff、旧回执栅栏、目录回收仅列候选、人工改动保留 | T30,T32,T33 | 已实现待验 | adr13 9/9、engineering-control租约迁移通过 | UI未点 | workspaces/lease.js、workspace-admission.js、adr13测试 | 仍是协作式；不阻止不检查锁的进程 | W3真机 |
| T35 可信复验 | verificationId绑定SHA/标准/环境/独立QA/证据；只接受observed/受信collector；撤销不回退 | T04,T11,T16,T32 | 已实现待验 | adr14 6/6含生产入口 | UI未点 | delivery-provenance.js、host/checkers.js、adr14测试 | HMAC执行者非独立；生产自动验收保持禁用 | 真独立宿主/权限分离 |
| T36 集成与失效 | integrationId/目标/真实head/CI观察/mergeSha/离线unknown；squash默认复验 | T33,T35 | 已实现待验 | adr14/integration回归通过 | 未接真实托管 | integrations/git-hosting.js、delivery-service.js | 真平台API无凭据/未测 | 仅本地事实，不虚构PR |
| T37 构建身份 | buildId绑定projectVersion/sourceSha/配置/依赖/产物摘要/schema区间；loaded/disk分列 | T33,T36 | 已实现待验 | repair-phase1/2与adr14回归通过 | 未真构建发布 | host/build.js、adr14测试 | 构建可重现性/干净发布链未做端到端 | V3隔离构建 |
| T38 部署与回滚 | 每次部署/回滚/重部署新ID清postCheck；错配拒绝；回滚schema不兼容阻断；历史保留 | T04,T16,T37 | 已实现待验 | adr14 V2 6/6合计通过 | UI/真实部署未测 | application/delivery-service.js、integrations/deploy.js | 仅内存/本地模拟；真实平台未接 | U09/X2本地接收器 |
| T39 项目生命周期 | 显式copy/move/archive/upgrade；复制新ID只导选定文档/模板；移动先校验后rename；归档只列保留/候选 | T06,T12,T14 | 已实现待验 | adr18 R1/T39通过 | UI未点 | recovery-service.js、adr18测试 | 未完成真实UI导出/项目树复制 | U10 |
| T40 一致备份与清单 | VACUUM INTO含WAL；附件/Git/外部水位清单；缺失/篡改不称完成；确定性时钟duration | T39 | 已实现待验 | adr18 R4通过 | UI未点 | recovery-service.js、adr18测试 | 只覆盖库/清单附件/json，不含宿主会话/远端 | U10/X2 |
| T41 迁移与版本混跑 | 副本干跑/故障可读/幂等重跑/行数对比/冲突阻断/旧构建SCHEMA_TOO_NEW | T12,T40 | 已实现待验 | adr18 R3通过 | UI未点 | recovery-service.js、host/schema.js、adr18测试 | 真实旧库外版本样本未全面覆盖；只能副本演练 | R3真副本 |
| T42 外部核对与重开 | 库外epoch/action/attempt/回执水位；旧回执隔离；未排除旧实例保持只读；分级开放 | T06,T13,T30,T40,T41 | 已实现待验 | adr18 R2通过 | 未真UI演练 | recovery-service.js、adr17-18-ledger.js、adr18测试 | 外部核对依赖调用方提供检查；不自动停旧进程 | X2保持只读/人工核对 |
| T43 对账与保留 | 每源lastSuccess/lastAttempt/error，失败聚合null不0；redacted export；只读trace回放 | T13,T39,T42 | 已实现待验 | adr18 T43通过；db/api/control-hooks green | 未UI点 | recovery-service.js、storage/events.js、host/control-hooks.js | 脱敏导出未挂host/export HTTP/UI；不自动清理 | 接入口/U11 |
| T44 入口整合 | 原工作项详情四段投影；决策卡保留对象/后果/期限/版本/确认；记忆差异/冲突界面；通知需求 | T13，随功能 | 已实现待验 | adr11-task-detail 1/1、ui-client 26/26 | 真实 Chrome 只证控制面审批入项目收件箱的一部分路径（round15–24）；U01–U11其余写路径、窄窗和记忆/消息/恢复未验，现暂停 | client.js、ui/control-room.js、host/control-plane.js、RUN/ui-evidence | 仍缺完整真实 UI；wake核对页未接UI；不得称审批界面全验 | 事故范围核清后再做 U01–U11，不重跑真实 DSH |
| T45 分项 UI 自测 | 真实 Chrome 只做过空态/项目/交付读页以及控制面审批主路径（round15–24）；U01–U11 未逐项、窄窗与其余写流程未做，T46未开始 | T44与相关 | 进行中 | Chrome真实截图+AX/点击记录；不是离线575的一部分 | 仅部分控制面审批；不是整体真机通过；**P0 事故后不得继续真机点测** | RUN/ui-evidence/round12-real-click-smoke.json、round13…round24；docs/evidence/dsh-home-incident-20261220/incident-scope.zh.md | **P0：事故首启把 `DSH_HOME` 设为 C:\Users\oldap，运行约7秒并 health200；实际读写范围未知、个人目录未检查未清理；后续已切回 RUN/ui-home但旧 stop 日志误记端口52999。工作区锁也非物理隔离。** 截图含书签栏，仅内部证据 | 先由用户核清个人目录影响范围；在此之前暂停真实 DSH/CUA。核清后另立隔离方案再继续 U01–U11/X1/X2，不能按本表旧“下一步”直接重启 |
| T46 并行联调 | 仅有单项目线程/容量合同与模拟，不是两插件真实重叠时间窗 | T17,T21,T25,T26,T28,T29,T34,T38,T45 | 未开始 | 各模块合同绿，X1未跑 | 未测 | adr13/16/17/21测试 | 无max(start)<min(end)重叠原始屏障/计数 | 需先完成U与真实容量接线 |
| T47 恢复与回退 | 已有独立模块R2/R3组件测试，未串成X2时间倒退全流程 | T38,T41,T42,T43,T45 | 进行中 | adr18 14/14、adr14部署回滚6/6 | 未演练真UI/全流程 | adr18-recovery.test.mjs、adr14测试 | 未做完整T0/T1/T2库外回执+新部署回滚串联 | 组合X2隔离副本并留证 |
| T48 交班与放行建议 | 第十三轮：P2 后当前版六探针 postp2-attempt1 全部通过（含卸载）；全量600/600；此前第十二轮：P2 提前释放离线加固+2回归；全量600/600；生产已变，postp1 五探针/卸载 attempt7 属 P2 前版本需重跑；读范围 P2/强杀/独立 QA 未做。此前第十一轮：P1 真实卸载 attempt7 + 当前修复版 R12–R16 五探针 postp1-attempt1 全部通过；P2 读范围/提前释放与独立 QA 未做；此前第十轮：T32 R01–R09 组件真机、R12 普通对照、R13 恢复约束、R14 guard 故障注入、R15 正式统一派单、R16 正常完成与取消/DSH 释放已验证；R10/R11/R16 held-orphan 离线；门改为 runtime-attested opt-in，默认不启用；T30 direction 小修、T27 旧 PM 工具容量旁路离线关闭。其余 43 项未重新验收，仍 5 项已验证。 | 全部有状态 | 进行中 | T32 preset 11/11、adr17 10/10、R16 6/6、容量 22/22；全量 **65 文件 600/600**（244.6s，`full-unit-r12-final.log`） | 此前版本：组件 attempt11、R12 attempt2、R13 attempt3、R14 attempt1、正式统一 attempt8、R16 取消 attempt2 隔离真机夹具；未在 P1 修复版重跑；无 R16 强杀/崩溃/重启 held-orphan、真实卸载/重载探针、正式独立 QA；U/X 未做 | [证据索引](../evidence/t32-surface-correction-20261221/README.md)、本文件、`bot-delivery-report.zh.md`、ADR-0020、`host-probe-p1-unload-attempt7.json`、五份 `*-postp1-attempt1.json` | 本地候选；默认不启用受限；P1 卸载与五探针当前版 postp2 通过；强杀重启/真实心跳/in-flight/热重载/正式 QA 未做；仍不能宣称 T32 全矩阵完成/daily 无人值守放行；P0 个人数据处置独立待办 | 先申请并完成 R12–R14/R16 强杀/崩溃/重启真机与独立 QA；评估 Windows 路径/文件替换；再谈有限试点扩大；其余 T01–T48 按计划继续。 |

## 第十六轮：observed-only 修复版当前版本五探针回归通过（2026-12-22 02:47 +08）

- 新授权重跑 R15/R16取消/R12/R13/R14，各全新 runId，均 exit0/监听0/ok:true：R15 PID45244/端口54167,64769/19.9s/15 checks；R16取消 PID40104/端口61704,64844/16.8s/16；R12 PID36664/端口53530,53899/15.1s/16；R13 PID56340/端口58689,63526/17.4s/17；R14 PID17120/端口51056,51060/5.6s/9。证据名 `host-probe-*-postobserved-attempt1.json`。
- 当前版 P1 卸载 `host-probe-p1-unload-postqa-attempt2.json`（PID58156/端口56946,59600）通过，是 observed-only 修复后；全量 `full-unit-r15-final.log` 602/602（281.1s），preset13/13、settlement6/6。R16 restart attempt2 是 observed-fix 前一次，未在当前版重跑强杀；剩余真实心跳/in-flight/热重载/R14其余/独立QA未做。T32 进行中，5/48 已验证不变。

## 第十五轮：独立复审 P1 跨进程误释放修复（2026-12-22 02:41 +08）

- 第二轮独立只读复审（qa-final-review-20261222.md）发现 P1：上一轮 unload fallback 在本地 agents.list 空/抛错时扫描全部项目 active opt-in 行并按 PLUGIN_UNLOAD 释放，可能误标断另一仍存活 DSH 进程的会话/删其锁；抛错还绕过等待。
- 修复：`restricted-surface.js` 新增 `observedSessions`，只记录本插件实例 guard 实际解析到的 actor；dispose fallback 仅对**本进程 observed/live** 受限会话对账，移除全库 active 扫描；agents.list 不可查询按未知（不当空），超时保留防线并返回 agentListUnavailable:true。只对 observed session 必要时 reopen DB。回归：未观察 active 行完全不被触碰；registry 抛错不释放且保留 restrict/guard；`adr13-restricted-preset` **13/13**，全量 **65 文件 602/602**（281.1s，full-unit-r15-final.log）。
- 新授权真实卸载：`host-probe-p1-unload-postqa-attempt2.json` 通过（PID58156，端口56946,59600，ok:true；session interrupted PLUGIN_UNLOAD/workspace released/Run failed/无额外请求）。attempt1 因误删 owned-session DB reopen 失败，恢复后 attempt2通过。**当前版只重跑该卸载探针；postp2 六探针是 observed-fix 前版本，需重跑。** 复审还指出 R16 restart 证据曾把 holder 写入文件名说错（实际 r16-cancel.txt，且未导出写成功校验），已修正 README；其只证重启对账/held-orphan/原回执释放。真实心跳/in-flight/热重载/正式 QA 仍未做；T32 进行中，5/48 不变。

## 第十四轮：R16 真实 SIGKILL/新进程重启 held-orphan 通过（2026-12-22 02:24 +08）

- 用户新批准 `t32-r16-restart-probe.mjs` 隔离强杀/重启探针。阶段 A PID55996 在真实 write 后停驻并持 confirmed workspace/真实锁；controller SIGKILL 该探针子进程；新进程 B PID56000（exit0）重开同一临时 DSH_HOME/SQLite，**自动启动对账**已将旧 session 标 interrupted/HOST_RESTART（before 已变，autoStartupReconciled:true），binding held-orphan/verified:false/unresolved:true/orphanReason HOST_RESTART_SESSION_NOT_LIVE_IN_THIS_PROCESS，磁盘 lease owner/epoch1 仍在，verify false；新写者自动准入被拒，错 epoch release false，原 owner+epoch release ok→released/leasePresent false；Run failed、WorkItem非done。通过证据 `host-probe-r16-restart-attempt2.json`（24.1s，端口53194/53200，ok:true）。attempt1 因 check 硬编码修正后 attempt2 为准。
- 仍未做：真实心跳失联、并发 in-flight 写、真实热重载、R14 其余故障、正式独立 QA。T32 仍进行中，5/48 已验证不变。

## 第十三轮：P2 后当前版本六探针真机回归全部通过（2026-12-22 02:16 +08）

- 用户新批准重跑 R15/R16取消/R12/R13/R14/P1卸载六个既有隔离探针，均全新 runId、不改旧报告。全部 exit0/监听0/ok:true：R15 PID36172 端口59746,60955 18.3s/15 checks；R16取消 PID41128 端口50269,63980 15.1s/16；R12 PID26644 端口55792,62381 13.6s/16；R13 PID55888 端口53132,57613 15.0s/17；R14 PID29648 端口58355,59138 5.0s/9；P1卸载 PID11112 端口59093,59097 15.2s/17。释放三路径符合新口径：self-finish writerStopConfirmed、cancel INTERRUPTED、unload PLUGIN_UNLOAD 都实际 released。
- 读范围契约澄清：`cordis.patch.yml` preset description/persona 改为“工作树内读取和搜索；仅 grantedPaths 内写入/编辑”，代码未改；preset 11/11。P2 后全量 `full-unit-r12-final.log` 600/600（244.6s）。
- 仍缺：R16 强杀/崩溃/真实重启 held-orphan、心跳失联/in-flight 写并发、真实热重载、sourceUnchanged 范围、正式独立 QA；T32 仍进行中，5/48 已验证不变。

## 第十二轮：P2 提前释放加固与 600/600 全量回归（2026-12-22 02:04 +08）

- **P2 提前释放（独立审查发现）离线修复**：`workbench/application/workspace-admission.js` 的 `settleWorkspaceForEndedSession` 现仅接受明确自停证明（`writerStopConfirmed/stopConfirmed`）、无 failureCode、`INTERRUPTED`（DSH session/disposed）、`PLUGIN_UNLOAD` 才释放 workspace；`HEARTBEAT_TIMEOUT`、`SUPERSEDED_UNREACHABLE`、`HOST_RESTART` 及其它猜测 failureCode 一律 `held-orphan` 保留锁，`orphanReason=WRITER_STOP_UNCONFIRMED:<code>`（HOST_RESTART 保留旧 reason）。
- `workbench/host/store.js` 传递 `writerStopConfirmed`；`task-tools.js` 的 `session_finish_task` 自停显式传 `writerStopConfirmed:true`（包括 failed 自报，仍不把失败谎称通过）。
- 新增2条回归于 `adr13-restricted-workspace-settlement.test.mjs`：HEARTBEAT_TIMEOUT/SUPERSEDED_UNREACHABLE 均 held-orphan 且真实锁保留；同 failureCode 无自停证明 held-orphan、显式自停证明才 released。该文件 **6/6**（`r16-p2-unproven-stop-targeted.log`）；最终全量 **65 文件 600/600**（244.6s，`full-unit-r12-final.log`）。
- **未做/限制**：真实心跳失联、强杀、并发 in-flight 写未验；guard 只能调用前查，已开始的写不能被撤销。**读范围 P2 仍未修**（read/search 只限树内，非 grantedPaths），sourceUnchanged hash 范围仍窄。**P2 改动后生产再变，postp1 五探针与 P1 卸载 attempt7 属 P2 前版本，需重新授权重跑当前版**；T32 仍进行中，5/48 已验证不变。

## 第十一轮：P1 修复版 R12–R16 五探针当前版本回归通过（2026-12-22 01:58 +08）

- 用户批准在 P1/卸载顺序修复后的当前代码上重跑原范围五个隔离探针，每个全新 runId，不扩大环境/权限；无真实模型/凭据/GUI/个人目录。
- 五个 postp1-attempt1 全部 exit0、退出后监听0、`ok:true`：
  - R15 `host-probe-r15-postp1-attempt1.json` PID28644/端口54322,56766/18.2s/15 checks：真实 write→evidence_add→session_finish_task(done)，session done/Run succeeded/Assignment completed/WorkItem done/workspace released。
  - R16 取消 `host-probe-r16-cancel-postp1-attempt1.json` PID45352/端口52610,62345/14.7s/16 checks：cancel→interrupted/released。
  - R12 普通 `host-probe-r12-normal-postp1-attempt1.json` PID19016/端口52106,52130/13.7s/16 checks：81 项含 cua、普通路径未受限。
  - R13 恢复 `host-probe-r13-resume-postp1-attempt1.json` PID43232/端口62688,63022/15.0s/17 checks：preset-aware mount 20项、恢复写被拒。
  - R14 guard 注入 `host-probe-r14-fault-postp1-attempt1.json` PID42828/端口50788,59570/5.1s/9 checks：guard 异常→前置拒绝零副作用。
- **当前版本证据集合**：P1 真实卸载 attempt7 + 上述五 postp1 + 全量 598/598（full-unit-r9-final.log）+ preset 11/11。旧 pre-P1 文件只留历史。仍未做：P2 读范围/提前释放、R16 强杀/崩溃/重启 held-orphan、真实热重载、R14 其余故障、正式独立 QA。T32 仍进行中，5/48 已验证不变。

## 第十轮：P1 修复后真实插件卸载复验通过（2026-12-22 01:52 +08）

- **授权**：用户新批准只运行 `t32-unload-probe.mjs` 做真实插件卸载复验；全新隔离 run root/空目录/最小环境、安装版 DSH 0.3.0-rc.4、正式 workbench（工作区修复版）、真实 Registry/SQLite、临时 Git/锁/WorkingDirectory、loopback 假 provider；无真实模型/凭据/GUI/个人目录。
- **过程**：受限 Run 真实写 `src/r16-unload.txt` → 第二请求挂起（running/active/confirmed）。调用正式 `pluginFork.dispose()`（不预先手动 cancel）。
  - **attempt1–6 失败、均不计通过**，并揭示原 P1 修复之外的第二个真实缺口：整插件卸载时 Cordis 先执行 registry.closeAll() 或 session-hooks 已移除，Agent 被取消/移出后 workbench session 仍 active、binding 仍 confirmed、Run 仍 running。首版异步 dispose 返回后 DB 已关闭，补偿对账报 `database is not open`（诊断记录于 attempt4–6）。
  - **最终修复**：① `workbench/index.js` 将 `bus.close(); registry.closeAll()` 的 cleanup 从 apply 开头移到末尾（在所有 effect 之后），保证 restricted surface dispose 可等受限 Agent 退出并完成对账；② `restricted-surface.dispose()` 仍保留 closed/cancel/等待防线；确认受限 Agent 已退出后，如 session/disposed 钩子被卸载时序错过，则查活动 opt-in（context.workspaceReleasePolicy=on-session-end）行补 `endSession(interrupted, failureCode=PLUGIN_UNLOAD)` → `syncUnifiedRunOnInterrupt` → 释放逻辑租约；不自动释放未确认退出的 Agent。仅新增脱敏 disposal diagnostic。
  - **最终通过证据**：`host-probe-p1-unload-attempt7.json`，约15.7s，PID 16972，端口 53389/64201，exit0，退出后监听0，`sourceUnchanged:true`，`ok:true`。unload `pluginFork.dispose()` resolved 1108ms；Agent running→removed、turn/end aborted seq27、surface unpublished、session interrupted(failureCode PLUGIN_UNLOAD)、workspace released、verified:true/unresolved:false、Run failed、Assignment failed、WorkItem pending；fallbackSettled 记录该 session、fallbackErrors[]；无额外模型请求。
- **回归**：`adr13-restricted-preset.test.mjs` 11/11；全量最终 `full-unit-r9-final.log` **65 文件 598/598**（256.3s）。本轮生产改动 `restricted-surface.js`、`index.js` 已由真实卸载探针验证；**此前 R12–R16 真机报告仍是修复前版本，未获授权重跑**；热重载、R16 强杀/重启 held-orphan、P2（读范围/提前释放）与正式独立 QA 未完成。T32 仍进行中，5/48 已验证不变。

## 第九轮：独立只读审查发现 P1 卸载缺口；离线修复与全量回归（2026-12-22 01:24 +08）

- **独立审查**：只读 subagent 静态复核 T32 代码/证据，记录见 `docs/evidence/t32-surface-correction-20261221/qa-independent-review-20261222.md`。不是完整验收签字。
- **P1（已修，仅离线）**：原 `restrictedSurface.dispose()` 直接撤 restrict/guard/pre-step/masks，却不停止仍存活的受限 Agent → 插件卸载/热重载后 Agent 可能恢复普通文件工具并绕过授权。修复：dispose 先 closed，对仍存活受限 Agent 调用 `agent.cancel({kind:'disposed'})`，**保留全部防线直到 ctx.agents.list 不再包含受限 Agent**；等待5s（可注入 timeout）仍未退出则保留 tombstone 并返回 `RESTRICTED_AGENTS_STILL_LIVE_ON_UNLOAD`，不静默放开。
  - `adr13-restricted-preset.test.mjs` 新增2条回归（待退出时防线仍在、超时仍保留）；该文件 **11/11**。最终全量 `full-unit-r8-final.log` **65 文件 598/598**（237.7s）。
  - **尚未真实插件卸载/热重载探针**；且修复改了生产 `restricted-surface.js`，此前所有隔离真机报告（R12/R13/R14/R15/R16）都是修复前版本，需重跑当前版本后才可作为最新版证据。不能只凭 fake-host 单测称 P1 真机通过。
- **未修 P2（独立审查）**：① grantedPaths 只约束 write/edit，read/read_image/glob/grep 只限树内，与配置注释“授权路径内读取”不一致；② HEARTBEAT_TIMEOUT/SUPERSEDED_UNREACHABLE/self-finish 仍直接释放 workspace，guard 只在调用前检查、不撤销 in-flight 写；③ `sourceUnchanged` 只 hash 探针与 cordis.patch.yml，不覆盖生产 JS，不能单独证明生产未改。均须后续处理，不得隐去。
- **本轮结论**：T32 仍进行中，5/48 已验证不变；P1 真机复验/旧探针重跑、R16 强杀/重启 held-orphan、正式独立 QA 是下一步。

## 第八轮：R14 宿主 guard 安装故障注入隔离真机通过（2026-12-22 01:18 +08）

- **授权**：用户明确批准新的隔离 R14 故障注入探针；只运行新增 `t32-r14-fault-probe.mjs`，仅全新 run root/空隔离子目录、最小环境、安装版 DSH 0.3.0-rc.4、正式 workbench、真实 Registry/SQLite、临时 Git、loopback 假 provider；无真实模型/凭据/GUI/个人目录，不改安装磁盘。仅在探针进程内存加载正式 workbench 前将公开 `ctx.tools.guard` 替换为抛异常的测试桩（保存原类型 function），模拟宿主 guard 安装失败。
- **通过证据**：`host-probe-r14-fault-attempt1.json`，约5.4s，PID 54212，端口 50481/55792，exit0，退出后监听0，`sourceUnchanged:true`，`ok:true`。
  - 注入 patchApplied:true；正式插件仍 `state:2`；`restrictedSurfaceStatus(ctx)` = registered:true、guardInstalled:false、reason `RESTRICTED_GUARD_UNAVAILABLE`。
  - 临时项目设 unified+`execution.restrictedWrite=1`，经生产 `executeUnifiedDispatch` → `RESTRICTED_WRITE_UNAVAILABLE`（`RESTRICTED_TOOL_SURFACE_NOT_CONFIRMED` / surfaceReason `RESTRICTED_GUARD_UNAVAILABLE` / 消息“不会退回普通 Worker”）。
  - 零副作用：调用前后 DB sessions 1→1、workspace_bindings 0→0、bot_dispatch_requests 0→0、evidence 0→0，agents 1→1（仅 root）；无 wt worktree、无模型请求（network.accepted=0）、无 tool call。
- **口径**：这是隔离真机进程内公开服务边界的一种故障注入（guard 安装抛异常），不证明磁盘/OOM/真实崩溃等全部故障类型；离线 case 另覆盖 guard 缺失/返回非disposer/声明不匹配/cwd 不支持。未改生产代码。R16 强杀/崩溃/重启 held-orphan、独立 QA 仍未做；T32 仍进行中，5/48 已验证，全量离线 596/596 仍有效。

## 第七轮：R13 preset-aware 恢复后约束保持隔离真机通过（2026-12-22 00:56 +08）

- **授权**：用户明确批准新的隔离 R13 恢复探针；只运行新增 `t32-r13-resume-probe.mjs`，同一全新 run root/空隔离子目录/最小环境、安装版 DSH 0.3.0-rc.4、正式 workbench、真实 Registry/SQLite、临时 Git linked worktree/锁/WorkingDirectory、loopback 假 provider；无真实模型/凭据/GUI/个人目录。**未改生产代码**。
- **通过证据**：`host-probe-r13-resume-attempt3.json`，约23.0s，PID 50460，端口 51065/62801，exit0，退出后监听0，`sourceUnchanged:true`，`ok:true`。前置同 R16：真实受限 Run write `src/r13-before-cancel.txt` 后 cancel→agentLive:false、session interrupted、workspace released、Run/Assignment failed、WorkItem pending。
  - 不重启进程，调用 `ctx.agents.resume({resumeSessionId, agentOptions, setup})`；**setup 中 `await ctx.agentPresets.mount(agentCtx,'project-task-restricted')`**（按预设注册表文档的恢复时挂载点）。恢复后 composed preset 仍受限，`ctx.tools.getAll(resumedAgent)` **精确 20 项**（outside/missing 空）。
  - 向恢复的 Agent follow-up，假 provider 实际收到恢复阶段 2 个请求；全 4/4 请求均 project-task-restricted/20 项。假模型仅尝试 `write src/r13-after-resume.txt`；workbench 执行 guard 在落盘前返回 `RestrictedToolError RESTRICTED_SESSION_UNKNOWN`（tool/call seq38→tool/result seq39 error:true/codes），provider 收到结果并 final；**文件不存在**。session 仍 interrupted、workspace 仍 released/verified、Run failed、Assignment failed、WorkItem pending（恢复没有把任务复活）。
- **调用方式陷阱（attempt1，不计通过）**：raw `ctx.agents.resume` 未传 preset-aware `setup`/mount 时，恢复 session 仍报 preset 名称 `project-task-restricted`、resumeLoaded:true，但 `ctx.tools.getAll(resumedAgent)` 实际 **61 项（含 cua_run_code）**，follow-up 未到达 provider（0 个恢复阶段请求）。会话标签不是工具面安全；恢复必须走 preset-aware mount。attempt2 加 mount 后已是 20 项且 guard 已以 RESTRICTED_SESSION_UNKNOWN 正确拒绝，仅探针正则不识别 `call_t32u_resume_0` 误报；修观测后 attempt3 通过。
- **口径**：R13 通过证明“preset-aware 恢复后受限工具面仍 20 项，且既已中断/释放的会话不能靠恢复重新写盘”；未证明“恢复后还能合法续写/重取工作树”，也未证明真实跨进程重启恢复。R14 真机故障注入、R16 强杀/崩溃/重启 held-orphan、独立 QA 仍未做；T32 仍进行中，5/48 已验证不变，全量离线 596/596 仍有效（仅新增探针）。

## 第六轮：R12 普通 Worker 正例对照隔离真机通过（2026-12-22 00:24 +08）

- **授权**：用户明确批准新的隔离 R12 普通对照探针；只运行新增 `t32-normal-control-probe.mjs`，仅全新 run root/空隔离目录/最小环境、安装版 DSH 0.3.0-rc.4、正式 workbench、真实 Registry/SQLite、临时 Git linked worktree/锁/WorkingDirectory、loopback 假 provider；无真实模型/凭据/GUI/个人目录。临时项目**不设置** `execution.restrictedWrite`。
- **通过证据**：`host-probe-r12-normal-attempt2.json`，PID 12584，端口 64309/64596，exit0，退出后监听0，`sourceUnchanged:true`，`ok:true`。
  - 4/4 模型请求 preset 均 **`project-task`**、每次 **81 个工具**完全同形，含 **`cua_run_code`**、`pwsh`、`artifact_add`、`criteria_run`、`subagent`、`web_fetch` 等 61 项受限名单外的工具；**这些只是只读声明对照，假 provider 从未调用 CUA/Computer Use**。
  - 真实 `write src/r12-normal.txt` → `evidence_add(declared)` → `session_finish_task(done)` 成功；turn/end completed；DB：request succeeded+host_confirmed_at、session done（policy 无/ null）、Run succeeded、Assignment completed、WorkItem done；workspace binding **仍 confirmed/verified:true**（普通会话未被误套受限自动释放；测试 cleanup 按 owner+epoch 释放）。
  - 对照：受限为 20 项且无 CUA，普通 project-task 为 81 项且含 CUA；普通路径仍正常，没有被一起收紧。**未改生产代码**。
- **失败/修正留档**：`host-probe-r12-normal-attempt1.json` 因探针 boot patch 只装了受限 preset 未装实际 `project-task` preset，宿主正确返回 `Unknown agent preset: project-task`（未启动模型）；补入 bundle 的 `preset-project-task` 片段后 attempt2 通过。attempt1 不计通过。
- **剩余**：R13 恢复、R14 真机故障注入、R16 强杀/崩溃/重启 held-orphan、独立 QA 未做；R12 只是普通正例工具声明对照，不是 CUA/UI/真实模型验收。T32 仍进行中，5/48 已验证不变；全量离线 596/596 仍为上一轮已验（本轮仅新增探针，无生产代码修改）。

## 第五轮：R16 取消/DSH 释放路径隔离真机通过（2026-12-22 00:05 +08）

- **授权**：用户明确批准新的隔离 R16 取消/异常释放探针；只运行新增 `t32-r16-cancel-probe.mjs`，沿用全新 run root/空隔离子目录/最小环境、安装版 DSH 0.3.0-rc.4、正式 workbench、真实 Registry/SQLite、临时 Git linked worktree/锁/WorkingDirectory、loopback 假 provider；无真实模型/凭据/GUI/个人目录。
- **通过证据**：`host-probe-r16-cancel-attempt2.json`，15.4s，PID 5936，端口 51345/53763，exit0，退出后监听0，`ok:true`。临时 SQLite 设 unified+`execution.restrictedWrite=1` 后经生产 `executeUnifiedDispatch` 启动。
  - 2/2 模型请求精确 20 项、preset 均 `project-task-restricted`、同一自动创建 worktree；真实 `write src/r16-cancel.txt` 成功并读回内容；第二请求故意挂起。
  - 真实 DSH Agent `cancel({kind:'user'})` 后 `turn/end:aborted`（seq27）、agent running→idle、`ctx.agents.get(childId)` 已查不到；**之后回读 session interrupted（failureCode INTERRUPTED）、workspace released（verified:true, unresolved:false）**，无需手动 endSession；Run failed、Assignment failed、WorkItem pending；无额外请求/agent/error；随后 `rootHandle.dispose()` 成功清理，作为幂等兜底。
  - 探针按 liveness 断言：若取消后 Agent 仍注册/live，应保持锁；真实该版 DSH 取消即移除 Agent，所以必须已 interrupted+released。**本轮未改生产代码**。
- **失败/修正留档**：`host-probe-r16-cancel-attempt1.json` 也显示相同的安全结果（afterCancel: agentLive false/session interrupted/binding released），但首版断言误以为取消后 Agent 仍 live 而要求锁保留，`ok:false`；改为 liveness-aware 断言后 attempt2 通过。attempt1 不计通过，不是产品锁故障。
- **剩余**：真正进程强杀/崩溃、真实重启 `HOST_RESTART` 的 held-orphan/对账/回收未验；R12 普通非受限真机正例、R13 恢复、R14 真机故障注入、独立 QA 未做。全量离线 596/596（`full-unit-r3-final.log`）仍是上一轮已验结果，新增的只是探针脚本，不改生产代码。当前 T32 仍进行中，5/48 已验证不变。

## 第四轮：R15 正式统一派单隔离夹具通过，R16 正常完成真实释放（2026-12-21 23:40 +08）

- **授权与范围**：用户明确批准新的隔离 R15 探针。只跑 `workbench/tests/probes/t32-unified-dispatch-probe.mjs`，仍在 `workbench/tests/probes/.artifacts/t32-restricted-host/<fresh runId>` 全新空隔离子目录（DSH_HOME/HOME/USERPROFILE/TEMP/TMP/APPDATA/LOCALAPPDATA/XDG/cwd/locks），安装版 DSH 0.3.0-rc.4、正式 workbench entry、真实 Registry/SQLite、临时 Git + 真实 linked worktree、loopback 假 provider；无真实模型/凭据/GUI/个人目录。
- **门控改动（候选 opt-in，不是生产放行）**：`restricted-readiness.js` 用 Cordis `Symbol.for('cordis.root')` 归一插件上下文与根 ctx，发布正式 `restrictedSurfaceStatus`（registered+guardInstalled）；`unified-dispatch.js` 的 `restrictedRequested` 不再 blanket throw，而是：QA/调研拒绝、surface 未注册/guard 未装拒绝、无 cwd 支持拒绝，均前置 `RESTRICTED_WRITE_UNAVAILABLE`；通过后才进入原统一派单/租约/意图/宿主链。`orchestration.js` 在受限 spawn 前同样读 runtime 状态；就绪时选 `project-task-restricted`，未就绪/调研仍拒。`presetForRole` 只有在内部 `restrictedHostReady:true` 才返回受限 preset；legacy `dispatchTask`/PM legacy/直接 meta 旧路径仍不静默降级（direct spawnTaskSession 仅就绪时走受限且实现类）。默认项目无 `execution.restrictedWrite=1`，行为不变。
- **R15 通过证据**：`host-probe-r15-attempt8.json`，约27.2s，PID 39660，端口 55941/55947，exit0，退出后监听0，sourceUnchanged:true，ok:true。临时 SQLite 设 scheduler.mode=unified + execution.restrictedWrite=1 后调用生产 `executeUnifiedDispatch`；4/4 受限请求精确20项、preset 均受限、cwd 为 `admitWorkspace` 自动创建的 linked worktree；`write src/r15-allowed.txt`→`evidence_add(declared)`→`session_finish_task(done)` 全部成功；DB 回读 request succeeded+host_confirmed_at、session done(policy:on-session-end)、Run succeeded、Assignment completed、WorkItem done、workspace binding released(verified:true/unresolved:false)，turn/end completed。父 Agent 1次正常完成通知属非受限辅助请求，不纳入受限分母。
- **R16 增量**：R15 的 `session_finish_task(done)` 走到新结算路径并真实释放 workspace；**只有正常完成路径获得真机证据**。离线 `adr13-restricted-workspace-settlement.test.mjs` 4/4 覆盖 clean release、interrupted/disposed、HOST_RESTART held-orphan 拒新写者/错代次/原回执释放、runId mismatch、未 opt-in 不变。取消/强杀/崩溃/重启 held-orphan 真机未验。
- **失败尝试留档**：`host-probe-r15-attempt1..7.json` 均不作通过（驱动入口名、root ctx 映射、测试漏 fs.mkdirSync、Windows 深路径 Git `$GIT_DIR too big`；缩短探针 worktreesRoot/directionId 后通过，未改生产安全校验）；均退出后监听0。
- **离线最终**：追加 T27 旧 PM 工具容量门后 `full-unit-r3-final.log` 65 文件 **596/596**（326.3s）；此前 R15 收尾 `full-unit-r15-final.log` 595/595 留档；adr17 集成 **10/10**、T32 定向 12/12、R16 4/4、容量 22/22。**仍只有 5/48 已验证；T32/T30/T48 仍进行中，T30 仅修 direction 过滤一行，生产停止入口/UI未接；T27 仍进行中，剩余旁路/公平队列/真实用量未完成。**
- **T27 旧 PM 工具容量旁路（离线追加）**：`host/tools/pm-tools.js` 对容量账本启用时的旧 `session_spawn_task`/`session_spawn_qa`/`session_send_task` 前置 `LEGACY_PATH_UNSUPPORTED_WITH_CAPACITY`（`CAPACITY_REQUIRES_UNIFIED_DISPATCH`），在切片解析/建会话/占租约/发消息/宿主前失败关闭；adr17 集成 **10/10**（`adr17-dispatch-integration-r3-final.log`）。`wakePm`/PM seed 等其它旁路、公平队列、真实供应商用量/费用/UI 未完成，T27 仍进行中。
- **仍未做**：R12普通非受限真机对照、R13恢复、R14真机故障注入、R16取消/强杀/崩溃/重启回收真机、独立 QA；真实 UI/模型/多项目验收未做。下一步须再获新授权并使用全新隔离 run root；当前结果不是生产放行。

## 第三轮：T32 根因纠偏、方案 A 与隔离真机组件验证（2026-12-21 22:15 +08）

- **纠偏依据（安装版 `0.3.0-rc.4` 源码 + 独立审计）**：`dsh-tools/lib/index.js:561-585,594-606,635-648` 的 `restrict` 只过滤 inherited；CUA 在 Agent own scope `register/include`（`dsh-cua/lib/index.js:3136-3137,3163-3185,3273-3293`），因此旧离线 7/7 是替身失真、真实 6/6 请求仍带 `cua_run_code`。原生 `dsh-tool-registry-native/config.allow` 是正式可用的 per-preset 过滤，官方 chat preset 同样用它排除 CUA。**采用方案 A，不做独立进程/B 的重复 Runtime；C 的失败关闭门继续保留。** 详见 [ADR-0020](../adr/adr-0020-t32-preset-native-tool-allowlist.zh.md)。
- **已实现（候选，非整项验收）**：`cordis.patch.yml` 的 `project-task-restricted` 增加自己的原生 root allow（与代码 `restrictedToolAllowlist()` 精确一致的 20 项），移除 `present`；批准项目工具缩为只读/证据/受控交接与收工，剔除 `artifact_add`、`delivery_*`、`doc_freeze/unfreeze`、`import_inbox`、`slice_update`、`task_update`、`criteria_run/wait`。`restricted-surface.js`：保留 restrict 仅作附加层；新增 `agent/pre-step` 实际声明精确比对（多/少任何工具即抛 `RESTRICTED_TOOL_SURFACE_UNAVAILABLE`），`guard` 缺失或安装失败也声明前失败关闭；FS 路径/cwd/实际 WorkingDirectory/租约校验保留，且 `doc_write`、`evidence_add`、`session_task_report`、`session_finish_task`、`todo_write` 同受活动任务+confirmed 租约门约束。`unified-dispatch` 仍提前拒绝 `restrictedRequested`；`presetForRole`/`pm-tools` legacy task/QA/`control-plane.dispatchTask`/`spawnTaskSession` 对 `restrictedWrite:true` 或项目 `execution.restrictedWrite=1` 均前置失败关闭，不退回普通 preset。
- **离线回归（仅本批）**：`adr13-restricted-{preset,guard}.test.mjs` **12/12**（保留“仅 restrict 仍见 own cua”审计反例，验证 native root allow、pre-step 拒绝额外/缺失/缺 guard、真实临时 Git/租约的 R10 锁丢失/过期/fenced 与 R11 结束会话拒绝；以及旧路径不退回）。`adr17-dispatch-integration` 7/7。修复前旧 7/7 记录保留在 `baseline-restricted-tests.log`；全量见 [证据索引](../evidence/t32-surface-correction-20261221/README.md)。
- **经用户新批准的隔离真机组件验证通过 R01–R09（最新 attempt11）**：全新 run root（`.artifacts/t32-restricted-host/t32-...`，`home/user/tmp/roaming/local/config/data/cache/cwd/locks` 全空隔离；未用个人 home/旧实例/真实凭据/真实模型/Computer Use）；安装版真实 DSH Web profile → 正式 `workbench/index.js`（state 2）→ 正式 `project-task-restricted` → 真实 Registry/SQLite → 真实临时 Git derived worktree + `admitWorkspace`/租约 → 真实 `startActivation`/WorkingDirectory；loopback 假 provider 抓到 **7/7 个受限请求均为精确 20 项**（含 workbench 的 `project_status` 等，无 `cua_run_code`/shell/后台/委派），`write src/allowed.txt` 与 `edit src/existing.txt` 真落盘，未授权/树外/cwd 漂移/释放租约后 4 个负例均有对应 `tool/call→tool/result→模型收到`、精确 `RESTRICTED_*` 码且无目标落盘；最终 tree 仅 `?? src/allowed.txt` 与 ` M src/existing.txt`，`turn/end completed`；PID 51864、端口 54715/54820，退出后监听 0，`sourceUnchanged:true`。**证据：`docs/evidence/t32-surface-correction-20261221/host-probe-attempt11.json` 与 README；`evidenceClass: component-fixture`, `formalDispatch:false`，不是 R15。**
- **必须保留的失败/限制**：attempt1–10 均留档且不作通过；其中 attempt4/6/7/9 是 DSH Windows fs 的 `edit` 在 `ReplaceFileW` 上偶发 `FS_IO_ERROR`（Win32 1175，provider 可见），属宿主瞬时 IO、非 guard 拒绝/非超时；探针只对 `allow-edit` 该码允许最多 2 次重试并逐次记录（attempt10 重试后成功但旧探针计数断言误报；attempt11 无重试通过）。该宿主抖动需独立记录，不能宣称“edit 永远稳定”。**R10/R11 仅离线；R12 普通 Agent 真机对照、R13 恢复、R14 真机故障注入、R15 正式统一派单成功生命周期、R16 取消/强杀/回收均未通过；T32 仍是“进行中”，`RESTRICTED_WRITE_UNAVAILABLE` 保持，自动验收/发布/频道等保持关闭，P0 个人数据处置独立待办。**
- **续补（同轮离线，不新增真机授权）**：① T32/R16 workspace 结算——受限会话创建时才写 `workspaceReleasePolicy:'on-session-end'`；`store.endSession` 在终态事务后调用 `settleWorkspaceForEndedSession`：干净收工/普通 disposed 中断按持久 owner+epoch 释放 workspace 并置 released，重复 endSession 幂等；`HOST_RESTART` 仅本进程无 live Agent，不足以证明旧写者已停，所以保留磁盘锁并把绑定改 `held-orphan`（verified=false/unresolved=true，verifyWorkspace 不再 confirmed），新写者仍被拒，只有原 owner+epoch 显式释放可清；普通未 opt-in 会话对象形状/行为不变，runId 不匹配不得释放。新增 `adr13-restricted-workspace-settlement.test.mjs` **4/4**，真实临时 Git 工作树/租约夹具；正式门仍拒绝受限派单，故这不是 R16 真机通过。② T30 共享容量 `requestStop({direction})` 原条件漏判 direction 误报 INVALID，已一行修正并加回归；容量 **22/22**。生产取消/HTTP/UI 仍未接，T30 不升级。最终全量 **65 文件 593/593**（334.8s，`full-unit-final.log`）；追加 R16 后此前一轮 `full-unit-r16.log` 亦 65 文件 592/592 通过。
- **本轮未做**：未改 `workbench/client.js`/UI，不声称 T45 有任何新增真机点击；未重置/清理/提交；未新增真实 DSH/UI/C1 探针（仅使用上一项已批准组件探针结果）；未推进 C1 修复后真机复测、T14 旧路径撤批传播、T27 全入口容量接线、T30 生产停止入口、T35–T43/T46/T47 等；P0 个人数据处置独立待办，本轮未触碰个人目录。

## 第一轮审计后收口（2026-12-21 17:20 +08；T14/T32 部分已被上轮及本轮更新）

- **先停下真机。** 独立只读审计后，没有再用 Computer Use，没有启动、重启或停止真实 DSH；没有读取、清理、移动或重置个人 DSH 目录，没有 commit/reset/clean 原工作树。状态仍是本地候选，自动能力保持关闭。
- **P0 事故范围（可证实/未知分开）。** 项目留存日志证实：2026-12-20 15:56:03–15:56:10 +08（约6.75秒），误启动的隔离实例 PID 35240、端口53421、`home=C:\Users\oldap`、health 200；安装版 DSH 的 `DSH_HOME` 是 harness home 根，启动会自动初始化缺失的内置 `web` profile（若原先不存在，会写到 `C:\Users\oldap\profiles\web` 的 package.json/cordis.patch.yml/pnpm-workspace.yaml），并可能按该 root 读取凭据/配置与写会话存储。实际个人文件读写范围、是否触及 `~/.dsh`、是否读取凭据仍未知，不能宣称没改个人数据。旧 stop 日志只记 `port=52999`（脚本旧缺陷，实际用 state PID 35240 结束）；本次核对这三个 PID 均不在运行、53421/52999无监听，但 CIM 全进程枚举被拒，不能排除其他残留子进程。详见 `docs/evidence/dsh-home-incident-20261220/incident-scope.zh.md`。**不清理、不修复性写入，等待用户核清。**
- **防复发（仅本地代码）。** `dev-instance.mjs` 新增工作区严格子目录的 `DSH_HOME` 准入（含真实路径解析、`UNISOLATED_HOME`，在创建/启动前拒绝），stop/status 改以 state.port 为准且错端口显式拒绝 `STATE_PORT_MISMATCH`；`dev-instance.test` 增两条离线回归，连原有用例 10/10。它只是避免再次传错 home，不等于真实写入隔离。
- **C1 已修并回归，未真机复测。** 活动 turn 中 `assistant/message` 形状损坏或未知 `assistant/*` 事件，过去会被忽略并可让较早候选在成功 `turn/end` 后提交（P1）。现改为：持久记录归一化事件与 `assistant_event_unrecognized` 标记（缺 seq/turn 也归到当前 open turn；未知类型原载荷不落库），立即清空该 turn 旧可见候选并禁止再暂存；成功 `turn/end` 也只隔离待核对，人工 `confirm_original` 返回 `NOT_FINAL_REPLY`。`adr16-c1.test.mjs` 从9条增至11条并全通过；真实 DSH 暂停，safe 仍不得启用。
- **T14 口径纠正。** 统一派单的新单确实会在派单事务自动建 intent v1 并写 intentId/revision；但自动 intent 仅含 action/workItemId/directionId、有限 scope 摘要、chosenBot targetRef、任职代次。`criteriaRevision=null`，不包含 acceptance/constraints/exitCriteria/grantedPaths，依赖为空，不是完整用户意图绑定；显式 intentId+revision 也只检查工作项一致和当前可执行，不比对派单请求各字段。T14 保持进行中，不能据此判通过。
- **T32 保持未通过。** 真实假 provider 探针已否定受限预置（仍暴露全局 cua_run_code），restricted 请求在容量/意图/宿主前 fail-closed；工作树锁与 cwd 核对只是协作式控制，不是物理隔离，不能宣称原树交接或写入安全。
- **离线回归（不是48项完成）。** `final-full-unit-v22.log`：63文件 575/575（203.9s，`--test-concurrency=4`）。首次全量重跑 574/575，一封临时 Git worktree 命令 `spawnSync git ETIMEDOUT`；保留 `final-full-unit-v22-attempt1-git-timeout.log`，重跑后全绿。HTTP 负向 10/10：首次9/10暴露旧断言没有 `confirmed:true`（现行 gate 属高影响），已改为“缺 confirmed 409且零推进 + 显式确认成功”后通过。dev-instance 10/10、UI契约26/26、C1定向11/11。**最终验收必跑清单还包含 `node workbench/tests/e2e/negative.test.mjs`、`node workbench/tests/e2e/ui-client.test.mjs`、`node workbench/tests/e2e/replay-14-steps.mjs --strict`、活实例上的 `node workbench/tests/e2e/instance-http.mjs --strict`；最后一项本轮因 P0 暂停未跑、未计通过。**
- **后续顺序。** ① 用户/有权限一方核清个人目录影响范围并保全证据；在此之前不重启真机。② 范围核清后仅在修好的内区守卫生效的自建隔离环境复测 C1，再讨论 safe。③ 修 T14 字段/显式绑定一致性并复查相关文档。④ T32 仍失败关闭，不把锁叫物理隔离。⑤ 补完 instance-http --strict、U01–U11、X1、X2 后再说总体验收。

## 第二轮补修：T14 完整绑定；T32 候选守卫（2026-12-21 17:51 +08）

- **T14 统一派单调用的自动 intent 已补全并测试。** `host/unified-dispatch.js` 生成 `scope.boundRequest`（规范化、brief 只留摘要、排除 intentId/revision 绑定选择字段）、`requestDigest`、`criteriaDigest`、非空 `criteriaRevision`，directionId/requestedAction/targetRef 按真实请求与确认对象写入，不再把 chosenBot 当 targetRef。显式绑定（workItem 一致/当前可执行之后）要比较这些字段和完整摘要；同工作项/同动作/同 revision、仅换验收标准即 `INTENT_SCOPE_MISMATCH` 零宿主零派单行（`t14-binding-v23.log` 3/3，含成功复用与漂移反例）。仍未绑定 intent 的旧非 unified `dispatchTask`、未做的真实换任/撤批 UI 保留为 T14 剩余；T14 不判整项完成。仍不冒充“完整自然语言意图已经人工批准”：这是由请求内容可复核绑定的结构化意图快照。
- **T32 新增了可离线验证的收紧候选，但生产请求仍失败关闭。** `host/tools/restricted-surface.js` 使用本机 DSH 0.3.0-rc.4 正式 API `agent.ctx.tools.restrict({allow})` 给受限 Agent 装窄白名单（从预设继承项与工具表取交集），并用根 `ctx.tools.guard` 禁止清单外调用（防旧的/声明的/agent-local 绕过）；`agent/created` 与 `tools/change` 可重试建立，`agent/disposed`/插件卸载释放；宿主无 restrict API 时该 Agent 调用直接 `RESTRICTED_TOOL_SURFACE_UNAVAILABLE`。允许的 `read/read_image/write/edit/glob/grep` 还要通过实际 WorkingDirectory 与持久绑定一致、工作树/锁 `verifyWorkspace` 仍通过、真实路径（含 junction/symlink 解析）在 canonicalRoot 内、write/edit 的 POSIX 相对路径命中 grantedPaths 且非 `.git`。cua/run_code/pwsh/bash/terminal/委派/未允许项目工具不在白名单（`criteria_run/criteria_wait` 也不放行）。`adr13-restricted-preset.test.mjs` 扩到6条、`adr13-restricted-guard.test.mjs` 1条（真实临时 Git 工作树与租约，假 agent/tool scope）合计7/7（`t32-restricted-guard-v23.log`）。**这是进程内应用边界候选，不是 OS 沙箱；没有真机工具表/调用证据前不解除 `RESTRICTED_WRITE_UNAVAILABLE`，T32 仍进行中/未通过。**
- **全量回归：** v23 64文件 **582/582**（220.2s，`--test-concurrency=4`）。首试581/582因新增的 `agent-preset/selected` 监听抢在既有测试首位，已移除该非必要监听（保留 `tools/change` 重试）后重跑全绿；失败日志 `final-full-unit-v23-attempt1-listener-order.log` 保留。v22（575/575）的旧证据仍保留；C1/HTTP负向/dev-instance/UI契约结果保持。`instance-http --strict` 与真实 DSH 探针仍未跑，不计通过。
- **当前顺序：** 先由用户核清 P0 → 安全隔离环境复测 C1 + T32 真实工具面（必须看到 provider tools[] 去掉 cua/shell 且越界/cwd 漂移/撤租约写入被拒）→ 才评估是否放开受限派单；T14 旧非unified/真实换任 UI 另补；最后才谈 U/X 与总体验收。

---

> 以下为 **2026-12-20 的历史流水**，保留当时记录供追溯（其中“未改个人目录/后续均隔离/CUA授权阻塞”等旧表述已被顶部与审计后收口更正）。若与顶部或本节冲突，以顶部和审计后收口为准。

## 本轮收束（14:58 +08）

- **最终全量 v5：562/562 通过、0 失败。** 独立审查后进一步加固：本地自动密钥默认不作为验收权威，生产不自动注册；`gate_submit` 已拒绝别切片的已签名证据；HTTP 日程编辑/恢复/tick 改用服务端时钟。

- 全部离线单测通过（最终562/562）；原38条失败均按新契约迁移：旧入口默认拒绝或补 observed/真实临时Git正向，不放宽阻断断言。
- 恢复模块独立收尾：补齐冲突检测扫描 source+target、非法 move 在任何 rename 前校验证据、确定性恢复时钟实测 duration、reconcile 建单签发期限/meta；adr17 21/21、adr18 14/14。
- 新增 host wake 核对 API 默认无授权器即 403；生产组合根只认宿主准入 owner + 声明 operator；待核对 UI 未接、真实点击被 CUA 授权阻塞。
- 不删除仓库外早先测试遗留的 `dsh-porject-bench-worktrees`；未推送、未发布、未改个人 `~/.dsh` 或生产库，隔离实例已停止。

## 第二轮加固（15:08 +08）

- **最终全量 v6：58 文件、563/563 通过、0 失败（161.8s，证据 `RUN/final-full-unit-v6.log`）。**
- 验收信任根：新增 `adr14-local-authority-denied.test.mjs`；生产默认不注册本地权威，本地密钥自签不能推进验收；需组合根显式注册才可模拟正向。gate_submit 已拒绝别切片的已签名证据，测试夹具按同切片修正。
- 联动加固：`post-message` HTTP 透传 linkage/root/hop/budget，并强制 senderType 只能 human/system；Bot 显式续跳必须指向本频道既有消息且已有预算账本，不能自造新根或新预算；新增 `adr16-linkage-hardening.test.mjs` 覆盖。
- 仍未关闭：容量账本未接生产派单/工具/日程/唤醒；恢复冷启动旧写者未登记；真实独立签名主体与 raw shell 物理边界未证；Computer Use 授权仍阻塞，未进行 U01–U11 点击。

## 冷启动写守卫（15:07 +08）

- `ProjectDb.assertWritable` 每次 tx/setMeta/appendEvent 前重读动态守卫；`registry` 给可写句柄注入“打开时是否已登记实例”的检查。
- 新回归 `adr18-coldstart-guard.test.mjs`：控制账本出现前打开的旧句柄，在第二实例创建账本并登记后，下一次事务写抛 `PROJECT_READ_ONLY`、旧句柄永久降级、元数据/事件零写入、不会被自动追认为 active。
- 最终全量 **59 文件 564/564 通过、0 失败（162.7s，`RUN/final-full-unit-v7.log`）**。
- 仍未关闭：容量路由全入口接线、外部独立执行权威/真实OS签名者、原始shell/后台/嵌套子代理物理边界、恢复/容量UI；CUA授权阻塞不变。

## 统一派单接容量门（15:17 +08）

- 新增 `host/capacity-bridge.js`：显式 `capacityService`/`PROJECT_WORKBENCH_CAPACITY_DB` 或默认容量账本已存在时启用；未启用保持旧行为。启用但缺要求的池 fail-closed（`CAPACITY_POOL_UNCONFIGURED`），池满/项目暂停返回 `CAPACITY_WAIT_REQUIRED`，零派单意图/零Run/零宿主启动。
- `unified-dispatch.js` 在实际启动前 reserve 共享池（默认 `inference`，可环境配置），生成逻辑容量请求 ID；宿主调用前 `beginAttempt`；预启动/派单意图失败 `abandonDispatchCapacity` 释放；宿主结果不明的 attempt 保留占用。
- `run-lifecycle.js` 在会话终态事务提交后结算 attempt/释放槽；未接供应商真实用量时记 unknown，不伪造0消耗。挂接失败不掩盖原工程终态，容量账本保留占用待对账。
- 新测试 `adr17-dispatch-integration.test.mjs`：池容量1，两工作项两Bot，第一单成功占槽；第二单排队 `CAPACITY_WAIT_REQUIRED` 且零意图/零启动；第一会话 done 后 attempt settled/unknown用量、槽释放，重试同键第二单成功启动并再结算。
- 全量最终 **60文件565/565通过、0失败、168.2s（`RUN/final-full-unit-v8.log`）**。
- 范围：统一派单及 unified 模式下转发到它的 PM `session_spawn_task` / `session_spawn_qa` 工具受容量门控制；旧非 unified `dispatchTask`、日程触发、频道唤醒推理尚未调用容量账本；真实供应商回执/预算未测；默认未配置容量账本时不限制。CUA 授权仍阻塞。

## 频道唤醒接共享容量（2026-12-20 15:24 +08）

- `wake-adapters.js` 在 `followup/send` 前调用 `reserveDispatchCapacity`：显式 `capacityService`（经 registerWakeHooks runtime options）或容量账本配置启用；池满/预算/暂停返回 `capacity_wait`，投递保持 queued、不领取 attempt、不调用宿主。
- 领取后 `beginAttempt`（attemptId=唤醒尝试 ID），容量引用写项目 meta；同步抛错/明确 failed 结算归还；`commitFinalReply` 成功提交后结算 completed；人工 non_channel/abandon 关闭时结算 cancelled。`quarantineDelivery`/未知/超时不结算，占用保留待核对；缺真实用量记 unknown。
- 新增 `adr17-wake-integration.test.mjs`：单槽两 Bot 同消息，第二不 followup 保持 queued reason=capacity_wait；第一明确失败后协调器预留排队请求，泵出第二才触达；第二结算后再同步抛错路径释放，最终池用量0。
- 定向 `round8-wakecap2.log` 18/18；全量最终 **61文件566/566通过、0失败、163.6s（`RUN/final-full-unit-v9.log`）**。
- 未覆盖：旧非 unified dispatchTask；日程 tick 只负责入队，后续唤醒触达模型已受容量门控制，但 tick 本身不被限流；真实供应商用量未接。CUA 仍阻塞。

## 统一派单强制意图 revision 绑定（2026-12-20 15:31 +08）

- 新统一派单在同一 IMMEDIATE 事务内自动 `addIntent`（v1），记录 workItemId/directionId/requestedAction/scope/targetRef/chosenBotId/PM appointmentGeneration；`initialResult.intent={intentId,revision}` 与运行上下文可追溯。
- 调用方可显式传 `intentId+intentRevision`；必须成对、存在、工作项一致、revision 等于当前版本且 `assertIntentRunnable` 通过（未取消/未暂停待复核/依赖锁版有效）。宿主启动前再次核对 authority 与 intent；revision 改变、取消或暂停时拒绝启动并结算已开始的容量尝试。
- 新测试：自动 v1 绑定并记录执行 Bot；取消/过期 revision/缺 revision 均零宿主新增启动、零派单请求残留；显式取消状态不执行。范围限制：非 unified 旧 dispatchTask 仍未绑定 intent。
- 最终全量 **61文件567/567通过、0失败、166.1s（`RUN/final-full-unit-v10.log`）**；定向 round9-intentbind2 2/2、round9-intentbind 22/22。

## 旧派单容量失败关闭（2026-12-20 15:40 +08）

- `controlPlaneFor.dispatchTask` 在非 unified 旧项目、但共享容量账本已启用（显式注入或环境/默认账本）时抛 `LEGACY_PATH_UNSUPPORTED_WITH_CAPACITY`，不绕过容量直接建 Run；拒绝发生在任何 reserve/排队之前，零 control_runs/assignments/容量请求副作用。提示迁移 unified。
- 未启用容量账本的历史项目保持旧行为（灰度）；旧模式仍不绑定 intent revision，T14 保持进行中。
- 新回归在 `adr17-dispatch-integration.test.mjs`；定向 `round10-legacycap.log` 25/25；全量 **61文件568/568通过、0失败、166.5s（`RUN/final-full-unit-v11.log`）**。

## 真实UI发现：控制面待决策不在项目决策收件箱显示（16:20，open finding）

- 隔离 fixture 通过 `controlPlane.createDecision` 生成并持久化 `control_decisions` 待决策（question=请核对两条验收证据后再决定是否推进。），但 Chrome 真机点开「项目工作台 → 项目 → 决策」只显示「决策收件箱 / 待拍板 (0) / 没有待拍板的决策。」。
- 证据 `RUN/ui-evidence/round14-decisions-finding.json`、`round14-02-decision-tab.webp`。这是用户可见入口缺口：新建控制决策没有明显可见的审批入口；不把 T15/T44 记为通过。后续需确认设计归属：项目收件箱纳入控制决策，或提供独立控制面板入口并加真机回归。

## 第十五轮：控制面决策进入项目收件箱并经真机批准（16:06）

- 修复：`host/snapshot.js` 的 `listPendingDecisions` 合并旧文档级 decisions 与控制面 `control_decisions` 的 pending 行，只读投影带 `_ledger:"control"`、title/question/options/recommended/revision/deadline/irreversible 等，不改写两套账本。
- `client.js`：控制面卡片走 `actions.controlAction({action:"decide"})`，带 `expectedRevision` 和用户已通过二次确认后的 `confirmed:true`；控制账本不展示当前 API 不支持的“驳回”，并有防误路由守卫，不会把驳回当批准。
- Chrome 真机：修复后待拍板 1、卡片显示推荐 A/选项/“这次批准的是 A·暂缓，继续验收”；点批准 A 首次暴露 `CONFIRM_REQUIRED`（UI 未发 confirmed=true），修复后再次真实点“批准 A → 确认批准”，页面待拍板 0 并显示成功提示。
- DB 对照：控制决策 `status=decided, answer=A, decidedBy=panel, confirmed=true, humanApproved=true, approvalSource=human, revision=2, approvalValidUntil=2026-12-21T08:03:17.203Z`；legacy decisions 仍0，没有串账本。证据 `RUN/ui-evidence/round15-control-decision-ui.json` 与 round15-*.webp。
- 残余 UI 缺口：已拍板仍显示0，成功提示“时间线与门禁已更新”对控制决策可能不准确；控制决策选项在 UI 显示 A/B 字母而非原选项文本值（标签正文正常），待后续打磨。未把 T15/T44 标已验证。
- 修复后最终全量 **61文件568/568通过、0失败、165.6s（`RUN/final-full-unit-v12.log`）**；真实 Chrome 窗口均关闭，隔离实例已停止。

## 第十六轮：已拍板控制决策可见（16:07）

- `snapshot.js` 新增 `listResolvedControlDecisions`：控制面非 pending 行只读投影（decided→approved，保留 sourceStatus、answer、decidedBy、decidedAt、revision），不写回 legacy decisions；`resolvedControlDecisions` 加入快照。
- `client.js` normalizer 透传该字段；决策收件箱“已拍板”合并 legacy 已裁决与 resolvedControlDecisions。控制面成功提示改用 `decisions.successControl`（记录所选答案/人工批准/期限），不再声称更新文档门禁。
- Chrome真机复验：硬刷新后“待拍板(0) / 已拍板(1)”，显示“真机验收：是否推进灰度？”、“拍板人: panel · 12/20 16:03”、“已批准”。实时API同时返回 resolvedControlDecisions[0] status=approved/sourceStatus=decided/answer=A/revision=2/ledger=control。证据 `RUN/ui-evidence/round16-resolved-decision-visible.json`、`round16-01-approved-visible.webp`。
- 残余：新成功提示未做第二次真机批准实测（仅代码/静态）；选项机器值仍显示A/B字母；尚无专门的 snapshot→client inbox 自动化回归用例。T15/T44 继续进行中，不能说整个审批 UI 已全验完。
- 全量最终61文件568/568通过、0失败、165.6s（`RUN/final-full-unit-v13.log`）；Chrome验收窗口关闭，隔离实例已停止。

## 第十七轮：收件箱投影回归固化（16:09）

- 新增 `adr15-decision-inbox.test.mjs`：createDecision→buildSnapshot pending 行含 `_ledger:"control"`、title、options、revision1、有效deadline；decideDecision answer A/confirmed→pending0、resolvedControlDecisions1（展示 approved、sourceStatus decided、answer A、decidedBy panel、revision2、humanApproved、decidedAt、approvalValidUntil）；全程 legacy decisions表0行。
- 全量最终 **62文件569/569通过、0失败、167.0s（`RUN/final-full-unit-v14.log`）**；新增用例单跑 `round17-inbox-test.log` 1/1。
- 仍有待真机逐项验证的记忆/频道/日程/恢复写流程；控制面选项显示字母与专用成功提示真机复测仍未完成。

## 第十八轮：第二条控制决策真机复测（16:14）

- 在隔离 live external-store fixture 新建第二条控制决策「真机验收：第二条批准」，问题“验证控制面专用成功提示与已拍板列表增量。”，选项允许记录（推荐）/继续观察。
- Chrome 真机打开：待拍板1、已拍板1，新卡片机器值 A 标签“允许记录”推荐；旧记录仍在。真实点“批准 A”→“确认批准”。
- 结果：待拍板0、已拍板2（第二条在上、旧条在下，均“已批准”及拍板人/时间）；成功提示准确显示“控制面决策已记录；已按所选答案保存人工批准与期限。”，不再声称文档门禁更新。
- DB核对两条均 decided/answer A/decidedBy panel/confirmed true/humanApproved true/approvalSource human/revision2/有deadline与approvalValidUntil；legacy decisions=0。第二条deadline 2026-12-21T08:13:29.864Z，批准有效至08:14:05.068Z。证据 `RUN/ui-evidence/round18-second-approval-real.json` 与 round18-01/02 webp。
- 仍余：界面选项机器值显示A/B字母（标签正常）；这只是低风险控制决策真机路径；高影响/不可逆勾选、过期、双窗口竞争等仍待真机逐项。全量仍以v14 62文件569/569为准，本轮无代码变更。窗口均关闭、隔离实例已停止。

## 第十九轮：不可逆控制决策真机验证（16:18）

- 建不可逆/高影响决策「真机验收：不可逆发布」：问题是否允许执行不可逆灰度发布，选项取消发布（推荐）/确认发布，后果：发布后将切换线上流量，旧版本不再接收新请求。
- Chrome 真机卡片显示“不可逆”“待处理”、推荐标记与后果说明；点批准 A 后弹窗默认未勾选，“确认批准”disabled。用 CUA `Toggle.Toggle` 实际勾选“我了解此操作不可撤销，确认继续”后按钮启用，再真实点击确认批准。结果待拍板0、已拍板3，成功提示为控制面专用文案；DB 第三条 decided/irreversible true/highImpact true/answer A/confirmed true/humanApproved true/approvalSource human/revision2。
- 真机发现并修文案错误：控制面不可逆确认沿用了 legacy gate 的“冻结文档/推进阶段/写门禁审计”提示，实际只写控制面批准记录。新增 `decisions.confirmIrreversibleControl` 中英文案；通用 consequences 标签由“不返工的后果”修正为“后果说明”。
- 再建不可逆决策「真机验收：不可逆提示修正」硬刷新真机确认：卡片显示“后果说明”；弹窗准确提示“批准后将把所选答案作为人工批准写入控制面账本，生成带期限的批准记录且无法撤销。”；复选框默认未勾选、确认按钮disabled。该条保持 pending 未批准。
- 证据 `RUN/ui-evidence/round19-irreversible-real.json` 及 round19-01..05 webp。窗口已关闭，隔离实例已停止。
- 全量最终62文件569/569通过、0失败、173.7s（`RUN/final-full-unit-v15.log`）。尚未真机覆盖：过期裁决、双窗口并发、理由输入持久化（控制面decide目前不收理由）；选项机器值仍显示A/B字母。T45/整体仍未全量验收完成。

## 第二十轮：人工裁决理由真实持久化（16:20）

- 实现：`control-plane.decideDecision` 接收可选 `rationale`：仅字符串、trim、最多2000字；非法类型/超长在任何写入前拒绝且不消耗 pending。批准记录 stored.rationale 与 `control/decision` 事件 payload.rationale同时保存（不参与自动决策）。HTTP `/control decide` 透传，客户端控制面批准携带文本框理由。
- 自动化：`adr15-decision-inbox.test.mjs` 扩为非文本/超长写前拒绝仍pending，合法理由trim后落 decided记录与审计事件；`round20-rationale-tests.log` 与adr15-decisions合计11/11通过。
- Chrome真机：使用遗留pending不可逆决策「真机验收：不可逆提示修正」，真实点批准A→确认框，CUA setValue在真实textarea输入“核对发布窗口与回滚方案后批准。”；未勾选确认disabled，真实Toggle勾选后点击确认批准。结果待拍板0、已拍板4、新条在上、专用成功提示和修正后的不可逆文案正确。
- DB/事件对照：status decided、rationale原文（trim后）、answer A、confirmed true、humanApproved true、revision2；最新control/decision事件payload.rationale同文。证据 `RUN/ui-evidence/round20-rationale-real.json`、round20-01/02 webp。
- 最终全量62文件569/569通过、0失败、169.4s（`RUN/final-full-unit-v16.log`）。仍余：过期裁决UI、双窗口真机并发、选项A/B机器值显示；未宣称T45整体完成。窗口关闭，实例停止。

## 第二十一轮：真实时钟过期裁决真机验证（16:24）

- 隔离live fixture新建30秒期限决策「真机验收：短期限过期」，deadline 08:23:46.279Z。Chrome在到期前打开卡片待拍板1；CUA真实点批准A→确认框，等待3秒至08:23:51.526Z（已过期限）后点确认批准。
- UI：弹窗保留并显示红色错误“决策已到答复截止时间（now >= deadline），已过期，不能再裁决：dec-mxvkwoxk-8idp (错误码 DECISION_EXPIRED)”；背景待拍板变0、已拍板仍4。
- DB：status=expired，decidedAt=08:23:52.383Z，answer=null、confirmed=null、humanApproved=false、approvalSource=null、revision=2；事件 control/decision-created→control/decision-expired，payload from pending to expired/defaultApplied false/humanApproved false。证实过期先落终态再报错，不写人工批准。
- 新发现残余：过期控制决策既不在待拍板也不在已拍板（client已拍板过滤只含approved/rejected），用户取消弹窗后收件箱找不到该过期记录。需把expired等展示为非批准历史并明确文案。证据 round21-expired-real.json、round21-01/02 webp；本轮无代码变更。
- 清理：Chrome验收窗口关闭；dev-instance stop helper超时，已核对端口owner=44404后仅强制结束该隔离进程，确认端口不再监听。

## 第二十二轮：过期决策可回查（16:29）

- 修复 `client.js` 已裁决过滤：包含 approved/rejected/expired/cancelled 终态，保留真实状态；新增中英文 status.expired（已过期）、status.cancelled（已取消）标签。过期条目不显示拍板人，不伪装成批准。
- Chrome真机复用上一轮真实 expired 行硬刷新：待拍板0、已拍板(5)，首行“真机验收：短期限过期 / 12/20 16:23 / 已过期”，其下4条仍为“已批准”和各自拍板人/时间。精确区分过期与人工批准。证据 `RUN/ui-evidence/round22-expired-visible.json`、`round22-01-expired-visible.webp`。
- 最终全量62文件569/569通过、0失败、168.7s（`RUN/final-full-unit-v17.log`）；Chrome窗口关闭，隔离实例正常停止。尚未补专门 expired→UI resolved 自动化测试（当前真机证据）；双窗口竞态、A/B机器值仍余；其他写流程未逐项真机。

## 第二十三轮：过期投影自动化回归（16:31）

- `adr15-decision-inbox.test.mjs` 新增第二测试：可控时钟T0创建60秒期限决策→快照pending1；推进到T0+120s调用expireDecisions得到1条→快照pending0、resolvedControlDecisions1，status/sourceStatus=expired、humanApproved=false、answer/decidedBy null、legacy decisions表0。
- 新测试单跑 `round23-expired-test2.log` 2/2；最终全量 **62文件570/570通过、0失败、167.5s（`RUN/final-full-unit-v18.log`）**。上轮真实Chrome已确认expired历史可见且徽标已过期。
- 仍余：双窗口真机竞态、A/B选项机器值展示、cancelled真机、记忆/频道/日程/恢复写流程真机、T46/T47；不宣称整体验收。

## 第二十四轮：双窗口陈旧确认竞态真机（16:33）

- 新建待决策「真机验收：双窗口竞态」id dec-mxvl8vb4-uuy8；两个真实Chrome窗口同时打开同一待拍板并各自进入确认框（双方都还显示待拍板1）。
- 执行事实：窗口1的确认先被CUA invoke并成功（待拍板0、已拍板6、新条已批准/panel/16:33）；随后窗口2仍开着的陈旧确认框再点确认，界面红错“决策已是 decided，不能再裁决：dec-mxvl8vb4-uuy8 (错误码 CONFLICT)”，无第二次成功提示。
- DB核对：唯一记录 decided/answer A/decidedBy panel/confirmed true/humanApproved true/revision2；事件只有 control/decision-created、control/decision 各一条（人工批准事件计数1）。证据 `RUN/ui-evidence/round24-double-window-race.json`、round24-01-after-attempt.webp、round24-02-loser-conflict.webp。
- 口径限制：实际是两个真实窗口持有陈旧确认框的顺序竞争，首个网络请求已完成后再提交第二陈旧请求；不是用屏障证明两个HTTP同毫秒到达。后者由既有adr15并发双连接自动化覆盖。窗口均关闭、隔离实例正常停止。本轮无代码变更，全量仍v18 62文件570/570通过。

## 第二十六轮复核：范围纠偏与受限写预置现状（设计口径）

- 重读任务书范围与T32：本地候选不因生产独立签名/真实供应商未配置而整体停工；报告开头已删旧“CUA未授权/容量全未接线”等过时结论，分开内部未完项与生产放行门槛。
- 静态核对 `workbench/cordis.patch.yml`：现有 `project-task`（order11）明确带 `tool-pwsh`（Windows）/`tool-bash`、`tool-jobs`、`tool-fs`读写编辑，以及 `delegation` 子代理组。它不满足T32受限写“禁原始shell、后台、持久终端、嵌套委派”选项；不能把现有project-task称为受限闭环。
- 下一步实现方向：新增独立受限worker preset/工具面（保留目录内read/write/edit/search与交给受控测试器，去掉pwsh/bash/jobs/delegation/web等越界工具），将其接到写派单并做反例/真机cwd测试；不是让用户先建Windows/云账户。本次仅核对，未改preset或派单行为，T32仍进行中。

## 第二十九轮：受限写预置已落盘但未接线（范围纠正后）

- `workbench/cordis.patch.yml` 独立新增 `project-task-restricted`（order14）：保留 persona/time-context/tool-fs读写编辑(applyPatch false)/fs-search/todo/present/压缩；声明中无 tool-pwsh/tool-bash/tool-jobs/delegation/tool-web/tool-subagent。未改原 project-task。
- 新增 `adr13-restricted-preset.test.mjs` 2例：静态核对允许/禁项与原 project-task 未被篡改；并明确断言 unified-dispatch 尚未引用 restricted，防止把声明当接线完成。
- 隔离实例用更新后的插件manifest启动健康200（`round29-ui-start.log`）并正常停止；尚未通过宿主实际加载投影证明预置工具面，也未将受限预置接入写派单。T32继续进行中，只是内部实现第一步。
- 全量最终 **63文件572/572通过、0失败、165.7s（`RUN/final-full-unit-v19.log`）**。

## 第三十轮：受限写预置已显式接线（设计范围纠正后）

- `orchestration.presetForRole(role,{restrictedWrite})`：仅显式 true 时实现/测试写角色派到 `project-task-restricted`；研究仍 `project-research`，默认仍 `project-task`。`spawnTaskSession` 把 `input.restrictedWrite` 传给选择。
- `unified-dispatch` 传 `restrictedWrite: options.restrictedWrite===true || input.restrictedWrite===true || db.getMeta('execution.restrictedWrite')==='1'`；默认历史项目不静默切工具面。
- 新测试 `adr17-dispatch-integration` 用真实 executeUnifiedDispatch 到 fake host 捕获 startActivation spec：显式启用→agentPreset=project-task-restricted；默认→project-task。静态工具面测试同步校验接线。定向 `round30-restricted-dispatch.log` 4/4、`round30-restricted-wire.log` 5/5。
- 实限：尚未从真实宿主启动受限会话核对实际加载的工具表；配置文件HOST启动健康只证明manifest可读，不等于工具面不出现在真Agent。宿主是否接受新preset及工具投影是下一步真机验证；T32仍进行中。
- 全量最终63文件573/573通过、0失败、241.1s（`RUN/final-full-unit-v20.log`）。

## 第三十二轮：受限预置的隔离 profile 加载链核对（设计范围纠正后）

- 核对 ui-home/profiles/web/package.json：bundles 含 @local/dsh-project-workbench，dependency 为 link 到工作区 workbench；安装链接中的 cordis.patch.yml 已含 preset-project-task-restricted（约369行）。
- 上轮在新增预置后 dev-instance start health200、stop0 说明隔离 Web 从该 bundle manifest 启动未报错；证据 ui-evidence/round32-restricted-profile-load.json。
- 仍未证明：没有创建真实 project-task-restricted Agent、未读取宿主实际工具表、未做该预置真实cwd写；不能据健康启动升级T32或宣称工具面硬边界真机通过。

## 第三十三轮：真实假provider探针否定受限预置并fail-closed

- 新增 `workbench/tests/probes/adr-delivery-restricted-probe.mjs`：真实隔离DSH + loopback假provider + 临时HOME/trees，启动 `project-task-restricted` 子会话并记录宿主发给provider的实际tools[]。
- 探针结果（`RUN/round33-restricted-probe.json`，exit1是预期否定）：实际模型可见工具 `cua_run_code, edit, glob, grep, read, todo_write, write`。确实没有 pwsh/bash/jobs/subagent/web；允许文件write只在 alt 写了 `restricted-marker.txt`，main无；非法pwsh/subagent标记不存在。
- **关键失败：`cua_run_code` 仍被全局注入**。该工具是任意 Node 运行环境，可用于文件/进程访问，因此该预置不是“仅受控写工具”，不能称受限安全边界。manifest未列它并不能移除全局工具。
- 修复为fail-closed：`unified-dispatch` 在任何容量预留/派单意图/宿主前检查 restrictedRequested（参数或项目meta），抛 `RESTRICTED_WRITE_UNAVAILABLE`；`presetForRole` 也拒绝受限请求（防御性）。普通默认仍project-task，不受影响。新增测试显式受限→该code、starts0，随后普通派单成功使用project-task；所有定向6/6通过。
- 全量最终63文件573/573通过、0失败、173.5s（`RUN/final-full-unit-v21.log`）。T32仍未通过；下一步需找到如何按preset移除全局cua_run_code（宿主能力/组合方式），若无法移除则不能启用受限写，只能保持关闭或需宿主级隔离。
