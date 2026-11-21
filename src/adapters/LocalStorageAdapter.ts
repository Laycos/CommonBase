import { CommonBaseError, normalizeError } from "../core/ErrorHandler.js";
import type { NamespaceManager } from "../core/NamespaceManager.js";
import {
  decodeCursor,
  encodeCursor,
  entityComparator,
  isAfterCursor,
  matchesFilters,
  normalizeSort,
  type NormalizedListOptions,
} from "../core/StorageAdapter.js";
import type { CommonBaseEntity } from "../types/entity.js";
import type {
  AdapterCapabilities,
  Page,
  QueryFilter,
  Scope,
  StorageAdapter,
  SubscriptionEvent,
  Unsubscribe,
  WriteOp,
} from "../types/storage.js";
import { estimateBytes } from "../utils/serialization.js";
import { parseEntity } from "../utils/validation.js";

/** Minimal Web Storage contract — lets tests (and future React Native shims) inject a store. */
export interface KeyValueStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Typical per-origin LocalStorage budget (browsers commonly allow ~5 MiB of UTF-16). */
export const DEFAULT_LOCAL_QUOTA_BYTES = 5 * 1024 * 1024;

/** SSR-safe accessor: returns null on the server or when storage is blocked. Never throws. */
export function getBrowserLocalStorage(): KeyValueStorage | null {
  if (typeof window === "undefined") return null;
  try {
    const ls = window.localStorage;
    const probe = "commonbase:v1:__probe__";
    ls.setItem(probe, "1");
    ls.removeItem(probe);
    return ls;
  } catch {
    return null;
  }
}

export interface LocalStorageAdapterOptions {
  namespace: NamespaceManager;
  /** Inject a storage implementation; defaults to `window.localStorage` (resolved lazily). */
  storage?: KeyValueStorage | (() => KeyValueStorage | null);
}

export interface LocalRecordRef {
  collection: string;
  id: string;
  key: string;
  raw: string;
}

/**
 * LocalStorage persistence. Each record is one key; a per-collection sorted ID
 * index makes `count()` and default-ordered pagination O(page) instead of
 * O(all keys). Filtered/sorted queries scan the collection (documented
 * limitation; see docs/TECHNICAL_SPEC.md#query-capabilities).
 */
export class LocalStorageAdapter implements StorageAdapter {
  readonly mode = "LOCAL" as const;
  static readonly capabilities: AdapterCapabilities = { filtersRequireIndex: false, supportsRealtime: true, crossDevice: false };

  private readonly ns: NamespaceManager;
  private readonly storageSource: LocalStorageAdapterOptions["storage"];
  private readonly listeners = new Map<string, Set<() => void>>();
  private storageEventBound = false;

  constructor(opts: LocalStorageAdapterOptions) {
    this.ns = opts.namespace;
    this.storageSource = opts.storage;
  }

  // ----- storage access -----

  isAvailable(): boolean {
    try {
      this.store();
      return true;
    } catch {
      return false;
    }
  }

  private store(): KeyValueStorage {
    const s = typeof this.storageSource === "function" ? this.storageSource() : this.storageSource ?? getBrowserLocalStorage();
    if (!s) {
      throw new CommonBaseError("STORAGE_UNAVAILABLE", {
        message: "LocalStorage is not available in this runtime (SSR, privacy mode or disabled storage)",
      });
    }
    return s;
  }

  private setItem(key: string, value: string): void {
    try {
      this.store().setItem(key, value);
    } catch (e) {
      throw normalizeError(e, { operation: "localStorage.setItem" });
    }
  }

  /** Raw access to framework keys (journal, settings) through the same quota handling. */
  readRaw(key: string): string | null {
    return this.store().getItem(key);
  }
  writeRaw(key: string, value: string): void {
    this.setItem(key, value);
  }
  removeRaw(key: string): void {
    this.store().removeItem(key);
  }

  private assertScope(scope: Scope): void {
    this.ns.assertSameApp(scope.appId);
  }

  // ----- index management -----

  private readIndex(profileId: string, collection: string): string[] {
    const raw = this.store().getItem(this.ns.localIndexKey(profileId, collection));
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return this.rebuildIndex(profileId, collection);
    }
  }

  private writeIndex(profileId: string, collection: string, ids: string[]): void {
    this.setItem(this.ns.localIndexKey(profileId, collection), JSON.stringify(ids));
  }

  private registerCollection(profileId: string, collection: string): void {
    const key = this.ns.localMetaKey(profileId, "collections");
    const existing = this.readCollectionsMeta(profileId);
    if (!existing.includes(collection)) {
      this.setItem(key, JSON.stringify([...existing, collection].sort()));
    }
  }

  private readCollectionsMeta(profileId: string): string[] {
    const raw = this.store().getItem(this.ns.localMetaKey(profileId, "collections"));
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }

  /** Rebuilds a collection index from the authoritative record keys (repair tool). */
  rebuildIndex(profileId: string, collection: string): string[] {
    const ids = this.scanRecords(profileId)
      .filter((r) => r.collection === collection)
      .map((r) => r.id)
      .sort();
    this.writeIndex(profileId, collection, ids);
    return ids;
  }

  private static insertSorted(ids: string[], id: string): string[] {
    let lo = 0;
    let hi = ids.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ids[mid]! < id) lo = mid + 1;
      else hi = mid;
    }
    if (ids[lo] === id) return ids;
    const next = ids.slice();
    next.splice(lo, 0, id);
    return next;
  }

  // ----- reads -----

  private readEntity(scope: Scope, collection: string, id: string): CommonBaseEntity | null {
    const raw = this.store().getItem(this.ns.localRecordKey(scope.ownerId, collection, id));
    if (raw === null) return null;
    return this.parseStored(raw, scope, collection, id);
  }

  private parseStored(raw: string, scope: Scope, collection: string, id: string): CommonBaseEntity {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (cause) {
      throw new CommonBaseError("SCHEMA_VALIDATION_FAILED", { message: `Corrupted local record ${collection}/${id}`, cause, details: { collection, id } });
    }
    const entity = parseEntity(json);
    if (entity.appId !== scope.appId || entity.collection !== collection || entity.id !== id || entity.ownerId !== scope.ownerId) {
      throw new CommonBaseError("SCHEMA_VALIDATION_FAILED", {
        message: `Local record ${collection}/${id} metadata does not match its namespace`,
        details: { collection, id },
      });
    }
    return entity;
  }

  async get(scope: Scope, collection: string, id: string): Promise<CommonBaseEntity | null> {
    this.assertScope(scope);
    return this.readEntity(scope, collection, id);
  }

  async getMany(scope: Scope, collection: string, ids: readonly string[]): Promise<Map<string, CommonBaseEntity>> {
    this.assertScope(scope);
    const out = new Map<string, CommonBaseEntity>();
    for (const id of ids) {
      const e = this.readEntity(scope, collection, id);
      if (e) out.set(id, e);
    }
    return out;
  }

  // ----- writes -----

  private checkPrecondition(existing: CommonBaseEntity | null, op: WriteOp): void {
    const { entity, expectedRevision } = op;
    if (expectedRevision === "any") return;
    if (expectedRevision === null && existing) {
      throw new CommonBaseError("ALREADY_EXISTS", { details: { collection: entity.collection, id: entity.id } });
    }
    if (typeof expectedRevision === "number") {
      if (!existing) throw new CommonBaseError("NOT_FOUND", { details: { collection: entity.collection, id: entity.id } });
      if (existing.revision !== expectedRevision) {
        throw new CommonBaseError("REVISION_CONFLICT", {
          details: { collection: entity.collection, id: entity.id, expected: expectedRevision, actual: existing.revision },
        });
      }
    }
  }

  private assertEntityScope(scope: Scope, entity: CommonBaseEntity): void {
    if (entity.appId !== scope.appId || entity.ownerId !== scope.ownerId) {
      throw new CommonBaseError("PERMISSION_DENIED", { message: "Entity metadata does not match the adapter scope" });
    }
  }

  async put(scope: Scope, op: WriteOp): Promise<CommonBaseEntity> {
    await this.writeBatch(scope, [op]);
    return op.entity;
  }

  /** All-or-nothing: preconditions are checked first; on failure, previous values are restored. */
  async writeBatch(scope: Scope, ops: readonly WriteOp[]): Promise<void> {
    this.assertScope(scope);
    const s = this.store();
    const prepared = ops.map((op) => {
      this.assertEntityScope(scope, op.entity);
      const key = this.ns.localRecordKey(scope.ownerId, op.entity.collection, op.entity.id);
      const existing = this.readEntity(scope, op.entity.collection, op.entity.id);
      this.checkPrecondition(existing, op);
      return { key, op, previous: s.getItem(key) };
    });
    const touchedIndexes = new Map<string, string | null>();
    try {
      for (const p of prepared) {
        this.setItem(p.key, JSON.stringify(p.op.entity));
        const coll = p.op.entity.collection;
        const idxKey = this.ns.localIndexKey(scope.ownerId, coll);
        if (!touchedIndexes.has(idxKey)) touchedIndexes.set(idxKey, s.getItem(idxKey));
        const ids = this.readIndex(scope.ownerId, coll);
        const next = LocalStorageAdapter.insertSorted(ids, p.op.entity.id);
        if (next !== ids) this.writeIndex(scope.ownerId, coll, next);
        this.registerCollection(scope.ownerId, coll);
      }
    } catch (e) {
      for (const p of prepared.reverse()) {
        try {
          if (p.previous === null) s.removeItem(p.key);
          else s.setItem(p.key, p.previous);
        } catch {
          /* best effort rollback */
        }
      }
      for (const [k, v] of touchedIndexes) {
        try {
          if (v === null) s.removeItem(k);
          else s.setItem(k, v);
        } catch {
          /* best effort */
        }
      }
      throw normalizeError(e, { operation: "local.writeBatch" });
    }
    this.notify(scope, new Set(ops.map((o) => o.entity.collection)));
  }

  async delete(scope: Scope, collection: string, id: string): Promise<void> {
    this.assertScope(scope);
    const key = this.ns.localRecordKey(scope.ownerId, collection, id);
    this.store().removeItem(key);
    const ids = this.readIndex(scope.ownerId, collection);
    const i = ids.indexOf(id);
    if (i >= 0) {
      ids.splice(i, 1);
      this.writeIndex(scope.ownerId, collection, ids);
    }
    this.notify(scope, new Set([collection]));
  }

  // ----- queries -----

  async list(scope: Scope, collection: string, options: NormalizedListOptions): Promise<Page<CommonBaseEntity>> {
    this.assertScope(scope);
    const sort = normalizeSort(options.orderBy);
    const filters = options.filters ?? [];
    const cursor = options.cursor ? decodeCursor(options.cursor, sort) : null;
    const ids = this.readIndex(scope.ownerId, collection);

    // Fast path: default ordering, no filters → walk the sorted index, read only one page.
    if (sort.field === "$id" && filters.length === 0) {
      const ordered = sort.direction === "asc" ? ids : ids.slice().reverse();
      let start = 0;
      if (cursor) {
        start = ordered.findIndex((id) => (sort.direction === "asc" ? id > cursor.id : id < cursor.id));
        if (start < 0) start = ordered.length;
      }
      const items: CommonBaseEntity[] = [];
      let i = start;
      for (; i < ordered.length && items.length < options.limit; i++) {
        const e = this.readEntity(scope, collection, ordered[i]!);
        if (e) items.push(e);
      }
      const hasMore = i < ordered.length;
      return { items, nextCursor: hasMore && items.length ? encodeCursor(items[items.length - 1]!, sort) : null };
    }

    // General path: scan this collection only (never other apps/collections).
    const cmp = entityComparator(sort);
    const matched: CommonBaseEntity[] = [];
    for (const id of ids) {
      const e = this.readEntity(scope, collection, id);
      if (!e || !matchesFilters(e, filters)) continue;
      if (cursor && !isAfterCursor(e, cursor, sort)) continue;
      matched.push(e);
    }
    matched.sort(cmp);
    const items = matched.slice(0, options.limit);
    return {
      items,
      nextCursor: matched.length > options.limit && items.length ? encodeCursor(items[items.length - 1]!, sort) : null,
    };
  }

  async count(scope: Scope, collection: string, filters: readonly QueryFilter[] = []): Promise<number> {
    this.assertScope(scope);
    const ids = this.readIndex(scope.ownerId, collection);
    if (filters.length === 0) return ids.length;
    let n = 0;
    for (const id of ids) {
      const e = this.readEntity(scope, collection, id);
      if (e && matchesFilters(e, filters)) n++;
    }
    return n;
  }

  // ----- subscriptions (same tab + cross-tab via the `storage` event) -----

  subscribe(
    scope: Scope,
    collection: string,
    options: NormalizedListOptions,
    listener: (event: SubscriptionEvent<CommonBaseEntity>) => void,
    onError: (error: unknown) => void,
  ): Unsubscribe {
    this.assertScope(scope);
    const key = `${scope.ownerId}:${collection}`;
    const run = () => {
      this.list(scope, collection, { ...options, cursor: null })
        .then((page) => listener({ items: page.items, hasPendingWrites: false, fromCache: false }))
        .catch(onError);
    };
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(run);
    this.bindStorageEvent();
    run();
    return () => {
      set!.delete(run);
    };
  }

  private notify(scope: Scope, collections: Set<string>): void {
    for (const c of collections) this.listeners.get(`${scope.ownerId}:${c}`)?.forEach((fn) => fn());
  }

  private bindStorageEvent(): void {
    if (this.storageEventBound || typeof window === "undefined") return;
    this.storageEventBound = true;
    window.addEventListener("storage", (ev: StorageEvent) => {
      if (!ev.key) {
        this.listeners.forEach((set) => set.forEach((fn) => fn()));
        return;
      }
      for (const [k, set] of this.listeners) {
        const [profileId, collection] = k.split(":") as [string, string];
        if (ev.key.startsWith(this.ns.localCollectionPrefix(profileId, collection)) || ev.key === this.ns.localIndexKey(profileId, collection)) {
          set.forEach((fn) => fn());
        }
      }
    });
  }

  // ----- framework helpers (migration, export, quota) -----

  /**
   * Enumerates every record key of THIS app + profile directly from storage
   * (authoritative, independent from indexes). Keys of other apps, other
   * profiles and framework metadata are excluded.
   */
  scanRecords(profileId: string): LocalRecordRef[] {
    const s = this.store();
    const out: LocalRecordRef[] = [];
    const keys: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k) keys.push(k);
    }
    for (const key of keys) {
      const parsed = this.ns.parseLocalRecordKey(profileId, key);
      if (!parsed) continue;
      const raw = s.getItem(key);
      if (raw !== null) out.push({ collection: parsed.collection, id: parsed.objectId, key, raw });
    }
    out.sort((a, b) => (a.collection === b.collection ? (a.id < b.id ? -1 : 1) : a.collection < b.collection ? -1 : 1));
    return out;
  }

  /** Parses a scanned record, validating envelope + namespace. */
  parseRecord(ref: LocalRecordRef, scope: Scope): CommonBaseEntity {
    return this.parseStored(ref.raw, scope, ref.collection, ref.id);
  }

  listCollections(profileId: string): string[] {
    const fromMeta = this.readCollectionsMeta(profileId);
    const fromScan = new Set(this.scanRecords(profileId).map((r) => r.collection));
    return [...new Set([...fromMeta, ...fromScan])].filter((c) => fromScan.has(c)).sort();
  }

  async countAll(profileId: string): Promise<number> {
    return this.scanRecords(profileId).length;
  }

  /** Bytes used by this app namespace (all profiles) and by the whole origin. */
  usage(): { appBytes: number; originBytes: number; estimatedQuotaBytes: number } {
    const s = this.store();
    const appPrefix = `commonbase:v1:${this.ns.appId}:`;
    let appBytes = 0;
    let originBytes = 0;
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (!k) continue;
      const bytes = estimateBytes(k) + estimateBytes(s.getItem(k) ?? "");
      originBytes += bytes;
      if (k.startsWith(appPrefix)) appBytes += bytes;
    }
    return { appBytes, originBytes, estimatedQuotaBytes: DEFAULT_LOCAL_QUOTA_BYTES };
  }
}
