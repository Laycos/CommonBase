# Security & Privacy

## Threat model in one paragraph

All N4A apps share one Firebase project, so they also share **public** web credentials (API key,
project ID). Anyone can copy those credentials and call Firestore directly, with any SDK and any
request body. So **nothing the browser sends can be trusted**, including the `appId`, the `ownerId`
or any field of a document. Every isolation guarantee is enforced by `firebase/firestore.rules`
against identities that the server verifies: the Firebase Auth `uid`, Admin-SDK custom claims, and
registry documents that only the Admin SDK can write.

## Authorization model (App Access Registry)

```
applications/{appId}                 { status: "active"|"disabled", selfEnrollment: bool, name }   Admin SDK only
applications/{appId}/members/{uid}   { uid, status: "active"|"suspended", role, source, enrolledAt } Admin SDK only*
custom claim  cbApps: ["planner", …]                                                                Admin SDK only
```
\* Users may create their own membership **only** when the registry document sets `selfEnrollment == true`,
and only with the fixed shape `{status:"active", role:"user", source:"self", enrolledAt: request.time}`.

A request on `applications/{appId}/users/{uid}/…` is allowed only when **all** of these hold:

1. `request.auth.uid == uid` (ownership comes from the path and is checked against the verified token).
2. `appId` matches `^[a-z][a-z0-9-]{1,47}$` and `applications/{appId}.status == "active"`. This is a kill switch per app.
3. The token's `cbApps` claim contains `appId`, **or** `applications/{appId}/members/{uid}.status == "active"`.
4. For writes, the document is a valid envelope: allowed keys only, `appId`/`ownerId`/`collection`/`id`
   equal to the path, typed metadata, `serverUpdatedAt == request.time`, `data is map`. Updates also
   require `revision == previous + 1` and leave `createdAt`/`appId`/`ownerId`/`collection`/`id` unchanged.

So a user with accounts in several N4A apps **cannot** reach app B's namespace by editing a request
made from app A, because they have no entitlement for B. There are no collection-group rules, which
means collection-group queries across users or apps are denied.

Which mechanism to use:

| | Membership docs | `cbApps` custom claim |
|---|---|---|
| Granted by | Admin SDK / CLI / enrollment route, or self-enrollment if the app allows it | Admin SDK / CLI |
| Takes effect | Immediately | After the ID token refreshes (≤ 1 h, or force a refresh) |
| Rules cost | 1 extra `get()` per request | none |
| Revocation | `suspend` → immediate | Remove the claim; it holds until the token expires (revoke refresh tokens for urgency) |

## What the rules reject (all covered by `tests/security/firestore.rules.test.ts`)

- Any unauthenticated access (even reading the registry requires sign-in).
- Reading, listing, writing or deleting another user's records.
- Access to an app the user has no entitlement for (membership or claim), to a disabled app, or to an unregistered app.
- Suspended memberships.
- A spoofed `ownerId`, an `appId` that differs from the path, or `collection`/`id` that differ from the path.
- Extra metadata fields, missing fields, wrong types, client-chosen server timestamps, non-map `data`.
- Updates that skip or repeat revisions or change immutable metadata.
- Client writes to the registry or to memberships (apart from self-enrollment when it is enabled), and changes to roles or status.
- Collection-group queries and any path not explicitly matched.

## Limits of shared web credentials

Inside one Firebase project, the rules above give **strong per-user and per-app data isolation**.
What they *cannot* do:

- **They can't stop one app's frontend acting for a user inside another app the same user is entitled to.**
  If Alice is entitled to both `planner` and `auditor`, code running on planner's domain *with Alice's
  session* could read her auditor data. Firebase can't tell which website made a request. Mitigations:
  give mutually untrusted apps different auth domains or projects, enable
  **Firebase App Check** with per-app attestation and enforcement, and keep entitlements minimal.
- **Shared quotas and billing.** One noisy app affects the others.
- **Auth is project-wide.** A user account exists across all apps in the project. Only the
  *entitlement* is per app.

For **hard isolation between mutually untrusted apps**:
1. Use **separate Firebase projects** per trust boundary. The SDK supports this through the `firebase`
   config: nothing is hardcoded.
2. Or put a **trusted backend gateway** in front: serverless functions that verify ID tokens and App Check,
   then access Firestore with the Admin SDK and rules set to deny all client access. A gateway plugs in
   through the `cloudServices` factory.

## Business-schema validation

The rules validate the **envelope** generically. Business payloads (`data`) are validated on the
client with the registered Zod schemas, and they're also validated again during migration and backup import.
Because a malicious client can skip client-side validation, **any field that is security-relevant
must not live in `data`**. If an app needs server-side validation of its payload, add a narrowly
scoped rule for that app and collection, or use a gateway.

## LocalStorage is not a security boundary

- LocalStorage is **not encrypted**. Any script running on the same origin (including injected
  third-party scripts or an XSS) can read and modify it.
- Key prefixes (`commonbase:v1:{appId}:…`) separate data **logically**, not securely. If several
  apps share one origin, each can read the others' local data. **When local isolation matters,
  serve each app from its own origin** (subdomains count as distinct origins).
- Data read from LocalStorage is treated as untrusted: envelopes are validated with Zod and checked
  against their key's namespace on every read. Invalid records are reported, never uploaded.
- The framework **never** writes passwords, ID tokens or refresh tokens to LocalStorage. Firebase Auth is
  configured with IndexedDB/session persistence (`authPersistence`). The demo E2E run checks that no
  `firebase`/`token` keys appear in LocalStorage.

## Privacy

- **Consent.** Data goes to the cloud only after the user signs in, sees a summary and ticks an explicit
  consent checkbox (`StorageModeToggle`). Calling `migrateToCloud()` from code counts as the
  application asking for consent, so apps must show their own equivalent UI if they don't use the component.
- **Retention.**
  - Local data is **never deleted automatically**, not after migration and not when switching modes.
    Users delete it explicitly, or by clearing site data in the browser.
  - The migration backup copy (one, the latest) lives under `…:__backup__:…` until the next migration
    replaces it.
  - Cloud data is never deleted by switching to LOCAL. Deleting it is an explicit, separate action
    (`repo.delete()` or an account-deletion process).
- **Logs and journals** hold counts, IDs and sanitized error codes only. Payloads are stripped
  (`sanitizeErrorForLog`). Cloud migration-job documents have a whitelisted schema with no payload fields.

## Credentials hygiene

- No service-account key or Admin SDK code can end up in a client bundle. `@n4a/commonbase/server`
  is a separate entry point, and `firebase-admin` is an optional peer dependency.
- The Firebase web config comes from `NEXT_PUBLIC_*` env variables at build time (it's public by design).
  Service-account JSON lives only in server-side secret storage (Vercel encrypted env, CI secrets).
- Tests use only the Emulator Suite with the `demo-` project prefix. No production data is involved.
