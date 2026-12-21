// ADR-0018 恢复保护 / 项目生命周期 / 外部动作账本 / 可观察对账：公共契约类型。
// 账本文件 (<controlDir>/control.db) 在项目数据库快照集合之外：回滚项目库不会回滚恢复代次、外部动作日志与幂等键。

export type ProjectOperation = 'move' | 'copy' | 'recover' | 'archive' | 'upgrade'
export type RecoveryGrant = 'read' | 'tasks:confirmed' | 'timers' | 'auto_publish' | 'write'
export type ExternalOpState = 'prepared' | 'in_flight' | 'completed' | 'failed' | 'unknown' | 'eligible_for_retry' | 'not_retried'
export type Timestamp = number | string | Date

export interface AccessDecision {
  readOnly: boolean
  reasons: string[]                 // recovered_read_only_pending_review | archived | instance_ownership_conflict | instance_excluded | stale_recovery_epoch | recovery_marker_unreadable | identity_conflict ...
  timersAllowed: boolean
  autoPublishAllowed: boolean
  grants: RecoveryGrant[]
  recoveryEpoch: number
  recoveryId?: string | null
  sourceSnapshotId?: string
  conflictingInstances?: string[]
  projectId?: string
}

export interface RecoveryMarker {
  format: 1
  projectId: string
  readOnly: boolean
  reason: string
  recoveryId?: string
  recoveryEpoch?: number
  sourceSnapshotId?: string | null
  createdAt?: string
  reviewer?: string | null
  archivedAt?: string
  archivedBy?: string | null
}

export interface BackupManifest {
  format: 1
  snapshotId: string
  projectId: string
  projectName: string | null
  createdAt: string
  createdBy: string | null
  storeMode: string
  schemaVersion: number
  database: { file: string; sha256: string; bytes: number; integrity: 'ok'; method: 'VACUUM INTO' }
  projectJson: { present: boolean; file: string; sha256: string | null; bytes: number }
  counts: Record<string, number>
  documents: Array<{ id: string; logicalKey: string; type: string; title: string; status: string; currentVersion: number; updatedAt: string | null }>
  attachments: Array<{ sourcePath: string; restorePath: string; snapshotPath: string | null; sha256: string | null; bytes: number | null; existsAtBackup: boolean; kind?: string; artifactId?: string }>
  git: { available: boolean; head?: string | null; branch?: string | null; dirty?: boolean | null; changedFiles?: Array<{ status: string; path: string }>; uncommittedProtected: boolean }
  externalWatermark: { at: string | null; count: number; states: Record<string, number> }
  notIncluded: string[]
  requiredForRestore: string[]
}

export interface RestoreReport {
  ok: boolean; completed: boolean; recoveryId: string | null; snapshotId: string | null; projectId: string | null
  targetRoot: string; manifestPath: string | null; reviewer: string | null
  restored: {
    database: boolean; projectJson: boolean
    attachments: Array<{ path: string; restoredTo: string; sha256: string }>
    git: { verified: boolean; checkedOut?: boolean; expectedHead?: string | null; target?: { available: boolean; head: string | null; branch: string | null; dirty: boolean | null }; note?: string }
    externalPointers: { listed: boolean; applied: boolean }
  }
  missing: Array<{ kind: 'database' | 'projectJson' | 'attachment'; path: string; reason?: string }>
  mismatched: Array<{ kind: string; path: string; expected?: string | null; actual?: string; reason?: string }>
  gitVerified: boolean
  startedAt: string; finishedAt: string; durationMs: number
  unrecoverableInterval: { from: string | null; to: string; note: string }
  next: string
}

export interface ExternalAttemptView {
  attemptId: string; attemptNo: number; recoveryEpoch: number; ownerInstance?: string; ownerEpoch: number
  state: 'in_flight' | 'succeeded' | 'failed' | 'unknown'; result: unknown; startedAt: string; endedAt: string | null
}
export interface ExternalActionView {
  operationId: string; projectId: string; kind: string; requestDigest: string; state: ExternalOpState
  createdEpoch: number; createdAt: string; updatedAt: string; result: unknown; unresolvedReason?: string; attempts: ExternalAttemptView[]
}
export interface ReconcileCheck { operationId: string; status: 'completed' | 'not_happened' | 'unknown'; source?: string; evidenceRef?: string | null; intentStillValid?: boolean; at?: string }
export interface ReconcileAfterRecoveryResult {
  recoveryId: string | null; projectId?: string
  reconciledCompleted: string[]; eligibleForRetry: string[]; stillUnknown: string[]; conflicts: Array<{ operationId: string; reason: string }>; alreadyCompleted: string[]
  externalCallsMade: 0
  unresolved: Array<{ operationId: string | null; reason: string; impact?: string; owner?: string; next?: string; source?: string | null; evidenceRef?: string | null }>
}
export interface ReconcileSourceView {
  sourceId: string; projectId?: string; status: 'ok' | 'error' | 'never'
  lastAttemptAt: string | null; lastSuccessAt: string | null; lastSuccessCounts: { anomalies: number } | null; lastCountsAt: string | null
  error: string | null; errorCode: string | null
  anomalies: number | null           // 失败/从未扫描 → null（不是 0）
  staleSuccessAvailable: boolean
}
export interface ReconcileSummary {
  collectedAt: string; sources: ReconcileSourceView[]
  totals: { sources: number; healthy: boolean; anomalies: number | null; anomaliesKnownSources: number; unknownSources: number; failingSources: string[]; neverScanned: string[]; lastScannedAt: string | null }
}

export interface RecoveryServiceOptions { controlDir?: string; clock?: () => Timestamp }
export interface RecoveryService {
  readonly controlDir: string; readonly ledgerFile: string; readonly ledgerVersion: number
  access(input: { root?: string; projectId?: string; instanceId?: string; now?: Timestamp }): AccessDecision
  registerInstance(input: { projectId: string; root: string; instanceId: string; pid?: number; actor?: string; now?: Timestamp }): { ok: boolean; reason?: string; recoveryEpoch?: number; conflictingInstances?: Array<{ instanceId: string; root: string; state: string }> }
  heartbeatInstance(input: { instanceId: string; now?: Timestamp }): { ok: boolean; recoveryEpoch?: number; reason?: string }
  retireInstance(input: { instanceId: string; actor?: string; now?: Timestamp }): { ok: boolean }
  excludeInstances(input: { projectId: string; by: string; evidenceRef: string; reason?: string; at?: number }): { excluded: string[] }
  instances(projectId: string): Array<{ instanceId: string; projectId: string; root: string; pid: number | null; state: 'active' | 'excluded' | 'unknown' | 'retired'; recoveryEpoch: number; startedAt: string; heartbeatAt: string }>
  createBackup(input: { root: string; snapshotDir: string; snapshotId?: string; reviewer?: string; attachments?: Array<string | { path: string }>; now?: Timestamp; audit?: boolean }): { ok: true; snapshotId: string; dir: string; manifestPath: string; manifest: BackupManifest }
  restoreFromManifest(input: { manifestPath?: string; manifest?: BackupManifest; snapshotDir?: string; targetRoot: string; reviewer?: string; recoveryId?: string; now?: Timestamp }): RestoreReport
  recoverProject(input: { targetRoot: string; manifestPath?: string; manifest?: BackupManifest; snapshotDir?: string; recoveryId?: string; reviewer?: string; oldInstanceExcluded?: { confirmed: boolean; reviewer: string; evidenceRef: string }; now?: Timestamp }): { ok: boolean; operation: 'recover'; recoveryId: string; projectId: string; recoveryEpoch: number; previousEpoch: number; targetRoot: string; sourceSnapshotId: string | null; report: RestoreReport; unresolved: Array<Record<string, unknown>>; access: AccessDecision }
  grantRecovery(input: { recoveryId: string; grant: Exclude<RecoveryGrant, 'read'>; reviewer: string; resources?: string[] | null; evidenceRef?: string | null; now?: Timestamp }): { recoveryId: string; projectId: string; grants: RecoveryGrant[]; status: string; access: AccessDecision }
  recoveryStatus(projectId: string): { projectId: string; recoveryEpoch: number; recoveryId: string | null; status: string; grants: RecoveryGrant[] | null; sourceSnapshotId: string | null; unresolved: unknown[]; reviewer: string | null; updatedAt: string | null }
  prepareExternalAction(input: { operationId: string; projectId: string; kind: string; request?: unknown; requestDigest?: string; actor?: string; now?: Timestamp }): ExternalActionView & { duplicate: boolean; created: boolean }
  beginExternalAttempt(input: { operationId: string; attemptId?: string; recoveryEpoch?: number; ownerInstance?: string; ownerEpoch?: number; actor?: string; now?: Timestamp }): { called: boolean; duplicate?: boolean; alreadyCompleted?: boolean; outcomeUnknown?: boolean; reason?: string; attemptId?: string; attemptNo?: number; recoveryEpoch?: number; operation: ExternalActionView }
  recordExternalReceipt(input: { operationId: string; attemptId: string; recoveryEpoch?: number; ownerEpoch?: number; result: 'completed' | 'failed' | 'unknown'; receipt?: unknown; actor?: string; now?: Timestamp }): { applied: boolean; duplicate?: boolean; conflict?: boolean; stale?: boolean; reason?: string; result?: string; operation: ExternalActionView }
  externalAction(operationId: string): ExternalActionView | undefined
  externalActions(projectId: string): ExternalActionView[]
  staleReceipts(operationId?: string): Array<{ id: number; at: string; operationId?: string; attemptId?: string; recoveryEpoch: number | null; reason: string; payload: unknown }>
  reconcileAfterRecovery(input: { recoveryId?: string; projectId?: string; reviewer?: string; checks: ReconcileCheck[]; now?: Timestamp }): ReconcileAfterRecoveryResult
  recordReconcileSource(input: { sourceId: string; projectId?: string; ok: boolean; anomalies?: number; counts?: Record<string, number>; error?: string; errorCode?: string; at?: Timestamp }): ReconcileSourceView
  reconcileSummary(input?: { projectId?: string; now?: Timestamp }): ReconcileSummary
  replayTrace(input: { root?: string; dbPath?: string; projectId?: string; traceId: string; limit?: number }): Array<{ id: string; projectId: string; seq: number; at: string; kind: string; traceId: string; payload: unknown }>
  buildRedactedExport(input: { projectId?: string; root?: string; instanceId?: string; includeAudit?: boolean; includePrivateContent?: boolean; capacityService?: { report(input: unknown): unknown }; now?: Timestamp }): Record<string, unknown>
  copyProject(input: { sourceRoot: string; targetRoot: string; newProjectId?: string; reviewer?: string; import?: { documents?: boolean | string[]; botTemplates?: boolean }; copyConfig?: boolean; now?: Timestamp }): { ok: true; operation: 'copy'; projectId: string; newProjectId: string; sourceProjectId: string; targetRoot: string; imported: { documents: number; docVersions: number; botTemplates: number }; excluded: string[] }
  moveProject(input: { fromRoot: string; toRoot: string; confirmProjectId: string; relocate?: boolean; oldInstancesExcluded?: boolean; reviewer?: string; evidenceRef?: string; gitRelation?: unknown; now?: Timestamp }): { ok: true; operation: 'move'; projectId: string; fromRoot: string; toRoot: string; oldInstancesExcluded: boolean; leasesCleared: number; access: AccessDecision }
  archiveProject(input: { root: string; projectId?: string; reviewer?: string; reason?: string; capacityService?: { pauseProject(input: unknown): unknown }; now?: Timestamp }): { ok: true; operation: 'archive'; projectId: string; root: string; readOnly: true; pending: Record<string, unknown>; reclaimable: Array<{ kind: string; path?: string; requiresReview: boolean; note: string }>; retained: Array<{ kind: string; path?: string; reason?: string }>; deleted: []; automaticDeletion: false }
  runMigrationWithFault(input: { sourceDbPath?: string; targetDbPath: string; faultAfterExec?: number | null; now?: Timestamp }): { targetDbPath: string; beforeVersion: number; afterVersion: number; migrated: boolean; failure: { message: string; code: string } | null; verify: { ok: boolean; issues: string[] } | null; statementsExecuted: number }
  compareProjectDatabases(sourceDbPath: string, migratedDbPath: string): { ok: boolean; sourceVersion: number; targetVersion: number; rowCounts: Array<{ table: string; before: number; after: number; equal: boolean }>; diffs: unknown[]; conflicts: Array<{ kind: string; resolution: 'blocked_for_human' } & Record<string, unknown>>; fkViolations: number; blocked: boolean }
  upgradeProject(input: { root: string; workDir?: string; apply?: boolean; reviewer?: string; faultAfterExec?: number | null; now?: Timestamp }): { ok: boolean; phase: 'dry_run_failed' | 'dry_run_ok' | 'blocked_by_diff' | 'applied' | 'apply_failed' | 'verify_failed'; applied: boolean; originalUntouched: boolean; sourceVersion: number; targetVersion?: number; backupDb: string; idempotent?: boolean; compare?: unknown; rerun?: unknown; afterApply?: unknown }
  auditLog(projectId?: string): Array<{ seq: number; at: string; projectId?: string; recoveryId?: string; kind: string; actor?: string; payload: Record<string, unknown> }>
  close(): void
}

export function createRecoveryService(options?: RecoveryServiceOptions): RecoveryService
export function recoveryAccess(input: { root?: string; projectId?: string; instanceId?: string; controlDir?: string }): AccessDecision
export function readRecoveryMarker(root: string): { exists: boolean; file: string; corrupt?: boolean; marker?: RecoveryMarker }
export function writeRecoveryMarker(root: string, marker: RecoveryMarker): string
export function defaultControlDir(): string
export function controlDbPath(controlDir?: string): string
export function peekProjectId(root: string): string | undefined
export function schemaCompatibility(input: { version: number; minWrite?: number; maxWrite?: number; maxRead?: number }): { version: number; canRead: boolean; canWrite: boolean; reason: string | null; minWrite?: number; maxWrite?: number }
export function assertSchemaWritable(input: Record<string, unknown>): { canWrite: boolean }
export function consistentCopyDatabase(sourceDbPath: string, targetDbPath: string): { source: string; target: string; sha256: string; bytes: number }
export function redactForExport<T>(value: T, options?: { includePrivateContent?: boolean }): T
export function sanitizeText(value: unknown, maxLength?: number): string
export const PROJECT_OPERATIONS: readonly ProjectOperation[]
export const RECOVERY_GRANTS: readonly RecoveryGrant[]
export const EXTERNAL_OP_STATES: readonly ExternalOpState[]
export default createRecoveryService
