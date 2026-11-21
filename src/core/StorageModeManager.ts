import type { LocalStorageAdapter } from "../adapters/LocalStorageAdapter.js";
import type { StorageMode } from "../types/storage.js";
import { CommonBaseError } from "./ErrorHandler.js";
import type { NamespaceManager } from "./NamespaceManager.js";
import { PROFILE_ID_PATTERN } from "../utils/validation.js";

export interface AppSettings {
  /** Active local profile (LocalStorage owner segment). */
  profileId: string;
  /** Committed storage mode. */
  mode: StorageMode;
  modeCommittedAt?: string;
  /** uid the CLOUD mode was committed for (CLOUD data is per account). */
  cloudUid?: string;
}

/**
 * Owns the committed storage mode and serializes transitions. The active mode
 * only changes through `commit()`, called by the client after every
 * precondition of a transition succeeded — a failed transition leaves the
 * previous mode in place.
 *
 * Settings are stored under `commonbase:v1:{appId}:__settings__` (no tokens,
 * no credentials).
 */
export class StorageModeManager {
  private settings: AppSettings | null = null;
  private transition: Promise<unknown> | null = null;

  constructor(
    private readonly local: LocalStorageAdapter,
    private readonly ns: NamespaceManager,
    private readonly defaults: { mode: StorageMode; profileId?: string },
  ) {}

  /** Loads settings; safe to call repeatedly. Falls back to in-memory defaults when storage is unavailable. */
  load(): AppSettings {
    if (this.settings) return this.settings;
    let stored: Partial<AppSettings> | null = null;
    try {
      const raw = this.local.readRaw(this.ns.localAppSettingsKey());
      stored = raw ? (JSON.parse(raw) as Partial<AppSettings>) : null;
    } catch {
      stored = null;
    }
    const profileId =
      this.defaults.profileId ?? (stored?.profileId && PROFILE_ID_PATTERN.test(stored.profileId) ? stored.profileId : StorageModeManager.newProfileId());
    // A configured defaultMode of CLOUD is never applied implicitly on first run:
    // CLOUD must be committed through the authenticated transition workflow.
    const mode: StorageMode = stored?.mode === "CLOUD" || stored?.mode === "LOCAL" ? stored.mode : "LOCAL";
    this.settings = { ...stored, profileId, mode } as AppSettings;
    this.persist();
    return this.settings;
  }

  static newProfileId(): string {
    const rnd = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID().replace(/-/g, "").slice(0, 16) : Math.random().toString(36).slice(2, 18);
    return `local-${rnd}`;
  }

  get mode(): StorageMode {
    return this.load().mode;
  }

  get profileId(): string {
    return this.load().profileId;
  }

  get current(): AppSettings {
    return this.load();
  }

  private persist(): void {
    try {
      this.local.writeRaw(this.ns.localAppSettingsKey(), JSON.stringify(this.settings));
    } catch {
      /* storage unavailable: keep in memory only */
    }
  }

  commit(mode: StorageMode, extra: Partial<AppSettings> = {}): void {
    const cur = this.load();
    this.settings = { ...cur, ...extra, mode, modeCommittedAt: new Date().toISOString() };
    if (mode === "LOCAL") delete this.settings.cloudUid;
    this.persist();
  }

  /** Runs one transition at a time; concurrent requests are rejected rather than interleaved. */
  async runTransition<T>(fn: () => Promise<T>): Promise<T> {
    if (this.transition) {
      throw new CommonBaseError("INVALID_ARGUMENT", { message: "A storage mode transition is already in progress" });
    }
    const p = fn();
    this.transition = p;
    try {
      return await p;
    } finally {
      this.transition = null;
    }
  }

  get transitionInProgress(): boolean {
    return this.transition !== null;
  }
}
