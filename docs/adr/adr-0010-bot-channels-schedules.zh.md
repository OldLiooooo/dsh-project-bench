# ADR-0010：Bot 频道 / 群聊 / 日程（Channels, Group Chat & Schedules）

> **2026-12-21 状态更新（ADR-0019）**：Accepted v1 不变；§4/§8 的两处修订由 [ADR-0019](adr-0019-design-baseline-adoption-and-amendments.zh.md) D2 正式采纳。任务书里的「修订」措辞现引用 ADR-0019，不再由任务书单方面改本 ADR。

- 状态：Accepted（v1，2026-12-19）
- 关联：ADR-0009（Bot 工程控制与记忆）§9/§23/§26
- 目标代码：`workbench/domain/schedule.js`、`workbench/storage/chat-repositories.js`、`workbench/application/chat-service.js`、`workbench/host/control-plane.js`、`workbench/host/control-http.js`、`workbench/client.js`

## 1. 背景

ADR-0009 只落地了 Bot 的「记忆 + 工程控制 + 主会话绑定」，没有多 Bot 交流与时间驱动能力。Tobs 级能力（Bot 名册、群聊、日程）此前被明确列为范围外；本 ADR 定义最小可用的**项目内频道/群聊 + 日程**子系统，为后续唤醒真实 Bot 会话提供数据与调度基础。

## 2. 目标与非目标

**目标（v1）**
- 项目内创建频道：`group`（群聊）、`direct`（单聊）、`topic`（主题讨论）。
- 频道成员（Bot / 人 / PM），消息追加（不可改），@提及与唤醒目标计算。
- 日程：一次性（`once`）与 cron（`cron`）日程，按 `next_run_at` 触发，把提示词作为消息投递到频道并幂等记录运行。
- 全部操作通过 `control-plane` 用例，落 SQLite + 事件；可在控制台操作。

**非目标（v1）**
- 不接外部 IM（飞书/企微/钉钉等）。
- 不自动推进交付状态（聊天/日程只能产生消息与唤醒事件，不能代替证据晋级）。
- 不在本切片内真正拉起 DSH 会话执行唤醒（唤醒目标与事件先落库，宿主适配层在后续切片接入；见 §8）。
- 不做群聊富媒体、线程树、已读回执。

## 3. 数据模型（schema v15）

| 表 | 用途 | 关键列 |
|---|---|---|
| `bot_channels` | 频道 | `id` PK、`project_id`、`kind`(group/direct/topic)、`name`、`purpose`、`status`(active/archived)、`created_by`、`created_at`、`updated_at` |
| `bot_channel_members` | 频道成员 | `(channel_id, member_type, member_id)` PK；`member_type`(bot/human/pm)、`member_id`、`role`(owner/member)、`joined_at` |
| `bot_messages` | 追加式消息 | `id` PK、`project_id`、`channel_id`、`sender_type`(bot/human/system)、`sender_id`、`content`、`mentions_json`、`reply_to`、`created_at` |
| `bot_schedules` | 日程 | `id` PK、`project_id`、`name`、`channel_id`、`bot_id`、`prompt`、`kind`(once/cron)、`cron_expr`、`run_at`、`timezone`、`status`(active/paused/completed/cancelled)、`next_run_at`、`last_run_at`、`created_by`、`created_at`、`updated_at` |
| `bot_schedule_runs` | 日程触发记录（幂等） | `id` PK、`project_id`、`schedule_id`、`due_at`、`fired_at`、`message_id`、`status`(fired/skipped/error)、UNIQUE(`schedule_id`,`due_at`) |

索引：`bot_messages(project_id, channel_id, created_at)`、`bot_channels(project_id, status)`、`bot_schedules(project_id, status, next_run_at)`。

**v16 增补表**：`bot_wake_pending`（Bot 回复回流待处理：dsh_session_id、bot_id、channel_id、source_message_id、consumed_at）、`bot_channel_reads`（频道已读游标：`(channel_id, member_type, member_id)` PK + last_read_at / last_read_message_id）、`bot_messages(project_id, channel_id, reply_to)` 线程查询索引。

**v17 可靠性增补**：`bot_wake_pending` 增加 `state`（queued/in_flight/consumed/failed）、`delivered_at`、`error`——同一 Bot 主会话串行处理唤醒，回复只归 in_flight 源消息（解决多频道并发串台）；新增 `bot_outbox` 事务发件箱（`dedupe_key` 唯一），日程/消息唤醒先持久化，DB 提交成功后才调用宿主 Agent（回滚不重复唤醒）。

## 4. 语义

> **2026-12-21 修订（[ADR-0019](adr-0019-design-baseline-adoption-and-amendments.zh.md) D2）**：本节与 §8 的语义按以下口径执行——**分发、收件、最终回复、任务完成分开记账**（`sent`/`fired` 不代表送达或成功）；**取消按第一条文字认领**（之后到达的取消按 ADR-0016 归属/待核对处理）。

### 4.1 频道与成员
- 创建频道默认创建者为 owner（若为 bot 则同时加 bot 成员）；重复 `direct`（同两人）返回已有频道（可按 `ensureDirectChannel` 扩展，v1 正常创建）。
- 成员 `member_type`：`bot`（必须在 BotRegistry 中存在，或离线时逻辑校验）、`human`、`pm`。
- 消息仅允许成员发送（`human` 可在项目层无成员限制时由控制面补齐？v1：发送者若是 bot 必须在频道成员内；human/system 直接允许）。

### 4.2 消息与唤醒（@mention）
- 消息追加写 `bot_messages`，同时追加事件 `message/post`。内容长度 1..8000，空消息拒绝。
- `mentions` 为显式数组（bot_id 或 @显示名，服务端规范化去重）。
- 唤醒目标计算（纯函数 `resolveWakeTargets`）：
  - `direct`：唤醒另一成员（若是 bot）；
  - `group`/`topic`：唤醒被 @ 的 bot 成员；未被 @ 不群发；已暂停/归档频道不唤醒；
  - 发送者自身不唤醒。
- 唤醒只追加事件 `channel/wake`（payload 含 `channelId/messageId/targets`），**不**直接创建 Run 或改交付状态。

### 4.3 日程
- 创建：`kind=once` 需 `runAt`（ISO 时间）；`kind=cron` 需 `cronExpr`（5 段：分 时 日 月 周；支持 `*`、`*/n`、`a-b`、列表）。
- `next_run_at`：once=`runAt`；cron=`nextCronOccurrence(cronExpr, now)`（UTC，最小粒度分钟；找不到（如 2/30）返回 null → 创建拒绝）。
- `tickSchedules(db, now)`：取 `status='active' AND next_run_at <= now`；对每条在事务内：
  1. 以 `(schedule_id, due_at)` 唯一约束插入 `bot_schedule_runs`，已存在则跳过（幂等）；
  2. 若有 `channel_id`，写一条 `system` 消息（内容=`prompt`，sender_id=`schedule:<id>`）并触发唤醒目标 `[bot_id]`（记 `channel/wake`）；
  3. once → `status='completed'`，`next_run_at=NULL`；cron → `last_run_at=due_at`，`next_run_at=nextCronOccurrence(..., due_at)`；
  4. 追加事件 `schedule/fired`。
- 暂停/恢复/取消：`paused` 不触发；恢复时重算 `next_run_at`（若已过期则从 now 起算）；`cancelled/completed` 终态。

### 4.4 权限与边界
- 创建/发送/日程管理是控制面的人操作（`/control`，auth required，peer 准入由宿主保证）。
- Bot 不能在聊天里改交付状态或接受高敏记忆提案；聊天只产出消息/唤醒事件。
- 所有写入走事务；事件走既有 events 追加表。

## 5. 接口契约（`POST /control` actions）

| action | 参数 | 返回 |
|---|---|---|
| `create-channel` | `{ name, kind?, purpose?, members?: [{memberType,memberId,role?}] }` | `{ channel }` |
| `add-channel-member` | `{ channelId, memberType, memberId, role? }` | `{ member }` |
| `post-message` | `{ channelId, senderType, senderId, content, mentions?, replyTo? }` | `{ message, wakeTargets }` |
| `list-messages` | `{ channelId, limit?, before? }` | `{ messages }` |
| `create-schedule` | `{ name, botId, prompt, kind?, cron?, runAt?, channelId?, timezone? }` | `{ schedule }` |
| `pause-schedule` / `resume-schedule` / `cancel-schedule` | `{ id, now? }` | `{ schedule }` |
| `tick-schedules` | `{ now?, limit? }` | `{ fired, skipped, schedules }` |

`GET /control-room` 快照新增：`channels`（含成员数/最近消息时间）、`schedules`；`metrics` 等既有字段不变。

## 6. 控制台 UI（v1）

控制台新增两块：
- **频道 / 群聊**：新建频道（名称/类型）；频道列表（点击切换）；当前频道消息列表；发送消息（可选 @Bot，多选转 mentions）；显示唤醒目标提示。
- **日程**：新建日程（名称、频道、Bot、提示词、once/cron + 时间/cron 表达式）；日程列表（状态、下次触发时间、暂停/恢复/取消）；「触发到期日程」按钮（调用 `tick-schedules`）。

## 7. 事件与审计

新增事件 kind：`channel/create`、`channel/member-add`、`message/post`、`channel/wake`、`schedule/create`、`schedule/fired`、`schedule/paused`、`schedule/resumed`、`schedule/cancelled`。

## 8. 后续切片

1. ~~宿主唤醒适配器~~（v1.1 已实现，`host/wake-adapters.js`）：`channel/wake` → 找到目标 Bot 的 active 主会话（`sessions.kind='bot'`）→ 通过 `ctx.agents.get(dshSessionId).followup/send` 投递频道消息；无主会话/无活 Agent 记录 `channel/wake-delivery` 失败原因，不阻断聊天。**Bot 回复自动回流频道**仍属后续（当前 Bot 对话在 DSH 主会话里，可手动/后续 hook 写回 `sender_type='bot'`）。
2. ~~定时器~~（v1.1 已实现，`host/control-hooks.js::tickSchedulesAll`）：默认每 60s 扫描到期日程并 `tickSchedules`（幂等）；随插件卸载清理。
3. **IM 适配器契约**（v1.2 已实现，`integrations/im-bridge.js`）：定义 `parseInbound/formatOutbound/sendOutbound` 契约与 `createIMBridge`（inbound 建/复用频道并按人投递消息、outbound 格式化发送）；测试用假适配器验证。**真实厂商连接器**（飞书/企微/钉钉等）需要平台凭据、事件订阅与公网回调，仍由部署方实现 adapter。
4. ~~线程 / 已读回执 / Bot 回复回流~~（v1.2 已实现，schema v16）：`bot_messages.reply_to` 线程扁平化（回复回复归到根）+ `list-thread`；`bot_channel_reads` 已读游标 + `mark-read/list-reads/unread-count`；`bot_wake_pending` + `session/event assistant/message` 钩子把 Bot 回复写回频道线程（`sender_type='bot'`, `reply_to=源消息`）并消费 pending；控制台支持「回复/取消回复/已读展示」。
5. 富媒体、日程失败重试与告警、外部 IM 平台特定鉴权/签名校验。

## 9. 验收（v1）

- 单测覆盖：频道/成员/消息/唤醒（direct/group/@/非成员/归档）、cron 计算、once/cron 触发与幂等、暂停/恢复/取消、HTTP action、快照字段、schema 迁移。
- 全量回归 0 fail；`check-doc-counts` 同步。
