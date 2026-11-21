import { beforeEach, describe, expect, it } from "vitest";
import { LocalStorageAdapter } from "../../src/adapters/LocalStorageAdapter.js";
import { NamespaceManager } from "../../src/core/NamespaceManager.js";
import { createCommonBase } from "../../src/core/CommonBaseClient.js";
import type { CommonBaseEntity } from "../../src/types/entity.js";
import { MemoryStorage } from "../helpers/memoryStorage.js";

function entity(id: string, data: Record<string, unknown>, extra: Partial<CommonBaseEntity> = {}): CommonBaseEntity {
  return { id, appId: "planner", ownerId: "p1", collection: "timesheets", schemaVersion: 1, revision: 1, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", data, ...extra };
}

describe("LocalStorageAdapter", () => {
  let storage: MemoryStorage;
  let adapter: LocalStorageAdapter;
  const scope = { appId: "planner", ownerId: "p1" };

  beforeEach(() => {
    storage = new MemoryStorage();
    adapter = new LocalStorageAdapter({ namespace: new NamespaceManager("planner"), storage });
  });

  it("CRUD with conditional writes and namespaced keys", async () => {
    await adapter.put(scope, { entity: entity("ts1", { days: 1 }), expectedRevision: null });
    expect(storage.getItem("commonbase:v1:planner:p1:timesheets:ts1")).toContain('"days":1');
    expect(JSON.parse(storage.getItem("commonbase:v1:planner:p1:__index__:timesheets")!)).toEqual(["ts1"]);
    await expect(adapter.put(scope, { entity: entity("ts1", { days: 2 }), expectedRevision: null })).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    await adapter.put(scope, { entity: entity("ts1", { days: 2 }, { revision: 2 }), expectedRevision: 1 });
    await expect(adapter.put(scope, { entity: entity("ts1", { days: 3 }, { revision: 3 }), expectedRevision: 1 })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    expect((await adapter.get(scope, "timesheets", "ts1"))?.data).toEqual({ days: 2 });
    await adapter.delete(scope, "timesheets", "ts1");
    expect(await adapter.get(scope, "timesheets", "ts1")).toBeNull();
    expect(await adapter.count(scope, "timesheets")).toBe(0);
  });

  it("refuses cross-app scopes and mismatched envelopes", async () => {
    await expect(adapter.get({ appId: "auditor", ownerId: "p1" }, "audits", "a1")).rejects.toMatchObject({ code: "APP_ACCESS_DENIED" });
    await expect(adapter.put(scope, { entity: entity("x", {}, { ownerId: "other" }), expectedRevision: null })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    // A tampered record whose metadata does not match its key is rejected on read.
    storage.setItem("commonbase:v1:planner:p1:timesheets:evil", JSON.stringify(entity("evil", {}, { appId: "auditor" })));
    await expect(adapter.get(scope, "timesheets", "evil")).rejects.toMatchObject({ code: "SCHEMA_VALIDATION_FAILED" });
  });

  it("isolates apps sharing one origin and profiles within an app", async () => {
    const auditor = new LocalStorageAdapter({ namespace: new NamespaceManager("auditor"), storage });
    await adapter.put(scope, { entity: entity("t1", { a: 1 }), expectedRevision: null });
    await auditor.put({ appId: "auditor", ownerId: "p1" }, { entity: { ...entity("t1", { secret: 1 }), appId: "auditor" }, expectedRevision: null });
    await adapter.put({ appId: "planner", ownerId: "p2" }, { entity: entity("t2", { b: 1 }, { ownerId: "p2" }), expectedRevision: null });
    expect(adapter.scanRecords("p1").map((r) => r.key)).toEqual(["commonbase:v1:planner:p1:timesheets:t1"]);
    expect((await adapter.list(scope, "timesheets", { limit: 10 })).items.map((e) => e.id)).toEqual(["t1"]);
    expect(auditor.scanRecords("p1")).toHaveLength(1);
  });

  it("paginates with stable cursors (fast path and sorted/filtered path)", async () => {
    for (let i = 0; i < 25; i++) {
      await adapter.put(scope, { entity: entity(`t${String(i).padStart(2, "0")}`, { n: i, even: i % 2 === 0 }), expectedRevision: null });
    }
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await adapter.list(scope, "timesheets", { limit: 10, cursor });
      ids.push(...page.items.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(ids).toHaveLength(25);
    expect(new Set(ids).size).toBe(25);

    const sorted: number[] = [];
    cursor = null;
    do {
      const page = await adapter.list(scope, "timesheets", { limit: 4, cursor, orderBy: { field: "n", direction: "desc" }, filters: [{ field: "even", op: "==", value: true }] });
      sorted.push(...page.items.map((e) => e.data.n as number));
      cursor = page.nextCursor;
    } while (cursor);
    expect(sorted).toEqual([24, 22, 20, 18, 16, 14, 12, 10, 8, 6, 4, 2, 0]);
    expect(await adapter.count(scope, "timesheets", [{ field: "n", op: ">=", value: 20 }])).toBe(5);
  });

  it("raises LOCAL_QUOTA_EXCEEDED and rolls back partial batches", async () => {
    storage.quotaBytes = 2000;
    const big = "x".repeat(600);
    await adapter.put(scope, { entity: entity("a", { big }), expectedRevision: null });
    await expect(
      adapter.writeBatch(scope, [
        { entity: entity("b", { s: "small" }), expectedRevision: null },
        { entity: entity("c", { big }), expectedRevision: null },
      ]),
    ).rejects.toMatchObject({ code: "LOCAL_QUOTA_EXCEEDED" });
    expect(await adapter.get(scope, "timesheets", "b")).toBeNull();
    expect(await adapter.count(scope, "timesheets")).toBe(1);
  });

  it("reports STORAGE_UNAVAILABLE during SSR (no window)", async () => {
    const ssr = new LocalStorageAdapter({ namespace: new NamespaceManager("planner") });
    expect(ssr.isAvailable()).toBe(false);
    await expect(ssr.get(scope, "timesheets", "x")).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
  });

  it("rebuilds a corrupted index from record keys", async () => {
    await adapter.put(scope, { entity: entity("a", {}), expectedRevision: null });
    await adapter.put(scope, { entity: entity("b", {}), expectedRevision: null });
    storage.setItem("commonbase:v1:planner:p1:__index__:timesheets", "{corrupt");
    expect(await adapter.count(scope, "timesheets")).toBe(2);
  });

  it("subscriptions fire on local writes", async () => {
    const seen: number[] = [];
    const unsub = adapter.subscribe(scope, "timesheets", { limit: 10 }, (ev) => seen.push(ev.items.length), () => {});
    await new Promise((r) => setTimeout(r, 0));
    await adapter.put(scope, { entity: entity("a", {}), expectedRevision: null });
    await new Promise((r) => setTimeout(r, 0));
    unsub();
    expect(seen).toEqual([0, 1]);
  });
});

describe("Client in LOCAL mode", () => {
  it("needs no Firebase and never loads cloud services", async () => {
    const storage = new MemoryStorage();
    let loaded = false;
    const cb = createCommonBase({ appId: "planner", storage, cloudServices: async () => { loaded = true; throw new Error("no"); } });
    const ts = cb.collection<{ clientId: string; days: number }>("timesheets");
    await ts.create({ clientId: "C1", days: 3 });
    expect(await ts.count()).toBe(1);
    expect(loaded).toBe(false);
    expect(cb.getStorageMode()).toBe("LOCAL");
  });
});
