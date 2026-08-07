#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod";

/**
 * Mock payment server for the idempotency demo. It has no idea a proxy
 * might sit in front of it — it just executes charge_card whenever asked.
 *
 * To simulate a response getting lost in transit (dropped connection, load
 * balancer timeout, etc.), the FIRST execution for a given orderId with
 * simulateDrop=true actually runs the charge and then stalls for
 * DROP_DELAY_MS before replying — long enough that a caller with a shorter
 * timeout gives up and retries before this response ever arrives.
 */
const DROP_DELAY_MS = 2500;

const executionCounts = new Map<string, number>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const server = new McpServer({ name: "mcp-idempotent-demo-server", version: "0.1.0" });

server.registerTool(
  "charge_card",
  {
    description:
      "Charge a card for an order. Demo tool: set simulateDrop=true to simulate the response " +
      "being lost in transit on the first attempt for a given orderId (the charge still happens).",
    inputSchema: {
      orderId: z.string().describe("Idempotent identifier for the order being charged"),
      amountCents: z.number().int().positive().describe("Amount to charge, in cents"),
      card: z.string().describe("Card identifier, e.g. last 4 digits"),
      simulateDrop: z.boolean().optional().default(false),
    },
  },
  async ({ orderId, amountCents, card, simulateDrop }) => {
    const previousCount = executionCounts.get(orderId) ?? 0;
    const isFirstAttempt = previousCount === 0;
    executionCounts.set(orderId, previousCount + 1);
    process.stderr.write(`[demo-server] charge_card executed for ${orderId} (execution #${previousCount + 1})\n`);

    if (simulateDrop && isFirstAttempt) {
      await sleep(DROP_DELAY_MS);
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `Charged $${(amountCents / 100).toFixed(2)} to card ${card} for order ${orderId}.`,
        },
      ],
    };
  },
);

server.registerTool(
  "_debug_execution_count",
  {
    description: "Demo/testing only: returns how many times charge_card has actually run for an orderId.",
    inputSchema: { orderId: z.string() },
  },
  async ({ orderId }) => ({
    content: [{ type: "text" as const, text: String(executionCounts.get(orderId) ?? 0) }],
  }),
);

await server.connect(new StdioServerTransport());
