import { CommonBaseError } from "./ErrorHandler.js";
import { assertCollectionName, formatValidationIssues, type Validator } from "../utils/validation.js";

/** Upgrades a payload from version `n` to `n + 1`. */
export type SchemaUpgrader = (data: Record<string, unknown>) => Record<string, unknown>;

export interface CollectionSchema<T = unknown> {
  /** Current schema version written by this application release (>= 1). */
  version: number;
  /** Validator for the CURRENT version (e.g. a Zod object schema). */
  schema?: Validator<T>;
  /**
   * Upgraders keyed by the version they upgrade FROM. To read v1 data with a
   * v3 schema provide `{ 1: v1ToV2, 2: v2ToV3 }`.
   */
  upgrades?: Record<number, SchemaUpgrader>;
}

export type SchemaMap = Record<string, CollectionSchema<any>>;

/**
 * Registers business-object schemas per collection, validates payloads before
 * persistence and upgrades older stored payloads on read.
 */
export class SchemaRegistry {
  private readonly entries = new Map<string, CollectionSchema<unknown>>();

  constructor(
    private readonly defaultVersion = 1,
    schemas: SchemaMap = {},
    /** When true, writes to collections without a registered schema are rejected. */
    private readonly strict = false,
  ) {
    if (!Number.isInteger(defaultVersion) || defaultVersion < 1) {
      throw new CommonBaseError("CONFIG_INVALID", { message: "schemaVersion must be an integer >= 1" });
    }
    for (const [name, def] of Object.entries(schemas)) this.register(name, def);
  }

  register<T>(collection: string, def: CollectionSchema<T>): void {
    assertCollectionName(collection);
    if (!Number.isInteger(def.version) || def.version < 1) {
      throw new CommonBaseError("CONFIG_INVALID", { message: `Schema version for "${collection}" must be an integer >= 1` });
    }
    // Upgraders are only required if older data exists; missing ones are reported at read time.
    this.entries.set(collection, def as CollectionSchema<unknown>);
  }

  has(collection: string): boolean {
    return this.entries.has(collection);
  }

  collections(): string[] {
    return [...this.entries.keys()];
  }

  versionOf(collection: string): number {
    return this.entries.get(collection)?.version ?? this.defaultVersion;
  }

  /** Validates a full (post-merge) payload for the current version. Returns the parsed payload. */
  validate<T>(collection: string, data: unknown): T {
    const def = this.entries.get(collection);
    if (!def) {
      if (this.strict) {
        throw new CommonBaseError("SCHEMA_VALIDATION_FAILED", {
          message: `No schema registered for collection "${collection}" (strict mode)`,
          details: { collection },
        });
      }
      return data as T;
    }
    if (!def.schema) return data as T;
    const res = def.schema.safeParse(data);
    if (!res.success) {
      throw new CommonBaseError("SCHEMA_VALIDATION_FAILED", {
        message: `Validation failed for collection "${collection}"`,
        details: { collection, issues: formatValidationIssues(res.error) },
      });
    }
    return res.data as T;
  }

  /**
   * Upgrades a stored payload to the current version.
   * - older version: applies upgraders in order (throws if one is missing)
   * - same version: returns data unchanged
   * - newer version (written by a newer app release): returns data unchanged and
   *   `readOnly: true`; the repository refuses to update such records.
   */
  upgrade(collection: string, data: Record<string, unknown>, fromVersion: number): { data: Record<string, unknown>; version: number; upgraded: boolean; readOnly: boolean } {
    const target = this.versionOf(collection);
    if (fromVersion === target) return { data, version: target, upgraded: false, readOnly: false };
    if (fromVersion > target) return { data, version: fromVersion, upgraded: false, readOnly: true };
    const def = this.entries.get(collection);
    let cur = data;
    for (let v = fromVersion; v < target; v++) {
      const step = def?.upgrades?.[v];
      if (!step) {
        throw new CommonBaseError("UNSUPPORTED_SCHEMA_VERSION", {
          message: `No upgrader from schema v${v} to v${v + 1} for collection "${collection}"`,
          details: { collection, fromVersion, target },
        });
      }
      cur = step(cur);
    }
    return { data: cur, version: target, upgraded: true, readOnly: false };
  }
}
