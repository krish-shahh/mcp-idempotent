import { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { RedisStore } from "../src/store/redis.js";

async function isRedisAvailable(): Promise<boolean> {
  const redis = new Redis({ lazyConnect: true, retryStrategy: () => null, connectTimeout: 300 });
  try {
    await redis.connect();
    await redis.ping();
    return true;
  } catch {
    return false;
  } finally {
    redis.disconnect();
  }
}

// These tests only run against a real Redis instance (set REDIS_URL, or run
// one on localhost:6379). They're skipped, not failed, when none is reachable.
const redisAvailable = await isRedisAvailable();

describe.runIf(redisAvailable)("RedisStore", () => {
  function createStore(): { store: RedisStore; redis: Redis } {
    const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
    const keyPrefix = `mcp-idempotent-test:${Date.now()}:${Math.random()}:`;
    return { store: new RedisStore(redis, { keyPrefix }), redis };
  }

  it("returns null for a key that was never reserved", async () => {
    const { store, redis } = createStore();
    expect(await store.get("missing")).toBeNull();
    redis.disconnect();
  });

  it("allows only one caller to claim a key", async () => {
    const { store, redis } = createStore();
    const [first, second] = await Promise.all([store.reserve("key-1"), store.reserve("key-1")]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    redis.disconnect();
  });

  it("returns the completed result to a caller that lost the race", async () => {
    const { store, redis } = createStore();
    await store.reserve("key-1");
    await store.complete("key-1", { status: "complete", result: { ok: true }, timestamp: Date.now() });

    expect(await store.get("key-1")).toEqual({ status: "complete", result: { ok: true }, timestamp: expect.any(Number) });
    redis.disconnect();
  });

  it("allows a key to be reserved again after a failed attempt", async () => {
    const { store, redis } = createStore();
    await store.reserve("key-1");
    await store.complete("key-1", { status: "failed", timestamp: Date.now() });

    expect(await store.reserve("key-1")).toBe(true);
    redis.disconnect();
  });
});
