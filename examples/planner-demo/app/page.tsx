"use client";
import { useState, type FormEvent } from "react";
import { useCollection, useRepository } from "@n4a/commonbase/react";
import type { TimeSheet } from "@/lib/commonbase";

export default function TimesheetsPage() {
  // Same calls in LOCAL and CLOUD mode — no keys, no paths.
  const repo = useRepository<TimeSheet>("timesheets");
  const { items, loading, error, hasPendingWrites } = useCollection<TimeSheet>("timesheets", { limit: 100, orderBy: { field: "month", direction: "desc" } });
  const [form, setForm] = useState({ clientId: "CLIENT001", month: "2026-11", days: "18" });
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    try {
      await repo.create({ clientId: form.clientId, month: form.month, days: Number(form.days) });
    } catch (err) {
      setFormError((err as { userMessage?: string }).userMessage ?? String(err));
    }
  };

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Timesheets</h1>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
        <label className="text-sm">Client<input className="ml-1 rounded border px-2 py-1 dark:bg-slate-800" value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} /></label>
        <label className="text-sm">Month<input className="ml-1 rounded border px-2 py-1 dark:bg-slate-800" value={form.month} onChange={(e) => setForm({ ...form, month: e.target.value })} /></label>
        <label className="text-sm">Days<input type="number" className="ml-1 w-20 rounded border px-2 py-1 dark:bg-slate-800" value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value })} /></label>
        <button className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white">Add</button>
        {formError && <p className="w-full text-sm text-red-600">{formError}</p>}
      </form>
      {error && <p className="text-sm text-red-600">{error.userMessage}</p>}
      {loading ? (
        <p className="text-slate-500">Loading…</p>
      ) : items.length === 0 ? (
        <p className="text-slate-500">No timesheets yet.</p>
      ) : (
        <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-700 dark:bg-slate-900">
          {items.map((t) => (
            <li key={t.id} className="flex items-center gap-3 px-3 py-2 text-sm">
              <span className="font-mono text-xs text-slate-400">{t.id.slice(0, 8)}</span>
              <span className="font-medium">{t.clientId}</span>
              <span>{t.month}</span>
              <span>{t.days} days</span>
              <button className="ml-auto text-xs underline" onClick={() => void repo.update(t.id, { days: t.days + 1 })}>+1 day</button>
              <button className="text-xs text-red-600 underline" onClick={() => void repo.delete(t.id)}>Delete</button>
            </li>
          ))}
        </ul>
      )}
      {hasPendingWrites && <p className="text-xs text-amber-600">Some changes are waiting for server confirmation.</p>}
    </div>
  );
}
