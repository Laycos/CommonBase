import { z } from "zod";
import { CommonBaseError } from "../core/ErrorHandler.js";
import type { CommonBaseEntity } from "../types/entity.js";

export const APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
export const COLLECTION_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const OBJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const PROFILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

export function assertAppId(appId: unknown): asserts appId is string {
  if (typeof appId !== "string" || !APP_ID_PATTERN.test(appId)) {
    throw new CommonBaseError("CONFIG_INVALID", {
      message: `Invalid appId "${String(appId)}": expected ${APP_ID_PATTERN}`,
      details: { appId },
    });
  }
}

export function assertCollectionName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !COLLECTION_PATTERN.test(name)) {
    throw new CommonBaseError("INVALID_ARGUMENT", {
      message: `Invalid collection name "${String(name)}": expected ${COLLECTION_PATTERN} (names starting with "__" are reserved)`,
      details: { collection: name },
    });
  }
}

export function assertObjectId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !OBJECT_ID_PATTERN.test(id)) {
    throw new CommonBaseError("INVALID_ARGUMENT", {
      message: `Invalid object id "${String(id)}": expected ${OBJECT_ID_PATTERN}`,
      details: { id },
    });
  }
}

/**
 * Minimal structural validator contract. Any Zod schema satisfies it, as do
 * Valibot/Yup wrappers exposing `safeParse`.
 */
export interface Validator<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: unknown };
}

export function formatValidationIssues(error: unknown): Array<{ path: string; message: string }> {
  if (error instanceof z.ZodError) {
    return error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
  }
  if (error && typeof error === "object" && "issues" in error && Array.isArray((error as { issues: unknown }).issues)) {
    return ((error as { issues: Array<{ path?: unknown[]; message?: string }> }).issues).map((i) => ({
      path: (i.path ?? []).join("."),
      message: i.message ?? "invalid",
    }));
  }
  return [{ path: "", message: error instanceof Error ? error.message : "invalid" }];
}

export const entitySchema = z
  .object({
    id: z.string().regex(OBJECT_ID_PATTERN),
    appId: z.string().regex(APP_ID_PATTERN),
    ownerId: z.string().min(1).max(128),
    collection: z.string().regex(COLLECTION_PATTERN),
    schemaVersion: z.number().int().min(1).max(10000),
    revision: z.number().int().min(1),
    createdAt: z.string().regex(ISO_PATTERN),
    updatedAt: z.string().regex(ISO_PATTERN),
    migrationId: z.string().max(64).optional(),
    data: z.record(z.unknown()),
  })
  .strict();

/** Validates a stored envelope read from an untrusted source (LocalStorage, backup file). */
export function parseEntity(raw: unknown): CommonBaseEntity {
  const res = entitySchema.safeParse(raw);
  if (!res.success) {
    throw new CommonBaseError("SCHEMA_VALIDATION_FAILED", {
      message: "Stored record envelope is invalid",
      details: { issues: formatValidationIssues(res.error) },
    });
  }
  return res.data as CommonBaseEntity;
}

export const BACKUP_FORMAT = "n4a-commonbase-backup";

export const backupSchema = z
  .object({
    format: z.literal(BACKUP_FORMAT),
    formatVersion: z.literal(1),
    appId: z.string().regex(APP_ID_PATTERN),
    exportedAt: z.string().regex(ISO_PATTERN),
    source: z.enum(["LOCAL", "CLOUD"]),
    recordCount: z.number().int().min(0),
    fingerprint: z.string().min(1),
    collections: z.record(z.string().regex(COLLECTION_PATTERN), z.array(entitySchema)),
  })
  .strict();

export type BackupFile = z.infer<typeof backupSchema>;
