# ADR-0017 / ADR-0018 容量协调与恢复保护：实现与定向测试证据

日期：2026-12-20 · 执行：capacity-recovery-engineer · 范围：离线合成项目 + 临时目录内 SQLite 共享账本，不联真实供应商/生产库。

## 做了什么

新增（untracked）：

- `workbench/application/capacity-service.js` — 跨项目共享容量协调器（共享 SQLite 账本）。
- `workbench/application/recovery-service.js` — 恢复保护只读判定、实例/恢复代次账本、一致备份清单、显式 copy/move/recover/archive/upgrade、库外外部动作日志与幂等键、对账可观察性、脱敏导出、只读 trace 回放。
- `workbench/storage/adr17-18-ledger.js` — 两本共享账本的 DDL 与可重入迁移（未改 `host/schema.js`、未改 `storage/schema.js`）。
- `workbench/application/capacity-service.d.ts`、`workbench/application/recovery-service.d.ts` — 公共契约类型。
- `workbench/tests/unit/adr17-capacity.test.mjs`（21 测试）、`workbench/tests/unit/adr18-recovery.test.mjs`（14 测试）。

对现有文件的最小改动：

- `workbench/host/registry.js` — 每次 `open/ensure` 先判恢复访问；只读时返回 SQLite `readOnly` 句柄（不迁移、不 bootstrap、不写 project.json）；`listProjects` 增 `readOnly / timersAllowed / autoPublishAllowed / access`；`projectAccess()`、`invalidate()`、`ensure`/`updateProjectJson`/`migrateLegacyStore` 只读拒绝；控制账本已配置/存在时登记实例（冲突→只读）。
- `workbench/host/db.js` — `ProjectDb(file,{readOnly:true})` 只读句柄；`tx/setMeta/appendEvent` 只读抛 `PROJECT_READ_ONLY`；打开 schema 版本高于本构建抛 `SCHEMA_TOO_NEW`；事件映射补 `causationId/correlationId/traceId`，`appendEvent` 支持 `traceId` 别名。
- `workbench/host/control-hooks.js` — 只读项目不跑 `reconcileAll`（含到期决策/合并）、不触发 `tickSchedulesAll`；恢复后未显式授予 `timers` 不跑日程；返回 `skippedReadOnly / skippedNoTimerGrant / failed / errors`，单项目失败不清零。
- `workbench/host/usage-meter.js` — 缺 usage 的回合记 `unknownTurns`、`usageComplete=false`，不并进已知 token 的 0；`aggregateByChannel` 汇总 `unknownTurns/usageComplete`。
- `workbench/storage/locator.js` — `resolveProjectDatabase` 增 `recovery / readOnly / timersAllowed`。
- `workbench/storage/events.js` — 新增 `queryTrace(db, traceId)` 只读按项目+traceId 升序回放（追踪键只关联，不作幂等键）。

未改：ADR 状态（仍“建议，待评审”）、`host/schema.js`、`storage/schema.js`、`client.js`、`project.js`、`store.js`、`wake-adapters.js`、`workspaces/`、`pm-tools/evidence` 等其他 agent 文件。

## 定向测试（实际运行）

```
node --test --test-isolation=none workbench/tests/unit/adr17-capacity.test.mjs   # tests 21 / pass 21 / fail 0
node --test --test-isolation=none workbench/tests/unit/adr18-recovery.test.mjs   # tests 14 / pass 14 / fail 0
```

回归：

```
db.test.mjs                   tests 34 / pass 34 / fail 0
api.test.mjs                  tests 17 / pass 17 / fail 0
usage-meter.test.mjs          tests 5 / pass 5 / fail 0
control-plane-wiring.test.mjs tests 7 / pass 7 / fail 0
adr-v2-governance.test.mjs    tests 14 / pass 14 / fail 0
acceptance.test.mjs           passed=21 failed=0 skipped=0 · RESULT: PASS
```

## 覆盖对照

- Q1：两共享槽总占用≤2；A 饱和时 B 在 A-1 完成后的首个可用轮次获槽，A-3 等待，下一轮回到 A；项目内优先级；只读 C 用独立只读池不受饱和影响；前台保留槽只给交互通道；渠道退避/最大次数暂停/人工恢复，其它渠道和项目不受影响；项目暂停仅影响所在项目新工作。
- Q2：独占环境（测试库/端口）单所有者；等待环境不预扣推理槽；过期占用不释放、不能开始新尝试、续租后可继续，显式归还后等待者获槽；无自动删除 API。
- Q3：`requestId`（逻辑请求，幂等）≠ `attemptId`（真实尝试，重试新计费）；重复回执 duplicate、冲突回执 conflict 均不改计数；乱序/迟到只补明细；rpm/tpm 滑动窗口与 retryAfterMs；软阈值只通知一次、硬阈值/磁盘不足只阻塞新开销；缺用量 → `usageState=unknown`、`tokens=null`、`unknownAttempts`、`usageComplete=false`、保留预估占用不回落 0；`stop_requested → stopping → stopped`，超时 `stop_unknown` 保留占用；本地 host/children 停止≠provider 停止；结果已产生但 stop_unknown 不自动释放；人工 `resolveStopUnknown` 需 reviewer+evidenceRef；成功/取消竞态只结算一次并区分 late cancel / external result after cancel；续租/释放/开始/结算/接管校验 ownerEpoch；重启占用保持、`recoverAfterRestart` 列占用；账本 v2 > 本构建 v1 拒写。
- T06：恢复标记/损坏标记/归档/实例冲突 → registry 只读句柄，ProjectDb 与 SQLite 双重拒绝写入；control-hooks 只读项目不 open 去对账/不触发日程；单项目失败 → `failed/errors`，其它项目 `ok` 照常。
- R1：复制新 ID、仅导入选定文档/Bot 模板（公开字段），不继承 sessions/leases/私有记忆/主会话绑定/审批/日程/发件箱/派单/频道消息/事件；同名独立目录与同仓两个 worktree 项目身份、绑定、记忆、日程互不串用。
- R2：T0 备份→T1 外部完成/在途→T2 恢复：新 `recoveryEpoch = 账本旧代次+1`（清单内篡改的 999999 无效），再次恢复旧快照继续 +1 不回退；控制账本不在快照目录；旧代次/旧 ownerEpoch 回执与发起被拒并留痕；已完成 `operationId` 不重放（attempts 数不变），摘要变化 `OPERATION_CONFLICT`；in_flight 不得直接再发；`unknown`/账本缺失仍未知不重发；`not_happened + intentStillValid` 仅标 `eligible_for_retry`，必须显式再申请；`externalCallsMade=0`；completed vs not_happened 冲突保留已完成事实；分级开放 `read → tasks:confirmed → timers → auto_publish`，旧实例未排除时 `OLD_INSTANCE_NOT_EXCLUDED` / `GRANT_ORDER_VIOLATION`。
- R3：`runMigrationWithFault` 在 v18 副本第 4 条 exec 注入故障→数据行完整、可读、版本仍 18；同副本重跑→19、`verifyMigration.ok`、行数一致不增行；`upgradeProject` 干跑故障/干跑成功不 apply/apply 三态均原库可证；apply 前备份保留且为 v18；脏数据（同工作项两条未决预占）列 `duplicate_inflight_reservation` 并阻断；`schemaCompatibility`/`assertSchemaWritable`/`ProjectDb` 打开 v20 库均拒绝 `SCHEMA_TOO_NEW`。
- R4：`VACUUM INTO` 一致快照包含 WAL 中已提交事件；清单记录 sha256/integrity/schema/计数/文档/附件哈希快照/额外附件缺失标记/Git HEAD+脏改动保护/外部水位/notIncluded；缺附件 `ok=false, missing=[...]`、篡改附件或数据库 `mismatched`；完整备份耗时/reviewer/不可恢复区间；非 Git 目录可完整；Git 项目目标未检出记录提交→`gitVerified=false` 不称完成，克隆到记录提交后 verified；未提交改动只登记保护。
- T39：归档只读、列 pending/reclaimable/retained、`deleted=[]`、不删用户工作树/缓存/历史/备份、容量协调器暂停项目；移动需 `confirmProjectId`，记录旧新路径与租约清理，未排除旧实例→只读/unknown，带 reviewer+evidenceRef 排除→新路径可写，recoveryEpoch 不因移动改变。
- T43：`recordReconcileSource` 每源保留 lastSuccess/lastAttempt/error；失败或未知源使 `totals.anomalies=null`（不显示 0 异常）、`unknownSources/failingSources/anomaliesKnownSources` 单列；错误脱敏；脱敏导出不含记忆/对话/日程 prompt/发件箱/凭据/密文，只留计数与状态；审计 payload 脱敏；`replayTrace` 只读、按项目隔离、不写库、零外部动作。

## 已知边界 / 未接线（留给 lead 与后续工单）

- 协调器与恢复服务目前是**可独立调用的服务模块 + registry/control-hooks 接线**；尚未把 `unified-dispatch`、PM 工具、日程 tick 内部的实际推理入口改成强制走 `capacity-service.reserve/beginAttempt`（那些文件不在本次允许编辑范围）。因此“所有入口都已接入后宣称硬上限”的前置条件尚未成立，容量账本现为可测试的准入内核。
- 实例登记与绑定冲突依赖控制账本：`createRegistry(ctx, {controlDir, instanceId})` 或环境变量 `PROJECT_WORKBENCH_CONTROL_DIR` / `PROJECT_WORKBENCH_INSTANCE_ID`，或默认 `<DSH_HOME>/storages/workbench-control/control.db` 已存在。恢复标记（`<root>/.project/recovery.json`）始终生效，不需要配置账本。默认不自动创建控制账本以避免污染现有单机测试/用户目录。
- 恢复代次、外部动作日志保存在控制账本（默认与容量账本同在 `$DSH_HOME/storages/workbench-control/` 或显式 `controlDir`）；备份清单只记水位。跨机器无共同协调者不在本次范围。
- 外部动作核对只消费调用方提供的检查结果（不直接查宿主/频道/Git/部署）；重放与补回执不产生外部调用。Git 恢复只核实 HEAD，不自动 clone/checkout/重放未提交改动。
- `copyProject` 导入的 Bot 模板只保留公开字段（清空 legacy 主会话、凭据）；`botTemplates` 指 `project_bots` 行，不含记忆绑定。
- 脱敏导出函数在 `recovery-service.buildRedactedExport`，尚未挂到 `host/export.js` 的 HTTP/CLI 导出入口或面板；`export.js` 未改。
- `usage-meter` 只对“已记录回合但 usage 缺失”标 unknown；会话从未采样仍是“无样本”，沿用原语义（0 样本 ≠ 未知回合）。
- 备份/恢复只针对项目库 + 清单列出的附件 + project.json；宿主会话、频道正文、远端部署、账本明细不在快照内（清单 `notIncluded` 明示）。
