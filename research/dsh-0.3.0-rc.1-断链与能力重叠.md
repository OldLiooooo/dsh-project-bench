# DSH 0.3.0-rc.1 升级：项目工作台断链诊断 + 官方能力重叠矩阵

> 运行时版本：`Runtime.getVersion()` = **0.3.0-rc.1**（`cordis_inspect` 实测）
> 升级包：`%LocalAppData%\@deepseek-aidsh-desktop-updater\pending\deepseek-harness-0.3.0-rc.1-win-x64.exe`（12-13 16:45 下载）
> 本项目：`@local/dsh-project-workbench` 1.0.0（`link:` 装入 desktop profile）
> 取证方式：`cordis_inspect` 读实时契约 + 全树 grep 安装体 + 读 `read` 安装目录 `docs/`；未改动任何文件/插件状态

---

## 0. 一句话结论

**插件没有被拒绝加载，是「HTTP 面板通道全部 401」——本项目所有可见功能都挂在面板数据通道上，通道鉴权用了 DSH 已经删除的 API，于是面板 100% 401、数据全空，看起来就是"功能都没了"。**
工具面、preset、会话钩子都还在（已逐项验证）；`engines.dsh` 也确实该改，但不是原因。

---

## 1. 根因（按严重度）

### P0 — 面板数据通道 401：`ctx.connection.requestRejection` 已被删除

| 项 | 内容 |
|---|---|
| 本项目代码 | `workbench/host/http.js:209-232` `rejectRequest()`：`if (!connection \|\| typeof connection.requestRejection !== 'function') → 401`（fail-closed）；`http.js:854-855` 每个 handler 第一行就调它；路由 `http.js:898-914`（`kind:'prefix'`, `/project-workbench/api`，**未声明 `auth`**，故按官方默认 `required` 走宿主鉴权） |
| 官方现状 | 0.3.0-rc.1 的 `ctx.connection` 只有 `rpc / fetch / browserPeer / allowsRemoteAuthorities / createSharedFetchHandler / admit / createPeer / authentication`，**没有 `requestRejection`、也没有 `identity`**（`cordis_inspect` host `Service` 契约）；全安装树 grep `requestRejection` = **0 命中** |
| 官方变更时点 | `docs/upgrade-guide/v0.2.2-rc.2/connection-page-peer/guide.zh.md` §变更：「Connection 移除 BrowserAuth、`authorizeIndex`、`authenticatedUrl`、**`requestRejection`**、`ConnectionRequestRejection`、`peer(id)`…」；§迁移第 3、5 条：改为「用 handler 末尾参数 `peer`」+「用 `admit` 替代 `requestRejection`」 |
| 症状 | 面板 6 个 Tab（概览/看板/会话/文档/决策/时间线）、SSE 变更推送、PM 徽章/摘要、侧边栏待决策角标——**全部无数据** |
| 修法（最小） | ①`registerHttp` 显式 `auth:'required'`；②handler 改 `(req, res, peer)`，去掉 `rejectRequest`，改为 `if (!peer) → 401`（fail-closed 不变）；③身份改用 `peer.principal`（`docs/subsystems/typert.zh.md` §`PeerScope`：`principal` 是"调用方身份，创建 Peer 时固定，任何 wire 字段都设不了"） |

> 注：这一条**不是这次更新才引入的**——`requestRejection` 在 0.2.2-rc.3 起的版本里就已经不存在。若你升级前跑的是 0.2.2-rc.2 或更早，它就是这次"突然全没了"的直接原因；若升级前已在 rc.3+，那面板其实早就 401，只是这次重装/更新后又暴露了一次。**请用升级前的版本号确认这一句**（我没有找到可信的历史版本记录）。

### P1 — 宿主身份 `connection.identity(req)` 也已删除

- 代码：`workbench/host/http.js:283-299` `hostIdentity()`
- 影响：审批签名 `subject` 永远拿不到 `source:'host'`，只能退到 `declared`（请求头，可伪造）或 `local`。**不会报错**，是静默降级——审计里"谁批的"会变弱。
- 修法：同 P0，从 `peer.principal` 取。

### P1 — `ctx.tools.register(def, { when })` 的第二参已被移除

- 代码：`workbench/host/tools/register.js:238`
- 官方现状：`tools.register(tool: ToolDefinition): () => void`（单参，0.3.0-rc.1 契约），`{when}` 与步时工具条件在 `v0.2.3-alpha.2/tool-registry-roots` 中被 `AgentToolRegistry + set(agent, names)` 取代。
- 影响：**不报错**，但"按角色/阶段收缩工具可见面"这一层失效（工具对所有 agent 都可见）。真正的作用域/角色拦截在工具执行期（`actors` 校验 + `tools/pre-execute`）仍然有效，所以是"防线少一层"而非"越权"。
- 修法：改用 `ctx.tools.restrict(filter)` 或官方新的 `AgentToolRegistry.set(agent, names)` 路线，或把 `when` 逻辑移到 `tools/pre-execute` 守门里。

### P2 — `engines.dsh` 范围并不真的包含 0.3.0-rc.1

- 现状：`workbench/package.json` `"engines":{"dsh":">=0.2.2-rc.1"}`。
- 按 `references/dsh-version.md` 的语义（prerelease 参与匹配，且只有同一 `major.minor.patch` 带预发布的比较器才接受预发布），`0.3.0-rc.1` **不满足** `>=0.2.2-rc.1`。这次 `link:` bundle 没被拦（`list_bundles` 无 `error`，行 `active`），属侥幸。
- 修法：`"engines": { "dsh": "^0.3.0-rc.1" }`。

### P2 — 已确认「没坏」的部分（避免误判）

| 面 | 结论 | 证据 |
|---|---|---|
| bundle / 行加载 | 正常：`@local/dsh-project-workbench` bundle `enabled`，5 行全部 `fiberPhase: active` | `plugin_manager list_bundles` |
| 客户端 Slot | 正常：`sidebar.panellist` 有 `project-workbench`(order 6, active)，`main` keyed 槽有 `project-workbench`(active) | `cordis_inspect` client `Slots` |
| 45 个工具 | 正常注册（本会话 `project_status`/`slice_list` 等可被调用，返回业务错误而非"工具不存在"） | 本会话实测 |
| Cordis 事件 | 6 个监听点全部存在：`session/created`(40 文件)、`session/event`(175)、`session/disposed`(52)、`agent-preset/selected`(86)、`agent/pre-step`(129)、`tools/pre-execute`(51) | 安装树 grep |
| `ctx.subagents` | `startActivation` / `sendMessage` / 契约仍在 | `cordis_inspect` host `Service.subagents` |
| `ctx.webServer` | `register(route)` 仍在，`WebRoute.handler` 现在多一个 `peer?` 尾参 | 契约 + `docs/subsystems/web-server.zh.md` §路由 |
| preset 依赖包 | patch 里 23 个模块名全部在安装体解析成功（`cordis:group` 为内置） | 逐名 `statSync` 校验 |

### 附：profile 里另外 4 个被版本校验拒绝的 bundle（与本项目无关，但同一次升级的连带损失）

| bundle | 版本 | 被拒原因 |
|---|---|---|
| `dsh-ops` | 0.5.5 | `engines.dsh: ">=0.2.2-rc.1 <0.2.3-0"` |
| `dsh-connect-workbuddy` | 5.31.2 | 10 个 `@deepseek-ai/dsh-*` peer 全部 `<0.3.0-0` |
| `@deepseek-ai/dsh-subagent-codex` | 0.2.2-rc.5 | 5 个 peer 精确锁 `0.2.2-rc.5`（官方已有 0.3.0-rc.1 可装） |
| `dsh-windows-parallel-mcp` | 0.24.1 | `engines.dsh: ">=0.1.7-0 <0.3.0-0"`（且本身已关闭） |

---

## 2. 官方 0.3.0-rc.1 能力 vs 本项目功能：重叠矩阵

三档：**A 官方已原生可替代** / **B 半重叠（官方给骨架，我们给治理语义）** / **C 本项目独有（官方文档明确没有）**

### A. 官方已原生覆盖 —— 我们只是重新包了一层

| 能力 | 官方提供方 | 本项目对应 | 建议 |
|---|---|---|---|
| 拉起子会话 / 派单 | `subagent`、`subagent_fork`、`ctx.subagents.startActivation` | `session_spawn_task` / `session_spawn_qa` | 保留（我们加的是命名、唯一性、租约、简报），但**不要再自己实现创建语义** |
| 会话间通信与管控 | `list_agents` / `send_message` / `wait_agent` / `interrupt_agent` | `session_send_task` / `session_task_report` | 保留封装，底层已经就是 `ctx.subagents.sendMessage` |
| 共享任务板 | `agent-team`：`team_task_create/get/list/update` + 依赖 + 写作用域建议 | 切片/任务（更重：阶段、验收、门禁） | 任务板这一小块可考虑对齐官方；切片模型不换 |
| 大规模 fan-out 编排 | `workflow` 工具（脚本编排、阶段、结构化结果、可后台） | 无 | **建议直接用**（批量调研/批量验收审查） |
| 长期目标 | `goal`：`create_goal/update_goal/goal` 轮次驱动 | 阶段(stage) + 周期(period) | 语义不同，**不要合并**；但"长期目标自动续跑"能力我们没有 |
| 定时任务 | `schedule_*`（RFC 5545、可投递到新会话） | 无（周期/周报要人手动 `period_roll`） | **建议直接用**做"每日/每周自动出周报" |
| 后台任务 | `jobs`：`job_output/job_list/job_kill` | 无（判据执行是 Host 内自管并发） | 判据执行可复用 jobs 的观测面 |
| 持久终端 | `terminal_*` + 右侧栏终端 | PM 明确禁用 | 不采用（是刻意的边界） |
| Git worktree / 改动请求 | `enter_worktree`/`exit_worktree` + forge（GitHub/GitLab PR 面板、评审页） | 交付链 `delivery_open`/`delivery_mark_merged`（只存 sha/PR 引用） | **B 档**：状态仍归我们，展示面官方已有 |
| 会话检索 | `session_search/trace/event_read`（FTS5） | `session_list`（健康/失败码/心跳） | 两者互补：检索用官方，存活判定用我们 |
| 文档/Office | `document_*`（渲染/转换/重算） | `doc_*`（版本链/冻结/导出） | 完全不同，无重叠 |
| 附件 / 交付物 / 改动文件卡 | `attachments`、`present`、`workspace-changes` | `artifact_add`、`file_index`、导出 | **B 档**：产物展示交给 `present`，索引/对账留我们 |
| 决策/问答/审批 | `ask_user_question`、`action-cards`、`approval` + 权限预设 | `decision_create` + 门禁审批 + `project-decision` 卡片 | **B 档**：单次动作授权用官方 approval；"阶段门禁 + 冻结 + 推进"仍是我们独有 |
| agent preset 机制 | `dsh-agent-preset` + registry + 设置页 | 4 个 preset（PM/任务/QA/调研） | A 档机制 + C 档内容（角色卡/人物边界） |
| 技能机制 | `skill` + `dsh-skill-filesystem` | 9 个技能 | A 档机制 + C 档内容 |
| 面板/Slot 体系 | `ui-slots`/`ui-session-panel`/`sidebar-right`/`dockkit` | 10 个 Slot、6 个 Tab | A 档机制 + C 档内容 |
| 存储 | `ctx.storage`（domain/schema/KV）+ 会话持久化 | 自建单写者 SQLite（9 版线性迁移 + 强制备份） | 领域模型不迁就 KV；可考虑迁到 `storage` 以便统一备份/迁移 |
| 插件市场 | `plugin-market`（Discover，自动更新索引）+ `dshmarket` | — | 与本项目无关 |

### B. 半重叠：官方给"通道"，我们给"判定"

| 能力 | 官方给的 | 我们加的（不可替代） |
|---|---|---|
| 子代理树 | 树结构、容量、命名、消息 | 角色-切片-动作命名规范、同(切片,角色)唯一 active、死会话接替、失败码与回滚 |
| 任务板 | 任务 + 依赖 + 所有权 | 阶段归属、`verified` 口径、建造者不验收 |
| 审批 | 单次动作授权（fail-closed） | 门禁四段事务（preflight→commit→apply→settle）+ `STALE_PRECHECK`/`STALE_APPROVAL` + 导出补偿 |
| 交付物 | `present` 卡片 | 每切片唯一 open 交付链 + merge sha 证据 |
| 工作区 | `workspaceRegistry`、归档 | 项目准入（realpath 相等）+ 归档前"有活子会话就不归档" |

### C. 本项目独有 —— 官方文档明确没有对应物

1. **verified 唯一进度口径**（进度/吞吐/一次通过率只认独立验收，`done` 不算）
2. **建造者不验收**三重闸（工具面 / 最近实现会话比对 / QA preset 静态只读）
3. **阶段机 + 门禁审批**（7 阶段、交付物类型守卫、批准前复跑判据、失败不回滚签名靠 outbox replay）
4. **租约通道化 + 栅栏令牌**（`(slice, channel)` 主键、epoch、`LEASE_FENCED`）
5. **收工作用域 = 真实 `git diff` 校验**（spawn 时基线快照 → in/out/cross scope；无 git 时如实 `unavailable`）
6. **文档版本链 + 冻结/解冻 + 导出/快照/时间线 + inbox 受控导入**
7. **证据库**（`exitCode` 覆盖、对账 5 类 findings、健康指标）
8. **PM 交接 10 节模板 + 轮换 + 真归档 + 自动生成兜底**
9. **决策卡**（选项/推荐/后果/不可逆/超时策略，agent 不得代批）
10. **用户工作约定 notes**（veto/directive/preference/todo，每步重述）
11. **Host 侧判据执行器**（真起进程、审批前复跑、结果自动转证据）
12. **2k 分层上下文注入 + 降级留痕**
13. **命令守卫 G1/G2**（破坏性 git 命令留痕、worktree 归属三级判定）
14. **周期 + 周报**（分母口径可审计，推进必须显式）
15. **项目初始化 / 单写者 SQLite / 迁移前强制备份**

> 官方查无对应物的口径依据：`docs/` 里 `lease`、`handoff`、`gate`、`verified`、`slice`、`period` 均无治理语义出现；`approval` 只是"单次动作授权"（`docs/subsystems/approval.zh.md` §Per-session policy）；`document_*` 是 Office 渲染，不是版本链。

---

## 3. 处置建议（按性价比排序）

1. **先修面板通道（P0）** —— 只动 `host/http.js` 两处 + `registerHttp` 一处：
   - `registerHttp`：`{ kind:'prefix', path: API_PREFIX, auth: 'required', handler }`
   - `handler(req, res, peer)`：删 `rejectRequest`，改 `if (!peer) return sendJson(res,401,…)`
   - `hostIdentity(ctx, req)` → `peer.principal`（`subject` 取 principal 的标识字段）
   - 验证：面板 6 个 Tab 有数据 + `POST /decision` 能拍板 + SSE 有 `change` 帧
2. **修 `engines.dsh` → `^0.3.0-rc.1`**（声明卫生，防下次被真的拦住）
3. **工具可见面**：把 `register(def,{when})` 的第二参迁走（`ctx.tools.restrict` 或 pre-execute 守门）
4. **考虑吸收官方能力**（不是必须，但能减自研面积）：
   - `schedule` → 自动周报/自动对账
   - `workflow` → 批量调研、批量复验
   - `present` / `workspace-changes` → 交付物展示与改动卡
5. **不要动的**：C 档 15 条是这套治理的护城河，官方没有任何替代物；尤其 verified 口径、门禁事务模型、租约栅栏、作用域 diff 校验。

---

## 4. 验证方式与未验证项

已实测（可复核）：
- `cordis_inspect` `Runtime.getVersion` → `0.3.0-rc.1`
- `plugin_manager list_bundles` / `list_plugins` → workbench bundle 与 5 行 active；4 个第三方 bundle `incompatible-version`
- `cordis_inspect` client `Slots`（`sidebar.panellist`、`main`）→ `project-workbench` 均 active
- 安装树全量 grep：`requestRejection` 0 命中；6 个 Cordis 事件名均存在；patch 23 个模块名均可解析
- `docs/subsystems/web-server.zh.md` §路由、`docs/upgrade-guide/v0.2.2-rc.2/connection-page-peer/guide.zh.md` §变更/§迁移
- 本会话直接调用 `project_status`/`slice_list`/`doc_list` → 返回 `当前会话不是项目会话…`（说明工具在、只是本会话没有项目绑定；本工作区 `.project/` 里没有 `project.db`，属未初始化）

未验证：
- 面板在浏览器里的**实际渲染**（未去点 UI；断言基于"每个 handler 第一行 401"的代码路径）
- 客户端 React 19 / `useTheme` 等标准 props / list-item DOM 根变更是否还影响 `client.js`（Slot 已注册成功，但渲染期报错我无法从后端证实）
- 升级**前**的具体版本号（决定 P0 是否"这次才炸"——需要你确认）

---

## 5. 修复记录（2026-12-13，按 P0→P2 全量修完）

| # | 文件 | 改动 | 对应问题 |
|---|---|---|---|
| 1 | `workbench/host/http.js` | `rejectRequest(res, peer)`：不再碰 `ctx.connection`，改为「没有准入 Peer 就 401」；`handler(req, res, peer)` 并把 peer 透传给 `handlePost` | P0 面板 401 |
| 2 | `workbench/host/http.js` | `registerHttp` 路由显式 `auth: 'required'`（不依赖官方默认值） | P0 |
| 3 | `workbench/host/http.js` | `hostIdentity(peer)`：身份只从 `peer.principal` 取，且**只认真正的标识字段**（subject/id/user）；只有 `kind` 时不编造 subject | P1 身份 |
| 4 | `workbench/host/tools/register.js` | 去掉 `register(def, {when})` 第二参；新增 `registerToolVisibilityGuard`：在 `tools/pre-execute` 里按 `spec.actors` 复核，非项目会话/角色不符直接 deny（理由与 `NOT_PROJECT_SESSION` / `PERMISSION_DENIED` 一致） | P1 工具可见面 |
| 5 | `workbench/package.json` | `engines.dsh`：`>=0.2.2-rc.1` → `^0.3.0-rc.1` | P2 版本声明 |
| 6 | `workbench/tests/**`（8 个文件） | 测试夹具改为「宿主准入 → 传 peer」模型；`visibleToolNames` 改为跑真实 `tools/pre-execute` 水槽；守门数量断言 2→3（+可见性）、含在飞 3→4 | 跟着实现 |

**为什么身份是"不编造"而不是"补一个 owner"**：0.3.0-rc.1 的 `Principal` 只有 `{ kind: 'owner' }`，它说明"本机所有者"，不说明"是谁"。把它当 subject 会把所有审批合并成同一个主体，还会盖掉面板上人自己填的 `actingAs`。所以只在 principal 真带标识时才记 `source:'host'`，否则照旧退 `declared`/`local` 并如实标注来源。

**为什么工具可见性用"执行前拒绝"而不是官方 `AgentToolRegistry`**：官方迁移指引（`v0.2.3-alpha.2/tool-registry-roots` §迁移 3）要求引入 `AgentToolRegistry` 并在 `agent/created` / `agent-preset/selected` 时 `set(agent, names)`——那是**包导入**，而本项目全程只用 `ctx` 服务（`host/**` 零 `@deepseek-ai` 依赖）。代价：非目标会话的模型会看到这些工具、调用时被拒，而不是看不见；安全语义不比原来弱（`when` 原本也只是可见性）。

**验证（可复核）**
- `node scripts/check-syntax.mjs` → `syntax errors: 0 / import errors: 0 / RESULT: PASS`（编码检查仍报 4 个 `.tmp-*.txt` 是 UTF-16LE，那些是仓库里既有的未跟踪临时文件，与本次改动无关）
- `node --test tests/unit/ tests/e2e/` → **317 passed / 0 failed**（改前是同样全绿；api/contracts/stale-inflight/tools 四组断言已随新模型更新）
- 未做：重启 DSH 后看面板——那需要重启应用，会中断当前会话

**遗留 / 下一步**
1. 重启 DSH（或等 HMR 重载）后打开工作台面板，确认 6 个 Tab 有数据、`POST /decision` 能拍板、SSE 有 `change` 帧——这是 P0 的真机验证。
2. 浏览器控制台若仍有 React 19 / 标准 props 相关报错，属第 4 节"未验证"那一栏，需要单独查（Slot 已注册成功，但渲染期错误后端看不到）。
3. `tools_register` 的 `when` 语义若要完全恢复（模型看不见而非看不见就拒），唯一正路是接受一个 `@deepseek-ai/dsh-tools` 依赖引入 `AgentToolRegistry`；当前选择是零依赖 + 执行前拒绝。
