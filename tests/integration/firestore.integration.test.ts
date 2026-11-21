import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import { setLogLevel } from "firebase/firestore";
import { createCommonBase, type CommonBaseClient } from "../../src/core/CommonBaseClient.js";
import { MemoryStorage } from "../helpers/memoryStorage.js";
import { AUTH_URL, FIRESTORE_HOST, FIRESTORE_PORT, PROJECT_ID, createRulesEnv, seedRegistry } from "../helpers/emulator.js";

setLogLevel("silent");

let env: RulesTestEnvironment;
const apps: FirebaseApp[] = [];
let counter = 0;

function makeClient(appId: string, storage = new MemoryStorage(), databaseId = "(default)"): { client: CommonBaseClient; storage: MemoryStorage } {
  const app = initializeApp({ apiKey: "demo-key", projectId: PROJECT_ID, authDomain: "localhost", appId: "demo-app" }, `it-${Date.now()}-${counter++}`);
  apps.push(app);
  const client = createCommonBase({
    appId,
    storage,
    localProfileId: "local-it",
    firebaseApp: app,
    firestoreDatabaseId: databaseId,
    authPersistence: "memory",
    emulators: { firestore: { host: FIRESTORE_HOST, port: FIRESTORE_PORT }, auth: { url: AUTH_URL } },
    migration: { retryBaseDelayMs: 10, retries: 1, batchSize: 7 },
    writeTimeoutMs: 10000,
  });
  return { client, storage };
}

const email = () => `u${Date.now()}${counter++}@example.com`;

async function grant(appId: string, uid: string) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const { doc, setDoc } = await import("firebase/firestore");
    await setDoc(doc(ctx.firestore(), `applications/${appId}/members/${uid}`), { uid, status: "active", role: "user", source: "admin" });
  });
}

beforeAll(async () => {
  env = await createRulesEnv();
});
afterAll(async () => {
  await Promise.all(apps.map((a) => deleteApp(a).catch(() => {})));
  await env?.cleanup();
});
beforeEach(async () => {
  await env.clearFirestore();
  await seedRegistry(env, []);
});

type TS = { clientId: string; month: string; days: number };

describe("CommonBase against the Firebase emulators", () => {
  it("self-enrolls, migrates LOCAL → CLOUD with verification, then serves CRUD/query/pagination from Firestore", async () => {
    const { client } = makeClient("open-app");
    const ts = client.collection<TS>("timesheets");
    for (let i = 0; i < 16; i++) await ts.create({ clientId: i % 2 ? "C1" : "C2", month: "2026-11", days: i }, { id: `ts${String(i).padStart(2, "0")}` });

    await client.auth.signUpWithEmail(email(), "secret123");
    const summary = await client.analyzeMigration();
    expect(summary).toMatchObject({ totalRecords: 16, newRecords: 16 });
    const result = await client.migrateToCloud();
    expect(result).toMatchObject({ status: "COMPLETED", success: true, modeCommitted: true, migratedRecords: 16, verifiedRecords: 16 });
    expect(client.getState().authorization).toMatchObject({ authorized: true, source: "membership" });

    // Same repository object, now backed by Firestore.
    expect(await ts.count()).toBe(16);
    const one = await ts.getById("ts03");
    expect(one).toMatchObject({ clientId: "C1", days: 3 });
    const updated = await ts.update("ts03", { days: 20 });
    expect(updated.days).toBe(20);
    expect((await ts.getEntity("ts03"))?.revision).toBe(2);

    const c1 = await ts.query([{ field: "clientId", op: "==", value: "C1" }]);
    expect(c1).toHaveLength(8);
    const pageIds: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await ts.list({ limit: 5, cursor });
      pageIds.push(...page.items.map((x) => x.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(pageIds).toHaveLength(16);
    expect(new Set(pageIds).size).toBe(16);

    await ts.create({ clientId: "C9", month: "2026-12", days: 1 }, { id: "fresh" });
    await expect(ts.create({ clientId: "C9", month: "2026-12", days: 1 }, { id: "fresh" })).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    await ts.delete("fresh");
    expect(await ts.getById("fresh")).toBeNull();

    // Idempotent re-run: nothing re-uploaded.
    const again = await client.migrateToCloud();
    expect(again.migratedRecords).toBe(0);

    // Export cloud data and switch back to LOCAL importing nothing (cloud untouched).
    const backup = await client.exportData("CLOUD");
    expect(backup.recordCount).toBe(16);
    await client.switchToLocal({ importFromCloud: "MISSING_ONLY" });
    expect(client.getStorageMode()).toBe("LOCAL");
  });

  it("denies migration for a signed-in user without entitlement; LOCAL stays active", async () => {
    const { client } = makeClient("planner");
    await client.collection<TS>("timesheets").create({ clientId: "C", month: "2026-11", days: 1 });
    await client.auth.signUpWithEmail(email(), "secret123");
    const res = await client.migrateToCloud();
    expect(res).toMatchObject({ status: "FAILED", errorCode: "APP_ACCESS_DENIED", modeCommitted: false });
    expect(client.getStorageMode()).toBe("LOCAL");
    await expect(client.setStorageMode("CLOUD", { acknowledgeUnmigratedLocalData: true })).rejects.toMatchObject({ code: "APP_ACCESS_DENIED" });
  });

  it("enforces per-user and per-app isolation through the adapter", async () => {
    const alice = makeClient("planner").client;
    const aliceUser = await alice.auth.signUpWithEmail(email(), "secret123");
    await grant("planner", aliceUser.uid);
    await alice.setStorageMode("CLOUD");
    await alice.collection<TS>("timesheets").create({ clientId: "A", month: "2026-11", days: 1 }, { id: "a1" });

    // Bob is authorized for auditor only.
    const bob = makeClient("auditor").client;
    const bobUser = await bob.auth.signUpWithEmail(email(), "secret123");
    await grant("auditor", bobUser.uid);
    await bob.setStorageMode("CLOUD");
    const bobCloud = (await bob.ensureCloud()).adapter;

    // Bob tries to read alice's planner record through a forged scope → refused client-side (namespace)…
    await expect(bobCloud.get({ appId: "planner", ownerId: aliceUser.uid }, "timesheets", "a1")).rejects.toMatchObject({ code: "APP_ACCESS_DENIED" });
    // …and server-side for his own uid in a foreign app (bypassing the SDK namespace check).
    const { FirestoreAdapter } = await import("../../src/adapters/FirestoreAdapter.js");
    const { NamespaceManager } = await import("../../src/core/NamespaceManager.js");
    const fs = await import("firebase/firestore");
    const forged = new FirestoreAdapter({ sdk: fs, db: (bobCloud as unknown as { db: never }).db, namespace: new NamespaceManager("planner") });
    await expect(forged.get({ appId: "planner", ownerId: aliceUser.uid }, "timesheets", "a1")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(forged.list({ appId: "planner", ownerId: bobUser.uid }, "timesheets", { limit: 5 })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("detects concurrent modification (revision conflict) and migration conflicts", async () => {
    const storage = new MemoryStorage();
    const { client } = makeClient("open-app", storage);
    const ts = client.collection<TS>("timesheets");
    await ts.create({ clientId: "L", month: "2026-11", days: 1 }, { id: "x" });
    await client.auth.signUpWithEmail(email(), "secret123");
    await client.migrateToCloud({ commitMode: false });

    // Cloud copy moves ahead (another device), local copy diverges.
    const cloud = (await client.ensureCloud()).adapter;
    const scope = { appId: "open-app", ownerId: client.auth.current()!.uid };
    const current = (await cloud.get(scope, "timesheets", "x"))!;
    await cloud.put(scope, { entity: { ...current, revision: 2, updatedAt: new Date().toISOString(), data: { clientId: "CLOUD", month: "2026-11", days: 9 } }, expectedRevision: 1 });
    await expect(
      cloud.put(scope, { entity: { ...current, revision: 2, data: { clientId: "STALE", month: "2026-11", days: 0 } }, expectedRevision: 1 }),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });

    await ts.update("x", { days: 5 });
    const res = await client.migrateToCloud();
    expect(res).toMatchObject({ success: false, modeCommitted: false });
    expect(res.conflicts).toEqual([expect.objectContaining({ id: "x", cloudRevision: 2 })]);
    expect((await cloud.get(scope, "timesheets", "x"))?.data).toMatchObject({ clientId: "CLOUD" });

    const resolved = await client.migrateToCloud({ resolutions: { "timesheets/x": "KEEP_LOCAL" } });
    expect(resolved).toMatchObject({ success: true, modeCommitted: true });
    expect(await cloud.get(scope, "timesheets", "x")).toMatchObject({ revision: 3, data: { clientId: "L", days: 5 } });
  });

  it("the named 'commonbase' database (default config) is protected by the same rules", async () => {
    const { client } = makeClient("planner", new MemoryStorage(), "commonbase");
    const user = await client.auth.signUpWithEmail(email(), "secret123");
    // The registry lives per database: planner is not registered in 'commonbase' here → denied.
    await expect(client.setStorageMode("CLOUD")).rejects.toMatchObject({ code: "APP_ACCESS_DENIED" });
    const { FirestoreAdapter } = await import("../../src/adapters/FirestoreAdapter.js");
    const { NamespaceManager } = await import("../../src/core/NamespaceManager.js");
    const fs = await import("firebase/firestore");
    const raw = (await client.ensureCloud()).adapter as unknown as { db: never };
    const direct = new FirestoreAdapter({ sdk: fs, db: raw.db, namespace: new NamespaceManager("planner") });
    const now = new Date().toISOString();
    await expect(
      direct.put({ appId: "planner", ownerId: user.uid }, {
        entity: { id: "x", appId: "planner", ownerId: user.uid, collection: "timesheets", schemaVersion: 1, revision: 1, createdAt: now, updatedAt: now, data: {} },
        expectedRevision: null,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });
});
