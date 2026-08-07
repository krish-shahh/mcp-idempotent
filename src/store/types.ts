/**
 * Outcome recorded for one idempotency key.
 *
 * "complete" is the only status carrying a result — a JSON-RPC-level error
 * (transport failure, server crash) is recorded as "failed" instead of
 * cached, so a genuine retry after a real failure actually retries rather
 * than replaying a non-answer forever.
 */
export type CachedResult =
  | { status: "pending"; timestamp: number }
  | { status: "complete"; result: unknown; timestamp: number }
  | { status: "failed"; timestamp: number };

export interface IdempotencyStore {
  get(key: string): Promise<CachedResult | null>;
  /** Atomically claims a key. Returns false if it's already pending or complete. */
  reserve(key: string): Promise<boolean>;
  complete(key: string, result: CachedResult): Promise<void>;
}
