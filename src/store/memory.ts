import type { CachedResult, IdempotencyStore } from "./types.js";

export interface MemoryStoreOptions {
  /** How long a completed/failed entry is remembered before it expires. Default 10 minutes. */
  ttlMs?: number;
}

interface Entry {
  result: CachedResult;
  expiresAt: number;
}

/** Zero-dependency, single-process idempotency store. Default backend. */
export class MemoryStore implements IdempotencyStore {
  private readonly entries = new Map<string, Entry>();
  private readonly ttlMs: number;

  constructor(options: MemoryStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
  }

  async get(key: string): Promise<CachedResult | null> {
    return this.readFresh(key)?.result ?? null;
  }

  async reserve(key: string): Promise<boolean> {
    // No `await` before the mutation below: Node's run-to-completion semantics
    // make this check-then-set atomic with respect to other concurrent callers.
    const existing = this.readFresh(key);
    if (existing && existing.result.status !== "failed") {
      return false;
    }
    const now = Date.now();
    this.entries.set(key, { result: { status: "pending", timestamp: now }, expiresAt: now + this.ttlMs });
    return true;
  }

  async complete(key: string, result: CachedResult): Promise<void> {
    this.entries.set(key, { result, expiresAt: Date.now() + this.ttlMs });
  }

  private readFresh(key: string): Entry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }
}
