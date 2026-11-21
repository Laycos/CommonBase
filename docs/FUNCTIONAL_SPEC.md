# Functional Specification

## Actors

- **End user**: uses an N4A app with or without an account.
- **Application developer**: integrates CommonBase into an N4A app.
- **CommonBase operator**: manages the shared Firebase project, rules, registry and entitlements.

## User stories and acceptance criteria

### F1. Use an app without an account (LOCAL mode, default)
- Data is created, edited and deleted in the browser. Nothing is sent to Firebase, and Firebase isn't even downloaded.
- Data survives page reloads and browser restarts.
- Each app's data is kept separate, even when several apps share one origin (logical isolation; see SECURITY.md).
- The UI warns that local data doesn't sync across devices and can be lost when browser data is cleared.
- When storage is full the user sees "Your browser storage is full…" (`LOCAL_QUOTA_EXCEEDED`) and nothing is partly written.

### F2. Back up and restore local data
- **Export JSON** downloads a backup (`n4a-commonbase-backup` v1) with a fingerprint.
- **Restore** checks the format, the appId, the fingerprint and every envelope and schema, and reports imported, skipped and failed counts.
  By default it never overwrites existing records (`SKIP_EXISTING`); `KEEP_NEWER_REVISION` and `OVERWRITE` are explicit options.

### F3. Enable cloud storage (LOCAL → CLOUD)
Ticking **"Enable CommonBase Cloud Storage"** starts a workflow. The adapter does not switch yet:
1. Configuration check. If cloud isn't configured: "Cloud storage is not configured for this application."
2. Sign-in (email/password, account creation, optionally Google).
3. Authorization for this app (self-enrollment when the operator allows it). Unauthorized: "Your account is not authorized…"
4. Analysis summary: records per collection, how many will be uploaded, how many are already in the cloud, conflicts, invalid records.
5. Explicit consent checkbox, then **Start migration**.
6. Live progress: source, destination, current collection, percentage, migrated/total, phase chips. **Cancel** is available.
7. Verification.
8. On full success: "Cloud storage is now active." The mode badge shows *Cloud · user@example.com*.
- Any failure keeps LOCAL active, shows the reason and offers **Retry** or **Resume**.
- Local data is never deleted.

### F4. Resolve conflicts
- If cloud records differ from local ones, the user sees each record (local and cloud revision, which side is newer)
  and picks *Keep cloud* / *Use local* / *Skip* per record, or for all of them. The migration then runs again with those choices.
- Until every conflict is resolved, LOCAL stays active.

### F5. Use the app in CLOUD mode
- The same screens and the same data operations work, now backed by Firestore and available on every device signed in to the same account.
- Connection state (online/offline) and "N changes waiting for server confirmation" are shown.
- If the user signs out, or another account signs in, cloud operations ask for sign-in. They never write to a separate local dataset.

### F6. Return to local storage (CLOUD → LOCAL)
Unticking the box opens a dialog (the mode doesn't change yet):
- A comparison of cloud and local data: cloud records, identical, missing on this device, newer in the cloud.
- A choice: copy missing records / copy missing and update older local copies / copy nothing.
- **Switch to local** copies the chosen records, verifies them, then switches. Cloud data is never deleted.
- If the cloud can't be reached, the user can still switch without copying.

### F7. Interrupted migration
- After a refresh, crash or network loss, the settings screen says "A previous migration was interrupted" and offers **Resume**.
  Resuming continues from the checkpoint without duplicates.

## Developer stories

- D1. Integrating takes one config object and one provider. No storage keys or Firestore paths in application code.
- D2. `commonBase.collection<T>("name")` offers the same CRUD/query/pagination API in both modes.
- D3. Schemas (Zod) reject invalid data before it is stored, and upgraders keep old data readable.
- D4. Typed errors with UI-safe messages and developer details.
- D5. The UI components are optional. Every workflow is also available programmatically.

## Operator stories

- O1. Register an app (`register-app planner --self-enrollment`), grant, suspend, or set claims, using the admin CLI.
- O2. Central rules, central indexes, one deploy for all apps.
- O3. Disable an app instantly with `status: "disabled"`.

## Out of scope (v0.1)

Background sync between modes, merging edits from several devices while in LOCAL mode, shared or multi-user records,
binary attachments, React Native packaging. See ROADMAP.md.
