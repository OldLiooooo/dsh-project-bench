# DSH 工作台插件 · 平台缺陷清单（S4 增补，26 条）

> **历史文档（2026-12-21 归档）**：本文属于 Bot 化之前的 v1 设计或实施记录，不再作为现行设计、验收或实现依据；仅作历史追溯。现行设计以 [ADR 索引](../../adr/README.md)（ADR-0009 起）为准，文档地图见 [docs/README.md](../../README.md)。

> 编制时点：2026-11-29 03:1x（Asia/Shanghai）。
> 分档依据：对交付的实际破坏程度（第一档直接阻塞 -> 第四档长期隐患）。
> 逐条字段：表现 / 根因 / 后果次数 / 是否已修 / 建议修法。
> 状态口径：未修 = 清单未记载任何修复；已修 = 有明确 PR 与验收；部分修 = 相关子问题已修但主问题仍在；流程规避 = 工具未改但有可执行绕法。
> **v2（2026-11-29）**：本插件仓（`workbench/`）内 7 条均有修复提交（commit `fe3eb32`，v6.7）；按现有证据，#1/#2/#3 可判已修，#4/#18/#22/#23 为部分修复，仍有残留缺口：
> #1 / #2 / #3 / #4 / #18 / #22 / #23。其余条目属于 lumio 仓工具（`tools/engineering/`）或派单流程，
> 不在本仓修复范围 —— 逐条归属见文末「归属划分」。
> 与既有报告的关系：C:\Users\oldap\Documents\lumio-checkpoints\workbench-plugin-issues-s3-20261127.md 现为 17 条（v1 #1-#12 / v2 #13-#14 / v3 #15-#17）。本清单是 S4 增补批次，共 26 条，其中部分条目与既有 #8/#10/#11/#16/#17 同型（见文末「与既有报告的对应关系」）。本文可直接贴进 issue。

---

## 状态速览

| # | 档 | 缺陷 | 后果次数 | 是否已修 |
|---|---|---|---|---|
| 1 | 一 | crossScope 收工误报（合并带入被算本会话改动） | ~15 | **已修**（fe3eb32） |
| 2 | 一 | slice_scopes 空 -> inScope=0 -> 任何改动判越界 | ~6 切片 | **已修**（fe3eb32） |
| 3 | 一 | rejectFinish 同时结束会话 + 收回工具集 | 11 会话 | **已修**（fe3eb32） |
| 4 | 一 | crossScope 与 off/declare 策略判定顺序错误 | 1 误判 | **部分修**（fe3eb32） |
| 5 | 二 | merge-pr.mjs 不读 mergeable / 不查冲突 -> dryRun 假阳性 | >=3 | 未修 |
| 6 | 二 | checker.mjs 走 fs 遍历，不读 git ls-files | 今晚多次 | 未修 |
| 7 | 二 | ai-finish 写死 tier:'gate'，永不产 -code check-run | 12/16 PR | 已修 |
| 8 | 二 | check-runs.mjs 不容错 BOM | 1 | 未修 |
| 9 | 二 | evaluateReleaseEvidence 按调用时工作树解析 EV 路径 | 1 | 未修 |
| 10 | 三 | WI 作用域不支持 glob / 花括号 | 2 | 未修 |
| 11 | 三 | WI 模板缺 "- 允许修改范围：" -> 硬校验失败 | 1 | 未修 |
| 12 | 三 | ai-finish 默认分支名与实际不符 -> BRANCH_MISMATCH | 4 | 未修 |
| 13 | 三 | 新工作树缺 node_modules -> 假红 | 5 | 未修 |
| 14 | 三 | RESUME_TIER_MISMATCH 阻止换档重跑 | 1 | 未修 |
| 15 | 三 | PowerShell 文件写入的 BOM 问题 | 4 | 未修（流程禁用） |
| 16 | 三 | coordination.test.mjs 的 Windows EPERM 竞态 | >=2 | 未修 |
| 17 | 三 | WI 编号并发抢号 | 3 | 未修 |
| 18 | 三 | 租约切片级独占，发布 + 实现同切片冲突 | 2 | **部分修**（fe3eb32） |
| 19 | 四 | ai-finish 不调用 merge-pr.mjs，交付链无强制串联 | 长期 | 未修 |
| 20 | 四 | 工具只证明「有证据」，不证明「证据充分」 | 长期 | 未修（不可完全机械化） |
| 21 | 四 | EV 回写滞后一个 PR | 长期 | 未修 |
| 22 | 四 | sessions.failure_detail 截断在 500 字符 | 1+ | **部分修**（fe3eb32） |
| 23 | 四 | frozen 文档单向终态，无法追加版本 | 长期 | **部分修**（fe3eb32） |
| 24 | 四 | checker 不比对两处 data_owned | 长期 | 部分修 |
| 25 | 四 | merge-pr.mjs 不校验 check-run 名字/档位 | 长期 | 未修（已登记） |
| 26 | 四 | 本地 main 落后导致「旧版工具」假故障 | 3 | 未修（流程可绕） |

---

# 第一档：直接阻塞交付（不修，会话无法完成收工或交付）

## 1. crossScope 收工误报 —— 今晚最严重的问题

- 表现：会话完成工作并合并 PR 后，调用 session_finish_task 被拒，报「改动了其它切片声明的作用域」，但列出的文件该会话并未改动。
- 根因：host/scope.js 的 diffWorkspaceSnapshots 用「session baseline 时的整棵工作树快照」对比「收工时的整棵工作树快照」做 git diff：
  - 不区分「本会话手工写的」与「git merge --ff-only 带进来的」；
  - baseline 拍在会话启动时，而会话期间 main 可能前进了几个提交；
  - 于是整次合并带入的文件全被算成「本会话改动」。
- 后果次数：约 15 次。每个做合并的发布会话必然失败一次，重试无用（rejectFinish 已经结束会话），成果只能靠「PM 知悉 + 以远端为准」处置。
- 是否已修：已修（fe3eb32）。diffWorkspaceSnapshots 按 HEAD 差异剔除上游文件；plugin-fixes.test.mjs:74 为直接回归测试。残留：同路径本地改动也可能被剔除。
- 实测证据链（agent-243 复刻）：
  ```
  baseline.allTree=72a330f -> 收工时 allTree=fb8db8f
  diff 含整个 PR !69 的合并内容
  worktree == HEAD 逐字节相等，仍未改
  ```
- 建议修法：baseline 取「会话启动时的 origin/main」而非本地 HEAD；或对 git merge/ff 产生的变更按提交归属过滤（只算 session 自己产生的 commit）。

## 2. slice_scopes 为空 -> inScope 恒为 0 -> 任何改动都判越界

- 表现：切片从未声明过写作用域时，收工校验报 changed=40, inScope=0, outOfScope=12, crossScope=28。
- 根因：scope_declared=0 -> verifiable=false -> 「片内」永远是空集，所以无论写什么都会落到「别人声明过 -> crossScope」分支。
- 后果次数：约 6 个切片（B2 批 A、B2 批 B、sqlite、0007、治理、B3 返工）因此收工失败。
- 是否已修：已修（fe3eb32）。validateFinish 对未声明作用域仅记录、不拦截；failure.test.mjs:1285 直接覆盖该路径。关键缺口：PM 侧有 slice_scope 工具，但派单时不声明就永远不会有 —— 这是「派单流程」与「平台机制」之间的缺口。
- 建议修法：verifiable=false 时不应参与 crossScope 比对（与 outOfScope 允许降级的处理保持一致），或派单时强制要求声明作用域。

## 3. rejectFinish 同时结束会话 + 收回工具集

- 表现：session_finish_task 被拒后，session_task_report / doc_write / project_status 全部报 unknown tool。
- 根因：拒绝路径先执行 session/end + 释放租约，再抛错。
- 后果次数：11 个会话因此以 status=failed 结束（成果本身无损），无法二次提交收工。
- 是否已修：已修（fe3eb32）。task-tools.js 的 rejectFinish 路径改为只留痕并保留会话与租约；failure.test.mjs:729 是直接测试。
- 建议修法：拒绝时不结束会话，允许带着 acceptedOutOfScope + 理由重试。

## 4. crossScope 与 off/declare 策略的判定顺序错误

- 表现：项目 scopePolicy 已是 declare，但 agent-249 报告「默认 strict，acceptCrossScope 无论如何都无效」。
- 根因：它读到的是 project.json 里没有该字段的旧快照（scope_policy get 实测返回 declare）。本质是配置读取路径不一致：scope_policy 工具读一处、scope.js 读另一处，两边可能不同步。
- 后果次数：1 次误判，导致它建议「切到 declare」—— 而它已经在 declare 上，方案无效。
- 是否已修：部分修复（fe3eb32）。只增加 scopePolicyInfo / pm、task-tools 的 source 标记，读取路径与策略判定顺序未改；failure.test.mjs:1276 仅覆盖旁路，未直接覆盖真实读取与判定路径。
- 建议修法：统一配置读取入口；策略字段缺失时以 scope_policy get 为准，不以旧快照为准。

---

# 第二档：假红 / 假绿（污染判断，比直接报错更危险）

## 5. merge-pr.mjs 不读 mergeable、不查冲突 -> dryRun 假阳性

- 表现：PR 实际 mergeable=false、git merge-tree 有 5 个冲突，但 merge-pr.mjs --dry-run 返回 {"ok": true, "problems": []}。
- 根因：evaluateMergePreconditions 全文 grep mergeable / can_merge_check / 冲突检测零命中。
- 后果次数：至少 3 次。agent-239 明说：「如果按 PM 交代『dryRun 通过了就正常合并』，会在 PUT merge 处失败，并误判成权限问题」。后来靠人工 git merge-tree 兜住。
- 是否已修：未修。这是今晚最危险的一条：它会让任何不额外加检查的人误以为可以合并。
- 建议修法：加 MERGE_CONFLICT 检查（git merge-tree 或 Gitee API 的 mergeable），并加反例测试。

## 6. checker.mjs 走 fs 遍历，不读 git ls-files

- 表现：同一棵树，干净检出 839 files，主工作树 849 files，差 10 个。
- 根因：checker.mjs 用 fs 递归遍历，把主工作树里未跟踪的工作台导出物（apps/web/next-env.d.ts、tsconfig.tsbuildinfo、prd-*.md ×7 等）也数进去。
- 后果次数：今晚多次被误导 —— 一直以为是别人改了文件，实际是计数口径不同。agent-249 明说：「验收请在干净检出跑，或用 839 口径」。
- 是否已修：未修。
- 建议修法：用 git ls-files 或 git status --porcelain 过滤未跟踪文件。

## 7. ai-finish 写死 tier:'gate'，永不产 -code check-run

- 表现：DEC-004 §3 要求「PR 必须有 engineering-gate-code 且 success」，但全仓无任何地方发布该名字。
- 根因：ai-finish.mjs:352-357 写死 tier: 'gate'；check-runs.mjs:86 的 checkName() 只在 tier !== 'gate' 时才拼 -code 后缀。
- 后果次数：DEC-004 的一条硬前置从未可满足。PR !70 自己就是例证（只有 neutral 却已合并）。16 个 PR 里 12 个无 -code 记录。
- 是否已修：已修。用户批准 A（改文档向工具对齐），DEC-004 §3.1 + AGENTS.md 已改（PR !75/!76，tools/ 零改动，agent-260 验收通过）。
- 建议修法：无需再改工具；后续只需按对齐后的文档执行。

## 8. check-runs.mjs 不容错 BOM

- 表现：Unexpected token ﻿，JSON 解析失败。
- 根因：PowerShell Out-File -Encoding UTF8 写入 BOM，check-runs.mjs 直接 JSON.parse。
- 后果次数：1 次（agent-239）。任何用 PowerShell 生成 check-run 报告的人都会踩。
- 是否已修：未修。
- 建议修法：JSON.parse(text.replace(/^﻿/, ''))。

## 9. evaluateReleaseEvidence 按「调用时工作树」解析 EV 路径 -> PR 自己新增的 EV 找不到

- 表现：EVIDENCE_MISSING，明明 PR 里有 EV 文件。
- 根因：evaluateReleaseEvidence() 把 --evidence 相对调用时工作树的 root 解析成绝对路径再 statSync。而 EV 通常是 PR 自己新增的文件，在合并前的工作树里不存在。
- 后果次数：1 次（agent-249 合并 PR !71 时）。它必须先在 .tmp 里建一个「已含该 EV」的工作树才能跑 dryRun —— 等于要先解冲突才能合并，而解冲突本身又需要合并权限。
- 是否已修：未修。
- 建议修法：支持「从 PR 分支读 EV」或「接受 EV 的 git blob sha」。

---

# 第三档：流程摩擦（每次只耗一轮，但累积很重）

## 10. WI 作用域不支持 glob / 花括号

- 表现：SCOPE_OUTSIDE 判定 18 个文件越界。
- 根因：scopeAllows() 只做精确/前缀匹配，不展开 glob。另外 parseWorkItemScopes 把整行所有反引号内容都当路径，带括号说明会 WORK_ITEM_SCOPE_MISSING。
- 后果次数：2 次（B2 批 A、agent-178），其中一次伴随 18 文件重列。
- 是否已修：未修。
- 建议修法：支持 * / {a,b}，或至少在 WI 模板里写明「必须精确路径」。

## 11. WI 模板缺 "- 允许修改范围：" -> ai-finish.mjs:43 硬校验失败

- 表现：WORK_ITEM_SCOPE_MISSING，交付第一步就退出。
- 根因：新建 WI 时如果没带这一行，ai-finish 直接拒绝。
- 后果次数：1 次（WI-20261128-027）。agent-263 按 git status 实测 26 个文件补写了精确路径，并主动声明「这是发布会话补的，请验收独立裁定」。
- 是否已修：未修。
- 建议修法：WI 模板默认带这一行（哪怕是空的）。

## 12. ai-finish 默认分支名与实际不符 -> BRANCH_MISMATCH

- 表现：ai-finish 推导 codex/wi-<ID>-finish，实际分支带 -b3-finish / -b3-rework / -dec4-criterion 后缀。
- 根因：分支名推导逻辑只认固定前缀模式，不认 LUMIO_DELIVERY_PREFIX 之外的后缀。
- 后果次数：4 次，每次都要补 --branch（约 10 分钟/次）。
- 是否已修：未修。
- 建议修法：允许 LUMIO_DELIVERY_PREFIX 之外的后缀，或从当前分支名反推。

## 13. 新工作树缺 node_modules -> tsc / vitest 找不到 -> 假红

- 表现：verify --tier=code 报 2 步 FAIL（web-typecheck / web-test）。
- 根因：隔离工作树里没跑 pnpm install。
- 后果次数：5 次，每次都是重跑 pnpm install --frozen-lockfile 即绿（约 10 分钟/次）。
- 是否已修：未修。
- 建议修法：verify.mjs 检测 node_modules 缺失时给明确提示，而不是报「tsc 不是内部命令」。

## 14. RESUME_TIER_MISMATCH 阻止换档重跑

- 表现：ai-finish 首次在 --tier=gate 失败后，想换 --tier=code 重跑被拒。
- 根因：续跑档位校验不允许变更档位。
- 后果次数：1 次（agent-257），只能在同一档位重跑。
- 是否已修：未修。
- 建议修法：明确提示「失败后可换档」，或允许 --force-tier。

## 15. PowerShell 文件写入的 BOM 问题（4 次）

| # | 事故 | 会话 |
|---|---|---|
| 1 | Set-Content -Encoding UTF8 给无 BOM 文件加 BOM | agent-168 |
| 2 | Out-File 给 check-runs 报告加 BOM | agent-239 |
| 3 | Set-Content 同时给一个文件加 BOM、给另一个去 BOM | agent-240（首版提交混入 5 个 BOM-only hunk） |
| 4 | Get-Content/Set-Content 往返破坏中文 UTF-8（cp936，1386 个私用字符，不可逆） | 早期会话 |

- 表现 / 根因：Windows PowerShell 文本 cmdlet 的 -Encoding UTF8 与默认 Get-Content 解码会静默改变 BOM 与中文编码。
- 后果次数：4 次（约 20 分钟/次，含返工）。
- 是否已修：未修（流程层面已禁用）。
- 建议：仓库文件一律用 Node 或 git cat-file + git apply 改写，禁用 PowerShell 文本 cmdlet。

## 16. coordination.test.mjs 的 Windows EPERM 竞态

- 表现：rename 临时目录 claims.json 被占用 -> gate 档随机红。
- 根因：Windows 上文件句柄未及时释放导致 rename 撞 EPERM。
- 后果次数：至少 2 次（agent-259、agent-263），重跑即过，该文件不在改动集内。
- 是否已修：未修。
- 建议修法：加 retry 或改用 mkstemp。

## 17. WI 编号并发抢号（3 次）

- 表现：两个切片同时用 WI-20261128-021 / 022。
- 根因：各自「全 ref 扫描」时对方还没落盘（022 是 20:11 扫空、20:42 才出现）。
- 后果次数：3 次，每次要 PM 裁定谁改号（约 30 分钟/次）。
- 是否已修：未修。
- 建议修法：编号由工具统一分配（ai-finish 时或 WI 创建时），不靠人扫。

## 18. 租约是切片级独占，发布 + 实现同切片冲突

- 表现：写作用域被其它会话持有。
- 根因：租约按切片独占，同一切片上同时开实现会话与发布会话会互锁。
- 后果次数：2 次（B2 批 B、0007，约 30 分钟/次）。实现会话完成代码后无法收工，因为 PM 派的发布会话抢了租约。
- 是否已修：部分修复（fe3eb32）。schema.js 的 migrateV6、leases.js 与 orchestration.js 的 spawnTaskSession 已改为按「切片×通道」独占；plugin-fixes.test.mjs:115 直接覆盖新库，48MB 存量库迁移缺原始日志、仍待回归。
- 建议修法：派单流程避免同切片双会话；或租约改为按「发布 / 实现」分型而非切片独占。

---

# 第四档：设计缺陷（不会立刻破坏交付，但长期是隐患）

## 19. ai-finish 不调用 merge-pr.mjs，交付链无强制串联

- 表现 / 实测：ai-finish.mjs 全文仅一处注释提及 merge-pr.mjs，全仓无脚本以子进程调用它。
- 根因：交付链的两个工具各自独立，没有代码级串联。
- 后果次数：长期隐患 —— 「一定会走受控合并」没有代码保证，只能靠会话自觉。
- 是否已修：未修。
- 建议修法：ai-finish --pr 成功后自动串联合并，或在 merge-pr.mjs 里校验「该 PR 由 ai-finish 创建」。

## 20. 工具只证明「有证据」，不证明「证据充分」

- 表现：--evidence 校验 EV 存在 + 逐字点名 step + 有理由，但理由是否正确无法机械判断。
- 根因：校验器只能做结构检查，不能做语义判断。
- 后果次数：长期隐患 —— 可以被「写一段看似合理的理由」绕过。
- 是否已修：未修（本质上无法完全机械化）。
- 建议：要求 EV 里链接到具体验证输出（JSON 原文），而不只是文字。

## 21. EV 回写滞后一个 PR

- 表现：git grep <merge sha> origin/main -> 0 命中。!72 的 merge sha d2d0580 在 EV 里查不到，!69 的 dfd7a9d 同样。
- 根因：工具只校验「合并前 EV 存在且点名 step」，不校验「合并后补 merge sha」。
- 后果次数：长期隐患 —— DEC-004 §6 要求的「留证四项」在执行层存在真空。
- 是否已修：未修。
- 建议修法：给 merge-pr.mjs 加 --record-merge，合并后自动回写 EV。

## 22. sessions.failure_detail 截断在 500 字符

- 表现 / 实测：agent-265 确认「长度恰为 500 字符，断在『#2 队列名…』」。
- 根因：写入 failure_detail 时做了 500 字符截断。
- 后果次数：验收拒签的完整理由在 DB 里丢失；今晚必须靠解压 422 帧 transcript 才能还原。
- 是否已修：部分修复（fe3eb32）。store.js 的 endSession 去掉截断，但 shared-tools.js:198 拒签与 task-tools.js:544 兜底仍截断；plugin-fixes.test.mjs:31 绕过拒签入口，未覆盖真实拒签路径。
- 建议修法：不截断，或存到 evidence 表。

## 23. frozen 文档单向终态，无法追加版本

- 表现：文档冻结后，任何新版本都被拒；doc/unfreeze 不存在。
- 根因：frozen 被实现为单向终态，缺少解冻/追加路径。
- 后果次数：长期隐患 —— 返工必须开新文档，历史链路断裂。
- 是否已修：部分修复（fe3eb32；与既有报告 v3 #17 同型）。docs.js 增加 unfreezeDocument，但 shared-tools.js:133 的 doc_unfreeze 未传通道，仍可能被 code 锁拦截；plugin-fixes.test.mjs:50 只验直路径，属于旁路覆盖。
- 建议修法：提供 doc/unfreeze 或「冻结版本 + 追加修订」模型。

## 24. checker 不比对 module-map.json 与 index.json 的 data_owned

- 表现 / 实测：validate-spec.mjs:59-61 只比对 kind/target_dir，不比对 data_owned；checker.mjs 全文不读 module-map.json。
- 根因：两处声明源缺少一致性校验。
- 后果次数：长期隐患 —— 两处「87 张表完全一致」是巧合维持的，任一处静默漂移都不会被发现。
- 是否已修：部分修 —— s4-checker-table-ddl-rule 加了表↔DDL 校验，但两处声明源的一致性仍无校验。
- 建议修法：checker 显式比对两处 data_owned 集合并报差异。

## 25. merge-pr.mjs 的 evaluateMergePreconditions 不校验 check-run 名字/档位

- 表现 / 实测：只有 engineering-gate-code/success 而没有 engineering-gate 时，工具同样放行。
- 根因：前置条件未把 check-run 名字与档位列为必填项。
- 后果次数：长期隐患 —— DEC-004 里「必须有 engineering-gate」靠 ai-finish 固定发布该名字保证，不是 merge-pr.mjs 强制的。
- 是否已修：未修（已登记）—— 写进 DEC-004 §3.3 末行；用户批的 A 是「改文档，不改工具」。
- 建议修法：在 evaluateMergePreconditions 里显式要求 engineering-gate 与 engineering-gate-code 同时为 success。

## 26. 本地 main 落后导致「旧版工具」假故障

- 表现：照抄 PM 的合并命令 -> ARGUMENT_UNKNOWN: 未知参数 --evidence。
- 根因：主工作树的 merge-pr.mjs 是旧版（本地 main 落后 origin/main 4 个提交），新版在 origin/main 上。
- 后果次数：3 次（约 15 分钟/次）。
- 是否已修：未修（流程可绕）—— 解法是「合并一律在独立工作树（detached @ origin/main）执行」。
- 建议修法：工具入口自检版本/落后提交数并提示；或统一从 origin/main 加载工具。

---

# 汇总：今晚的实际损失

| 缺陷 | 次数 | 每次成本 |
|---|---|---|
| crossScope 收工误报（1+2） | ~15 | 1-2 轮 |
| node_modules 假红（13） | 5 | 10 分钟 |
| BRANCH_MISMATCH（12） | 4 | 10 分钟 |
| BOM 问题（15） | 4 | 20 分钟（含返工） |
| WI 编号抢号（17） | 3 | 30 分钟（PM 裁定 + 改号） |
| mergeable 假阳性（5） | 3 | 靠人工兜住，差点踩 |
| 本地 main 落后（26） | 3 | 15 分钟 |
| 租约冲突（18） | 2 | 30 分钟 |
| WI 作用域 glob（10） | 2 | 30 分钟（+18 文件重列） |
| 合计 | ~41 次 | 约 3-4 小时 |

占今晚 13 小时的 ~25-30%。

---

# 如果只修三条，建议按这个顺序

| 优先 | 缺陷 | 理由 |
|---|---|---|
| 1 | crossScope 区分「手工改动」与「合并带入」（1+2+3） | 每晚 15 次，占损失一半以上；且它同时导致「会话被置 failed + 工具集收回」，二次伤害 |
| 2 | merge-pr.mjs 加 mergeable / 冲突检测（5） | 唯一会导致误判并可能损坏 main 的一条 |
| 3 | checker.mjs 用 git ls-files（6） | 低成本，消除一个持续的判断污染源 |

---

# 与既有报告（17 条）的对应关系

| 本清单条目 | 既有报告条目 | 关系 |
|---|---|---|
| #1 crossScope 收工误报 | #8「crossScope 分不清谁改的」、#10「HEAD 前移被当作本会话改了文件」 | 同型；#10 已有两次第一方复现与三档修法 |
| #2 slice_scopes 空 -> inScope=0 | #11「no-scope-declared 时产生大量假告警」 | 同型；本清单强调 crossScope=28 的分支 |
| #4 off/declare 判定顺序 | 新增 | 配置读取路径不一致 |
| #7 -code check-run | 新增 | 已修（文档侧） |
| #8 / #15 BOM | #2 Gitee 配置 BOM、§5.0 假信号 | #2 是 create-pr，本清单是 check-runs 与 PowerShell 写入，属不同落点 |
| #10 WI glob | #16 scopeAllows 不展开 glob | 同型 |
| #16 coordination.test EPERM | §5.0 假信号 | 本清单补上「>=2 次、重跑即过、文件不在改动集」 |
| #22 failure_detail 500 截断 | #5 QA summary 400-500 字截断 | 不同字段（sessions.failure_detail vs QA summary） |
| #23 frozen 单向终态 | #17 frozen 是单向终态 | 同型 |
| #24 data_owned 双声明源 | 新增 | 部分修 |

本清单中 #3 / #5 / #6 / #9 / #11 / #12 / #13 / #14 / #17 / #18 / #19 / #20 / #21 / #25 / #26 为既有 17 条报告中未收录的条目 —— 这正是「17 -> 26」需要新增的部分。


---

# 归属划分（哪些是本插件的问题，哪些不是）

| 归属 | 条目 | 说明 |
|---|---|---|
| **本插件仓** `workbench/`（7 条均有修复提交：3 条已修、4 条部分修复） | #1 #2 #3 #4 #18 #22 #23 | commit `fe3eb32`（v6.7）；验证覆盖与证据缺口见下文 |
| **lumio 仓工具** `tools/engineering/` | #5 #6 #7(已修) #8 #9 #10 #11 #12 #13 #14 #19 #20 #21 #25 | 不在本仓；需在 lumio 仓修 |
| **派单流程 / 操作规范**（非代码缺陷） | #15 #16 #17 #26 | PowerShell 用法、EPERM 竞态、编号并发、本地 main 落后 |

## 本插件 7 条修复提交的既有验证记录（当前复跑状态见下）

```bash
cd workbench
node tests/unit/plugin-fixes.test.mjs   # 8 条回归（#1/#18/#22/#23）
node tests/unit/db.test.mjs            # 34 通过（新库行为已测，存量 v5 库迁移待回归）
node tests/unit/failure.test.mjs       # 34 通过（#2/#3/#4）
node tests/unit/tools.test.mjs         # 64 通过（#18 派单通道）
```

#18 的既有验证记录称：48MB v5 项目库迁移后主键为 `(slice_id, channel)`、版本升到 6、自动备份、自检通过、3881 条事件无损；但缺少原始日志。本轮可直接确认的仅是新库用例（plugin-fixes.test.mjs:115），存量库迁移仍待回归。

## 验证状态

此前独立复跑单测为 175 例中 174 通过、1 失败；失败是 #1 回归测试自身的 cwd 路径缺陷，该测试已修复路径缺陷，独立复跑 175/175 通过（acceptance.test.mjs 在全量中仅占位，单独补跑 21/21 通过）。另缺 #18 的 48MB 存量库迁移原始日志及 Windows DSH 真机复验；因此不作「已通过验收」结论。
