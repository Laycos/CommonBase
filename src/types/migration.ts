import type { StorageMode } from "./storage.js";

export type MigrationPhase =
  | "INITIALIZING"
  | "AUTHENTICATING"
  | "ANALYZING"
  | "VALIDATING"
  | "BACKUP"
  | "MIGRATING"
  | "VERIFYING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export type ConflictPolicy = "SKIP" | "KEEP_CLOUD" | "KEEP_LOCAL" | "MANUAL_REVIEW";

/** Per-record decision used to resolve MANUAL_REVIEW conflicts on a later run. */
export type ConflictResolution = "KEEP_LOCAL" | "KEEP_CLOUD" | "SKIP";

export interface MigrationStatus {
  migrationId: string;
  phase: MigrationPhase;
  totalRecords: number;
  processedRecords: number;
  migratedRecords: number;
  skippedRecords: number;
  failedRecords: number;
  /** Records held back for manual review. */
  conflictRecords: number;
  /** Weighted overall progress 0–100 (see docs/MIGRATION.md#progress). */
  progressPercent: number;
  /** Progress of the current phase only, 0–100. */
  phaseProgressPercent: number;
  currentCollection?: string;
  errorMessage?: string;
  errorCode?: string;
  /** True when restored from the journal after a refresh while in progress. */
  interrupted?: boolean;
  startedAt?: string;
  updatedAt?: string;
}

export interface MigrationConflict {
  collection: string;
  id: string;
  localRevision: number;
  cloudRevision: number;
  localUpdatedAt: string;
  cloudUpdatedAt: string;
  /** "CLOUD_NEWER" when cloud revision/updatedAt is ahead of local. */
  kind: "DIVERGED" | "CLOUD_NEWER" | "LOCAL_NEWER";
}

export interface MigrationRecordFailure {
  collection: string;
  id: string;
  code: string;
  /** Sanitized message — never contains business payload. */
  message: string;
}

export interface CollectionMigrationStats {
  total: number;
  migrated: number;
  skipped: number;
  failed: number;
  conflicts: number;
  verified: number;
}

export interface MigrationResult {
  migrationId: string;
  status: "COMPLETED" | "COMPLETED_WITH_ISSUES" | "FAILED" | "CANCELLED";
  /** True only when every planned record is in the cloud and verified (no conflicts/failures). */
  success: boolean;
  /** Whether the active storage mode was switched to CLOUD. */
  modeCommitted: boolean;
  totalRecords: number;
  migratedRecords: number;
  skippedRecords: number;
  failedRecords: number;
  verifiedRecords: number;
  perCollection: Record<string, CollectionMigrationStats>;
  conflicts: MigrationConflict[];
  failures: MigrationRecordFailure[];
  startedAt: string;
  completedAt: string;
  sourceSnapshotFingerprint: string;
  backup: BackupInfo;
  errorCode?: string;
  errorMessage?: string;
}

export interface BackupInfo {
  /** "LOCAL_COPY": copy stored under the framework namespace; "SOURCE_RETAINED": quota prevented a copy, source data is untouched and fingerprinted. */
  kind: "LOCAL_COPY" | "SOURCE_RETAINED" | "NONE";
  key?: string;
  fingerprint: string;
  recordCount: number;
}

export interface MigrationOptions {
  conflictPolicy?: ConflictPolicy;
  /** Explicit per-record resolutions keyed by `${collection}/${id}`. */
  resolutions?: Record<string, ConflictResolution>;
  /** Records per Firestore batch (1–100, default 20). */
  batchSize?: number;
  /** Switch the active mode to CLOUD on full success (default true). */
  commitMode?: boolean;
  /** Resume the journaled in-progress migration if the source snapshot is unchanged (default true). */
  resume?: boolean;
  signal?: AbortSignal;
  onStatus?: (status: MigrationStatus) => void;
}

/** Pre-migration summary shown to the user before confirmation. */
export interface MigrationPlanSummary {
  appId: string;
  ownerId: string;
  totalRecords: number;
  perCollection: Record<string, { total: number; new: number; identical: number; conflicts: number; invalid: number }>;
  newRecords: number;
  identicalRecords: number;
  conflicts: MigrationConflict[];
  invalidRecords: MigrationRecordFailure[];
  estimatedWrites: number;
  estimatedReads: number;
  sourceSnapshotFingerprint: string;
  localBytes: number;
}

export interface MigrationJournalEntry {
  migrationId: string;
  appId: string;
  ownerId: string;
  startedAt: string;
  completedAt?: string;
  updatedAt: string;
  status: MigrationPhase;
  sourceMode: StorageMode;
  targetMode: StorageMode;
  sourceSnapshotFingerprint: string;
  conflictPolicy: ConflictPolicy;
  totalRecords: number;
  processedRecords: number;
  migratedRecords: number;
  skippedRecords: number;
  failedRecords: number;
  conflictRecords: number;
  /** Index of the last fully acknowledged batch, -1 when none. */
  lastCheckpoint: { batchIndex: number; recordsCommitted: number; at: string } | null;
  /** Keys (`collection/id`) whose cloud write was acknowledged. */
  committedKeys: string[];
  errorDetails?: { code: string; message: string };
  failures: MigrationRecordFailure[];
}
