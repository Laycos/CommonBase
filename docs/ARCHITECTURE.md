# Architecture

N4A CommonBase is a client-side SDK. It provides one data-access interface on top of two
persistence backends, and needs no application server:

```
┌──────────────────────────── N4A application (Next.js / PWA, any Vercel domain) ───────────────────────────┐
│                                                                                                            │
│   UI ── <CommonBaseProvider> ── useCommonBase() / useCollection() ── <StorageModeToggle> <MigrationProgress>│
│                                   │                                                                        │
│                         CommonBaseClient  (state store, repositories, mode transitions)                    │
│          ┌─────────────┬──────────┼──────────────┬─────────────────┬───────────────────┐                   │
│   NamespaceManager  SchemaRegistry  StorageModeManager  MigrationManager       ErrorHandler                │
│          │                                   │   ├─ ConflictResolver                                       │
│          │                                   │   ├─ MigrationVerifier                                      │
│          │                                   │   └─ MigrationJournal                                       │
│   ┌──────┴──────── StorageAdapter port ──────┴───────┐                                                     │
│   LocalStorageAdapter                    FirestoreAdapter  ◄── loaded lazily (dynamic import)              │
│        │                                      │   AuthenticationManager · AppAuthorization                 │
└────────┼──────────────────────────────────────┼────────────────────────────────────────────────────────────┘
         ▼                                      ▼
   window.localStorage              Firebase Auth + Cloud Firestore, database "(default)"
   commonbase:v1:{app}:{profile}:…  applications/{appId}/users/{uid}/records/{collection}/items/{id}
                                     enforced by firebase/firestore.rules (deny by default)
```

## Components

| Component | File | Responsibility |
|---|---|---|
| `CommonBaseClient` | `src/core/CommonBaseClient.ts` | Application-facing SDK: `collection<T>()`, modes, migration, export/import, reactive state (`subscribe`/`getState`). Works out which adapter to use on every call. |
| `StorageAdapter` | `src/core/StorageAdapter.ts`, `src/types/storage.ts` | The port every backend implements (`get/getMany/put/writeBatch/delete/list/count/subscribe`). Also holds shared helpers (cursors, filter evaluation, ordering) so both adapters behave the same way. |
| `LocalStorageAdapter` | `src/adapters/LocalStorageAdapter.ts` | One key per record and a sorted ID index per collection. SSR-safe; quota errors are normalized. An injectable `KeyValueStorage` allows other backends later (IndexedDB, React Native). |
| `FirestoreAdapter` | `src/adapters/FirestoreAdapter.ts` | Firestore persistence. Writes are conditional (rules check the revision). It waits for server acknowledgement with a timeout, tracks pending writes and uses cursor pagination. |
| `StorageModeManager` | `src/core/StorageModeManager.ts` | Stores the committed mode and local profile. Runs one transition at a time, and the mode only changes on `commit()`. |
| `MigrationManager` | `src/migration/MigrationManager.ts` | LOCAL→CLOUD engine: plan → backup → batches → verification. See [MIGRATION.md](MIGRATION.md). |
| `MigrationJournal` | `src/migration/MigrationJournal.ts` | Checkpoints, resume and recovery after a refresh, the last result and backups. Sanitized. |
| `MigrationVerifier` | `src/migration/MigrationVerifier.ts` | Reads data back from the server and compares content fingerprints. |
| `ConflictResolver` | `src/migration/ConflictResolver.ts` | Classifies each record (new / identical / conflict) and applies the policy. |
| `NamespaceManager` | `src/core/NamespaceManager.ts` | **The only** place that builds keys and paths. Validates appId, collection and ID. Rejects cross-app requests. |
| `SchemaRegistry` | `src/core/SchemaRegistry.ts` | Zod-compatible validation before persistence, and step-by-step schema upgrades on read. |
| `AuthenticationManager` | `src/auth/AuthenticationManager.ts` | Firebase Auth: email/password and Google. Sessions persist in IndexedDB, never in LocalStorage. |
| `AppAuthorization` | `src/auth/AppAuthorization.ts` | App Access Registry client: custom claim or membership check, plus optional self-enrollment. |
| `ErrorHandler` | `src/core/ErrorHandler.ts` | `CommonBaseError` (code, userMessage, details, retryable), normalization of DOM and Firebase errors, retry with backoff. |
| React | `src/react/*` | Provider, hooks, `StorageModeToggle`, `MigrationProgress`. All marked `"use client"`. |
| Server (optional) | `src/server/index.ts` | Admin SDK helpers for the registry and an enrollment route handler. **Never imported by client code.** |

## Key design decisions

1. **One repository API, adapter chosen per call.** A `CommonBaseRepository<T>` doesn't hold an adapter.
   Every operation calls `client.resolve()`, which returns the LOCAL adapter with `{appId, profileId}`
   or the Firestore adapter with `{appId, uid}`. If CLOUD is active but unavailable (signed out, offline,
   not authorized), the operation **fails**. It never redirects to LocalStorage.
2. **Validation and serialization happen once, above the adapters.** Adapters only store fully formed
   envelopes, so LOCAL and CLOUD produce byte-identical `data` payloads (see [DATA_MODEL.md](DATA_MODEL.md)).
3. **Optimistic concurrency without extra reads.** Every envelope carries `revision`. LOCAL checks it
   in the adapter. In CLOUD, the security rules require `revision == previous + 1`, so a stale write is
   rejected by the server, and the adapter then explains it as `REVISION_CONFLICT` / `ALREADY_EXISTS`.
4. **Security lives in the rules, not in the SDK.** The SDK's namespace checks and authorization checks
   only drive the user experience. `firebase/firestore.rules` checks the uid, the entitlement and the
   shape of every document again on each request.
5. **Lazy cloud.** Firebase modules load through dynamic `import()` the first time cloud features are needed.
   An app that stays in LOCAL mode never downloads Firebase.
6. **Mode commits are explicit.** Ticking the checkbox starts a workflow. The active adapter switches only
   after authentication, authorization, explicit consent, migration and verification have all succeeded.

## Runtime and deployment model

- Browser-only state: LocalStorage (records, journal, settings), IndexedDB (Firebase Auth session and the optional Firestore cache).
- No server process or server filesystem is needed. It is compatible with static export and with
  Vercel serverless/edge deployments on independent domains.
- A shared Firebase project (`commonbase-41489`) with one Firestore database (`(default)`, eur3). The web config is
  public, and isolation comes from the rules (see [SECURITY.md](SECURITY.md)).
- Optional trusted components, run by operators only: `scripts/commonbase-admin.mjs` and an
  enrollment route built from `@n4a/commonbase/server`.

## Extensibility

- **New local backends** (IndexedDB, React Native AsyncStorage/MMKV): implement `StorageAdapter`,
  or inject a `KeyValueStorage` into the LocalStorage adapter. The public SDK doesn't change.
- **New cloud backends or gateways**: pass `cloudServices` (a `CloudServicesFactory`) in the config.
  The unit tests use this to run the whole client against an in-memory cloud.
