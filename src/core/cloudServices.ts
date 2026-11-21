import type { AppAuthorization, AuthorizationResult } from "../auth/AppAuthorization.js";
import type { AuthUser } from "../auth/AuthenticationManager.js";
import type { CloudConfig } from "../auth/firebaseRuntime.js";
import type { CommonBaseEntity } from "../types/entity.js";
import type { Scope, StorageAdapter } from "../types/storage.js";
import type { NamespaceManager } from "./NamespaceManager.js";

/** Cloud adapter contract used by the client (FirestoreAdapter satisfies it). */
export interface CloudAdapter extends StorageAdapter {
  readonly pendingWrites: number;
  listCollections(scope: Scope): Promise<string[]>;
  iterate(scope: Scope, collection: string, pageSize?: number): AsyncGenerator<CommonBaseEntity[]>;
  writeMigrationJob?(uid: string, migrationId: string, job: Record<string, unknown>): Promise<void>;
}

export interface AuthProvider {
  currentUser(): AuthUser | null;
  ready(): Promise<AuthUser | null>;
  onChange(cb: (user: AuthUser | null) => void): () => void;
  signInWithEmail(email: string, password: string): Promise<AuthUser>;
  signUpWithEmail(email: string, password: string): Promise<AuthUser>;
  signInWithGoogle(): Promise<AuthUser>;
  sendPasswordReset(email: string): Promise<void>;
  signOut(): Promise<void>;
}

export interface AuthorizationProvider {
  check(forceRefreshToken?: boolean): Promise<AuthorizationResult>;
  ensure(opts?: { enroll?: boolean }): Promise<AuthorizationResult>;
}

export interface CloudServices {
  adapter: CloudAdapter;
  auth: AuthProvider;
  authorization: AuthorizationProvider;
}

export interface CloudHooks {
  onPendingWritesChange(n: number): void;
  onConnectivity(online: boolean): void;
}

/** Factory signature; override in tests or to plug a different backend. */
export type CloudServicesFactory = (ns: NamespaceManager, hooks: CloudHooks) => Promise<CloudServices>;

/** Default production factory: lazily loads Firebase (dynamic import). */
export function firebaseCloudServices(cfg: CloudConfig): CloudServicesFactory {
  return async (ns, hooks) => {
    const [{ loadFirebaseRuntime }, { AuthenticationManager }, { AppAuthorization: AppAuthorizationImpl }, { FirestoreAdapter }] = await Promise.all([
      import("../auth/firebaseRuntime.js"),
      import("../auth/AuthenticationManager.js"),
      import("../auth/AppAuthorization.js"),
      import("../adapters/FirestoreAdapter.js"),
    ]);
    const rt = await loadFirebaseRuntime(cfg);
    const auth = new AuthenticationManager(rt);
    const authz: AppAuthorization = new AppAuthorizationImpl(rt, ns, {
      ...(cfg.appsClaim ? { appsClaim: cfg.appsClaim } : {}),
      ...(cfg.allowSelfEnrollment !== undefined ? { allowSelfEnrollment: cfg.allowSelfEnrollment } : {}),
    });
    const adapter = new FirestoreAdapter({
      sdk: rt.firestoreSdk,
      db: rt.db,
      namespace: ns,
      ...(cfg.writeTimeoutMs ? { writeTimeoutMs: cfg.writeTimeoutMs } : {}),
      onPendingWritesChange: hooks.onPendingWritesChange,
      onConnectivity: hooks.onConnectivity,
    });
    return {
      adapter,
      auth,
      authorization: {
        check: (force) => authz.check(auth.requireUser(), force),
        ensure: (opts) => authz.ensure(auth.requireUser(), opts),
      },
    };
  };
}
