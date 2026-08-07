import { randomUUID } from "node:crypto";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  isJSONRPCRequest,
  isJSONRPCErrorResponse,
  type JSONRPCMessage,
  type JSONRPCRequest,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { deriveIdempotencyKey } from "./key.js";
import type { CachedResult, IdempotencyStore } from "./store/types.js";

const CALL_TOOL_METHOD = "tools/call";
const IDEMPOTENCY_KEY_META_FIELD = "idempotency-key";

export interface IdempotentProxyOptions {
  /** Transport connected to the real, unmodified MCP server — the proxy is its client. */
  upstream: Transport;
  /** Transport connected to the calling MCP host — the proxy is its server. */
  downstream: Transport;
  store: IdempotencyStore;
  /**
   * Scopes derived keys to one logical run so identical calls across unrelated
   * sessions never collide. Defaults to a fresh UUID per proxy instance, which
   * is correct for the common case of one proxy process per client session.
   */
  runId?: string;
  /** How long to wait for an in-flight duplicate to finish before giving up, in ms. Default 30000. */
  waitTimeoutMs?: number;
  /** Poll interval while waiting for an in-flight duplicate, in ms. Default 50. */
  pollIntervalMs?: number;
}

interface InFlightCall {
  key: string;
  downstreamId: RequestId;
}

/**
 * Sits between an MCP host and a real MCP server. Every message is relayed
 * verbatim in both directions except `tools/call` requests, which are
 * deduplicated by idempotency key: the first call executes for real, and any
 * duplicate seen while it's in flight or after it completed gets the same
 * result back without touching the underlying tool again.
 */
export class IdempotentProxy {
  private readonly upstream: Transport;
  private readonly downstream: Transport;
  private readonly store: IdempotencyStore;
  private readonly runId: string;
  private readonly waitTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly inFlightCalls = new Map<RequestId, InFlightCall>();

  constructor(options: IdempotentProxyOptions) {
    this.upstream = options.upstream;
    this.downstream = options.downstream;
    this.store = options.store;
    this.runId = options.runId ?? randomUUID();
    this.waitTimeoutMs = options.waitTimeoutMs ?? 30_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 50;
  }

  async start(): Promise<void> {
    this.upstream.onmessage = (message) => this.handleUpstreamMessage(message);
    this.downstream.onmessage = (message) => {
      void this.handleDownstreamMessage(message);
    };
    this.downstream.onclose = () => {
      void this.upstream.close();
    };
    this.upstream.onclose = () => {
      void this.downstream.close();
    };
    if (this.upstream.onerror === undefined) {
      this.upstream.onerror = (error) => this.downstream.onerror?.(error);
    }

    await this.upstream.start();
    await this.downstream.start();
  }

  async close(): Promise<void> {
    await this.downstream.close();
    await this.upstream.close();
  }

  private handleUpstreamMessage(message: JSONRPCMessage): void {
    const messageId = "id" in message ? message.id : undefined;
    const inFlight = messageId !== undefined ? this.inFlightCalls.get(messageId) : undefined;
    if (!inFlight) {
      void this.downstream.send(message);
      return;
    }
    this.inFlightCalls.delete(messageId as RequestId);
    void this.settleToolCall(inFlight, message);
  }

  private async handleDownstreamMessage(message: JSONRPCMessage): Promise<void> {
    if (!isJSONRPCRequest(message) || message.method !== CALL_TOOL_METHOD) {
      await this.upstream.send(message);
      return;
    }
    await this.handleToolCall(message);
  }

  private async handleToolCall(request: JSONRPCRequest): Promise<void> {
    const params = request.params as { name?: string; arguments?: unknown; _meta?: Record<string, unknown> } | undefined;
    const toolName = params?.name ?? "";
    const explicitKey = params?._meta?.[IDEMPOTENCY_KEY_META_FIELD];
    const key =
      typeof explicitKey === "string" ? `explicit:${explicitKey}` : deriveIdempotencyKey(this.runId, toolName, params?.arguments);

    if (await this.tryClaimAndForward(request, key)) {
      return;
    }

    const cached = await this.waitForCompletion(key);
    if (cached === null) {
      await this.sendError(
        request.id,
        -32000,
        `Duplicate "${toolName}" call timed out waiting for the original to complete`,
      );
      return;
    }
    if (cached.status === "complete") {
      await this.downstream.send({ jsonrpc: "2.0", id: request.id, result: cached.result as Record<string, unknown> });
      return;
    }
    // The original attempt failed at the transport level before producing a
    // result, so nothing was actually cached — safe to execute for real.
    if (!(await this.tryClaimAndForward(request, key))) {
      await this.sendError(request.id, -32000, `Duplicate "${toolName}" call could not be retried`);
    }
  }

  private async tryClaimAndForward(request: JSONRPCRequest, key: string): Promise<boolean> {
    const claimed = await this.store.reserve(key);
    if (!claimed) return false;
    this.inFlightCalls.set(request.id, { key, downstreamId: request.id });
    await this.upstream.send(request);
    return true;
  }

  private async settleToolCall(inFlight: InFlightCall, message: JSONRPCMessage): Promise<void> {
    const outcome: CachedResult = isJSONRPCErrorResponse(message)
      ? { status: "failed", timestamp: Date.now() }
      : { status: "complete", result: (message as { result: unknown }).result, timestamp: Date.now() };
    await this.store.complete(inFlight.key, outcome);
    await this.downstream.send({ ...message, id: inFlight.downstreamId } as JSONRPCMessage);
  }

  private async waitForCompletion(key: string): Promise<CachedResult | null> {
    const deadline = Date.now() + this.waitTimeoutMs;
    while (Date.now() < deadline) {
      const cached = await this.store.get(key);
      if (cached && cached.status !== "pending") {
        return cached;
      }
      await sleep(this.pollIntervalMs);
    }
    return null;
  }

  private async sendError(id: RequestId, code: number, message: string): Promise<void> {
    await this.downstream.send({ jsonrpc: "2.0", id, error: { code, message } });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
