// ADR-0017 共享容量协调器：公共契约类型（与 capacity-service.js 的运行时返回值一致）。
// 只描述跨项目共享的匿名引用/代次/用量；不含消息正文、提示词或凭据。

export type PoolKind = 'concurrency' | 'exclusive' | 'rpm' | 'tpm' | 'cost' | 'disk'
export type Lane = 'stop' | 'recovery' | 'foreground' | 'normal' | 'background'
export type RequestState = 'queued' | 'reserved' | 'completed' | 'released' | 'cancelled'
export type CancelState = 'none' | 'cancel_requested' | 'stop_requested' | 'stopping' | 'stopped' | 'stop_unknown'
export type WaitReason = 'pool_saturated' | 'exclusive_busy' | 'rate_limited' | 'budget_exhausted' | 'disk_low' | 'project_paused'
export type StopDimension = 'queue' | 'host' | 'children' | 'provider'
export type Timestamp = number | string | Date

export interface CapacityServiceOptions { dbPath?: string; clock?: () => Timestamp }

export interface PoolInput {
  poolId: string
  kind: PoolKind
  /** 硬上限：concurrency/exclusive/disk 的单位数；rpm 的窗口请求数；tpm 的窗口 token；cost 的预算。 */
  capacity: number
  softLimit?: number | null
  windowMs?: number
  /** 仅 concurrency/exclusive 可用：留给 foreground/recovery/stop 通道的保留槽，普通/后台通道不能占用。 */
  reserveInteractive?: number
  now?: Timestamp
}
export interface PoolView {
  poolId: string; kind: PoolKind; capacity: number; softLimit: number | null; windowMs: number | null
  reserveInteractive: number; softNotified: boolean
}

export interface ResourceRequest { poolId: string; units?: number }
export interface ReserveInput {
  requestId: string                 // capacityRequestId：逻辑请求的唯一 ID（幂等键；重试不换）
  projectId: string
  runId?: string; direction?: string; ownerRef?: string
  lane?: Lane; priority?: number; policyVersion?: string; channelId?: string
  /** 同 requestId 重放时内容变化 → REQUEST_CONTENT_CHANGED。 */
  requestDigest?: string
  resources: Array<string | ResourceRequest>
  estimateTokens?: number; estimateCost?: number; ttlMs?: number
  now?: Timestamp
}

export interface AttemptView {
  attemptId: string                  // 供应方每次真实尝试的唯一 ID（重试必须新 attemptId）
  requestId: string; attemptNo: number; state: 'in_flight' | 'settled'; outcome?: string
  estimateTokens: number; estimateCost: number
  tokensKnown: boolean; tokens: number | null   // 缺用量 → tokens=null（不是 0）
  costKnown: boolean; cost: number | null
  usageState: 'pending' | 'known' | 'unknown'; startedAt: string; settledAt: string | null
}

export interface UsageSummary {
  estimatedTokens: number; actualTokens: number; unknownAttempts: number; tokensComplete: boolean
  unknownTokensHeld: number; actualCost: number; unknownCostAttempts: number
}

export interface StopSummary {
  requiredDimensions: StopDimension[]
  evidence: Partial<Record<StopDimension, { confirmed: boolean; evidenceRef?: string; at: string }>>
  missingDimensions: StopDimension[]
}

export interface ReservationView {
  requestId: string; reservationId: string; projectId: string; runId?: string; direction?: string; ownerRef?: string
  lane: Lane; priority: number; policyVersion?: string; channelId?: string
  state: RequestState; cancelState: CancelState; ownerEpoch: number; leaseState: 'ok' | 'expired'
  waiting: boolean; waitReason: WaitReason | null
  waitDetail: { blockedBy?: Array<{ poolId: string; kind: PoolKind; reason: WaitReason; available: number; capacity: number; need: number; retryAfterMs?: number | null; reservedForInteractive?: number }> } | null
  leaseExpiresAt: string | null; lastConfirmedAt: string | null; createdAt: string
  externalResult: boolean; usage: UsageSummary; attempts: AttemptView[]
  stop: StopSummary
  resources: Array<{ poolId: string; kind: PoolKind; units: number; held: boolean }>
}

export interface AttemptReceipt {
  receiptKey?: string; outcome?: 'completed' | 'failed' | 'cancelled'
  usage?: Record<string, unknown> | null
  cost?: number; costUsd?: number
}

export interface SettleResult {
  applied: boolean; duplicate?: boolean; conflict?: boolean; late?: boolean; released?: boolean
  outcome?: string; usageState?: 'known' | 'unknown'; tokens: number | null; cost?: number | null
  attempt?: AttemptView; request?: ReservationView
}
export interface StopEvidenceResult {
  stopped: boolean; duplicate?: boolean; cancelState: CancelState; missingDimensions?: StopDimension[]; request: ReservationView
}
export interface ChannelState {
  channelId: string | null; exists?: boolean; allowed: boolean
  reason: 'channel_paused' | 'channel_backoff' | null; retryAfterMs?: number | null
  consecutiveFailures?: number; paused?: boolean; nextRetryAt?: string | null
}
export interface CapacityReport {
  at: string
  pools: Array<PoolView & { usage: { kind: PoolKind; used: number; reservedUnknown: number; inFlight: number; unknownAttempts: number; usageComplete: boolean }; display: { known: number; unknownHeld: number; usageComplete: boolean } | null }>
  projects: Array<{ projectId: string; active: number; queued: number; estimatedTokens: number; actualTokens: number; unknownAttempts: number; tokensComplete: boolean; unknownTokensHeld: number; unknownCostAttempts: number }>
  queued: Array<{ requestId: string; projectId: string; lane: Lane; runId?: string; reason: WaitReason | null; detail: unknown; estimatedTokens: number }>
  notifications: Array<{ id: number; at: string; projectId?: string; poolId: string; kind: string; message: string; payload: Record<string, unknown> }>
}

export interface CapacityService {
  readonly dbPath: string; readonly ledgerVersion: number
  configurePool(input: PoolInput): PoolView
  reserve(input: ReserveInput): ReservationView & { created: boolean; duplicate: boolean }
  simulate(input: ReserveInput): { simulated: true; wouldReserve?: boolean; status?: string; waitReason?: WaitReason | null; detail?: unknown; estimate?: { tokens: number; cost: number }; softWarnings?: unknown[]; existing?: boolean }
  beginAttempt(input: { requestId: string; attemptId: string; ownerEpoch?: number; estimateTokens?: number; estimateCost?: number; now?: Timestamp }): { duplicate: boolean; created: boolean; attempt?: AttemptView; request?: ReservationView }
  settleAttempt(input: { requestId: string; attemptId: string; ownerEpoch?: number; receipt?: AttemptReceipt; outcome?: string; now?: Timestamp }): SettleResult
  completeRequest(input: { requestId: string; ownerEpoch?: number; outcome?: 'completed' | 'abandoned'; reason?: string; now?: Timestamp }): { duplicate: boolean; request: ReservationView }
  renew(input: { requestId: string; ownerEpoch: number; ttlMs?: number; now?: Timestamp }): ReservationView
  release(input: { requestId: string; ownerEpoch: number; reason?: string; now?: Timestamp }): { duplicate: boolean; released: boolean; request: ReservationView }
  takeover(input: { requestId: string; expectedOwnerEpoch: number; newOwnerRef?: string; now?: Timestamp }): ReservationView
  requestStop(input: { requestId?: string; runId?: string; direction?: string; projectId?: string; requestedBy?: string; stopTimeoutMs?: number; now?: Timestamp }): { requested: Array<{ requestId: string; state: RequestState; cancelState: CancelState; started?: boolean; late?: boolean }>; late: Array<{ requestId: string; state: RequestState; late: boolean }>; targets: number }
  markStopping(input: { requestId: string; note?: string; now?: Timestamp }): ReservationView
  recordStopEvidence(input: { requestId: string; dimension: StopDimension; confirmed?: boolean; evidenceRef?: string; reviewer?: string; now?: Timestamp }): StopEvidenceResult
  tickStops(input?: { now?: Timestamp }): ReservationView[]
  resolveStopUnknown(input: { requestId: string; resolution: 'stopped' | 'result_final'; reviewer: string; evidenceRef: string; now?: Timestamp }): { stopped: boolean; cancelState: 'stopped'; request: ReservationView; previous: 'stop_unknown' }
  recordChannelFailure(input: { channelId: string; maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; errorCode?: string; projectId?: string; requestId?: string; now?: Timestamp }): ChannelState
  recordChannelSuccess(input: { channelId: string; now?: Timestamp }): ChannelState
  manualResumeChannel(input: { channelId: string; reviewedBy: string; projectId?: string; now?: Timestamp }): ChannelState
  channelState(input: { channelId: string; now?: Timestamp }): ChannelState
  pauseProject(input: { projectId: string; reason?: string; now?: Timestamp }): { projectId: string; paused: boolean; reason: string }
  resumeProject(input: { projectId: string; now?: Timestamp }): { projectId: string; paused: boolean; granted: number }
  projectPauseState(projectId: string): { projectId: string; paused: boolean; reason?: string }
  sweepExpired(input?: { now?: Timestamp }): ReservationView[]
  recoverAfterRestart(): { active: ReservationView[]; heldSlots: number; note: string }
  explain(requestId: string): (ReservationView & { wait: unknown }) | undefined
  requestDetail(requestId: string): ReservationView | undefined
  report(input?: { projectId?: string; now?: Timestamp }): CapacityReport
  notifications(input?: { projectId?: string }): CapacityReport['notifications']
  events(requestId?: string | null, limit?: number): Array<{ seq: number; at: string; projectId?: string; requestId?: string; kind: string; payload: Record<string, unknown> }>
  poolReport(poolId: string, now?: Timestamp): (PoolView & { usage: { kind: PoolKind; used: number; reservedUnknown: number; inFlight: number; unknownAttempts: number; usageComplete: boolean } }) | undefined
  close(): void
}

export function createCapacityService(options?: CapacityServiceOptions): CapacityService
export function parseTokenUsage(usage: unknown): { known: boolean; tokens: number | null; fields: string[] }
export const LANES: readonly Lane[]
export const POOL_KINDS: readonly PoolKind[]
export const STOP_DIMENSIONS: readonly StopDimension[]
export default createCapacityService
