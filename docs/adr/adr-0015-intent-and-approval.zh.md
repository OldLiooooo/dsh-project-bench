# ADR-0015：批准只适用于当时的任务版本和有效范围

> **2026-12-21 状态更新（ADR-0019）**：本组（ADR-0011–0018）已由 [ADR-0019](adr-0019-design-baseline-adoption-and-amendments.zh.md) 采纳为 **Accepted（Bot 化设计基线）**；原文的「建议，待评审」是 2026-12-19 的原始记录，保留不改。设计采纳不等于实现/验证通过。

状态：**建议，待评审** · 2026-12-19 · [总览](adr-0011-bot-delivery-assurance.zh.md)

## 背景与本轮复现 D1

同一 PM 兼管多个插件时，用户说「同意」必须能定位到具体项目和当时看到的选项。等待期间，需求、目标分支、证据、任职、截止时间都可能变化。

本轮在临时 `ProjectDb` 通过 `makeDecision` 和 `plane.repos.decisions.save` 建两条 pending 决策，问题不同，`createdAt=T-10s`、`deadline=T-2s`、`defaultAction=none`。在 T 调第一条 `plane.decideDecision` 得 `decided`；调用 `plane.expireDecisions()` 后答第二条，得 `CONFLICT`、状态 `expired`。没有外部动作。见 [decision.js](../../workbench/domain/decision.js) `decideDecision/expireDecision`、[control-plane.js](../../workbench/host/control-plane.js) 同名方法、[control-hooks.js](../../workbench/host/control-hooks.js) `reconcileAll`。

静态线索 S1：在 [统一派单](../../workbench/host/unified-dispatch.js) 中，`semantic` 与 `initialResult` 分别构造；`grantedPaths`、`dependencies`、`exitCriteria` 等执行字段未全部进入请求内容比较。需分别确认 PM、面板和自动化入口实际能提交哪些字段。未将该线索记作已发生的错派。

## 决策

**把用户意图、批准和实际动作分成三条可追溯记录；决定能否使用批准的是动作当时的事实，不是定时扫描先后。**

1. 意图记录 `projectId, intentId, revision, workItemId, scope, criteriaRevision, dependencies, targetRef, requestedAction`。分离「新增要求」「替换要求」「取消」；不确定时只问影响进度的歧义。新方向不得从聊天上下文猜测当前项目。锁定依赖版本，拒绝循环；上游撤销或变更时标注受影响下游及所需复核。
2. 决策绑定 `decisionId, revision, intentRevision, subjectId, options, evidenceRefs, blockingScope, deadline, defaultAction, requestedBy, appointmentGeneration`。选项变更产生新版本。去重必须包含项目、对象、版本和影响范围，不能合并两个项目或两个方向的同名问题。面板显示对象、差异、期限、将执行的动作及可逆性。
3. 在一次写事务中读取当前决策、取服务端时间并验证 `pending + expectedRevision`。`now >= deadline` 与定时扫描走同一到期函数；先持久化到期状态和事件，再向调用方报告 `DECISION_EXPIRED`，避免异常使事务回滚。非法时间拒绝写入。需人工确认的发布、不可逆变更、产品范围与验收标准不因超时默认通过。允许低风险默认动作须显式授权并记录来源，不能标成人工批准。
4. 收到裁决后核对选项与当前对象。PM 换任不得自动继承旧会话未发出的命令，也不应抹掉人的历史决定。新 PM 可在复核范围后继续未变化的工作；任职失效的指令、范围变化或证据过期返回 `DECISION_STALE` 并生成差异说明。影响范围外的任务不暂停。
5. 启动、合入、发布前再次核对意图与批准。`requestKey` 对应规范化请求：目标、内容、角色、约束、路径、依赖和完成条件；相同键不同内容返回 `REQUEST_CONTENT_CHANGED`。同键同内容只返回原操作及其**当前**状态，不能把历史启动成功解释成执行成功。批准只生成一次动作意图，外部回执未知先查证。

## 取舍与迁移

只靠定时过期实现简单，却让结果取决于定时器；每句话都要求重新批准又会阻塞并行。只使受变更影响的批准失效。旧决策保留可查；不能确定版本的旧批准不能触发新不可逆动作。API 逐步要求 `expectedRevision`，新旧客户端并存期允许只读预览；事件至少记录变更前后版本、原因、操作者与动作引用。

## 验证

- **D1**：用可控时钟覆盖截止前、恰好截止、截止后，交换定时扫描与答复顺序。相同条件必须同结果，到期事件只一条。
- **D2**：两个窗口基于同一版本给不同答复；一个成功，另一个得到明确冲突。已批准后切换提交、调整验收或撤销依赖，只暂停受影响项；PM 换任不重复执行。
- **D3**：同键改路径、依赖或退出条件，宿主新增启动次数为零且报告内容冲突；同名任务跨项目不合并。模拟发布回执丢失，旧审批重放不能再发一次。
