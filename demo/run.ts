#!/usr/bin/env node
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * Drives Claude's real tool-use against demo/server.ts, once talking to it
 * directly and once through the mcp-idempotent proxy, with an identical
 * simulated dropped response in both runs. This is the concrete before/after
 * the README leads with: 2 tool executions without the proxy, 1 with it.
 */

const MODEL = "claude-opus-5";
const ORDER_ID_DIRECT = "order-without-proxy";
const ORDER_ID_PROXY = "order-with-proxy";
const CLIENT_TIMEOUT_MS = 1000;
const RETRY_TIMEOUT_MS = 30_000;

const TSX_BIN = path.join(process.cwd(), "node_modules", ".bin", "tsx");
const SERVER_SCRIPT = path.join(process.cwd(), "demo", "server.ts");
const CLI_SCRIPT = path.join(process.cwd(), "bin", "cli.ts");

const CHARGE_CARD_TOOL: Anthropic.Tool = {
  name: "charge_card",
  description: "Charge a card for an order.",
  input_schema: {
    type: "object",
    properties: {
      orderId: { type: "string", description: "Idempotent identifier for the order being charged" },
      amountCents: { type: "integer", description: "Amount to charge, in cents" },
      card: { type: "string", description: "Card identifier, e.g. last 4 digits" },
      simulateDrop: { type: "boolean", description: "Demo flag: simulate the response being lost in transit" },
    },
    required: ["orderId", "amountCents", "card"],
  },
};

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.find((block) => block.type === "text")?.text ?? "";
}

async function callChargeCardWithSimulatedRetry(client: Client, args: Record<string, unknown>): Promise<string> {
  try {
    return await withTimeout(callTool(client, "charge_card", args), CLIENT_TIMEOUT_MS);
  } catch {
    console.log("  [caller] no response within timeout — retrying the identical call");
    return await withTimeout(callTool(client, "charge_card", args), RETRY_TIMEOUT_MS);
  }
}

async function runScenario(label: string, orderId: string, command: string, args: string[]): Promise<void> {
  console.log(`\n=== ${label} ===`);

  const transport = new StdioClientTransport({ command, args, stderr: "inherit" });
  const client = new Client({ name: "mcp-idempotent-demo", version: "0.1.0" });
  await client.connect(transport);

  const anthropic = new Anthropic();
  const chargeArgs = { orderId, amountCents: 4999, card: "4242", simulateDrop: true };

  const initialMessages: Anthropic.MessageParam[] = [
    {
      role: "user",
      content:
        `Charge card 4242 for $49.99 for order ${orderId}. ` +
        "Set simulateDrop to true on the charge_card call — we're testing retry handling for a dropped response.",
    },
  ];

  const firstResponse = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 1024,
    tools: [CHARGE_CARD_TOOL],
    messages: initialMessages,
  });

  const toolUse = firstResponse.content.find((block): block is Anthropic.ToolUseBlock => block.type === "tool_use");
  if (!toolUse || toolUse.name !== "charge_card") {
    throw new Error(`Claude did not call charge_card for ${label}`);
  }

  const toolResultText = await callChargeCardWithSimulatedRetry(client, chargeArgs);

  const finalResponse = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 1024,
    tools: [CHARGE_CARD_TOOL],
    messages: [
      ...initialMessages,
      { role: "assistant", content: firstResponse.content },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolUse.id, content: toolResultText }],
      },
    ],
  });

  const finalText = finalResponse.content.find((block): block is Anthropic.TextBlock => block.type === "text")?.text ?? "";
  const executionCount = await callTool(client, "_debug_execution_count", { orderId });

  console.log(`  Claude's summary: ${finalText}`);
  console.log(`  charge_card actually executed ${executionCount} time(s) for ${orderId}`);

  await client.close();
}

async function main(): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("Set ANTHROPIC_API_KEY to run the demo (Claude drives the tool calls).");
    process.exit(1);
  }

  await runScenario("Without mcp-idempotent", ORDER_ID_DIRECT, TSX_BIN, [SERVER_SCRIPT]);
  await runScenario("With mcp-idempotent", ORDER_ID_PROXY, TSX_BIN, [CLI_SCRIPT, "--", TSX_BIN, SERVER_SCRIPT]);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
