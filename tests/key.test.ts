import { describe, expect, it } from "vitest";
import { canonicalize, deriveIdempotencyKey } from "../src/key.js";

describe("canonicalize", () => {
  it("produces identical output regardless of object key order", () => {
    expect(canonicalize({ a: 1, b: 2 })).toBe(canonicalize({ b: 2, a: 1 }));
  });

  it("preserves array order", () => {
    expect(canonicalize([1, 2, 3])).not.toBe(canonicalize([3, 2, 1]));
  });

  it("sorts keys of nested objects", () => {
    expect(canonicalize({ outer: { z: 1, a: 2 } })).toBe(canonicalize({ outer: { a: 2, z: 1 } }));
  });
});

describe("deriveIdempotencyKey", () => {
  it("is stable for identical runId, tool, and arguments", () => {
    const args = { orderId: "order-1", amountCents: 500 };
    expect(deriveIdempotencyKey("run-1", "charge_card", args)).toBe(deriveIdempotencyKey("run-1", "charge_card", { ...args }));
  });

  it("differs when arguments differ", () => {
    expect(deriveIdempotencyKey("run-1", "charge_card", { orderId: "order-1" })).not.toBe(
      deriveIdempotencyKey("run-1", "charge_card", { orderId: "order-2" }),
    );
  });

  it("differs when runId differs", () => {
    const args = { orderId: "order-1" };
    expect(deriveIdempotencyKey("run-1", "charge_card", args)).not.toBe(deriveIdempotencyKey("run-2", "charge_card", args));
  });

  it("differs when tool name differs", () => {
    const args = { orderId: "order-1" };
    expect(deriveIdempotencyKey("run-1", "charge_card", args)).not.toBe(deriveIdempotencyKey("run-1", "refund_card", args));
  });
});
