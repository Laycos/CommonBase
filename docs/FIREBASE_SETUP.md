# Firebase Setup (shared CommonBase project)

## 1. Project and database
1. Create **one** Firebase project for CommonBase (Blaze plan recommended for named databases and App Check).
2. Firestore → **Create database** → database ID **`(default)`**, location **`eur3` (Europe)**, production mode.
   Current N4A project: **`commonbase-41489`**. (A named database is also supported: set `firestoreDatabaseId`
   in every app and `"database"` in `firebase.json`.)
3. Authentication → Sign-in method: enable **Email/Password** and optionally **Google**.
4. Authentication → Settings → **Authorized domains**: add every N4A app domain (e.g. `planner.n4a.app`, `*.vercel.app` preview domains as needed).
5. Project settings → Your apps → **Web app** → copy the config into each app's `NEXT_PUBLIC_FIREBASE_*` variables.
   This config is public, and the rules provide the security.

## 2. Deploy the central rules and indexes
`firebase.json` targets the `(default)` database and `.firebaserc` selects project `commonbase-41489`:
```bash
npm i -g firebase-tools
firebase login
firebase use default        # → commonbase-41489 (from .firebaserc)
firebase deploy --only firestore:rules,firestore:indexes
```
Rules and indexes are deployed **only from this repository**, never from individual apps.

## 3. Register applications and grant access
Operator machine or CI only, with a service account that has the *Cloud Datastore User* and *Firebase Authentication Admin* roles:
```bash
npm run build
export GOOGLE_APPLICATION_CREDENTIALS=/secure/path/commonbase-admin.json
node scripts/commonbase-admin.mjs register-app planner --name "Planner" --project <id>
node scripts/commonbase-admin.mjs register-app auditor --name "Auditor" --self-enrollment --project <id>
node scripts/commonbase-admin.mjs grant planner alice@example.com --project <id>
node scripts/commonbase-admin.mjs set-claims bob@example.com planner,auditor --project <id>
node scripts/commonbase-admin.mjs suspend planner mallory@example.com --project <id>
```
- `--self-enrollment` lets any signed-in user enroll themselves into that app (good for free apps).
- For paid apps, keep self-enrollment off and grant access from a trusted enrollment route
  (`createEnrollmentHandler`, see VERCEL_DEPLOYMENT.md) or from your billing webhook.

## 4. Recommended hardening
- **App Check** (reCAPTCHA Enterprise / App Attest) with enforcement on Firestore and Auth.
- **Budget alerts** and per-app usage monitoring.
- **Firestore TTL / backups**: enable Point-in-Time Recovery and scheduled exports.
- Restrict the API key in Google Cloud Console to your app domains (HTTP referrers) and the needed APIs.
- Keep `selfEnrollment` off for apps that hold sensitive data.

## 5. Local development with emulators
```bash
firebase emulators:start --only firestore,auth --project demo-commonbase
# seed the registry (rules bypass with "Bearer owner" works only on the emulator)
curl -X PATCH -H "Authorization: Bearer owner" -H "Content-Type: application/json" \
  "http://127.0.0.1:8080/v1/projects/demo-commonbase/databases/(default)/documents/applications/planner" \
  -d '{"fields":{"status":{"stringValue":"active"},"selfEnrollment":{"booleanValue":true}}}'
```
Then run the app with `NEXT_PUBLIC_USE_EMULATORS=true` (see the planner demo).
Run the automated suites with `npm run test:emulator` (needs Java 11+).
