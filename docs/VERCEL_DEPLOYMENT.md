# Vercel Deployment

CommonBase runs entirely in the browser, so each N4A app deploys as an ordinary Next.js project. The
framework itself needs no server, cron job, filesystem or long-running process.

## Per-app setup
1. Import the app repository in Vercel (one project per app; separate domains recommended).
2. Environment variables (Production + Preview):
   | Variable | Value |
   |---|---|
   | `NEXT_PUBLIC_FIREBASE_API_KEY` / `_AUTH_DOMAIN` / `_PROJECT_ID` / `_APP_ID` | Public web config of the shared CommonBase project (`commonbase-41489`, see `examples/planner-demo/.env.example`) |
   | `NEXT_PUBLIC_COMMONBASE_DATABASE_ID` | `(default)` |
3. Add the production and preview domains to **Firebase Auth → Authorized domains**.
4. Deploy. Pages using CommonBase prerender statically: storage access happens only after hydration.

## What not to do
- Don't put service-account JSON in `NEXT_PUBLIC_*` variables or import `@n4a/commonbase/server` from client code.
- Don't rely on the Vercel filesystem: nothing in CommonBase writes to it.
- Don't deploy Firestore rules from app repositories. Rules are central (FIREBASE_SETUP.md).

## Optional: trusted enrollment endpoint (serverless)
For apps where access depends on a subscription or another business rule:

```ts
// app/api/commonbase/enroll/route.ts   (server-only)
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { createEnrollmentHandler } from "@n4a/commonbase/server";

export const runtime = "nodejs";
const app = getApps()[0] ?? initializeApp({ credential: cert(JSON.parse(process.env.COMMONBASE_SERVICE_ACCOUNT!)) });

export const POST = createEnrollmentHandler(
  { app, databaseId: "(default)" },
  { canEnroll: async ({ uid, emailVerified }) => emailVerified && (await hasActiveSubscription(uid)) },
  ["planner"],                        // this deployment may only enroll into its own app
);
```
- `COMMONBASE_SERVICE_ACCOUNT` is a **server-side encrypted** env variable (not `NEXT_PUBLIC_`).
- The client calls it with `Authorization: Bearer ${await user.getIdToken()}` and `{ "appId": "planner" }`,
  then `commonBase.authorize({ force: true })`.
- The handler verifies the ID token (with revocation check), the app registry status and your policy,
  then writes the membership with the Admin SDK.

## Caching and headers
- Nothing user-specific is rendered on the server, so static pages can be cached at the edge.
- Recommended security headers: a strict `Content-Security-Policy` (LocalStorage data can be read by any
  script on the origin), with `connect-src` limited to `*.googleapis.com`, `*.firebaseio.com`,
  `securetoken.googleapis.com`, `identitytoolkit.googleapis.com` and your domains. Also set `frame-ancestors 'none'`.
