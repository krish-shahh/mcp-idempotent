import type { Redis } from "ioredis";
import type { CachedResult, IdempotencyStore } from "./types.js";

export interface RedisStoreOptions {
  /** How long a completed/failed entry is remembered before it expires. Default 10 minutes. */
  ttlMs?: number;
  /** Prefix applied to every key this store touches. Default "mcp-idempotent:". */
  keyPrefix?: string;
}

// Atomic claim: only set the pending marker if no entry exists, or the
// existing one already failed. Runs as a single Redis command so concurrent
// clients racing on the same key can't both win.
const RESERVE_SCRIPT = `
local existing = redis.call("GET", KEYS[1])
if existing then
  local decoded = cjson.decode(existing)
  if decoded.status ~= "failed" then
    return 0
  end
end
redis.call("SET", KEYS[1], ARGV[1], "PX", ARGV[2])
return 1
`;

/** Redis-backed idempotency store, for sharing state across proxy instances/processes. */
export class RedisStore implements IdempotencyStore {
  private readonly ttlMs: number;
  private readonly keyPrefix: string;

  constructor(private readonly redis: Redis, options: RedisStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.keyPrefix = options.keyPrefix ?? "mcp-idempotent:";
  }

  async get(key: string): Promise<CachedResult | null> {
    const raw = await this.redis.get(this.namespaced(key));
    return raw ? (JSON.parse(raw) as CachedResult) : null;
  }

  async reserve(key: string): Promise<boolean> {
    const pending: CachedResult = { status: "pending", timestamp: Date.now() };
    const claimed = await this.redis.eval(
      RESERVE_SCRIPT,
      1,
      this.namespaced(key),
      JSON.stringify(pending),
      String(this.ttlMs),
    );
    return claimed === 1;
  }

  async complete(key: string, result: CachedResult): Promise<void> {
    await this.redis.set(this.namespaced(key), JSON.stringify(result), "PX", this.ttlMs);
  }

  private namespaced(key: string): string {
    return `${this.keyPrefix}${key}`;
  }
}
