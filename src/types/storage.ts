import type { CommonBaseEntity } from "./entity.js";

export type StorageMode = "LOCAL" | "CLOUD";

export type FilterOp =
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "in"
  | "not-in"
  | "array-contains"
  | "array-contains-any";

/**
 * A simple filter. `field` is a dot path into the business payload
 * (e.g. "clientId", "address.city") or a metadata field prefixed with `$`
 * (e.g. "$createdAt").
 */
export interface QueryFilter {
  field: string;
  op: FilterOp;
  value: unknown;
}

export interface SortSpec {
  field: string;
  direction?: "asc" | "desc";
}

export interface ListOptions {
  /** Page size. Defaults to the client `defaultPageSize` (50). Max `maxPageSize` (500). */
  limit?: number;
  /** Opaque cursor returned by a previous page. */
  cursor?: string | null;
  /** Single sort key. Defaults to `$id` ascending (cheapest, no index needed). */
  orderBy?: SortSpec;
  filters?: QueryFilter[];
}

export interface Page<T> {
  items: T[];
  /** Pass back as `cursor` to fetch the next page; null when exhausted. */
  nextCursor: string | null;
}

/** Scope identifying one owner's slice of one application namespace. */
export interface Scope {
  appId: string;
  /** localProfileId (LOCAL) or Firebase uid (CLOUD). */
  ownerId: string;
}

export interface WriteOp {
  entity: CommonBaseEntity;
  /**
   * Optimistic-concurrency precondition.
   * `null` → must not exist (create). number → stored revision must equal it.
   * `"any"` → unconditional (only used by explicit, user-consented overwrites in LOCAL imports).
   */
  expectedRevision: number | null | "any";
}

export interface ReadOptions {
  /** CLOUD only: bypass the cache and require a server read. */
  source?: "default" | "server";
}

export type Unsubscribe = () => void;

export interface SubscriptionEvent<T> {
  items: T[];
  /** CLOUD: true while some items reflect local, not-yet-acknowledged writes. */
  hasPendingWrites: boolean;
  /** CLOUD: true when the snapshot was served from cache. */
  fromCache: boolean;
}

/**
 * Low-level persistence port implemented by every adapter. Adapters deal in
 * fully-formed envelopes; validation, serialization and revision management
 * are handled once in the repository layer so behaviour is identical across
 * adapters.
 */
export interface StorageAdapter {
  readonly mode: StorageMode;
  get(scope: Scope, collection: string, id: string, opts?: ReadOptions): Promise<CommonBaseEntity | null>;
  getMany(
    scope: Scope,
    collection: string,
    ids: readonly string[],
    opts?: ReadOptions,
  ): Promise<Map<string, CommonBaseEntity>>;
  /** Single conditional write. Resolves only once durably stored (server-acknowledged in CLOUD). */
  put(scope: Scope, op: WriteOp): Promise<CommonBaseEntity>;
  /** Atomic bounded batch of writes (all-or-nothing). */
  writeBatch(scope: Scope, ops: readonly WriteOp[]): Promise<void>;
  delete(scope: Scope, collection: string, id: string): Promise<void>;
  list(scope: Scope, collection: string, options: Required<Pick<ListOptions, "limit">> & ListOptions): Promise<Page<CommonBaseEntity>>;
  count(scope: Scope, collection: string, filters?: readonly QueryFilter[]): Promise<number>;
  subscribe?(
    scope: Scope,
    collection: string,
    options: Required<Pick<ListOptions, "limit">> & ListOptions,
    listener: (event: SubscriptionEvent<CommonBaseEntity>) => void,
    onError: (error: unknown) => void,
  ): Unsubscribe;
}

/** Capabilities differ between adapters; exposed for UI/docs. */
export interface AdapterCapabilities {
  filtersRequireIndex: boolean;
  supportsRealtime: boolean;
  crossDevice: boolean;
}
