import type { FirebaseApp, FirebaseOptions } from "firebase/app";
import type { Auth } from "firebase/auth";
import type { Firestore } from "firebase/firestore";
import { CommonBaseError, normalizeError } from "../core/ErrorHandler.js";
import type { FirestoreSdk } from "../adapters/FirestoreAdapter.js";

export type AuthSdk = typeof import("firebase/auth");

export interface CloudConfig {
  /** Public Firebase web config for the shared CommonBase project (never hardcoded in the SDK). */
  firebase?: FirebaseOptions;
  /** Alternatively, reuse an already initialized FirebaseApp. */
  firebaseApp?: FirebaseApp;
  /** Firestore database ID. Defaults to "commonbase"; use "(default)" if the project has no named database. */
  firestoreDatabaseId?: string;
  /** Enables Firestore persistent (IndexedDB) cache. Off by default; see docs/TECHNICAL_SPEC.md#offline. */
  offlinePersistence?: boolean;
  /** Auth session persistence. Never LocalStorage. Default "indexedDB". */
  authPersistence?: "indexedDB" | "session" | "memory";
  /** Connect to local emulators (development/tests only). */
  emulators?: { firestore?: { host: string; port: number }; auth?: { url: string } };
  /** Custom-claim name holding the list of authorized appIds. Default "cbApps". */
  appsClaim?: string;
  /** Allow the UI to self-enroll when the app registry has `selfEnrollment: true`. Default true. */
  allowSelfEnrollment?: boolean;
  /** Ms to wait for server acknowledgement of writes. Default 20000. */
  writeTimeoutMs?: number;
}

export interface FirebaseRuntime {
  app: FirebaseApp;
  auth: Auth;
  db: Firestore;
  authSdk: AuthSdk;
  firestoreSdk: FirestoreSdk;
}

export const DEFAULT_DATABASE_ID = "commonbase";
const APP_NAME = "n4a-commonbase";

export function validateCloudConfig(cfg: CloudConfig | undefined): asserts cfg is CloudConfig {
  if (!cfg || (!cfg.firebase && !cfg.firebaseApp)) {
    throw new CommonBaseError("CONFIG_INVALID", { message: "Cloud mode requires `firebase` options or a `firebaseApp`" });
  }
  if (cfg.firebase) {
    for (const k of ["apiKey", "projectId", "authDomain", "appId"] as const) {
      if (!cfg.firebase[k]) throw new CommonBaseError("CONFIG_INVALID", { message: `Firebase config is missing "${k}"` });
    }
  }
  const dbId = cfg.firestoreDatabaseId ?? DEFAULT_DATABASE_ID;
  if (dbId !== "(default)" && !/^[a-z][a-z0-9-]{2,62}$/.test(dbId)) {
    throw new CommonBaseError("CONFIG_INVALID", { message: `Invalid Firestore database id "${dbId}"` });
  }
}

/**
 * Lazily loads the Firebase modular SDK (dynamic imports → separate chunks,
 * nothing is downloaded while an app stays in LOCAL mode).
 */
export async function loadFirebaseRuntime(cfg: CloudConfig): Promise<FirebaseRuntime> {
  validateCloudConfig(cfg);
  if (typeof window === "undefined" && !cfg.emulators) {
    throw new CommonBaseError("FIREBASE_UNAVAILABLE", { message: "Cloud mode is only available in the browser runtime" });
  }
  try {
    const [appSdk, authSdk, firestoreSdk] = await Promise.all([import("firebase/app"), import("firebase/auth"), import("firebase/firestore")]);
    const app =
      cfg.firebaseApp ?? appSdk.getApps().find((a) => a.name === APP_NAME) ?? appSdk.initializeApp(cfg.firebase!, APP_NAME);

    let auth: Auth;
    try {
      const persistence =
        cfg.authPersistence === "memory"
          ? [authSdk.inMemoryPersistence]
          : cfg.authPersistence === "session"
            ? [authSdk.browserSessionPersistence]
            : [authSdk.indexedDBLocalPersistence, authSdk.browserSessionPersistence, authSdk.inMemoryPersistence];
      auth = authSdk.initializeAuth(app, {
        persistence,
        ...(typeof window !== "undefined" ? { popupRedirectResolver: authSdk.browserPopupRedirectResolver } : {}),
      });
      if (cfg.emulators?.auth) authSdk.connectAuthEmulator(auth, cfg.emulators.auth.url, { disableWarnings: true });
    } catch {
      auth = authSdk.getAuth(app);
    }

    const dbId = cfg.firestoreDatabaseId ?? DEFAULT_DATABASE_ID;
    let db: Firestore;
    try {
      db = firestoreSdk.initializeFirestore(
        app,
        cfg.offlinePersistence && typeof window !== "undefined"
          ? { localCache: firestoreSdk.persistentLocalCache({ tabManager: firestoreSdk.persistentMultipleTabManager() }) }
          : { localCache: firestoreSdk.memoryLocalCache() },
        dbId,
      );
      if (cfg.emulators?.firestore) firestoreSdk.connectFirestoreEmulator(db, cfg.emulators.firestore.host, cfg.emulators.firestore.port);
    } catch {
      db = firestoreSdk.getFirestore(app, dbId);
    }
    return { app, auth, db, authSdk, firestoreSdk };
  } catch (e) {
    if (e instanceof CommonBaseError) throw e;
    throw new CommonBaseError("FIREBASE_UNAVAILABLE", {
      message: `Failed to load Firebase: ${normalizeError(e).message}`,
      cause: e,
    });
  }
}
