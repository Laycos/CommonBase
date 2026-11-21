import type { LocalStorageAdapter } from "../adapters/LocalStorageAdapter.js";
import { CommonBaseError, normalizeError, sanitizeErrorForLog, withRetry, type RetryOptions } from "../core/ErrorHandler.js";
import type { NamespaceManager } from "../core/NamespaceManager.js";
import type { SchemaRegistry } from "../core/SchemaRegistry.js";
import type { CommonBaseEntity } from "../types/entity.js";
import type {
  BackupInfo,
  CollectionMigrationStats,
  ConflictPolicy,
  MigrationConflict,
  MigrationJournalEntry,
  MigrationOptions,
  MigrationPhase,
  MigrationPlanSummary,
  MigrationRecordFailure,
  MigrationResult,
  MigrationStatus,
} from "../types/migration.js";
import type { Scope, StorageAdapter, WriteOp } from "../types/storage.js";
import { fingerprint, serializeData } from "../utils/serialization.js";
import { BACKUP_FORMAT, type BackupFile } from "../utils/validation.js";
import { classify, conflictKey, contentFingerprint, decide } from "./ConflictResolver.js";
import type { MigrationJournal } from "./MigrationJournal.js";
import { verifyMigrated, type VerificationTarget } from "./MigrationVerifier.js";

/** Cloud adapter as seen by the migration engine (FirestoreAdapter in production, in-memory fake in tests). */
export type MigrationTarget = StorageAdapter & {
  writeMigrationJob?(uid: string, migrationId: string, job: Record<string, unknown>): Promise<void>;
};

export interface MigrationDeps {
  namespace: NamespaceManager;
  local: LocalStorageAdapter;
  localProfileId: () => string;
  cloud: () => Promise<MigrationTarget>;
  schemas: SchemaRegistry;
  journal: MigrationJournal;
  /** Returns the authenticated uid or throws AUTH_REQUIRED. */
  authenticate: () => Promise<string>;
  /** Throws APP_ACCESS_DENIED when the user is not entitled to the app. */
  authorize: () => Promise<void>;
  retry?: RetryOptions;
  /** Persist sanitized job metadata in the cloud (default true). */
  cloudJournal?: boolean;
  now?: () => Date;
  newId?: () => string;
}

/** Weighted progress model: each phase owns a fixed slice of 0–100. */
const PHASE_RANGES: Record<MigrationPhase, [number, number]> = {
  INITIALIZING: [0, 2],
  AUTHENTICATING: [2, 5],
  ANALYZING: [5, 12],
  VALIDATING: [12, 16],
  BACKUP: [16, 20],
  MIGRATING: [20, 90],
  VERIFYING: [90, 100],
  COMPLETED: [100, 100],
  FAILED: [0, 0],
  CANCELLED: [0, 0],
};

type PlanAction = "CREATE" | "OVERWRITE" | "IDENTICAL" | "KEEP_CLOUD" | "SKIP" | "MANUAL" | "INVALID";

interface PlanEntry {
  key: string;
  collection: string;
  id: string;
  action: PlanAction;
  /** The envelope to write (cloud form) for CREATE/OVERWRITE; expected content for IDENTICAL. */
  target?: CommonBaseEntity;
  expectedRevision?: number | null;
  conflict?: MigrationConflict;
  failure?: MigrationRecordFailure;
  /** Already written by this migrationId in a previous (interrupted) run. */
  resumed?: boolean;
}

interface Plan {
  migrationId: string;
  uid: string;
  createdAt: number;
  sourceFingerprint: string;
  localBytes: number;
  policy: ConflictPolicy;
  resolutionsKey: string;
  entries: PlanEntry[];
}

function emptyStats(): CollectionMigrationStats {
  return { total: 0, migrated: 0, skipped: 0, failed: 0, conflicts: 0, verified: 0 };
}

/**
 * LOCAL → CLOUD migration engine.
 *
 * Guarantees: deterministic IDs (local id == cloud id), idempotent re-runs
 * (identical content is skipped), never overwrites differing cloud data unless
 * KEEP_LOCAL was explicitly chosen, server-acknowledged bounded batches,
 * checkpointing for resume, server read-back verification, local data never
 * deleted. Cancellation stops pending batches but does NOT roll back batches
 * already committed.
 */
export class MigrationManager {
  private status: MigrationStatus | null;
  private listeners = new Set<(s: MigrationStatus) => void>();
  private running: Promise<MigrationResult> | null = null;
  private lastPlan: Plan | null = null;

  constructor(private readonly deps: MigrationDeps) {
    this.status = deps.journal.recoveredStatus();
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  getStatus(): MigrationStatus | null {
    return this.status;
  }

  subscribe(fn: (s: MigrationStatus) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Re-reads the journal (e.g. after the local profile changed). */
  reloadFromJournal(): void {
    if (!this.running) this.status = this.deps.journal.recoveredStatus();
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private newId(): string {
    if (this.deps.newId) return this.deps.newId();
    const rnd = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID().replace(/-/g, "").slice(0, 12) : Math.random().toString(36).slice(2, 14);
    return `mig_${this.now().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}_${rnd}`;
  }

  private emit(patch: Partial<MigrationStatus>, onStatus?: (s: MigrationStatus) => void): void {
    const base: MigrationStatus = this.status ?? {
      migrationId: "",
      phase: "INITIALIZING",
      totalRecords: 0,
      processedRecords: 0,
      migratedRecords: 0,
      skippedRecords: 0,
      failedRecords: 0,
      conflictRecords: 0,
      progressPercent: 0,
      phaseProgressPercent: 0,
    };
    const next: MigrationStatus = { ...base, ...patch, updatedAt: this.now().toISOString() };
    const phaseProgress = Math.max(0, Math.min(100, next.phaseProgressPercent));
    const [start, end] = PHASE_RANGES[next.phase];
    if (next.phase === "FAILED" || next.phase === "CANCELLED") next.progressPercent = base.progressPercent;
    else next.progressPercent = Math.round(start + ((end - start) * phaseProgress) / 100);
    if (!("interrupted" in patch)) delete next.interrupted;
    this.status = next;
    onStatus?.(next);
    this.listeners.forEach((l) => l(next));
  }

  private phase(phase: MigrationPhase, onStatus?: (s: MigrationStatus) => void, extra: Partial<MigrationStatus> = {}): void {
    this.emit({ phase, phaseProgressPercent: 0, ...extra }, onStatus);
  }

  // ------------------------------------------------------------------ analysis

  /**
   * Builds (and caches) the immutable migration plan and returns a summary for
   * the confirmation dialog. Performs cloud reads (≈ 1 read per local record).
   */
  async analyze(options: Pick<MigrationOptions, "conflictPolicy" | "resolutions"> = {}, onStatus?: (s: MigrationStatus) => void): Promise<MigrationPlanSummary> {
    const uid = await this.deps.authenticate();
    await this.deps.authorize();
    const plan = await this.buildPlan(uid, options.conflictPolicy ?? "MANUAL_REVIEW", options.resolutions ?? {}, this.lastPlan?.migrationId ?? this.newId(), onStatus);
    this.lastPlan = plan;
    return this.summarize(plan);
  }

  private summarize(plan: Plan): MigrationPlanSummary {
    const perCollection: MigrationPlanSummary["perCollection"] = {};
    for (const e of plan.entries) {
      const pc = (perCollection[e.collection] ??= { total: 0, new: 0, identical: 0, conflicts: 0, invalid: 0 });
      pc.total++;
      if (e.action === "CREATE" || e.action === "OVERWRITE") pc.new++;
      else if (e.action === "IDENTICAL") pc.identical++;
      else if (e.action === "INVALID") pc.invalid++;
      if (e.conflict) pc.conflicts++;
    }
    const writes = plan.entries.filter((e) => e.action === "CREATE" || e.action === "OVERWRITE").length;
    return {
      appId: this.deps.namespace.appId,
      ownerId: plan.uid,
      totalRecords: plan.entries.length,
      perCollection,
      newRecords: plan.entries.filter((e) => e.action === "CREATE").length,
      identicalRecords: plan.entries.filter((e) => e.action === "IDENTICAL").length,
      conflicts: plan.entries.filter((e) => e.conflict).map((e) => e.conflict!),
      invalidRecords: plan.entries.filter((e) => e.failure).map((e) => e.failure!),
      estimatedWrites: writes + Object.keys(perCollection).length,
      estimatedReads: plan.entries.length * 2,
      sourceSnapshotFingerprint: plan.sourceFingerprint,
      localBytes: plan.localBytes,
    };
  }

  private snapshotFingerprint(profileId: string): { fp: string; bytes: number; count: number } {
    const refs = this.deps.local.scanRecords(profileId);
    let bytes = 0;
    const parts = refs.map((r) => {
      bytes += (r.key.length + r.raw.length) * 2;
      return `${r.key}=${r.raw}`;
    });
    return { fp: fingerprint(parts), bytes, count: refs.length };
  }

  private async buildPlan(
    uid: string,
    policy: ConflictPolicy,
    resolutions: Record<string, string>,
    migrationId: string,
    onStatus?: (s: MigrationStatus) => void,
  ): Promise<Plan> {
    const { namespace: ns, local, schemas } = this.deps;
    const profileId = this.deps.localProfileId();
    const localScope: Scope = { appId: ns.appId, ownerId: profileId };
    const cloudScope: Scope = { appId: ns.appId, ownerId: uid };

    // ANALYZING: enumerate this app's records only (other apps/profiles are
    // excluded by key parsing), then fetch existing cloud copies from the server.
    this.phase("ANALYZING", onStatus, { migrationId });
    const refs = local.scanRecords(profileId);
    const snap = this.snapshotFingerprint(profileId);
    this.emit({ totalRecords: refs.length, phaseProgressPercent: 10 }, onStatus);
    const cloud = await this.deps.cloud();
    const idsByCollection = new Map<string, string[]>();
    for (const r of refs) {
      const list = idsByCollection.get(r.collection) ?? [];
      list.push(r.id);
      idsByCollection.set(r.collection, list);
    }
    const existing = new Map<string, CommonBaseEntity>();
    let fetched = 0;
    for (const [collection, ids] of idsByCollection) {
      this.emit({ currentCollection: collection }, onStatus);
      const found = await withRetry(() => cloud.getMany(cloudScope, collection, ids, { source: "server" }), this.deps.retry);
      found.forEach((e, id) => existing.set(conflictKey(collection, id), e));
      fetched += ids.length;
      this.emit({ phaseProgressPercent: 10 + Math.round((fetched / Math.max(1, refs.length)) * 90) }, onStatus);
    }

    // VALIDATING: envelope + namespace + schema upgrade + business validation +
    // serialization, then classification against the cloud copy (new / identical / conflict).
    this.phase("VALIDATING", onStatus);
    const entries: PlanEntry[] = [];
    refs.forEach((ref, i) => {
      const key = conflictKey(ref.collection, ref.id);
      let cloudForm: CommonBaseEntity;
      try {
        const entity = local.parseRecord(ref, localScope);
        ns.assertSameApp(entity.appId);
        const up = schemas.upgrade(entity.collection, entity.data as Record<string, unknown>, entity.schemaVersion);
        if (up.readOnly) {
          throw new CommonBaseError("UNSUPPORTED_SCHEMA_VERSION", { details: { schemaVersion: entity.schemaVersion } });
        }
        const validated = schemas.validate<Record<string, unknown>>(entity.collection, up.data);
        cloudForm = { ...entity, ownerId: uid, schemaVersion: up.version, data: serializeData(validated), migrationId };
      } catch (e) {
        const s = sanitizeErrorForLog(e);
        entries.push({
          key,
          collection: ref.collection,
          id: ref.id,
          action: "INVALID",
          failure: { collection: ref.collection, id: ref.id, code: s.code, message: s.message },
        });
        return;
      }
      const entry: PlanEntry = { key, collection: cloudForm.collection, id: cloudForm.id, action: "CREATE" };
      const cls = classify(cloudForm, existing.get(key));
      if (cls.kind === "NEW") {
        entry.target = cloudForm;
        entry.expectedRevision = null;
      } else if (cls.kind === "IDENTICAL") {
        entry.action = "IDENTICAL";
        entry.target = cloudForm;
        entry.resumed = cls.cloud.migrationId === migrationId;
      } else {
        entry.conflict = cls.conflict;
        const decision = decide(policy, resolutions[key] as never);
        if (decision === "OVERWRITE_CLOUD") {
          entry.action = "OVERWRITE";
          entry.expectedRevision = cls.cloud.revision;
          entry.target = {
            ...cloudForm,
            // createdAt is immutable in the cloud (rules-enforced).
            createdAt: cls.cloud.createdAt,
            revision: cls.cloud.revision + 1,
            updatedAt: this.now().toISOString(),
          };
        } else if (decision === "KEEP_CLOUD") entry.action = "KEEP_CLOUD";
        else if (decision === "SKIP") entry.action = "SKIP";
        else entry.action = "MANUAL";
      }
      entries.push(entry);
      if (i % 50 === 0 || i === refs.length - 1) {
        this.emit({ phaseProgressPercent: Math.round(((i + 1) / Math.max(1, refs.length)) * 100) }, onStatus);
      }
    });
    if (refs.length === 0) this.emit({ phaseProgressPercent: 100 }, onStatus);

    return {
      migrationId,
      uid,
      createdAt: Date.now(),
      sourceFingerprint: snap.fp,
      localBytes: snap.bytes,
      policy,
      resolutionsKey: fingerprint(resolutions),
      entries,
    };
  }

  // ------------------------------------------------------------------ migration

  /** Runs (or resumes) a migration. Concurrent calls share the same run. */
  migrate(options: MigrationOptions = {}): Promise<MigrationResult> {
    if (this.running) return this.running;
    this.running = this.run(options).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(options: MigrationOptions): Promise<MigrationResult> {
    const onStatus = options.onStatus;
    const policy = options.conflictPolicy ?? "MANUAL_REVIEW";
    const resolutions = options.resolutions ?? {};
    const batchSize = Math.max(1, Math.min(100, options.batchSize ?? 20));
    const startedAt = this.now().toISOString();
    const journal = this.deps.journal;
    const ns = this.deps.namespace;
    const profileId = this.deps.localProfileId();

    // INITIALIZING: resume the journaled migration when the source snapshot is unchanged.
    const previous = journal.current();
    const currentSnapshot = this.snapshotFingerprint(profileId);
    let migrationId: string;
    if (options.resume !== false && previous && journal.isResumable(previous) && previous.sourceSnapshotFingerprint === currentSnapshot.fp) {
      migrationId = previous.migrationId;
    } else if (this.lastPlan && this.lastPlan.sourceFingerprint === currentSnapshot.fp) {
      migrationId = this.lastPlan.migrationId;
    } else {
      migrationId = this.newId();
    }
    this.status = null;
    this.emit({ migrationId, phase: "INITIALIZING", startedAt, phaseProgressPercent: 50 }, onStatus);

    let uid = "";
    let plan: Plan | null = null;
    let backup: BackupInfo = { kind: "NONE", fingerprint: currentSnapshot.fp, recordCount: currentSnapshot.count };
    const perCollection: Record<string, CollectionMigrationStats> = {};
    const failures: MigrationRecordFailure[] = [];
    const conflicts: MigrationConflict[] = [];
    let migrated = 0;
    let skipped = 0;
    let processed = 0;
    let verified = 0;

    const finish = async (status: MigrationResult["status"], err?: CommonBaseError): Promise<MigrationResult> => {
      const result: MigrationResult = {
        migrationId,
        status,
        success: status === "COMPLETED",
        modeCommitted: false,
        totalRecords: plan?.entries.length ?? 0,
        migratedRecords: migrated,
        skippedRecords: skipped,
        failedRecords: failures.length,
        verifiedRecords: verified,
        perCollection,
        conflicts,
        failures,
        startedAt,
        completedAt: this.now().toISOString(),
        sourceSnapshotFingerprint: currentSnapshot.fp,
        backup,
        ...(err ? { errorCode: err.code, errorMessage: err.userMessage } : {}),
      };
      try {
        if (journal.current()?.migrationId === migrationId) journal.finish(result);
      } catch {
        /* journal is best effort; quota issues must not mask the result */
      }
      if (uid && this.deps.cloudJournal !== false && status !== "CANCELLED") {
        try {
          const cloud = await this.deps.cloud();
          await cloud.writeMigrationJob?.(uid, migrationId, {
            migrationId,
            appId: ns.appId,
            ownerId: uid,
            status,
            sourceMode: "LOCAL",
            targetMode: "CLOUD",
            startedAt,
            completedAt: result.completedAt,
            sourceSnapshotFingerprint: currentSnapshot.fp,
            totalRecords: result.totalRecords,
            migratedRecords: migrated,
            skippedRecords: skipped,
            failedRecords: failures.length,
            conflictRecords: conflicts.length,
            ...(err ? { errorCode: err.code } : {}),
          });
        } catch {
          /* optional metadata */
        }
      }
      const phase: MigrationPhase = status === "CANCELLED" ? "CANCELLED" : status === "FAILED" ? "FAILED" : "COMPLETED";
      this.emit(
        {
          phase,
          phaseProgressPercent: 100,
          failedRecords: failures.length,
          conflictRecords: conflicts.length,
          ...(err ? { errorCode: err.code, errorMessage: err.userMessage } : status === "COMPLETED_WITH_ISSUES" ? { errorCode: conflicts.length ? "MIGRATION_CONFLICT" : "MIGRATION_VERIFICATION_FAILED", errorMessage: conflicts.length ? `${conflicts.length} record(s) need manual review.` : `${failures.length} record(s) could not be migrated.` } : {}),
        },
        onStatus,
      );
      return result;
    };

    const checkCancelled = () => {
      if (options.signal?.aborted) throw new CommonBaseError("CANCELLED");
    };

    try {
      // AUTHENTICATING
      this.phase("AUTHENTICATING", onStatus);
      uid = await this.deps.authenticate();
      this.emit({ phaseProgressPercent: 50 }, onStatus);
      await this.deps.authorize();
      this.emit({ phaseProgressPercent: 100 }, onStatus);
      checkCancelled();

      // ANALYZING + VALIDATING (reuse a fresh analysis with the same inputs)
      const cached = this.lastPlan;
      if (
        cached &&
        cached.uid === uid &&
        cached.migrationId === migrationId &&
        cached.sourceFingerprint === currentSnapshot.fp &&
        cached.policy === policy &&
        cached.resolutionsKey === fingerprint(resolutions) &&
        Date.now() - cached.createdAt < 5 * 60_000
      ) {
        plan = cached;
        this.emit({ phase: "VALIDATING", phaseProgressPercent: 100, totalRecords: plan.entries.length }, onStatus);
      } else {
        plan = await this.buildPlan(uid, policy, resolutions, migrationId, onStatus);
      }
      this.lastPlan = null; // a plan is consumed by one run
      checkCancelled();

      for (const e of plan.entries) {
        const pc = (perCollection[e.collection] ??= emptyStats());
        pc.total++;
        if (e.failure) {
          failures.push(e.failure);
          pc.failed++;
        }
        if (e.action === "MANUAL" && e.conflict) {
          conflicts.push(e.conflict);
          pc.conflicts++;
        }
        if (e.action === "IDENTICAL") {
          if (e.resumed) {
            migrated++;
            pc.migrated++;
          } else {
            skipped++;
            pc.skipped++;
          }
        }
        if (e.action === "KEEP_CLOUD" || e.action === "SKIP") {
          skipped++;
          pc.skipped++;
        }
        if (e.action !== "CREATE" && e.action !== "OVERWRITE") processed++;
      }
      this.emit({ totalRecords: plan.entries.length, processedRecords: processed, migratedRecords: migrated, skippedRecords: skipped, failedRecords: failures.length, conflictRecords: conflicts.length }, onStatus);

      // BACKUP: recovery snapshot of the exact source data (local data is never deleted).
      this.phase("BACKUP", onStatus);
      backup = this.createBackup(migrationId, profileId, currentSnapshot.fp);
      const journalEntry: MigrationJournalEntry = {
        migrationId,
        appId: ns.appId,
        ownerId: uid,
        startedAt: previous?.migrationId === migrationId ? previous.startedAt : startedAt,
        updatedAt: startedAt,
        status: "MIGRATING",
        sourceMode: "LOCAL",
        targetMode: "CLOUD",
        sourceSnapshotFingerprint: currentSnapshot.fp,
        conflictPolicy: policy,
        totalRecords: plan.entries.length,
        processedRecords: processed,
        migratedRecords: migrated,
        skippedRecords: skipped,
        failedRecords: failures.length,
        conflictRecords: conflicts.length,
        lastCheckpoint: previous?.migrationId === migrationId ? previous.lastCheckpoint : null,
        committedKeys: previous?.migrationId === migrationId ? previous.committedKeys : [],
        failures: failures.slice(0, 200),
      };
      journal.save(journalEntry);
      this.emit({ phaseProgressPercent: 100 }, onStatus);
      checkCancelled();

      // MIGRATING: bounded, server-acknowledged batches with retry + checkpoints.
      this.phase("MIGRATING", onStatus);
      const cloud = await this.deps.cloud();
      const scope: Scope = { appId: ns.appId, ownerId: uid };
      const writes = plan.entries.filter((e) => e.action === "CREATE" || e.action === "OVERWRITE");
      const writeTotal = writes.length;
      let written = 0;
      for (let b = 0; b * batchSize < writes.length; b++) {
        checkCancelled();
        const batch = writes.slice(b * batchSize, (b + 1) * batchSize);
        this.emit({ currentCollection: batch[0]!.collection }, onStatus);
        const ops: WriteOp[] = batch.map((e) => ({ entity: e.target!, expectedRevision: e.expectedRevision ?? null }));
        const committedKeys: string[] = [];
        try {
          await withRetry(() => cloud.writeBatch(scope, ops), { ...this.deps.retry, ...(options.signal ? { signal: options.signal } : {}) });
          batch.forEach((e) => committedKeys.push(e.key));
        } catch (batchErr) {
          const err = normalizeError(batchErr);
          if (err.code === "CANCELLED") throw err;
          if (err.retryable) throw new CommonBaseError("MIGRATION_INTERRUPTED", { message: `Migration interrupted: ${err.message}`, cause: err, details: { batchIndex: b } });
          // Non-transient batch failure: isolate the offending record(s) one by one.
          for (const e of batch) {
            const ok = await this.writeSingle(cloud, scope, e, options.signal);
            if (ok === true) committedKeys.push(e.key);
            else if (ok === "CONFLICT") {
              const conflict = e.conflict ?? {
                collection: e.collection,
                id: e.id,
                localRevision: e.target!.revision,
                cloudRevision: -1,
                localUpdatedAt: e.target!.updatedAt,
                cloudUpdatedAt: "",
                kind: "DIVERGED" as const,
              };
              e.action = "MANUAL";
              conflicts.push(conflict);
              perCollection[e.collection]!.conflicts++;
            } else {
              e.action = "INVALID";
              e.failure = { collection: e.collection, id: e.id, code: ok.code, message: ok.message };
              failures.push(e.failure);
              perCollection[e.collection]!.failed++;
            }
          }
        }
        for (const k of committedKeys) {
          const e = batch.find((x) => x.key === k)!;
          perCollection[e.collection]!.migrated++;
        }
        migrated += committedKeys.length;
        written += batch.length;
        processed += batch.length;
        journal.checkpoint(b, committedKeys, {
          processedRecords: processed,
          migratedRecords: migrated,
          skippedRecords: skipped,
          failedRecords: failures.length,
          conflictRecords: conflicts.length,
        });
        this.emit(
          {
            processedRecords: processed,
            migratedRecords: migrated,
            failedRecords: failures.length,
            conflictRecords: conflicts.length,
            phaseProgressPercent: Math.round((written / Math.max(1, writeTotal)) * 100),
          },
          onStatus,
        );
      }
      if (writeTotal === 0) this.emit({ phaseProgressPercent: 100 }, onStatus);

      // VERIFYING: server read-back of everything that should now be in the cloud.
      this.phase("VERIFYING", onStatus);
      journal.update({ status: "VERIFYING" });
      const targets: VerificationTarget[] = plan.entries
        .filter((e) => (e.action === "CREATE" || e.action === "OVERWRITE" || e.action === "IDENTICAL") && e.target)
        .map((e) => ({ collection: e.collection, id: e.id, expectedFingerprint: contentFingerprint(e.target!), expectedOwnerId: uid }));
      const report = await withRetry(
        () =>
          verifyMigrated(cloud, scope, targets, (done, total, collection) =>
            this.emit({ currentCollection: collection, phaseProgressPercent: Math.round((done / Math.max(1, total)) * 100) }, onStatus),
          ),
        this.deps.retry,
      );
      verified = report.verified;
      for (const [c, n] of Object.entries(report.perCollection)) perCollection[c]!.verified = n;
      if (targets.length === 0) this.emit({ phaseProgressPercent: 100 }, onStatus);

      if (report.mismatched.length > 0) {
        for (const m of report.mismatched) {
          failures.push({ collection: m.collection, id: m.id, code: "MIGRATION_VERIFICATION_FAILED", message: m.reason });
          perCollection[m.collection]!.failed++;
        }
        return await finish(
          "FAILED",
          new CommonBaseError("MIGRATION_VERIFICATION_FAILED", { details: { mismatched: report.mismatched.length } }),
        );
      }
      if (failures.length > 0 || conflicts.length > 0) return await finish("COMPLETED_WITH_ISSUES");
      return await finish("COMPLETED");
    } catch (raw) {
      const err = normalizeError(raw);
      if (err.code === "CANCELLED") return await finish("CANCELLED", err);
      try {
        journal.update({ status: "FAILED", errorDetails: sanitizeErrorForLog(err) });
      } catch {
        /* ignore */
      }
      return await finish("FAILED", err);
    }
  }

  /**
   * Writes one record. Returns true on success (including "already there with
   * identical content", which makes retries after a lost acknowledgement
   * idempotent), "CONFLICT" when the cloud changed concurrently, or a failure.
   */
  private async writeSingle(cloud: MigrationTarget, scope: Scope, e: PlanEntry, signal?: AbortSignal): Promise<true | "CONFLICT" | { code: string; message: string }> {
    try {
      await withRetry(() => cloud.put(scope, { entity: e.target!, expectedRevision: e.expectedRevision ?? null }), { ...this.deps.retry, ...(signal ? { signal } : {}) });
      return true;
    } catch (raw) {
      const err = normalizeError(raw);
      if (err.code === "ALREADY_EXISTS" || err.code === "REVISION_CONFLICT") {
        try {
          const current = await cloud.get(scope, e.collection, e.id, { source: "server" });
          if (current && contentFingerprint(current) === contentFingerprint(e.target!)) return true;
        } catch {
          /* fall through */
        }
        return "CONFLICT";
      }
      return sanitizeErrorForLog(err);
    }
  }

  private createBackup(migrationId: string, profileId: string, fp: string): BackupInfo {
    const { local, journal, namespace: ns } = this.deps;
    const localScope: Scope = { appId: ns.appId, ownerId: profileId };
    const refs = local.scanRecords(profileId);
    const collections: BackupFile["collections"] = {};
    for (const r of refs) {
      try {
        (collections[r.collection] ??= []).push(local.parseRecord(r, localScope) as never);
      } catch {
        /* invalid records are reported in the plan; raw source stays untouched */
      }
    }
    const file: BackupFile = {
      format: BACKUP_FORMAT,
      formatVersion: 1,
      appId: ns.appId,
      exportedAt: this.now().toISOString(),
      source: "LOCAL",
      recordCount: refs.length,
      fingerprint: fp,
      collections,
    };
    const key = journal.backupKey(migrationId);
    try {
      if (local.readRaw(key) === null) local.writeRaw(key, JSON.stringify(file));
      journal.pruneBackups(migrationId);
      return { kind: "LOCAL_COPY", key, fingerprint: fp, recordCount: refs.length };
    } catch {
      // Quota: the untouched, fingerprinted source data is the recovery snapshot.
      return { kind: "SOURCE_RETAINED", fingerprint: fp, recordCount: refs.length };
    }
  }
}
