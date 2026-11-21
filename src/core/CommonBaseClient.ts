import { LocalStorageAdapter, getBrowserLocalStorage, type KeyValueStorage } from "../adapters/LocalStorageAdapter.js";
import type { AuthorizationResult } from "../auth/AppAuthorization.js";
import type { AuthUser } from "../auth/AuthenticationManager.js";
import type { CloudConfig } from "../auth/firebaseRuntime.js";
import { MigrationJournal } from "../migration/MigrationJournal.js";
import { MigrationManager } from "../migration/MigrationManager.js";
import { contentFingerprint } from "../migration/ConflictResolver.js";
import type { CommonBaseEntity, Stored } from "../types/entity.js";
import type {
  MigrationOptions,
  MigrationPlanSummary,
  MigrationResult,
  MigrationStatus,
} from "../types/migration.js";
import type {
  ListOptions,
  Page,
  QueryFilter,
  Scope,
  SortSpec,
  StorageAdapter,
  StorageMode,
  SubscriptionEvent,
  Unsubscribe,
  WriteOp,
} from "../types/storage.js";
import { deserializeData, fingerprint, serializeData } from "../utils/serialization.js";
import { BACKUP_FORMAT, OBJECT_ID_PATTERN, assertObjectId, backupSchema, formatValidationIssues, type BackupFile } from "../utils/validation.js";
import { firebaseCloudServices, type AuthProvider, type CloudAdapter, type CloudServices, type CloudServicesFactory } from "./cloudServices.js";
import { CommonBaseError, isCommonBaseError, normalizeError } from "./ErrorHandler.js";
import { NamespaceManager } from "./NamespaceManager.js";
import { SchemaRegistry, type SchemaMap } from "./SchemaRegistry.js";
import { clampLimit, normalizeFilters, normalizeSort } from "./StorageAdapter.js";
import { StorageModeManager } from "./StorageModeManager.js";

// ------------------------------------------------------------------ public types

export interface CommonBaseConfig extends CloudConfig {
  /** Unique, immutable application identifier, e.g. "planner". */
  appId: string;
  /** Mode on first run. Only "LOCAL" is applied implicitly; CLOUD always requires the authenticated transition. */
  defaultMode?: StorageMode;
  /** Default schema version for collections without a registered schema. */
  schemaVersion?: number;
  /** Business-object schemas per collection (e.g. Zod schemas + upgraders). */
  schemas?: SchemaMap;
  /** Reject writes to unregistered collections. Default false. */
  strictSchemas?: boolean;
  /** Fixed local profile id (default: generated once per browser and app). */
  localProfileId?: string;
  /** Inject a Web Storage implementation (tests, future React Native shim). */
  storage?: KeyValueStorage | (() => KeyValueStorage | null);
  /** Override the cloud backend (tests / custom gateways). Defaults to Firebase. */
  cloudServices?: CloudServicesFactory;
  limits?: {
    defaultPageSize?: number;
    maxPageSize?: number;
    /** Upper bound for getAll()/query() which load complete result sets. Default 2000. */
    maxResults?: number;
  };
  migration?: { batchSize?: number; cloudJournal?: boolean; retries?: number; retryBaseDelayMs?: number };
}

export type ConnectionState = "unknown" | "online" | "offline";

export interface CommonBaseState {
  /** False during SSR and until `init()` ran in the browser. */
  ready: boolean;
  appId: string;
  mode: StorageMode;
  localProfileId: string | null;
  transitionInProgress: boolean;
  auth: { status: "unknown" | "signed-out" | "signed-in" | "unavailable"; user: AuthUser | null };
  authorization: AuthorizationResult | null;
  cloud: { configured: boolean; loaded: boolean; connection: ConnectionState; pendingWrites: number };
  local: { available: boolean; recordCount: number; appBytes: number; estimatedQuotaBytes: number };
  migration: MigrationStatus | null;
  isMigrating: boolean;
  lastMigration: MigrationResult | null;
  lastError: { code: string; message: string } | null;
}

export interface CreateOptions {
  /** Stable object id. Defaults to `data.id` when it is a string, else a generated id. */
  id?: string;
}

export interface QueryOptions {
  orderBy?: SortSpec;
  /** Stop after this many results (≤ limits.maxResults). */
  limit?: number;
}

export interface CommonBaseRepository<T> {
  create(data: T, options?: CreateOptions): Promise<Stored<T>>;
  getById(id: string): Promise<Stored<T> | null>;
  /** Bounded: throws RESULT_LIMIT_EXCEEDED above `limits.maxResults`; use `list()` to paginate. */
  getAll(): Promise<Array<Stored<T>>>;
  /** Shallow merge. Set a property to `undefined` to remove it. */
  update(id: string, data: Partial<T>): Promise<Stored<T>>;
  delete(id: string): Promise<void>;
  /** Bounded like getAll(). */
  query(filters: QueryFilter[], options?: QueryOptions): Promise<Array<Stored<T>>>;
  count(filters?: QueryFilter[]): Promise<number>;
  /** Cursor-based pagination. */
  list(options?: ListOptions): Promise<Page<Stored<T>>>;
  /** Full envelope (metadata + payload). */
  getEntity(id: string): Promise<CommonBaseEntity<T> | null>;
  /** Optional realtime extension (bounded by `limit`). */
  subscribe(options: ListOptions, listener: (event: SubscriptionEvent<Stored<T>>) => void, onError?: (e: CommonBaseError) => void): Unsubscribe;
}

export interface CloudToLocalSummary {
  cloudRecords: number;
  identical: number;
  missingLocally: number;
  cloudNewer: number;
  localNewerOrDiverged: number;
  localOnly: number;
  perCollection: Record<string, { cloud: number; missingLocally: number; cloudNewer: number; localNewerOrDiverged: number }>;
}

export type CloudImportStrategy = "NONE" | "MISSING_ONLY" | "MISSING_AND_NEWER";
export type LocalImportStrategy = "SKIP_EXISTING" | "KEEP_NEWER_REVISION" | "OVERWRITE";

export interface ImportReport {
  imported: number;
  skipped: number;
  failed: Array<{ collection: string; id: string; code: string }>;
}

// ------------------------------------------------------------------ client

type Listener = () => void;

/**
 * Main application-facing SDK. Repositories resolve the active adapter at call
 * time, so application code is identical in LOCAL and CLOUD modes. CLOUD
 * failures are surfaced, never silently redirected to LocalStorage.
 */
export class CommonBaseClient {
  readonly appId: string;
  readonly namespace: NamespaceManager;
  readonly schemas: SchemaRegistry;
  readonly local: LocalStorageAdapter;

  private readonly config: CommonBaseConfig;
  private readonly modes: StorageModeManager;
  private readonly journal: MigrationJournal;
  private readonly migration: MigrationManager;
  private readonly cloudFactory: CloudServicesFactory | null;
  private cloud: CloudServices | null = null;
  private cloudLoading: Promise<CloudServices> | null = null;
  private authorizationCache: AuthorizationResult | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private migrationAbort: AbortController | null = null;
  private listeners = new Set<Listener>();
  private disposers: Array<() => void> = [];
  private state: CommonBaseState;
  private readonly initialState: CommonBaseState;

  constructor(config: CommonBaseConfig) {
    this.config = config;
    this.namespace = new NamespaceManager(config.appId);
    this.appId = this.namespace.appId;
    this.schemas = new SchemaRegistry(config.schemaVersion ?? 1, config.schemas ?? {}, config.strictSchemas ?? false);
    this.local = new LocalStorageAdapter({ namespace: this.namespace, storage: config.storage ?? (() => getBrowserLocalStorage()) });
    this.modes = new StorageModeManager(this.local, this.namespace, {
      mode: config.defaultMode ?? "LOCAL",
      ...(config.localProfileId ? { profileId: config.localProfileId } : {}),
    });
    this.journal = new MigrationJournal(this.local, this.namespace, () => this.modes.profileId);
    this.cloudFactory = config.cloudServices ?? (config.firebase || config.firebaseApp ? firebaseCloudServices(config) : null);
    this.migration = new MigrationManager({
      namespace: this.namespace,
      local: this.local,
      localProfileId: () => this.modes.profileId,
      cloud: async () => (await this.ensureCloud()).adapter,
      schemas: this.schemas,
      journal: this.journal,
      authenticate: async () => this.requireUser().uid,
      authorize: async () => {
        await this.authorize();
      },
      retry: { retries: config.migration?.retries ?? 4, baseDelayMs: config.migration?.retryBaseDelayMs ?? 300 },
      cloudJournal: config.migration?.cloudJournal ?? true,
    });
    this.state = {
      ready: false,
      appId: this.appId,
      mode: "LOCAL",
      localProfileId: null,
      transitionInProgress: false,
      auth: { status: this.cloudFactory ? "unknown" : "unavailable", user: null },
      authorization: null,
      cloud: { configured: this.cloudFactory !== null, loaded: false, connection: "unknown", pendingWrites: 0 },
      local: { available: false, recordCount: 0, appBytes: 0, estimatedQuotaBytes: 0 },
      migration: null,
      isMigrating: false,
      lastMigration: null,
      lastError: null,
    };
    this.initialState = this.state;
  }

  /** Snapshot identical on server and during hydration (React `getServerSnapshot`). */
  getInitialState(): CommonBaseState {
    return this.initialState;
  }

  // ------------------------------------------------------------ state store

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): CommonBaseState {
    return this.state;
  }

  private setState(patch: Partial<CommonBaseState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  }

  private reportError(e: unknown): CommonBaseError {
    const err = normalizeError(e);
    this.setState({ lastError: { code: err.code, message: err.userMessage } });
    return err;
  }

  clearError(): void {
    this.setState({ lastError: null });
  }

  // ------------------------------------------------------------ lifecycle

  /** Browser-only initialization (idempotent). Called by the React provider after mount and lazily by repositories. */
  init(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    this.initPromise ??= this.doInit().catch((e) => {
      this.initPromise = null;
      throw e;
    });
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    const available = this.local.isAvailable();
    const settings = this.modes.load();
    this.migration.reloadFromJournal();
    this.disposers.push(this.migration.subscribe((s) => this.setState({ migration: s })));
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const on = () => this.setCloudPatch({ connection: "online" });
      const off = () => this.setCloudPatch({ connection: "offline" });
      window.addEventListener("online", on);
      window.addEventListener("offline", off);
      this.disposers.push(() => {
        window.removeEventListener("online", on);
        window.removeEventListener("offline", off);
      });
    }
    this.initialized = true;
    this.setState({
      ready: true,
      mode: settings.mode,
      localProfileId: settings.profileId,
      local: { ...this.state.local, available },
      migration: this.migration.getStatus(),
      lastMigration: available ? this.journal.lastResult() : null,
    });
    await this.refreshLocalStats();
    if (settings.mode === "CLOUD") {
      // Restore the cloud session; operations will require auth rather than fall back.
      try {
        const cloud = await this.ensureCloud();
        const user = await cloud.auth.ready();
        if (user && settings.cloudUid && user.uid !== settings.cloudUid) {
          this.setState({ lastError: { code: "AUTH_REQUIRED", message: "Signed in with a different account than the one cloud storage was enabled for." } });
        }
      } catch (e) {
        this.reportError(e);
      }
    }
  }

  dispose(): void {
    this.disposers.forEach((d) => d());
    this.disposers = [];
    this.listeners.clear();
  }

  private setCloudPatch(patch: Partial<CommonBaseState["cloud"]>): void {
    this.setState({ cloud: { ...this.state.cloud, ...patch } });
  }

  async refreshLocalStats(): Promise<void> {
    if (!this.local.isAvailable()) return;
    try {
      const usage = this.local.usage();
      const recordCount = await this.local.countAll(this.modes.profileId);
      this.setState({ local: { available: true, recordCount, appBytes: usage.appBytes, estimatedQuotaBytes: usage.estimatedQuotaBytes } });
    } catch {
      /* ignore */
    }
  }

  // ------------------------------------------------------------ cloud & auth

  /** Lazily loads cloud services (Firebase chunks are fetched only now). */
  async ensureCloud(): Promise<CloudServices> {
    if (this.cloud) return this.cloud;
    if (!this.cloudFactory) throw new CommonBaseError("CONFIG_INVALID", { message: "Cloud storage is not configured for this application" });
    this.cloudLoading ??= this.cloudFactory(this.namespace, {
      onPendingWritesChange: (n) => this.setCloudPatch({ pendingWrites: n }),
      onConnectivity: (online) => {
        const connection = online ? "online" : "offline";
        if (this.state.cloud.connection !== connection) this.setCloudPatch({ connection });
      },
    })
      .then(async (svc) => {
        this.cloud = svc;
        this.disposers.push(
          svc.auth.onChange((user) => {
            if (user?.uid !== this.authorizationCache?.uid) {
              this.authorizationCache = null;
              this.setState({ authorization: null });
            }
            this.setState({ auth: { status: user ? "signed-in" : "signed-out", user } });
          }),
        );
        const user = await svc.auth.ready();
        this.setState({ auth: { status: user ? "signed-in" : "signed-out", user }, cloud: { ...this.state.cloud, loaded: true } });
        return svc;
      })
      .catch((e) => {
        this.cloudLoading = null;
        throw normalizeError(e);
      });
    return this.cloudLoading;
  }

  private requireUser(): AuthUser {
    const user = this.cloud?.auth.currentUser() ?? null;
    if (!user) throw new CommonBaseError("AUTH_REQUIRED");
    return user;
  }

  /** Auth facade (loads cloud lazily). */
  get auth(): AuthProvider & { current(): AuthUser | null } {
    const withCloud = async <T>(fn: (a: AuthProvider) => Promise<T>): Promise<T> => {
      try {
        return await fn((await this.ensureCloud()).auth);
      } catch (e) {
        throw this.reportError(e);
      }
    };
    return {
      current: () => this.cloud?.auth.currentUser() ?? null,
      currentUser: () => this.cloud?.auth.currentUser() ?? null,
      ready: () => withCloud((a) => a.ready()),
      onChange: (cb) => {
        let unsub: (() => void) | null = null;
        let cancelled = false;
        void this.ensureCloud().then((c) => {
          if (!cancelled) unsub = c.auth.onChange(cb);
        });
        return () => {
          cancelled = true;
          unsub?.();
        };
      },
      signInWithEmail: (e, p) => withCloud((a) => a.signInWithEmail(e, p)),
      signUpWithEmail: (e, p) => withCloud((a) => a.signUpWithEmail(e, p)),
      signInWithGoogle: () => withCloud((a) => a.signInWithGoogle()),
      sendPasswordReset: (e) => withCloud((a) => a.sendPasswordReset(e)),
      signOut: async () => {
        await withCloud((a) => a.signOut());
        this.authorizationCache = null;
        this.setState({ authorization: null });
      },
    };
  }

  /**
   * Verifies (and caches per uid) the user's entitlement for this appId,
   * self-enrolling when the registry allows it. UX only — rules enforce it.
   */
  async authorize(options: { force?: boolean; enroll?: boolean } = {}): Promise<AuthorizationResult> {
    const cloud = await this.ensureCloud();
    const user = this.requireUser();
    if (!options.force && this.authorizationCache?.authorized && this.authorizationCache.uid === user.uid) return this.authorizationCache;
    try {
      const res = await cloud.authorization.ensure({ enroll: options.enroll ?? true });
      this.authorizationCache = res;
      this.setState({ authorization: res });
      return res;
    } catch (e) {
      const err = normalizeError(e);
      if (err.code === "APP_ACCESS_DENIED") {
        try {
          const res = await cloud.authorization.check();
          this.setState({ authorization: res });
        } catch {
          /* ignore */
        }
      }
      throw err;
    }
  }

  // ------------------------------------------------------------ adapter resolution

  private async resolve(): Promise<{ adapter: StorageAdapter; scope: Scope }> {
    await this.init();
    if (this.modes.mode === "LOCAL") {
      return { adapter: this.local, scope: { appId: this.appId, ownerId: this.modes.profileId } };
    }
    const cloud = await this.ensureCloud();
    const user = cloud.auth.currentUser();
    if (!user) throw new CommonBaseError("AUTH_REQUIRED", { message: "Cloud mode is active but no user is signed in" });
    await this.authorize();
    return { adapter: cloud.adapter, scope: { appId: this.appId, ownerId: user.uid } };
  }

  // ------------------------------------------------------------ repositories

  collection<T extends object = Record<string, unknown>>(name: string): CommonBaseRepository<T> {
    return new Repository<T>(this, name);
  }

  /** @internal used by Repository */
  async _run<R>(fn: (ctx: { adapter: StorageAdapter; scope: Scope }) => Promise<R>): Promise<R> {
    try {
      const ctx = await this.resolve();
      const r = await fn(ctx);
      if (ctx.adapter.mode === "LOCAL") void this.refreshLocalStats();
      return r;
    } catch (e) {
      throw this.reportError(e);
    }
  }

  /** @internal */
  _limits() {
    return {
      defaultPageSize: this.config.limits?.defaultPageSize ?? 50,
      maxPageSize: this.config.limits?.maxPageSize ?? 500,
      maxResults: this.config.limits?.maxResults ?? 2000,
    };
  }

  /** @internal Converts a stored envelope into an application object (upgrading old schemas). */
  _toStored<T>(entity: CommonBaseEntity): Stored<T> {
    const up = this.schemas.upgrade(entity.collection, entity.data as Record<string, unknown>, entity.schemaVersion);
    return { ...deserializeData<T>(up.data), id: entity.id };
  }

  /** @internal */
  _subscribe(collection: string, options: ListOptions, listener: (event: SubscriptionEvent<CommonBaseEntity>) => void, onError: (e: CommonBaseError) => void): Unsubscribe {
    let unsub: Unsubscribe | null = null;
    let cancelled = false;
    this.resolve()
      .then(({ adapter, scope }) => {
        if (cancelled) return;
        if (!adapter.subscribe) throw new CommonBaseError("INVALID_ARGUMENT", { message: "Subscriptions are not supported by this adapter" });
        const limits = this._limits();
        unsub = adapter.subscribe(
          scope,
          collection,
          { ...options, filters: normalizeFilters(options.filters), limit: clampLimit(options.limit, limits.defaultPageSize, limits.maxPageSize) },
          listener,
          (e) => onError(this.reportError(e)),
        );
      })
      .catch((e) => onError(this.reportError(e)));
    return () => {
      cancelled = true;
      unsub?.();
    };
  }

  // ------------------------------------------------------------ modes

  getStorageMode(): StorageMode {
    return this.state.ready ? this.modes.mode : "LOCAL";
  }

  /**
   * Explicit mode switch.
   * - "CLOUD": requires sign-in + app authorization, and either no local data,
   *   a completed migration of the current local snapshot, or
   *   `acknowledgeUnmigratedLocalData: true`. Prefer `migrateToCloud()`.
   * - "LOCAL": switches without importing cloud data (cloud data is never deleted).
   *   Use `switchToLocal()` to import cloud data first.
   */
  async setStorageMode(mode: StorageMode, options: { acknowledgeUnmigratedLocalData?: boolean } = {}): Promise<void> {
    await this.init();
    if (mode === this.modes.mode) return;
    if (mode === "LOCAL") {
      await this.switchToLocal({ importFromCloud: "NONE" });
      return;
    }
    await this.withTransition(async () => {
      await this.ensureCloud();
      const user = this.requireUser();
      await this.authorize();
      const localCount = await this.local.countAll(this.modes.profileId);
      const last = this.journal.lastResult();
      const snapshotMigrated = !!last && last.success && last.sourceSnapshotFingerprint === this.currentSnapshotFingerprint();
      if (localCount > 0 && !snapshotMigrated && !options.acknowledgeUnmigratedLocalData) {
        throw new CommonBaseError("MIGRATION_REQUIRED", { details: { localRecords: localCount } });
      }
      this.modes.commit("CLOUD", { cloudUid: user.uid });
      this.setState({ mode: "CLOUD" });
    });
  }

  private currentSnapshotFingerprint(): string {
    const refs = this.local.scanRecords(this.modes.profileId);
    return fingerprint(refs.map((r) => `${r.key}=${r.raw}`));
  }

  private async withTransition<T>(fn: () => Promise<T>): Promise<T> {
    this.setState({ transitionInProgress: true });
    try {
      return await this.modes.runTransition(fn);
    } catch (e) {
      throw this.reportError(e);
    } finally {
      this.setState({ transitionInProgress: false });
    }
  }

  // ------------------------------------------------------------ migration

  /** Dry run: summary for the confirmation dialog (requires sign-in). */
  async analyzeMigration(options: Pick<MigrationOptions, "conflictPolicy" | "resolutions"> = {}): Promise<MigrationPlanSummary> {
    await this.init();
    try {
      await this.ensureCloud();
      return await this.migration.analyze(options);
    } catch (e) {
      throw this.reportError(e);
    }
  }

  /**
   * LOCAL → CLOUD migration. The active mode switches to CLOUD only when every
   * record is migrated and verified (and `commitMode` is not false). On any
   * failure LOCAL stays active and local data is untouched.
   */
  async migrateToCloud(options: MigrationOptions = {}): Promise<MigrationResult> {
    await this.init();
    this.migrationAbort = new AbortController();
    const signal = options.signal ?? this.migrationAbort.signal;
    this.setState({ isMigrating: true, transitionInProgress: true, lastError: null });
    try {
      await this.ensureCloud();
      const result = await this.migration.migrate({
        ...options,
        signal,
        batchSize: options.batchSize ?? this.config.migration?.batchSize ?? 20,
      });
      if (result.success && options.commitMode !== false && this.modes.mode !== "CLOUD") {
        const user = this.requireUser();
        this.modes.commit("CLOUD", { cloudUid: user.uid });
        result.modeCommitted = true;
        this.setState({ mode: "CLOUD" });
      }
      this.setState({ lastMigration: result });
      if (!result.success && result.errorCode) this.setState({ lastError: { code: result.errorCode, message: result.errorMessage ?? "" } });
      return result;
    } catch (e) {
      throw this.reportError(e);
    } finally {
      this.migrationAbort = null;
      this.setState({ isMigrating: false, transitionInProgress: false });
      void this.refreshLocalStats();
    }
  }

  /** Stops pending batches. Already committed batches are NOT rolled back. */
  cancelMigration(): void {
    this.migrationAbort?.abort();
  }

  getMigrationStatus(): MigrationStatus {
    return (
      this.migration.getStatus() ?? {
        migrationId: "",
        phase: "INITIALIZING",
        totalRecords: 0,
        processedRecords: 0,
        migratedRecords: 0,
        skippedRecords: 0,
        failedRecords: 0,
        conflictRecords: 0,
        progressPercent: 0,
        phaseProgressPercent: 0,
      }
    );
  }

  getLastMigrationResult(): MigrationResult | null {
    return this.journal.lastResult();
  }

  /** JSON of the latest pre-migration backup, if one could be stored locally. */
  getMigrationBackup(): string | null {
    return this.journal.latestBackupRaw();
  }

  // ------------------------------------------------------------ CLOUD → LOCAL

  private async cloudContext(): Promise<{ cloud: CloudAdapter; scope: Scope }> {
    const svc = await this.ensureCloud();
    const user = this.requireUser();
    await this.authorize();
    return { cloud: svc.adapter, scope: { appId: this.appId, ownerId: user.uid } };
  }

  private async cloudCollections(cloud: CloudAdapter, scope: Scope): Promise<string[]> {
    const fromCloud = await cloud.listCollections(scope);
    return [...new Set([...fromCloud, ...this.schemas.collections()])].sort();
  }

  /** Compares cloud data with local data (reads every cloud record, paginated). */
  async analyzeCloudToLocal(): Promise<CloudToLocalSummary> {
    await this.init();
    try {
      const { cloud, scope } = await this.cloudContext();
      const localScope: Scope = { appId: this.appId, ownerId: this.modes.profileId };
      const summary: CloudToLocalSummary = { cloudRecords: 0, identical: 0, missingLocally: 0, cloudNewer: 0, localNewerOrDiverged: 0, localOnly: 0, perCollection: {} };
      const seen = new Set<string>();
      for (const collection of await this.cloudCollections(cloud, scope)) {
        const pc = (summary.perCollection[collection] = { cloud: 0, missingLocally: 0, cloudNewer: 0, localNewerOrDiverged: 0 });
        for await (const page of cloud.iterate(scope, collection)) {
          const locals = await this.local.getMany(localScope, collection, page.map((e) => e.id));
          for (const e of page) {
            seen.add(`${collection}/${e.id}`);
            pc.cloud++;
            summary.cloudRecords++;
            const l = locals.get(e.id);
            if (!l) {
              pc.missingLocally++;
              summary.missingLocally++;
            } else if (contentFingerprint(l) === contentFingerprint(e)) summary.identical++;
            else if (e.revision > l.revision) {
              pc.cloudNewer++;
              summary.cloudNewer++;
            } else {
              pc.localNewerOrDiverged++;
              summary.localNewerOrDiverged++;
            }
          }
        }
      }
      summary.localOnly = this.local.scanRecords(this.modes.profileId).filter((r) => !seen.has(`${r.collection}/${r.id}`)).length;
      return summary;
    } catch (e) {
      throw this.reportError(e);
    }
  }

  /**
   * Explicit CLOUD → LOCAL workflow. Optionally imports cloud records into
   * LocalStorage first (verified by read-back), then commits LOCAL.
   * Never deletes cloud records. Never overwrites local records unless
   * "MISSING_AND_NEWER" is chosen and the cloud revision is higher.
   */
  async switchToLocal(options: { importFromCloud: CloudImportStrategy }): Promise<ImportReport> {
    await this.init();
    return this.withTransition(async () => {
      const report: ImportReport = { imported: 0, skipped: 0, failed: [] };
      if (options.importFromCloud !== "NONE") {
        const { cloud, scope } = await this.cloudContext();
        const localScope: Scope = { appId: this.appId, ownerId: this.modes.profileId };
        for (const collection of await this.cloudCollections(cloud, scope)) {
          for await (const page of cloud.iterate(scope, collection)) {
            const locals = await this.local.getMany(localScope, collection, page.map((e) => e.id));
            const ops: WriteOp[] = [];
            for (const e of page) {
              const l = locals.get(e.id);
              const asLocal: CommonBaseEntity = { ...e, ownerId: localScope.ownerId };
              if (!l) ops.push({ entity: asLocal, expectedRevision: null });
              else if (options.importFromCloud === "MISSING_AND_NEWER" && e.revision > l.revision && contentFingerprint(l) !== contentFingerprint(e)) {
                ops.push({ entity: asLocal, expectedRevision: l.revision });
              } else report.skipped++;
            }
            await this.local.writeBatch(localScope, ops);
            // Verify by read-back before counting as imported.
            const back = await this.local.getMany(localScope, collection, ops.map((o) => o.entity.id));
            for (const o of ops) {
              const b = back.get(o.entity.id);
              if (b && contentFingerprint(b) === contentFingerprint(o.entity)) report.imported++;
              else report.failed.push({ collection, id: o.entity.id, code: "MIGRATION_VERIFICATION_FAILED" });
            }
          }
        }
        if (report.failed.length > 0) {
          throw new CommonBaseError("MIGRATION_VERIFICATION_FAILED", { details: { failed: report.failed.length } });
        }
      }
      this.modes.commit("LOCAL");
      this.setState({ mode: "LOCAL" });
      await this.refreshLocalStats();
      return report;
    });
  }

  // ------------------------------------------------------------ export / import

  /** Exports all records of the active profile (LOCAL) or account (CLOUD) as a validated backup file. */
  async exportData(source: StorageMode = "LOCAL"): Promise<BackupFile> {
    await this.init();
    try {
      const collections: BackupFile["collections"] = {};
      if (source === "LOCAL") {
        const scope: Scope = { appId: this.appId, ownerId: this.modes.profileId };
        for (const ref of this.local.scanRecords(this.modes.profileId)) {
          (collections[ref.collection] ??= []).push(this.local.parseRecord(ref, scope) as never);
        }
      } else {
        const { cloud, scope } = await this.cloudContext();
        for (const c of await this.cloudCollections(cloud, scope)) {
          for await (const page of cloud.iterate(scope, c)) (collections[c] ??= []).push(...(page as never[]));
        }
      }
      const recordCount = Object.values(collections).reduce((n, l) => n + l.length, 0);
      return {
        format: BACKUP_FORMAT,
        formatVersion: 1,
        appId: this.appId,
        exportedAt: new Date().toISOString(),
        source,
        recordCount,
        fingerprint: fingerprint(collections),
        collections,
      };
    } catch (e) {
      throw this.reportError(e);
    }
  }

  /** Restores a backup into LocalStorage after full validation (format, appId, fingerprint, envelopes). */
  async importLocalData(input: unknown, options: { strategy?: LocalImportStrategy } = {}): Promise<ImportReport> {
    await this.init();
    try {
      const raw = typeof input === "string" ? (JSON.parse(input) as unknown) : input;
      const parsed = backupSchema.safeParse(raw);
      if (!parsed.success) {
        throw new CommonBaseError("SCHEMA_VALIDATION_FAILED", { message: "Invalid backup file", details: { issues: formatValidationIssues(parsed.error) } });
      }
      const file = parsed.data;
      this.namespace.assertSameApp(file.appId);
      if (fingerprint(file.collections) !== file.fingerprint) {
        throw new CommonBaseError("SCHEMA_VALIDATION_FAILED", { message: "Backup fingerprint mismatch (file corrupted or modified)" });
      }
      const strategy = options.strategy ?? "SKIP_EXISTING";
      const scope: Scope = { appId: this.appId, ownerId: this.modes.profileId };
      const report: ImportReport = { imported: 0, skipped: 0, failed: [] };
      for (const [collection, entities] of Object.entries(file.collections)) {
        const existing = await this.local.getMany(scope, collection, entities.map((e) => e.id));
        const ops: WriteOp[] = [];
        for (const e of entities) {
          if (e.collection !== collection || e.appId !== this.appId) {
            report.failed.push({ collection, id: e.id, code: "APP_ACCESS_DENIED" });
            continue;
          }
          try {
            const up = this.schemas.upgrade(collection, e.data, e.schemaVersion);
            if (!up.readOnly) this.schemas.validate(collection, up.data);
          } catch (err) {
            report.failed.push({ collection, id: e.id, code: normalizeError(err).code });
            continue;
          }
          const entity = { ...(e as CommonBaseEntity), ownerId: scope.ownerId };
          const cur = existing.get(e.id);
          if (!cur) ops.push({ entity, expectedRevision: null });
          else if (strategy === "OVERWRITE" || (strategy === "KEEP_NEWER_REVISION" && e.revision > cur.revision)) ops.push({ entity, expectedRevision: "any" });
          else report.skipped++;
        }
        for (let i = 0; i < ops.length; i += 100) {
          const chunk = ops.slice(i, i + 100);
          await this.local.writeBatch(scope, chunk);
          report.imported += chunk.length;
        }
      }
      await this.refreshLocalStats();
      return report;
    } catch (e) {
      throw this.reportError(e);
    }
  }

  getLocalUsage() {
    return this.local.usage();
  }
}

// ------------------------------------------------------------------ repository

function generateId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID().replace(/-/g, "");
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

function stripId<T extends object>(data: T): Record<string, unknown> {
  const { id: _id, ...rest } = data as Record<string, unknown>;
  void _id;
  return rest;
}

class Repository<T extends object> implements CommonBaseRepository<T> {
  constructor(
    private readonly client: CommonBaseClient,
    private readonly name: string,
  ) {
    client.namespace.localCollectionPrefix("x", name); // validates the collection name eagerly
  }

  private prepare(payload: Record<string, unknown>): { data: Record<string, unknown>; version: number } {
    const validated = this.client.schemas.validate<Record<string, unknown>>(this.name, payload);
    return { data: serializeData(validated), version: this.client.schemas.versionOf(this.name) };
  }

  async create(data: T, options: CreateOptions = {}): Promise<Stored<T>> {
    if (typeof data !== "object" || data === null) throw new CommonBaseError("INVALID_ARGUMENT", { message: "data must be an object" });
    const candidate = options.id ?? (typeof (data as { id?: unknown }).id === "string" ? (data as { id: string }).id : undefined);
    const id = candidate ?? generateId();
    assertObjectId(id);
    const { data: payload, version } = this.prepare(stripId(data));
    return this.client._run(async ({ adapter, scope }) => {
      const now = new Date().toISOString();
      const entity: CommonBaseEntity = {
        id,
        appId: scope.appId,
        ownerId: scope.ownerId,
        collection: this.name,
        schemaVersion: version,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        data: payload,
      };
      await adapter.put(scope, { entity, expectedRevision: null });
      return this.client._toStored<T>(entity);
    });
  }

  async getById(id: string): Promise<Stored<T> | null> {
    if (!OBJECT_ID_PATTERN.test(id)) return null;
    return this.client._run(async ({ adapter, scope }) => {
      const e = await adapter.get(scope, this.name, id);
      return e ? this.client._toStored<T>(e) : null;
    });
  }

  async getEntity(id: string): Promise<CommonBaseEntity<T> | null> {
    assertObjectId(id);
    return this.client._run(async ({ adapter, scope }) => {
      const e = await adapter.get(scope, this.name, id);
      if (!e) return null;
      const up = this.client.schemas.upgrade(this.name, e.data as Record<string, unknown>, e.schemaVersion);
      return { ...e, schemaVersion: up.version, data: deserializeData<T>(up.data) };
    });
  }

  async update(id: string, patch: Partial<T>): Promise<Stored<T>> {
    assertObjectId(id);
    if (typeof patch !== "object" || patch === null) throw new CommonBaseError("INVALID_ARGUMENT", { message: "patch must be an object" });
    if ("id" in patch && (patch as { id?: unknown }).id !== undefined && (patch as { id?: unknown }).id !== id) {
      throw new CommonBaseError("INVALID_ARGUMENT", { message: "The id of a record cannot be changed" });
    }
    return this.client._run(async ({ adapter, scope }) => {
      const current = await adapter.get(scope, this.name, id);
      if (!current) throw new CommonBaseError("NOT_FOUND", { details: { collection: this.name, id } });
      const up = this.client.schemas.upgrade(this.name, current.data as Record<string, unknown>, current.schemaVersion);
      if (up.readOnly) {
        throw new CommonBaseError("UNSUPPORTED_SCHEMA_VERSION", { details: { collection: this.name, id, schemaVersion: current.schemaVersion } });
      }
      const merged = { ...deserializeData<Record<string, unknown>>(up.data), ...stripId(patch) };
      const { data, version } = this.prepare(merged);
      const entity: CommonBaseEntity = {
        ...current,
        schemaVersion: version,
        revision: current.revision + 1,
        updatedAt: new Date().toISOString(),
        data,
      };
      delete entity.migrationId;
      await adapter.put(scope, { entity, expectedRevision: current.revision });
      return this.client._toStored<T>(entity);
    });
  }

  async delete(id: string): Promise<void> {
    assertObjectId(id);
    await this.client._run(({ adapter, scope }) => adapter.delete(scope, this.name, id));
  }

  async list(options: ListOptions = {}): Promise<Page<Stored<T>>> {
    const limits = this.client._limits();
    const normalized = {
      ...options,
      filters: normalizeFilters(options.filters),
      orderBy: normalizeSort(options.orderBy),
      limit: clampLimit(options.limit, limits.defaultPageSize, limits.maxPageSize),
    };
    return this.client._run(async ({ adapter, scope }) => {
      const page = await adapter.list(scope, this.name, normalized);
      return { items: page.items.map((e) => this.client._toStored<T>(e)), nextCursor: page.nextCursor };
    });
  }

  async query(filters: QueryFilter[], options: QueryOptions = {}): Promise<Array<Stored<T>>> {
    const limits = this.client._limits();
    const max = options.limit !== undefined ? Math.min(options.limit, limits.maxResults) : limits.maxResults;
    const out: Array<Stored<T>> = [];
    let cursor: string | null = null;
    do {
      const want = options.limit !== undefined ? max - out.length : limits.maxPageSize;
      const page: Page<Stored<T>> = await this.list({
        filters,
        ...(options.orderBy ? { orderBy: options.orderBy } : {}),
        limit: Math.min(limits.maxPageSize, Math.max(1, want)),
        cursor,
      });
      out.push(...page.items);
      cursor = page.nextCursor;
      if (options.limit !== undefined && out.length >= max) return out.slice(0, max);
      if (out.length > max) {
        throw new CommonBaseError("RESULT_LIMIT_EXCEEDED", {
          message: `More than ${max} records match; use list() with pagination`,
          details: { collection: this.name, maxResults: max },
        });
      }
    } while (cursor);
    return out;
  }

  getAll(): Promise<Array<Stored<T>>> {
    return this.query([]);
  }

  async count(filters: QueryFilter[] = []): Promise<number> {
    const normalized = normalizeFilters(filters);
    return this.client._run(({ adapter, scope }) => adapter.count(scope, this.name, normalized));
  }

  subscribe(options: ListOptions, listener: (event: SubscriptionEvent<Stored<T>>) => void, onError: (e: CommonBaseError) => void = () => {}): Unsubscribe {
    return this.client._subscribe(
      this.name,
      options,
      (ev) => {
        try {
          listener({ ...ev, items: ev.items.map((e) => this.client._toStored<T>(e)) });
        } catch (e) {
          onError(normalizeError(e));
        }
      },
      onError,
    );
  }
}

export function isAuthError(e: unknown): boolean {
  return isCommonBaseError(e, "AUTH_REQUIRED");
}

/** Factory used by applications. Safe to call during SSR (touches no browser API until `init()`). */
export function createCommonBase(config: CommonBaseConfig): CommonBaseClient {
  return new CommonBaseClient(config);
}
