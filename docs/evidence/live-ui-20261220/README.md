# Workbench 真机 UI 验证报告（2026-12-20）

> 推送前整理注（2026-12-22）：本目录的 6 张旧截图含已掩码的账号、本地路径等个人界面信息，仅保留在本地，未提交到公开仓库；下文截图文件名只作本地证据索引。

## 环境

- 插件：`@local/dsh-project-workbench`（`workbench/` 源码 link）
- 实例：隔离开发实例 `.devhome` 的 `web` profile（真实 DSH Host + client bundle，端口 52999）
- 浏览器：Chrome（远程调试 CDP，真实 UI 点击/输入/截图）
- 桌面端：`~/.dsh/profiles/desktop/package.json` 已包含 `@local/dsh-project-workbench` 的 link 与 bundles 条目；本次未重启桌面端（避免中断当前会话），需完全退出 DSH 重开后加载本次修复。
- 真实 Git：`git version 2.56.1.windows.1`（临时仓库 `.tmp-real-git/repo`，2 次提交）

## 通过项

### 1. 面板加载
- 侧栏「项目工作台」入口正常，面板 8 个页签（概览/看板/会话/文档/决策/时间线/Bot记忆/控制台）均渲染，无白屏/异常。
- 截图：`01-control-room.png`

### 2. 控制台真实操作闭环（UI 点击/输入）
- 注册 Bot `ui-bot`（支付领域/implement/standard）→ Bot 团队列表出现，来源「项目」。
- 新建目标「充值可消费」；新建交付单元「充值验收」；新建工作项「实现充值」。
- 新建频道「支付值班」→ 加入 `ui-bot` 成员 → 发送 `@ui-bot 看下退款`（@ 提及）。
- 新建日程「每日巡检」（once，runAt 过期，投递频道「支付值班」）→ 点「触发到期日程」→ 日程 `completed`，频道出现 system 消息「检查昨晚构建」。
- 同源 API 复核：`bots:["ui-bot:project"]`、`goals:["充值可消费"]`、`channels:["支付值班(2)"]`、`schedules:["每日巡检:completed"]`、消息列表含 human 消息与 system 日程消息。
- 浏览器控制台/网络：重载后无 4xx/5xx，无未捕获异常。

### 3. Bot 记忆页
- Bot 下拉自动加载已注册 Bot（不再手输）。
- 写入 soul v1 → 页面列出 `soul v1`；打开后 textarea 可编辑（human 可写 soul）。
- 面板修改正文 + 摘要 → 「写入新版本」→ 版本历史出现 `v2 · 面板编辑验证`，内容更新。
- 截图：`02-bot-memory-edit.png`
- `/bot-memory` write 带 `state=verified, reviewedBy=panel` → 200，返回 `state=verified, reviewedBy=panel`。

### 4. 打开 Bot 对话（真实宿主会话）
- 控制台 Bot 行点「打开对话」→ 新开「项目任务会话」并跳转；后端 `botSessions` 出现 `Bot主会话-ui-bot`，绑定 `dshSessionId`。
- 截图：`03-bot-chat-session.png`

### 5. Worktree 绑定 + 带事实推进 + 派单（UI）
- 新建交付单元「UI Worktree 单元」→「Worktree 绑定」填真实 git 仓库路径/分支 master/授权 `a.txt,b.txt` → 单元显示 `worktree 已验证`。
- 点「推进」→ implementation active → 目标选 complete 再推进（默认 facts JSON 含工作树绑定）→ `实现 complete`。
- 派单卡片选 Bot/单元/工作项 + DSH Session ID → 派单成功；后端 `runs` 出现 1 条 `queued` Run（worktree=true）。
- 截图：`04-worktree-dispatch.png`

### 6. 真实 Git 新提交 → 验收失效（实时宿主 + API）
- 真实仓库首次提交 `8281fa7e…`：绑定 verified（branch master, allowedScopeVerified=true）→ implementation active/complete → verification passed → `effectiveVerification=passed`，`verifiedPassed=1`。
- 真实第二次提交 `da5b9e78…`：执行对账 → 自动刷新单元 `worktree.headSha=da5b9e78…`，产生 1 条 `stale-evidence` 异常，`effectiveVerification=stale`，总览 `verifiedPassed=0`。

### 7. 等价路径租约互斥（实时宿主 + API）
- 另一单元以 `repo\.` 等价路径绑定 verified → implementation complete。
- 派单（不同幂等键）→ 返回 `LEASE_HELD`：租约被原 `repo` 路径的持有者持有（规范路径 key 生效）。

### 8. 验收标准完整覆盖（实时宿主 + API）
- 单元带 `c1/c2` 两条验收标准，仅提交覆盖 c1 的证据 → 返回 `MISSING_PREREQUISITE: verification=passed 有 1 条验收标准未被证据覆盖`。

## 真机测试发现并修复的问题

1. **Bot记忆页 soul 被只读**：面板以 human 身份操作，soul 仅人可写，旧实现却禁用编辑/保存。已改为 human 可编辑 soul。
2. **`/bot-memory` write 未转发 `reviewedBy`**：导致 `state=verified` 永远 400。已转发 `confidence/reviewedBy/reviewedAt/statusReason`，并补单测。
3. **派单卡片旧提示文案**：仍写「当前界面未提供 worktree 绑定表单」，已更新为指向「Worktree 绑定」。

## 修复后复验（2026-12-20 追加）

重启隔离实例并在 Chrome 重新进入面板：

- **Bot记忆自动加载**：切到 Bot记忆页，无需点刷新即显示 `soul`、`notes/*` 条目（`AUTO_LOAD_SOUL true`）。
- **面板新建记忆**：在「新建记忆条目」填 `notes/ui-new` / 摘要 / 正文 → 点「新建记忆」→ 条目出现在列表；同源 API 读回 `{path:'notes/ui-new', content:'这是通过面板新建的记忆内容'}`。
- **新建交付单元关联目标**：交付单元新建行新增「关联目标（可选）」下拉；选择「充值可消费」创建「关联目标单元」后，目标行显示 `实现 0/1`，`goal.deliveryUnitIds` 包含新单元。
- 截图：`05-memory-create.png`、`06-goal-linked-unit.png`

## 自动化验证

- 单元测试：**396 tests / 396 pass / 0 fail / 0 skipped**（当前环境 git 可用，原 skip 的 git 用例已实际执行通过；不含既有 `criteria.test.mjs` 沙箱限制）。
- UI 契约测试：`node workbench/tests/e2e/ui-client.test.mjs` → **13/13 PASS**。
- `check-doc-counts` PASS、`check-role-cards` PASS。

## 复现

```powershell
# 隔离实例（.devhome 已安装插件）
node workbench/scripts/dev-install.mjs check --home .\.devhome --profile web
node workbench/scripts/dev-instance.mjs restart --home .\.devhome --force
# 打开输出的 URL 即可看到「项目工作台」面板
```

桌面端安装：`~/.dsh/profiles/desktop/package.json` 已配置 `@local/dsh-project-workbench: link:...` 且在 `dsh.profile.bundles` 中；完全退出 DeepSeek Harness（含托盘）后重新打开即可加载最新代码。
