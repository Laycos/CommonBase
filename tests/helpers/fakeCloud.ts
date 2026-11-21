import { CommonBaseError } from "../../src/core/ErrorHandler.js";
import type { AuthorizationResult } from "../../src/auth/AppAuthorization.js";
import type { AuthUser } from "../../src/auth/AuthenticationManager.js";
import type { CloudAdapter, CloudServices, CloudServicesFactory } from "../../src/core/cloudServices.js";
import { decodeCursor, encodeCursor, entityComparator, isAfterCursor, matchesFilters, normalizeSort, type NormalizedListOptions } from "../../src/core/StorageAdapter.js";
import type { CommonBaseEntity } from "../../src/types/entity.js";
import type { Page, QueryFilter, Scope, WriteOp } from "../../src/types/storage.js";

type FailMode = "NETWORK" | "PERMISSION" | "LOST_ACK";

/**
 * In-memory stand-in for Firestore that enforces the same write preconditions
 * as firestore.rules (create-if-absent, revision+1, immutable createdAt) and
 * supports failure injection.
 */
export class FakeCloudAdapter implements CloudAdapter {
  readonly mode = "CLOUD" as const;
  readonly store = new Map<string, CommonBaseEntity>();
  readonly manifests = new Map<string, Set<string>>();
  pendingWrites = 0;
  offline = false;
  writes = 0;
  batchCommits = 0;
  reads = 0;
  /** Fail the next N batch/put calls. */
  private failures: FailMode[] = [];
  /** Records whose writes are permanently rejected. */
  readonly rejectIds = new Set<string>();
  /** Records that silently get corrupted on write (simulates verification failure). */
  readonly corruptIds = new Set<string>();
  /** Called before each batch commit (for cancellation tests). */
  beforeBatch?: (n: number) => void;
  authorizedOwners = new Set<string>();
  enforceAuthorization = false;

  failNext(mode: FailMode, times = 1): void {
    for (let i = 0; i < times; i++) this.failures.push(mode);
  }

  key(scope: Scope, collection: string, id: string): string {
    return `${scope.appId}/${scope.ownerId}/${collection}/${id}`;
  }

  private checkOnline(): void {
    if (this.offline) throw new CommonBaseError("NETWORK_ERROR", { message: "offline" });
  }

  private checkAuth(scope: Scope): void {
    if (this.enforceAuthorization && !this.authorizedOwners.has(scope.ownerId)) throw new CommonBaseError("PERMISSION_DENIED");
  }

  async get(scope: Scope, collection: string, id: string): Promise<CommonBaseEntity | null> {
    this.checkOnline();
    this.checkAuth(scope);
    this.reads++;
    const e = this.store.get(this.key(scope, collection, id));
    return e ? structuredClone(e) : null;
  }

  async getMany(scope: Scope, collection: string, ids: readonly string[]): Promise<Map<string, CommonBaseEntity>> {
    this.checkOnline();
    this.checkAuth(scope);
    const out = new Map<string, CommonBaseEntity>();
    for (const id of ids) {
      this.reads++;
      const e = this.store.get(this.key(scope, collection, id));
      if (e) out.set(id, structuredClone(e));
    }
    return out;
  }

  private validate(scope: Scope, op: WriteOp): void {
    const e = op.entity;
    if (this.rejectIds.has(e.id)) throw new CommonBaseError("PERMISSION_DENIED", { message: "rejected by rules" });
    if (e.ownerId !== scope.ownerId || e.appId !== scope.appId) throw new CommonBaseError("PERMISSION_DENIED");
    const existing = this.store.get(this.key(scope, e.collection, e.id));
    if (op.expectedRevision === null && existing) throw new CommonBaseError("PERMISSION_DENIED", { message: "exists" });
    if (typeof op.expectedRevision === "number") {
      if (!existing || existing.revision !== op.expectedRevision || e.revision !== existing.revision + 1 || e.createdAt !== existing.createdAt) {
        throw new CommonBaseError("PERMISSION_DENIED", { message: "revision" });
      }
    }
  }

  private consumeFailure(): FailMode | undefined {
    return this.failures.shift();
  }

  private apply(scope: Scope, ops: readonly WriteOp[]): void {
    for (const op of ops) {
      const stored = structuredClone(op.entity);
      if (this.corruptIds.has(op.entity.id)) stored.data = { ...stored.data, __corrupted: true } as never;
      this.store.set(this.key(scope, op.entity.collection, op.entity.id), stored);
      const m = this.manifests.get(scope.ownerId) ?? new Set();
      m.add(op.entity.collection);
      this.manifests.set(scope.ownerId, m);
      this.writes++;
    }
  }

  async writeBatch(scope: Scope, ops: readonly WriteOp[]): Promise<void> {
    this.beforeBatch?.(this.batchCommits);
    this.checkOnline();
    this.checkAuth(scope);
    const f = this.consumeFailure();
    if (f === "NETWORK") throw new CommonBaseError("NETWORK_ERROR", { message: "unavailable" });
    if (f === "PERMISSION") throw new CommonBaseError("PERMISSION_DENIED");
    ops.forEach((op) => this.validate(scope, op));
    this.apply(scope, ops);
    this.batchCommits++;
    if (f === "LOST_ACK") throw new CommonBaseError("NETWORK_ERROR", { message: "ack lost", details: { pending: true } });
  }

  async put(scope: Scope, op: WriteOp): Promise<CommonBaseEntity> {
    this.checkOnline();
    this.checkAuth(scope);
    const f = this.consumeFailure();
    if (f === "NETWORK") throw new CommonBaseError("NETWORK_ERROR");
    try {
      this.validate(scope, op);
    } catch (e) {
      const existing = this.store.get(this.key(scope, op.entity.collection, op.entity.id));
      if (op.expectedRevision === null && existing) throw new CommonBaseError("ALREADY_EXISTS");
      if (typeof op.expectedRevision === "number" && existing && existing.revision !== op.expectedRevision) throw new CommonBaseError("REVISION_CONFLICT");
      throw e;
    }
    this.apply(scope, [op]);
    return op.entity;
  }

  async delete(scope: Scope, collection: string, id: string): Promise<void> {
    this.checkOnline();
    this.checkAuth(scope);
    this.store.delete(this.key(scope, collection, id));
  }

  private all(scope: Scope, collection: string): CommonBaseEntity[] {
    const prefix = `${scope.appId}/${scope.ownerId}/${collection}/`;
    return [...this.store.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => structuredClone(v));
  }

  async list(scope: Scope, collection: string, options: NormalizedListOptions): Promise<Page<CommonBaseEntity>> {
    this.checkOnline();
    this.checkAuth(scope);
    const sort = normalizeSort(options.orderBy);
    const cursor = options.cursor ? decodeCursor(options.cursor, sort) : null;
    const items = this.all(scope, collection)
      .filter((e) => matchesFilters(e, options.filters ?? []))
      .filter((e) => !cursor || isAfterCursor(e, cursor, sort))
      .sort(entityComparator(sort));
    const page = items.slice(0, options.limit);
    return { items: page, nextCursor: items.length > options.limit ? encodeCursor(page[page.length - 1]!, sort) : null };
  }

  async count(scope: Scope, collection: string, filters: readonly QueryFilter[] = []): Promise<number> {
    this.checkOnline();
    return this.all(scope, collection).filter((e) => matchesFilters(e, filters)).length;
  }

  async listCollections(scope: Scope): Promise<string[]> {
    return [...(this.manifests.get(scope.ownerId) ?? [])].sort();
  }

  async *iterate(scope: Scope, collection: string, pageSize = 200): AsyncGenerator<CommonBaseEntity[]> {
    let cursor: string | null = null;
    do {
      const page = await this.list(scope, collection, { limit: pageSize, cursor });
      if (page.items.length) yield page.items;
      cursor = page.nextCursor;
    } while (cursor);
  }

  jobs = new Map<string, Record<string, unknown>>();
  async writeMigrationJob(uid: string, migrationId: string, job: Record<string, unknown>): Promise<void> {
    this.jobs.set(`${uid}/${migrationId}`, job);
  }
}

export interface FakeCloudOptions {
  adapter?: FakeCloudAdapter;
  user?: AuthUser | null;
  authorized?: boolean;
  appStatus?: AuthorizationResult["appStatus"];
}

export class FakeAuth {
  user: AuthUser | null;
  listeners = new Set<(u: AuthUser | null) => void>();
  constructor(user: AuthUser | null) {
    this.user = user;
  }
  currentUser() {
    return this.user;
  }
  async ready() {
    return this.user;
  }
  onChange(cb: (u: AuthUser | null) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  setUser(u: AuthUser | null) {
    this.user = u;
    this.listeners.forEach((l) => l(u));
  }
  async signInWithEmail(email: string) {
    this.setUser(makeUser("uid-" + email.split("@")[0], email));
    return this.user!;
  }
  async signUpWithEmail(email: string) {
    return this.signInWithEmail(email);
  }
  async signInWithGoogle() {
    return this.signInWithEmail("google@example.com");
  }
  async sendPasswordReset() {}
  async signOut() {
    this.setUser(null);
  }
}

export function makeUser(uid = "user-1", email = "user1@example.com"): AuthUser {
  return { uid, email, displayName: null, emailVerified: true, providerIds: ["password"] };
}

export function fakeCloud(opts: FakeCloudOptions = {}): { factory: CloudServicesFactory; adapter: FakeCloudAdapter; auth: FakeAuth; setAuthorized(v: boolean): void; loads: number } {
  const adapter = opts.adapter ?? new FakeCloudAdapter();
  const auth = new FakeAuth(opts.user === undefined ? makeUser() : opts.user);
  let authorized = opts.authorized ?? true;
  const ctl = {
    adapter,
    auth,
    loads: 0,
    setAuthorized(v: boolean) {
      authorized = v;
    },
    factory: (async (ns) => {
      ctl.loads++;
      const check = async (): Promise<AuthorizationResult> => {
        const u = auth.currentUser();
        if (!u) throw new CommonBaseError("AUTH_REQUIRED");
        return {
          appId: ns.appId,
          uid: u.uid,
          authorized,
          source: authorized ? "membership" : "none",
          appStatus: opts.appStatus ?? "active",
          selfEnrollmentAvailable: false,
          checkedAt: new Date().toISOString(),
          ...(authorized ? {} : { reason: "No entitlement" }),
        };
      };
      const svc: CloudServices = {
        adapter,
        auth,
        authorization: {
          check,
          ensure: async () => {
            const r = await check();
            if (!r.authorized) throw new CommonBaseError("APP_ACCESS_DENIED");
            return r;
          },
        },
      };
      return svc;
    }) as CloudServicesFactory,
  };
  return ctl;
}
