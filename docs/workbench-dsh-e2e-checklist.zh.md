# Workbench × DSH 真机验收清单（ADR-0009 端到端）

> 沙箱内只能跑假宿主/单测；本清单用于在真实 DSH 面板里完成端到端验收（§19 DoD、§26 #2）。
> 仓库内对应的假宿主合同测试：`workbench/tests/unit/dsh-host-contract.test.mjs`。

## 0. 准备

1. 确认插件已链接到当前 profile：`workbench/` 通过 `cordis.patch.yml` 加载（`@local/dsh-project-workbench`）。
2. 改过 host/client 代码后重启实例：`node workbench/scripts/dev-instance.mjs restart`（或重启 DSH 桌面）。
3. 准备一个已初始化项目（`.project/project.db` 存在），打开 Workbench 面板。

## 1. 面板加载（Control Room / Bot 记忆）

- [ ] 面板顶部出现「控制台」「Bot记忆」两个页签，点击不报错、不白屏。
- [ ] 「控制台」显示：产品目标、Bot 团队、交付单元、Worktree 绑定、工作项、派单、状态异常、待决策、Token 指标卡片。
- [ ] 首次进入时若 DB 为空，显示空态提示（不是 JS error）。
- [ ] 浏览器/宿主 DevTools 无未捕获异常、无 401/403 循环。

## 2. Bot 注册与对话会话

- [ ] 控制台 Bot 团队填 ID/领域/任务类型/风险 → 「注册 Bot」；列表出现该 Bot，来源显示「项目」。
- [ ] 勾选「写入 profile 全局 Registry」再注册另一个 Bot → 列表显示「全局」；新建另一个项目打开面板，该 Bot 也出现（profile 级共享）。
- [ ] 在项目内注册与全局同 id 的 Bot → 来源显示「项目」、名称/能力被项目覆盖；不要出现两份同名 Bot。
- [ ] 点 Bot 行的「打开对话」：新开该 Bot 主会话，能正常发消息；数据库 `sessions` 有 `kind='bot'`、`context_json.botId` 对应、`dsh_session_id` 与页面会话一致。
- [ ] 关闭后重新点「打开对话」：复用/更新同一条 Bot 主会话（不重复新建多条 active bot 会话）。

## 3. Bot 记忆注入与压缩刷新（§9.4）

- [ ] 在「Bot记忆」页下拉选中 Bot，能列出 `soul/core/notes/*` 条目；编辑 soul 写入保存成功并有版本历史。
- [ ] 新开一个该 Bot 的任务/主会话，首轮 system prompt 含「【Bot 长期记忆 · 本项目】」与 soul/core 正文。
- [ ] 会话内再改写 core（或用 `memory_write` 工具写 notes），同会话后续轮次**不**变（快照冻结），但记忆页出现变更提示。
- [ ] 让会话触发上下文压缩（长对话/手动压缩），压缩结束后：
  - `bot_session_memory` 对应行 `refreshed_at` 更新、`rendered_hash` 变化；
  - 下一轮 system prompt 使用新正文。
- [ ] 归档 soul：新会话不再注入其正文；记忆页仍可查看历史版本。
- [ ] 高敏类别提案（security/architecture/acceptance/product-decision/project-convention）在主会话里无法接受（`PERMISSION_DENIED`），只能人在面板批准。

## 4. 控制台闭环（§7/§8/§12/§13）

- [ ] 新建目标 → 新建交付单元（选目标）→ 目标进度显示 0/1。
- [ ] 新建工作项（选交付单元）→ 列表出现。
- [ ] 给交付单元绑定真实 git worktree：路径/分支/baseline/授权 glob → 单元显示「已验证」；未授权路径或非 git 目录显示「未验证」。
- [ ] 推进 implementation：active → complete 需要已验证 worktree；缺事实时按界面提示补 Worktree 或事实 JSON 后可推进。
- [ ] 验收 passed 后修改当前 SHA（或换新提交）→ 控制台显示「验收 stale（证据已失效）」，对账出现 `stale-evidence` 异常，且不能标记合入。
- [ ] 派单：选 Bot/单元/工作项/风险/DSH Session → 返回 Run；同幂等键重复点不产生第二条 Run。
- [ ] 待决策：点「批准推荐」/「驳回」后决策移出队列；重复对账不产生重复待决策。
- [ ] 「运行对账」后异常列表与 open 数量正确；已自动修复项不再显示为 open。

## 5. 失败与恢复

- [ ] 重启 DSH 后：Bot 注册（全局+项目）自动恢复；Bot 记忆版本与快照仍在；待决策/异常/交付状态不丢。
- [ ] 手动改坏 `bot-profiles.json`（非 JSON）后重启：项目仍能打开（全局 Bot 为空，不阻断），日志有降级提示。
- [ ] 归档/恢复记忆、`maintenance rebuild-fts` 后检索仍可用。

## 6. 验收记录

- 日期 / DSH 版本 / 插件版本 / 执行人：
- 通过项：__ / __
- 失败项与复现步骤（附会话 id / 时间线事件 / DB 查询结果）：
- 备注（环境、权限、数据）：
