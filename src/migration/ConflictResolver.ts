import type { CommonBaseEntity } from "../types/entity.js";
import type { ConflictPolicy, ConflictResolution, MigrationConflict } from "../types/migration.js";
import { fingerprint } from "../utils/serialization.js";

/**
 * Content identity used for idempotency and verification: business payload +
 * schema version. Ignores revision/timestamps/owner/migrationId so a record
 * already migrated (or overwritten with KEEP_LOCAL) is recognised as identical.
 */
export function contentFingerprint(e: Pick<CommonBaseEntity, "collection" | "id" | "data" | "schemaVersion">): string {
  return fingerprint({ c: e.collection, i: e.id, d: e.data, v: e.schemaVersion });
}

export type Classification =
  | { kind: "NEW" }
  | { kind: "IDENTICAL"; cloud: CommonBaseEntity }
  | { kind: "CONFLICT"; cloud: CommonBaseEntity; conflict: MigrationConflict };

export function classify(local: CommonBaseEntity, cloud: CommonBaseEntity | undefined): Classification {
  if (!cloud) return { kind: "NEW" };
  if (contentFingerprint(local) === contentFingerprint(cloud)) return { kind: "IDENTICAL", cloud };
  let kind: MigrationConflict["kind"] = "DIVERGED";
  if (cloud.revision > local.revision && cloud.updatedAt >= local.updatedAt) kind = "CLOUD_NEWER";
  else if (local.revision > cloud.revision && local.updatedAt >= cloud.updatedAt) kind = "LOCAL_NEWER";
  return {
    kind: "CONFLICT",
    cloud,
    conflict: {
      collection: local.collection,
      id: local.id,
      localRevision: local.revision,
      cloudRevision: cloud.revision,
      localUpdatedAt: local.updatedAt,
      cloudUpdatedAt: cloud.updatedAt,
      kind,
    },
  };
}

export type ConflictDecision = "OVERWRITE_CLOUD" | "KEEP_CLOUD" | "SKIP" | "MANUAL";

/**
 * Applies an explicit per-record resolution first, then the global policy.
 * Destructive overwrite only happens for KEEP_LOCAL, which the user must have
 * chosen explicitly (policy or per-record resolution).
 */
export function decide(policy: ConflictPolicy, resolution?: ConflictResolution): ConflictDecision {
  const r = resolution ?? (policy === "MANUAL_REVIEW" ? undefined : policy);
  switch (r) {
    case "KEEP_LOCAL":
      return "OVERWRITE_CLOUD";
    case "KEEP_CLOUD":
      return "KEEP_CLOUD";
    case "SKIP":
      return "SKIP";
    default:
      return "MANUAL";
  }
}

export const conflictKey = (collection: string, id: string) => `${collection}/${id}`;
