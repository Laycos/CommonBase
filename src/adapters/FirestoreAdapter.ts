import type * as FirestoreModule from "firebase/firestore";
import type { Firestore, Query, DocumentData, QueryConstraint, DocumentSnapshot } from "firebase/firestore";
import { CommonBaseError, normalizeError } from "../core/ErrorHandler.js";
import type { NamespaceManager } from "../core/NamespaceManager.js";
import { decodeCursor, encodeCursor, normalizeSort, type NormalizedListOptions } from "../core/StorageAdapter.js";
import type { CommonBaseEntity } from "../types/entity.js";
import type {
  AdapterCapabilities,
  Page,
  QueryFilter,
  ReadOptions,
  Scope,
  SortSpec,
  StorageAdapter,
  SubscriptionEvent,
  Unsubscribe,
  WriteOp,
} from "../types/storage.js";
import { entitySchema, formatValidationIssues } from "../utils/validation.js";

export type FirestoreSdk = typeof FirestoreModule;

export interface FirestoreAdapterOptions {
  sdk: FirestoreSdk;
  db: Firestore;
  namespace: NamespaceManager;
  /**
   * Max time to wait for server acknowledgement of a write. When exceeded the
   * call fails with NETWORK_ERROR `{ pending: true }`: the SDK may still deliver
   * the write later, so the UI must show it as "pending", never as saved.
   */
  writeTimeoutMs?: number;
  onPendingWritesChange?: (pending: number) => void;
  onConnectivity?: (online: boolean) => void;
}

const META_TO_FS: Record<string, string> = {
  $createdAt: "createdAt",
  $updatedAt: "updatedAt",
  $revision: "revision",
  $schemaVersion: "schemaVersion",
};

/**
 * Cloud persistence in the shared CommonBase Firestore database.
 * Path: applications/{appId}/users/{uid}/records/{collection}/items/{id}.
 *
 * Every write is conditional (rules enforce `revision == previous + 1` and
 * immutable metadata), so optimistic concurrency needs no extra read.
 */
export class FirestoreAdapter implements StorageAdapter {
  readonly mode = "CLOUD" as const;
  static readonly capabilities: AdapterCapabilities = { filtersRequireIndex: true, supportsRealtime: true, crossDevice: true };

  private readonly fs: FirestoreSdk;
  private readonly db: Firestore;
  private readonly ns: NamespaceManager;
  private readonly writeTimeoutMs: number;
  private pending = 0;
  private readonly knownCollections = new Set<string>();

  constructor(private readonly opts: FirestoreAdapterOptions) {
    this.fs = opts.sdk;
    this.db = opts.db;
    this.ns = opts.namespace;
    this.writeTimeoutMs = opts.writeTimeoutMs ?? 20000;
  }

  get pendingWrites(): number {
    return this.pending;
  }

  private assertScope(scope: Scope): void {
    this.ns.assertSameApp(scope.appId);
    if (!scope.ownerId) throw new CommonBaseError("AUTH_REQUIRED");
  }

  private itemsRef(scope: Scope, collection: string) {
    return this.fs.collection(this.db, this.ns.cloudItemsCollectionPath(scope.ownerId, collection));
  }

  private docRef(scope: Scope, collection: string, id: string) {
    return this.fs.doc(this.db, this.ns.cloudRecordPath(scope.ownerId, collection, id));
  }

  // ----- conversion -----

  private toDoc(entity: CommonBaseEntity): DocumentData {
    const doc: DocumentData = {
      id: entity.id,
      appId: entity.appId,
      ownerId: entity.ownerId,
      collection: entity.collection,
      schemaVersion: entity.schemaVersion,
      revision: entity.revision,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
      data: entity.data,
      // Trusted server time, enforced by rules (`== request.time`).
      serverUpdatedAt: this.fs.serverTimestamp(),
    };
    if (entity.migrationId) doc.migrationId = entity.migrationId;
    return doc;
  }

  private fromSnap(snap: DocumentSnapshot<DocumentData>): CommonBaseEntity {
    const raw = { ...(snap.data() ?? {}) };
    delete raw.serverUpdatedAt;
    const res = entitySchema.safeParse(raw);
    if (!res.success) {
      throw new CommonBaseError("SCHEMA_VALIDATION_FAILED", {
        message: `Cloud record ${snap.ref.path} has an invalid envelope`,
        details: { issues: formatValidationIssues(res.error) },
      });
    }
    return res.data as CommonBaseEntity;
  }

  // ----- acknowledgement tracking -----

  private async acknowledged<T>(op: string, p: Promise<T>): Promise<T> {
    this.pending++;
    this.opts.onPendingWritesChange?.(this.pending);
    const settled = p.finally(() => {
      this.pending--;
      this.opts.onPendingWritesChange?.(this.pending);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new CommonBaseError("NETWORK_ERROR", {
              message: `${op}: no server acknowledgement within ${this.writeTimeoutMs}ms; the write is pending and may still be applied`,
              details: { pending: true, operation: op },
            }),
          ),
        this.writeTimeoutMs,
      );
    });
    try {
      const result = await Promise.race([settled, timeout]);
      this.opts.onConnectivity?.(true);
      return result;
    } catch (e) {
      const err = normalizeError(e, { operation: op });
      if (err.code === "NETWORK_ERROR") this.opts.onConnectivity?.(false);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async read<T>(op: string, p: Promise<T>): Promise<T> {
    try {
      const r = await p;
      this.opts.onConnectivity?.(true);
      return r;
    } catch (e) {
      const err = normalizeError(e, { operation: op });
      if (err.code === "NETWORK_ERROR") this.opts.onConnectivity?.(false);
      throw err;
    }
  }

  // ----- reads -----

  async get(scope: Scope, collection: string, id: string, opts: ReadOptions = {}): Promise<CommonBaseEntity | null> {
    this.assertScope(scope);
    const ref = this.docRef(scope, collection, id);
    const snap = await this.read("get", opts.source === "server" ? this.fs.getDocFromServer(ref) : this.fs.getDoc(ref));
    return snap.exists() ? this.fromSnap(snap) : null;
  }

  async getMany(scope: Scope, collection: string, ids: readonly string[], opts: ReadOptions = {}): Promise<Map<string, CommonBaseEntity>> {
    this.assertScope(scope);
    const out = new Map<string, CommonBaseEntity>();
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += 30) {
      const chunk = unique.slice(i, i + 30);
      const q = this.fs.query(this.itemsRef(scope, collection), this.fs.where(this.fs.documentId(), "in", chunk));
      const snap = await this.read("getMany", opts.source === "server" ? this.fs.getDocsFromServer(q) : this.fs.getDocs(q));
      snap.forEach((d) => out.set(d.id, this.fromSnap(d)));
    }
    return out;
  }

  // ----- writes -----

  async put(scope: Scope, op: WriteOp): Promise<CommonBaseEntity> {
    this.assertScope(scope);
    this.assertWritable(scope, op);
    const ref = this.docRef(scope, op.entity.collection, op.entity.id);
    await this.registerCollections(scope, [op.entity.collection]);
    try {
      await this.acknowledged("put", this.fs.setDoc(ref, this.toDoc(op.entity)));
      return op.entity;
    } catch (e) {
      throw await this.explainWriteFailure(scope, op, e);
    }
  }

  async writeBatch(scope: Scope, ops: readonly WriteOp[]): Promise<void> {
    this.assertScope(scope);
    if (ops.length === 0) return;
    if (ops.length > 500) throw new CommonBaseError("INVALID_ARGUMENT", { message: "Firestore batches are limited to 500 writes" });
    await this.registerCollections(scope, ops.map((o) => o.entity.collection));
    const batch = this.fs.writeBatch(this.db);
    for (const op of ops) {
      this.assertWritable(scope, op);
      batch.set(this.docRef(scope, op.entity.collection, op.entity.id), this.toDoc(op.entity));
    }
    await this.acknowledged("writeBatch", batch.commit());
  }

  async delete(scope: Scope, collection: string, id: string): Promise<void> {
    this.assertScope(scope);
    await this.acknowledged("delete", this.fs.deleteDoc(this.docRef(scope, collection, id)));
  }

  private assertWritable(scope: Scope, op: WriteOp): void {
    const e = op.entity;
    if (e.appId !== scope.appId || e.ownerId !== scope.ownerId) {
      throw new CommonBaseError("PERMISSION_DENIED", { message: "Entity metadata does not match the authenticated scope" });
    }
    if (op.expectedRevision === "any") {
      throw new CommonBaseError("INVALID_ARGUMENT", { message: "Unconditional writes are not supported in CLOUD mode" });
    }
    const expectedNew = op.expectedRevision === null ? e.revision : op.expectedRevision + 1;
    if (e.revision !== expectedNew || e.revision < 1) {
      throw new CommonBaseError("INVALID_ARGUMENT", { message: "Entity revision does not match the write precondition" });
    }
  }

  /** Converts an opaque permission-denied into ALREADY_EXISTS / REVISION_CONFLICT when that is the real cause. */
  private async explainWriteFailure(scope: Scope, op: WriteOp, e: unknown): Promise<CommonBaseError> {
    const err = normalizeError(e, { collection: op.entity.collection, id: op.entity.id });
    if (err.code !== "PERMISSION_DENIED") return err;
    try {
      const current = await this.get(scope, op.entity.collection, op.entity.id, { source: "server" });
      if (op.expectedRevision === null && current) {
        return new CommonBaseError("ALREADY_EXISTS", { details: { collection: op.entity.collection, id: op.entity.id }, cause: e });
      }
      if (typeof op.expectedRevision === "number") {
        if (!current) return new CommonBaseError("NOT_FOUND", { details: { collection: op.entity.collection, id: op.entity.id }, cause: e });
        if (current.revision !== op.expectedRevision) {
          return new CommonBaseError("REVISION_CONFLICT", {
            details: { collection: op.entity.collection, id: op.entity.id, expected: op.expectedRevision, actual: current.revision },
            cause: e,
          });
        }
      }
    } catch {
      /* the read itself is denied → keep PERMISSION_DENIED */
    }
    return err;
  }

  // ----- queries -----

  private fsField(field: string): string | ReturnType<FirestoreSdk["documentId"]> {
    if (field === "$id") return this.fs.documentId();
    return META_TO_FS[field] ?? `data.${field}`;
  }

  private buildQuery(scope: Scope, collection: string, options: { filters?: readonly QueryFilter[]; orderBy?: SortSpec; cursor?: string | null; limit?: number }): Query<DocumentData> {
    const constraints: QueryConstraint[] = [];
    for (const f of options.filters ?? []) {
      constraints.push(this.fs.where(this.fsField(f.field) as string, f.op, f.value));
    }
    if (options.limit !== undefined) {
      const sort = normalizeSort(options.orderBy);
      if (sort.field !== "$id") constraints.push(this.fs.orderBy(this.fsField(sort.field) as string, sort.direction));
      constraints.push(this.fs.orderBy(this.fs.documentId(), sort.direction));
      if (options.cursor) {
        const c = decodeCursor(options.cursor, sort);
        constraints.push(sort.field === "$id" ? this.fs.startAfter(c.id) : this.fs.startAfter(c.value, c.id));
      }
      constraints.push(this.fs.limit(options.limit + 1));
    }
    return this.fs.query(this.itemsRef(scope, collection), ...constraints);
  }

  async list(scope: Scope, collection: string, options: NormalizedListOptions): Promise<Page<CommonBaseEntity>> {
    this.assertScope(scope);
    const sort = normalizeSort(options.orderBy);
    const q = this.buildQuery(scope, collection, options);
    const snap = await this.read("list", this.fs.getDocs(q));
    const all = snap.docs.map((d) => this.fromSnap(d));
    const items = all.slice(0, options.limit);
    return { items, nextCursor: all.length > options.limit && items.length ? encodeCursor(items[items.length - 1]!, sort) : null };
  }

  /** Server-side aggregation: billed as 1 read per 1000 index entries. */
  async count(scope: Scope, collection: string, filters: readonly QueryFilter[] = []): Promise<number> {
    this.assertScope(scope);
    const q = this.buildQuery(scope, collection, { filters });
    const snap = await this.read("count", this.fs.getCountFromServer(q));
    return snap.data().count;
  }

  subscribe(
    scope: Scope,
    collection: string,
    options: NormalizedListOptions,
    listener: (event: SubscriptionEvent<CommonBaseEntity>) => void,
    onError: (error: unknown) => void,
  ): Unsubscribe {
    this.assertScope(scope);
    const q = this.buildQuery(scope, collection, { ...options, cursor: null });
    return this.fs.onSnapshot(
      q,
      { includeMetadataChanges: true },
      (snap) => {
        try {
          const items = snap.docs.slice(0, options.limit).map((d) => this.fromSnap(d));
          listener({ items, hasPendingWrites: snap.metadata.hasPendingWrites, fromCache: snap.metadata.fromCache });
        } catch (e) {
          onError(normalizeError(e));
        }
      },
      (e) => onError(normalizeError(e, { operation: "subscribe" })),
    );
  }

  // ----- collection manifest -----

  /**
   * Firestore client SDKs cannot enumerate subcollections, so the set of
   * collections a user has written is kept in a small manifest document
   * (applications/{appId}/users/{uid}). Written at most once per collection
   * per session.
   */
  private async registerCollections(scope: Scope, collections: string[]): Promise<void> {
    const missing = [...new Set(collections)].filter((c) => !this.knownCollections.has(`${scope.ownerId}/${c}`));
    if (missing.length === 0) return;
    const ref = this.fs.doc(this.db, this.ns.cloudUserDocPath(scope.ownerId));
    await this.acknowledged(
      "registerCollections",
      this.fs.setDoc(ref, { collections: this.fs.arrayUnion(...missing), updatedAt: this.fs.serverTimestamp() }, { merge: true }),
    );
    missing.forEach((c) => this.knownCollections.add(`${scope.ownerId}/${c}`));
  }

  async listCollections(scope: Scope): Promise<string[]> {
    this.assertScope(scope);
    const snap = await this.read("listCollections", this.fs.getDoc(this.fs.doc(this.db, this.ns.cloudUserDocPath(scope.ownerId))));
    const cols = snap.exists() ? (snap.data().collections as unknown) : [];
    return Array.isArray(cols) ? cols.filter((c): c is string => typeof c === "string").sort() : [];
  }

  // ----- migration job metadata (optional, sanitized) -----

  async writeMigrationJob(uid: string, migrationId: string, job: Record<string, unknown>): Promise<void> {
    const ref = this.fs.doc(this.db, this.ns.cloudMigrationDocPath(uid, migrationId));
    await this.acknowledged("writeMigrationJob", this.fs.setDoc(ref, { ...job, updatedAt: this.fs.serverTimestamp() }));
  }

  /** Iterates all cloud records of one collection page by page (used by cloud→local export). */
  async *iterate(scope: Scope, collection: string, pageSize = 200): AsyncGenerator<CommonBaseEntity[]> {
    let cursor: string | null = null;
    do {
      const page = await this.list(scope, collection, { limit: pageSize, cursor });
      if (page.items.length) yield page.items;
      cursor = page.nextCursor;
    } while (cursor);
  }
}
