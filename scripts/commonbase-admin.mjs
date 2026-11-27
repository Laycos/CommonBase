#!/usr/bin/env node
/**
 * CommonBase operator CLI (trusted environment only — uses the Firebase Admin SDK).
 *
 * Credentials: GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json
 *              (never commit it, never expose it to a browser bundle)
 * Emulator:    FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099
 *
 * Usage:
 *   node scripts/commonbase-admin.mjs register-app <appId> [--name "Planner"] [--self-enrollment] [--disabled]
 *   node scripts/commonbase-admin.mjs grant <appId> <uid|email> [--admin]
 *   node scripts/commonbase-admin.mjs suspend <appId> <uid|email>
 *   node scripts/commonbase-admin.mjs set-claims <uid|email> <appId,appId,...>
 *
 * Common options: --project <id>  --database <id> (default "(default)")
 */
import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { registerApplication, grantAppAccess, suspendAppAccess, setAppClaims } from "../dist/server/index.js";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && ["--name", "--project", "--database"].includes(args[i - 1])));
const [command, ...rest] = positional;

const projectId = opt("project") ?? process.env.GCLOUD_PROJECT ?? process.env.FIREBASE_PROJECT_ID ?? "commonbase-41489";
const app = initializeApp({ ...(process.env.FIRESTORE_EMULATOR_HOST ? {} : { credential: applicationDefault() }), ...(projectId ? { projectId } : {}) });
const ctx = { app, databaseId: opt("database") ?? process.env.COMMONBASE_DATABASE_ID ?? "(default)" };

async function resolveUid(idOrEmail) {
  if (!idOrEmail?.includes("@")) return idOrEmail;
  return (await getAuth(app).getUserByEmail(idOrEmail)).uid;
}

try {
  switch (command) {
    case "register-app":
      await registerApplication(ctx, rest[0], { name: opt("name"), selfEnrollment: flag("self-enrollment"), status: flag("disabled") ? "disabled" : "active" });
      console.log(`Registered ${rest[0]}`);
      break;
    case "grant":
      await grantAppAccess(ctx, rest[0], await resolveUid(rest[1]), flag("admin") ? "admin" : "user");
      console.log(`Granted ${rest[1]} access to ${rest[0]}`);
      break;
    case "suspend":
      await suspendAppAccess(ctx, rest[0], await resolveUid(rest[1]));
      console.log(`Suspended ${rest[1]} in ${rest[0]}`);
      break;
    case "set-claims":
      await setAppClaims(ctx, await resolveUid(rest[0]), (rest[1] ?? "").split(",").filter(Boolean));
      console.log(`Set cbApps claim for ${rest[0]}: ${rest[1]}`);
      break;
    default:
      console.log("Commands: register-app | grant | suspend | set-claims   (see header of this file)");
      process.exit(command ? 1 : 0);
  }
  process.exit(0);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
