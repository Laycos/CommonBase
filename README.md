# N4A CommonBase Framework

A reusable persistence SDK for N4A SaaS, Web and PWA applications. It gives every app **one data API** on top of two
storage modes:

- **LOCAL**: browser LocalStorage. This is the default and needs no account or network.
- **CLOUD**: Firebase Cloud Firestore in the shared **CommonBase** database, protected per user and per application.

Users switch from LOCAL to CLOUD with a checkbox. That starts a **controlled, verified and resumable migration** with
real progress in the UI. No application backend is needed, and it deploys on Vercel as-is.

<p align="center"><img src="docs/images/03-confirm.png" width="45%" alt="Migration confirmation"> <img src="docs/images/04-done.png" width="45%" alt="Migration completed"></p>

## Quick start

```ts
import { createCommonBase } from "@n4a/commonbase";

const commonBase = createCommonBase({
  appId: "planner",
  defaultMode: "LOCAL",
  firebase: firebaseConfig,          // public web config of the shared project (optional for LOCAL-only)
  schemaVersion: 1,
});

const timesheets = commonBase.collection<TimeSheet>("timesheets");
await timesheets.create({ clientId: "CLIENT001", month: "2026-11", days: 18 });
const records = await timesheets.getAll();
```

```tsx
// React / Next.js App Router
import { CommonBaseProvider, StorageModeToggle, useCommonBase } from "@n4a/commonbase/react";

<CommonBaseProvider config={config}>
  <StorageModeToggle />            {/* [ ] Enable CommonBase Cloud Storage */}
</CommonBaseProvider>

const { storageMode, setStorageMode, migrationStatus, isMigrating } = useCommonBase();
```

Application code never touches LocalStorage keys or Firestore paths, and the same repository calls work in both modes.

## Features

- **Unified repositories**: `create / getById / getAll / update / delete / query / count / list (cursor pagination) / subscribe`.
- **Namespacing**:
  - LocalStorage: `commonbase:v1:{appId}:{localProfileId}:{collection}:{id}`
  - Firestore: `applications/{appId}/users/{uid}/records/{collection}/items/{id}`
  - Both are built by a single resolver.
- **Security**: deny-by-default Firestore rules check the authenticated `uid`, an **App Access Registry** entitlement
  (custom claim or membership) and the shape of every document. Cross-app and cross-user access are denied, and a
  spoofed `appId`/`ownerId` is rejected.
- **Migration engine**:
  - Phases: `INITIALIZING → AUTHENTICATING → ANALYZING → VALIDATING → BACKUP → MIGRATING → VERIFYING → COMPLETED`.
  - Deterministic IDs and idempotent re-runs.
  - Conflict policies: `MANUAL_REVIEW` (default), `KEEP_CLOUD`, `KEEP_LOCAL`, `SKIP`.
  - Bounded, server-acknowledged batches; checkpoints, resume after refresh, server read-back verification.
  - The mode is committed only on full success.
- **Schemas**: Zod validation before persistence and step-by-step upgrades for older records.
- **No silent fallback**: in CLOUD mode, failures surface. Writes never quietly land in a separate local dataset.
- **SSR-safe and lazy**: no storage access during SSR or hydration. Firebase loads through dynamic `import()` only when cloud is used.
- **Backups**: validated, fingerprinted JSON export/import. Local data is never deleted automatically.

## Repository layout

```
src/
  core/        CommonBaseClient · StorageAdapter · StorageModeManager · NamespaceManager · SchemaRegistry · ErrorHandler · cloudServices
  adapters/    LocalStorageAdapter · FirestoreAdapter
  migration/   MigrationManager · MigrationJournal · MigrationVerifier · ConflictResolver
  auth/        AuthenticationManager · AppAuthorization · firebaseRuntime
  react/       CommonBaseProvider · useCommonBase (+ useRepository, useCollection) · StorageModeToggle · MigrationProgress
  server/      Admin SDK helpers + enrollment route handler (server-only entry point)
  types/       entity · storage · migration
  utils/       serialization · validation
firebase/      firestore.rules · firestore.indexes.json
scripts/       commonbase-admin.mjs (operator CLI)
examples/      planner-demo (Next.js 15 + Tailwind)
tests/         unit · integration (emulator) · security (emulator rules)
docs/          ARCHITECTURE · FUNCTIONAL_SPEC · TECHNICAL_SPEC · DATA_MODEL · SECURITY · MIGRATION ·
               INTEGRATION_GUIDE · FIREBASE_SETUP · VERCEL_DEPLOYMENT · ROADMAP
```

## Development

```bash
npm install
npm run typecheck
npm test                 # unit tests (Vitest)
npm run test:emulator    # security rules + integration tests on the Firebase Emulator Suite (Java 11+)
npm run build            # ESM + .d.ts into dist/
```

Run the demo (npm workspaces — one install at the root, the demo uses the local framework directly):
```bash
npm install                                   # installs everything and builds dist/ (prepare script)
cp examples/planner-demo/.env.example examples/planner-demo/.env.local
npm run demo                                  # rebuilds the framework, then starts the demo on http://localhost:3000
```
LOCAL mode works without any Firebase configuration. For CLOUD mode against emulators, see `examples/planner-demo/README.md`.

## Documentation

| | |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | Components, design decisions, extensibility |
| [Functional spec](docs/FUNCTIONAL_SPEC.md) | User, developer and operator stories with acceptance criteria |
| [Technical spec](docs/TECHNICAL_SPEC.md) | API, query capabilities LOCAL vs CLOUD, errors, offline semantics, costs, tests |
| [Data model](docs/DATA_MODEL.md) | Envelope, keys and paths, serialization rules, schema evolution, revisions |
| [Security](docs/SECURITY.md) | Threat model, entitlement model, rules guarantees, **limits of shared credentials**, LocalStorage caveats, privacy |
| [Migration](docs/MIGRATION.md) | Phases, progress weighting, conflicts, failure handling, cancellation (no rollback), CLOUD→LOCAL |
| [Integration guide](docs/INTEGRATION_GUIDE.md) | Step-by-step integration into a Next.js app |
| [Nouvelle app (FR)](docs/NOUVELLE_APP.md) | Mode opératoire : intégrer CommonBase dans une nouvelle app (install GitHub, env, Firebase, Vercel) |
| [Firebase setup](docs/FIREBASE_SETUP.md) | Shared project, rules deployment, registry administration, emulators |
| [Vercel deployment](docs/VERCEL_DEPLOYMENT.md) | Per-app deployment, optional enrollment route, headers |
| [Roadmap](docs/ROADMAP.md) | IndexedDB, App Check, sync, React Native… |

## Important limitations

- LocalStorage is **not encrypted** and is readable by any script on the same origin. Key prefixes isolate data
  logically, not securely. Use a separate origin per app when local isolation matters.
- LocalStorage quotas are small (~5 MiB per origin) and the browser may clear them. Filtered local queries scan the collection.
- One Firebase project shared by all apps gives strong per-user and per-app **data** isolation through the rules. It cannot
  stop a compromised frontend from acting for a user inside *another app that same user is entitled to*. For mutually untrusted
  apps, use separate projects or a trusted gateway (see SECURITY.md).
