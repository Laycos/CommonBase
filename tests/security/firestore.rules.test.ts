import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { assertFails, assertSucceeds, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  query,
  type Firestore,
} from "firebase/firestore";
import { setLogLevel } from "firebase/firestore";
import { createRulesEnv, seedRegistry } from "../helpers/emulator.js";

setLogLevel("silent");

let env: RulesTestEnvironment;

const NOW = "2026-11-21T10:00:00.000Z";
function entity(app: string, uid: string, coll: string, id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    appId: app,
    ownerId: uid,
    collection: coll,
    schemaVersion: 1,
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    serverUpdatedAt: serverTimestamp(),
    data: { clientId: "C1", days: 18 },
    ...extra,
  };
}
const path = (app: string, uid: string, coll: string, id: string) => `applications/${app}/users/${uid}/records/${coll}/items/${id}`;

const db = (uid: string | null, claims: Record<string, unknown> = {}): Firestore =>
  (uid ? env.authenticatedContext(uid, claims) : env.unauthenticatedContext()).firestore() as unknown as Firestore;

beforeAll(async () => {
  env = await createRulesEnv();
});
afterAll(async () => {
  await env?.cleanup();
});
beforeEach(async () => {
  await env.clearFirestore();
  await seedRegistry(env, [
    ["planner", "alice"],
    ["auditor", "bob"],
    ["planner", "carol", "suspended"],
    ["disabled-app", "alice"],
  ]);
});

describe("authentication & ownership", () => {
  it("denies unauthenticated access", async () => {
    await assertFails(setDoc(doc(db(null), path("planner", "alice", "timesheets", "t1")), entity("planner", "alice", "timesheets", "t1")));
    await assertFails(getDoc(doc(db(null), path("planner", "alice", "timesheets", "t1"))));
    await assertFails(getDoc(doc(db(null), "applications/planner")));
  });

  it("lets an authorized user CRUD their own records", async () => {
    const d = db("alice");
    const ref = doc(d, path("planner", "alice", "timesheets", "t1"));
    await assertSucceeds(setDoc(ref, entity("planner", "alice", "timesheets", "t1")));
    await assertSucceeds(getDoc(ref));
    await assertSucceeds(getDocs(collection(d, "applications/planner/users/alice/records/timesheets/items")));
    await assertSucceeds(setDoc(ref, entity("planner", "alice", "timesheets", "t1", { revision: 2, data: { days: 19 } })));
    await assertSucceeds(deleteDoc(ref));
  });

  it("denies access to another user's records (read, list, write, delete)", async () => {
    await assertSucceeds(setDoc(doc(db("alice"), path("planner", "alice", "timesheets", "t1")), entity("planner", "alice", "timesheets", "t1")));
    const mallory = db("mallory", { cbApps: ["planner"] });
    await assertFails(getDoc(doc(mallory, path("planner", "alice", "timesheets", "t1"))));
    await assertFails(getDocs(collection(mallory, "applications/planner/users/alice/records/timesheets/items")));
    await assertFails(deleteDoc(doc(mallory, path("planner", "alice", "timesheets", "t1"))));
    await assertFails(setDoc(doc(mallory, path("planner", "alice", "timesheets", "t2")), entity("planner", "alice", "timesheets", "t2")));
  });

  it("rejects spoofed ownerId even in the caller's own path", async () => {
    await assertFails(setDoc(doc(db("alice"), path("planner", "alice", "timesheets", "t1")), entity("planner", "alice", "timesheets", "t1", { ownerId: "bob" })));
  });
});

describe("application isolation (App Access Registry)", () => {
  it("denies cross-application access for a user with an account in another app", async () => {
    // bob is a member of auditor only
    await assertFails(setDoc(doc(db("bob"), path("planner", "bob", "timesheets", "t1")), entity("planner", "bob", "timesheets", "t1")));
    await assertFails(getDocs(collection(db("bob"), "applications/planner/users/bob/records/timesheets/items")));
    // alice is a member of planner only
    await assertFails(setDoc(doc(db("alice"), path("auditor", "alice", "audits", "a1")), entity("auditor", "alice", "audits", "a1")));
    await assertSucceeds(setDoc(doc(db("bob"), path("auditor", "bob", "audits", "a1")), entity("auditor", "bob", "audits", "a1")));
  });

  it("does not trust a client-provided appId in the document", async () => {
    // alice writes in her planner space but claims the record belongs to auditor
    await assertFails(setDoc(doc(db("alice"), path("planner", "alice", "timesheets", "t1")), entity("planner", "alice", "timesheets", "t1", { appId: "auditor" })));
  });

  it("grants access through the trusted cbApps custom claim, scoped to listed apps only", async () => {
    const dave = db("dave", { cbApps: ["planner"] });
    await assertSucceeds(setDoc(doc(dave, path("planner", "dave", "timesheets", "t1")), entity("planner", "dave", "timesheets", "t1")));
    await assertFails(setDoc(doc(dave, path("auditor", "dave", "audits", "a1")), entity("auditor", "dave", "audits", "a1")));
    const eve = db("eve", { cbApps: "planner" }); // malformed claim type
    await assertFails(setDoc(doc(eve, path("planner", "eve", "timesheets", "t1")), entity("planner", "eve", "timesheets", "t1")));
  });

  it("denies suspended members, unregistered apps and disabled apps", async () => {
    await assertFails(setDoc(doc(db("carol"), path("planner", "carol", "timesheets", "t1")), entity("planner", "carol", "timesheets", "t1")));
    await assertFails(setDoc(doc(db("alice", { cbApps: ["ghost-app"] }), path("ghost-app", "alice", "x", "1")), entity("ghost-app", "alice", "x", "1")));
    await assertFails(setDoc(doc(db("alice"), path("disabled-app", "alice", "x", "1")), entity("disabled-app", "alice", "x", "1")));
  });

  it("denies collection-group queries across apps/users", async () => {
    await assertFails(getDocs(query(collectionGroup(db("alice"), "items"))));
    await assertFails(getDocs(query(collectionGroup(db("alice", { cbApps: ["planner", "auditor"] }), "items"))));
  });

  it("protects the registry and memberships from client writes", async () => {
    const alice = db("alice");
    await assertSucceeds(getDoc(doc(alice, "applications/planner")));
    await assertFails(getDocs(collection(alice, "applications")));
    await assertFails(setDoc(doc(alice, "applications/planner"), { status: "active", selfEnrollment: true }));
    await assertFails(setDoc(doc(alice, "applications/new-app"), { status: "active" }));
    await assertSucceeds(getDoc(doc(alice, "applications/planner/members/alice")));
    await assertFails(getDoc(doc(alice, "applications/planner/members/carol")));
    await assertFails(getDocs(collection(alice, "applications/planner/members")));
    await assertFails(updateDoc(doc(db("carol"), "applications/planner/members/carol"), { status: "active" }));
    await assertFails(deleteDoc(doc(alice, "applications/planner/members/alice")));
  });

  it("allows self-enrollment only where the registry enables it, with a fixed shape", async () => {
    const member = (uid: string, extra: Record<string, unknown> = {}) => ({ uid, status: "active", role: "user", source: "self", enrolledAt: serverTimestamp(), ...extra });
    await assertFails(setDoc(doc(db("zoe"), "applications/planner/members/zoe"), member("zoe")));
    await assertFails(setDoc(doc(db("zoe"), "applications/disabled-app/members/zoe"), member("zoe")));
    await assertFails(setDoc(doc(db("zoe"), "applications/open-app/members/zoe"), member("zoe", { role: "admin" })));
    await assertFails(setDoc(doc(db("zoe"), "applications/open-app/members/yan"), member("yan")));
    await assertSucceeds(setDoc(doc(db("zoe"), "applications/open-app/members/zoe"), member("zoe")));
    await assertSucceeds(setDoc(doc(db("zoe"), path("open-app", "zoe", "notes", "n1")), entity("open-app", "zoe", "notes", "n1")));
  });
});

describe("entity envelope validation", () => {
  const ref = (id = "t1") => doc(db("alice"), path("planner", "alice", "timesheets", id));

  it.each([
    ["collection mismatch", { collection: "clients" }],
    ["id mismatch", { id: "other" }],
    ["extra metadata field", { isAdmin: true }],
    ["revision 0", { revision: 0 }],
    ["non-integer schemaVersion", { schemaVersion: 1.5 }],
    ["bad createdAt", { createdAt: "yesterday" }],
    ["client-chosen serverUpdatedAt", { serverUpdatedAt: new Date("2020-01-01") }],
    ["data not a map", { data: "oops" }],
    ["oversized migrationId", { migrationId: "x".repeat(65) }],
  ])("rejects %s", async (_name, patch) => {
    await assertFails(setDoc(ref(), entity("planner", "alice", "timesheets", "t1", patch)));
  });

  it("rejects missing required fields", async () => {
    const e = entity("planner", "alice", "timesheets", "t1") as Record<string, unknown>;
    delete e.revision;
    await assertFails(setDoc(ref(), e));
  });

  it("rejects invalid collection / object id path segments", async () => {
    await assertFails(setDoc(doc(db("alice"), path("planner", "alice", "1bad", "t1")), entity("planner", "alice", "1bad", "t1")));
  });

  it("enforces revision increments and immutable metadata on update", async () => {
    await assertSucceeds(setDoc(ref(), entity("planner", "alice", "timesheets", "t1")));
    await assertFails(setDoc(ref(), entity("planner", "alice", "timesheets", "t1", { revision: 1 }))); // no increment
    await assertFails(setDoc(ref(), entity("planner", "alice", "timesheets", "t1", { revision: 3 }))); // skip
    await assertFails(setDoc(ref(), entity("planner", "alice", "timesheets", "t1", { revision: 2, createdAt: "2020-01-01T00:00:00.000Z" })));
    await assertFails(updateDoc(ref(), { ownerId: "bob", revision: 2, serverUpdatedAt: serverTimestamp() }));
    await assertSucceeds(setDoc(ref(), entity("planner", "alice", "timesheets", "t1", { revision: 2 })));
  });

  it("supports bounded batched writes within rules access-call limits", async () => {
    const d = db("alice");
    const batch = writeBatch(d);
    for (let i = 0; i < 20; i++) batch.set(doc(d, path("planner", "alice", "timesheets", `b${i}`)), entity("planner", "alice", "timesheets", `b${i}`));
    await assertSucceeds(batch.commit());
  });
});

describe("auxiliary documents", () => {
  it("collection manifest: own, authorized, fixed shape", async () => {
    await assertSucceeds(setDoc(doc(db("alice"), "applications/planner/users/alice"), { collections: ["timesheets"], updatedAt: serverTimestamp() }));
    await assertFails(setDoc(doc(db("alice"), "applications/planner/users/alice"), { collections: ["timesheets"], updatedAt: serverTimestamp(), role: "admin" }));
    await assertFails(getDoc(doc(db("bob"), "applications/planner/users/alice")));
  });

  it("migration jobs: own, authorized, whitelisted fields", async () => {
    const job = { migrationId: "mig_1", appId: "planner", ownerId: "alice", status: "COMPLETED", totalRecords: 3, updatedAt: serverTimestamp() };
    await assertSucceeds(setDoc(doc(db("alice"), "applications/planner/users/alice/migrations/mig_1"), job));
    await assertFails(setDoc(doc(db("alice"), "applications/planner/users/alice/migrations/mig_2"), { ...job, migrationId: "mig_2", payload: { secret: 1 } }));
    await assertFails(setDoc(doc(db("bob"), "applications/planner/users/bob/migrations/mig_1"), { ...job, ownerId: "bob" }));
  });

  it("denies arbitrary documents elsewhere", async () => {
    await assertFails(setDoc(doc(db("alice"), "applications/planner/users/alice/records/timesheets"), { x: 1 }));
    await assertFails(setDoc(doc(db("alice"), "other/thing"), { x: 1 }));
    await assertFails(setDoc(doc(db("alice"), "applications/planner/users/alice/secrets/s1"), { x: 1 }));
  });
});
