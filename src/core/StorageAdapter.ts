/**
 * The StorageAdapter port and helpers shared by every adapter implementation
 * (cursor encoding, in-memory filter evaluation and sort comparison) so that
 * LOCAL and CLOUD behave identically wherever both can.
 */
import { CommonBaseError } from "./ErrorHandler.js";
import type { CommonBaseEntity } from "../types/entity.js";
import type { FilterOp, ListOptions, QueryFilter, SortSpec } from "../types/storage.js";
import { readPath, serializeValue } from "../utils/serialization.js";

export type {
  StorageAdapter,
  Scope,
  WriteOp,
  ReadOptions,
  ListOptions,
  Page,
  QueryFilter,
  SortSpec,
  FilterOp,
  StorageMode,
  SubscriptionEvent,
  Unsubscribe,
  AdapterCapabilities,
} from "../types/storage.js";

export const META_FIELDS: Record<string, keyof CommonBaseEntity> = {
  $id: "id",
  $createdAt: "createdAt",
  $updatedAt: "updatedAt",
  $revision: "revision",
  $schemaVersion: "schemaVersion",
};

const SUPPORTED_OPS: ReadonlySet<FilterOp> = new Set(["==", "!=", "<", "<=", ">", ">=", "in", "not-in", "array-contains", "array-contains-any"]);
const FIELD_PATTERN = /^(\$[A-Za-z]+|[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*)$/;

export function validateField(field: string): void {
  if (!FIELD_PATTERN.test(field) || (field.startsWith("$") && !(field in META_FIELDS))) {
    throw new CommonBaseError("INVALID_ARGUMENT", { message: `Unsupported field "${field}"`, details: { field } });
  }
}

/** Validates and serializes filter values (Dates → ISO strings, same as stored data). */
export function normalizeFilters(filters: readonly QueryFilter[] = []): QueryFilter[] {
  if (filters.length > 10) throw new CommonBaseError("INVALID_ARGUMENT", { message: "At most 10 filters are supported" });
  return filters.map((f) => {
    validateField(f.field);
    if (!SUPPORTED_OPS.has(f.op)) throw new CommonBaseError("INVALID_ARGUMENT", { message: `Unsupported operator "${f.op}"` });
    const value = serializeValue(f.value);
    if ((f.op === "in" || f.op === "not-in" || f.op === "array-contains-any") && (!Array.isArray(value) || value.length === 0 || value.length > 30)) {
      throw new CommonBaseError("INVALID_ARGUMENT", { message: `Operator "${f.op}" requires a non-empty array of at most 30 values` });
    }
    return { field: f.field, op: f.op, value };
  });
}

export function fieldValue(entity: CommonBaseEntity, field: string): unknown {
  const meta = META_FIELDS[field];
  if (meta) return entity[meta];
  return readPath(entity.data, field);
}

/** Total order compatible with Firestore for primitive types: null < boolean < number < string < other. */
export function compareValues(a: unknown, b: unknown): number {
  const rank = (v: unknown) => (v === undefined ? -1 : v === null ? 0 : typeof v === "boolean" ? 1 : typeof v === "number" ? 2 : typeof v === "string" ? 3 : 4);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 4) {
    const sa = JSON.stringify(a);
    const sb = JSON.stringify(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  if (a === b) return 0;
  return (a as number | string | boolean) < (b as number | string | boolean) ? -1 : 1;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** In-memory evaluation with Firestore-like semantics (missing fields never match, except via `!=`/`not-in` which also exclude them). */
export function matchesFilters(entity: CommonBaseEntity, filters: readonly QueryFilter[]): boolean {
  return filters.every((f) => {
    const v = fieldValue(entity, f.field);
    if (v === undefined) return false;
    const target = f.value;
    switch (f.op) {
      case "==":
        return deepEqual(v, target);
      case "!=":
        return v !== null && !deepEqual(v, target);
      case "<":
        return typeof v === typeof target && compareValues(v, target) < 0;
      case "<=":
        return typeof v === typeof target && compareValues(v, target) <= 0;
      case ">":
        return typeof v === typeof target && compareValues(v, target) > 0;
      case ">=":
        return typeof v === typeof target && compareValues(v, target) >= 0;
      case "in":
        return (target as unknown[]).some((t) => deepEqual(v, t));
      case "not-in":
        return v !== null && !(target as unknown[]).some((t) => deepEqual(v, t));
      case "array-contains":
        return Array.isArray(v) && v.some((x) => deepEqual(x, target));
      case "array-contains-any":
        return Array.isArray(v) && v.some((x) => (target as unknown[]).some((t) => deepEqual(x, t)));
      default:
        return false;
    }
  });
}

export function normalizeSort(sort?: SortSpec): Required<SortSpec> {
  const s = sort ?? { field: "$id" };
  validateField(s.field);
  return { field: s.field, direction: s.direction ?? "asc" };
}

/** Comparator: sort field, then id as tie-breaker (stable pagination). */
export function entityComparator(sort: Required<SortSpec>) {
  const dir = sort.direction === "desc" ? -1 : 1;
  return (a: CommonBaseEntity, b: CommonBaseEntity): number => {
    const c = compareValues(fieldValue(a, sort.field), fieldValue(b, sort.field));
    if (c !== 0) return c * dir;
    return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) * dir;
  };
}

interface CursorPayload {
  v: unknown;
  id: string;
  f: string;
}

/** Opaque, stateless cursor: the last item's sort value + id. */
export function encodeCursor(entity: CommonBaseEntity, sort: Required<SortSpec>): string {
  const payload: CursorPayload = { v: fieldValue(entity, sort.field) ?? null, id: entity.id, f: `${sort.field}:${sort.direction}` };
  const json = JSON.stringify(payload);
  return typeof btoa === "function" ? btoa(unescape(encodeURIComponent(json))) : Buffer.from(json, "utf8").toString("base64");
}

export function decodeCursor(cursor: string, sort: Required<SortSpec>): { value: unknown; id: string } {
  try {
    const json = typeof atob === "function" ? decodeURIComponent(escape(atob(cursor))) : Buffer.from(cursor, "base64").toString("utf8");
    const p = JSON.parse(json) as CursorPayload;
    if (typeof p.id !== "string" || p.f !== `${sort.field}:${sort.direction}`) throw new Error("cursor/sort mismatch");
    return { value: p.v, id: p.id };
  } catch (cause) {
    throw new CommonBaseError("INVALID_ARGUMENT", { message: "Invalid or mismatched pagination cursor", cause });
  }
}

/** True when `entity` comes strictly after the cursor position for the given sort. */
export function isAfterCursor(entity: CommonBaseEntity, cursor: { value: unknown; id: string }, sort: Required<SortSpec>): boolean {
  const pseudo = { ...entity, id: cursor.id } as CommonBaseEntity;
  const cmpSort = entityComparator(sort);
  // Build a comparable pseudo entity holding the cursor value.
  const cursorEntity: CommonBaseEntity = sort.field.startsWith("$")
    ? ({ ...pseudo, [META_FIELDS[sort.field]!]: cursor.value } as CommonBaseEntity)
    : ({ ...pseudo, data: setPath({}, sort.field, cursor.value) } as CommonBaseEntity);
  return cmpSort(entity, cursorEntity) > 0;
}

function setPath(obj: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const parts = path.split(".");
  let cur = obj;
  parts.forEach((p, i) => {
    if (i === parts.length - 1) cur[p] = value;
    else cur = (cur[p] = {}) as Record<string, unknown>;
  });
  return obj;
}

export function clampLimit(limit: number | undefined, def: number, max: number): number {
  if (limit === undefined) return def;
  if (!Number.isInteger(limit) || limit < 1) throw new CommonBaseError("INVALID_ARGUMENT", { message: "limit must be a positive integer" });
  return Math.min(limit, max);
}

export type NormalizedListOptions = Required<Pick<ListOptions, "limit">> & ListOptions;
