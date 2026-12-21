// workbench/memory/audit.js
// ADR-0009 §9.2（复用现有事务和事件机制）、§9.3（审计）、§15（修复产生审计事件）
// 层：memory — 记忆审计事件构造。

import { EVENT_KINDS } from './constants.js'

/** 构造审计事件 payload（不重复保存正文）。 */
export function memoryEventPayload(input) {
  return {
    botId: input.botId,
    path: input.path,
    version: input.version,
    contentHash: input.contentHash,
    actorKind: input.actorKind,
    actorId: input.actorId,
    causeKind: input.causeKind,
    causeId: input.causeId || null,
    summary: input.summary || '',
    state: input.state,
  }
}

export const AUDIT_EVENT_KINDS = EVENT_KINDS
