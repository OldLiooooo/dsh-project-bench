// workbench/host/bot-membership.js
// Bot 统一架构 I1：项目成员（BotProfile 引用）、唯一 PM 任职、主会话版本化绑定。
// 边界：本模块不调用宿主、不改聊天记录、不复制旧 PM 行；旧 kind=pm / kind=bot 行仍是会话历史本体。
import { fail, requireProjectId } from './db.js'
import { newId, nowIso, parseJson, jsonText } from './util.js'
import * as store from './store.js'

export const PM_ROLE = 'PM'
export const UNIFICATION_VERSION = 1

/** 稳定、项目隔离的默认 PM Bot 身份；显示名可改，ID 不变。 */
export function pmBotIdFor(projectId) { return 'pm:' + String(projectId) }

function contextOfRow(row) {
  if (!row) return {}
  if (row.context && typeof row.context === 'object') return row.context
  return parseJson(row.context_json, {}) || {}
}

export function mapProjectBot(row) {
  if (!row) return undefined
  return {
    projectId: row.project_id, id: row.bot_id, botId: row.bot_id,
    displayName: row.display_name, source: row.source, legacyPmSessionId: row.legacy_pm_session_id || undefined,
    status: row.status, config: parseJson(row.config_json, {}) || {},
    createdAt: row.created_at, updatedAt: row.updated_at,
  }
}

export function profileOfProjectBot(row) {
  // listProjectBots 返回已映射对象；直接查 raw row 时也兼容。
  const mapped = row && row.project_id ? mapProjectBot(row) : row
  if (!mapped) return undefined
  const config = mapped.config && typeof mapped.config === 'object' ? mapped.config : {}
  return {
    id: mapped.id, displayName: mapped.displayName, status: mapped.status,
    roles: Array.isArray(config.roles) ? config.roles : [],
    capabilities: Array.isArray(config.capabilities) ? config.capabilities : [],
    modelPlan: config.modelPlan, globalPolicy: config.globalPolicy || {},
    createdAt: mapped.createdAt || config.createdAt,
  }
}

/** 新项目默认配一个项目级 PM Bot，并建立唯一 PM 任职；零会话是允许的初始状态。 */
export function ensureDefaultPmBot(db) {
  const pid = requireProjectId(db)
  const botId = pmBotIdFor(pid)
  let bot = getProjectBot(db, botId)
  if (!bot) {
    bot = upsertProjectBot(db, {
      id: botId, displayName: '项目经理', source: 'builtin', status: 'active', capabilities: [], roles: ['PM'],
    })
  }
  let appointment = getActiveAppointment(db, PM_ROLE)
  if (!appointment) {
    const max = db.db.prepare('SELECT COALESCE(MAX(generation),0) AS n FROM project_appointments WHERE project_id=? AND role=?').get(pid, PM_ROLE)
    db.db.prepare("INSERT INTO project_appointments(project_id,role,bot_id,generation,status,appointed_by,appointed_at) VALUES (?,?,?,?, 'active', ?, ?)")
      .run(pid, PM_ROLE, botId, Number(max && max.n ? max.n : 0) + 1, 'project-default', nowIso())
    appointment = getActiveAppointment(db, PM_ROLE)
  } else if (appointment.botId !== botId) {
    throw fail('CONFLICT', '项目已有其他 PM Bot 任职，不能重置为默认 PM', { activePmBotId: appointment.botId })
  }
  return { bot, appointment }
}

export function getProjectBot(db, botId) {
  return mapProjectBot(db.db.prepare('SELECT * FROM project_bots WHERE project_id=? AND bot_id=?').get(requireProjectId(db), String(botId || '')))
}

export function listProjectBots(db) {
  return db.db.prepare('SELECT * FROM project_bots WHERE project_id=? ORDER BY created_at ASC, bot_id ASC')
    .all(requireProjectId(db)).map(mapProjectBot)
}

/**
 * 写项目级成员目录（不是权限）。全局模板可复用，但只有这里登记才成为项目成员；
 * 同名全局 Bot 不因显示名相同自动获得任职。
 */
export function upsertProjectBot(db, profile) {
  const p = profile || {}
  const botId = String(p.id || p.botId || '').trim()
  if (!botId) throw fail('INVALID', 'BotProfile 需要稳定 id')
  const displayName = String(p.displayName || p.name || botId).trim() || botId
  const status = p.status === 'disabled' ? 'disabled' : 'active'
  const source = String(p.source || 'project')
  const pid = requireProjectId(db)
  return db.tx(() => {
    const existing = db.db.prepare('SELECT * FROM project_bots WHERE project_id=? AND bot_id=?').get(pid, botId)
    const at = nowIso()
    const config = Object.assign({}, existing ? parseJson(existing.config_json, {}) : {}, p.config || {})
    for (const key of ['roles', 'capabilities', 'modelPlan', 'globalPolicy', 'createdAt', 'legacyPmSessionId']) {
      if (p[key] !== undefined) config[key] = p[key]
    }
    if (existing) {
      // 来源为旧 PM 的成员保留 legacy 指针；显式资料更新只改展示与配置，不改稳定 botId。
      const nextLegacy = p.legacyPmSessionId !== undefined ? p.legacyPmSessionId : existing.legacy_pm_session_id
      const nextSource = existing.source === 'legacy-pm' ? existing.source : source
      db.db.prepare('UPDATE project_bots SET display_name=?, status=?, source=?, legacy_pm_session_id=?, config_json=?, updated_at=? WHERE project_id=? AND bot_id=?')
        .run(displayName, status, nextSource, nextLegacy ?? null, jsonText(config), at, pid, botId)
    } else {
      db.db.prepare('INSERT INTO project_bots(project_id, bot_id, display_name, source, legacy_pm_session_id, status, config_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(pid, botId, displayName, source, p.legacyPmSessionId ?? null, status, jsonText(config), at, at)
    }
    return getProjectBot(db, botId)
  })
}

export function getActiveAppointment(db, role = PM_ROLE) {
  const row = db.db.prepare("SELECT * FROM project_appointments WHERE project_id=? AND role=? AND status='active' ORDER BY generation DESC LIMIT 1")
    .get(requireProjectId(db), role)
  if (!row) return undefined
  return {
    projectId: row.project_id, role: row.role, botId: row.bot_id, generation: Number(row.generation),
    status: row.status, appointedBy: row.appointed_by || undefined, appointedAt: row.appointed_at,
  }
}

export function listAppointments(db, role) {
  const pid = requireProjectId(db)
  const rows = role
    ? db.db.prepare('SELECT * FROM project_appointments WHERE project_id=? AND role=? ORDER BY generation DESC').all(pid, role)
    : db.db.prepare('SELECT * FROM project_appointments WHERE project_id=? ORDER BY role ASC, generation DESC').all(pid)
  return rows.map((row) => ({
    projectId: row.project_id, role: row.role, botId: row.bot_id, generation: Number(row.generation),
    status: row.status, appointedBy: row.appointed_by || undefined, appointedAt: row.appointed_at, endedAt: row.ended_at || undefined,
  }))
}

function activeBindings(db, botId) {
  return db.db.prepare("SELECT * FROM bot_main_bindings WHERE project_id=? AND bot_id=? AND status IN ('provisioning','active') ORDER BY generation DESC")
    .all(requireProjectId(db), botId)
}

export function mapBinding(row) {
  if (!row) return undefined
  return {
    id: row.id, projectId: row.project_id, botId: row.bot_id, sessionId: row.session_id || undefined,
    dshSessionId: row.dsh_session_id || undefined, status: row.status, credential: row.credential || undefined,
    generation: Number(row.generation), previousBindingId: row.previous_binding_id || undefined,
    createdAt: row.created_at, updatedAt: row.updated_at, activatedAt: row.activated_at || undefined, retiredAt: row.retired_at || undefined,
  }
}

// 显式重建的“意图”存 project_meta：旧 active 绑定在整个新建过程中保持不动，
// 直到 complete 事务原子切换。这样创建失败/取消不会留下“没有主绑定”的半成品。
const REBUILD_INTENT_PREFIX = 'bot.rebuild.intent.'
const REBUILD_RECEIPT_PREFIX = 'bot.rebuild.receipt.'

function readMetaJson(db, key) {
  const raw = db.getMeta(key)
  return raw ? parseJson(raw, null) : null
}
function clearMetaValue(db, key) {
  db.db.prepare('DELETE FROM project_meta WHERE key=?').run(key)
}
export function getPendingBotRebuild(db, botId) {
  return readMetaJson(db, REBUILD_INTENT_PREFIX + String(botId || ''))
}

// 预留超过该时长只标记为 stale 供用户核对/显式放弃；绝不自动退休，因为宿主可能已创建而回执丢失。
export const BOT_PROVISIONING_TTL_MS = 120000
function provisioningExpiry(createdAt) {
  const base = Date.parse(createdAt || '')
  return Number.isFinite(base) ? new Date(base + BOT_PROVISIONING_TTL_MS).toISOString() : undefined
}
function withProvisioningMeta(view, now) {
  const expiresAt = provisioningExpiry(view && view.createdAt)
  return Object.assign({}, view, { expiresAt, stale: Boolean(expiresAt && Number(now || Date.now()) >= Date.parse(expiresAt)) })
}

/** 只读列出正在预留的主会话（含重建意图）；供界面提示等待/过期核对/显式放弃。 */
export function listPendingBotProvisioning(db, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const out = []
  for (const row of db.db.prepare("SELECT * FROM bot_main_bindings WHERE project_id=? AND status='provisioning' ORDER BY created_at ASC").all(requireProjectId(db))) {
    const view = mapBinding(row)
    delete view.credential
    out.push(withProvisioningMeta(view, now))
  }
  for (const bot of listProjectBots(db)) {
    const intent = getPendingBotRebuild(db, bot.id)
    if (!intent) continue
    out.push(withProvisioningMeta({
      id: intent.bindingId, projectId: db.projectId, botId: bot.id, status: 'provisioning',
      generation: intent.generation, previousBindingId: intent.previousBindingId, previousSessionId: intent.previousSessionId,
      createdAt: intent.createdAt, updatedAt: intent.updatedAt, rebuilt: true,
    }, now))
  }
  return out
}

export function listBotBindings(db, options = {}) {
  const pid = requireProjectId(db)
  const rows = options.botId
    ? db.db.prepare('SELECT * FROM bot_main_bindings WHERE project_id=? AND bot_id=? ORDER BY generation DESC').all(pid, options.botId)
    : db.db.prepare('SELECT * FROM bot_main_bindings WHERE project_id=? ORDER BY created_at ASC, id ASC').all(pid)
  return rows.filter((row) => !options.status || row.status === options.status).map(mapBinding)
}

export function getActiveBindingForBot(db, botId) {
  const rows = activeBindings(db, String(botId || ''))
  return rows.length > 0 ? mapBinding(rows[0]) : undefined
}

/**
 * 把既有 sessions 行登记为该 Bot 的 active 主绑定。重复同一行/DSH ID 幂等；
 * 已有别的 active 绑定时调用方必须显式重建；重建时旧绑定退休但保留原引用。
 */
export function recordBotMainBinding(db, input = {}) {
  const botId = String(input.botId || '').trim()
  const sessionId = String(input.sessionId || '').trim()
  const dshSessionId = String(input.dshSessionId || '').trim()
  if (!botId || !sessionId || !dshSessionId) throw fail('INVALID', '主会话绑定需要 botId / sessionId / dshSessionId')
  const pid = requireProjectId(db)
  const existing = activeBindings(db, botId)
  if (existing.length > 1) throw fail('CONFLICT', 'Bot ' + botId + ' 有多个 active 主会话绑定，需先对账', { botId })
  const current = existing[0]
  if (current) {
    if (current.session_id === sessionId && current.dsh_session_id === dshSessionId && current.status === 'active') return mapBinding(current)
    if (!input.rebuildExisting) {
      throw fail('CONFLICT', 'Bot ' + botId + ' 已绑定其他主会话；不能静默覆盖', {
        botId, bindingId: current.id, boundSessionId: current.session_id, boundDshSessionId: current.dsh_session_id,
      })
    }
    if (input.expectedSessionId && current.session_id !== input.expectedSessionId) {
      throw fail('CONFLICT', 'Bot ' + botId + ' 的主绑定已变化，拒绝按旧状态重建', { botId, boundSessionId: current.session_id })
    }
  }
  return db.tx(() => {
    const at = nowIso()
    if (current) {
      db.db.prepare("UPDATE bot_main_bindings SET status='retired', retired_at=?, updated_at=? WHERE id=? AND status IN ('provisioning','active')")
        .run(at, at, current.id)
    }
    const generationRow = db.db.prepare('SELECT COALESCE(MAX(generation),0) AS n FROM bot_main_bindings WHERE project_id=? AND bot_id=?').get(pid, botId)
    const generation = Number(generationRow && generationRow.n ? generationRow.n : 0) + 1
    const id = input.id || newId('bmb')
    db.db.prepare("INSERT INTO bot_main_bindings(id,project_id,bot_id,session_id,dsh_session_id,status,generation,previous_binding_id,created_at,updated_at,activated_at) VALUES (?,?,?,?,?,'active',?,?,?,?,?)")
      .run(id, pid, botId, sessionId, dshSessionId, generation, current ? current.id : null, at, at, at)
    return mapBinding(db.db.prepare('SELECT * FROM bot_main_bindings WHERE id=?').get(id))
  })
}

/** 兼容旧 PM 行：同一项目默认 PM Bot 的默认绑定；已有同一映射幂等，不新增会话行。 */
export function syncLegacyPmBinding(db, sessionRow) {
  const row = sessionRow
  if (!row || row.kind !== 'pm' || row.status !== 'active') return { changed: false, reason: 'not-active-pm' }
  const pid = requireProjectId(db)
  const botId = pmBotIdFor(pid)
  if (!row.dshSessionId && !row.dsh_session_id) return { changed: false, reason: 'no-dsh-session' }
  const sessionId = row.id
  const dshSessionId = row.dshSessionId || row.dsh_session_id
  return db.tx(() => {
    const appointment = getActiveAppointment(db, PM_ROLE)
    if (appointment && appointment.botId !== botId) {
      throw fail('CONFLICT', '项目已有其他 PM Bot 任职，旧 PM 行不能自动取得 PM 权限', {
        activePmBotId: appointment.botId, legacySessionId: sessionId,
      })
    }
    const existingBot = getProjectBot(db, botId)
    const bindingBefore = activeBindings(db, botId)
    let changed = false
    if (!existingBot) {
      upsertProjectBot(db, { id: botId, displayName: '项目经理', source: 'legacy-pm', status: 'active', legacyPmSessionId: sessionId })
      changed = true
    } else if (existingBot.legacyPmSessionId !== sessionId) {
      db.db.prepare('UPDATE project_bots SET legacy_pm_session_id=?, updated_at=? WHERE project_id=? AND bot_id=?').run(sessionId, nowIso(), pid, botId)
      changed = true
    }
    if (!appointment) {
      const maxRow = db.db.prepare('SELECT COALESCE(MAX(generation),0) AS n FROM project_appointments WHERE project_id=? AND role=?').get(pid, PM_ROLE)
      db.db.prepare("INSERT INTO project_appointments(project_id,role,bot_id,generation,status,appointed_by,appointed_at) VALUES (?,?,?,?, 'active', ?, ?)")
        .run(pid, PM_ROLE, botId, Number(maxRow.n || 0) + 1, 'legacy-pm-migration', nowIso())
      changed = true
    }
    const binding = recordBotMainBinding(db, { botId, sessionId, dshSessionId, rebuildExisting: true })
    if (bindingBefore.length !== 1 || bindingBefore[0].session_id !== sessionId || bindingBefore[0].dsh_session_id !== dshSessionId || bindingBefore[0].status !== 'active') changed = true
    return { changed, botId, appointment: getActiveAppointment(db, PM_ROLE) }
  })
}

/** 新项目或轮换后调用：绑定到当前旧 PM 行；同 Bot 换会话只退休旧 binding，不更换任职。 */
export function ensureLegacyPmMapping(db, sessionRow) {
  return syncLegacyPmBinding(db, sessionRow)
}

/**
 * 统一成员解析（会话行 → Bot 身份 / 任职 / 是否主会话）。不写库。
 * 旧 PM 行在未执行迁移时仍可得到与默认 PM Bot 一致的兼容解析；这不会让同名普通 Bot 获得 PM 权。
 */
export function resolveSessionMember(db, row) {
  if (!db || !row) return undefined
  const pid = db.projectId
  const ctx = contextOfRow(row)
  const active = row.status === 'active'
  if (row.kind === 'pm') {
    const activePmCount = Number(db.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE project_id=? AND kind='pm' AND status='active'").get(pid).n || 0)
    if (activePmCount !== 1) return undefined
    const appt = getActiveAppointment(db, PM_ROLE)
    if (appt && appt.botId !== pmBotIdFor(pid)) return undefined
    return {
      botId: pmBotIdFor(pid), roles: active ? [PM_ROLE] : [], sessionRole: 'main', member: active,
      appointment: appt || undefined, compatibility: !appt, originKind: 'pm', sessionId: row.id,
    }
  }
  if (row.kind === 'bot') {
    const botId = typeof ctx.botId === 'string' && ctx.botId ? ctx.botId : ''
    if (!botId) return undefined
    const managed = getProjectBot(db, botId)
    // 停用/移除的成员立即失去工具面（权限撤除不等缓存 TTL、不等下一轮）。
    if (managed && managed.status !== 'active') return undefined
    const binding = getActiveBindingForBot(db, botId)
    const main = ctx.botRole === 'main' || row.role === 'bot-main' || Boolean(binding && binding.sessionId === row.id)
    const appointment = main && active ? getActiveAppointment(db, PM_ROLE) : undefined
    const roles = appointment && appointment.botId === botId ? [PM_ROLE] : []
    return {
      botId, roles, sessionRole: main ? 'main' : 'run', member: active && main,
      appointment: roles.length ? appointment : undefined, originKind: 'bot', sessionId: row.id,
    }
  }
  const botId = typeof ctx.botId === 'string' && ctx.botId ? ctx.botId : undefined
  if (!botId) return undefined
  // I3：项目成员被停用/移除时，运行中的任务/QA 执行会话也立即失去工具面（旧库没有 project_bots 行时保持兼容）。
  const managed = getProjectBot(db, botId)
  if (managed && managed.status !== 'active') {
    return { botId, roles: [], sessionRole: 'run', member: false, disabled: true, originKind: row.kind, sessionId: row.id }
  }
  return { botId, roles: [], sessionRole: 'run', member: false, originKind: row.kind, sessionId: row.id }
}

/** 按 botId 找 active 主会话（先版本化绑定，再兼容旧 kind=bot 行）。 */
export function findBotMainSessionRow(db, botId) {
  const id = String(botId || '')
  if (!id) return undefined
  const binding = getActiveBindingForBot(db, id)
  if (binding && binding.sessionId) {
    const row = store.getSession(db, binding.sessionId)
    if (row && row.status === 'active') return row
  }
  // 曾进入版本化绑定（含 retired）的旧行不能再从 legacy 回退复活；
  // 旧绑定失效后只有显式重建才能产生新主会话。
  const everBound = new Set(listBotBindings(db, { botId: id }).map((item) => item.sessionId).filter(Boolean))
  const rows = store.listSessions(db, { kind: 'bot', status: 'active' }).filter((row) => {
    if (everBound.has(row.id)) return false
    const ctx = row.context && typeof row.context === 'object' ? row.context : parseJson(row.context_json, {})
    return ctx.botId === id && (ctx.botRole === 'main' || row.role === 'bot-main' || !ctx.botRole)
  })
  return rows.find((row) => row.role === 'bot-main') || rows[0]
}

/** 当前在任 PM 的主会话：任职是权威，旧 kind=pm 仅在尚未建立任职时兼容。 */
export function findPmMainSessionRow(db) {
  const appt = getActiveAppointment(db, PM_ROLE)
  if (appt) return findBotMainSessionRow(db, appt.botId)
  const rows = store.listSessions(db, { kind: 'pm', status: 'active' })
  return rows.length === 1 ? rows[0] : undefined
}

/**
 * P0 botSessions 读模型（Control Room / 客户端先查再建）的统一版本：
 * 包含已迁移 PM Bot、普通 Bot 主会话以及尚未回填 binding 的旧 kind=bot 行。
 * 同一行只出现一次；同一 botId 的多条 active 行保留，交由调用方按冲突阻断。
 */
export function listBotMainSessions(db) {
  const out = []
  const seenSessions = new Set()
  const allBindings = listBotBindings(db)
  const everBound = new Set(allBindings.map((item) => item.sessionId).filter(Boolean))
  for (const binding of allBindings) {
    if (binding.status !== 'active' || !binding.sessionId) continue
    const row = store.getSession(db, binding.sessionId)
    if (!row || row.status !== 'active') continue
    seenSessions.add(row.id)
    out.push({ id: row.id, botId: binding.botId, dshSessionId: binding.dshSessionId || row.dshSessionId, name: row.name, bindingId: binding.id, generation: binding.generation })
  }
  for (const row of store.listSessions(db, { kind: 'bot', status: 'active' })) {
    // 只在从未进入版本化绑定的旧库上兼容回填；已 retired 的旧行不会重新冒出来。
    if (seenSessions.has(row.id) || everBound.has(row.id)) continue
    const ctx = row.context && typeof row.context === 'object' ? row.context : parseJson(row.context_json, {})
    if (!ctx.botId) continue
    seenSessions.add(row.id)
    out.push({ id: row.id, botId: ctx.botId, dshSessionId: row.dshSessionId, name: row.name })
  }
  for (const row of store.listSessions(db, { kind: 'pm', status: 'active' })) {
    if (seenSessions.has(row.id) || everBound.has(row.id)) continue
    const appt = getActiveAppointment(db, PM_ROLE)
    if (appt && appt.botId !== pmBotIdFor(db.projectId)) continue
    seenSessions.add(row.id)
    out.push({ id: row.id, botId: pmBotIdFor(db.projectId), dshSessionId: row.dshSessionId, name: row.name })
  }
  return out
}

/** I3：模型/人格/能力/权限配置快照。返回给执行器在下一个安全边界使用，现有 Run 保留审计输入。 */
export function botExecutionConfig(db, botId) {
  const bot = getProjectBot(db, botId)
  const config = bot && bot.config ? bot.config : {}
  return {
    modelPlan: config.modelPlan && typeof config.modelPlan === 'object' ? config.modelPlan : {},
    rolePrompt: typeof config.rolePrompt === 'string' ? config.rolePrompt : '',
    capabilities: Array.isArray(config.capabilities) ? config.capabilities : [],
    globalPolicy: config.globalPolicy && typeof config.globalPolicy === 'object' ? config.globalPolicy : {},
    limits: config.limits && typeof config.limits === 'object' ? config.limits : undefined,
    configVersion: Number(config.configVersion || 1),
  }
}

function globTool(pattern, name) {
  const p = String(pattern || '')
  if (p === '*' || p === name) return true
  if (!p.includes('*')) return false
  return new RegExp('^' + p.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(name)
}

/** I3：Bot 工具权限决策。显式禁用优先；配置了能力工具清单时只放行其中匹配的工具。 */
export function botToolDecision(actor, toolName) {
  if (!actor || !actor.botId || !actor.db) return { allowed: true }
  const config = botExecutionConfig(actor.db, actor.botId)
  const denied = config.globalPolicy && Array.isArray(config.globalPolicy.deniedTools) ? config.globalPolicy.deniedTools : []
  if (denied.some((pattern) => globTool(pattern, toolName))) {
    return { allowed: false, reason: 'Bot ' + actor.botId + ' 的全局策略明确禁止工具 ' + toolName }
  }
  const rules = []
  for (const cap of config.capabilities) {
    if (cap && Array.isArray(cap.tools)) rules.push(...cap.tools)
  }
  if (rules.length > 0 && !rules.some((pattern) => globTool(pattern, toolName))) {
    return { allowed: false, reason: 'Bot ' + actor.botId + ' 的能力配置未授予工具 ' + toolName }
  }
  return { allowed: true }
}

/** I3：停用前展示/校验影响。任何一项未处置都返回结构化阻断原因，不静默停用。 */
export function botDisableImpact(db, botId) {
  const id = String(botId || '')
  const pid = requireProjectId(db)
  const appointment = getActiveAppointment(db, PM_ROLE)
  const activeAssignments = Number(db.db.prepare("SELECT COUNT(*) AS n FROM assignments WHERE project_id=? AND owner_bot_id=? AND status='active'").get(pid, id).n)
  const activeSchedules = Number(db.db.prepare("SELECT COUNT(*) AS n FROM bot_schedules WHERE project_id=? AND bot_id=? AND status='active'").get(pid, id).n)
  const channels = db.db.prepare("SELECT m.channel_id, c.name FROM bot_channel_members m JOIN bot_channels c ON c.id=m.channel_id AND c.project_id=m.project_id WHERE m.project_id=? AND m.member_type='bot' AND m.member_id=? AND c.status='active'").all(pid, id)
  const deliverables = Number(db.db.prepare("SELECT COUNT(*) AS n FROM bot_outbox WHERE project_id=? AND state='pending'").get(pid).n)
  const binding = getActiveBindingForBot(db, id)
  return {
    botId: id, pmAppointment: Boolean(appointment && appointment.botId === id),
    activeAssignments, activeSchedules, channelCount: channels.length, channels: channels.map((row) => ({ id: row.channel_id, name: row.name })),
    pendingDeliveries: deliverables, activeMainBinding: binding ? binding.status : null,
    blocked: Boolean((appointment && appointment.botId === id) || activeAssignments > 0 || activeSchedules > 0 || channels.length > 0),
  }
}

/** I3：更新项目成员资料/配置/启停。稳定 botId 不变；配置版本递增供 Run 审计。 */
export function updateBotRecord(db, input = {}) {
  const botId = String(input.botId || input.id || '')
  const current = getProjectBot(db, botId)
  if (!current) throw fail('NOT_FOUND', 'Bot 不存在：' + botId)
  const patch = input.profile && typeof input.profile === 'object' ? input.profile : input
  const nextStatus = patch.status === undefined ? current.status : (patch.status === 'disabled' ? 'disabled' : patch.status === 'active' ? 'active' : null)
  if (!nextStatus) throw fail('INVALID', 'Bot status 只能是 active 或 disabled')
  const nextName = patch.displayName === undefined ? current.displayName : String(patch.displayName || '').trim()
  if (!nextName) throw fail('INVALID', 'Bot displayName 不能为空')
  if (nextStatus === 'disabled' && current.status !== 'disabled') {
    const impact = botDisableImpact(db, botId)
    if (impact.blocked) {
      throw fail('BOT_DISABLE_BLOCKED', '停用前必须先处理当前影响：在任 PM/活动任务/日程/频道投递', { code: 'BOT_DISABLE_BLOCKED', impact })
    }
  }
  const oldConfig = current.config && typeof current.config === 'object' ? current.config : {}
  const incoming = patch.config && typeof patch.config === 'object' ? patch.config : {}
  const nextConfig = { ...oldConfig, ...incoming, configVersion: Number(oldConfig.configVersion || 1) + (input.incrementVersion === false ? 0 : 1) }
  for (const key of ['roles', 'capabilities', 'modelPlan', 'globalPolicy', 'rolePrompt', 'limits']) {
    if (patch[key] !== undefined) nextConfig[key] = patch[key]
  }
  return db.tx(() => {
    const at = nowIso()
    db.db.prepare('UPDATE project_bots SET display_name=?, status=?, config_json=?, updated_at=? WHERE project_id=? AND bot_id=?')
      .run(nextName, nextStatus, jsonText(nextConfig), at, db.projectId, botId)
    return getProjectBot(db, botId)
  })
}

/**
 * I3：更换项目 PM（不是更换会话）。先确认新 Bot 是 active 成员且有可用主会话，再在一个事务中
 * 结束旧任职、写新任职、提升权限版本。失败保持原 PM。旧 Bot 的私人记忆不迁移。
 */
export function appointPmBot(db, input = {}) {
  const pid = requireProjectId(db)
  const nextBotId = String(input.botId || '')
  const nextBot = getProjectBot(db, nextBotId)
  if (!nextBot || nextBot.status !== 'active') throw fail('NOT_FOUND', '新任 PM 候选不是当前项目的 active 成员', { botId: nextBotId })
  const current = getActiveAppointment(db, PM_ROLE)
  if (current && current.botId === nextBotId) return { changed: false, appointment: current, previousBotId: nextBotId }
  const nextMain = findBotMainSessionRow(db, nextBotId)
  if (!nextMain || !nextMain.dshSessionId) {
    throw fail('MISSING_PREREQUISITE', '新 PM 候选没有可用的主会话；先打开/恢复其主会话再任命', { botId: nextBotId, code: 'NEW_PM_UNAVAILABLE' })
  }
  const previousMain = current ? findBotMainSessionRow(db, current.botId) : undefined
  const beforePermissions = Number(db.getMeta('permissions.version') || 1)
  return db.tx(() => {
    const at = nowIso()
    if (current) {
      db.db.prepare("UPDATE project_appointments SET status='ended', ended_at=? WHERE project_id=? AND role=? AND generation=?")
        .run(at, pid, PM_ROLE, current.generation)
      if (previousMain && previousMain.kind === 'pm') {
        const previousContext = previousMain.context && typeof previousMain.context === 'object' ? previousMain.context : {}
        store.endSession(db, { id: previousMain.id, status: 'ended' })
        store.updateSession(db, { id: previousMain.id, context: { ...previousContext, archived: true, archivedReason: 'pm bot replaced', supersededByDshSessionId: nextMain.dshSessionId } })
        // 旧 kind=pm 行已归档，其有效主绑定同时退休；旧 Bot 若仍是成员，下次显式打开会建立自己的普通主会话，不复活旧 PM 权限。
        const previousBinding = getActiveBindingForBot(db, current.botId)
        if (previousBinding && previousBinding.sessionId === previousMain.id) {
          db.db.prepare("UPDATE bot_main_bindings SET status='retired', retired_at=?, updated_at=? WHERE id=?").run(at, at, previousBinding.id)
        }
      }
    }
    const max = db.db.prepare('SELECT COALESCE(MAX(generation),0) AS n FROM project_appointments WHERE project_id=? AND role=?').get(pid, PM_ROLE)
    const generation = Number(max && max.n ? max.n : 0) + 1
    db.db.prepare("INSERT INTO project_appointments(project_id,role,bot_id,generation,status,appointed_by,appointed_at) VALUES (?,?,?,?, 'active', ?, ?)")
      .run(pid, PM_ROLE, nextBotId, generation, String(input.appointedBy || 'user'), at)
    const permissionsVersion = beforePermissions + 1
    db.setMeta('permissions.version', String(permissionsVersion))
    db.appendEvent({
      kind: 'project/pm-appointed', subjectType: 'project_bot', subjectId: nextBotId,
      actorSession: nextMain.dshSessionId,
      payload: {
        role: PM_ROLE, fromBotId: current ? current.botId : undefined, toBotId: nextBotId, generation,
        fromSessionId: previousMain ? previousMain.id : undefined, toSessionId: nextMain.id,
        toolsRevoked: true, memoryTransfer: false, permissionsVersion,
      },
    })
    return {
      changed: true, appointment: getActiveAppointment(db, PM_ROLE), previousBotId: current ? current.botId : undefined,
      previousDshSessionId: previousMain ? previousMain.dshSessionId : undefined, newDshSessionId: nextMain.dshSessionId, permissionsVersion,
    }
  })
}

function rawSessionProjection(row) {
  return {
    id: row.id, kind: row.kind, role: row.role, name: row.name, status: row.status,
    dshSessionId: row.dsh_session_id || undefined, sliceId: row.slice_id || undefined,
  }
}

function insertProvisioning(db, input) {
  const pid = requireProjectId(db)
  const max = db.db.prepare('SELECT COALESCE(MAX(generation),0) AS n FROM bot_main_bindings WHERE project_id=? AND bot_id=?').get(pid, input.botId)
  const at = nowIso()
  const generation = Number(max && max.n ? max.n : 0) + 1
  const id = newId('bmb')
  const credential = newId('bcred')
  db.db.prepare("INSERT INTO bot_main_bindings(id,project_id,bot_id,status,credential,generation,previous_binding_id,created_at,updated_at) VALUES (?,?,?,'provisioning',?,?,?,?,?)")
    .run(id, pid, input.botId, credential, generation, input.previousBindingId || null, at, at)
  db.appendEvent({
    kind: 'bot/session-provisioning-requested', subjectType: 'project_bot', subjectId: input.botId,
    payload: { bindingId: id, generation, previousBindingId: input.previousBindingId || undefined, rebuild: Boolean(input.previousBindingId) },
  })
  return mapBinding(db.db.prepare('SELECT * FROM bot_main_bindings WHERE id=?').get(id))
}

/**
 * I1 服务端预留唯一创建权：同一 Bot 同时最多一个 provisioning/active 绑定。
 * 这里不调用宿主；调用方拿到 credential 后才可创建 DSH 会话并 complete。
 */
export function reserveBotMainSession(db, input = {}) {
  const botId = String(input.botId || '').trim()
  const bot = getProjectBot(db, botId)
  if (!bot || bot.status !== 'active') throw fail('NOT_FOUND', 'Bot ' + botId + ' 不是当前项目的 active 成员，不能创建主会话', { botId })
  const active = activeBindings(db, botId)
  if (active.length > 1) throw fail('CONFLICT', 'Bot ' + botId + ' 存在多个 active/provisioning 主会话绑定，需先对账', { botId })
  const current = active[0]
  if (current && current.status === 'provisioning') {
    // 同时只有一个创建者：非创建者拿不到凭据，只能重查等待结果，不能再调一次宿主 create。
    const view = mapBinding(current)
    delete view.credential
    const binding = withProvisioningMeta(view)
    return { mode: 'provisioning', created: false, binding, stale: binding.stale, expiresAt: binding.expiresAt }
  }
  if (current && current.status === 'active') {
    if (!input.rebuildExisting) {
      const row = current.session_id ? store.getSession(db, current.session_id) : undefined
      return { mode: 'existing', created: false, binding: mapBinding(current), session: row }
    }
    if (String(input.expectedDshSessionId || '') !== String(current.dsh_session_id || '')) {
      throw fail('CONFLICT', 'Bot ' + botId + ' 的主会话绑定已变化，拒绝按旧状态重建', {
        botId, boundDshSessionId: current.dsh_session_id || null, expectedDshSessionId: input.expectedDshSessionId || null,
      })
    }
    const intentKey = REBUILD_INTENT_PREFIX + botId
    const pending = getPendingBotRebuild(db, botId)
    if (pending) {
      // 幂等：同一旧绑定上的重建仍在进行。只回意图标识，不回凭据，旧 active 原样保留。
      const binding = withProvisioningMeta({
        id: pending.bindingId, botId, status: 'provisioning', generation: pending.generation,
        previousBindingId: pending.previousBindingId, createdAt: pending.createdAt, updatedAt: pending.updatedAt,
      })
      return { mode: 'provisioning', created: false, binding, stale: binding.stale, expiresAt: binding.expiresAt }
    }
    return db.tx(() => {
      const at = nowIso()
      const pid = requireProjectId(db)
      const max = db.db.prepare('SELECT COALESCE(MAX(generation),0) AS n FROM bot_main_bindings WHERE project_id=? AND bot_id=?').get(pid, botId)
      const intent = {
        botId, credential: newId('bcred'), bindingId: newId('bmb'),
        previousBindingId: current.id, previousSessionId: current.session_id || null,
        expectedDshSessionId: String(input.expectedDshSessionId || ''),
        generation: Number(max && max.n ? max.n : 0) + 1, createdAt: at, updatedAt: at,
      }
      db.setMeta(intentKey, jsonText(intent))
      db.appendEvent({
        kind: 'bot/session-rebuild-requested', subjectType: 'project_bot', subjectId: botId,
        payload: { bindingId: intent.bindingId, generation: intent.generation, previousBindingId: current.id, previousDshSessionId: intent.expectedDshSessionId },
      })
      return Object.assign({
        mode: 'provisioning', created: true,
        binding: {
          id: intent.bindingId, botId, status: 'provisioning', credential: intent.credential,
          generation: intent.generation, previousBindingId: current.id, createdAt: at, updatedAt: at,
        },
      }, withProvisioningMeta({ createdAt: at }))
    })
  }
  // 未回填绑定的旧 kind=bot / 旧 PM：先只读找主会话；存在则登记为 active，不新开 DSH。
  const legacy = findBotMainSessionRow(db, botId)
  if (legacy && legacy.dshSessionId) {
    const binding = recordBotMainBinding(db, { botId, sessionId: legacy.id, dshSessionId: legacy.dshSessionId })
    db.appendEvent({
      kind: 'bot/session-binding-backfilled', subjectType: 'project_bot', subjectId: botId,
      payload: { bindingId: binding.id, sessionId: legacy.id, dshSessionId: legacy.dshSessionId, source: 'legacy-compat' },
    })
    return { mode: 'existing', created: false, binding, session: legacy }
  }
  const binding = insertProvisioning(db, { botId })
  return Object.assign({ mode: 'provisioning', created: true, binding }, withProvisioningMeta({ createdAt: binding.createdAt }))
}

/**
 * 显式重建的原子收尾：旧 active 绑定在此之前一直保留。这里在单个事务中
 * 归档旧会话行 → 退休旧绑定 → 建新行并激活新绑定；取消或失败完全不碰旧绑定。
 */
function completeBotRebuild(db, input) {
  const { botId, credential, dshSessionId, intent } = input
  const pid = requireProjectId(db)
  const intentKey = REBUILD_INTENT_PREFIX + botId
  const receiptKey = REBUILD_RECEIPT_PREFIX + botId
  const receipt = readMetaJson(db, receiptKey)
  if (receipt && receipt.credential === credential) {
    if (receipt.dshSessionId !== dshSessionId) throw fail('CONFLICT', '凭据已用于另一条 DSH 会话', { botId })
    const doneRow = db.db.prepare('SELECT * FROM bot_main_bindings WHERE id=? AND project_id=?').get(receipt.bindingId, pid)
    if (!doneRow) throw fail('NOT_FOUND', '重建结果不存在', { botId })
    return { reused: true, binding: mapBinding(doneRow), session: store.getSession(db, receipt.sessionId) }
  }
  return db.tx(() => {
    const live = activeBindings(db, botId)
    if (live.length !== 1 || live[0].id !== intent.previousBindingId || live[0].status !== 'active') {
      throw fail('CONFLICT', 'Bot ' + botId + ' 的主会话绑定已变化，拒绝按旧状态重建', {
        botId, previousBindingId: intent.previousBindingId, expectedDshSessionId: intent.expectedDshSessionId,
      })
    }
    const old = mapBinding(live[0])
    if (old.dshSessionId !== intent.expectedDshSessionId) {
      throw fail('CONFLICT', 'Bot ' + botId + ' 的主会话绑定已变化，拒绝按旧状态重建', {
        botId, boundDshSessionId: old.dshSessionId || null, expectedDshSessionId: intent.expectedDshSessionId,
      })
    }
    const oldRow = old.sessionId ? store.getSession(db, old.sessionId) : undefined
    if (!oldRow) throw fail('CONFLICT', '原主会话记录不存在，不能按旧状态重建', { botId, oldDshSessionId: old.dshSessionId })
    if (oldRow.status !== 'active') throw fail('CONFLICT', '原主会话已结束，不能按旧状态重建', { botId, oldSessionId: oldRow.id })
    const collision = store.findSessionByDshId(db, dshSessionId)
    if (collision && collision.id !== oldRow.id) {
      throw fail('CONFLICT', '目标 DSH 会话已属于其他项目会话记录，不能重复使用', { botId, dshSessionId, sessionId: collision.id })
    }
    const isDefaultPm = botId === pmBotIdFor(pid)
    const appt = getActiveAppointment(db, PM_ROLE)
    const usesLegacyPmRow = isDefaultPm && (!appt || appt.botId === botId)
    if (usesLegacyPmRow) {
      const otherActivePm = store.listSessions(db, { kind: 'pm', status: 'active' }).filter((row) => row.id !== oldRow.id)
      if (otherActivePm.length > 0) throw fail('CONFLICT', '项目已有其他 active PM 会话', { botId, activeSessionId: otherActivePm[0].id })
    }
    const at = nowIso()
    const previousContext = contextOfRow(oldRow)
    store.endSession(db, { id: oldRow.id, status: 'ended' })
    let row
    if (usesLegacyPmRow) {
      row = store.createSession(db, {
        kind: 'pm', role: 'PM', dshSessionId,
        context: { botId, botRole: 'main', source: 'project-workbench', createdBy: 'bot-rebuild', replacesSessionId: oldRow.id, previousDshSessionId: old.dshSessionId },
      })
    } else {
      row = store.createSession(db, {
        kind: 'bot', name: 'Bot主会话-' + botId, role: 'bot-main', dshSessionId,
        context: { botId, botRole: 'main', createdBy: 'bot-rebuild', replacesSessionId: oldRow.id, previousDshSessionId: old.dshSessionId },
      })
    }
    store.updateSession(db, {
      id: oldRow.id,
      context: {
        ...previousContext, botId, botRole: 'main', archived: true,
        archivedReason: 'bot session rebuilt', supersededBySessionId: row.id,
        supersededByDshSessionId: dshSessionId,
      },
    })
    const retired = db.db.prepare("UPDATE bot_main_bindings SET status='retired', retired_at=?, updated_at=? WHERE id=? AND status='active'").run(at, at, old.id)
    if (Number(retired && retired.changes) !== 1) throw fail('CONFLICT', '主会话绑定已变化，拒绝按旧状态重建', { botId })
    const maxRow = db.db.prepare('SELECT COALESCE(MAX(generation),0) AS n FROM bot_main_bindings WHERE project_id=? AND bot_id=?').get(pid, botId)
    const generation = Number(maxRow && maxRow.n ? maxRow.n : 0) + 1
    const newBindingId = newId('bmb')
    db.db.prepare("INSERT INTO bot_main_bindings(id,project_id,bot_id,session_id,dsh_session_id,status,generation,previous_binding_id,created_at,updated_at,activated_at) VALUES (?,?,?,?,?,'active',?,?,?,?,?)")
      .run(newBindingId, pid, botId, row.id, dshSessionId, generation, old.id, at, at, at)
    if (usesLegacyPmRow) {
      try { db.db.prepare('UPDATE project_bots SET legacy_pm_session_id=?, updated_at=? WHERE project_id=? AND bot_id=?').run(row.id, at, pid, botId) } catch { /* 兼容字段可缺 */ }
    }
    db.appendEvent({
      kind: 'session/rebind', subjectType: 'session', subjectId: row.id, actorSession: dshSessionId,
      payload: {
        botId, fromSessionId: oldRow.id, fromDshSessionId: old.dshSessionId,
        toSessionId: row.id, toDshSessionId: dshSessionId, reason: 'explicit-rebuild',
      },
    })
    db.appendEvent({
      kind: 'bot/session-activated', subjectType: 'project_bot', subjectId: botId, actorSession: dshSessionId,
      payload: { bindingId: newBindingId, sessionId: row.id, dshSessionId, generation, rebuilt: true, previousBindingId: old.id, reusedSession: false },
    })
    clearMetaValue(db, intentKey)
    db.setMeta(receiptKey, jsonText({ credential, botId, dshSessionId, bindingId: newBindingId, sessionId: row.id, at }))
    return { reused: false, binding: mapBinding(db.db.prepare('SELECT * FROM bot_main_bindings WHERE id=?').get(newBindingId)), session: store.getSession(db, row.id) }
  })
}

/**
 * 宿主会话创建后的唯一回写入口：校验 credential，重复回调只确认已有结果。
 * 在同一个 DB 事务中创建/认领 sessions 行并激活绑定；不在这里调用宿主。
 */
export function completeBotMainProvisioning(db, input = {}) {
  const botId = String(input.botId || '').trim()
  const credential = String(input.credential || '').trim()
  const dshSessionId = String(input.dshSessionId || '').trim()
  if (!botId || !credential || !dshSessionId) throw fail('INVALID', 'completeBotMainProvisioning 需要 botId / credential / dshSessionId')
  const pid = requireProjectId(db)
  const intent = getPendingBotRebuild(db, botId)
  if (intent) {
    if (intent.credential !== credential) throw fail('NOT_FOUND', '会话创建凭据不存在或已失效', { botId })
    return completeBotRebuild(db, { botId, credential, dshSessionId, intent })
  }
  const receipt = readMetaJson(db, REBUILD_RECEIPT_PREFIX + botId)
  if (receipt && receipt.credential === credential) {
    if (receipt.dshSessionId !== dshSessionId) throw fail('CONFLICT', '凭据已用于另一条 DSH 会话', { botId })
    const doneRow = db.db.prepare('SELECT * FROM bot_main_bindings WHERE id=? AND project_id=?').get(receipt.bindingId, pid)
    if (!doneRow) throw fail('NOT_FOUND', '重建结果不存在', { botId })
    return { reused: true, binding: mapBinding(doneRow), session: store.getSession(db, receipt.sessionId) }
  }
  const bindingRow = db.db.prepare('SELECT * FROM bot_main_bindings WHERE project_id=? AND credential=?').get(pid, credential)
  if (!bindingRow) throw fail('NOT_FOUND', '会话创建凭据不存在或已失效', { botId })
  const binding = mapBinding(bindingRow)
  if (binding.botId !== botId) throw fail('INVALID', '凭据不属于该 Bot', { botId, bindingBotId: binding.botId })
  if (binding.status === 'retired') throw fail('CONFLICT', '该创建凭据已失效，不能回写', { botId, bindingId: binding.id })
  const existingByDsh = store.findSessionByDshId(db, dshSessionId)
  if (existingByDsh && existingByDsh.id !== binding.sessionId) {
    const member = resolveSessionMember(db, existingByDsh)
    if (!member || member.botId !== botId || member.sessionRole !== 'main') {
      throw fail('CONFLICT', '目标 DSH 会话已属于其他成员/执行会话，不能用于此 Bot 主绑定', { botId, dshSessionId, sessionId: existingByDsh.id })
    }
  }
  return db.tx(() => {
    if (binding.status === 'active') {
      if (binding.dshSessionId !== dshSessionId) throw fail('CONFLICT', '凭据已用于另一条 DSH 会话', { botId })
      return { reused: true, binding, session: binding.sessionId ? store.getSession(db, binding.sessionId) : existingByDsh }
    }
    let row = existingByDsh
    if (!row) {
      const isDefaultPm = botId === pmBotIdFor(pid)
      const appt = getActiveAppointment(db, PM_ROLE)
      const usesLegacyPmRow = isDefaultPm && (!appt || appt.botId === botId)
      if (usesLegacyPmRow) {
        const activePm = store.listSessions(db, { kind: 'pm', status: 'active' })[0]
        if (activePm && activePm.dshSessionId !== dshSessionId) throw fail('CONFLICT', '项目已有其他 active PM 会话', { botId, activeSessionId: activePm.id })
        row = store.createSession(db, {
          kind: 'pm', role: 'PM', dshSessionId,
          context: { botId, botRole: 'main', source: 'project-workbench', createdBy: 'bot-provisioning' },
        })
      } else {
        row = store.createSession(db, {
          kind: 'bot', name: 'Bot主会话-' + botId, role: 'bot-main', dshSessionId,
          context: { botId, botRole: 'main', createdBy: 'bot-provisioning' },
        })
      }
    }
    const at = nowIso()
    db.db.prepare("UPDATE bot_main_bindings SET status='active', session_id=?, dsh_session_id=?, activated_at=?, updated_at=? WHERE id=?")
      .run(row.id, dshSessionId, at, at, binding.id)
    db.appendEvent({
      kind: 'bot/session-activated', subjectType: 'project_bot', subjectId: botId, actorSession: dshSessionId,
      payload: { bindingId: binding.id, sessionId: row.id, dshSessionId, generation: binding.generation, reusedSession: Boolean(existingByDsh) },
    })
    if (botId === pmBotIdFor(pid)) {
      const appt = getActiveAppointment(db, PM_ROLE)
      // 默认 PM Bot 不在任时也可以是普通项目成员（kind=bot）；只有它在任/尚未任命时才走旧 PM 兼容映射。
      if (!appt || appt.botId === botId) ensureLegacyPmMapping(db, row)
    }
    return { reused: Boolean(existingByDsh), binding: mapBinding(db.db.prepare('SELECT * FROM bot_main_bindings WHERE id=?').get(binding.id)), session: store.getSession(db, row.id) }
  })
}

/** 创建失败/超时后的预留释放：只退休本次 provisioning，不影响任何已有 active 会话。 */
export function abortBotMainProvisioning(db, input = {}) {
  const botId = String(input.botId || '').trim()
  const credential = String(input.credential || '').trim()
  requireProjectId(db)
  const intent = getPendingBotRebuild(db, botId)
  if (intent && intent.credential === credential) {
    const intentKey = REBUILD_INTENT_PREFIX + botId
    db.tx(() => {
      clearMetaValue(db, intentKey)
      db.appendEvent({
        kind: 'bot/session-rebuild-aborted', subjectType: 'project_bot', subjectId: botId,
        payload: { bindingId: intent.bindingId, previousBindingId: intent.previousBindingId, credentialUsed: false, reason: String(input.reason || 'host-create-failed').slice(0, 200) },
      })
    })
    return { aborted: true, bindingId: intent.bindingId, previousBindingPreserved: true }
  }
  const row = db.db.prepare('SELECT * FROM bot_main_bindings WHERE project_id=? AND credential=? AND bot_id=?').get(db.projectId, credential, botId)
  if (!row) return { aborted: false, reason: 'reservation-not-found' }
  if (row.status !== 'provisioning') return { aborted: false, reason: 'not-provisioning', status: row.status }
  const at = nowIso()
  db.tx(() => {
    db.db.prepare("UPDATE bot_main_bindings SET status='retired', retired_at=?, updated_at=? WHERE id=? AND status='provisioning'").run(at, at, row.id)
    db.appendEvent({
      kind: 'bot/session-provisioning-aborted', subjectType: 'project_bot', subjectId: botId,
      payload: { bindingId: row.id, credentialUsed: false, reason: String(input.reason || 'host-create-failed').slice(0, 200) },
    })
  })
  return { aborted: true, bindingId: row.id }
}

/**
 * 过期预留的人工核对出口：只在创建者没有回执、且用户明确确认宿主未创建该会话时释放。
 * 不自动释放；若用户不确定，应保留占位并核对宿主/原始会话。旧 active 绑定始终不动。
 */
export function abandonBotMainProvisioning(db, input = {}) {
  const botId = String(input.botId || '').trim()
  const expectedBindingId = String(input.expectedBindingId || '').trim()
  const actor = String(input.actor || '').trim()
  const now = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now()
  if (!botId || !expectedBindingId) throw fail('INVALID', '释放预留需要 botId 与 expectedBindingId', { botId })
  if (input.confirmedNotCreated !== true) throw fail('INVALID', '只有明确确认宿主没有创建会话，才可释放预留；未改动任何绑定', { botId, bindingId: expectedBindingId })
  if (!actor) throw fail('INVALID', '释放预留需要记录确认人；未改动任何绑定', { botId, bindingId: expectedBindingId })
  const pid = requireProjectId(db)
  const evidenceRef = String(input.evidenceRef || ('human-confirmed-not-created:' + newId('rec'))).slice(0, 240)
  const reason = String(input.reason || 'human-confirmed-host-not-created').slice(0, 240)
  const intentKey = REBUILD_INTENT_PREFIX + botId
  const intent = getPendingBotRebuild(db, botId)
  if (intent) {
    if (intent.bindingId !== expectedBindingId) throw fail('CONFLICT', '待释放的预留已变化，请重新检查当前状态', { botId, expectedBindingId, currentBindingId: intent.bindingId })
    const expiresAt = provisioningExpiry(intent.createdAt)
    if (!expiresAt || now < Date.parse(expiresAt)) throw fail('CONFLICT', '预留尚未达到核对时限，可能仍在创建中；请稍后重查', { botId, bindingId: expectedBindingId, expiresAt })
    return db.tx(() => {
      clearMetaValue(db, intentKey)
      db.appendEvent({
        kind: 'bot/session-rebuild-abandoned', subjectType: 'project_bot', subjectId: botId,
        payload: { bindingId: intent.bindingId, previousBindingId: intent.previousBindingId, humanConfirmedNotCreated: true, confirmedBy: actor, evidenceRef, reason },
      })
      return { abandoned: true, bindingId: intent.bindingId, previousBindingPreserved: true, evidenceRef }
    })
  }
  const row = db.db.prepare('SELECT * FROM bot_main_bindings WHERE project_id=? AND id=? AND bot_id=?').get(pid, expectedBindingId, botId)
  if (!row) throw fail('NOT_FOUND', '没有找到这次待释放的预留，请重新检查当前状态', { botId, bindingId: expectedBindingId })
  if (row.status !== 'provisioning') {
    if (row.status === 'retired') return { abandoned: true, already: true, bindingId: row.id, evidenceRef: input.evidenceRef || null }
    throw fail('CONFLICT', '这次预留已不再是待创建状态，不能释放', { botId, bindingId: row.id, status: row.status })
  }
  const expiresAt = provisioningExpiry(row.created_at)
  if (!expiresAt || now < Date.parse(expiresAt)) throw fail('CONFLICT', '预留尚未达到核对时限，可能仍在创建中；请稍后重查', { botId, bindingId: row.id, expiresAt })
  const active = activeBindings(db, botId)
  if (active.length === 1 && active[0].id !== row.id && active[0].status === 'active') {
    throw fail('CONFLICT', '现在已有有效主绑定；不应释放其他预留', { botId, activeBindingId: active[0].id })
  }
  const at = nowIso()
  return db.tx(() => {
    const changed = db.db.prepare("UPDATE bot_main_bindings SET status='retired', retired_at=?, updated_at=? WHERE id=? AND status='provisioning'").run(at, at, row.id)
    if (Number(changed && changed.changes) !== 1) throw fail('CONFLICT', '预留状态已变化，请重新检查当前状态', { botId, bindingId: row.id })
    db.appendEvent({
      kind: 'bot/session-provisioning-abandoned', subjectType: 'project_bot', subjectId: botId,
      payload: { bindingId: row.id, generation: Number(row.generation), humanConfirmedNotCreated: true, confirmedBy: actor, evidenceRef, reason },
    })
    return { abandoned: true, bindingId: row.id, evidenceRef }
  })
}

/**
 * I1 只读盘点（I1.1）。不分配身份、不调用宿主、不写任何表/事件。
 * 输出可直接 dry-run；任何歧义都列入 conflicts，apply 在冲突清零前拒绝。
 */
export function preflightBotUnification(db) {
  const pid = requireProjectId(db)
  const revision = db.revision()
  const rawPm = db.db.prepare("SELECT * FROM sessions WHERE project_id=? AND kind='pm' AND status='active' ORDER BY started_at ASC, id ASC").all(pid)
  const activePm = rawPm.map(rawSessionProjection)
  const appointment = getActiveAppointment(db, PM_ROLE)
  const actions = []
  const conflicts = []
  const info = []
  if (activePm.length > 1) {
    conflicts.push({ code: 'MULTIPLE_ACTIVE_PM', message: '项目存在多个 active 旧 PM 会话，不能静默选择', candidates: activePm })
  }
  if (activePm.length === 1) {
    const row = rawPm[0]
    const botId = pmBotIdFor(pid)
    if (appointment && appointment.botId !== botId) {
      conflicts.push({ code: 'LEGACY_PM_WITH_OTHER_APPOINTMENT', message: '仍有 active 旧 PM 行，但任职已指向其他 Bot', activePm: activePm[0], appointment })
    } else {
      const bot = getProjectBot(db, botId)
      const binding = getActiveBindingForBot(db, botId)
      const sameBinding = Boolean(binding && binding.sessionId === row.id && binding.dshSessionId === row.dsh_session_id)
      const sameAppointment = Boolean(appointment && appointment.botId === botId)
      const boundOther = binding && binding.sessionId !== row.id
      if (boundOther) {
        const boundRow = store.getSession(db, binding.sessionId)
        if (boundRow && boundRow.status === 'active') {
          conflicts.push({ code: 'LEGACY_PM_DIFFERENT_ACTIVE_BINDING', message: '旧 PM 行与当前 active 主绑定不是同一会话', activePm: activePm[0], binding })
        }
      }
      if (!appointment || !bot || !sameBinding || !sameAppointment) {
        if (conflicts.every((c) => c.code !== 'LEGACY_PM_DIFFERENT_ACTIVE_BINDING')) {
          actions.push({
            kind: 'map-legacy-pm', projectId: pid, botId, role: PM_ROLE, sessionId: row.id,
            dshSessionId: row.dsh_session_id || null, createBot: !bot, createAppointment: !appointment,
            createBinding: !sameBinding, retireBindingId: binding && binding.sessionId !== row.id ? binding.id : undefined,
            displayName: bot ? bot.displayName : '项目经理',
          })
        }
      } else {
        info.push({ code: 'ALREADY_MAPPED', botId, sessionId: row.id, appointmentGeneration: appointment.generation, bindingId: binding.id })
      }
    }
  }
  if (activePm.length === 0 && appointment && !appointment.botId) {
    conflicts.push({ code: 'APPOINTMENT_WITHOUT_BOT', message: 'PM 任职缺少 botId' })
  }
  // 旧项目级注册表（bots.profiles）是项目自有的普通 Bot 资料；迁移时采纳为项目成员，不授予任何 PM 任职。
  // 全局模板不在其中，不自动成为成员。
  const legacyProfiles = parseJson(db.getMeta('bots.profiles'), [])
  const existingMemberIds = new Set(listProjectBots(db).map((item) => item.id))
  for (const profile of Array.isArray(legacyProfiles) ? legacyProfiles : []) {
    if (!profile || !profile.id || profile.id === pmBotIdFor(pid) || existingMemberIds.has(profile.id)) continue
    actions.push({ kind: 'adopt-legacy-bot', botId: profile.id, displayName: profile.displayName || profile.id, status: profile.status === 'disabled' ? 'disabled' : 'active' })
  }
  // 同一 Bot 多条 active 主会话行（含旧 kind=bot）也是冲突，不能在迁移时猜哪条是主对话。
  const botGroups = new Map()
  for (const row of db.db.prepare("SELECT * FROM sessions WHERE project_id=? AND kind='bot' AND status='active'").all(pid)) {
    const ctx = parseJson(row.context_json, {}) || {}
    if (!ctx.botId) continue
    if (!botGroups.has(ctx.botId)) botGroups.set(ctx.botId, [])
    botGroups.get(ctx.botId).push(rawSessionProjection(row))
  }
  for (const [botId, rows] of botGroups) {
    if (rows.length > 1) conflicts.push({ code: 'MULTIPLE_ACTIVE_BOT_SESSIONS', botId, candidates: rows })
  }
  for (const botId of new Set(listBotMainSessions(db).map((row) => row.botId))) {
    const rows = listBotMainSessions(db).filter((row) => row.botId === botId)
    if (rows.length > 1 && !conflicts.some((c) => c.code === 'MULTIPLE_ACTIVE_BOT_SESSIONS' && c.botId === botId)) {
      conflicts.push({ code: 'MULTIPLE_ACTIVE_BINDINGS', botId, candidates: rows })
    }
  }
  return {
    projectId: pid, revision, currentVersion: Number(db.getMeta('unification.version') || 0),
    activePm, appointment: appointment || null, actions, conflicts, info,
    ok: conflicts.length === 0, dryRun: true, writes: 0,
  }
}

/** I1 显式提交：版本复核 + 冲突阻断 + 单事务追加映射/审计；重复运行零增量、零事件。 */
export function applyBotUnification(db, input = {}) {
  const options = input || {}
  if (options.apply !== true && options.dryRun !== false) return preflightBotUnification(db)
  const before = preflightBotUnification(db)
  if (!before.ok) {
    throw fail('CONFLICT', 'Bot 统一迁移预检有冲突，已阻断：' + before.conflicts.map((c) => c.code).join(', '), { conflicts: before.conflicts })
  }
  if (!Number.isInteger(options.expectedRevision)) {
    throw fail('MISSING_PREREQUISITE', '显式迁移必须带上预检得到的 expectedRevision', { currentRevision: before.revision })
  }
  if (options.expectedRevision !== before.revision) {
    throw fail('CONFLICT', '预检版本已过期，重新盘点后再提交', { expectedRevision: options.expectedRevision, currentRevision: before.revision })
  }
  if (before.actions.length === 0) {
    return { applied: false, changed: 0, revision: db.revision(), version: before.currentVersion || UNIFICATION_VERSION, preflight: before }
  }
  const pid = requireProjectId(db)
  const appliedAt = nowIso()
  db.tx(() => {
    const legacyProfilesForApply = parseJson(db.getMeta('bots.profiles'), [])
    for (const action of before.actions) {
      if (action.kind === 'adopt-legacy-bot') {
        if (!getProjectBot(db, action.botId)) {
          const profile = (Array.isArray(legacyProfilesForApply) ? legacyProfilesForApply : []).find((item) => item && item.id === action.botId)
          if (profile) {
            upsertProjectBot(db, {
              id: action.botId, displayName: profile.displayName || action.botId,
              source: 'legacy-project', status: profile.status === 'disabled' ? 'disabled' : 'active',
              roles: profile.roles || [], capabilities: profile.capabilities || [], modelPlan: profile.modelPlan,
              globalPolicy: profile.globalPolicy || {}, createdAt: profile.createdAt,
            })
            db.appendEvent({
              kind: 'bot/member-adopted', subjectType: 'project_bot', subjectId: action.botId,
              payload: { botId: action.botId, source: 'legacy-project-registry', pmAppointed: false },
            })
          }
        }
        continue
      }
      if (action.kind !== 'map-legacy-pm') continue
      const row = store.getSession(db, action.sessionId)
      if (!row || row.status !== 'active' || row.kind !== 'pm') throw fail('CONFLICT', '预检后旧 PM 会话已变化', { sessionId: action.sessionId })
      const existingBot = getProjectBot(db, action.botId)
      if (!existingBot) {
        upsertProjectBot(db, {
          id: action.botId, displayName: action.displayName, source: 'legacy-pm', status: 'active',
          legacyPmSessionId: action.sessionId, capabilities: [],
        })
      } else if (existingBot.legacyPmSessionId !== action.sessionId) {
        db.db.prepare('UPDATE project_bots SET legacy_pm_session_id=?, updated_at=? WHERE project_id=? AND bot_id=?')
          .run(action.sessionId, appliedAt, pid, action.botId)
      }
      let appointment = getActiveAppointment(db, PM_ROLE)
      if (!appointment) {
        const max = db.db.prepare('SELECT COALESCE(MAX(generation),0) AS n FROM project_appointments WHERE project_id=? AND role=?').get(pid, PM_ROLE)
        const generation = Number(max && max.n ? max.n : 0) + 1
        db.db.prepare("INSERT INTO project_appointments(project_id,role,bot_id,generation,status,appointed_by,appointed_at) VALUES (?,?,?,?, 'active', ?, ?)")
          .run(pid, PM_ROLE, action.botId, generation, 'legacy-pm-migration', appliedAt)
        appointment = getActiveAppointment(db, PM_ROLE)
        db.appendEvent({
          kind: 'project/bot-appointed', subjectType: 'project_bot', subjectId: action.botId,
          payload: { role: PM_ROLE, botId: action.botId, generation, appointedBy: 'legacy-pm-migration', legacyPmSessionId: action.sessionId },
        })
      }
      recordBotMainBinding(db, {
        botId: action.botId, sessionId: action.sessionId, dshSessionId: action.dshSessionId,
        rebuildExisting: true,
      })
      db.appendEvent({
        kind: 'bot/session-bound', subjectType: 'project_bot', subjectId: action.botId,
        actorSession: action.dshSessionId || undefined,
        payload: { role: PM_ROLE, botId: action.botId, sessionId: action.sessionId, dshSessionId: action.dshSessionId, source: 'legacy-pm-compat' },
      })
    }
    db.setMeta('unification.version', String(UNIFICATION_VERSION))
    db.setMeta('unification.migratedRevision', String(before.revision))
    db.appendEvent({
      kind: 'bot/unification-migrated', subjectType: 'project', subjectId: pid,
      payload: { version: UNIFICATION_VERSION, fromRevision: before.revision, actions: before.actions, appliedAt },
    })
  })
  return { applied: true, changed: before.actions.length, revision: db.revision(), version: UNIFICATION_VERSION, preflight: before }
}
