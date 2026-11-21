import type { User } from "firebase/auth";
import { CommonBaseError, normalizeError } from "../core/ErrorHandler.js";
import type { FirebaseRuntime } from "./firebaseRuntime.js";

export interface AuthUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  emailVerified: boolean;
  providerIds: string[];
}

export type AuthStatus = "unknown" | "signed-out" | "signed-in";

function toAuthUser(u: User): AuthUser {
  return {
    uid: u.uid,
    email: u.email,
    displayName: u.displayName,
    emailVerified: u.emailVerified,
    providerIds: u.providerData.map((p) => p.providerId),
  };
}

/**
 * Thin wrapper around Firebase Authentication. Session persistence uses
 * IndexedDB/session storage (configured in firebaseRuntime) — never LocalStorage,
 * and the framework itself never stores tokens.
 */
export class AuthenticationManager {
  constructor(private readonly rt: FirebaseRuntime) {}

  get firebaseUser(): User | null {
    return this.rt.auth.currentUser;
  }

  currentUser(): AuthUser | null {
    const u = this.rt.auth.currentUser;
    return u ? toAuthUser(u) : null;
  }

  /** Resolves once Firebase restored any persisted session. */
  async ready(): Promise<AuthUser | null> {
    await this.rt.auth.authStateReady();
    return this.currentUser();
  }

  onChange(cb: (user: AuthUser | null) => void): () => void {
    return this.rt.authSdk.onAuthStateChanged(this.rt.auth, (u) => cb(u ? toAuthUser(u) : null));
  }

  requireUser(): User {
    const u = this.rt.auth.currentUser;
    if (!u) throw new CommonBaseError("AUTH_REQUIRED");
    return u;
  }

  async signInWithEmail(email: string, password: string): Promise<AuthUser> {
    try {
      const cred = await this.rt.authSdk.signInWithEmailAndPassword(this.rt.auth, email, password);
      return toAuthUser(cred.user);
    } catch (e) {
      throw this.authError(e);
    }
  }

  async signUpWithEmail(email: string, password: string): Promise<AuthUser> {
    try {
      const cred = await this.rt.authSdk.createUserWithEmailAndPassword(this.rt.auth, email, password);
      return toAuthUser(cred.user);
    } catch (e) {
      throw this.authError(e);
    }
  }

  async signInWithGoogle(): Promise<AuthUser> {
    try {
      const provider = new this.rt.authSdk.GoogleAuthProvider();
      const cred = await this.rt.authSdk.signInWithPopup(this.rt.auth, provider);
      return toAuthUser(cred.user);
    } catch (e) {
      throw this.authError(e);
    }
  }

  async sendPasswordReset(email: string): Promise<void> {
    try {
      await this.rt.authSdk.sendPasswordResetEmail(this.rt.auth, email);
    } catch (e) {
      throw this.authError(e);
    }
  }

  async signOut(): Promise<void> {
    await this.rt.authSdk.signOut(this.rt.auth);
  }

  /** Returns verified token claims (refreshing the token when `forceRefresh`). */
  async claims(forceRefresh = false): Promise<Record<string, unknown>> {
    const u = this.requireUser();
    const res = await u.getIdTokenResult(forceRefresh);
    return res.claims as Record<string, unknown>;
  }

  private authError(e: unknown): CommonBaseError {
    const code = typeof e === "object" && e && "code" in e ? String((e as { code: unknown }).code) : "";
    const friendly: Record<string, string> = {
      "auth/invalid-credential": "Incorrect email or password.",
      "auth/wrong-password": "Incorrect email or password.",
      "auth/user-not-found": "Incorrect email or password.",
      "auth/email-already-in-use": "An account already exists with this email.",
      "auth/weak-password": "The password is too weak (min. 6 characters).",
      "auth/invalid-email": "The email address is invalid.",
      "auth/popup-closed-by-user": "Sign-in was cancelled.",
      "auth/too-many-requests": "Too many attempts. Try again later.",
    };
    const base = normalizeError(e, { operation: "auth" });
    return new CommonBaseError(base.code === "UNKNOWN" ? "AUTH_REQUIRED" : base.code, {
      message: base.message,
      userMessage: friendly[code] ?? base.userMessage,
      details: base.details,
      cause: e,
      retryable: base.retryable,
    });
  }
}
