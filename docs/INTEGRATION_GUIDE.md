# Integration Guide

This walkthrough uses the Planner app. `examples/planner-demo` is the complete, working version.

## 1. Install

```bash
npm install github:Laycos/CommonBase#main zod firebase
```
The package is installed straight from the public GitHub repository (it is not on the npm registry); npm builds `dist/` during install. Pin a tag (`#v0.1.0`) in production. French step-by-step procedure: [NOUVELLE_APP.md](NOUVELLE_APP.md).
`firebase` is only needed if the app offers CLOUD mode, and it is loaded lazily.

## 2. Declare schemas and configuration

```ts
// lib/commonbase.ts
import { z } from "zod";
import type { CommonBaseConfig } from "@n4a/commonbase";

export const timesheetSchema = z.object({
  clientId: z.string().min(1),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  days: z.number().int().min(0).max(31),
});
export type TimeSheet = z.infer<typeof timesheetSchema>;

export const commonBaseConfig: CommonBaseConfig = {
  appId: "planner",                       // unique, immutable, registered by the operator
  defaultMode: "LOCAL",
  schemaVersion: 1,
  schemas: { timesheets: { version: 1, schema: timesheetSchema } },
  firebase: {                             // public web config of the shared CommonBase project
    apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY!,
    authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN!,
    projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID!,
    appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID!,
  },
  firestoreDatabaseId: "(default)",
};
```

## 3. Provide it to React (Next.js App Router)

```tsx
// components/Providers.tsx
"use client";
import { CommonBaseProvider } from "@n4a/commonbase/react";
import { commonBaseConfig } from "@/lib/commonbase";

export function Providers({ children }: { children: React.ReactNode }) {
  return <CommonBaseProvider config={commonBaseConfig}>{children}</CommonBaseProvider>;
}
```
Wrap `app/layout.tsx`'s body with `<Providers>`. The provider reads storage only after mount, so it's
safe in server components, static export and prerendering.

## 4. Use repositories

```ts
import { createCommonBase } from "@n4a/commonbase";

const commonBase = createCommonBase(commonBaseConfig);           // or useCommonBaseClient() in React
const timesheets = commonBase.collection<TimeSheet>("timesheets");

await timesheets.create({ clientId: "CLIENT001", month: "2026-11", days: 18 });
const all = await timesheets.getAll();                             // bounded (maxResults)
const forClient = await timesheets.query([{ field: "clientId", op: "==", value: "CLIENT001" }]);
const page = await timesheets.list({ limit: 20, orderBy: { field: "month", direction: "desc" } });
const next = await timesheets.list({ limit: 20, orderBy: { field: "month", direction: "desc" }, cursor: page.nextCursor });
await timesheets.update(id, { days: 19 });
await timesheets.delete(id);
```

These calls are identical in LOCAL and CLOUD mode.

In React:

```tsx
"use client";
import { useCollection, useRepository, useCommonBase } from "@n4a/commonbase/react";

const repo = useRepository<TimeSheet>("timesheets");
const { items, loading, error, hasPendingWrites } = useCollection<TimeSheet>("timesheets", { limit: 100 });
const { storageMode, setStorageMode, migrationStatus, isMigrating } = useCommonBase();
```

## 5. Add the settings UI

```tsx
"use client";
import { StorageModeToggle } from "@n4a/commonbase/react";

export default function SettingsPage() {
  return <StorageModeToggle />;   // checkbox + sign-in + summary + consent + progress + conflicts + CLOUD→LOCAL
}
```

The components use Tailwind classes. Add the package to Tailwind's `content`:
```js
content: ["./app/**/*.{ts,tsx}", "./node_modules/@n4a/commonbase/dist/react/**/*.js"]
```
`MigrationProgress` can also be used on its own: `<MigrationProgress status={migrationStatus} />`.

## 6. Programmatic workflow (without the components)

```ts
await commonBase.auth.signInWithEmail(email, password);
await commonBase.authorize();                                    // throws APP_ACCESS_DENIED
const summary = await commonBase.analyzeMigration();            // show it and ask for consent
const result = await commonBase.migrateToCloud({
  conflictPolicy: "MANUAL_REVIEW",
  onStatus: (s) => render(s.progressPercent, s.phase),
});
if (!result.success) showConflicts(result.conflicts, result.failures);   // LOCAL still active

// back to local
const diff = await commonBase.analyzeCloudToLocal();
await commonBase.switchToLocal({ importFromCloud: "MISSING_ONLY" });
```

## 7. Handle errors

```ts
import { isCommonBaseError } from "@n4a/commonbase";
try { await repo.create(data); }
catch (e) {
  if (isCommonBaseError(e, "SCHEMA_VALIDATION_FAILED")) showFieldErrors(e.details.issues);
  else if (isCommonBaseError(e, "AUTH_REQUIRED")) openSignIn();
  else toast(isCommonBaseError(e) ? e.userMessage : "Unexpected error");
}
```

## 8. Evolve schemas

Bump `version` and add an upgrader keyed by the old version (see [DATA_MODEL.md](DATA_MODEL.md#schema-registration-and-evolution)).
Old local and cloud records are upgraded on read and during migration.

## Checklist for a new N4A app

- [ ] Pick an `appId` (`^[a-z][a-z0-9-]{1,47}$`) and ask the operator to register it (`register-app`).
- [ ] Decide on entitlements: self-enrollment, an enrollment route with a billing check, or admin grants or claims.
- [ ] Register schemas for every collection. Consider `strictSchemas: true`.
- [ ] Add any composite indexes you need to the central `firestore.indexes.json`.
- [ ] Serve the app from its own origin if local isolation matters.
- [ ] Add your domain to Firebase Auth → Authorized domains.
