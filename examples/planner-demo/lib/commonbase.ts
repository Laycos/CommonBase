import { z } from "zod";
import type { CommonBaseConfig } from "@n4a/commonbase";

export const timesheetSchema = z.object({
  clientId: z.string().min(1, "Client is required"),
  month: z.string().regex(/^\d{4}-\d{2}$/, "Use YYYY-MM"),
  days: z.number().int().min(0).max(31),
  note: z.string().max(500).optional(),
});
export type TimeSheet = z.infer<typeof timesheetSchema>;

export const clientSchema = z.object({ name: z.string().min(1), email: z.string().email().optional() });
export type Client = z.infer<typeof clientSchema>;

const env = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};
const useEmulators = process.env.NEXT_PUBLIC_USE_EMULATORS === "true";

/** Planner's CommonBase configuration — no project id is hardcoded in the framework. */
export const commonBaseConfig: CommonBaseConfig = {
  appId: "planner",
  defaultMode: "LOCAL",
  schemaVersion: 1,
  schemas: {
    timesheets: { version: 1, schema: timesheetSchema },
    clients: { version: 1, schema: clientSchema },
  },
  ...(env.apiKey && env.projectId && env.authDomain && env.appId
    ? { firebase: { apiKey: env.apiKey, authDomain: env.authDomain, projectId: env.projectId, appId: env.appId } }
    : useEmulators
      ? { firebase: { apiKey: "demo-key", authDomain: "localhost", projectId: "demo-commonbase", appId: "demo-app" } }
      : {}),
  firestoreDatabaseId: process.env.NEXT_PUBLIC_COMMONBASE_DATABASE_ID || "commonbase",
  ...(useEmulators
    ? { emulators: { firestore: { host: "127.0.0.1", port: 8080 }, auth: { url: "http://127.0.0.1:9099" } } }
    : {}),
};
