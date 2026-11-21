"use client";
import type { MigrationPhase, MigrationResult, MigrationStatus } from "../types/migration.js";

const PHASES: MigrationPhase[] = ["AUTHENTICATING", "ANALYZING", "VALIDATING", "BACKUP", "MIGRATING", "VERIFYING", "COMPLETED"];

const PHASE_LABEL: Record<MigrationPhase, string> = {
  INITIALIZING: "Initializing",
  AUTHENTICATING: "Authenticating",
  ANALYZING: "Analyzing",
  VALIDATING: "Validating",
  BACKUP: "Backup",
  MIGRATING: "Migrating",
  VERIFYING: "Verifying",
  COMPLETED: "Completed",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
};

export interface MigrationProgressProps {
  status: MigrationStatus | null;
  result?: MigrationResult | null;
  title?: string;
  onCancel?: () => void;
  onRetry?: () => void;
  className?: string;
}

/** Real progress (driven by acknowledged work, never a timer). */
export function MigrationProgress({ status, result, title = "CommonBase Migration", onCancel, onRetry, className = "" }: MigrationProgressProps) {
  if (!status) return null;
  const running = !["COMPLETED", "FAILED", "CANCELLED"].includes(status.phase) && !status.interrupted;
  const failed = status.phase === "FAILED" || status.phase === "CANCELLED" || status.interrupted;
  const statusText = status.interrupted
    ? "Interrupted — can be resumed"
    : status.phase === "COMPLETED"
      ? status.conflictRecords || status.failedRecords
        ? "Completed with issues"
        : "Migration completed"
      : status.phase === "FAILED"
        ? "Migration failed"
        : status.phase === "CANCELLED"
          ? "Migration cancelled"
          : `${PHASE_LABEL[status.phase]}…`;
  const currentIdx = PHASES.indexOf(status.phase);
  const barColor = failed ? "bg-red-500" : status.phase === "COMPLETED" ? "bg-emerald-500" : "bg-blue-600";

  return (
    <section className={`rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 ${className}`} aria-live="polite">
      <h3 className="mb-2 text-base font-semibold">{title}</h3>
      <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1">
        <dt className="text-slate-500">Source</dt>
        <dd>LocalStorage</dd>
        <dt className="text-slate-500">Destination</dt>
        <dd>Firebase CommonBase</dd>
        {status.currentCollection && (
          <>
            <dt className="text-slate-500">Current collection</dt>
            <dd className="font-mono">{status.currentCollection}</dd>
          </>
        )}
      </dl>

      <div className="mt-3">
        <div className="mb-1 flex justify-between">
          <span>Progress: {status.progressPercent}%</span>
          <span className="text-slate-500">
            {PHASE_LABEL[status.phase]} {running ? `(${status.phaseProgressPercent}%)` : ""}
          </span>
        </div>
        <div
          className="h-2 w-full overflow-hidden rounded bg-slate-200 dark:bg-slate-700"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={status.progressPercent}
          aria-label="Migration progress"
        >
          <div className={`h-full transition-all ${barColor}`} style={{ width: `${status.progressPercent}%` }} />
        </div>
      </div>

      <ol className="mt-3 flex flex-wrap gap-1 text-xs">
        {PHASES.map((p, i) => (
          <li
            key={p}
            className={`rounded px-2 py-0.5 ${
              i < currentIdx || status.phase === "COMPLETED"
                ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-100"
                : i === currentIdx
                  ? "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-100"
                  : "bg-slate-100 text-slate-500 dark:bg-slate-800"
            }`}
          >
            {PHASE_LABEL[p]}
          </li>
        ))}
      </ol>

      <p className="mt-3">
        Migrated: {status.migratedRecords}/{status.totalRecords} records
        {status.skippedRecords > 0 && <> · Skipped (already in cloud): {status.skippedRecords}</>}
        {status.conflictRecords > 0 && <> · Needs review: {status.conflictRecords}</>}
        {status.failedRecords > 0 && <span className="text-red-600"> · Failed: {status.failedRecords}</span>}
      </p>
      <p className="mt-1 font-medium">Status: {statusText}</p>
      {status.errorMessage && <p className="mt-1 text-red-600" role="alert">{status.errorMessage}</p>}

      {result && (result.failures.length > 0 || result.conflicts.length > 0) && (
        <details className="mt-2">
          <summary className="cursor-pointer text-slate-600">Details per collection</summary>
          <table className="mt-1 w-full text-xs">
            <thead>
              <tr className="text-left text-slate-500">
                <th>Collection</th><th>Total</th><th>Migrated</th><th>Skipped</th><th>Review</th><th>Failed</th><th>Verified</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(result.perCollection).map(([c, s]) => (
                <tr key={c}>
                  <td className="font-mono">{c}</td><td>{s.total}</td><td>{s.migrated}</td><td>{s.skipped}</td><td>{s.conflicts}</td><td>{s.failed}</td><td>{s.verified}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      <div className="mt-3 flex gap-2">
        {running && onCancel && (
          <button type="button" onClick={onCancel} className="rounded border border-slate-300 px-3 py-1 hover:bg-slate-50 dark:border-slate-600 dark:hover:bg-slate-800">
            Cancel
          </button>
        )}
        {failed && onRetry && (
          <button type="button" onClick={onRetry} className="rounded bg-blue-600 px-3 py-1 text-white hover:bg-blue-700">
            {status.interrupted ? "Resume" : "Retry"}
          </button>
        )}
      </div>
      {running && <p className="mt-2 text-xs text-slate-500">Cancelling stops pending batches; records already uploaded stay in the cloud. Local data is never deleted.</p>}
    </section>
  );
}
