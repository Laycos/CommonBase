import type { KeyValueStorage } from "../../src/adapters/LocalStorageAdapter.js";

/** In-memory Web Storage with an optional byte quota (UTF-16, like browsers). */
export class MemoryStorage implements KeyValueStorage {
  private map = new Map<string, string>();
  constructor(public quotaBytes = Infinity) {}

  get length(): number {
    return this.map.size;
  }
  key(i: number): string | null {
    return [...this.map.keys()][i] ?? null;
  }
  getItem(k: string): string | null {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    const current = this.bytes() - (this.map.has(k) ? (k.length + this.map.get(k)!.length) * 2 : 0);
    if (current + (k.length + v.length) * 2 > this.quotaBytes) {
      const err = new Error("The quota has been exceeded.");
      err.name = "QuotaExceededError";
      throw err;
    }
    this.map.set(k, String(v));
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
  clear(): void {
    this.map.clear();
  }
  keys(): string[] {
    return [...this.map.keys()];
  }
  bytes(): number {
    let n = 0;
    for (const [k, v] of this.map) n += (k.length + v.length) * 2;
    return n;
  }
}
