#!/usr/bin/env node
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { IdempotentProxy } from "../src/proxy.js";
import { MemoryStore } from "../src/store/memory.js";
import type { IdempotencyStore } from "../src/store/types.js";

interface ParsedArgs {
  command: string;
  commandArgs: string[];
  store: "memory" | "redis";
  redisUrl?: string;
  ttlMs?: number;
}

function printUsage(): void {
  process.stderr.write(
    [
      "Usage: mcp-idempotent [options] -- <command> [args...]",
      "",
      "Wraps an existing MCP server so retried tools/call requests can't re-execute a side effect.",
      "",
      "Options:",
      "  --store <memory|redis>   Idempotency store backend (default: memory)",
      "  --redis-url <url>        Redis connection string (default: $REDIS_URL). Required with --store redis.",
      "  --ttl-ms <n>             How long a completed call is remembered, in ms (default: 600000)",
      "  -h, --help               Show this help message",
      "",
      "Example:",
      "  npx mcp-idempotent -- node my-server.js",
      "",
    ].join("\n"),
  );
}

function parseArgs(argv: string[]): ParsedArgs {
  const separator = argv.indexOf("--");
  if (separator === -1 || separator === argv.length - 1) {
    printUsage();
    throw new UsageError('Missing target server command. Pass it after "--".');
  }

  const proxyArgs = argv.slice(0, separator);
  const [command, ...commandArgs] = argv.slice(separator + 1);
  if (!command) {
    throw new UsageError('Missing target server command. Pass it after "--".');
  }

  let store: "memory" | "redis" = "memory";
  let redisUrl = process.env.REDIS_URL;
  let ttlMs: number | undefined;

  for (let i = 0; i < proxyArgs.length; i++) {
    const arg = proxyArgs[i];
    switch (arg) {
      case "-h":
      case "--help":
        printUsage();
        process.exit(0);
        break;
      case "--store": {
        const value = proxyArgs[++i];
        if (value !== "memory" && value !== "redis") {
          throw new UsageError(`--store must be "memory" or "redis", got "${value}"`);
        }
        store = value;
        break;
      }
      case "--redis-url":
        redisUrl = proxyArgs[++i];
        break;
      case "--ttl-ms": {
        const value = Number(proxyArgs[++i]);
        if (!Number.isFinite(value) || value <= 0) {
          throw new UsageError("--ttl-ms must be a positive number");
        }
        ttlMs = value;
        break;
      }
      default:
        throw new UsageError(`Unknown option: ${arg}`);
    }
  }

  if (store === "redis" && !redisUrl) {
    throw new UsageError("--store redis requires --redis-url or $REDIS_URL");
  }

  return { command, commandArgs, store, redisUrl, ttlMs };
}

class UsageError extends Error {}

async function createStore(args: ParsedArgs): Promise<IdempotencyStore> {
  if (args.store === "memory") {
    return new MemoryStore({ ttlMs: args.ttlMs });
  }
  const [{ RedisStore }, { Redis }] = await Promise.all([import("../src/store/redis.js"), import("ioredis")]);
  const redis = new Redis(args.redisUrl!);
  return new RedisStore(redis, { ttlMs: args.ttlMs });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const store = await createStore(args);

  const upstream = new StdioClientTransport({
    command: args.command,
    args: args.commandArgs,
    stderr: "inherit",
  });
  const downstream = new StdioServerTransport();

  const proxy = new IdempotentProxy({ upstream, downstream, store });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void proxy.close().finally(() => process.exit(0));
    });
  }

  await proxy.start();
  process.stderr.write(`mcp-idempotent: proxying "${args.command} ${args.commandArgs.join(" ")}" (store: ${args.store})\n`);
}

main().catch((error) => {
  if (error instanceof UsageError) {
    process.stderr.write(`mcp-idempotent: ${error.message}\n`);
    process.exit(1);
  }
  process.stderr.write(`mcp-idempotent: fatal error: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
