import { describe, expect, it } from "vitest";
import { createCommonBase } from "../../src/core/CommonBaseClient.js";
import { LocalStorageAdapter } from "../../src/adapters/LocalStorageAdapter.js";
import { NamespaceManager } from "../../src/core/NamespaceManager.js";
import type { MigrationStatus } from "../../src/types/migration.js";
import { MemoryStorage } from "../helpers/memoryStorage.js";
import { FakeCloudAdapter, fakeCloud } from "../helpers/fakeCloud.js";

type Rec = { n: number; label?: string };

function setup(opts: { storage?: MemoryStorage; adapter?: FakeCloudAdapter; schemas?: Parameters<typeof createCommonBase>[0]["schemas"] } = {}) {
  const storage = opts.storage ?? new MemoryStorage();
  const cloud = fakeCloud(opts.adapter ? { adapter: opts.adapter } : {});
  const client = createCommonBase({
    appId: "planner",
    storage,
    localProfileId: "local-123",
    cloudServices: cloud.factory,
    migration: { retryBaseDelayMs: 1, retries: 2, batchSize: 5 },
    ...(opts.schemas ? { schemas: opts.schemas } : {}),
  });
  return { storage, cloud, client, a: client.collection<Rec>("timesheets"), b: client.collection<Rec>("clients") };
}

async function seed(s: ReturnType<typeof setup>, nA = 12, nB = 3) {
  for (let i = 0; i < nA; i++) await s.a.create({ n: i }, { id: `ts${String(i).padStart(3, "0")}` });
  for (let i = 0; i < nB; i++) await s.b.create({ n: i }, { id: `cl${i}` });
}

describe("MigrationManager — LOCAL → CLOUD", () => {
  it("migrates, verifies, reports per collection and commits CLOUD", async () => {
    const s = setup();
    await seed(s);
    const statuses: MigrationStatus[] = [];
    const res = await s.client.migrateToCloud({ onStatus: (st) => statuses.push({ ...st }) });
    expect(res).toMatchObject({ status: "COMPLETED", success: true, modeCommitted: true, totalRecords: 15, migratedRecords: 15, verifiedRecords: 15, failedRecords: 0 });
    expect(res.perCollection.timesheets).toMatchObject({ total: 12, migrated: 12, verified: 12 });
    expect(res.perCollection.clients).toMatchObject({ total: 3, migrated: 3, verified: 3 });
    expect(s.client.getStorageMode()).toBe("CLOUD");
    const e = s.cloud.adapter.store.get("planner/user-1/timesheets/ts000")!;
    expect(e).toMatchObject({ ownerId: "user-1", appId: "planner", revision: 1, migrationId: res.migrationId });
    // bounded batches: 15 records / batch 5 = 3 commits
    expect(s.cloud.adapter.batchCommits).toBe(3);
    // progress is monotonic and goes through every phase
    const pct = statuses.map((x) => x.progressPercent);
    expect(pct).toEqual([...pct].sort((x, y) => x - y));
    expect(pct.at(-1)).toBe(100);
    for (const p of ["INITIALIZING", "AUTHENTICATING", "ANALYZING", "VALIDATING", "BACKUP", "MIGRATING", "VERIFYING", "COMPLETED"]) {
      expect(statuses.some((x) => x.phase === p)).toBe(true);
    }
    expect(s.cloud.adapter.jobs.size).toBe(1);
  });

  it("preserves createdAt and business data", async () => {
    const s = setup();
    await s.a.create({ n: 1, label: "été ✓" }, { id: "x" });
    const before = await s.a.getEntity("x");
    await s.client.migrateToCloud();
    const after = await s.a.getEntity("x");
    expect(after?.createdAt).toBe(before?.createdAt);
    expect(after?.data).toEqual({ n: 1, label: "été ✓" });
  });

  it("handles an empty local database", async () => {
    const s = setup();
    const res = await s.client.migrateToCloud();
    expect(res).toMatchObject({ success: true, totalRecords: 0, modeCommitted: true });
  });

  it("is idempotent: re-running creates no duplicates and no writes", async () => {
    const s = setup();
    await seed(s);
    await s.client.migrateToCloud({ commitMode: false });
    const writes = s.cloud.adapter.writes;
    const again = await s.client.migrateToCloud({ commitMode: false });
    expect(again).toMatchObject({ success: true, migratedRecords: 0, skippedRecords: 15 });
    expect(s.cloud.adapter.writes).toBe(writes);
    expect(s.cloud.adapter.store.size).toBe(15);
  });

  it("skips identical existing cloud records and flags conflicts for manual review (default)", async () => {
    const s = setup();
    await seed(s, 4, 0);
    await s.client.migrateToCloud({ commitMode: false });
    // Cloud copy changes on another device.
    const k = "planner/user-1/timesheets/ts001";
    const cloudRec = s.cloud.adapter.store.get(k)!;
    s.cloud.adapter.store.set(k, { ...cloudRec, revision: 2, updatedAt: "2099-01-01T00:00:00.000Z", data: { n: 999 } });
    // And locally a new record appears.
    await s.a.create({ n: 50 }, { id: "ts050" });

    const summary = await s.client.analyzeMigration();
    expect(summary).toMatchObject({ totalRecords: 5, newRecords: 1, identicalRecords: 3 });
    expect(summary.conflicts).toEqual([expect.objectContaining({ id: "ts001", kind: "CLOUD_NEWER", cloudRevision: 2, localRevision: 1 })]);

    const res = await s.client.migrateToCloud();
    expect(res).toMatchObject({ status: "COMPLETED_WITH_ISSUES", success: false, modeCommitted: false, migratedRecords: 1 });
    expect(res.conflicts).toHaveLength(1);
    expect(s.cloud.adapter.store.get(k)!.data).toEqual({ n: 999 }); // newer cloud data not overwritten
    expect(s.cloud.adapter.store.get("planner/user-1/timesheets/ts050")).toBeDefined(); // non-conflicting proceeded
    expect(s.client.getStorageMode()).toBe("LOCAL");
  });

  it("KEEP_CLOUD / SKIP / KEEP_LOCAL policies and per-record resolutions", async () => {
    const s = setup();
    await seed(s, 2, 0);
    await s.client.migrateToCloud({ commitMode: false });
    const k = "planner/user-1/timesheets/ts000";
    s.cloud.adapter.store.set(k, { ...s.cloud.adapter.store.get(k)!, revision: 3, data: { n: -1 } });

    const keepCloud = await s.client.migrateToCloud({ conflictPolicy: "KEEP_CLOUD", commitMode: false });
    expect(keepCloud).toMatchObject({ success: true, skippedRecords: 2 });
    expect(s.cloud.adapter.store.get(k)!.data).toEqual({ n: -1 });

    const viaResolution = await s.client.migrateToCloud({ resolutions: { "timesheets/ts000": "KEEP_LOCAL" }, commitMode: false });
    expect(viaResolution.success).toBe(true);
    const overwritten = s.cloud.adapter.store.get(k)!;
    expect(overwritten.data).toEqual({ n: 0 });
    expect(overwritten.revision).toBe(4); // cloud revision + 1 (optimistic concurrency)
  });

  it("partial failure: rejected records are reported, the rest is migrated, mode stays LOCAL", async () => {
    const s = setup();
    await seed(s, 7, 0);
    s.cloud.adapter.rejectIds.add("ts003");
    const res = await s.client.migrateToCloud();
    expect(res).toMatchObject({ status: "COMPLETED_WITH_ISSUES", success: false, modeCommitted: false, migratedRecords: 6, failedRecords: 1 });
    expect(res.failures[0]).toMatchObject({ id: "ts003", code: "PERMISSION_DENIED" });
    expect(s.client.getStorageMode()).toBe("LOCAL");
    // fix and re-run: completes without duplicates
    s.cloud.adapter.rejectIds.clear();
    const again = await s.client.migrateToCloud();
    expect(again).toMatchObject({ success: true, migratedRecords: 1, skippedRecords: 6, modeCommitted: true });
  });

  it("network loss: transient failures are retried transparently", async () => {
    const s = setup();
    await seed(s, 6, 0);
    s.cloud.adapter.failNext("NETWORK", 2);
    const res = await s.client.migrateToCloud();
    expect(res.success).toBe(true);
    expect(s.cloud.adapter.store.size).toBe(6);
  });

  it("lost acknowledgement + retry does not duplicate or fail", async () => {
    const s = setup();
    await seed(s, 5, 0);
    s.cloud.adapter.failNext("LOST_ACK");
    const res = await s.client.migrateToCloud();
    expect(res).toMatchObject({ success: true, migratedRecords: 5, failedRecords: 0 });
    expect(s.cloud.adapter.store.size).toBe(5);
  });

  it("interrupted migration keeps LOCAL, journals a checkpoint, and resumes after a browser refresh", async () => {
    const storage = new MemoryStorage();
    const adapter = new FakeCloudAdapter();
    const s = setup({ storage, adapter });
    await seed(s, 12, 0);
    adapter.beforeBatch = (n) => {
      if (n === 1) adapter.offline = true; // network drops after first batch
    };
    const res = await s.client.migrateToCloud();
    expect(res).toMatchObject({ status: "FAILED", success: false, modeCommitted: false, errorCode: "MIGRATION_INTERRUPTED" });
    expect(s.client.getStorageMode()).toBe("LOCAL");
    expect(adapter.store.size).toBe(5);

    // "Refresh": a brand new client over the same storage.
    adapter.offline = false;
    adapter.beforeBatch = undefined;
    const s2 = setup({ storage, adapter });
    await s2.client.init();
    const recovered = s2.client.getMigrationStatus();
    expect(recovered.migrationId).toBe(res.migrationId);
    expect(recovered.migratedRecords).toBe(5);

    const resumed = await s2.client.migrateToCloud();
    expect(resumed.migrationId).toBe(res.migrationId);
    expect(resumed).toMatchObject({ success: true, migratedRecords: 12, modeCommitted: true });
    expect(adapter.store.size).toBe(12);
  });

  it("refresh mid-flight is detected as an interrupted migration", async () => {
    const storage = new MemoryStorage();
    const adapter = new FakeCloudAdapter();
    const s = setup({ storage, adapter });
    await seed(s, 10, 0);
    let journalDuringRun: { status: string; committedKeys: string[] } | null = null;
    adapter.beforeBatch = (n) => {
      if (n === 1) journalDuringRun = JSON.parse(storage.getItem("commonbase:v1:planner:local-123:__journal__:migration:current")!);
    };
    await s.client.migrateToCloud({ commitMode: false });
    expect(journalDuringRun).toMatchObject({ status: "MIGRATING" });
    expect(journalDuringRun!.committedKeys).toHaveLength(5);

    // Reconstruct what a reloaded page would see at that instant.
    storage.setItem("commonbase:v1:planner:local-123:__journal__:migration:current", JSON.stringify(journalDuringRun));
    const reloaded = setup({ storage, adapter });
    await reloaded.client.init();
    expect(reloaded.client.getMigrationStatus()).toMatchObject({ interrupted: true, errorCode: "MIGRATION_INTERRUPTED", phase: "MIGRATING" });
  });

  it("verification failure keeps LOCAL and reports MIGRATION_VERIFICATION_FAILED", async () => {
    const s = setup();
    await seed(s, 4, 0);
    s.cloud.adapter.corruptIds.add("ts002");
    const res = await s.client.migrateToCloud();
    expect(res).toMatchObject({ status: "FAILED", success: false, modeCommitted: false, errorCode: "MIGRATION_VERIFICATION_FAILED" });
    expect(res.failures).toEqual([expect.objectContaining({ id: "ts002", message: "CONTENT_MISMATCH" })]);
    expect(s.client.getStorageMode()).toBe("LOCAL");
  });

  it("rejects the migration when unauthenticated or unauthorized (mode unchanged)", async () => {
    const s = setup();
    await seed(s, 2, 0);
    s.cloud.auth.setUser(null);
    const r1 = await s.client.migrateToCloud();
    expect(r1).toMatchObject({ status: "FAILED", errorCode: "AUTH_REQUIRED", modeCommitted: false });
    await s.cloud.auth.signInWithEmail("bob@example.com");
    s.cloud.setAuthorized(false);
    const r2 = await s.client.migrateToCloud();
    expect(r2).toMatchObject({ status: "FAILED", errorCode: "APP_ACCESS_DENIED" });
    expect(s.cloud.adapter.store.size).toBe(0);
    expect(s.client.getStorageMode()).toBe("LOCAL");
  });

  it("preserves local data and stores a verified backup snapshot", async () => {
    const s = setup();
    await seed(s, 3, 1);
    const localBefore = s.storage.keys().filter((k) => /:(timesheets|clients):/.test(k)).map((k) => [k, s.storage.getItem(k)]);
    const res = await s.client.migrateToCloud();
    expect(res.backup.kind).toBe("LOCAL_COPY");
    const localAfter = s.storage.keys().filter((k) => /:(timesheets|clients):/.test(k)).map((k) => [k, s.storage.getItem(k)]);
    expect(localAfter).toEqual(localBefore);
    const backup = JSON.parse(s.client.getMigrationBackup()!);
    expect(backup).toMatchObject({ format: "n4a-commonbase-backup", appId: "planner", recordCount: 4 });
  });

  it("falls back to SOURCE_RETAINED backup when quota prevents a copy", async () => {
    const storage = new MemoryStorage();
    const s = setup({ storage });
    await seed(s, 5, 0);
    storage.quotaBytes = storage.bytes() + 1500; // room for the journal, not for a full copy
    const res = await s.client.migrateToCloud();
    expect(res.backup.kind).toBe("SOURCE_RETAINED");
    expect(res.success).toBe(true);
  });

  it("excludes other applications' and profiles' data on the same origin", async () => {
    const storage = new MemoryStorage();
    const s = setup({ storage });
    await seed(s, 2, 0);
    const auditor = new LocalStorageAdapter({ namespace: new NamespaceManager("auditor"), storage });
    await auditor.put({ appId: "auditor", ownerId: "local-123" }, {
      entity: { id: "a1", appId: "auditor", ownerId: "local-123", collection: "audits", schemaVersion: 1, revision: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", data: { secret: true } },
      expectedRevision: null,
    });
    const res = await s.client.migrateToCloud();
    expect(res.totalRecords).toBe(2);
    expect([...s.cloud.adapter.store.keys()].every((k) => k.startsWith("planner/user-1/timesheets/"))).toBe(true);
  });

  it("invalid local records are reported and block the mode commit", async () => {
    const s = setup();
    await seed(s, 2, 0);
    s.storage.setItem("commonbase:v1:planner:local-123:timesheets:broken", "{not json");
    const res = await s.client.migrateToCloud();
    expect(res).toMatchObject({ success: false, migratedRecords: 2, failedRecords: 1, modeCommitted: false });
    expect(res.failures[0]).toMatchObject({ id: "broken", code: "SCHEMA_VALIDATION_FAILED" });
  });

  it("upgrades old schema versions during migration", async () => {
    const storage = new MemoryStorage();
    const v1 = setup({ storage });
    await v1.a.create({ n: 1 }, { id: "old" });
    const v2 = setup({ storage, schemas: { timesheets: { version: 2, upgrades: { 1: (d) => ({ ...d, label: "migrated" }) } } } });
    await v2.client.migrateToCloud();
    expect(v2.cloud.adapter.store.get("planner/user-1/timesheets/old")).toMatchObject({ schemaVersion: 2, data: { n: 1, label: "migrated" } });
  });

  it("cancellation stops pending batches without rolling back committed ones", async () => {
    const s = setup();
    await seed(s, 15, 0);
    s.cloud.adapter.beforeBatch = (n) => {
      if (n === 1) s.client.cancelMigration();
    };
    const res = await s.client.migrateToCloud();
    expect(res.status).toBe("CANCELLED");
    expect(res.modeCommitted).toBe(false);
    expect(s.cloud.adapter.store.size).toBeGreaterThanOrEqual(5);
    expect(s.cloud.adapter.store.size).toBeLessThan(15);
    expect(s.client.getStorageMode()).toBe("LOCAL");
  });

  it("concurrent migrate calls share one run", async () => {
    const s = setup();
    await seed(s, 3, 0);
    const [r1, r2] = await Promise.all([s.client.migrateToCloud({ commitMode: false }), s.client.migrateToCloud({ commitMode: false })]);
    expect(r1.migrationId).toBe(r2.migrationId);
    expect(s.cloud.adapter.writes).toBe(3);
  });
});
