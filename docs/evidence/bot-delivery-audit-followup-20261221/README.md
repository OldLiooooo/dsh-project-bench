# 2026-12-21 独立审计后的两轮本地收口证据索引

本目录只包含**离线/模拟**回归证据。没有启动、重启或停止真实 DSH；没有运行 Computer Use；没有访问个人 DSH 目录；`DSH_HOME` 在每条命令的进程中显式指向工作区内的 `.tmp/audit-followup-safe/dsh-home`。离线全绿不等于 48 项完成、真实宿主通过或放行。

## 结果总表

| 范围 | 结果 | 证据文件/命令 |
|---|---|---|
| **最新 v23 全量单测**（Node test runner，64 个 `workbench/tests/unit/*.test.mjs`） | **582 / 582 通过，0 fail，0 skipped，220179.5 ms** | `final-full-unit-v23.log`；命令形态：`DSH_HOME=<workspace>\.tmp\audit-followup-safe\dsh-home node --test --test-concurrency=4 @unitFiles` |
| v23 首试（保留失败） | 581 / 582；新加的非必要 `agent-preset/selected` 监听抢在既有测试首位，移除该监听后整批重跑 582/582 | `final-full-unit-v23-attempt1-listener-order.log` |
| T14 定向（第二轮） | **3 / 3 通过**：自动完整快照/非空 criteriaRevision、显式完整匹配成功、仅验收漂移被 `INTENT_SCOPE_MISMATCH` 拒绝 | `t14-binding-v23.log`；`node --test --test-name-pattern='T14' workbench/tests/unit/adr17-dispatch-integration.test.mjs` |
| T32 候选守卫（第二轮，离线） | **7 / 7 通过**：allow-mask 隐藏 cua/危险工具、缺 restrict 时 fail-closed、真实路径/grantedPaths/cwd/租约拒绝；**不是真机 T32 验收，派单仍失败关闭** | `t32-restricted-guard-v23.log`；`node --test workbench/tests/unit/adr13-restricted-preset.test.mjs workbench/tests/unit/adr13-restricted-guard.test.mjs` |
| v22 全量（第一轮，保留） | **575 / 575 通过，0 fail，0 skipped，203886.9 ms** | `final-full-unit-v22.log` |
| v22 首试（保留失败） | 574 / 575；`I8 全局模板可加入项目并复用…` 的临时 Git worktree 命令 `spawnSync git ETIMEDOUT`，不是断言失败 | `final-full-unit-v22-attempt1-git-timeout.log`；整批重跑 575/575 |
| C1 定向（含新增 2 条反例） | **11 / 11 通过**，0 fail | `c1-targeted-v22.log`；`node --test workbench/tests/unit/adr16-c1.test.mjs` |
| dev-instance 隔离/停止端口安全套件 | **10 / 10 通过**，0 fail；fake HTTP/假路径，不启动 DSH | `dev-instance-guard-v22.log`；`node workbench/tests/e2e/dev-instance.test.mjs` |
| HTTP 负向/授权/门禁/SSE 套件 | **10 / 10 通过**，0 fail（最终） | `negative-http-v22.log`；`node workbench/tests/e2e/negative.test.mjs` |
| UI client 契约 | **26 / 26 通过**，0 fail | `ui-client-v22.log`；`node workbench/tests/e2e/ui-client.test.mjs` |
| 语法/导入检查（最新） | 231 个 JS 文件检查，164 可解析，0 syntax error，0 import error；**脚本总退出 1 仅因既有编码守卫**：4 个开工前就存在的根 `.tmp-*.txt` 是 UTF-16LE，未改 | `syntax-v23.log`；`node workbench/scripts/check-syntax.mjs` |

> 全量单测两次首次尝试的单个偶发问题均已原样留档，不把它写成“首次即全绿”；也没有通过改断言/放宽超时隐藏。最新最终日志是重新执行整批的 582/582；v22 的 575/575 也保留。

## HTTP 负向套件中发现并更正的陈旧断言

审计提醒这套测试未在 573 项必跑之外。本轮首跑得到 9/10：`http: 门禁批准经面板路径冻结+导出+阶段推进` 仍不带 `confirmed:true` 调用 `/api/decision`，被现行高影响策略返回 `409 CONFIRM_REQUIRED`。`kind='gate'` 属于高影响批准，生产代码 `domain/decision.js::isHighImpactDecision`、`host/project.js::resolveDecisionAction` 与报告中的 D0/V0 契约一致，因此这是旧 e2e 断言未迁移，不是本轮要放宽生产门禁。已在 `workbench/tests/e2e/negative.test.mjs` 中改为：

1. 缺 `confirmed` 时断言 HTTP 409 / `CONFIRM_REQUIRED`、决策仍 `pending`、阶段仍 S1（负向）；
2. 带明确 `confirmed:true` 后断言批准成功、冻结/导出/阶段推进（正向）。

最终日志 10/10。

## 第二轮补修（v23）：T14 完整绑定与 T32 候选守卫

- **T14 统一派单路径已补。** `workbench/host/unified-dispatch.js` 的自动 intent v1 现在写 `scope.boundRequest`（完整规范化派单快照；brief 只存 SHA-256 摘要，不含 `intentId/intentRevision` 两个绑定选择字段）、`requestDigest`、`criteriaDigest`（acceptance+exitCriteria+constraints）、非空 `criteriaRevision`（入参/项目版本/内容摘要优先序）以及实际 `directionId`、`requestedAction`、调用方 `targetRef`（未给时回落确认分支/树）。`chosenBot` 不再冒充 targetRef。显式 `intentId+revision` 先核工作项/当前可执行性，再逐项和摘要匹配；同工作项/动作/revision 仅换验收标准 => `INTENT_SCOPE_MISMATCH`、零宿主启动、零派单请求行。证据 `t14-binding-v23.log` 3/3。**未覆盖：旧非 unified `dispatchTask` 仍未绑定 intent；真实换任/撤批 UI 未验，T14 仍为进行中。**
- **T32 防御候选已落代码，未启用。** 新增 `workbench/host/tools/restricted-surface.js` 并由 `host/tools/register.js` 安装，使用本机 DSH 0.3.0-rc.4 的正式 API `agent.ctx.tools.restrict({allow})` 为受限 Agent 设窄白名单（从当前继承项与允许清单取交集，后到的 cua_run_code 也受 mask），并以根 `ctx.tools.guard` 拒绝清单外调用/旧声明绕过；宿主缺 restrict 时受限 Agent 全部拒绝。允许的 read/read_image/write/edit/glob/grep 另按实际 WorkingDirectory 与持久绑定一致、`verifyWorkspace` 工作树/租约/漂移、canonical 真路径包含关系、write/edit 的 grantedPaths/.git 检查。白名单含 fs/todo/present 与 21 个窄项目工具，不含 cua/run_code/pwsh/bash/terminal/委派/`criteria_run|wait` 等。`adr13-restricted-preset.test.mjs` 扩为6条、新增 `adr13-restricted-guard.test.mjs` 1条（真实临时 Git 树/租约 + 假 agent/tool scope）合计7/7：`t32-restricted-guard-v23.log`。**但 `presetForRole` 与 `unified-dispatch` 对受限请求仍 `RESTRICTED_WRITE_UNAVAILABLE`；没有任何真实 DSH 工具表/调用证据。T32 仍进行中/未通过，候选不是 OS 沙箱/物理隔离，不宣称可用。**
- **自测纠正：** v23 首试 581/582，因新增监听 `agent-preset/selected` 使既有测试取 `[0]` 监听时的顺序变化；该监听并非必要（restrict allow-mask 建立后持续有效，`tools/change` 重试已足够），移除后整批重跑 582/582。失败尝试日志保留。

## 未执行、不得计为通过

- `node workbench/tests/e2e/instance-http.mjs --strict`：需要活的隔离 DSH 实例；P0 事故范围未核清前暂停真实 DSH，未执行，不能记作通过或失败。它已列入最终验收必跑清单。
- `node workbench/tests/e2e/replay-14-steps.mjs --strict`：本轮未重跑（历史报告 17/17 只作旧证据），不是本轮新增通过。
- U01–U11、X1、X2、真实 DSH 输入计数/重启/故障注入：均不在本轮执行；`safe` 保持 off。

## 本轮代码与文档变更（增量，未 commit/reset/clean）

- C1 失败关闭：`workbench/application/wake-correlation.js`、`workbench/host/wake-adapters.js`、`workbench/host/wake-control.js`、`workbench/storage/chat-repositories.js`；回归 `workbench/tests/unit/adr16-c1.test.mjs`。核心：活动 turn 的不可解析 `assistant/message` 或未知 `assistant/*` → 持久 `assistant_event_unrecognized` 标记、清旧候选、禁止后续合法候选恢复资格、成功结束待核对、人工不能确认旧候选。
- 启动器误用防线：`workbench/scripts/dev-instance.mjs`（`UNISOLATED_HOME` 工作区内严格子目录守卫；stop/status 使用 `state.port` 并拒绝 `STATE_PORT_MISMATCH`）；测试 `workbench/tests/e2e/dev-instance.test.mjs`（+2）。
- HTTP 负向测试陈旧门禁断言迁移：`workbench/tests/e2e/negative.test.mjs`（上述 409 反例 + `confirmed:true` 正例）。
- 文档：`docs/implementation/bot-delivery-progress.zh.md`（顶部/关键行/审计后收口，历史流水已标历史，去掉进度文件 BOM）、`docs/implementation/bot-delivery-report.zh.md`（顶部审计后结论、T14/C1/T32/事故披露与必跑清单）、`docs/evidence/dsh-home-incident-20261220/incident-scope.zh.md`、本索引。
- 第二轮代码：`workbench/host/unified-dispatch.js`（T14 完整内容绑定/显式匹配）；`workbench/host/tools/restricted-surface.js`、`workbench/host/tools/register.js`、`workbench/host/orchestration.js`、`workbench/host/session-hooks.js`（T32 候选守卫，其中仅把受限预置加入项目预置识别列表；派单仍失败关闭）；测试 `workbench/tests/unit/adr17-dispatch-integration.test.mjs`（+2 T14）、`workbench/tests/unit/adr13-restricted-preset.test.mjs`（+4）、新增 `workbench/tests/unit/adr13-restricted-guard.test.mjs`。（`unified-dispatch.js` 等原本为未跟踪文件，git 状态名单不变。）
- 本轮未修改总计划正文（任务书保留原文，必跑测试清单补在报告/进度）。

## 工作树与限制

- `HEAD=55024cb7bcad94546d90620812b040aa79a40ce7` 未变。原始执行留下大量 dirty/untracked；两轮收口后 `git status --short` 为 150 条（44 tracked modified、106 untracked），不是干净 Git 检查点，未做提交或回滚。
- 离线回归不能证明真实宿主实际加载了当前候选或实际 CUA 界面；真实 DSH 自 P0 后未再运行。T32 候选保守卫没有真机工具表证据，故仍失败关闭；T14 仍缺旧非unified路径与真实换任/撤批 UI。
- 事故本身的范围与未检查限制见 `../dsh-home-incident-20261220/incident-scope.zh.md`；本目录的测试都没有读取个人目录，仅在 `dev-instance` 负向守卫用例中用路径遏制比较了主目录字符串，拒绝发生在创建目录/启动进程前。
