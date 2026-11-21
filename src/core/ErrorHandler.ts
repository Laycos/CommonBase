export type CommonBaseErrorCode =
  | "STORAGE_UNAVAILABLE"
  | "LOCAL_QUOTA_EXCEEDED"
  | "FIREBASE_UNAVAILABLE"
  | "AUTH_REQUIRED"
  | "APP_ACCESS_DENIED"
  | "SCHEMA_VALIDATION_FAILED"
  | "MIGRATION_CONFLICT"
  | "MIGRATION_INTERRUPTED"
  | "MIGRATION_VERIFICATION_FAILED"
  | "MIGRATION_REQUIRED"
  | "NETWORK_ERROR"
  | "PERMISSION_DENIED"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "REVISION_CONFLICT"
  | "INVALID_ARGUMENT"
  | "CONFIG_INVALID"
  | "RESULT_LIMIT_EXCEEDED"
  | "UNSUPPORTED_SCHEMA_VERSION"
  | "CANCELLED"
  | "UNKNOWN";

const USER_MESSAGES: Record<CommonBaseErrorCode, string> = {
  STORAGE_UNAVAILABLE: "Local browser storage is unavailable (private mode, disabled storage or server rendering).",
  LOCAL_QUOTA_EXCEEDED: "Your browser storage is full. Export a backup and free some space, or enable cloud storage.",
  FIREBASE_UNAVAILABLE: "Cloud storage is not available. Check the cloud configuration or try again later.",
  AUTH_REQUIRED: "Please sign in to use cloud storage.",
  APP_ACCESS_DENIED: "Your account is not authorized to use cloud storage for this application.",
  SCHEMA_VALIDATION_FAILED: "Some data is invalid and was not saved.",
  MIGRATION_CONFLICT: "Some records differ between this device and the cloud and need your review.",
  MIGRATION_INTERRUPTED: "The migration was interrupted. You can resume it safely.",
  MIGRATION_VERIFICATION_FAILED: "Migrated data could not be verified. Your local data is unchanged.",
  MIGRATION_REQUIRED: "Local data must be migrated (or explicitly left behind) before switching to cloud storage.",
  NETWORK_ERROR: "Network problem. Check your connection and retry.",
  PERMISSION_DENIED: "You do not have permission to perform this operation.",
  NOT_FOUND: "The record does not exist.",
  ALREADY_EXISTS: "A record with this ID already exists.",
  REVISION_CONFLICT: "This record was changed elsewhere. Reload it and try again.",
  INVALID_ARGUMENT: "Invalid request.",
  CONFIG_INVALID: "CommonBase is misconfigured.",
  RESULT_LIMIT_EXCEEDED: "Too many records to load at once.",
  UNSUPPORTED_SCHEMA_VERSION: "This record was written by a newer version of the application.",
  CANCELLED: "The operation was cancelled.",
  UNKNOWN: "An unexpected error occurred.",
};

const RETRYABLE: ReadonlySet<CommonBaseErrorCode> = new Set(["NETWORK_ERROR", "FIREBASE_UNAVAILABLE", "MIGRATION_INTERRUPTED"]);

export interface CommonBaseErrorInit {
  message?: string;
  userMessage?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
  retryable?: boolean;
}

/** Normalized framework error. `userMessage` is UI-safe; `message`/`details` are for developers. */
export class CommonBaseError extends Error {
  readonly code: CommonBaseErrorCode;
  readonly userMessage: string;
  readonly details: Record<string, unknown>;
  readonly retryable: boolean;
  override readonly cause?: unknown;

  constructor(code: CommonBaseErrorCode, init: CommonBaseErrorInit = {}) {
    super(init.message ?? USER_MESSAGES[code]);
    this.name = "CommonBaseError";
    this.code = code;
    this.userMessage = init.userMessage ?? USER_MESSAGES[code];
    this.details = init.details ?? {};
    this.retryable = init.retryable ?? RETRYABLE.has(code);
    this.cause = init.cause;
  }

  toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message, details: this.details, retryable: this.retryable };
  }
}

export function isCommonBaseError(e: unknown, code?: CommonBaseErrorCode): e is CommonBaseError {
  return e instanceof CommonBaseError && (code === undefined || e.code === code);
}

function isQuotaError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const err = e as { name?: string; code?: number };
  return (
    err.name === "QuotaExceededError" ||
    err.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    err.code === 22 ||
    err.code === 1014
  );
}

/** Maps Firebase error codes (firestore + auth) onto framework codes. */
const FIREBASE_CODE_MAP: Record<string, CommonBaseErrorCode> = {
  "permission-denied": "PERMISSION_DENIED",
  unauthenticated: "AUTH_REQUIRED",
  unavailable: "NETWORK_ERROR",
  "deadline-exceeded": "NETWORK_ERROR",
  "resource-exhausted": "FIREBASE_UNAVAILABLE",
  aborted: "NETWORK_ERROR",
  "not-found": "NOT_FOUND",
  "already-exists": "ALREADY_EXISTS",
  "invalid-argument": "INVALID_ARGUMENT",
  "failed-precondition": "FIREBASE_UNAVAILABLE",
  cancelled: "CANCELLED",
  internal: "FIREBASE_UNAVAILABLE",
  "auth/network-request-failed": "NETWORK_ERROR",
  "auth/user-token-expired": "AUTH_REQUIRED",
  "auth/requires-recent-login": "AUTH_REQUIRED",
  "auth/invalid-api-key": "CONFIG_INVALID",
  "auth/configuration-not-found": "CONFIG_INVALID",
  "auth/operation-not-allowed": "CONFIG_INVALID",
};

const RETRYABLE_FIREBASE = new Set(["unavailable", "deadline-exceeded", "resource-exhausted", "aborted", "auth/network-request-failed"]);

/** Normalizes any thrown value (DOMException, FirebaseError, Error…) into a CommonBaseError. */
export function normalizeError(e: unknown, context: Record<string, unknown> = {}): CommonBaseError {
  if (e instanceof CommonBaseError) {
    return Object.keys(context).length ? new CommonBaseError(e.code, { message: e.message, userMessage: e.userMessage, details: { ...e.details, ...context }, cause: e.cause, retryable: e.retryable }) : e;
  }
  if (isQuotaError(e)) return new CommonBaseError("LOCAL_QUOTA_EXCEEDED", { cause: e, details: context });
  if (typeof e === "object" && e !== null && "code" in e && typeof (e as { code: unknown }).code === "string") {
    const fbCode = (e as { code: string }).code.replace(/^firestore\//, "");
    const mapped = FIREBASE_CODE_MAP[fbCode];
    if (mapped || fbCode.startsWith("auth/")) {
      return new CommonBaseError(mapped ?? "AUTH_REQUIRED", {
        message: `${mapped ?? "AUTH"}: ${(e as { message?: string }).message ?? fbCode}`,
        details: { ...context, firebaseCode: fbCode },
        cause: e,
        retryable: RETRYABLE_FIREBASE.has(fbCode),
      });
    }
  }
  if (typeof e === "object" && e !== null && (e as { name?: string }).name === "AbortError") {
    return new CommonBaseError("CANCELLED", { cause: e, details: context });
  }
  const message = e instanceof Error ? e.message : String(e);
  if (/network|fetch failed|offline/i.test(message)) {
    return new CommonBaseError("NETWORK_ERROR", { message, cause: e, details: context });
  }
  return new CommonBaseError("UNKNOWN", { message, cause: e, details: context });
}

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  onRetry?: (attempt: number, error: CommonBaseError) => void;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs `fn`, retrying retryable errors with exponential backoff and full jitter. */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const retries = opts.retries ?? 4;
  const base = opts.baseDelayMs ?? 250;
  const max = opts.maxDelayMs ?? 8000;
  const sleep = opts.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    if (opts.signal?.aborted) throw new CommonBaseError("CANCELLED");
    try {
      return await fn();
    } catch (raw) {
      const err = normalizeError(raw);
      if (!err.retryable || attempt >= retries) throw err;
      opts.onRetry?.(attempt + 1, err);
      const delay = Math.min(max, base * 2 ** attempt);
      await sleep(Math.round(delay / 2 + Math.random() * (delay / 2)));
    }
  }
}

/** Removes anything that might contain business payload before logging/journaling. */
export function sanitizeErrorForLog(e: unknown): { code: string; message: string } {
  const err = normalizeError(e);
  const message = err.message.replace(/\{.*\}/gs, "{…}").slice(0, 300);
  return { code: err.code, message };
}
