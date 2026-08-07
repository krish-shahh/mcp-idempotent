# Benchmark Results

_Last run: 2026-08-07T02:22:59.437Z_

Reproduce with `npm run bench`. Store: in-memory (default adapter).

## Added latency

200 calls to `charge_card` with a unique `orderId` each time (no dedup hits), so this isolates the proxy's per-call relay overhead.

| | p50 (ms) | p99 (ms) |
|---|---:|---:|
| Direct (no proxy) | 0.08 | 0.74 |
| Through mcp-idempotent | 0.15 | 0.77 |
| **Added overhead** | **0.07** | **0.02** |

## Duplicate-execution rate

5 identical `charge_card` calls (same `orderId` and arguments) issued back-to-back per scenario, simulating a caller retrying the same logical operation.

| | Executions | Duplicate rate |
|---|---:|---:|
| Direct (no proxy) | 5 | 80% |
| Through mcp-idempotent | 1 | 0% |
