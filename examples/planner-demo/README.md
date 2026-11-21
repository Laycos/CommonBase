# Planner demo (Next.js 15 + CommonBase)

Shows the complete integration: provider, timesheet CRUD with `useCollection`, a settings page with
`StorageModeToggle`, and backup export and restore.

```bash
# from the repository root
npm install && npm run build && npm pack
cd examples/planner-demo
cp .env.example .env.local
npm install
npm run dev            # http://localhost:3000 — LOCAL mode works with no Firebase config
```

## Full flow against the Firebase emulators

```bash
# terminal 1 (repository root)
npx firebase emulators:start --only firestore,auth --project demo-commonbase
# register "planner" with self-enrollment in the emulator's commonbase database
curl -X PATCH -H "Authorization: Bearer owner" -H "Content-Type: application/json" \
  "http://127.0.0.1:8080/v1/projects/demo-commonbase/databases/commonbase/documents/applications/planner" \
  -d '{"fields":{"status":{"stringValue":"active"},"selfEnrollment":{"booleanValue":true}}}'

# terminal 2
cd examples/planner-demo
NEXT_PUBLIC_USE_EMULATORS=true npm run dev
```

1. Add a few timesheets (LOCAL).
2. Go to **Settings** and tick *Enable CommonBase Cloud Storage*.
3. Create an account, review the summary, give consent, then **Start migration**.
4. Watch the progress until "Cloud storage is now active". The header badge shows *Cloud · email*.
5. Untick the box to try the CLOUD → LOCAL workflow.
