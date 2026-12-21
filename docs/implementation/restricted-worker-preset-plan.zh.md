# 受限写 worker 预置落地计划（T32，实施中）

状态（2026-12-21 23:40 更新）：**方案 A 已落地；隔离真机组件 R01–R09 与正式统一派单隔离夹具 R15 通过，R16 正常完成路径真实释放 workspace；T32 全矩阵仍未完成、非生产放行。** 统一派单对显式 `execution.restrictedWrite=1` 已改为 runtime-attested opt-in（仅正式 surface/guard 就绪才允许实现类；默认不启用；未就绪/legacy/QA/调研仍拒绝）。以 [ADR-0020](../adr/adr-0020-t32-preset-native-tool-allowlist.zh.md) 与本轮[证据索引](../evidence/t32-surface-correction-20261221/README.md)为准。原生 preset 级 `dsh-tool-registry-native.config.allow` 修复了 `tools.restrict` 只过滤继承工具、漏掉 CUA own 注册的问题；组件 attempt11 的 7/7 与 R15 attempt8 的 4/4 受限请求均精确为 20 项。下文是旧计划/旧否定探针，保留追溯；其中“待新增预置/仅靠 YAML”等表述已被新证据取代。

## 现状证据

`workbench/cordis.patch.yml` 的 `project-task` 预置（约 101–188 行）包含：

- `tool-pwsh`（Windows）/ `tool-bash`：任意原生命令；
- `tool-jobs`：后台/持久任务；
- `tool-fs`：read/readImage/write/edit；
- `delegation` 组：`tool-subagent-control`、`tool-subagent`；
- `tool-web`：网络访问也可成为外传路径。

因此现有 `project-task` 不能作为受限写证明。ADR 原有 `project-qa` / `project-research` 虽缩小工具面，但不是写实现角色（缺写工具/收工角色或仍带 shell），不能冒充。

## 要新增的预置：`project-task-restricted`

从 `project-task` 派生独立条目，**不修改**现有 `project-task` 历史行为。拟保留：

- persona / agent-instructions / time-context；
- `tool-fs`：只读、写、编辑；`applyPatch:false`；是否允许 readImage 需按任务需要确认；
- `tool-fs-search` 只读检索；
- todo、present、压缩组（只生成上下文，不授予外部动作）；
- 工作台自己的 `session_finish_task` 等由 actor/preset 注入的汇报工具（仅当 registry 实际挂载，不凭名称假定）。

必须不包含：`tool-pwsh`、`tool-bash`、`tool-jobs`、`delegation`（子代理/工作流）、`tool-web`、可执行脚本的插件、任何持久终端、技能中可执行的命令工具。若技能只提供说明不授予工具可保留或移除；不能把技能文本当权限边界。

仅移除工具还不足：需把工具注册表实际加载结果（而非 YAML 文本）作为派单 preflight 证据，并拒绝 `WORKSPACE_UNCONFIRMED` 之类无法证明的 fallback。

## 接线

1. `workbench/host/orchestration.js`：写实现/设计角色可选择新 preset；QA 继续只读快照专用 preset；调研保持只读。
2. `unified-dispatch.js`：当采用受限写模式时，`startActivation` 传受限 preset，并在启动前核对宿主投影/已加载工具集不含禁项；未确认则零写 Run。
3. 写派单结果记录 preset/工具面摘要，不存 brief 原文。
4. 固定 cwd 仍走现有 `workspaceAdmission` + actual workingDirectory 投影核验；受限 preset 解决越权工具，不替代 cwd/租约。

## 验证

- 静态：解析 presets 确认 restricted 不含 `tool-pwsh`/`tool-bash`/`tool-jobs`/`delegation`/`tool-web`；现有 project-task 不被意外改写。
- 单元：选派发到受限预置；不满足工具面证明时拒绝启动且零 Assignment/Run/Lease。
- 反例：要求 worker 执行 shell、起后台、嵌套代理、外网访问均无工具可调用；文本提示/技能说明不能绕过工具注册表。
- 宿主真机（独立实例）：真实 `startActivation` 读取该预设，实际 cwd 在方向树，写标记只在方向树；父/主树不变；其余项目不受影响。若宿主预置加载器不支持该声明，记录精确宿主受限，不升级正向真机结论。
- 回归：现有 project-task/PM/QA/research 正向路径保持通过；不得自动把旧项目静默切到受限模式而无迁移说明。

## 真机探针结果（否定，2026-12-21）

新增 `workbench/tests/probes/adr-delivery-restricted-probe.mjs`（真实隔离 DSH + loopback 假 provider）捕获宿主发给模型的真实 `tools[]`：

`cua_run_code, edit, glob, grep, read, todo_write, write`

- 好的一面：没有 pwsh/bash/jobs/subagent/web；允许的 write 只在方向树写标记，主树无变化；对 pwsh/subagent 的非法调用未生成标记。
- **否定点**：仍存在全局 `cua_run_code`，这是 Node 执行环境，不能视为仅受控文件工具。
- 安装版 `dsh-agent-preset` 文档明确：preset 只声明“子插件列表”，是增量组合；`plugins` 并不提供从继承的全局工具中排除某一项的配置。因此不能在现有 Web 组合的插件清单里靠“不写 ui-cua”移除它。
- 已启用 fail-closed：任何 `restrictedWrite` 请求在容量、派单意图、宿主前被 `RESTRICTED_WRITE_UNAVAILABLE` 拒绝；不得以受限写名义启动。
- 后续若坚持工具面方案，需一个**独立受限宿主组合**（从根组合就不挂 ui-cua/cua-run-code、shell、jobs、delegation、web），而不是仅加一个 preset；或者由宿主提供按预置过滤全局工具的正式能力。该新组合目前未实现/未验证。

## 交付口径

只有上述工具面静态、单元反例、宿主实际加载均通过，才把对应受限写路径标正向验证。仅存在 YAML 或只有意图文字时，T32 继续“进行中”。
