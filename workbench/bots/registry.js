// workbench/bots/registry.js
// ADR-0009 §4（BotProfile 权威来源：DSH/Bot Registry）、§5（BotProfile）、§6（专家通过能力注册，不设数量上限）
// 层：bots — BotProfile 持久身份注册表。
// 职责：保存稳定 bot_id、显示名、领域能力、允许工具策略、全局安全规则与模型配置引用；
//       校验 Workbench 对 bot_id 的绑定。身份不等于 Session。

import { domainError, CODES } from '../domain/errors.js'
import { assertCapability, canTakeRisk, canDoTask } from './capabilities.js'

/** 创建 Bot Registry（内存实现；生产可替换为 DSH/Bot Registry 适配）。 */
export function createBotRegistry() {
  const bots = new Map()
  return {
    register(profile) {
      if (!profile || !profile.id) throw domainError(CODES.INVALID, 'BotProfile 需要 id')
      const caps = Array.isArray(profile.capabilities) ? profile.capabilities : []
      caps.forEach(assertCapability)
      const record = {
        id: profile.id,
        displayName: profile.displayName || profile.id,
        roles: profile.roles || [],
        capabilities: caps,
        modelPlan: profile.modelPlan,
        globalPolicy: profile.globalPolicy || {},   // 来自 DSH/配置，Agent 不可改
        status: profile.status || 'active',
        createdAt: profile.createdAt || new Date().toISOString(),
      }
      bots.set(record.id, record)
      return record
    },
    get(id) { return bots.get(id) },
    /** 从注册表移除（只影响内存注册表；持久化由调用方处理）。 */
    unregister(id) { return bots.delete(id) },
    list() { return [...bots.values()] },
    listActive() { return [...bots.values()].filter((b) => b.status === 'active') },
    /** 校验某 Bot 是否能承担给定任务（能力聚合判断）。 */
    canPerform(botId, requirement) {
      const bot = bots.get(botId)
      if (!bot || bot.status !== 'active') return false
      return bot.capabilities.some((cap) => canDoTask(cap, requirement.taskType) && canTakeRisk(cap, requirement.risk))
    },
    /** 校验 bot_id 绑定有效（Workbench 侧引用校验）。 */
    assertKnown(botId) {
      const bot = bots.get(botId)
      if (!bot) throw domainError(CODES.NOT_FOUND, '未知 Bot：' + botId)
      return bot
    },
  }
}
