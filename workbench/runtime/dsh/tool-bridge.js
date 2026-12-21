// workbench/runtime/dsh/tool-bridge.js
// ADR-0009 §9.3（权限由插件工具执行器校验，不依赖 Prompt 自觉）、§14
// 层：runtime/dsh — 工作台工具与 DSH 工具注册/执行守门的桥接（薄代理：实际注册在 host/tools/）。

import { createPermissionService } from '../../application/permission-service.js'

/** 创建工具执行前的权限校验器（供 register.js 的工具在 execute 内调用）。 */
export function toolGuard(botRegistry) {
  const perm = createPermissionService({ botRegistry })
  return {
    check: (ctx) => perm.checkToolCall(ctx),
    require: (ctx) => perm.requireToolCall(ctx),
  }
}

/**
 * 说明：现有工具注册/守门在 host/tools/register.js（可见性 + PM 边界 + 破坏性命令），
 * Bot 记忆工具在 host/tools/memory-tools.js。本模块只提供 application 权限服务的桥接入口，
 * 不重复实现注册逻辑。
 */
export function registrationNote() {
  return 'tools 注册的唯一入口是 host/tools/index.js（registerTools + registerBotMemoryTools）；不要在别处重复注册。'
}
