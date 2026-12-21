# ADR-0005：PM 轮换 —— 把「永生会话」换成「可交接的职位」

> **历史文档（2026-12-21 归档）**：本文属于 Bot 化之前的 v1 设计或实施记录，不再作为现行设计、验收或实现依据；仅作历史追溯。现行设计以 [ADR 索引](../../adr/README.md)（ADR-0009 起）为准，文档地图见 [docs/README.md](../../README.md)。

> 状态：**已实现，待真机验证** · 2026-12-09
> 影响面：`host/pm-rotation.js`（新）、`host/tools/pm-rotation-tools.js`（新）、`host/project.js`（`bindPmSession`）、
> `host/session-hooks.js`（`handlePmCreated`）、`host/context.js`（L0 轮换提示 + L2 交接注入）、`host/store.js`（注释）、
> `presets/project-office.md`、`cordis.patch.yml`（persona）、`roles/pm.md`（未改，见 §4）
> 关联：ADR-0004（上下文被自己的工具撑爆）、ADR-0003（失败状态 / 租约）
> 参考实现：[淋雨家工作台 §五 换会话与归档](file:///C:/Users/oldap/Documents/luanyujia-workbench/02-会话定位与跟随/五-换会话与归档.md)、[§四 防串台](file:///C:/Users/oldap/Documents/luanyujia-workbench/02-会话定位与跟随/四-防串台.md)

---

## 0. 一句话结论

PM 不该是一个**永不结束的会话**，而应该是一个**职位**：职位只有一个，但在任的会话可以换。
换的时候写一份交接、旧会话归档、新会话首步读交接——于是「上下文会满」不再等于「失忆」。
本 ADR 把这个轮换做成插件的原子操作，并保证**任意时刻恰好一个 active PM**。

## 1. 背景

### 1.1 问题（实测）

lumio 的 PM 会话 `session-bdbd31d7…` 跑了 **978 轮 / 9 天 / 3183 步**：

| 指标 | 值 |
|---|---|
| 真实上下文（`inputTokens + cacheReadTokens`）中位数 | **44.3 万 token** |
| p90 / max | 68.9 万 / 80.0 万 |
| 超过 30 万 token 的步数 | 2459 / 3181（77%） |
| compaction 次数 | 8（每次 shadow 30–47 万 token，摘要只留 1.2–2.9 万字） |

ADR-0004 已经把「撑爆上下文的工具输出」堵住，但那只是把水位压低，**没有改变「会话必须永生」这个前提**。
只要会话不能换，就一定会再涨回去，而每次 compaction 都要砍掉 95% 的对话。

更糟的是 `bindPmSession` 原来的行为：换 PM 时只把旧行标 `ended`，**没有任何交接**。
于是「换人 = 失忆」，实践中没人敢换，PM 只能硬撑——这正是 CE 里说的 constraint drift 温床。

### 1.2 关键约束（先确认，再设计）

| 约束 | 事实 | 影响 |
|---|---|---|
| Host 插件不能创建顶层会话 | `ctx.subagents.startActivation` 只能拉子会话；`ctx.agents.create` 需要 owner 上下文；真正「新建顶层会话」的是 UI 侧 `uiWorkspace.connectWorkspace` / `sessions.create` | 插件只能做「交接 + 让位 + 归档」，**换人这个动作要用户在面板点「进入 PM 对话」触发** |
| `workspaceRegistry.archiveSession(id, {stopActivity})` 在 Host 可用 | `.runtime/dsh-workspace`，服务名 `workspaceRegistry`，插件本来就注入了它 | 能做**真归档**（从侧边栏消失），而不只是改名 |
| 会话状态受 DB 触发器约束 | `guard_sessions_status_*` 只放行 `active/done/failed/interrupted/ended` | 加 `'archived'` 要改触发器 + 迁移 → 对在跑的 117MB 库是不必要风险（见 §4） |
| 交接文档必须能被新 PM 自动读到 | 现有 L2 只给「在办切片/活跃会话/待决策/最近事件」，**不读交接** | 要在 `buildL2` 的 PM 分支加交接注入 |

## 2. 决策

### 2.1 轮换点在 `bindPmSession`（唯一入口）

新 PM 一绑定，就在同一个事务里：

1. **把仍是 active 的旧 PM 行标 `ended`**（并写 `context_json.archived = true`、`supersededBy`）；
2. **保证恰好一个 active**：`WHERE kind='pm' AND status='active'` 全量扫，逐个让位；
   两个新 PM 并发绑定时以后提交的为准（事务内 check-then-write，不会两个都 active）；
3. **写交接**：优先用 PM 自己用 `session_rotate_pm` 写过的那份（判断标准：它的 `updated_at`
   ≥ 上一任 PM 的 `started_at`）；否则**自动生成**一份确定性交接（见 2.2）；
4. **留痕**：`session/end`（`archived:true, reason:'pm rotated', supersededBy`）+ `session/handover`（from/to/docId/rotation）+ 新 PM 行 `context_json.handoverDocId`。

返回额外带 `archivedPrevious: [{id,name,dshSessionId}]` 与 `handover: {docId,version,source}`。

### 2.2 没有交接就自动生成（关键兜底）

参考实现的原话是「**没有交接的换会话 = 记忆断档**」。所以不能「没写就不换」——
那样用户临时想换人会被卡住；也不能「没写就硬换」——那就是失忆。

做法：从项目库**确定性推导**一份交接，内容不是模型自述：

```
## 当前状态（由项目库确定性推导，不是自述）
- 阶段 / 进度（已验收 x/y）/ 在办切片数 / 阻塞数
- 活跃任务会话（名字 + 角色 + 存活状态 + 静默多久）
- 待决策（标题 + 问题摘要）
## 上一任 PM 的话（下一步 / 卡点 / 用户最新指令）   ← 只有 PM 写了才有
## 接手须知
```

存为 `documents` 里 `logicalKey = 'handoff/pm-handover'` 的 `handoff` 文档，
每轮换写**新版本**（沿用「文档只增不改」的既有不变量）。

### 2.3 旧 PM 在 DSH 侧真归档

`handlePmCreated` 拿到 `archivedPrevious` 后异步调
`workspaceRegistry.archiveSession(dshSessionId, {stopActivity:true})`，失败只 `warn` 不阻断。

为什么必须做：只改 DB，旧会话还挂在侧边栏里，用户下次点进去就在一个「工具面已关闭」的死 PM 里接着聊。
参考实现把它列为「手工会漏的三处」之首。

为什么可以立即执行（不延迟）：归档的是**上一任**，不是本会话，不存在「自己停自己」的问题。
（参考实现里「会话自己归档自己」需要延迟 + 重试，我们没有那个场景。）

### 2.4 `session_rotate_pm` 工具（PM 专用）

```
session_rotate_pm({ handoff, reason? })
  → 写交接 + session/rotate 事件 + rotation 计数（project_meta['pm.rotation']）
  → 返回 next[]：去点「进入 PM 对话」；不要继续派活
```

**不创建新会话**（Host 做不到，见 §1.2），语义是「交接并让位」。

### 2.5 可发现性：三处提示 + 一个按钮

| 位置 | 内容 | 预算 |
|---|---|---|
| L0（每步，PM 专属） | 「轮换：上下文吃紧或要换模型时，用 session_rotate_pm(handoff) 交接让位——旧 PM 自动归档，新 PM 首步读交接。」 | ~60 token（L0 实测 188/400，有余量） |
| persona（system 头） | 【轮换】段：不要硬撑到压缩后失忆；交接必须写下一步/卡点/用户指令 | 不进 2k 预算 |
| L2（新 PM 首步） | 交接正文置顶，出现交接时**让出「最近事件」预算** | ≤700 字符（`HANDOVER_PREVIEW_MAX`） |
| **PM 会话输入框下方按钮** | 「交接换人」；上下文 ≥70% 变琥珀、≥85% 变红并显示百分比 | — |

**为什么必须进 L0**：lumio 实测里 PM 在上下文快满时的反应是「赶工派活」
（推理里连续 8 次 *"My context is nearly exhausted"*），而不是交接。它不会主动想起「我可以换人」。

#### 2.5.1 面板按钮（用户不需要记 prompt）

用户的原话是「我记不住 prompt」。所以把轮换做成**一键**：

```
点击「交接换人」
  → ① POST /rotate-pm           写交接（当前状态由项目库推导 + 一句说明），**不归档**
  → ② runtime.createPMSession   建新 PM 会话 —— session/created 钩子在这一步绑定并归档旧 PM
  → ③ POST /pm                  幂等补齐绑定（钩子可能晚于这里）
  → ④ openSession(新会话)        界面直接切过去
```

**为什么 ① 不归档**：如果「写交接」和「建新会话」之间失败，当前 PM 必须还在——
否则 `wakePm` 找不到人，任务会话的回执全部投递失败。归档只发生在 ②（`bindPmSession`）。

**压力怎么来的**（`pm-rotation.js` 的内存观测 + `snapshot.buildSnapshot` 回传）：

| 事实 | 来源 | 为什么这样拿 |
|---|---|---|
| 真实上下文 tokens | `session/event` 的 `assistant/message.data.usage`：`inputTokens + cacheReadTokens + cacheWriteTokens` | 只算 `inputTokens` 会小两个数量级（ADR-0004 踩过：中位数从 600 变成 44 万） |
| 模型窗口 | `session/event` 的 `request/context.data.contextWindow` | 每个 provider 不同，不能写死 |
| 不落库 | 进程内 `Map`，LRU 64 | 每步都变的值写 SQLite 是纯写放大；重启后第一步就重算 |
| 不走 client 投影 | `contextPressure` 投影是 `wire.summary === false`，不在会话列表快照里 | 面板组件拿不到，只能由 Host 算好随 `/snapshot` 给 |

没有窗口时**不报警**（`percent` 为 undefined → level `ok`）：宁可少报，不要拿一个猜的百分比吓人。

### 2.7 交接改由 PM 自己写（10 节模板）

第一版交接是**服务端从项目库生成**的（阶段/进度/在办切片/活跃会话）。实测用户判定「太简陋」——
因为真正让下一个 PM 接得住的七节（§1 用户硬约束、§2 未兑现承诺、§4 依赖链、§5 已作废结论、
§7 决策史、§8 已知坑、§10 不要做）**项目库推不出来**，只有当前 PM 有上下文。

所以改成**两阶段**：

| 阶段 | 谁做 | 做什么 |
|---|---|---|
| ① 请求 | 面板 → `POST /rotate-pm {action:'request'}` | 给当前 PM 发一条消息：用 `session_rotate_pm` 按 10 节模板写交接，写完停手 |
| ② 写作 | **PM** | 调 `session_rotate_pm(sections…)`，交接文档版本 +1 |
| ③ 换人 | 面板（客户端） | 轮询/SSE 看到 `snapshot.handover.version` 变大 → 建新 PM → 绑定 → 打开 |

- **超时 3 分钟**没等到新版本就收手并提示：绝不在 PM 没写交接时把人换掉。
- **PM 不在线**（`delivered:false`）立刻报错，提示先唤醒。
- **兜底** `action:'handover'`：PM 已死时服务端按同一模板写一版「只有自动事实」的交接
  （§1/§9/§10 显示「未写」并打警告）——目的是「至少不失忆」，不是替代 PM。

模板结构、每节由谁提供、注入策略见 [PM 交接模板](../../implementation/pm-handover-template.zh.md)。
注入侧：L2 只放 §0/§1/§2/§9/§10 摘要（实测 565 字符）+ `doc_get` 指针；
有交接时切片/会话各只列 3 条，实测 L2 = 458 token、总计 975，不降级。

## 3. 备选与取舍

| 方案 | 为什么不选 |
|---|---|
| 让 PM 永生 + 加记忆插件（`pm_notes` / dsh-memoir） | 治标：稀释比例只降不消失；而且「跨树失联」「工具面污染」这些结构问题一条都没解 |
| 自动轮换（压力到阈值就换） | 参考实现明确写「**不该**看到压力就换」——压缩能扛住就不该换；而压力数字对活跃会话是滞后的（projcache 落后好几分钟），拿它当闸门会误拦。所以只做**提示**，不做自动触发 |
| 用新状态值 `'archived'` | 要改 DB 触发器 + 迁移（见 §4） |
| 插件自己创建新顶层会话 | Host 侧没有这个 API |
| 交接写成 `slices.current_handoff` 字段 | 那是切片级 800 字摘要，PM 是项目级的；且会被 L2 的 400 字截断二次伤害 |

## 4. 后果

**正面**
- 「换人 = 失忆」变成「换人 = 读一篇交接」。上下文吃紧时有明确出路，不必硬撑到压缩。
- 任意时刻恰好 1 个 active PM；旧 PM 从侧边栏消失 → 用户不会点进死会话继续聊。
- 交接是**确定性事实 + PM 自由文本**两层，即使 PM 什么也没写，新 PM 也知道「在办什么、谁在跑、卡在哪」。
- 交接文档同时是「换人接手」与「复盘素材」。

**负面 / 风险**
- **状态值仍是 `ended`**（不是 `archived`）：DB 的 `guard_sessions_status_*` 触发器只放行
  `active/done/failed/interrupted/ended`，加新值要 DROP + 重建触发器并迁移。对用户那个 117MB、
  正在被 DSH 打开的项目库，这是一次没有回报的风险。归档语义改由
  `context_json.archived` + 事件 `payload.archived` 承载 —— 可查、可审计，只是不能用
  `WHERE status='archived'` 一把查。
- `archiveSession` 在 headless/CLI（没有 `workspaceRegistry`）会失败，只 `warn`：
  DB 已让位、工具面已关，但侧边栏那条会话还在（用户重启后可能看到）。这是**已知降级**。
- 新 PM 的「首步」依赖 `pendingFullInjection`；若新 PM 创建时 hook 没跑（极端竞态），
  交接要等下一次 compression/切片变化才注入。缓解：`session/created` 与
  `resolveActor` 的兜底登记都会 `markSessionStartInjection`。
- 角色卡 `roles/pm.md` **没加**轮换条款：它实测 290/300 token，加一句会截掉「红线」的尾部
  （ADR-0004 时踩过）。改为 persona + L0 + 工具描述三处承载。

## 5. 验证方式

1. **单测（已完成，`pm-rotation.test.mjs` 8/8；全量 219 用例 0 失败）**：
   - 首次绑 PM 不生成交接、只有 1 行；
   - 换 PM：旧行 `ended` + `context_json.archived=true` + `supersededBy`，恰好 1 个 active；
     事件 `session/end{archived:true,reason:'pm rotated'}` 与 `session/handover` 齐全；
   - 没写交接 → 自动生成，含进度/在办切片/活跃会话/接手须知；
   - PM 写过新鲜交接 → 用它的（自由文本保留，不被覆盖）；
   - L2 注入交接且总注入 ≤2000；
   - 同一 DSH 会话重复绑定幂等（不把自己归档）；
   - `session_rotate_pm`：写交接 v1→v2（只增不改）、`session/rotate` 事件、`pm.rotation` 计数、缺 handoff 报 INVALID；
   - `archiveDshSession`：无服务/未知会话降级不抛；`ACTIVE` 错误带 `stopActivity` 重试一次；
   - **端到端**：`session/created` 触发后真的调了 `archiveSession(上一任)`，且新 PM 首步 L2 含交接；
   - **复活**：用户切回一条曾被归档的 PM 行时，`context_json.archived` / `supersededBy` 必须被清掉（否则面板会把它当已归档），同时它会把当前 PM 让位——任意时刻仍只有一个 active。
1b. **面板按钮（已完成）**：`POST /rotate-pm` 写交接 + `session/rotate` 事件（`source: panel-button`）、**不归档**；无 PM 时 409；同一交接文档再点一次进 v2（只增不改）。压力读数：`ok/warn/critical` 三档、无窗口不报警、缓存写计入真实上下文；`/snapshot` 带 `pmPressure`，且非 PM 会话的 usage 不污染 PM 读数。
2. **真机（未做，需重启后）**：在 lumio 调 `session_rotate_pm` → 面板点「进入 PM 对话」→ 断言
   (a) 旧会话从侧边栏消失；(b) 新 PM 首步 L2 含「PM 交接」与交接正文；
   (c) DM 里 `SELECT COUNT(*) FROM sessions WHERE kind='pm' AND status='active'` = 1。
3. **回放（未做）**：用 lumio 会话日志，模拟在 seq 19300（上下文 60 万）触发轮换，
   对比「不轮换（当时实际发生：丢指令 + 自己动手）」与「轮换后新 PM 读到交接」的行为差异。

## 6. 与 ADR-0004 的关系

ADR-0004 治「同一个会话内部」的问题（工具输出撑爆 + 压缩后角色卡不重注入）；
ADR-0005 治「会话本身」的问题（不该永生）。
两者互补：0004 让上下文长得慢，0005 让上下文满了也有出路。
`pm_notes`（ADR-0004 §2.4 的 P2 项）在 0005 落地后**优先级进一步下降**——
因为跨会话的连续性已经由交接文档承载，不再需要「每步注入用户指令」这一层。
