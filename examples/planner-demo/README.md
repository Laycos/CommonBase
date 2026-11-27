# Planner demo (Next.js 15 + CommonBase)

Shows the complete integration: provider, timesheet CRUD with `useCollection`, a settings page with
`StorageModeToggle`, and backup export and restore.

The demo is an npm workspace of the repository: it uses the local framework directly (no packing).

```bash
# from the repository root (PowerShell or bash)
npm install
cp examples/planner-demo/.env.example examples/planner-demo/.env.local    # PowerShell: Copy-Item
npm run demo           # http://localhost:3000
```
After changing framework code, stop and re-run `npm run demo` (it rebuilds `dist/`).

## Full flow against the Firebase emulators

```bash
# terminal 1 (repository root)
npx firebase emulators:start --only firestore,auth --project demo-commonbase
# register "planner" with self-enrollment in the emulator's commonbase database
curl -X PATCH -H "Authorization: Bearer owner" -H "Content-Type: application/json" \
  "http://127.0.0.1:8080/v1/projects/demo-commonbase/databases/(default)/documents/applications/planner" \
  -d '{"fields":{"status":{"stringValue":"active"},"selfEnrollment":{"booleanValue":true}}}'

# terminal 2 (repository root) — set NEXT_PUBLIC_USE_EMULATORS=true in examples/planner-demo/.env.local
npm run demo
```

1. Add a few timesheets (LOCAL).
2. Go to **Settings** and tick *Enable CommonBase Cloud Storage*.
3. Create an account, review the summary, give consent, then **Start migration**.
4. Watch the progress until "Cloud storage is now active". The header badge shows *Cloud · email*.
5. Untick the box to try the CLOUD → LOCAL workflow.
