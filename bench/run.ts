#!/usr/bin/env node
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * Reproducible benchmark: added per-call latency from the proxy, and the
 * duplicate-execution rate under forced retries, with vs. without the proxy
 * in front of the same mock server. Informational — not asserted in CI.
 */

const TSX_BIN = path.join(process.cwd(), "node_modules", ".bin", "tsx");
const SERVER_SCRIPT = path.join(process.cwd(), "demo", "server.ts");
const CLI_SCRIPT = path.join(process.cwd(), "bin", "cli.ts");
const RESULTS_PATH = path.join(process.cwd(), "bench", "results.md");

const LATENCY_ITERATIONS = 200;
const FORCED_RETRIES = 5;

async function connect(command: string, args: string[]): Promise<Client> {
  const transport = new StdioClientTransport({ command, args, stderr: "inherit" });
  const client = new Client({ name: "mcp-idempotent-bench", version: "0.1.0" });
  await client.connect(transport);
  return client;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.find((block) => block.type === "text")?.text ?? "";
}

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.floor(p * sorted.length));
  return sorted[index];
}

async function measureLatency(client: Client, label: string): Promise<{ p50: number; p99: number }> {
  const samples: number[] = [];
  for (let i = 0; i < LATENCY_ITERATIONS; i++) {
    const start = performance.now();
    await client.callTool({
      name: "charge_card",
      arguments: { orderId: `latency-${label}-${i}`, amountCents: 100, card: "4242" },
    });
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return { p50: percentile(samples, 0.5), p99: percentile(samples, 0.99) };
}

async function measureDuplicateRate(client: Client, orderId: string): Promise<number> {
  for (let i = 0; i < FORCED_RETRIES; i++) {
    await client.callTool({
      name: "charge_card",
      arguments: { orderId, amountCents: 500, card: "4242" },
    });
  }
  const executions = Number(await callTool(client, "_debug_execution_count", { orderId }));
  return (executions - 1) / FORCED_RETRIES;
}

function formatMs(ms: number): string {
  return ms.toFixed(2);
}

function formatRate(rate: number): string {
  return `${(rate * 100).toFixed(0)}%`;
}

async function main(): Promise<void> {
  const directClient = await connect(TSX_BIN, [SERVER_SCRIPT]);
  const directLatency = await measureLatency(directClient, "direct");
  const directDupRate = await measureDuplicateRate(directClient, "bench-dup-direct");
  await directClient.close();

  const proxyClient = await connect(TSX_BIN, [CLI_SCRIPT, "--", TSX_BIN, SERVER_SCRIPT]);
  const proxyLatency = await measureLatency(proxyClient, "proxy");
  const proxyDupRate = await measureDuplicateRate(proxyClient, "bench-dup-proxy");
  await proxyClient.close();

  const report = `# Benchmark Results

_Last run: ${new Date().toISOString()}_

Reproduce with \`npm run bench\`. Store: in-memory (default adapter).

## Added latency

${LATENCY_ITERATIONS} calls to \`charge_card\` with a unique \`orderId\` each time (no dedup hits), so this isolates the proxy's per-call relay overhead.

| | p50 (ms) | p99 (ms) |
|---|---:|---:|
| Direct (no proxy) | ${formatMs(directLatency.p50)} | ${formatMs(directLatency.p99)} |
| Through mcp-idempotent | ${formatMs(proxyLatency.p50)} | ${formatMs(proxyLatency.p99)} |
| **Added overhead** | **${formatMs(proxyLatency.p50 - directLatency.p50)}** | **${formatMs(proxyLatency.p99 - directLatency.p99)}** |

## Duplicate-execution rate

${FORCED_RETRIES} identical \`charge_card\` calls (same \`orderId\` and arguments) issued back-to-back per scenario, simulating a caller retrying the same logical operation.

| | Executions | Duplicate rate |
|---|---:|---:|
| Direct (no proxy) | ${Math.round(directDupRate * FORCED_RETRIES) + 1} | ${formatRate(directDupRate)} |
| Through mcp-idempotent | ${Math.round(proxyDupRate * FORCED_RETRIES) + 1} | ${formatRate(proxyDupRate)} |
`;

  await writeFile(RESULTS_PATH, report, "utf8");
  console.log(report);
  console.log(`Written to ${RESULTS_PATH}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
