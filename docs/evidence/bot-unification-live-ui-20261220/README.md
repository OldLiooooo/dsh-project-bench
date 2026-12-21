# Bot 统一架构：真实浏览器 UI 验收记录

> 推送前整理注（2026-12-22）：本目录的 9 张旧截图含已掩码的账号、本地路径等个人界面信息，仅保留在本地，未提交到公开仓库；下文截图文件名只作本地证据索引。

日期：2026-12-20（Asia/Shanghai）  
环境：隔离 `.devhome` 的真实 DSH Web 实例（`127.0.0.1:53310`，`dev-instance.mjs start --home .devhome --patch workbench/tests/e2e/devhome-model.patch.yml`）+ 自己启动的 headless Chromium（`chrome-headless-shell.exe`，独立 `ui-chrome-profile`，DevTools Protocol，1440×1000）。未操作用户现有的 Chrome/Edge/DeepSeek Harness 窗口；`~/.dsh` 未改。测试后两个自启进程均已停止，9333/53310 无监听。

对象是隔离工件 `workbench/tests/e2e/.artifacts/bot-unification-real/projects/new-unified`；下文的改配置、新增主会话、任命 PM 都是在这个测试项目里的真实 UI 操作，不是生产数据。

## 1. 已通过的真实 UI 操作

| 场景 | 真实浏览器/API 观察 |
| --- | --- |
| 工作台加载、默认消息入口 | 从 DSH 侧栏点「项目工作台」；DOM 出现一级入口 `消息 / Bot / 项目 / 交付`，当前 `消息`。首屏 PM 行置顶，随后 c-bot/a-bot/b-bot，各一行；PM 显示已绑定「继续对话」，其余未开始。见 [01-messages-default.png](01-messages-default.png) |
| 从 PM 行继续原对话 | 在 `[data-message-bot="pm:proj-1dcbca60…"]` 行内点「继续对话」，真实 DSH 切到该会话；页面显示既有真实对话（例如早期请求「只回复两个字母 OK…」、返回 OK、project_status 阶段回答、权限拒绝回答以及后续子智能体完成回执），不是新建空白会话。见 [02-pm-chat-history.png](02-pm-chat-history.png) |
| 消息行直达设置 | 返回消息页后点 PM 行「设置」，一次点击进入 Bot 组并打开 `Bot 设置 · 项目经理`（`data-bot-settings="pm:…"`），显示当前配置版本 v3、身份 ID 不可改及生效时机说明。 |
| 真实编辑 Bot 设置 | 点 c-bot 的「设置」，通过真实输入事件把显示名改为「快修（界面验收）」、人格提示改为 `UI-LIVE：先给结论。`；点「保存设置」后表单关闭，列表出现新名称。`control-room` API 复核：`c-bot { displayName:"快修（界面验收）", rolePrompt:"UI-LIVE：先给结论。", configVersion:2 }`，稳定 id 仍 `c-bot`。见 [03-bot-settings-edit.png](03-bot-settings-edit.png) |
| 统一派单：不合格点名如实拒绝 | 交付组 →「工作项与派单」。匹配方式切到「指定 Bot」后，下拉实际出现项目成员 a/b/c/项目经理；选择 `c-bot`（最高风险 quick），风险 `standard`，提交。页面显示红色错误条：`指定 Bot c-bot 不具备该任务要求的能力/风险资格；不会降级成自动匹配或 prefer (错误码 TARGET_NOT_ELIGIBLE)`；没有显示「已指派」。见 [04-dispatch-invalid-direct.png](04-dispatch-invalid-direct.png) |
| 统一派单：合法 direct 成功并回显 | 选择待处理工作项「真机不合格点名」、匹配方式「指定 Bot」、目标「小周」（b-bot），真实点击「指定派单」。页面显示 `实际负责人：小周（b-bot）`；工作项状态从 pending 变 `in_progress`。API 新 Run `run-dr-1a62b6fd-58cf-4928-8437-e3b0fe1870a4` 为 `running`、owner/bot=b-bot、configVersion=1、真实 DSH 子会话 `0ae2a763-1265-428c-84c6-e8eb2edd9b04`；scheduler-audit succeeded 4→5、total 5→6。见 [05-dispatch-direct-success.png](05-dispatch-direct-success.png) |
| 统一派单：auto 实际负责人 + 新配置生效 | 切回「自动匹配」，选待处理工作项「真机指定派单」与风险 `quick`；此时 DOM 中已无「指定执行 Bot」下拉，输出了自动匹配说明。点击「自动派单」，页面显示 `实际负责人：快修（界面验收）（c-bot）`，工作项变 `in_progress`。API 新 Run `run-dr-4f12e030-c579-4154-b2c0-785d33f10ff2` 为 `running`、bot=c-bot、configVersion=2、真实 DSH 子会话 `4f4e5182-d46c-404e-8164-576f5f31dcb9`——刚才在 UI 保存的 v2 配置用于新 Run。见 [06-dispatch-auto-success.png](06-dispatch-auto-success.png) |
| 从未绑定 Bot 首次新建主会话 | 在消息页 a-bot 行点「开始对话」：真实发起预留→宿主创建→回填，打开新的项目任务会话并跳到空白对话；API 出现 active 绑定 `bmb-cb6a8277… / a-bot / sessionId=session-1ae14a01… / dshSessionId=session-e2aa0370… / generation=1`。返回消息页 a-bot 行变「继续对话」；再点「继续对话」后 binding 完全不变（同 id/同 session/同 DSH/同 generation），确认复用原会话。 |
| 项目成员与 PM 任职页 | 项目组出现子页 `概览 / 看板 / 决策 / 成员与 PM 任职 / 文档 / 时间线`。成员页列出在任 PM、说明与每名成员。真实点击非 PM 成员任命、真实点击「任命为 PM」全流程见 §2。 |

## 2. 真实 UI 测试暴露并修复的问题

### 2.1 成员页首次进入整块面板崩溃（P0 级真机缺陷）

- **真机表现**：在浏览器里从其它页点进「成员与 PM 任职」后，整个项目工作台内容消失；DSH 页面仍显示选中「项目工作台」。后续重新打开无法恢复。Chrome Runtime console 捕获：
  `TypeError: Cannot read properties of null (reading 'appointments') at ControlTab`；
  `slot entry crashed in 'main': TypeError: Cannot read properties of null (reading 'appointments')`。
- **根因**：`ControlTab` 首次渲染时 Control Room 数据 `data` 初始为 `null`；新增的 `page === 'members'` 分支直接读取 `data.appointments`（其它会访问数据的页面已有 null guard）。原 UI 合同测试只测了 data 已到达的分支，未覆盖首次 render。
- **修复**：`page === 'members' && data && h('section', …)`。
- **回归**：`ui-client.test.mjs` 新增「成员与 PM 任职页在 Control Room 首次加载(data=null)时不崩溃」；覆盖 null 首帧不抛错 + data 到达后显示成员和「任命为 PM」按钮。真实浏览器 reload 后再次打开保留的成员页，正常显示在任 PM 与成员列表。见修复前的错误文本记录及修复后的 [07-appointment-invalid-truthful-error.png](07-appointment-invalid-truthful-error.png)、[08-appointment-a-bot-active.png](08-appointment-a-bot-active.png)。

### 2.2 403 业务前置错误被 UI 统一误报为「没有权限」

- **真机表现**：在成员页点尚无主会话的 b-bot「任命为 PM」，后端正确拒绝且 PM 未变，但旧前端只显示 `控制台: 没有权限执行该操作。`，用户无法知道是缺主会话。
- **根因**：控制 HTTP 层将 `MISSING_PREREQUISITE` 映射为 403；`errorText` 对任何 403 无条件替换为 `error.forbidden`，丢掉后端真实 message/code。
- **修复**：`errorText` 仅对真正权限类 403（PERMISSION_DENIED/FORBIDDEN/无业务码/UNKNOWN/HTTP_*）使用统一的本地化无权限文案；有明确业务码的 403 显示真实 message 与错误码。真正 PERMISSION_DENIED 行为保持。
- **真实 UI 复验**：reload 后再次点 b-bot「任命为 PM」，页面显示 **`新 PM 候选没有可用的主会话；先打开/恢复其主会话再任命 (错误码 MISSING_PREREQUISITE)`**，appointment 仍只有 a-bot 当前任职未变化。见 [07-appointment-invalid-truthful-error.png](07-appointment-invalid-truthful-error.png)。UI 合同测试新增 errorText 回归，最终 25/25 通过。

### 2.3 打开第二个 Bot 主会话时 UI 复用了另一个 Bot 的空白会话

- **真机表现**：先把 a-bot 点「开始对话」建立并绑定主会话（它是一个尚未发过言的 blank DSH 会话）。之后把 a-bot 任命为 PM，再在消息页让原默认 PM Bot（此时为普通成员）点「开始对话」；页面红色错误：
  `宿主会话已创建，但绑定回写未确认：目标 DSH 会话已属于其他成员/执行会话，不能用于此 Bot 主绑定 (错误码 CONFLICT)`。
- **后端行为正确且诚实**：complete 拒绝把已有归属的 DSH 会话覆盖给另一个 Bot；client 发 abort 将本次 provisioning 退休，原 a-bot 绑定/会话不变；消息页恢复「尚未开始对话」。控制面新增 binding `…generation=2,status=retired,sessionId=null,dshSessionId=null` 作为失败预留记录。
- **根因**：`runtime.createBotSession` 先调用 `uiWorkspace.connectWorkspace(workspaceId,{agentPreset:'project-task'})`。真实 DSH 文档与源码说明该 API 会按 catalog 顺序复用工作区里第一个 eligible blank；a-bot 的主会话尚未发言，所以被返回给默认 PM Bot。旧 UI 测试替身 `connectWorkspace` 永远返回新 ID，未模拟复用语义。
- **修复**：`createBotSession` 优先调用宿主客户端服务 `sessions.create({workspaceId,agentPreset:'project-task'})`，显式新建专属 DSH 会话，不再调用会复用 blank 的 connectWorkspace；仅当旧服务无 sessions.create 时才兼容回退，回写仍由服务端凭据校验。
- **真实 UI 复验**：reload 后再次点原默认 PM Bot「开始对话」成功：新 active 绑定 `bmb-0d1a9eb0… / generation=3 / sessionId=session-fc8117a7… / dshSessionId=session-a18d483d…`；新项目会话行 `Bot主会话-pm:…`（kind=bot，因为该 Bot 当时是普通成员），打开真实空白对话无报错；旧 retired generation2 与更早 retired generation1 记录仍保留。UI 测试替身同时改为记录真实语义并新增回归：当 connectWorkspace 会返回别的 Bot 的 blank 时，必须走 sessions.create 生成全新 ID，uiConnectCalls=0、他人绑定不变。最终 UI 25/25 通过。

## 3. 真实 PM 任命/恢复闭环

对象均为上述隔离项目，最终已恢复默认 PM：

1. 初始：默认 `pm:proj-1d…` active generation=1（`project-default`），a-bot 为普通成员且刚建立自己的主会话。
2. UI 合法任命 a-bot：`appointments` 出现 `a-bot active generation=2, appointedBy=panel-user`；旧默认 PM generation=1 `ended`；旧 kind=pm 行 ended 且原 DSH ID 保留；a-bot 主会话/binding 保持 active；`botSessions` 只列 active 主会话 a-bot（另外的 Run 不列入）。UI 显示「在任 PM：a-bot」，a-bot 行变「当前 PM 在任」。见 [08-appointment-a-bot-active.png](08-appointment-a-bot-active.png)。
3. 旧默认 PM 作为普通成员通过 UI 重新建立自己的新主会话（§2.3 修复后成功），UI 成员页该默认 Bot 行重新有「任命为 PM」。
4. UI 再任命原默认 PM：API `appointments` 最终为默认 Bot active generation=3、a-bot generation=2 ended、默认 Bot generation=1 ended；a-bot 仍是 active 普通成员（appointments=[]）并保有自己的 active 主会话与 binding；默认 PM 拥有新 active 主会话 binding generation=3。UI 回到「在任 PM：pm:proj-1d…」，默认 PM 当前 PM，a-bot 显示成员 + 任命按钮。见 [09-final-messages-restored.png](09-final-messages-restored.png) 的最终消息页：默认 PM 第一行 bound，a-bot 第二行 bound，其余未绑定。
5. 说明：原 kind=pm 对话的 DSH 历史仍保存在 DSH/旧行；恢复默认 PM 后它的主会话是新建立的普通 Bot 主会话，不强行复活旧 PM 权限。该变更只发生于测试隔离项目。

## 4. 本轮验证后的自动化结果

- `node workbench/tests/e2e/ui-client.test.mjs`：**25/25 pass**（原 23 + 成员页 null 首帧崩溃 + sessions.create 显式新建/不复用 blank 回归；errorText 断言并入原纯函数用例）。
- 全量 unit 见交接文档/最终运行记录（后端本轮未改逻辑，只改 client + UI 测试）。
- 实际截图均为自有 headless Chromium 的 viewport 截图，不含地址栏/token；文件在本目录。

## 5. 仍保留的限制

- 本轮为 headless Chromium 真实 DOM/事件/网络/截屏验证，不是用户桌面的原生 DSH 桌面窗口；未验证真实鼠标指针/原生侧栏窄屏/不同 DPR 下的排版。1440×1000 下四入口、表单、成员页与回显均清晰可用；窄屏仍建议专用响应式回归。
- 真实模型子会话页面仍通过 DSH 的子智能体列表与数据库、HTTP API 验证；未把子智能体页面内容作为本报告断言（DSH 对直接读取子会话要求父地址）。
- 真实生产项目、完整发布周期、完整实现→QA→发布的真实业务闭环仍未做；本报告只覆盖隔离项目的真实浏览器操作。
