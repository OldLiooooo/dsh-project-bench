# ADR-0013：执行前证明工作树归属，按真实写入位置互斥

> **2026-12-21 状态更新（ADR-0019）**：本组（ADR-0011–0018）已由 [ADR-0019](adr-0019-design-baseline-adoption-and-amendments.zh.md) 采纳为 **Accepted（Bot 化设计基线）**；原文的「建议，待评审」是 2026-12-19 的原始记录，保留不改。设计采纳不等于实现/验证通过。

状态：**建议，待评审** · 2026-12-19 · [总览](adr-0011-bot-delivery-assurance.zh.md) · [验收与发布](adr-0014-delivery-provenance.zh.md)

## 背景与约束

前轮在主树和 linked worktree 的 HEAD 不同的临时库里，让两个交付单元绑定同一工作树、不同 Bot 领取实现任务。两个 Run 都启动，基线都来自 PM 主目录，启动参数未见绑定路径。不能把 [控制面 dispatchTask](../../workbench/host/control-plane.js) 的测试视为 [统一派单](../../workbench/host/unified-dispatch.js) 的保证。真实宿主是否能指定并回报子会话 cwd 仍需确认。

## 决策

**工作树属于可独立提交的开发方向，写入资格属于一个带代次的 Run。** 项目决定谁能做；Git 决定在哪里做；PM 可以决定并行方向，不能关闭物理写入互斥。

1. 绑定保存 `projectId, repoId, directionId, unitId, branchRef, baselineSha, grantedPaths, worktreeId, canonicalRoot`。用 Git 实际顶层目录、公共 Git 目录及本地登记标识核对仓库；不能只比目录字符串、远端名称或分支名。多个插件共享仓库时按物理资源互斥，项目数据仍隔离。仅验 baseline 对象存在不够，还要校验预期历史关系；变基或分支漂移转待核对。
2. 新写任务默认使用独立分支和工作树；同一方向换人可交接原树。已有人工改动先记录并询问保留方式；不得自动清理、暂存、提交或重置。无 Git 项目显式标记不可验证，只允许分析或人工确认的串行流程，不能产生 Git 已验证结论。
3. PM、面板、自动化统一执行 `预留工作项 → 申请资源 → 核实实际目录并采基线 → 允许写入 → 收工复核 → 交接或释放`。切片租约继续约束业务职责，工作树租约约束物理目录，两者缺一不可。跨项目、跨进程的租约要有唯一所有者、单调 `epoch`、续约、过期复核和按代次释放。进程内 Map 不能成为跨进程凭证。
4. 宿主写入开始前比对实际 cwd、仓库、分支、预期 HEAD、租约代次；`Session`、`Run`、基线和收工使用同一绑定。无法保证先核对后写时，返回 `WORKSPACE_UNCONFIRMED`，保留只读或由用户打开正确目录，禁止回落到 PM 根目录。旧进程可能仍能写磁盘，失去心跳不等于停止，不能仅靠更新 epoch 就放第二个写者。
5. [Git 采集](../../workbench/workspaces/git-adapter.js) 用 `status --porcelain=v1 -z --untracked-files=all`，按原始记录解析状态与重命名双路径，禁止整体 trim；提交差异也用 NUL 分隔。分别记录 HEAD、索引、已跟踪未暂存、未跟踪文件及必要内容指纹。采集失败标未知，不能按空差异放行；[范围判定](../../workbench/host/scope.js) 与工作树授权共享精确文件或明确 glob 语义。
6. 对账刷新 `verified / unresolved / dirtyState / changedFiles / allowedScopeVerified / branch / HEAD / 内容指纹`。同 HEAD 的脏工作区不推翻对该提交的历史验收，但不能显示「当前工作区已验证」。QA 优先用独立的只读提交快照；只读分析不持开发写租约。共享端口、测试库、产物目录另按 [0017](adr-0017-shared-capacity.zh.md) 处理。
7. 回收前核对所有者、无活动使用者、无未知结果、无未保留改动、提交已保存且无待交接事项。用户自己创建的工作树不自动回收；只列候选、路径和原因，待显式确认。失败留树与证据，不以「任务已结束」代替可删除判断。

## 取舍与迁移

每个 Bot 固定一棵树无法处理同 Bot 多方向；每个 Run 永久一棵树会增加磁盘成本和交接负担。采用方向复用、写者串行，磁盘紧张时排队。旧绑定无真实路径证明时先盘点，只读补全，旧 Run 不热切目录。记录 `workspace/confirmed`、`workspace/drifted`、`workspace/released`，提供按 Run 查证入口。

## 验证

| 用例 | 操作与必须满足的结果 |
|---|---|
| W1 路径和互斥 | 主树 A、方向树 B 指向不同 SHA。真实宿主在 B 写测试标记，A 内容不变，基线和收工都属于 B。两个项目或进程争 B 只允许一个写者；独立树可重叠运行 |
| W2 工作区变化 | 首条 ` M src/component.txt` 不得解析成 `rc/component.txt`；再测中文、空格、重命名、删除、未跟踪、仅暂存、同文件再次编辑。HEAD 不变时对账仍能识别变更 |
| W3 交接和中断 | 持租约时断连、迟到收工、切分支、目录消失，均不可转向主树。旧回执不能释放新租约；人工未提交内容逐字节保留 |
