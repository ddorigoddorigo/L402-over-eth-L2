import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { randomUUID } from "node:crypto";
import { STATUS_CODES } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  isInitializeRequest,
  isJSONRPCRequest,
  JSONRPCMessageSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import { PAYER_HEADER } from "@l402-el2/core";

import type { Gatekeeper } from "./gatekeeper.js";
import { l402Discovery, setPaymentHeaders, statusFor } from "./http.js";

/**
 * Paid MCP server.
 *
 * The gate does not live inside the tools but in front of the transport: the
 * middleware inspects the incoming JSON-RPC message and charges only the
 * billable methods. `initialize`, `tools/list` and notifications stay free — an
 * agent must be able to discover what the server offers and what it costs
 * before opening a channel.
 */

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string; uri?: string; [key: string]: unknown };
}

/**
 * Billable MCP methods, and how to derive the resource name from each.
 *
 * This is an allowlist, not a denylist: handshake, `tools/list`, notifications
 * and pings are free by construction — and a new method introduced by a future
 * MCP version cannot become paid (or free) by mistake.
 */
const BILLABLE_METHODS: Record<string, (params: JsonRpcMessage["params"]) => string | undefined> = {
  "tools/call": (params) => (typeof params?.name === "string" ? params.name : undefined),
  "resources/read": (params) => (typeof params?.uri === "string" ? params.uri : undefined),
  "prompts/get": (params) => (typeof params?.name === "string" ? params.name : undefined),
};

/** JSON-RPC error code mirroring HTTP 402 in the JSON-RPC error space. */
export const PAYMENT_REQUIRED_RPC_CODE = -32402;

/** The body comes straight from the network: entries that are not objects are left for the transport to refuse. */
function messagesOf(body: unknown): JsonRpcMessage[] {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  return messages.filter((message): message is JsonRpcMessage => typeof message === "object" && message !== null);
}

/** The paid calls of a body: the message and the resource it is billed as. */
function paidCalls(
  body: unknown,
  priceOf: (resource: string) => bigint,
  resourceOfUri: (uri: string) => string,
): { message: JsonRpcMessage; resource: string }[] {
  const calls: { message: JsonRpcMessage; resource: string }[] = [];
  for (const message of messagesOf(body)) {
    const { method, params } = message;
    // Own keys only: "__proto__" or "constructor" are not billable methods.
    if (typeof method !== "string" || !Object.hasOwn(BILLABLE_METHODS, method)) continue;
    const name = BILLABLE_METHODS[method]!(params);
    const resource = name === undefined ? method : method === "resources/read" ? resourceOfUri(name) : name;
    if (priceOf(resource) > 0n) calls.push({ message, resource });
  }
  return calls;
}

/**
 * Every paid call contained in a (possibly batched) JSON-RPC body.
 *
 * @param resourceOfUri Maps the URI of `resources/read` to the name it is billed under
 *   (see `Gatekeeper.resourceOfUri`). Default: the URI as received.
 */
export function billableResources(
  body: unknown,
  priceOf: (resource: string) => bigint,
  resourceOfUri: (uri: string) => string = (uri) => uri,
): string[] {
  return paidCalls(body, priceOf, resourceOfUri).map(({ resource }) => resource);
}

/**
 * The single paid resource of a request, or `undefined` if the request is free.
 * Throws if the body batches several paid calls: one voucher pays exactly one call.
 */
export function billableResource(
  body: unknown,
  priceOf: (resource: string) => bigint,
  resourceOfUri?: (uri: string) => string,
): string | undefined {
  const resources = billableResources(body, priceOf, resourceOfUri);
  if (resources.length > 1) throw new Error("A JSON-RPC batch may contain at most one paid call");
  return resources[0];
}

export interface McpL402Options {
  gatekeeper: Gatekeeper;
  /**
   * Price of a resource. Defaults to the gatekeeper's own pricing policy; only
   * override it if you know what you are doing — the gatekeeper still charges
   * according to its own pricing.
   */
  priceOf?: (resource: string) => bigint;
  /** Audit callback invoked for every accepted payment. */
  onPayment?: (info: { payer: string; resource: string; price: bigint; cumulativeAmount: bigint }) => void;
}

/**
 * Express 4 ignores the promise returned by a handler: a rejection would be unhandled
 * and, by default, terminate the process. This forwards it to the error handler.
 */
function asyncHandler(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}

function jsonRpcError(res: Response, status: number, id: JsonRpcMessage["id"], code: number, message: string, data?: unknown) {
  res.status(status).json({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
}

/**
 * Why the Streamable HTTP transport would refuse this request, if it would. It runs after
 * the payment, so a voucher would be spent on a call that is never executed.
 */
function transportRefusal(req: Request, paid: JsonRpcMessage): { status: number; code: number; message: string } | undefined {
  const accept = req.header("accept") ?? "";
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    return {
      status: 406,
      code: -32000,
      message: "Not Acceptable: the client must accept both application/json and text/event-stream",
    };
  }
  const messages: unknown[] = Array.isArray(req.body) ? req.body : [req.body];
  if (!messages.every((message) => JSONRPCMessageSchema.safeParse(message).success)) {
    return { status: 400, code: -32700, message: "Parse error: invalid JSON-RPC message" };
  }
  if (!isJSONRPCRequest(paid)) {
    return { status: 400, code: -32600, message: "A paid call must have an id: notifications get no result" };
  }
  const version = req.header("mcp-protocol-version");
  if (version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    return { status: 400, code: -32000, message: `Unsupported protocol version: ${version}` };
  }
  return undefined;
}

/**
 * MCP-aware L402 middleware. Mount it BEFORE the transport and after `express.json()`.
 *
 * A JSON-RPC batch with more than one paid call is rejected: charging a single
 * voucher for N calls would be a trivial way to skip payment, and a macaroon
 * restricted to one tool (`tool` caveat) could otherwise smuggle other tools in.
 *
 * Requests the transport would refuse are refused here, before consuming the voucher.
 * Sessions are the caller's business: check them before this middleware, as
 * `createMcpL402App` does.
 */
export function mcpL402Middleware({ gatekeeper, priceOf, onPayment }: McpL402Options): RequestHandler {
  const price = priceOf ?? ((resource: string) => gatekeeper.priceOf(resource));

  return asyncHandler(async (req, res, next) => {
    if (req.method !== "POST") return next();

    const calls = paidCalls(req.body, price, (uri) => gatekeeper.resourceOfUri(uri));
    if (calls.length === 0) return next(); // only free methods in this message
    const { message, resource } = calls[0]!;
    if (calls.length > 1) {
      jsonRpcError(res, 400, message.id, -32600, "A JSON-RPC batch may contain at most one paid call: send them separately");
      return;
    }
    const refusal = transportRefusal(req, message);
    if (refusal) {
      jsonRpcError(res, refusal.status, message.id, refusal.code, refusal.message);
      return;
    }

    const payerHint = req.header(PAYER_HEADER);
    const result = await gatekeeper.authorize({
      authorization: req.header("authorization"),
      resource,
      ...(payerHint ? { payerHint } : {}),
    });
    setPaymentHeaders(res, result);

    if (!result.ok) {
      jsonRpcError(res, statusFor(result.code), message.id, PAYMENT_REQUIRED_RPC_CODE, `Payment Required: ${result.reason}`, {
        l402: result.code,
        resource,
        payment: result.challenge.paymentRequest,
        wwwAuthenticate: result.challenge.header,
      });
      return;
    }

    onPayment?.({ payer: result.payer, resource, price: result.price, cumulativeAmount: result.cumulativeAmount });
    next();
  });
}

export interface McpAppOptions extends McpL402Options {
  /** Builds the MCP server with its tools. Called once per session. */
  createServer: () => McpServer;
  /** Path of the MCP endpoint. Default `/mcp`. */
  path?: string;
  /** Serve `/.well-known/l402`. Default true. */
  discovery?: boolean;
}

/**
 * Ready-to-use Express app: a Streamable HTTP MCP endpoint protected by L402,
 * plus the discovery document and a health check.
 */
export function createMcpL402App(options: McpAppOptions): Express {
  const path = options.path ?? "/mcp";
  const app = express();
  app.use(express.json({ limit: "4mb" }));

  if (options.discovery !== false) {
    app.get("/.well-known/l402", l402Discovery(options.gatekeeper));
  }
  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  const transports = new Map<string, StreamableHTTPServerTransport>();

  // Only JSON bodies reach the paywall: anything else is refused up front instead
  // of relying on the transport to reject a body the middleware could not inspect.
  app.post(path, (req, res, next) => {
    if (!req.is("application/json")) {
      jsonRpcError(res, 415, null, -32000, "Unsupported Media Type: Content-Type must be application/json");
      return;
    }
    next();
  });

  // Before the paywall: a call without a live session (e.g. after a server restart) is
  // never executed, so it must not consume a voucher.
  app.post(path, (req, res, next) => {
    const sessionId = req.header("mcp-session-id");
    if (sessionId && !transports.has(sessionId)) {
      jsonRpcError(res, 404, null, -32001, "Unknown MCP session: initialize a new one");
      return;
    }
    if (!sessionId && !isInitializeRequest(req.body)) {
      jsonRpcError(res, 400, null, -32000, "No MCP session: the first request must be `initialize`");
      return;
    }
    next();
  });

  app.post(path, mcpL402Middleware(options), asyncHandler(async (req, res) => {
    const sessionId = req.header("mcp-session-id");
    let transport = sessionId ? transports.get(sessionId) : undefined;

    if (!transport) {
      if (sessionId) {
        // Closed while the payment was being checked.
        jsonRpcError(res, 404, null, -32001, "Unknown MCP session: initialize a new one");
        return;
      }
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id: string) => {
          transports.set(id, created);
        },
      });
      created.onclose = () => {
        if (created.sessionId) transports.delete(created.sessionId);
      };
      await options.createServer().connect(created);
      transport = created;
    }

    await transport.handleRequest(req, res, req.body);
  }));

  const forwardToSession = asyncHandler(async (req, res) => {
    const sessionId = req.header("mcp-session-id");
    const transport = sessionId ? transports.get(sessionId) : undefined;
    if (!transport) {
      res.status(sessionId ? 404 : 400).json({ error: "Unknown MCP session" });
      return;
    }
    await transport.handleRequest(req, res);
  });

  app.get(path, forwardToSession);
  app.delete(path, forwardToSession);

  // Express's default handler answers with an HTML page that, outside production, contains
  // the stack trace. Details go to the log, clients get a JSON-RPC error.
  app.use((error: Error & { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    if (error.status === 400) {
      jsonRpcError(res, 400, null, -32700, "Parse error: the body is not valid JSON");
    } else if (error.status !== undefined && error.status < 500) {
      jsonRpcError(res, error.status, null, -32600, STATUS_CODES[error.status] ?? "Invalid request");
    } else {
      console.error("[l402] request failed:", error);
      jsonRpcError(res, 500, null, -32603, "Internal error");
    }
  });

  return app;
}
