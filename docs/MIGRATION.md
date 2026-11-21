# LOCAL → CLOUD Migration

## Guarantees

- **Consent first.** The analysis summary is shown, and migration starts only after explicit confirmation.
- **Deterministic IDs.** The cloud ID is the local ID, so the same record maps to the same document.
- **Idempotent.** Records already in the cloud with identical content are skipped. Running the migration
  again writes nothing new and creates no duplicates.
- **No silent overwrite.** A cloud record that differs from the local one is a conflict, and
  `MANUAL_REVIEW` is the default. Records without conflicts still go through.
- **Server-acknowledged.** A batch counts as committed only after `batch.commit()` resolves (server
  acknowledgement). A write that is only queued offline never counts. Then every record is
  **read back from the server** (`getDocsFromServer`) and its content fingerprint compared.
- **Mode commits only on full success.** The mode switches to CLOUD only when nothing failed, no conflicts are
  unresolved and verification passed. In every other case LOCAL stays active.
- **Local data is never deleted.** A backup snapshot is also stored when space allows.
- **Resumable.** Checkpoints are written after each acknowledged batch, and the journal survives refreshes.

## Phases

| Phase | What happens | Weight in `progressPercent` |
|---|---|---|
| `INITIALIZING` | Snapshot fingerprint of the local data. Resume the journaled migration if the fingerprint is unchanged. | 0–2 |
| `AUTHENTICATING` | Requires a signed-in user, then verifies the app entitlement (claim or membership; self-enrolls when allowed). | 2–5 |
| `ANALYZING` | Lists **only** `commonbase:v1:{appId}:{profileId}:*` record keys (other apps, other profiles and metadata are excluded by key parsing). Fetches existing cloud copies from the server in chunks of 30. | 5–12 |
| `VALIDATING` | Envelope parse, namespace check, schema upgrade, Zod validation and serialization, then classification against the cloud copy. Produces the immutable plan. | 12–16 |
| `BACKUP` | Writes a JSON backup copy under `…:__backup__:{migrationId}` (falls back to `SOURCE_RETAINED` on quota) and creates the journal entry. | 16–20 |
| `MIGRATING` | Bounded `writeBatch` (default 20 records) with exponential backoff and jitter. Checkpoint after each batch. | 20–90 (by acknowledged records) |
| `VERIFYING` | Server read-back of every record that should be in the cloud, compared by fingerprint. | 90–100 (by verified records) |
| `COMPLETED` / `FAILED` / `CANCELLED` | Result written to the journal, plus optional sanitized cloud job metadata. | 100 / frozen |

`phaseProgressPercent` shows progress within the current phase. Both values are computed from work
actually done. Nothing is driven by a timer.

## Classification and conflict policy

Content identity = fingerprint of `{collection, id, data, schemaVersion}` (it ignores revision,
timestamps, owner and migrationId).

| Cloud state | Classification | Action |
|---|---|---|
| absent | `NEW` | create (precondition: must not exist) |
| same content | `IDENTICAL` | skip (counted as *migrated* if written earlier by the same `migrationId`, otherwise *skipped*) |
| different content | `CONFLICT` (`CLOUD_NEWER` / `LOCAL_NEWER` / `DIVERGED`) | depends on the policy |

| Policy / resolution | Effect | Blocks mode commit? |
|---|---|---|
| `MANUAL_REVIEW` (default) | Not written; listed in `result.conflicts` | **yes** |
| `KEEP_CLOUD` | Not written; the cloud copy is kept | no |
| `SKIP` | Not written | no |
| `KEEP_LOCAL` | Overwrite with `revision = cloud + 1` and the cloud `createdAt`. If the cloud changed again meanwhile, the rules reject it and it goes back to manual review | no |

Per-record decisions: `migrateToCloud({ resolutions: { "timesheets/ts001": "KEEP_LOCAL" } })`.
The `StorageModeToggle` UI offers per-record choices and "keep all cloud" / "use all local".

## Failure handling

| Situation | Behaviour |
|---|---|
| Transient error (`unavailable`, timeout, `resource-exhausted`) | Retried with backoff (`migration.retries`, default 4). If retries run out → `FAILED` / `MIGRATION_INTERRUPTED`; resume later. |
| No acknowledgement within `writeTimeoutMs` | Treated as `NETWORK_ERROR {pending:true}`. A retry that finds identical content already present counts as success (idempotent). |
| Non-transient batch failure (e.g. one invalid record) | The batch is retried record by record, so only the offending records fail. |
| Concurrent cloud change during the write | Converted into a conflict, never an overwrite. |
| Invalid local record | Reported in `failures` with a sanitized code and not uploaded. Blocks the commit until it's fixed or deleted. |
| Verification mismatch | `FAILED` / `MIGRATION_VERIFICATION_FAILED`; LOCAL stays active. |
| Not signed in / not entitled | `FAILED` with `AUTH_REQUIRED` / `APP_ACCESS_DENIED` before any write. |
| Browser refresh mid-migration | The journal still says `MIGRATING`. After reload, `getMigrationStatus()` returns `interrupted: true` and the UI offers **Resume**. |

## Cancellation (no rollback)

`client.cancelMigration()` stops **pending** batches. Batches the server has already acknowledged stay
in the cloud. **Nothing is rolled back**, because remote deletes would be destructive and could remove
data written from other devices. A cancelled migration can be resumed or simply run again (idempotent).

## Resume

`migrateToCloud()` (with `resume !== false`) reuses the journaled `migrationId` when the previous run did not
complete and the local snapshot fingerprint hasn't changed. Records written under that ID are
recognized by content and counted as migrated. If the local data changed in the meantime, a new
migration ID is used. That's still safe, because classification is content-based.

## Result

```ts
interface MigrationResult {
  migrationId; status: "COMPLETED" | "COMPLETED_WITH_ISSUES" | "FAILED" | "CANCELLED";
  success; modeCommitted;
  totalRecords; migratedRecords; skippedRecords; failedRecords; verifiedRecords;
  perCollection: Record<string, { total; migrated; skipped; failed; conflicts; verified }>;
  conflicts: MigrationConflict[]; failures: MigrationRecordFailure[];
  startedAt; completedAt; sourceSnapshotFingerprint;
  backup: { kind: "LOCAL_COPY" | "SOURCE_RETAINED" | "NONE"; key?; fingerprint; recordCount };
  errorCode?; errorMessage?;
}
```

## Journal

Local: `commonbase:v1:{appId}:{profileId}:__journal__:migration:current` holds `migrationId, appId,
ownerId, startedAt, completedAt, updatedAt, status, sourceMode, targetMode,
sourceSnapshotFingerprint, conflictPolicy, totals, lastCheckpoint {batchIndex, recordsCommitted, at},
committedKeys, errorDetails, failures (sanitized)`. `…:migration:last` holds the last result (lists capped
at 200).

Cloud (optional, `migration.cloudJournal`, default on): `applications/{appId}/users/{uid}/migrations/{migrationId}`
with whitelisted count fields only (enforced by the rules).

## CLOUD → LOCAL

This is an explicit workflow, never an implicit consequence of unticking the box:

1. `analyzeCloudToLocal()` compares every cloud record (paginated) with local data: identical,
   missing locally, newer in the cloud, local newer or diverged, local-only.
2. The user chooses `NONE` | `MISSING_ONLY` | `MISSING_AND_NEWER`.
3. `switchToLocal({ importFromCloud })` writes the selected records locally, **verifies them by read-back**,
   and only then commits LOCAL. A local record is overwritten only with `MISSING_AND_NEWER` and only
   when the cloud revision is higher. **Cloud records are never deleted.**
