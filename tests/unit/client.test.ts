import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createCommonBase } from "../../src/core/CommonBaseClient.js";
import { MemoryStorage } from "../helpers/memoryStorage.js";
import { fakeCloud } from "../helpers/fakeCloud.js";

interface TimeSheet {
  clientId: string;
  month: string;
  days: number;
  note?: string;
}

const schemas = {
  timesheets: { version: 1, schema: z.object({ clientId: z.string().min(1), month: z.string().regex(/^\d{4}-\d{2}$/), days: z.number().int().min(0).max(31), note: z.string().optional() }) },
};

function setup(opts: Parameters<typeof fakeCloud>[0] = {}) {
  const storage = new MemoryStorage();
  const cloud = fakeCloud(opts);
  const client = createCommonBase({ appId: "planner", storage, schemas, cloudServices: cloud.factory, localProfileId: "local-123", migration: { retryBaseDelayMs: 1 } });
  return { storage, cloud, client, ts: client.collection<TimeSheet>("timesheets") };
}

describe("CommonBaseClient — repository API", () => {
  it("creates, reads, updates, deletes with metadata envelope", async () => {
    const { client, ts, storage } = setup();
    const created = await ts.create({ clientId: "CLIENT001", month: "2026-11", days: 18 });
    expect(created.id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(await ts.getById(created.id)).toEqual(created);
    const env = await ts.getEntity(created.id);
    expect(env).toMatchObject({ appId: "planner", ownerId: "local-123", collection: "timesheets", schemaVersion: 1, revision: 1 });
    const key = `commonbase:v1:planner:local-123:timesheets:${created.id}`;
    expect(storage.getItem(key)).not.toBeNull();

    const updated = await ts.update(created.id, { days: 19, note: "ok" });
    expect(updated).toMatchObject({ days: 19, note: "ok", clientId: "CLIENT001" });
    expect((await ts.getEntity(created.id))?.revision).toBe(2);
    const cleared = await ts.update(created.id, { note: undefined });
    expect(cleared.note).toBeUndefined();

    await ts.delete(created.id);
    expect(await ts.getById(created.id)).toBeNull();
    expect(client.getStorageMode()).toBe("LOCAL");
  });

  it("uses stable ids from data or options and refuses duplicates / id changes", async () => {
    const { ts } = setup();
    await ts.create({ id: "ts001", clientId: "C", month: "2026-11", days: 1 } as TimeSheet & { id: string });
    await expect(ts.create({ clientId: "C", month: "2026-11", days: 1 }, { id: "ts001" })).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    await expect(ts.update("ts001", { id: "other" } as Partial<TimeSheet>)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(ts.create({ clientId: "C", month: "2026-11", days: 1 }, { id: "bad:id" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("rejects invalid data before persistence", async () => {
    const { ts, storage } = setup();
    await expect(ts.create({ clientId: "", month: "nov", days: 99 })).rejects.toMatchObject({ code: "SCHEMA_VALIDATION_FAILED" });
    expect(storage.keys().filter((k) => k.includes(":timesheets:"))).toHaveLength(0);
    const ok = await ts.create({ clientId: "C", month: "2026-11", days: 1 });
    await expect(ts.update(ok.id, { days: -1 })).rejects.toMatchObject({ code: "SCHEMA_VALIDATION_FAILED" });
  });

  it("user-supplied metadata cannot override trusted envelope fields", async () => {
    const { ts } = setup();
    const created = await ts.create({ clientId: "C", month: "2026-11", days: 1, ownerId: "attacker", appId: "auditor", revision: 99 } as unknown as TimeSheet);
    const env = await ts.getEntity(created.id);
    expect(env?.ownerId).toBe("local-123");
    expect(env?.appId).toBe("planner");
    expect(env?.revision).toBe(1);
  });

  it("query/getAll are bounded; list paginates", async () => {
    const storage = new MemoryStorage();
    const client = createCommonBase({ appId: "planner", storage, limits: { maxResults: 10, maxPageSize: 4 } });
    const c = client.collection<{ n: number }>("items");
    for (let i = 0; i < 12; i++) await c.create({ n: i }, { id: `i${String(i).padStart(2, "0")}` });
    await expect(c.getAll()).rejects.toMatchObject({ code: "RESULT_LIMIT_EXCEEDED" });
    expect(await c.query([{ field: "n", op: ">=", value: 8 }])).toHaveLength(4);
    expect(await c.query([], { limit: 5, orderBy: { field: "n", direction: "desc" } })).toHaveLength(5);
    const p1 = await c.list({ limit: 4 });
    const p2 = await c.list({ limit: 4, cursor: p1.nextCursor });
    expect(p2.items[0]!.id).toBe("i04");
  });

  it("export → import round-trips a validated backup; tampering is detected", async () => {
    const { client, ts } = setup();
    await ts.create({ clientId: "C", month: "2026-11", days: 1 }, { id: "a" });
    await ts.create({ clientId: "D", month: "2026-11", days: 2 }, { id: "b" });
    const backup = await client.exportData("LOCAL");
    expect(backup.recordCount).toBe(2);

    const other = setup();
    const rep = await other.client.importLocalData(JSON.stringify(backup));
    expect(rep.imported).toBe(2);
    expect(await other.ts.count()).toBe(2);
    expect((await other.ts.getEntity("a"))?.ownerId).toBe("local-123");
    expect((await other.client.importLocalData(backup)).skipped).toBe(2);

    const tampered = structuredClone(backup);
    tampered.collections.timesheets![0]!.data.days = 30;
    await expect(other.client.importLocalData(tampered)).rejects.toMatchObject({ code: "SCHEMA_VALIDATION_FAILED" });
    await expect(other.client.importLocalData({ ...backup, appId: "auditor" })).rejects.toMatchObject({ code: "APP_ACCESS_DENIED" });
  });
});

describe("CommonBaseClient — modes", () => {
  it("does not switch to CLOUD with unmigrated local data", async () => {
    const { client, ts } = setup();
    await ts.create({ clientId: "C", month: "2026-11", days: 1 });
    await expect(client.setStorageMode("CLOUD")).rejects.toMatchObject({ code: "MIGRATION_REQUIRED" });
    expect(client.getStorageMode()).toBe("LOCAL");
  });

  it("does not switch to CLOUD when unauthenticated or unauthorized", async () => {
    const a = setup({ user: null });
    await expect(a.client.setStorageMode("CLOUD")).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(a.client.getStorageMode()).toBe("LOCAL");
    const b = setup({ authorized: false });
    await expect(b.client.setStorageMode("CLOUD")).rejects.toMatchObject({ code: "APP_ACCESS_DENIED" });
    expect(b.client.getStorageMode()).toBe("LOCAL");
    expect(b.client.getState().authorization?.authorized).toBe(false);
  });

  it("same repository calls work in CLOUD mode; data goes to the user's cloud namespace", async () => {
    const { client, ts, cloud, storage } = setup();
    await client.setStorageMode("CLOUD");
    expect(client.getStorageMode()).toBe("CLOUD");
    const t = await ts.create({ clientId: "C", month: "2026-11", days: 4 }, { id: "c1" });
    expect(cloud.adapter.store.get("planner/user-1/timesheets/c1")?.ownerId).toBe("user-1");
    expect(storage.keys().some((k) => k.endsWith(":timesheets:c1"))).toBe(false);
    expect(await ts.getById("c1")).toEqual(t);
    expect(await ts.count()).toBe(1);
  });

  it("CLOUD write failures surface — never a silent LocalStorage fallback", async () => {
    const { client, ts, cloud, storage } = setup();
    await client.setStorageMode("CLOUD");
    cloud.adapter.offline = true;
    await expect(ts.create({ clientId: "C", month: "2026-11", days: 4 }, { id: "x1" })).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(storage.keys().some((k) => k.includes(":timesheets:"))).toBe(false);
    expect(client.getState().lastError?.code).toBe("NETWORK_ERROR");
    expect(client.getStorageMode()).toBe("CLOUD");
  });

  it("CLOUD mode requires sign-in after sign-out instead of falling back", async () => {
    const { client, ts, cloud } = setup();
    await client.setStorageMode("CLOUD");
    cloud.auth.setUser(null);
    await expect(ts.getAll()).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });

  it("persists the committed mode across reloads", async () => {
    const { client, storage, cloud } = setup();
    await client.setStorageMode("CLOUD");
    const reloaded = createCommonBase({ appId: "planner", storage, schemas, cloudServices: cloud.factory, localProfileId: "local-123" });
    await reloaded.init();
    expect(reloaded.getStorageMode()).toBe("CLOUD");
  });

  it("CLOUD → LOCAL: explicit import of missing records, cloud data untouched", async () => {
    const { client, ts, cloud } = setup();
    await client.setStorageMode("CLOUD");
    await ts.create({ clientId: "C", month: "2026-11", days: 4 }, { id: "c1" });
    await ts.create({ clientId: "D", month: "2026-11", days: 5 }, { id: "c2" });
    const summary = await client.analyzeCloudToLocal();
    expect(summary).toMatchObject({ cloudRecords: 2, missingLocally: 2 });
    const report = await client.switchToLocal({ importFromCloud: "MISSING_ONLY" });
    expect(report.imported).toBe(2);
    expect(client.getStorageMode()).toBe("LOCAL");
    expect((await ts.getEntity("c1"))?.ownerId).toBe("local-123");
    expect(cloud.adapter.store.size).toBe(2);
  });

  it("CLOUD → LOCAL never overwrites local data unless asked for newer revisions", async () => {
    const { client, ts } = setup();
    await ts.create({ clientId: "LOCAL", month: "2026-11", days: 1 }, { id: "x" });
    await client.migrateToCloud();
    expect(client.getStorageMode()).toBe("CLOUD");
    await ts.update("x", { clientId: "CLOUD" });
    await client.switchToLocal({ importFromCloud: "MISSING_ONLY" });
    expect((await ts.getById("x"))?.clientId).toBe("LOCAL");
    await client.migrateToCloud({ conflictPolicy: "KEEP_CLOUD" });
    await client.switchToLocal({ importFromCloud: "MISSING_AND_NEWER" });
    expect((await ts.getById("x"))?.clientId).toBe("CLOUD");
  });

  it("exposes reactive state for the UI", async () => {
    const { client, ts } = setup();
    const modes: string[] = [];
    client.subscribe(() => modes.push(client.getState().mode));
    await client.init();
    expect(client.getState()).toMatchObject({ ready: true, localProfileId: "local-123", cloud: { configured: true } });
    await ts.create({ clientId: "C", month: "2026-11", days: 4 });
    await client.refreshLocalStats();
    expect(client.getState().local.recordCount).toBe(1);
    await client.migrateToCloud();
    expect(modes.at(-1)).toBe("CLOUD");
    expect(client.getState().auth.status).toBe("signed-in");
  });
});
