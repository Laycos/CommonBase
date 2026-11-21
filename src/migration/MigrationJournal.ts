import type { LocalStorageAdapter } from "../adapters/LocalStorageAdapter.js";
import type { NamespaceManager } from "../core/NamespaceManager.js";
import type { MigrationJournalEntry, MigrationPhase, MigrationResult, MigrationStatus } from "../types/migration.js";

const TERMINAL: ReadonlySet<MigrationPhase> = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/**
 * Persists migration checkpoints under the framework namespace
 * (`commonbase:v1:{appId}:{profile}:__journal__:*`). Contains counts, keys and
 * sanitized error codes only — never business payloads.
 */
export class MigrationJournal {
  constructor(
    private readonly local: LocalStorageAdapter,
    private readonly ns: NamespaceManager,
    private readonly profileId: () => string,
  ) {}

  private key(name: string): string {
    return this.ns.localJournalKey(this.profileId(), name);
  }

  private read<T>(name: string): T | null {
    try {
      const raw = this.local.readRaw(this.key(name));
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  current(): MigrationJournalEntry | null {
    return this.read<MigrationJournalEntry>("migration:current");
  }

  /** Last finished migration result summary (without per-record payloads). */
  lastResult(): MigrationResult | null {
    return this.read<MigrationResult>("migration:last");
  }

  save(entry: MigrationJournalEntry): void {
    entry.updatedAt = new Date().toISOString();
    this.local.writeRaw(this.key("migration:current"), JSON.stringify(entry));
  }

  update(patch: Partial<MigrationJournalEntry>): MigrationJournalEntry | null {
    const cur = this.current();
    if (!cur) return null;
    const next = { ...cur, ...patch };
    this.save(next);
    return next;
  }

  checkpoint(batchIndex: number, newlyCommitted: string[], counts: Partial<MigrationJournalEntry>): void {
    const cur = this.current();
    if (!cur) return;
    const committed = new Set(cur.committedKeys);
    newlyCommitted.forEach((k) => committed.add(k));
    this.save({
      ...cur,
      ...counts,
      committedKeys: [...committed],
      lastCheckpoint: { batchIndex, recordsCommitted: committed.size, at: new Date().toISOString() },
    });
  }

  finish(result: MigrationResult): void {
    const slim: MigrationResult = { ...result, conflicts: result.conflicts.slice(0, 200), failures: result.failures.slice(0, 200) };
    this.local.writeRaw(this.key("migration:last"), JSON.stringify(slim));
    this.update({
      status: result.status === "CANCELLED" ? "CANCELLED" : result.status === "FAILED" ? "FAILED" : "COMPLETED",
      completedAt: result.completedAt,
      ...(result.errorCode ? { errorDetails: { code: result.errorCode, message: result.errorMessage ?? "" } } : {}),
    });
  }

  clearCurrent(): void {
    this.local.removeRaw(this.key("migration:current"));
  }

  /**
   * Any migration that did not complete (interrupted by a refresh, failed after
   * retries, or cancelled) can be resumed under the same migrationId, provided
   * the local source snapshot is unchanged (checked by the manager).
   */
  isResumable(entry: MigrationJournalEntry | null): boolean {
    return !!entry && entry.status !== "COMPLETED";
  }

  /** Status reconstructed after a page refresh. */
  recoveredStatus(): MigrationStatus | null {
    const e = this.current();
    if (!e) return null;
    const interrupted = !TERMINAL.has(e.status);
    return {
      migrationId: e.migrationId,
      phase: e.status,
      totalRecords: e.totalRecords,
      processedRecords: e.processedRecords,
      migratedRecords: e.migratedRecords,
      skippedRecords: e.skippedRecords,
      failedRecords: e.failedRecords,
      conflictRecords: e.conflictRecords,
      progressPercent: e.status === "COMPLETED" ? 100 : e.totalRecords ? Math.round((e.processedRecords / e.totalRecords) * 70 + 20) : 0,
      phaseProgressPercent: e.totalRecords ? Math.round((e.processedRecords / e.totalRecords) * 100) : 0,
      ...(interrupted
        ? { interrupted: true, errorCode: "MIGRATION_INTERRUPTED", errorMessage: "The previous migration was interrupted and can be resumed." }
        : e.errorDetails
          ? { errorCode: e.errorDetails.code, errorMessage: e.errorDetails.message }
          : {}),
      startedAt: e.startedAt,
      updatedAt: e.updatedAt,
    };
  }

  // ----- backups -----

  backupKey(migrationId: string): string {
    return this.ns.localBackupKey(this.profileId(), migrationId);
  }

  /** Keeps only the most recent migration backup to bound storage use. */
  pruneBackups(keepMigrationId: string): void {
    const pointer = this.read<{ migrationId: string }>("backup:latest");
    if (pointer && pointer.migrationId !== keepMigrationId) {
      try {
        this.local.removeRaw(this.backupKey(pointer.migrationId));
      } catch {
        /* ignore */
      }
    }
    this.local.writeRaw(this.key("backup:latest"), JSON.stringify({ migrationId: keepMigrationId }));
  }

  latestBackupRaw(): string | null {
    const pointer = this.read<{ migrationId: string }>("backup:latest");
    return pointer ? this.local.readRaw(this.backupKey(pointer.migrationId)) : null;
  }
}
