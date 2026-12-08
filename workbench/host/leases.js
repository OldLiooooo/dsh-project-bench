// 写作用域租约（T1）：同一 (切片, 写通道) 同一时刻只有一个任务会话可写。
//
// v6.7（平台缺陷 #18）：租约从「切片级独占」改为「切片 × 写通道」独占。
//   旧实现的 leases 表以 slice_id 作主键 —— 一个切片全局只有一把锁。于是 PM 在同一切片上
//   同时派「实现(码农)」与「发布(发布)」两个会话时，第二个会话 acquireLease 直接 LEASE_HELD，
//   而 createSession 的唯一索引 ux_sessions_active_role 恰恰**允许**同切片不同角色并存：
//   一处说「可以同时开」，另一处说「只能有一个」，两个约束互相打架（实测 2 次：
//   B2 批 B、0007 —— 实现会话写完代码却无法收工，因为发布会话抢了租约）。
//
//   为什么不是「干脆不锁」：锁保护的是「两个人同时改同一批文件」。实现写代码、发布写发布
//   报告/证据，是**不相交的写域**；它们本来就该能并行。真正必须互斥的是「同写域的两个会话」。
//   所以粒度取「切片 × 通道」：同通道仍然独占（两个码农不能同时改同一切片），
//   跨通道可以并存（实现与发布并行），既解开死锁又不放弃真实保护。
//
//   通道由角色决定（channelOfRole）：产品/UX/架构 → doc，码农/测试 → code，
//   发布 → release，复盘 → retro，调研是只读角色、不占租约（沿用 v6 的处理）。
//
// 规则（合同 §3 + v4 栅栏）：
// - 未过期且他人持租 -> LEASE_HELD。
// - 过期租约可抢占（takeover），并记录事件；同一 session 重复 acquire 视为续期。
// - PM 会话不受租约限制（由工具层判断；这里对 pm 会话 id 做防御性放行）。
// - 释放只允许持租者；租约不存在时释放幂等（released=false）。
//
// v4 新增「栅栏令牌（fencing token）」——为什么必须有：
//   只有「当前 holder 是谁」这一个判断，存在一个无法自证的窗口：
//   A 持租 → A 卡住（进程挂起/GC/网络等待）→ 租约过期 → B 抢占 → A 醒来继续写。
//   此时若只比对 holder=A？不成立（holder 已是 B），但如果 A 的写路径是「先检查后写」，
//   检查与写之间仍可能被抢占（TOCTOU）。栅栏令牌把这件事变成单调比较：
//   每次 acquire 生成一个严格递增的 epoch，写方必须出示自己持有的那个 epoch，
//   **过期或已失效的令牌一律拒绝**（LEASE_FENCED）。这样即使 A 的检查发生在抢占之前，
//   真正的写也会因为令牌落后而被拒——判断的对象从「谁持有」变成「这一次授权是否仍然有效」。
//
// 令牌从哪来：spawn 时把当次 epoch 写进 sessions.context.fenceEpoch；
// 之后所有写路径（doc_write/evidence_add/artifact_add/doc_freeze/session_finish_task）
// 都带这个值。租约被抢占后 epoch 前进，旧会话的写必然对不上。
import { fail, requireProjectId } from './db.js'
import { nowIso } from './util.js'

export const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000

function requiredText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw fail('INVALID', field + ' 必须是非空字符串')
  return value.trim()
}

function expiresAtMs(lease) {
  const parsed = Date.parse(lease.expiresAt)
  return Number.isFinite(parsed) ? parsed : 0
}

export function mapLease(row) {
  if (!row) return undefined
  return {
    sliceId: row.slice_id,
    projectId: row.project_id,
    /** 写通道（缺陷 #18）：同通道独占，跨通道并行。老数据无该列时按 code 处理。 */
    channel: row.channel === undefined || row.channel === null || row.channel === '' ? DEFAULT_LEASE_CHANNEL : String(row.channel),
    sessionId: row.session_id,
    expiresAt: row.expires_at,
    reason: row.reason ?? undefined,
    createdAt: row.created_at,
    /** 栅栏令牌：单调递增；写方必须出示当前值（见文件头注释）。 */
    epoch: Number(row.epoch === undefined || row.epoch === null ? 1 : row.epoch),
  }
}

export const LEASE_CHANNELS = ['code', 'release', 'doc', 'retro']
export const DEFAULT_LEASE_CHANNEL = 'code'

/**
 * 角色 → 写通道（缺陷 #18）。
 *
 * 通道不是「权限」，是「同一批文件的并发单元」：同通道互斥，跨通道并行。
 * 映射依据是各角色的「写」边界（见 roles/*.md）：
 *   产品/UX/架构 写 PRD/UX/ADR 文档 → doc
 *   码农/测试   写代码与测试       → code
 *   发布        写发布报告/清单     → release
 *   复盘        写复盘报告         → retro
 * 未知角色保守归到 code（最严的那一档），避免新角色默认拿到一条宽松通道。
 */
const ROLE_CHANNEL = {
  产品: 'doc',
  UX: 'doc',
  架构: 'doc',
  码农: 'code',
  测试: 'code',
  发布: 'release',
  复盘: 'retro',
}

export function channelOfRole(role) {
  if (typeof role !== 'string') return DEFAULT_LEASE_CHANNEL
  return ROLE_CHANNEL[role] || DEFAULT_LEASE_CHANNEL
}

function channelOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return DEFAULT_LEASE_CHANNEL
  return value.trim()
}

/**
 * 读某个 (切片, 通道) 的租约。
 * 不传 channel 时按 'code' 读 —— 保持 v6.6 及更早的调用点（只传 sliceId）行为不变。
 */
export function getLease(db, sliceId, channel) {
  if (!sliceId) return undefined
  const row = db.db.prepare('SELECT * FROM leases WHERE slice_id = ? AND project_id = ? AND channel = ?')
    .get(sliceId, requireProjectId(db), channelOf(channel))
  return mapLease(row)
}

/** 列出某切片/某会话持有的全部租约（跨通道）。收尾与对账用它，避免漏掉非 code 通道。 */
export function listLeases(db, input = {}) {
  const conditions = ['project_id = ?']
  const params = [requireProjectId(db)]
  if (input.sliceId) { conditions.push('slice_id = ?'); params.push(String(input.sliceId)) }
  if (input.sessionId) { conditions.push('session_id = ?'); params.push(String(input.sessionId)) }
  return db.db.prepare('SELECT * FROM leases WHERE ' + conditions.join(' AND ')).all(...params).map(mapLease)
}

/**
 * 下一个栅栏令牌。**必须在该 (切片, 通道) 内单调递增**，并且即便持租行被删除也不能回退，
 * 否则「释放后重新获取」会复用旧令牌，让已失效的写重新变合法。
 * 这里取 max(历史最大值, 现存行最大值) + 1，历史最大值记在 project_meta 里。
 * 通道之间各自独立编号：跨通道的 epoch 没有可比性（它们保护的是不同的写域）。
 */
function nextEpoch(db, sliceId, channel) {
  const key = 'lease.epoch.' + sliceId + '.' + channel
  const metaRow = db.db.prepare('SELECT value FROM project_meta WHERE key = ?').get(key)
  const metaMax = metaRow ? Number(metaRow.value) : 0
  const row = db.db.prepare('SELECT MAX(epoch) AS e FROM leases WHERE project_id = ? AND slice_id = ? AND channel = ?')
    .get(db.projectId, sliceId, channel)
  const tableMax = row && row.e !== null && row.e !== undefined ? Number(row.e) : 0
  const next = Math.max(Number.isFinite(metaMax) ? metaMax : 0, Number.isFinite(tableMax) ? tableMax : 0, 0) + 1
  db.db.prepare('INSERT INTO project_meta(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(next))
  return next
}

function requireSlice(db, sliceId) {
  const row = db.db.prepare('SELECT id FROM slices WHERE id = ? AND project_id = ?').get(sliceId, requireProjectId(db))
  if (!row) throw fail('NOT_FOUND', 'slice not found: ' + sliceId)
  return row.id
}

export function acquireLease(db, input = {}) {
  const sliceId = requiredText(input.sliceId, 'sliceId')
  const sessionId = requiredText(input.sessionId, 'sessionId')
  const channel = channelOf(input.channel)
  requireSlice(db, sliceId)
  const ttlValue = Number(input.ttlMs)
  const ttlMs = Number.isFinite(ttlValue) && ttlValue > 0 ? Math.floor(ttlValue) : DEFAULT_LEASE_TTL_MS
  return db.tx(() => {
    const now = Date.now()
    const existing = getLease(db, sliceId, channel)
    const active = Boolean(existing) && expiresAtMs(existing) > now
    if (active && existing.sessionId !== sessionId) {
      throw fail('LEASE_HELD', '切片写作用域（通道 ' + channel + '）被其它会话持有：' + existing.sessionId, {
        sliceId: sliceId,
        channel: channel,
        holder: existing.sessionId,
        expiresAt: existing.expiresAt,
        epoch: existing.epoch,
      })
    }
    const renewed = active && existing.sessionId === sessionId
    const expiresAt = new Date(now + ttlMs).toISOString()
    const at = nowIso()
    const reason = input.reason === undefined || input.reason === null ? null : String(input.reason)
    // 续期沿用旧令牌（授权未变）；新建与抢占都必须换发新令牌（授权主体或有效期变了）。
    const epoch = renewed ? existing.epoch : nextEpoch(db, sliceId, channel)
    if (existing) {
      db.db.prepare('UPDATE leases SET session_id = ?, expires_at = ?, reason = ?, created_at = ?, epoch = ? WHERE slice_id = ? AND project_id = ? AND channel = ?')
        .run(sessionId, expiresAt, reason, renewed ? existing.createdAt : at, epoch, sliceId, db.projectId, channel)
    } else {
      db.db.prepare('INSERT INTO leases(slice_id, project_id, channel, session_id, expires_at, reason, created_at, epoch) VALUES (?,?,?,?,?,?,?,?)')
        .run(sliceId, db.projectId, channel, sessionId, expiresAt, reason, at, epoch)
    }
    db.appendEvent({
      kind: 'lease/acquire',
      sliceId: sliceId,
      subjectType: 'lease',
      subjectId: sliceId,
      actorSession: sessionId,
      payload: {
        sessionId: sessionId,
        channel: channel,
        ttlMs: ttlMs,
        expiresAt: expiresAt,
        renewed: renewed,
        epoch: epoch,
        previousEpoch: existing && !renewed ? existing.epoch : undefined,
        previousHolder: existing && !renewed ? existing.sessionId : undefined,
      },
    })
    return getLease(db, sliceId, channel)
  })
}

/**
 * 租约续期（S3 N3）：长活会话不能因为 30 分钟 TTL 到期就被自己锁在门外。
 *
 * 为什么不是「每次写都刷新 TTL」：那等于租约永不过期 —— 一个挂起/失联的会话会把通道
 * 永久占住，正是 v4 栅栏要防的死锁形态。所以只在「剩余不足一半」时顺延，
 * 且续期**不换 epoch**：授权主体没变，换令牌只会把在途写打成 LEASE_FENCED。
 *
 * 触发点：assertWriteScope 的持有者路径（每次写顺带检查，绝大多数调用只是读一次剩余时间）。
 */
export function renewLease(db, input = {}) {
  const sliceId = requiredText(input.sliceId, 'sliceId')
  const sessionId = requiredText(input.sessionId, 'sessionId')
  const channel = channelOf(input.channel)
  const existing = getLease(db, sliceId, channel)
  if (!existing) throw fail('NOT_FOUND', '没有可续期的租约（通道 ' + channel + '）：请先 acquire', { sliceId: sliceId, channel: channel })
  // TTL 必须取**这条租约自己的窗口**（expires_at - created_at），不能用 DEFAULT_LEASE_TTL_MS：
  // 否则测试里 25ms 的短租约会在一次写之后被顺延成 30 分钟 —— 那不是续期，是换了一把锁。
  const createdAtMs = Date.parse(existing.createdAt)
  const ownTtl = Number.isFinite(createdAtMs) ? expiresAtMs(existing) - createdAtMs : NaN
  const ttlValue = Number(input.ttlMs)
  const ttlMs = Number.isFinite(ttlValue) && ttlValue > 0
    ? Math.floor(ttlValue)
    : (Number.isFinite(ownTtl) && ownTtl > 0 ? Math.floor(ownTtl) : DEFAULT_LEASE_TTL_MS)
  if (existing.sessionId !== sessionId) {
    throw fail('LEASE_HELD', '租约（通道 ' + channel + '）由其它会话持有，不能续期：' + existing.sessionId, {
      sliceId: sliceId, channel: channel, holder: existing.sessionId,
    })
  }
  const now = Date.now()
  const remaining = expiresAtMs(existing) - now
  if (remaining > ttlMs / 2) {
    return { renewed: false, reason: 'remaining-enough', expiresAt: existing.expiresAt, remainingMs: remaining, epoch: existing.epoch }
  }
  const expiresAt = new Date(now + ttlMs).toISOString()
  db.db.prepare('UPDATE leases SET expires_at = ? WHERE slice_id = ? AND project_id = ? AND channel = ?')
    .run(expiresAt, sliceId, db.projectId, channel)
  // 每 15 分钟最多一条，不算噪音；没有它，「这把锁为什么还活着」事后答不出来。
  try {
    db.appendEvent({
      kind: 'lease/renew',
      sliceId: sliceId,
      subjectType: 'lease',
      subjectId: sliceId,
      actorSession: sessionId,
      payload: { sessionId: sessionId, channel: channel, previousExpiresAt: existing.expiresAt, expiresAt: expiresAt, epoch: existing.epoch },
    })
  } catch (error) { /* 事件写失败不影响续期 */ }
  return { renewed: true, expiresAt: expiresAt, remainingMs: remaining, epoch: existing.epoch }
}

export function releaseLease(db, input = {}) {
  const sliceId = requiredText(input.sliceId, 'sliceId')
  const sessionId = requiredText(input.sessionId, 'sessionId')
  const channel = channelOf(input.channel)
  return db.tx(() => {
    const existing = getLease(db, sliceId, channel)
    if (!existing) return { released: false, sliceId: sliceId, channel: channel, sessionId: sessionId }
    if (existing.sessionId !== sessionId) {
      throw fail('LEASE_HELD', '租约（通道 ' + channel + '）由其它会话持有，不能释放：' + existing.sessionId, {
        sliceId: sliceId,
        channel: channel,
        holder: existing.sessionId,
        epoch: existing.epoch,
      })
    }
    db.db.prepare('DELETE FROM leases WHERE slice_id = ? AND project_id = ? AND channel = ?').run(sliceId, db.projectId, channel)
    // 令牌不作废重发：释放后这一代的写必须仍然被拒（epoch 只增）。
    db.db.prepare('INSERT INTO project_meta(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('lease.epoch.' + sliceId + '.' + channel, String(existing.epoch))
    db.appendEvent({
      kind: 'lease/release',
      sliceId: sliceId,
      subjectType: 'lease',
      subjectId: sliceId,
      actorSession: sessionId,
      payload: { sessionId: sessionId, channel: channel, epoch: existing.epoch },
    })
    return { released: true, sliceId: sliceId, channel: channel, sessionId: sessionId, epoch: existing.epoch }
  })
}

/**
 * 释放某会话在该切片上持有的**全部通道**租约（缺陷 #18）。
 *
 * 为什么需要它：会话收尾/对账/接替时，调用方只知道「这个会话结束了」，不知道它拿了哪个通道；
 * 而旧代码用 getLease(sliceId) 只查 code 通道，会把 release/doc 通道的租约留成孤儿。
 * @returns {number} 实际释放的租约条数
 */
export function releaseLeasesOfSession(db, input = {}) {
  const sliceId = requiredText(input.sliceId, 'sliceId')
  const sessionId = requiredText(input.sessionId, 'sessionId')
  const held = listLeases(db, { sliceId: sliceId, sessionId: sessionId })
  let released = 0
  for (const lease of held) {
    try {
      const result = releaseLease(db, { sliceId: sliceId, sessionId: sessionId, channel: lease.channel })
      if (result.released) released += 1
    } catch (error) { /* 单个通道释放失败不影响其它通道 */ }
  }
  return released
}

/**
 * 只读检查：ok=true 表示「当前会话持有有效租约」。
 * - 无租约 -> {ok:false, required:true}；
 * - 租约已过期 -> {ok:false, expired:true, holder}（可被抢占，不算有效）；
 * - 有效租约但持租者是他人 -> {ok:false, holder}；
 * - 给了 fence 且与当前 epoch 不符 -> {ok:false, fenced:true}（授权已换代）。
 * 注意：是否允许「无租约写」由 assertWriteScope / 工具层决定（产品/UX 阶段通常无租约）。
 */
export function checkLease(db, input = {}) {
  const sliceId = input.sliceId
  if (!sliceId) throw fail('INVALID', 'sliceId 必须是非空字符串')
  const sessionId = input.sessionId
  const channel = channelOf(input.channel)
  const existing = getLease(db, sliceId, channel)
  if (!existing) return { ok: false, sliceId: sliceId, channel: channel, holder: undefined, required: true }
  const active = expiresAtMs(existing) > Date.now()
  if (!active) return { ok: false, sliceId: sliceId, channel: channel, holder: existing, expired: true }
  if (sessionId && existing.sessionId === sessionId) {
    if (input.fence !== undefined && input.fence !== null && Number(input.fence) !== existing.epoch) {
      return { ok: false, sliceId: sliceId, channel: channel, holder: existing, fenced: true, epoch: existing.epoch, presented: Number(input.fence) }
    }
    return { ok: true, sliceId: sliceId, channel: channel, holder: existing }
  }
  return { ok: false, sliceId: sliceId, channel: channel, holder: existing }
}

/** 从会话行读它被派活时拿到的栅栏令牌（spawn 时写入 context.fenceEpoch）。 */
export function fenceOfSession(db, sessionId) {
  if (!sessionId) return undefined
  const row = db.db.prepare('SELECT context_json FROM sessions WHERE id = ? AND project_id = ?').get(sessionId, requireProjectId(db))
  if (!row || !row.context_json) return undefined
  try {
    const context = JSON.parse(row.context_json)
    const value = context && context.fenceEpoch
    return Number.isFinite(Number(value)) ? Number(value) : undefined
  } catch (error) {
    return undefined
  }
}

/**
 * 写文档/证据/任务状态前调用：PM 会话放行；他人有效租约 -> LEASE_HELD；
 * 无租约放行（租约只约束实现阶段的并发，产品/UX 等阶段由工具层做角色校验）。
 *
 * 栅栏：会话行里记录了 fenceEpoch 时，必须与当前租约 epoch 一致。
 * 这条检查是**写路径**的一部分，因此抢占后旧会话的重试也会被拒（不是只在入口检查一次）。
 */
export function assertWriteScope(db, input = {}) {
  const sliceId = requiredText(input.sliceId, 'sliceId')
  const sessionId = requiredText(input.sessionId, 'sessionId')
  const channel = channelOf(input.channel)
  const session = db.db.prepare('SELECT id, kind FROM sessions WHERE id = ? AND project_id = ?').get(sessionId, requireProjectId(db))
  if (session && session.kind === 'pm') return { ok: true, sliceId: sliceId, channel: channel, pm: true }
  const existing = getLease(db, sliceId, channel)
  const presented = input.fence === undefined || input.fence === null ? fenceOfSession(db, sessionId) : Number(input.fence)
  if (existing && expiresAtMs(existing) > Date.now() && existing.sessionId !== sessionId) {
    throw fail('LEASE_HELD', '写作用域（通道 ' + channel + '）被其它会话持有：' + existing.sessionId, {
      sliceId: sliceId,
      channel: channel,
      holder: existing,
      sessionId: sessionId,
      hint: '同一通道内同一时刻只允许一个写者；实现(code)/发布(release)/文档(doc)是不同通道，可并行',
    })
  }
  if (existing && existing.sessionId === sessionId && presented !== undefined && Number(presented) !== existing.epoch) {
    throw fail('LEASE_FENCED', '写作用域授权已换代（栅栏令牌失效）：持有 epoch ' + existing.epoch + '，本会话出示 ' + presented, {
      sliceId: sliceId,
      sessionId: sessionId,
      epoch: existing.epoch,
      presented: Number(presented),
    })
  }
  // N3：持有者每次写顺带续期（内部按「剩余不足一半」节流）。续期失败不能阻断本次写：
  // 真的失效会在下一次 assertWriteScope 里以 LEASE_HELD/LEASE_FENCED 明确报出来。
  if (existing && existing.sessionId === sessionId) {
    try { renewLease(db, { sliceId: sliceId, sessionId: sessionId, channel: channel }) } catch (error) { /* 见上 */ }
  }
  return { ok: true, sliceId: sliceId, channel: channel, holder: existing && existing.sessionId === sessionId ? existing : undefined }
}
