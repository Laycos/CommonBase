/**
 * Trusted, server-only helpers for the App Access Registry (Firebase Admin SDK).
 *
 * NEVER import this entry point from client components. It is meant for:
 *  - operator scripts (scripts/commonbase-admin.mjs),
 *  - an optional Vercel serverless route handler (see docs/VERCEL_DEPLOYMENT.md),
 * running with service-account credentials provided through server-side
 * environment variables only.
 */
import type { App } from "firebase-admin/app";

const APP_ID = /^[a-z][a-z0-9-]{1,47}$/;

export interface AdminContext {
  app: App;
  /** Firestore database id (default "commonbase"). */
  databaseId?: string;
  /** Custom claim holding authorized appIds (default "cbApps"). */
  appsClaim?: string;
}

function assertAppId(appId: string): void {
  if (!APP_ID.test(appId)) throw new Error(`Invalid appId "${appId}"`);
}

async function db(ctx: AdminContext) {
  const { getFirestore } = await import("firebase-admin/firestore");
  return getFirestore(ctx.app, ctx.databaseId ?? "commonbase");
}

/** Registers (or updates) an application in the registry. */
export async function registerApplication(
  ctx: AdminContext,
  appId: string,
  options: { name?: string; status?: "active" | "disabled"; selfEnrollment?: boolean } = {},
): Promise<void> {
  assertAppId(appId);
  const { FieldValue } = await import("firebase-admin/firestore");
  await (await db(ctx)).doc(`applications/${appId}`).set(
    {
      appId,
      name: options.name ?? appId,
      status: options.status ?? "active",
      selfEnrollment: options.selfEnrollment ?? false,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
}

/** Grants a user access to an application (membership document). */
export async function grantAppAccess(ctx: AdminContext, appId: string, uid: string, role: "user" | "admin" = "user"): Promise<void> {
  assertAppId(appId);
  const { FieldValue } = await import("firebase-admin/firestore");
  await (await db(ctx)).doc(`applications/${appId}/members/${uid}`).set({
    uid,
    status: "active",
    role,
    source: "admin",
    enrolledAt: FieldValue.serverTimestamp(),
  });
}

/** Suspends access (keeps the user's data; rules deny all reads/writes). */
export async function suspendAppAccess(ctx: AdminContext, appId: string, uid: string): Promise<void> {
  assertAppId(appId);
  await (await db(ctx)).doc(`applications/${appId}/members/${uid}`).set({ status: "suspended" }, { merge: true });
}

/**
 * Sets the custom claim listing authorized apps (alternative to membership
 * documents; avoids a rules `get()` per request). Users must refresh their ID
 * token (sign in again or `getIdToken(true)`) to see the change.
 */
export async function setAppClaims(ctx: AdminContext, uid: string, appIds: string[]): Promise<void> {
  appIds.forEach(assertAppId);
  const { getAuth } = await import("firebase-admin/auth");
  const auth = getAuth(ctx.app);
  const user = await auth.getUser(uid);
  await auth.setCustomUserClaims(uid, { ...(user.customClaims ?? {}), [ctx.appsClaim ?? "cbApps"]: [...new Set(appIds)].sort() });
}

export interface EntitlementPolicy {
  /** Decide whether `uid` may join `appId` (e.g. check a subscription/billing record). */
  canEnroll(input: { appId: string; uid: string; email?: string; emailVerified: boolean }): Promise<boolean> | boolean;
}

/**
 * Optional serverless endpoint (Next.js App Router / any Fetch-API runtime):
 *
 *   // app/api/commonbase/enroll/route.ts
 *   export const POST = createEnrollmentHandler(ctx, { canEnroll: async ({ emailVerified }) => emailVerified });
 *
 * Client calls it with `Authorization: Bearer <Firebase ID token>` and JSON `{ "appId": "planner" }`.
 */
export function createEnrollmentHandler(ctx: AdminContext, policy: EntitlementPolicy, allowedAppIds?: readonly string[]) {
  return async (req: Request): Promise<Response> => {
    try {
      const authz = req.headers.get("authorization") ?? "";
      const token = authz.startsWith("Bearer ") ? authz.slice(7) : "";
      if (!token) return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 });
      const body = (await req.json().catch(() => ({}))) as { appId?: unknown };
      const appId = typeof body.appId === "string" ? body.appId : "";
      if (!APP_ID.test(appId) || (allowedAppIds && !allowedAppIds.includes(appId))) {
        return Response.json({ error: "INVALID_ARGUMENT" }, { status: 400 });
      }
      const { getAuth } = await import("firebase-admin/auth");
      const decoded = await getAuth(ctx.app).verifyIdToken(token, true);
      const ok = await policy.canEnroll({
        appId,
        uid: decoded.uid,
        ...(decoded.email ? { email: decoded.email } : {}),
        emailVerified: decoded.email_verified === true,
      });
      if (!ok) return Response.json({ error: "APP_ACCESS_DENIED" }, { status: 403 });
      const appDoc = await (await db(ctx)).doc(`applications/${appId}`).get();
      if (!appDoc.exists || appDoc.get("status") !== "active") return Response.json({ error: "APP_ACCESS_DENIED" }, { status: 403 });
      await grantAppAccess(ctx, appId, decoded.uid);
      return Response.json({ ok: true, appId });
    } catch {
      return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 });
    }
  };
}
