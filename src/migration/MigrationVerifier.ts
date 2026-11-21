import type { CommonBaseEntity } from "../types/entity.js";
import type { Scope, StorageAdapter } from "../types/storage.js";
import { contentFingerprint } from "./ConflictResolver.js";

export interface VerificationTarget {
  collection: string;
  id: string;
  expectedFingerprint: string;
  expectedOwnerId: string;
}

export interface VerificationReport {
  verified: number;
  mismatched: Array<{ collection: string; id: string; reason: "MISSING" | "CONTENT_MISMATCH" | "OWNER_MISMATCH" }>;
  perCollection: Record<string, number>;
}

/**
 * Reads migrated records back FROM THE SERVER (never from cache) and compares
 * content fingerprints, so a write merely queued offline is never reported as
 * migrated.
 */
export async function verifyMigrated(
  cloud: StorageAdapter,
  scope: Scope,
  targets: readonly VerificationTarget[],
  onProgress?: (done: number, total: number, collection: string) => void,
  chunkSize = 30,
): Promise<VerificationReport> {
  const report: VerificationReport = { verified: 0, mismatched: [], perCollection: {} };
  const byCollection = new Map<string, VerificationTarget[]>();
  for (const t of targets) {
    const list = byCollection.get(t.collection) ?? [];
    list.push(t);
    byCollection.set(t.collection, list);
  }
  let done = 0;
  for (const [collection, list] of byCollection) {
    for (let i = 0; i < list.length; i += chunkSize) {
      const chunk = list.slice(i, i + chunkSize);
      const found = await cloud.getMany(scope, collection, chunk.map((t) => t.id), { source: "server" });
      for (const t of chunk) {
        const e: CommonBaseEntity | undefined = found.get(t.id);
        if (!e) report.mismatched.push({ collection, id: t.id, reason: "MISSING" });
        else if (e.ownerId !== t.expectedOwnerId) report.mismatched.push({ collection, id: t.id, reason: "OWNER_MISMATCH" });
        else if (contentFingerprint(e) !== t.expectedFingerprint) report.mismatched.push({ collection, id: t.id, reason: "CONTENT_MISMATCH" });
        else {
          report.verified++;
          report.perCollection[collection] = (report.perCollection[collection] ?? 0) + 1;
        }
      }
      done += chunk.length;
      onProgress?.(done, targets.length, collection);
    }
  }
  return report;
}
