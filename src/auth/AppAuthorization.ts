import type { User } from "firebase/auth";
import { CommonBaseError, normalizeError } from "../core/ErrorHandler.js";
import type { NamespaceManager } from "../core/NamespaceManager.js";
import type { FirebaseRuntime } from "./firebaseRuntime.js";

export type AuthorizationSource = "claim" | "membership" | "none";

export interface AuthorizationResult {
  appId: string;
  uid: string;
  authorized: boolean;
  source: AuthorizationSource;
  /** "active" | "disabled" | "unregistered" */
  appStatus: "active" | "disabled" | "unregistered";
  /** True when the app registry allows users to enroll themselves. */
  selfEnrollmentAvailable: boolean;
  reason?: string;
  checkedAt: string;
}

/**
 * App Access Registry client.
 *
 *   applications/{appId}                 { status: "active"|"disabled", selfEnrollment: bool, name }  — admin-managed
 *   applications/{appId}/members/{uid}   { uid, status: "active"|"suspended", role, source, enrolledAt } — admin-managed
 *                                         (self-created only if the registry allows selfEnrollment)
 *   custom claim  cbApps: ["planner", …]  — set by a trusted backend with the Admin SDK
 *
 * IMPORTANT: this client-side check only drives the UX. The security boundary
 * is firestore.rules, which re-verifies the same entitlements on every request.
 */
export class AppAuthorization {
  constructor(
    private readonly rt: FirebaseRuntime,
    private readonly ns: NamespaceManager,
    private readonly opts: { appsClaim?: string; allowSelfEnrollment?: boolean } = {},
  ) {}

  private get claimName(): string {
    return this.opts.appsClaim ?? "cbApps";
  }

  async check(user: User, forceRefreshToken = false): Promise<AuthorizationResult> {
    const fs = this.rt.firestoreSdk;
    const base = { appId: this.ns.appId, uid: user.uid, checkedAt: new Date().toISOString() };
    try {
      const appSnap = await fs.getDocFromServer(fs.doc(this.rt.db, this.ns.cloudAppDocPath()));
      if (!appSnap.exists()) {
        return { ...base, authorized: false, source: "none", appStatus: "unregistered", selfEnrollmentAvailable: false, reason: "Application is not registered in the CommonBase App Access Registry" };
      }
      const app = appSnap.data();
      const appStatus = app.status === "active" ? "active" : "disabled";
      const selfEnrollmentAvailable = appStatus === "active" && app.selfEnrollment === true;
      if (appStatus !== "active") {
        return { ...base, authorized: false, source: "none", appStatus, selfEnrollmentAvailable: false, reason: "Application is disabled" };
      }
      const token = await user.getIdTokenResult(forceRefreshToken);
      const claim = token.claims[this.claimName];
      if (Array.isArray(claim) && claim.includes(this.ns.appId)) {
        return { ...base, authorized: true, source: "claim", appStatus, selfEnrollmentAvailable };
      }
      const memberSnap = await fs.getDocFromServer(fs.doc(this.rt.db, this.ns.cloudMemberDocPath(user.uid)));
      if (memberSnap.exists() && memberSnap.data().status === "active") {
        return { ...base, authorized: true, source: "membership", appStatus, selfEnrollmentAvailable };
      }
      return {
        ...base,
        authorized: false,
        source: "none",
        appStatus,
        selfEnrollmentAvailable,
        reason: memberSnap.exists() ? "Membership is suspended" : "No entitlement for this application",
      };
    } catch (e) {
      throw normalizeError(e, { operation: "authorization.check" });
    }
  }

  /** Self-enrollment — only succeeds when the admin-managed registry sets `selfEnrollment: true` (rules-enforced). */
  async enroll(user: User): Promise<void> {
    if (this.opts.allowSelfEnrollment === false) {
      throw new CommonBaseError("APP_ACCESS_DENIED", { message: "Self-enrollment is disabled by configuration" });
    }
    const fs = this.rt.firestoreSdk;
    try {
      await fs.setDoc(fs.doc(this.rt.db, this.ns.cloudMemberDocPath(user.uid)), {
        uid: user.uid,
        status: "active",
        role: "user",
        source: "self",
        enrolledAt: fs.serverTimestamp(),
      });
    } catch (e) {
      const err = normalizeError(e, { operation: "authorization.enroll" });
      if (err.code === "PERMISSION_DENIED") throw new CommonBaseError("APP_ACCESS_DENIED", { cause: e, message: "Self-enrollment rejected by security rules" });
      throw err;
    }
  }

  /** check → optional self-enrollment → re-check. Throws APP_ACCESS_DENIED if still unauthorized. */
  async ensure(user: User, opts: { enroll?: boolean } = {}): Promise<AuthorizationResult> {
    let res = await this.check(user);
    if (!res.authorized && res.selfEnrollmentAvailable && opts.enroll !== false && this.opts.allowSelfEnrollment !== false) {
      await this.enroll(user);
      res = await this.check(user);
    }
    if (!res.authorized) {
      throw new CommonBaseError("APP_ACCESS_DENIED", { message: res.reason ?? "Not authorized", details: { appId: res.appId, appStatus: res.appStatus } });
    }
    return res;
  }
}
