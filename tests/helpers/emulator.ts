import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";

export const PROJECT_ID = "demo-commonbase";
export const FIRESTORE_HOST = "127.0.0.1";
export const FIRESTORE_PORT = 8080;
export const AUTH_URL = "http://127.0.0.1:9099";

export async function createRulesEnv(): Promise<RulesTestEnvironment> {
  return initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host: FIRESTORE_HOST,
      port: FIRESTORE_PORT,
      rules: readFileSync(resolve(__dirname, "../../firebase/firestore.rules"), "utf8"),
    },
  });
}

/** Seeds the App Access Registry with rules disabled (what the Admin SDK would do). */
export async function seedRegistry(env: RulesTestEnvironment, members: Array<[app: string, uid: string, status?: string]>): Promise<void> {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const { doc, setDoc } = await import("firebase/firestore");
    await setDoc(doc(db, "applications/planner"), { status: "active", selfEnrollment: false, name: "Planner" });
    await setDoc(doc(db, "applications/auditor"), { status: "active", selfEnrollment: false, name: "Auditor" });
    await setDoc(doc(db, "applications/open-app"), { status: "active", selfEnrollment: true, name: "Open" });
    await setDoc(doc(db, "applications/disabled-app"), { status: "disabled", selfEnrollment: true, name: "Disabled" });
    for (const [app, uid, status] of members) {
      await setDoc(doc(db, `applications/${app}/members/${uid}`), { uid, status: status ?? "active", role: "user", source: "admin" });
    }
  });
}
