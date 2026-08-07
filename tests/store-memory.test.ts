import { describe, expect, it } from "vitest";
import { MemoryStore } from "../src/store/memory.js";

describe("MemoryStore", () => {
  it("returns null for a key that was never reserved", async () => {
    const store = new MemoryStore();
    expect(await store.get("missing")).toBeNull();
  });

  it("allows only one caller to claim a key", async () => {
    const store = new MemoryStore();
    const [first, second] = await Promise.all([store.reserve("key-1"), store.reserve("key-1")]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
  });

  it("returns the completed result to a caller that lost the race", async () => {
    const store = new MemoryStore();
    await store.reserve("key-1");
    await store.complete("key-1", { status: "complete", result: { ok: true }, timestamp: Date.now() });

    const cached = await store.get("key-1");
    expect(cached).toEqual({ status: "complete", result: { ok: true }, timestamp: expect.any(Number) });
  });

  it("allows a key to be reserved again after a failed attempt", async () => {
    const store = new MemoryStore();
    await store.reserve("key-1");
    await store.complete("key-1", { status: "failed", timestamp: Date.now() });

    expect(await store.reserve("key-1")).toBe(true);
  });

  it("does not allow reservation again once complete", async () => {
    const store = new MemoryStore();
    await store.reserve("key-1");
    await store.complete("key-1", { status: "complete", result: { ok: true }, timestamp: Date.now() });

    expect(await store.reserve("key-1")).toBe(false);
  });

  it("expires entries after the configured TTL", async () => {
    const store = new MemoryStore({ ttlMs: 10 });
    await store.reserve("key-1");
    await store.complete("key-1", { status: "complete", result: { ok: true }, timestamp: Date.now() });

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await store.get("key-1")).toBeNull();
    expect(await store.reserve("key-1")).toBe(true);
  });
});
