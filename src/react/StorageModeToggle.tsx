"use client";
import { useState, type FormEvent } from "react";
import type { CloudImportStrategy, CloudToLocalSummary } from "../core/CommonBaseClient.js";
import { normalizeError } from "../core/ErrorHandler.js";
import type { ConflictPolicy, ConflictResolution, MigrationPlanSummary, MigrationResult } from "../types/migration.js";
import { MigrationProgress } from "./MigrationProgress.js";
import { useCommonBase } from "./useCommonBase.js";

type Step =
  | { kind: "idle" }
  | { kind: "auth" }
  | { kind: "busy"; label: string }
  | { kind: "confirm"; summary: MigrationPlanSummary }
  | { kind: "migrating" }
  | { kind: "result"; result: MigrationResult }
  | { kind: "confirm-local"; summary: CloudToLocalSummary | null }
  | { kind: "error"; message: string; retry: () => void };

export interface StorageModeToggleProps {
  label?: string;
  className?: string;
  /** Show the Google sign-in button (provider must be enabled in Firebase). Default true. */
  enableGoogle?: boolean;
  /** Allow creating an account from the toggle. Default true. */
  enableSignUp?: boolean;
}

const btn = "rounded px-3 py-1.5 text-sm font-medium disabled:opacity-50";
const primary = `${btn} bg-blue-600 text-white hover:bg-blue-700`;
const secondary = `${btn} border border-slate-300 hover:bg-slate-50 dark:border-slate-600 dark:hover:bg-slate-800`;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/**
 * "Enable CommonBase Cloud Storage" checkbox with the full, explicit workflow:
 * config check → sign-in → authorization → analysis → user confirmation →
 * migration with real progress → verification → mode commit. Ticking the box
 * never switches the active adapter by itself; any failure keeps LOCAL.
 */
export function StorageModeToggle({ label = "Enable CommonBase Cloud Storage", className = "", enableGoogle = true, enableSignUp = true }: StorageModeToggleProps) {
  const { client, state } = useCommonBase();
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [policy, setPolicy] = useState<ConflictPolicy>("MANUAL_REVIEW");
  const [consent, setConsent] = useState(false);
  const [resolutions, setResolutions] = useState<Record<string, ConflictResolution>>({});
  const [importStrategy, setImportStrategy] = useState<CloudImportStrategy>("MISSING_ONLY");

  const isCloud = state.mode === "CLOUD";
  const workflowActive = step.kind !== "idle" && step.kind !== "result";
  const checked = isCloud || (workflowActive && step.kind !== "confirm-local");

  const fail = (e: unknown, retry: () => void) => setStep({ kind: "error", message: normalizeError(e).userMessage, retry });

  // ---------------- LOCAL → CLOUD
  const startCloud = async () => {
    setConsent(false);
    if (!state.cloud.configured) {
      setStep({ kind: "error", message: "Cloud storage is not configured for this application.", retry: () => setStep({ kind: "idle" }) });
      return;
    }
    try {
      setStep({ kind: "busy", label: "Loading cloud services…" });
      await client.ensureCloud();
      if (!client.auth.current()) {
        setStep({ kind: "auth" });
        return;
      }
      await afterAuth();
    } catch (e) {
      fail(e, startCloud);
    }
  };

  const afterAuth = async (res: Record<string, ConflictResolution> = resolutions) => {
    try {
      setStep({ kind: "busy", label: "Checking access to this application…" });
      await client.authorize({ force: true });
      setStep({ kind: "busy", label: "Analyzing local data…" });
      const summary = await client.analyzeMigration({ conflictPolicy: policy, resolutions: res });
      setStep({ kind: "confirm", summary });
    } catch (e) {
      fail(e, () => void afterAuth(res));
    }
  };

  const runMigration = async (res: Record<string, ConflictResolution> = resolutions) => {
    setStep({ kind: "migrating" });
    try {
      const result = await client.migrateToCloud({ conflictPolicy: policy, resolutions: res });
      setStep({ kind: "result", result });
    } catch (e) {
      fail(e, () => void runMigration(res));
    }
  };

  // ---------------- CLOUD → LOCAL
  const startLocal = async () => {
    setStep({ kind: "confirm-local", summary: null });
    try {
      const summary = await client.analyzeCloudToLocal();
      setStep({ kind: "confirm-local", summary });
      setImportStrategy(summary.missingLocally + summary.cloudNewer > 0 ? "MISSING_ONLY" : "NONE");
    } catch {
      // Could not reach the cloud (offline / signed out): still allow switching without import.
      setStep({ kind: "confirm-local", summary: null });
      setImportStrategy("NONE");
    }
  };

  const confirmLocal = async () => {
    try {
      setStep({ kind: "busy", label: importStrategy === "NONE" ? "Switching to local storage…" : "Copying cloud data to this device…" });
      await client.switchToLocal({ importFromCloud: importStrategy });
      setStep({ kind: "idle" });
    } catch (e) {
      fail(e, () => void confirmLocal());
    }
  };

  const onToggle = () => {
    if (workflowActive || state.isMigrating || !state.ready) return;
    if (isCloud) void startLocal();
    else void startCloud();
  };

  const resolveAndRerun = (choice: ConflictResolution | "INDIVIDUAL", result: MigrationResult) => {
    const next: Record<string, ConflictResolution> = { ...resolutions };
    if (choice !== "INDIVIDUAL") for (const c of result.conflicts) next[`${c.collection}/${c.id}`] = choice;
    setResolutions(next);
    void runMigration(next);
  };

  const status = state.migration;
  const lastOk = state.lastMigration?.success ? state.lastMigration : null;

  return (
    <div className={`space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 ${className}`}>
      <label className="flex cursor-pointer items-center gap-2 font-medium">
        <input
          type="checkbox"
          className="h-4 w-4"
          checked={checked}
          disabled={!state.ready || state.isMigrating || state.transitionInProgress || (workflowActive && step.kind !== "error")}
          onChange={onToggle}
          aria-describedby="cb-mode-status"
        />
        {label}
      </label>

      <dl id="cb-mode-status" className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-slate-500">Storage mode</dt>
        <dd>
          <span className={`rounded px-1.5 py-0.5 font-semibold ${isCloud ? "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-100" : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200"}`}>
            {state.ready ? (isCloud ? "CLOUD (CommonBase)" : "LOCAL (this browser)") : "…"}
          </span>
        </dd>
        <dt className="text-slate-500">Account</dt>
        <dd>
          {state.auth.status === "signed-in" ? (
            <>
              {state.auth.user?.email ?? state.auth.user?.uid}{" "}
              {!isCloud && (
                <button type="button" className="ml-1 underline" onClick={() => void client.auth.signOut()}>
                  Sign out
                </button>
              )}
            </>
          ) : state.auth.status === "unavailable" ? (
            "Cloud not configured"
          ) : state.auth.status === "unknown" ? (
            "Not signed in"
          ) : (
            "Signed out"
          )}
          {state.authorization && !state.authorization.authorized && <span className="ml-1 text-red-600">(not authorized for this app)</span>}
        </dd>
        {state.cloud.loaded && (
          <>
            <dt className="text-slate-500">Cloud connection</dt>
            <dd>
              {state.cloud.connection === "online" ? "Online" : state.cloud.connection === "offline" ? <span className="text-amber-600">Offline</span> : "Unknown"}
              {state.cloud.pendingWrites > 0 && <span className="ml-1 text-amber-600">· {state.cloud.pendingWrites} change(s) waiting for server confirmation</span>}
            </dd>
          </>
        )}
        <dt className="text-slate-500">Local records</dt>
        <dd>
          {state.local.available ? `${state.local.recordCount} (${formatBytes(state.local.appBytes)} of ~${formatBytes(state.local.estimatedQuotaBytes)})` : "LocalStorage unavailable"}
        </dd>
        {lastOk && (
          <>
            <dt className="text-slate-500">Last migration</dt>
            <dd>{new Date(lastOk.completedAt).toLocaleString()} · {lastOk.migratedRecords} migrated</dd>
          </>
        )}
      </dl>

      {!isCloud && state.ready && (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          Local mode: data stays in this browser only, does not sync across devices and can be lost if browser data is cleared. Export a backup regularly.
        </p>
      )}

      {state.lastError && step.kind === "idle" && (
        <p role="alert" className="text-xs text-red-600">
          {state.lastError.message}{" "}
          <button type="button" className="underline" onClick={() => client.clearError()}>
            Dismiss
          </button>
        </p>
      )}

      {status?.interrupted && step.kind === "idle" && !isCloud && (
        <div className="rounded border border-amber-300 bg-amber-50 p-2 text-xs dark:bg-amber-950">
          A previous migration was interrupted.{" "}
          <button type="button" className="underline" onClick={() => void startCloud()}>
            Resume
          </button>
        </div>
      )}

      {step.kind === "busy" && <p className="animate-pulse text-slate-600">{step.label}</p>}

      {step.kind === "auth" && <AuthPanel enableGoogle={enableGoogle} enableSignUp={enableSignUp} onDone={() => void afterAuth()} onCancel={() => setStep({ kind: "idle" })} />}

      {step.kind === "confirm" && (
        <div className="space-y-2 rounded border border-slate-200 p-3 dark:border-slate-700">
          <h4 className="font-semibold">Migrate local data to CommonBase cloud?</h4>
          <ul className="list-disc pl-5 text-xs">
            <li>{step.summary.totalRecords} local record(s) found for <span className="font-mono">{step.summary.appId}</span>.</li>
            <li>{step.summary.newRecords} will be uploaded; {step.summary.identicalRecords} already in the cloud (skipped).</li>
            {step.summary.conflicts.length > 0 && <li className="text-amber-700">{step.summary.conflicts.length} record(s) differ from the cloud version.</li>}
            {step.summary.invalidRecords.length > 0 && <li className="text-red-600">{step.summary.invalidRecords.length} invalid record(s) will not be migrated.</li>}
            <li>Local data is kept on this device (it is never deleted automatically).</li>
          </ul>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-slate-500"><th>Collection</th><th>Total</th><th>Upload</th><th>Already there</th><th>Differs</th></tr>
            </thead>
            <tbody>
              {Object.entries(step.summary.perCollection).map(([c, s]) => (
                <tr key={c}><td className="font-mono">{c}</td><td>{s.total}</td><td>{s.new}</td><td>{s.identical}</td><td>{s.conflicts}</td></tr>
              ))}
            </tbody>
          </table>
          {step.summary.conflicts.length > 0 && (
            <label className="block text-xs">
              When a record differs:{" "}
              <select className="rounded border px-1 py-0.5 dark:bg-slate-800" value={policy} onChange={(e) => setPolicy(e.target.value as ConflictPolicy)}>
                <option value="MANUAL_REVIEW">Let me review each one (recommended)</option>
                <option value="KEEP_CLOUD">Keep the cloud version</option>
                <option value="SKIP">Skip these records</option>
                <option value="KEEP_LOCAL">Overwrite cloud with this device's version</option>
              </select>
            </label>
          )}
          <label className="flex items-start gap-2 text-xs">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            <span>I agree to upload this application's data to the CommonBase cloud under my account.</span>
          </label>
          <div className="flex gap-2">
            <button type="button" className={primary} disabled={!consent} onClick={() => void runMigration()}>
              Start migration
            </button>
            <button type="button" className={secondary} onClick={() => setStep({ kind: "idle" })}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {(step.kind === "migrating" || step.kind === "result") && (
        <MigrationProgress status={status} result={step.kind === "result" ? step.result : null} onCancel={() => client.cancelMigration()} onRetry={() => void runMigration()} />
      )}

      {step.kind === "result" && step.result.success && (
        <p className="font-medium text-emerald-700">
          {step.result.modeCommitted ? "Cloud storage is now active. Your data is available on all your devices." : "Migration verified."}
        </p>
      )}

      {step.kind === "result" && !step.result.success && step.result.conflicts.length > 0 && (
        <div className="space-y-2 rounded border border-amber-300 p-3 text-xs">
          <p className="font-medium">{step.result.conflicts.length} record(s) need your decision. Local storage stays active until resolved.</p>
          <ul className="max-h-40 overflow-auto">
            {step.result.conflicts.map((c) => {
              const k = `${c.collection}/${c.id}`;
              return (
                <li key={k} className="flex items-center justify-between gap-2 py-0.5">
                  <span className="font-mono">{k}</span>
                  <span className="text-slate-500">
                    local r{c.localRevision} · cloud r{c.cloudRevision} {c.kind === "CLOUD_NEWER" ? "(cloud is newer)" : c.kind === "LOCAL_NEWER" ? "(local is newer)" : ""}
                  </span>
                  <select
                    className="rounded border px-1 dark:bg-slate-800"
                    value={resolutions[k] ?? ""}
                    onChange={(e) => setResolutions({ ...resolutions, [k]: e.target.value as ConflictResolution })}
                  >
                    <option value="">Choose…</option>
                    <option value="KEEP_CLOUD">Keep cloud</option>
                    <option value="KEEP_LOCAL">Use local</option>
                    <option value="SKIP">Skip</option>
                  </select>
                </li>
              );
            })}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primary} onClick={() => resolveAndRerun("INDIVIDUAL", step.result)}>Apply my choices</button>
            <button type="button" className={secondary} onClick={() => resolveAndRerun("KEEP_CLOUD", step.result)}>Keep all cloud versions</button>
            <button type="button" className={secondary} onClick={() => resolveAndRerun("KEEP_LOCAL", step.result)}>Use all local versions</button>
          </div>
        </div>
      )}

      {step.kind === "result" && (
        <button type="button" className={secondary} onClick={() => setStep({ kind: "idle" })}>Close</button>
      )}

      {step.kind === "confirm-local" && (
        <div className="space-y-2 rounded border border-slate-200 p-3 text-xs dark:border-slate-700">
          <h4 className="text-sm font-semibold">Switch back to local storage?</h4>
          {step.summary ? (
            <ul className="list-disc pl-5">
              <li>{step.summary.cloudRecords} record(s) in the cloud; {step.summary.identical} identical on this device.</li>
              {step.summary.missingLocally > 0 && <li className="text-amber-700">{step.summary.missingLocally} cloud record(s) are not on this device.</li>}
              {step.summary.cloudNewer > 0 && <li className="text-amber-700">{step.summary.cloudNewer} record(s) are newer in the cloud.</li>}
            </ul>
          ) : (
            <p className="text-slate-500">Comparing cloud and local data… (if the cloud is unreachable you can still switch without copying)</p>
          )}
          <fieldset className="space-y-1">
            {(["MISSING_ONLY", "MISSING_AND_NEWER", "NONE"] as const).map((s) => (
              <label key={s} className="flex items-center gap-2">
                <input type="radio" name="cb-import" checked={importStrategy === s} onChange={() => setImportStrategy(s)} />
                {s === "MISSING_ONLY" ? "Copy cloud records missing on this device" : s === "MISSING_AND_NEWER" ? "Copy missing records and update older local copies" : "Don't copy anything"}
              </label>
            ))}
          </fieldset>
          <p className="text-slate-500">Cloud data is not deleted. It stays available when you enable cloud storage again.</p>
          <div className="flex gap-2">
            <button type="button" className={primary} onClick={() => void confirmLocal()}>Switch to local</button>
            <button type="button" className={secondary} onClick={() => setStep({ kind: "idle" })}>Cancel</button>
          </div>
        </div>
      )}

      {step.kind === "error" && (
        <div role="alert" className="rounded border border-red-300 bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-200">
          {step.message} {!isCloud && "Local storage remains active."}
          <div className="mt-2 flex gap-2">
            <button type="button" className={primary} onClick={step.retry}>Retry</button>
            <button type="button" className={secondary} onClick={() => setStep({ kind: "idle" })}>Close</button>
          </div>
        </div>
      )}
    </div>
  );
}

function AuthPanel({ onDone, onCancel, enableGoogle, enableSignUp }: { onDone: () => void; onCancel: () => void; enableGoogle: boolean; enableSignUp: boolean }) {
  const { client } = useCommonBase();
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onDone();
    } catch (e) {
      setError(normalizeError(e).userMessage);
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(() => (mode === "signin" ? client.auth.signInWithEmail(email, password) : client.auth.signUpWithEmail(email, password)));
  };

  return (
    <form onSubmit={submit} className="space-y-2 rounded border border-slate-200 p-3 dark:border-slate-700">
      <h4 className="font-semibold">{mode === "signin" ? "Sign in to CommonBase" : "Create a CommonBase account"}</h4>
      <input type="email" required autoComplete="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full rounded border px-2 py-1 dark:bg-slate-800" />
      <input
        type="password"
        required
        minLength={6}
        autoComplete={mode === "signin" ? "current-password" : "new-password"}
        placeholder="Password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        className="w-full rounded border px-2 py-1 dark:bg-slate-800"
      />
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primary} disabled={busy}>{mode === "signin" ? "Sign in" : "Create account"}</button>
        {enableGoogle && (
          <button type="button" className={secondary} disabled={busy} onClick={() => void run(() => client.auth.signInWithGoogle())}>
            Continue with Google
          </button>
        )}
        <button type="button" className={secondary} onClick={onCancel}>Cancel</button>
      </div>
      {enableSignUp && (
        <button type="button" className="text-xs underline" onClick={() => setMode(mode === "signin" ? "signup" : "signin")}>
          {mode === "signin" ? "No account? Create one" : "Already have an account? Sign in"}
        </button>
      )}
    </form>
  );
}
