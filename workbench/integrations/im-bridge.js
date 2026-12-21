// workbench/integrations/im-bridge.js
// ADR-0010 §8 切片 3：外部 IM 适配器契约（不绑定任何厂商 SDK/凭据）。
// 真实连接器（飞书/企微/钉钉…）由部署方实现 adapter 接口；本模块负责把外部消息规范化后
// 接入频道服务（inbound）以及把频道消息按 adapter 格式发回外部系统（outbound）。
// 凭据、签名校验、公网回调与网络发送不在本模块内（外部适配器负责）。

export const IM_ADAPTER_METHODS = Object.freeze(['parseInbound', 'formatOutbound'])

/** 校验 adapter 是否满足最小契约。 */
export function validateIMAdapter(adapter) {
  const errors = []
  if (!adapter || typeof adapter !== 'object') return { ok: false, errors: ['adapter 必须是对象'] }
  if (!adapter.name || typeof adapter.name !== 'string') errors.push('adapter.name 必填')
  for (const method of IM_ADAPTER_METHODS) {
    if (typeof adapter[method] !== 'function') errors.push('adapter.' + method + ' 必须是函数')
  }
  if (adapter.sendOutbound !== undefined && typeof adapter.sendOutbound !== 'function') errors.push('adapter.sendOutbound 若提供必须是函数')
  return { ok: errors.length === 0, errors }
}

function normalizeInbound(parsed, adapterName) {
  if (!parsed || typeof parsed !== 'object') throw new Error('IM inbound 解析结果必须是对象')
  const externalChannelId = String(parsed.externalChannelId || '').trim()
  const senderId = String(parsed.senderId || '').trim()
  const content = String(parsed.content || '').trim()
  if (!externalChannelId) throw new Error('IM inbound 缺少 externalChannelId')
  if (!senderId) throw new Error('IM inbound 缺少 senderId')
  if (!content) throw new Error('IM inbound 缺少 content')
  return {
    externalChannelId,
    channelName: String(parsed.channelName || (adapterName + ':' + externalChannelId)).slice(0, 80),
    senderId,
    senderName: parsed.senderName ? String(parsed.senderName) : undefined,
    content: content.slice(0, 8000),
    mentions: Array.isArray(parsed.mentions) ? parsed.mentions.map(String) : [],
    replyTo: parsed.replyTo ? String(parsed.replyTo) : undefined,
  }
}

/**
 * 创建 IM 桥接器。
 * @param {object} deps { adapter, chatService, channelPrefix? }
 */
export function createIMBridge(deps = {}) {
  const { adapter, chatService } = deps
  const check = validateIMAdapter(adapter)
  if (!check.ok) throw new Error('IM adapter 不满足契约：' + check.errors.join('；'))
  if (!chatService) throw new Error('IM bridge 需要 chatService')
  const prefix = deps.channelPrefix || ('im:' + adapter.name + ':')

  function findChannel(externalChannelId) {
    const purpose = prefix + externalChannelId
    const found = chatService.listChannels().find((c) => c.purpose === purpose && c.status === 'active')
    return found
  }

  function ensureChannel(externalChannelId, channelName) {
    const existing = findChannel(externalChannelId)
    if (existing) return existing
    return chatService.createChannel({
      name: channelName || (adapter.name + ':' + externalChannelId),
      kind: 'group',
      purpose: prefix + externalChannelId,
      members: Array.isArray(deps.members) ? deps.members : [],
      createdBy: { memberType: 'human', memberId: 'im:' + adapter.name },
    })
  }

  /** 外部消息 → 频道消息（必要时创建频道并把外部发送者登记为人成员）。 */
  async function ingest(payload) {
    const parsed = normalizeInbound(await adapter.parseInbound(payload), adapter.name)
    const channel = ensureChannel(parsed.externalChannelId, parsed.channelName)
    const memberId = 'im:' + adapter.name + ':' + parsed.senderId
    try {
      const members = chatService.listMembers(channel.id)
      if (!members.some((m) => m.memberType === 'human' && m.memberId === memberId)) {
        chatService.addMember({ channelId: channel.id, memberType: 'human', memberId })
      }
    } catch { /* 成员登记失败不阻断消息投递 */ }
    const posted = chatService.postMessage({
      channelId: channel.id, senderType: 'human', senderId: memberId,
      content: parsed.content, mentions: parsed.mentions, replyTo: parsed.replyTo,
    })
    return { channel, message: posted.message, wakeTargets: posted.wakeTargets, wakeReport: posted.wakeReport, parsed }
  }

  /** 频道消息 → 外部系统负载（formatOutbound 纯转换；sendOutbound 由部署方 adapter 实现）。 */
  async function sendOutbound(message) {
    const payload = await adapter.formatOutbound(message)
    let sent = false
    if (typeof adapter.sendOutbound === 'function') {
      await adapter.sendOutbound(payload)
      sent = true
    }
    return { payload, sent }
  }

  return { adapter: adapter.name, ingest, sendOutbound }
}
