# Spec: MCP Idempotency Proxy

## Context / Prior Art
A retried MCP tool call can re-execute a side effect (double charge, duplicate
ticket, etc.). This has been checked against the current landscape and is a
real, unclaimed gap:

- **MCP core spec**: SEP-1686 ("Tasks", Final, Oct 2025) adds an idempotency
  mechanism, but scoped narrowly to task creation — a client-generated task ID
  lets the server reject a duplicate with an error, so a retried
  task-augmented request can't spawn a second task. It says nothing about an
  ordinary `tools/call`, which is the common case (most tool calls aren't
  tasks). There is also an `idempotentHint` tool annotation, but it's a static
  declaration ("this tool happens to be idempotent"), not an enforcement
  mechanism — nothing in the protocol checks it or acts on it.
- **Existing OSS MCP gateways** (IBM/mcp-context-forge, microsoft/mcp-gateway,
  MikkoParkkola/mcp-gateway, aws/mcp-proxy-for-aws): ship auth, rate limiting,
  observability, and in one case circuit breakers. None ship idempotency-key
  deduplication of tool calls.
- **DIY precedent**: found blog-post-level Redis middleware snippets solving
  this per-project, for tools a team already owns. No packaged, reusable,
  transport-level version exists.

  (An earlier draft of this doc cited an arXiv paper as "closest prior art"
  describing caller-supplied idempotency keys for tool calls. That citation
  was checked against the actual paper and was wrong — the paper exists but
  covers a different topic entirely. Removed rather than replaced with an
  unverified substitute.)

The gap, specifically: an open-source, MCP-transport-aware proxy that adds
idempotency-key deduplication generically, in front of *any* existing,
unmodified MCP server. That combination doesn't exist yet.

## Objective
A retried MCP tool call should never re-execute a side effect. This proxy
sits transparently in front of any existing, unmodified MCP server and adds
Stripe-style idempotency-key deduplication to `tools/call`. If the same
logical call is seen twice, the second call returns the cached result instead
of hitting the tool again.

Success = a developer runs `npx mcp-idempotent -- <their-server-command>` and
their existing MCP server is retry-safe with zero code changes on the server
side.

## Tech Stack
- TypeScript, Node 20+
- `@modelcontextprotocol/sdk` (official TS SDK, Streamable HTTP transport)
- Storage: in-memory adapter (default, zero deps) + Redis adapter (`ioredis`)
- Vitest for tests, tsup for build
- Demo/benchmark driver: `@anthropic-ai/sdk`, Claude does the tool-calling in
  the real-world demo (requires `ANTHROPIC_API_KEY` at demo/bench runtime)

## Commands
Build: npm run build
Test: npm test
Lint: npm run lint
Dev (run proxy against local demo server): npm run dev
Demo (Claude-driven retry demo): npm run demo
Benchmark: npm run bench

## Project Structure
src/proxy.ts        → core proxy: intercepts tools/call, computes key, checks store
src/store/           → storage adapters (memory.ts, redis.ts) behind one interface
src/key.ts           → idempotency key derivation (run_id + tool + arg hash)
bin/cli.ts           → npx entrypoint, wraps a target MCP server process
demo/server.ts       → mock MCP tool server (e.g. charge_card) with a simulated
                        dropped-response mode
demo/run.ts          → drives Claude (tool use) against demo/server.ts, with and
                        without the proxy, logs execution counts
bench/run.ts         → reproducible benchmark: added latency + duplicate rate
bench/results.md     → committed output of the last benchmark run
tests/                → unit + integration tests
README.md            → the pitch, the demo GIF, quickstart

## Code Style
One real snippet, this is the shape everything else follows:

```ts
export interface IdempotencyStore {
  get(key: string): Promise<CachedResult | null>;
  reserve(key: string): Promise<boolean>; // atomic claim, false if already claimed
  complete(key: string, result: CachedResult): Promise<void>;
}
```

Small interfaces, dependency-injected stores, no global state, explicit
async/await over promise chains.

## Testing Strategy
- Unit tests per module (key derivation, each store adapter) — Vitest
- Integration test: real MCP client → proxy → mock server, simulate a dropped
  response, assert the tool handler fires exactly once
- Benchmark is separate from tests: measures added latency and duplicate
  rate, results committed to `bench/results.md`, not asserted in CI
  (informational, not a pass/fail gate)

## Boundaries
- **Always**: run tests before any commit, keep the store interface as the
  only way a backend touches state, no telemetry/phone-home in the default
  build, never claim a benchmark number that wasn't actually measured
- **Ask first**: adding any dependency beyond the SDK + one storage client,
  changing the CLI's default flags, anything touching how keys are derived
  (that's the correctness-critical part)
- **Never**: silently swallow a store failure and let a duplicate through,
  commit Redis credentials or example secrets to the repo

## Success Criteria
- `npx mcp-idempotent -- node my-server.js` works against an unmodified,
  arbitrary MCP server with no server-side changes
- `demo/run.ts` shows, with real Claude API tool-use calls against
  `demo/server.ts`: 2 tool executions without the proxy, 1 execution with it,
  identical input, identical simulated drop
- `bench/results.md` reports added p50/p99 latency per call (target: sub-5ms
  with the in-memory store) and duplicate-execution rate across N forced
  retries — 0% with the proxy vs. a measured non-zero baseline without it
- README leads with the before/after result and the SEP-1686 citation, not
  the architecture — that's what's meant to travel on X

## Resolved
- Package name: **`mcp-idempotent`** (confirmed)
- Distribution: repo + demo + benchmark first. X launch thread and a more
  detailed technical write-up (to be published on the author's personal
  site) both come *after* real `bench/results.md` numbers exist — no
  marketing copy gets drafted against numbers that haven't been measured yet.

## Implementation Notes (as built)

- **Key derivation** (`src/key.ts`): `deriveIdempotencyKey(runId, toolName, args)`
  hashes canonicalized (key-sorted, order-independent) JSON of `args` and
  combines it with `runId` + `toolName`. `runId` defaults to one UUID per
  `IdempotentProxy` instance — i.e. one per proxy process / client session —
  so identical calls across unrelated sessions never collide. Callers can
  override with an explicit key via `params._meta["idempotency-key"]`.
- **Store semantics** (`src/store/types.ts`): `CachedResult.status` is one of
  `pending | complete | failed`. Only `complete` carries a cached `result`.
  A JSON-RPC-level error from the real server is recorded as `failed`, not
  cached — this makes the key reservable again, so a genuine retry after a
  real failure actually re-executes instead of replaying a non-answer
  forever. This is the load-bearing distinction between "the tool ran and
  produced an answer (including a tool-level `isError` result)" and "the
  call never reached a conclusion."
- **Concurrency**: `MemoryStore.reserve()` is synchronous under the hood
  (no `await` before the check-and-set) so Node's run-to-completion
  semantics make it atomic against concurrent callers. `RedisStore.reserve()`
  uses a single Lua script (`GET` + conditional `SET`) for the same
  guarantee across processes.
- **Proxy relay** (`src/proxy.ts`): everything is relayed verbatim in both
  directions except `tools/call` requests. A duplicate seen while the
  original is still in flight polls the store (`waitForCompletion`) rather
  than being rejected outright — this is what lets a proxied retry that
  arrives before the real server responds still get the right answer.
- **README visuals**: static hand-drawn-style diagrams (`docs/compare.png`,
  `docs/proxy.png`), not a GIF or video. An animated before/after GIF was
  tried first and dropped — too busy for a README; a clean before/after
  comparison diagram plus an architecture diagram read faster and don't
  need to be re-recorded every time the flow changes.
