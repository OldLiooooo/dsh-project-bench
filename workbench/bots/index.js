// workbench/bots/index.js
// ADR-0009 §6（Bot、委派与运行）、§9.1（BotProfile 与项目记忆分离）、§14（workbench/bots/）
// 层：bots — Bot Registry、能力、Assignment、Run 与路由。

export * as registry from './registry.js'
export * as capabilities from './capabilities.js'
export * as assignment from './assignment.js'
export * as run from './run.js'
export * as routing from './routing.js'
export * as checkpoint from './checkpoint.js'
