/**
 * Standard metadata envelope persisted for every business object, identical in
 * LocalStorage and Firestore (Firestore additionally stores `serverUpdatedAt`,
 * a trusted server timestamp set by security rules).
 */
export interface CommonBaseEntity<T = Record<string, unknown>> {
  /** Stable object ID (unique within appId/owner/collection). */
  id: string;
  /** Immutable application identifier (namespace). */
  appId: string;
  /** LOCAL: localProfileId. CLOUD: Firebase Auth uid (enforced by rules). */
  ownerId: string;
  /** Logical collection name, e.g. "timesheets". */
  collection: string;
  /** Business-schema version the `data` payload conforms to. */
  schemaVersion: number;
  /** Monotonic revision, starts at 1, +1 on every update (rules-enforced in cloud). */
  revision: number;
  /** ISO-8601 UTC timestamp. */
  createdAt: string;
  /** ISO-8601 UTC timestamp. */
  updatedAt: string;
  /** Set when the entity was written by a LOCAL→CLOUD migration. */
  migrationId?: string;
  /** Business payload in CommonBase serialized form (see utils/serialization). */
  data: T;
}

/** Business object as returned to applications: the payload plus its ID. */
export type Stored<T> = T & { id: string };

/** Metadata fields applications may sort/filter by using the `$` prefix. */
export type MetaField = "$id" | "$createdAt" | "$updatedAt" | "$revision" | "$schemaVersion";

/** Keys reserved by the framework — never accepted from business data as metadata. */
export const RESERVED_METADATA_KEYS = [
  "appId",
  "ownerId",
  "collection",
  "schemaVersion",
  "revision",
  "createdAt",
  "updatedAt",
  "migrationId",
  "serverUpdatedAt",
] as const;
