import { createHash } from "node:crypto";

/**
 * Produces a stable JSON string for arbitrary values: object keys are sorted
 * recursively so semantically identical arguments hash the same regardless
 * of key order. Array order is preserved since it's meaningful.
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[k] = sortKeysDeep((value as Record<string, unknown>)[k]);
    }
    return sorted;
  }
  return value;
}

/**
 * Derives an idempotency key that scopes a tool call to one logical run
 * (typically the lifetime of one proxy process / client session) plus the
 * tool name and a hash of its arguments. Two calls with the same runId,
 * tool name, and arguments are treated as the same logical operation —
 * this is what lets a transport-level retry be recognized as a duplicate
 * without the underlying server knowing anything about idempotency.
 */
export function deriveIdempotencyKey(runId: string, toolName: string, args: unknown): string {
  const hash = createHash("sha256").update(canonicalize(args ?? null)).digest("hex");
  return `${runId}:${toolName}:${hash}`;
}
