import { CommonBaseError } from "../core/ErrorHandler.js";

/**
 * Deterministic serialization shared by LocalStorage and Firestore.
 *
 * Rules (documented in docs/DATA_MODEL.md):
 * - string, boolean, null, finite number → unchanged
 * - Date → ISO-8601 UTC string (invalid dates rejected). Dates do NOT round-trip
 *   back to Date objects; coerce in your schema (e.g. `z.coerce.date()`).
 * - plain object → keys sorted, `undefined` properties omitted
 * - array → elements encoded; `undefined` elements rejected; nested arrays are
 *   wrapped as `{ "$cb": "array", "v": [...] }` because Firestore forbids
 *   arrays directly inside arrays (decoded back transparently)
 * - NaN/±Infinity, bigint, symbol, function, Map, Set, class instances,
 *   typed arrays → rejected with SCHEMA_VALIDATION_FAILED
 * - the key "$cb" and Firestore-reserved keys matching `__.*__` are rejected
 * - nesting deeper than MAX_DEPTH is rejected (Firestore allows 20 levels)
 */
export const MAX_DEPTH = 16;
const TAG = "$cb";

export type SerializedValue = null | boolean | number | string | SerializedValue[] | { [k: string]: SerializedValue };

function fail(path: string, reason: string): never {
  throw new CommonBaseError("SCHEMA_VALIDATION_FAILED", {
    message: `Unsupported value at "${path || "<root>"}": ${reason}`,
    details: { path, reason },
  });
}

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function encodeInner(value: unknown, path: string, depth: number, inArray: boolean): SerializedValue {
  if (depth > MAX_DEPTH) fail(path, `nesting deeper than ${MAX_DEPTH}`);
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) fail(path, "non-finite number");
      return Object.is(value, -0) ? 0 : value;
    case "undefined":
      return fail(path, "undefined");
    case "bigint":
    case "symbol":
    case "function":
      return fail(path, typeof value);
  }
  const obj = value as object;
  if (obj instanceof Date) {
    if (Number.isNaN(obj.getTime())) fail(path, "invalid date");
    return obj.toISOString();
  }
  if (Array.isArray(obj)) {
    const out = obj.map((item, i) => {
      if (item === undefined) fail(`${path}[${i}]`, "undefined array element");
      return encodeInner(item, `${path}[${i}]`, depth + 1, true);
    });
    return inArray ? { [TAG]: "array", v: out } : out;
  }
  if (!isPlainObject(obj)) fail(path, `non-plain object (${obj.constructor?.name ?? "unknown"})`);
  const out: Record<string, SerializedValue> = {};
  for (const key of Object.keys(obj).sort()) {
    if (key === TAG) fail(path, `reserved key "${TAG}"`);
    if (/^__.*__$/.test(key)) fail(path, `reserved key pattern "${key}"`);
    if (key.length === 0 || key.length > 1500) fail(path, "invalid key length");
    const v = (obj as Record<string, unknown>)[key];
    if (v === undefined) continue;
    out[key] = encodeInner(v, path ? `${path}.${key}` : key, depth + 1, false);
  }
  return out;
}

/** Encodes a business object (must be a plain object) into its stored form. */
export function serializeData(data: unknown): Record<string, SerializedValue> {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    fail("", "business data must be a plain object");
  }
  return encodeInner(data, "", 0, false) as Record<string, SerializedValue>;
}

/** Encodes a filter value with the same rules as stored data (Dates → ISO strings). */
export function serializeValue(value: unknown): SerializedValue {
  return encodeInner(value, "filter", 0, false);
}

function decodeInner(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeInner);
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    if (rec[TAG] === "array" && Array.isArray(rec.v)) return (rec.v as unknown[]).map(decodeInner);
    // Firestore Timestamp-like objects (should not appear in data, but be defensive).
    if (typeof (rec as { toDate?: unknown }).toDate === "function") {
      return ((rec as unknown as { toDate(): Date }).toDate()).toISOString();
    }
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec)) out[k] = decodeInner(rec[k]);
    return out;
  }
  return value;
}

export function deserializeData<T>(data: unknown): T {
  return decodeInner(data) as T;
}

/** Canonical JSON: sorted keys at every level, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`)
    .join(",")}}`;
}

/** Fast non-cryptographic 53-bit hash (cyrb53), hex encoded. Used for change detection only. */
export function hashString(str: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

export function fingerprint(value: unknown): string {
  return hashString(canonicalJson(value));
}

/** Stable byte estimate of a stored JSON string (UTF-16 in LocalStorage → 2 bytes/char). */
export function estimateBytes(str: string): number {
  return str.length * 2;
}

/** Reads a dot path from an object ("a.b.c"). */
export function readPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
