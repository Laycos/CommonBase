import { CommonBaseError } from "./ErrorHandler.js";
import {
  APP_ID_PATTERN,
  PROFILE_ID_PATTERN,
  assertAppId,
  assertCollectionName,
  assertObjectId,
} from "../utils/validation.js";

export const KEY_PREFIX = "commonbase";
export const KEY_VERSION = "v1";

/** Framework-internal local segments. Collection names can never start with "__". */
export type ReservedSegment = "__index__" | "__meta__" | "__journal__" | "__backup__";

/**
 * Single source of truth for every storage location. Adapters never build keys
 * or paths themselves.
 *
 *   LocalStorage: commonbase:v1:{appId}:{localProfileId}:{collection}:{objectId}
 *   Firestore:    applications/{appId}/users/{uid}/records/{collection}/items/{objectId}
 */
export class NamespaceManager {
  readonly appId: string;

  constructor(appId: string) {
    assertAppId(appId);
    this.appId = appId;
  }

  /** Throws APP_ACCESS_DENIED when a request targets another application namespace. */
  assertSameApp(appId: string): void {
    if (appId !== this.appId) {
      throw new CommonBaseError("APP_ACCESS_DENIED", {
        message: `Namespace mismatch: client is configured for "${this.appId}" but the request targets "${appId}"`,
        details: { configuredAppId: this.appId, requestedAppId: appId },
      });
    }
  }

  private assertProfile(profileId: string): void {
    if (!PROFILE_ID_PATTERN.test(profileId)) {
      throw new CommonBaseError("INVALID_ARGUMENT", { message: `Invalid local profile id "${profileId}"` });
    }
  }

  // ---------- LocalStorage ----------

  /** Prefix covering every key of this app + profile (records and framework metadata). */
  localProfilePrefix(profileId: string): string {
    this.assertProfile(profileId);
    return `${KEY_PREFIX}:${KEY_VERSION}:${this.appId}:${profileId}:`;
  }

  localCollectionPrefix(profileId: string, collection: string): string {
    assertCollectionName(collection);
    return `${this.localProfilePrefix(profileId)}${collection}:`;
  }

  localRecordKey(profileId: string, collection: string, objectId: string): string {
    assertObjectId(objectId);
    return `${this.localCollectionPrefix(profileId, collection)}${objectId}`;
  }

  localIndexKey(profileId: string, collection: string): string {
    assertCollectionName(collection);
    return `${this.localProfilePrefix(profileId)}__index__:${collection}`;
  }

  localMetaKey(profileId: string, name: string): string {
    return `${this.localProfilePrefix(profileId)}__meta__:${name}`;
  }

  localJournalKey(profileId: string, name: string): string {
    return `${this.localProfilePrefix(profileId)}__journal__:${name}`;
  }

  localBackupKey(profileId: string, name: string): string {
    return `${this.localProfilePrefix(profileId)}__backup__:${name}`;
  }

  /** App-level (profile-independent) key holding the active local profile id and mode preference. */
  localAppSettingsKey(): string {
    return `${KEY_PREFIX}:${KEY_VERSION}:${this.appId}:__settings__`;
  }

  /**
   * Parses a LocalStorage key. Returns null for keys of other apps/profiles,
   * framework metadata, or malformed keys — this is how migration excludes
   * data belonging to other applications.
   */
  parseLocalRecordKey(profileId: string, key: string): { collection: string; objectId: string } | null {
    const prefix = this.localProfilePrefix(profileId);
    if (!key.startsWith(prefix)) return null;
    const rest = key.slice(prefix.length);
    const parts = rest.split(":");
    if (parts.length !== 2) return null;
    const [collection, objectId] = parts as [string, string];
    if (collection.startsWith("__")) return null;
    try {
      assertCollectionName(collection);
      assertObjectId(objectId);
    } catch {
      return null;
    }
    return { collection, objectId };
  }

  // ---------- Firestore ----------

  private assertUid(uid: string): void {
    if (typeof uid !== "string" || uid.length === 0 || uid.length > 128 || uid.includes("/")) {
      throw new CommonBaseError("AUTH_REQUIRED", { message: "A valid authenticated uid is required" });
    }
  }

  cloudAppDocPath(): string {
    return `applications/${this.appId}`;
  }

  cloudMemberDocPath(uid: string): string {
    this.assertUid(uid);
    return `applications/${this.appId}/members/${uid}`;
  }

  /** Per-user manifest document (list of collections written). */
  cloudUserDocPath(uid: string): string {
    this.assertUid(uid);
    return `applications/${this.appId}/users/${uid}`;
  }

  cloudItemsCollectionPath(uid: string, collection: string): string {
    this.assertUid(uid);
    assertCollectionName(collection);
    return `applications/${this.appId}/users/${uid}/records/${collection}/items`;
  }

  cloudRecordPath(uid: string, collection: string, objectId: string): string {
    assertObjectId(objectId);
    return `${this.cloudItemsCollectionPath(uid, collection)}/${objectId}`;
  }

  cloudMigrationDocPath(uid: string, migrationId: string): string {
    this.assertUid(uid);
    assertObjectId(migrationId);
    return `applications/${this.appId}/users/${uid}/migrations/${migrationId}`;
  }

  static isValidAppId(appId: string): boolean {
    return APP_ID_PATTERN.test(appId);
  }
}
