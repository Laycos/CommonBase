import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";
import { Providers } from "@/components/Providers";
import { ModeBadge } from "@/components/ModeBadge";

export const metadata = { title: "Planner — CommonBase demo" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
        <Providers>
          <header className="border-b border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
            <nav className="mx-auto flex max-w-3xl items-center gap-4">
              <Link href="/" className="font-semibold">Planner</Link>
              <Link href="/settings" className="text-sm text-slate-600 dark:text-slate-300">Settings</Link>
              <span className="ml-auto"><ModeBadge /></span>
            </nav>
          </header>
          <main className="mx-auto max-w-3xl p-4">{children}</main>
        </Providers>
      </body>
    </html>
  );
}
