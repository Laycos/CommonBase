"use client";
import { useRef, useState } from "react";
import { StorageModeToggle, useCommonBase } from "@n4a/commonbase/react";

export default function SettingsPage() {
  const { client, storageMode } = useCommonBase();
  const fileInput = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState<string | null>(null);

  const exportBackup = async () => {
    const backup = await client.exportData(storageMode);
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `planner-backup-${backup.exportedAt.slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const importBackup = async (file: File) => {
    try {
      const report = await client.importLocalData(await file.text(), { strategy: "SKIP_EXISTING" });
      setMessage(`Imported ${report.imported}, skipped ${report.skipped}, failed ${report.failed.length}.`);
    } catch (e) {
      setMessage((e as { userMessage?: string }).userMessage ?? String(e));
    }
  };

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Storage settings</h1>
      <StorageModeToggle />
      <section className="space-y-2 rounded-lg border border-slate-200 bg-white p-4 text-sm dark:border-slate-700 dark:bg-slate-900">
        <h2 className="font-semibold">Backup</h2>
        <p className="text-slate-600 dark:text-slate-300">Export your {storageMode === "CLOUD" ? "cloud" : "local"} data as JSON, or restore a backup into this browser.</p>
        <div className="flex gap-2">
          <button className="rounded border px-3 py-1.5" onClick={() => void exportBackup()}>Export JSON</button>
          <button className="rounded border px-3 py-1.5" onClick={() => fileInput.current?.click()}>Restore into local storage…</button>
          <input ref={fileInput} type="file" accept="application/json" hidden onChange={(e) => e.target.files?.[0] && void importBackup(e.target.files[0])} />
        </div>
        {message && <p>{message}</p>}
      </section>
    </div>
  );
}
