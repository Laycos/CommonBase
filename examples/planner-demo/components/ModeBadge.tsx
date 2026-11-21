"use client";
import { useCommonBase } from "@n4a/commonbase/react";

export function ModeBadge() {
  const { ready, storageMode, state } = useCommonBase();
  if (!ready) return <span className="text-xs text-slate-400">…</span>;
  return (
    <span className={`rounded px-2 py-0.5 text-xs font-semibold ${storageMode === "CLOUD" ? "bg-blue-100 text-blue-800" : "bg-slate-200 text-slate-700"}`}>
      {storageMode === "CLOUD" ? `Cloud · ${state.auth.user?.email ?? "signed out"}` : "Local"}
      {state.cloud.pendingWrites > 0 && " · syncing…"}
    </span>
  );
}
