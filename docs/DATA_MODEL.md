# Data Model

## Entity envelope

Every business object is stored inside the same envelope in both backends:

```ts
interface CommonBaseEntity<T> {
  id: string;            // stable object id   ^[A-Za-z0-9_-]{1,128}$
  appId: string;         // namespace          ^[a-z][a-z0-9-]{1,47}$
  ownerId: string;       // LOCAL: localProfileId · CLOUD: Firebase uid (rules-enforced)
  collection: string;    // logical collection ^[A-Za-z][A-Za-z0-9_-]{0,63}$
  schemaVersion: number; // integer ≥ 1
  revision: number;      // integer ≥ 1, +1 per update (rules-enforced in CLOUD)
  createdAt: string;     // ISO-8601 UTC, immutable
  updatedAt: string;     // ISO-8601 UTC (client clock)
  migrationId?: string;  // set by LOCAL→CLOUD migration, cleared on the next update
  data: T;               // serialized business payload
}
// Firestore only: serverUpdatedAt: Timestamp == request.time (trusted server clock)
```

Applications receive `Stored<T> = T & { id }`. `repo.getEntity(id)` returns the full envelope.
The trusted metadata (`appId`, `ownerId`, `collection`, `revision`, timestamps) is **always set by the
framework**. If business data contains fields with those names, they stay inside `data` and never
override the envelope (`tests/unit/client.test.ts` → "user-supplied metadata cannot override…").

## Storage locations

| | Location |
|---|---|
| LocalStorage record | `commonbase:v1:{appId}:{localProfileId}:{collection}:{objectId}` |
| LocalStorage collection index | `commonbase:v1:{appId}:{localProfileId}:__index__:{collection}` (sorted id array) |
| LocalStorage framework metadata | `…:{localProfileId}:__meta__:collections`, `…:__journal__:migration:current`, `…:__journal__:migration:last`, `…:__backup__:{migrationId}` |
| LocalStorage app settings | `commonbase:v1:{appId}:__settings__` → `{ profileId, mode, modeCommittedAt, cloudUid }` |
| Firestore record | `applications/{appId}/users/{uid}/records/{collection}/items/{objectId}` |
| Firestore collection manifest | `applications/{appId}/users/{uid}` → `{ collections: string[], updatedAt }` |
| Firestore migration job | `applications/{appId}/users/{uid}/migrations/{migrationId}` (sanitized counts) |
| App Access Registry | `applications/{appId}`, `applications/{appId}/members/{uid}` |

Collection names starting with `__` are reserved, and `:`/`/` are not allowed in any segment, so keys
can't be injected. All keys and paths come from `NamespaceManager`. Application code never builds them.

The local profile ID (`local-<random>`) is created once per browser and app. It lets a user keep
separate local datasets and stops two apps on one origin from colliding.

## Serialization rules (identical for LocalStorage and Firestore)

| Input | Stored as |
|---|---|
| `string`, `boolean`, `null`, finite `number` | unchanged (`-0` → `0`) |
| `Date` | ISO-8601 UTC string. Comes back as a **string**: coerce it in your schema (`z.coerce.date()`) |
| plain object | keys sorted; `undefined` properties **omitted** |
| array | elements encoded; `undefined` elements **rejected** |
| array inside array | `{ "$cb": "array", "v": [...] }` (Firestore forbids nested arrays); decoded back transparently |
| `NaN`, `±Infinity`, `bigint`, `symbol`, `function`, `Map`, `Set`, class instances, invalid dates | **rejected** (`SCHEMA_VALIDATION_FAILED`, with path) |
| key `"$cb"` or keys matching `__.*__` | **rejected** (reserved) |
| nesting deeper than 16 levels | **rejected** (Firestore's limit is 20, including the envelope) |

Filter values go through the same encoder, so `{ field: "date", op: ">=", value: new Date(...) }`
compares ISO strings consistently in both backends.

Size limits: a Firestore document is limited to 1 MiB. LocalStorage typically allows ~5 MiB per origin
in total (UTF-16, so 2 bytes per character). Keep records small and put binary data in Cloud Storage
(see the roadmap).

## Schema registration and evolution

```ts
createCommonBase({
  appId: "planner",
  schemaVersion: 1,                 // default for collections without a registered schema
  strictSchemas: false,             // true → reject writes to unregistered collections
  schemas: {
    timesheets: {
      version: 3,
      schema: TimesheetV3,          // any { safeParse } validator — Zod works directly
      upgrades: {
        1: (d) => ({ ...d, days: Number(d.days) }),          // v1 → v2
        2: (d) => ({ ...d, status: d.status ?? "draft" }),   // v2 → v3
      },
    },
  },
});
```

- **Writes** (`create`/`update`/import/migration) validate the full payload against the *current*
  schema before anything is stored.
- **Reads** upgrade older payloads lazily, step by step. Upgraded data is written back only on the next
  `update()`, so reading never writes.
- If an upgrader is missing, the read fails with `UNSUPPORTED_SCHEMA_VERSION`.
- **Records written by a newer release** (higher `schemaVersion`) are returned unchanged and are
  **read-only**: `update()` refuses them, so they are never downgraded silently.
- Migration upgrades and validates every record before uploading. Invalid records are reported and
  left out.

## Revision semantics

| Operation | Precondition | Result |
|---|---|---|
| `create` | the record must not exist | `revision = 1` |
| `update` | the stored revision equals the one read | `revision + 1` |
| migration (new) | must not exist in the cloud | local revision kept |
| migration (`KEEP_LOCAL` over an existing record) | cloud revision as analyzed | `cloudRevision + 1`, cloud `createdAt` kept |
| cloud→local import (`MISSING_AND_NEWER`) | local revision as analyzed | cloud envelope copied, `ownerId` → local profile |

## Firestore indexes

Single-field indexes are automatic, so these work out of the box: equality and range filters on one
field, default ordering by `$id`, and ordering by one field. Combining a filter on one field with
ordering on another needs a **composite index** on collection group `items`. Indexes apply across apps,
which is harmless but means field paths are shared: prefer app-specific field names for heavy query
patterns. `firebase/firestore.indexes.json` contains the planner example. Add your app's entries
through the central CommonBase repository.
