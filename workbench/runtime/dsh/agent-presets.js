// workbench/runtime/dsh/agent-presets.js
// ADR-0009 §6（专家能力注册）、§14、§16 DoD（权限隔离）
// 层：runtime/dsh — Bot 会话的 agent preset 选择与配置边界（薄代理：preset 定义在 cordis.patch.yml）。

import { presetForRole } from '../../host/orchestration.js'

/** 角色 → DSH agent preset（沿用工作台现有 preset 边界）。 */
export { presetForRole }

/** 校验 preset 是否为工作台已知 preset。 */
export const WORKBENCH_PRESETS = Object.freeze(['project-office', 'project-task', 'project-qa', 'project-research'])
export function isWorkbenchPreset(preset) { return WORKBENCH_PRESETS.includes(preset) }

/**
 * 说明：BotProfile 的能力/权限不靠 preset 表达，preset 只决定静态工具面；
 * 最终可执行性由 application/permission-service.js 与工具执行器校验（ADR-0009 §6/§15）。
 */
export function presetBoundaryNote() {
  return 'preset 定义工具面（静态边界），权限由 permission-service 在执行时判定；不要把权限只写在 prompt 里。'
}
