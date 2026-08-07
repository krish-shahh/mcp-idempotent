import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { IdempotentProxy } from "../src/proxy.js";
import { MemoryStore } from "../src/store/memory.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function setUp(toolHandler: (args: { orderId: string }) => Promise<{ content: Array<{ type: "text"; text: string }> }>) {
  const server = new McpServer({ name: "mock-server", version: "0.1.0" });
  server.registerTool("charge_card", { inputSchema: { orderId: z.string() } }, toolHandler);

  const [serverTransport, upstreamTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const [downstreamTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const proxy = new IdempotentProxy({
    upstream: upstreamTransport,
    downstream: downstreamTransport,
    store: new MemoryStore(),
    runId: "test-run",
  });
  await proxy.start();

  const client = new Client({ name: "test-client", version: "0.1.0" });
  await client.connect(clientTransport);

  return { client, proxy };
}

describe("IdempotentProxy integration", () => {
  it("executes the tool exactly once when a retry arrives while the original call is still in flight", async () => {
    let executions = 0;
    const { client } = await setUp(async ({ orderId }) => {
      executions++;
      if (executions === 1) {
        // Simulate a response that's slow enough for the caller to have already
        // given up and retried before it arrives.
        await sleep(50);
      }
      return { content: [{ type: "text", text: `charged ${orderId}` }] };
    });

    const firstCall = client.callTool({ name: "charge_card", arguments: { orderId: "order-1" } });
    await sleep(10); // ensure the first call is in flight before the "retry" fires
    const retryCall = client.callTool({ name: "charge_card", arguments: { orderId: "order-1" } });

    const [firstResult, retryResult] = await Promise.all([firstCall, retryCall]);

    expect(executions).toBe(1);
    expect(retryResult).toEqual(firstResult);
  });

  it("returns the cached result for a call repeated after the original already completed", async () => {
    let executions = 0;
    const { client } = await setUp(async ({ orderId }) => {
      executions++;
      return { content: [{ type: "text", text: `charged ${orderId}` }] };
    });

    const firstResult = await client.callTool({ name: "charge_card", arguments: { orderId: "order-1" } });
    const secondResult = await client.callTool({ name: "charge_card", arguments: { orderId: "order-1" } });

    expect(executions).toBe(1);
    expect(secondResult).toEqual(firstResult);
  });

  it("executes the tool again for a different orderId", async () => {
    let executions = 0;
    const { client } = await setUp(async ({ orderId }) => {
      executions++;
      return { content: [{ type: "text", text: `charged ${orderId}` }] };
    });

    await client.callTool({ name: "charge_card", arguments: { orderId: "order-1" } });
    await client.callTool({ name: "charge_card", arguments: { orderId: "order-2" } });

    expect(executions).toBe(2);
  });
});
