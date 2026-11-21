# Technical Specification

## Stack and constraints

- TypeScript 5 in strict mode (`noUncheckedIndexedAccess`, `verbatimModuleSyntax`), compiled with `tsc` to tree-shakeable ESM
  (`"sideEffects": false`, one module per file, `"use client"` kept on the React modules).
- Runtime dependency: `zod` only. Peer dependencies (optional): `firebase` ≥ 10.12, `react` ≥ 18.2, `firebase-admin` ≥ 12 (server entry only).
- Entry points: `@n4a/commonbase` (core), `@n4a/commonbase/react`, `@n4a/commonbase/server` (Admin SDK, never in client bundles),
  `@n4a/commonbase/firebase/firestore.rules`, `…/firestore.indexes.json`.
- No backend process and no server filesystem. Firebase loads through dynamic `import()`, so a LOCAL-only app never downloads it.
  In the planner demo the first-load JS is 141 kB including React/Next, and the Firebase chunks load only when cloud is enabled.

## Public API

```ts
const cb = createCommonBase(config: CommonBaseConfig): CommonBaseClient

interface CommonBaseConfig {
  appId: string;                         // required, immutable
  defaultMode?: "LOCAL" | "CLOUD";       // only LOCAL is applied implicitly
  schemaVersion?: number; schemas?: SchemaMap; strictSchemas?: boolean;
  localProfileId?: string; storage?: KeyValueStorage | (() => KeyValueStorage | null);
  // cloud
  firebase?: FirebaseOptions; firebaseApp?: FirebaseApp; firestoreDatabaseId?: string /* "commonbase" */;
  offlinePersistence?: boolean; authPersistence?: "indexedDB" | "session" | "memory";
  emulators?: { firestore?: { host; port }; auth?: { url } };
  appsClaim?: string /* "cbApps" */; allowSelfEnrollment?: boolean; writeTimeoutMs?: number /* 20000 */;
  cloudServices?: CloudServicesFactory;  // custom backend / tests
  limits?: { defaultPageSize? /*50*/; maxPageSize? /*500*/; maxResults? /*2000*/ };
  migration?: { batchSize? /*20*/; cloudJournal? /*true*/; retries? /*4*/; retryBaseDelayMs? /*300*/ };
}

cb.collection<T>(name): CommonBaseRepository<T>
  create(data, { id? }) · getById(id) · getEntity(id) · update(id, patch) · delete(id)
  list({ limit, cursor, orderBy, filters }) → { items, nextCursor }
  query(filters, { orderBy, limit }) · getAll() · count(filters?)
  subscribe(options, listener, onError) → unsubscribe

cb.getStorageMode() · cb.setStorageMode(mode, { acknowledgeUnmigratedLocalData? })
cb.analyzeMigration(opts) → MigrationPlanSummary · cb.migrateToCloud(opts) → MigrationResult
cb.cancelMigration() · cb.getMigrationStatus() · cb.getLastMigrationResult() · cb.getMigrationBackup()
cb.analyzeCloudToLocal() · cb.switchToLocal({ importFromCloud })
cb.exportData("LOCAL" | "CLOUD") → BackupFile · cb.importLocalData(file, { strategy })
cb.auth.{signInWithEmail, signUpWithEmail, signInWithGoogle, sendPasswordReset, signOut, current}
cb.authorize({ force?, enroll? }) · cb.ensureCloud() · cb.getLocalUsage()
cb.init() · cb.subscribe(listener) · cb.getState() · cb.getInitialState() · cb.dispose()
```

`create(data)` uses `options.id`, then `data.id` (if it's a string), and otherwise generates a UUID-based ID.
`update` is a **shallow merge**: set a property to `undefined` to remove it. The ID can't be changed.

## Reactive state (`CommonBaseState`)

`ready`, `mode`, `localProfileId`, `transitionInProgress`, `auth {status, user}`, `authorization`,
`cloud {configured, loaded, connection: unknown|online|offline, pendingWrites}`,
`local {available, recordCount, appBytes, estimatedQuotaBytes}`, `migration`, `isMigrating`,
`lastMigration`, `lastError {code, message}`. It's consumed through `useSyncExternalStore`, with
`getInitialState()` as the server snapshot, so there are no hydration mismatches.

## Query capabilities

| Capability | LOCAL | CLOUD |
|---|---|---|
| Operators `== != < <= > >= in not-in array-contains array-contains-any` | ✔ evaluated in memory | ✔ native |
| Filters on business fields (dot paths) and `$id/$createdAt/$updatedAt/$revision/$schemaVersion` | ✔ | ✔ (`data.<field>` / metadata) |
| Several filters / one sort field | ✔ any combination | combinations of a filter and a different sort field need a **composite index** |
| Default order (`$id`), no filters | O(page): walks the sorted index | native |
| Filtered or sorted query | **O(collection)**: scans the collection's records (this app/profile only) | native, index-backed |
| `count()` | O(1) via the index (O(n) with filters) | `getCountFromServer` (1 read per 1000 entries) |
| Pagination | stateless cursor (last sort value + id) | same cursor → `startAfter(value, id)` |
| Realtime `subscribe` | same tab plus other tabs (`storage` event) | `onSnapshot`, with `hasPendingWrites`/`fromCache` |
| Bounded results | `getAll`/`query` throw `RESULT_LIMIT_EXCEEDED` above `maxResults` | same |
| Type comparison | values of different types never match a range filter | same (Firestore semantics) |

Max 10 filters per query, and `in`/`not-in`/`array-contains-any` take ≤ 30 values (a Firestore limit, applied in both modes).
A missing field never matches, including `!=`, which matches Firestore.

## Error model

`CommonBaseError { code, message (dev), userMessage (UI-safe), details, retryable, cause }`.

Codes: `STORAGE_UNAVAILABLE, LOCAL_QUOTA_EXCEEDED, FIREBASE_UNAVAILABLE, AUTH_REQUIRED, APP_ACCESS_DENIED,
SCHEMA_VALIDATION_FAILED, MIGRATION_CONFLICT, MIGRATION_INTERRUPTED, MIGRATION_VERIFICATION_FAILED,
MIGRATION_REQUIRED, NETWORK_ERROR, PERMISSION_DENIED, NOT_FOUND, ALREADY_EXISTS, REVISION_CONFLICT,
INVALID_ARGUMENT, CONFIG_INVALID, RESULT_LIMIT_EXCEEDED, UNSUPPORTED_SCHEMA_VERSION, CANCELLED, UNKNOWN`.

`normalizeError()` maps DOM quota exceptions, Firestore codes (`permission-denied`, `unavailable`, …),
Auth codes (`auth/*`, with friendly messages for sign-in errors) and `AbortError`. When a Firestore write
fails with `permission-denied`, the adapter re-reads the document from the server to tell
`ALREADY_EXISTS` / `REVISION_CONFLICT` / `NOT_FOUND` apart from real authorization failures.

## Offline and acknowledgement semantics

- The default Firestore cache is **memory**. `offlinePersistence: true` enables the IndexedDB persistent
  cache with multi-tab support.
- Writes resolve **only on server acknowledgement**. If none arrives within `writeTimeoutMs`, the call fails with
  `NETWORK_ERROR { pending: true }`. The SDK may still deliver the write later, so the UI must show "pending",
  never "saved". `state.cloud.pendingWrites` counts writes in flight. Subscriptions expose
  `hasPendingWrites` and `fromCache`.
- CLOUD mode **never** falls back to LocalStorage on failure.
- Connection state comes from operation outcomes plus browser `online`/`offline` events.

## Read and write cost (Firestore)

| Operation | Reads | Writes |
|---|---|---|
| `create` | 0 (+1 only to explain a rejection) | 1 (+1 manifest write per collection per session) |
| `update` | 1 | 1 |
| `getById` / `delete` | 1 / 0 | 0 / 1 |
| `list(limit n)` | n + 1 | 0 |
| `count` | ⌈n/1000⌉ | 0 |
| authorization (cached per session) | 1–2 | 0 |
| migration of N records | ≈ 2N (analysis + verification) | N + 1 job document |

No listeners are opened unless `subscribe`/`useCollection` is used, and they are bounded by `limit`.

## Testing

| Suite | Command | Scope |
|---|---|---|
| Unit (Vitest, Node) | `npm test` | serialization, namespace, schemas, errors/retry, LocalStorage adapter (CRUD, isolation, pagination, quota, rollback, SSR), client (repositories, modes, no-fallback, export/import), migration (21 scenarios against an in-memory cloud that enforces the same preconditions as the rules), React SSR |
| Security rules (emulator) | `npm run test:emulator` | 27 allow/deny cases: auth, ownership, cross-app, claims, suspension, disabled/unregistered apps, spoofed metadata, envelope shape, revisions, registry/membership protection, self-enrollment, collection groups, batch limits |
| Integration (emulator) | `npm run test:emulator` | real Firebase SDK + Auth emulator: self-enrollment, migration with verification, CRUD/query/pagination, idempotency, export, unauthorized users, cross-app isolation via forged adapters, revision and migration conflicts, named `commonbase` database |

The emulator suites need Java 11+ and use the `demo-commonbase` project, so no real project or data is ever touched.
