// workbench/domain/index.js
// ADR-0009 §5（目标领域模型）、§7（工程状态机与完成规则）、§14（workbench/domain/）
// 层：domain — 领域实体、不变量与状态机，纯逻辑，不依赖 I/O。
// 边界：不访问数据库、不调用 DSH/CI/PR、不拼装 Prompt。

export * as errors from './errors.js'
export * as deliveryUnit from './delivery-unit.js'
export * as run from './run.js'
export * as evidence from './evidence.js'
export * as projectGoal from './project-goal.js'
export * as workItem from './work-item.js'
export * as acceptanceCriterion from './acceptance-criterion.js'
export * as decision from './decision.js'
