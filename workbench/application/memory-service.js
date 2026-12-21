// workbench/application/memory-service.js
// ADR-0009 §9.3（记忆读写权限）、§9.1（分层）、§15（最小权限）；ADR-0012（读、写与审核）
// 层：application — Bot 记忆用例与权限执行。
// 职责：memory_search / memory_read / memory_list / memory_write / memory_propose /
//       memory_proposals / memory_decide / memory_archive / memory_history / memory_restore /
//       memory_review / memory_unarchive。
// 权限（ADR-0009 §9.3 + ADR-0012）：
//   - search/read/list/history：Bot 主会话、Run、QA、人；
//   - 直接写 core/notes：Bot 主会话、人；soul 仅人；Run 只读 + 提案；
//   - 复核（review）与取消归档（unarchive）：人；主会话可复核/取消归档非 soul 条目；Run 不可；
//   - 接受提案：仅主会话或人；soul、规范/架构/验收/产品/安全及任何未知类别只能由人接受；
//   - 无 readRef 的 legacy 提案只能显式人工接受，低风险 experience 主会话可手动接受；不会被自动采纳。
// 边界：权限由本层执行，不依赖 Prompt 自觉；不把无证据断言升级为项目事实。

import { fail } from '../host/db.js'
import { createMemoryStore } from '../memory/store.js'
import { searchMemory } from '../memory/search.js'
import { createProposal, listProposals, decideProposal, getProposal, rowToProposal } from '../memory/proposals.js'
import { normalizeMemoryPath } from '../memory/paths.js'
import { proposeRiskPolicy } from '../memory/constants.js'
import {
  ensureMemorySchema, issueReadRef, botMemberActive, describeProposalForReview,
} from '../memory/consistency.js'

/**
 * 角色枚举：
 *   - 'main'  Bot 主会话（可写 core/notes，可读全部，可手动处理低风险提案，可归档/恢复/复核）
 *   - 'run'   Run/QA 执行会话（只读 + 提案）
 *   - 'human' 人（面板/HTTP，全权限，soul 只有人能写；所有类别可接受）
 *   - 'other' 其他 —— 无 Bot 记忆权限
 */
export function requireRole(role) {
  if (!['main', 'run', 'human', 'other'].includes(role)) throw fail('INVALID', '未知的记忆调用角色：' + String(role))
  return role
}

/** 断言某角色可以写某路径。 */
export function assertCanWrite(role, path) {
  requireRole(role)
  if (role === 'human') return true
  if (role === 'main') {
    // ADR-0009 §9.3：soul 影响 Bot 行为边界，Bot 主会话也不能直接写，只能提案由人定稿。
    if (path === 'soul') throw fail('PERMISSION_DENIED', 'soul 只能由人写入；Bot 请通过 memory_propose 提案。')
    return true
  }
  if (role === 'run') {
    throw fail('PERMISSION_DENIED', 'Run/任务会话不能直接写长期记忆；请用 memory_propose 提交候选。')
  }
  throw fail('PERMISSION_DENIED', '该角色无权写 Bot 记忆。')
}

/** 断言某角色可以读。 */
export function assertCanRead(role) {
  requireRole(role)
  if (role === 'other') throw fail('PERMISSION_DENIED', '该角色无权访问 Bot 记忆。')
  return true
}

/** 提案/复核的类别是否需要人确认（fail-closed）。 */
export function proposalRequiresHuman(path, category) {
  const policy = proposeRiskPolicy(category)
  return Boolean(policy.requiresHuman || path === 'soul')
}

/**
 * 创建权限感知的记忆服务。
 * @param {ProjectDb} db
 * @param {object} identity { role, actorId, botId, sessionId?, dshSessionId?, runId? }
 * @param {object} options { requireReadRef?:boolean, readRefTtlMs?, now? }
 */
export function createMemoryService(db, identity, options = {}) {
  if (!db || !db.db || !db.projectId) throw fail('INVALID', 'memory service 需要已初始化的 ProjectDb')
  ensureMemorySchema(db)
  const store = createMemoryStore(db)
  const role = requireRole(identity && identity.role)
  const actorId = String((identity && identity.actorId) || 'unknown')
  const botId = String((identity && identity.botId) || '')
  if (!botId) throw fail('INVALID', 'botId 必填（记忆按 Bot 隔离）')
  const sessionId = String((identity && (identity.sessionId || identity.dshSessionId)) || actorId)
  const runId = identity && identity.runId ? String(identity.runId) : undefined
  const memoOptions = options && typeof options === 'object' ? options : {}
  if (role !== 'human' && !botMemberActive(db, botId)) {
    throw fail('PERMISSION_DENIED', 'Bot ' + botId + ' 已停用或不是当前项目成员，不能访问记忆。')
  }

  const actor = (extra) => ({
    actorKind: role === 'human' ? 'human' : 'bot',
    actorId,
    ...extra,
  })

  const readRefInput = (extra) => ({
    botId,
    sessionId,
    runId,
    role: role === 'human' ? 'human' : role,
    ttlMs: memoOptions.readRefTtlMs,
    now: memoOptions.now,
    ...extra,
  })

  const service = {
    botId,
    role,
    search(query, searchOptions) {
      assertCanRead(role)
      return searchMemory(db, botId, query, searchOptions)
    },
    /**
     * 完整读取正文并签发 readRef；目标不存在时签发 kind=absent（仅用于明确新建）。
     * 如果调用方给了 maxOutputChars 且正文装不下：返回截断预览，不签发 readRef（不能据此整篇替换）。
     */
    read(path, version, readOptions = {}) {
      assertCanRead(role)
      const normalized = normalizeMemoryPath(path)
      const opts = readOptions && typeof readOptions === 'object' ? readOptions : {}
      const nowMs = memoOptions.now
      const entry = store.getEntry(botId, normalized)
      if (!entry) {
        if (version !== undefined && version !== null) throw fail('MEMORY_VERSION_NOT_FOUND', '记忆版本不存在：' + normalized + ' v' + version)
        const ref = issueReadRef(db, readRefInput({
          path: normalized, kind: 'absent', baseVersion: 0, entryRevision: 0, contentHash: null,
          channel: opts.channel || memoOptions.channel || 'read', now: opts.now !== undefined ? opts.now : nowMs,
        }))
        return {
          exists: false, path: normalized, version: 0, archived: false, complete: true,
          readRef: ref.readRef, readRefKind: 'absent', readRefExpiresAt: ref.expiresAt, expiresAt: ref.expiresAt,
          entryRevision: 0, baseVersion: 0,
        }
      }
      const result = store.readVersion(botId, normalized, version)
      if (!result) throw fail('MEMORY_VERSION_NOT_FOUND', '记忆版本不存在：' + normalized + ' v' + version)
      const issues = store.sourceIssues(botId, normalized, version)
      const archived = Boolean(entry.archivedAt)
      const historical = Number(result.version) !== Number(entry.currentVersion)
      const payload = {
        ...result, sourceIssues: issues, archived, historical,
        exists: true,
        complete: true,
        // 读路径把失效来源一并示人：主动查阅仍可读全文，但会看到原因。
        validity: issues.length ? 'stale-source' : (['stale', 'disputed'].includes(result.state) ? result.state : 'active'),
      }
      // 判断实际交付是否完整（工具层另有 8000 字符上限；超限时绝不签发可作整篇替换依据的 readRef）。
      if (opts.maxOutputChars && Number.isFinite(Number(opts.maxOutputChars))) {
        const maxChars = Number(opts.maxOutputChars)
        const probe = { ...payload, readRef: 'bmr_' + 'x'.repeat(32), readRefExpiresAt: '2026-12-19T00:00:00.000Z', readRefKind: archived ? 'archived' : 'base', readRefNote: '' }
        if (JSON.stringify(probe).length > maxChars) {
          const maxContent = Math.max(0, maxChars - JSON.stringify({ ...probe, content: '' }).length - 300)
          const preview = [...String(result.content || '')].slice(0, Math.max(0, maxContent)).join('')
          return {
            ...payload, content: preview, truncated: true, complete: false,
            readRef: undefined, readRefUnavailable: 'truncated-read',
            note: '正文超过单次完整读取上限，已截断预览；未签发 readRef，不能据此整篇替换。请缩小条目或由人处理。',
          }
        }
      }
      const ref = issueReadRef(db, readRefInput({
        path: normalized, kind: archived ? 'archived' : 'base',
        entryId: result.entryId || entry.id, baseVersion: Number(result.version),
        entryRevision: Number(entry.entryRevision || 0), contentHash: result.contentHash,
        channel: opts.channel || memoOptions.channel || 'read', now: opts.now !== undefined ? opts.now : nowMs,
      }))
      return {
        ...payload,
        readRef: ref.readRef, readRefKind: ref.kind, readRefExpiresAt: ref.expiresAt, expiresAt: ref.expiresAt,
        baseVersion: Number(result.version), entryRevision: Number(entry.entryRevision || 0),
      }
    },
    list(listOptions) {
      assertCanRead(role)
      return store.listEntries(botId, listOptions)
    },
    history(path, historyOptions) {
      assertCanRead(role)
      return store.listVersions(botId, normalizeMemoryPath(path), historyOptions)
    },
    write(input) {
      const normalized = normalizeMemoryPath(input && input.path)
      assertCanWrite(role, normalized)
      return store.write({ ...input, path: normalized, botId, ...actor() })
    },
    restore(input) {
      const normalized = normalizeMemoryPath(input && input.path)
      assertCanWrite(role, normalized)
      return store.restore({ ...input, path: normalized, botId, ...actor() })
    },
    archive(input) {
      const normalized = normalizeMemoryPath(input && input.path)
      assertCanWrite(role, normalized)
      return store.archive({ ...input, path: normalized, botId, ...actor() })
    },
    /** ADR-0012：显式取消归档（独立操作，不复活旧提案/旧回执）。 */
    unarchive(input) {
      const normalized = normalizeMemoryPath(input && input.path)
      assertCanWrite(role, normalized)
      return store.unarchive({ ...input, path: normalized, botId, ...actor() })
    },
    /** ADR-0012：仅更新复核信息也生成新版本并递增 entryRevision。soul 只能人复核。 */
    review(input) {
      const normalized = normalizeMemoryPath(input && input.path)
      if (role === 'run' || role === 'other') throw fail('PERMISSION_DENIED', 'Run/其他角色不能变更复核状态；请提案。')
      if (role === 'main' && normalized === 'soul') throw fail('PERMISSION_DENIED', 'soul 只能由人复核。')
      assertCanWrite(role, normalized)
      return store.review({ ...input, path: normalized, botId, ...actor({ actorKind: role === 'human' ? 'human' : 'bot' }) })
    },
    propose(input) {
      if (role === 'other') throw fail('PERMISSION_DENIED', '该角色无权提交记忆提案。')
      assertCanRead(role)
      const req = input && typeof input === 'object' ? input : {}
      if (memoOptions.requireReadRef === true && !req.readRef) {
        throw fail('MEMORY_READ_REF_REQUIRED', '提交记忆提案前必须先用 memory_read 完整读取目标并携带服务端签发的 readRef；摘要/搜索片段/截断正文不能作为基准。', { path: req.path || null })
      }
      return createProposal(db, {
        ...req,
        botId,
        runSessionId: req.runSessionId || sessionId,
        actorRole: role,
        actorId: req.actorId || actorId,
        dshSessionId: req.dshSessionId || sessionId,
        runId: req.runId !== undefined ? req.runId : runId,
        now: req.now !== undefined ? req.now : memoOptions.now,
      })
    },
    proposals(proposalOptions) {
      assertCanRead(role)
      const list = listProposals(db, botId, proposalOptions)
      if (proposalOptions && proposalOptions.review) {
        return list.map((proposal) => {
          const row = db.db.prepare(`SELECT * FROM ${'bot_memory_proposals'} WHERE id=? AND project_id=?`).get(proposal.id, db.projectId)
          return { ...proposal, review: describeProposalForReview(db, row, { now: memoOptions.now }) }
        })
      }
      return list
    },
    getProposal(id, proposalOptions) {
      assertCanRead(role)
      const proposal = getProposal(db, id, proposalOptions)
      if (!proposal) throw fail('MEMORY_PROPOSAL_NOT_FOUND', '记忆提案不存在')
      return proposal
    },
    decide(input) {
      // 只有主会话或人能裁决（ADR-0009 §9.3）；QA/Run 只能提案。
      if (role === 'run' || role === 'other') {
        throw fail('PERMISSION_DENIED', 'Run/QA/其他角色的执行会话不能裁决记忆提案。')
      }
      const req = input && typeof input === 'object' ? input : {}
      const row = db.db.prepare("SELECT * FROM bot_memory_proposals WHERE id=? AND project_id=?").get(req.id, db.projectId)
      if (!row) throw fail('MEMORY_PROPOSAL_NOT_FOUND', '记忆提案不存在')
      const decidingAccept = !['reject', 'rejected'].includes(req.decision === undefined || req.decision === null ? 'accept' : String(req.decision))
      // 服务端策略：soul、规范/架构/验收/产品/安全以及未知类别只能由人接受（不信任调用方自报的类别/风险）。
      if (decidingAccept && role !== 'human' && proposalRequiresHuman(row.path, row.category || 'experience')) {
        const policy = proposeRiskPolicy(row.category)
        throw fail('PERMISSION_DENIED', (row.path === 'soul' ? 'soul 提案只能由人接受。' : '该类别记忆提案（' + policy.category + '，' + policy.reason + '）只能由人接受，Bot 主会话不得批准。'), {
          proposalId: row.id, category: policy.category, risk: policy.risk, requiresHuman: true,
        })
      }
      const result = decideProposal(db, {
        ...req,
        actorKind: role === 'human' ? 'human' : 'bot',
        actorId, decidedBy: req.decidedBy || (role === 'human' ? actorId : 'bot:' + actorId),
        now: req.now !== undefined ? req.now : memoOptions.now,
      }, (writeInput) => {
        // 回调内再次核对权限（不依赖上层只查一次）。
        if (role !== 'human' && proposalRequiresHuman(writeInput.path, writeInput.category)) {
          throw fail('PERMISSION_DENIED', '该类别记忆提案只能由人接受，Bot 主会话不得批准。', { proposalId: row.id, category: writeInput.category })
        }
        if (writeInput.path === 'soul' && role !== 'human') throw fail('PERMISSION_DENIED', 'soul 提案只能由人接受。')
        return store.write({
          ...writeInput,
          botId, actorKind: role === 'human' ? 'human' : 'bot', actorId,
          // 人接受时保留提案的原始复核状态缺省；默认 inferred。
        })
      })
      if (result && result.conflict) {
        const error = fail(result.code || 'MEMORY_VERSION_CONFLICT', result.message || '记忆提案冲突', {
          ...(result.details || {}), proposalId: row.id,
        })
        error.currentVersion = result.details && result.details.currentVersion
        error.proposalId = row.id
        error.conflict = true
        throw error
      }
      return result
    },
  }
  return service
}

export { rowToProposal }
