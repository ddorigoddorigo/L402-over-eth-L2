import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { randomBytes } from "node:crypto";
import { createPublicClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { buildAuthorizationHeader, proofFromSignedVoucher, voucherTypedData } from "@l402-el2/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { billableResources, createMcpL402App } from "./mcp.js";
import { Gatekeeper } from "./gatekeeper.js";
import { MemoryVoucherStore } from "./store/memory.js";

const priceOf = (resource: string) => (resource === "free_tool" ? 0n : 100n);
const toolCall = (id: number, name: string) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });

describe("billableResources", () => {
  it("ignores free methods and free tools", () => {
    expect(billableResources({ jsonrpc: "2.0", id: 1, method: "tools/list" }, priceOf)).toEqual([]);
    expect(billableResources(toolCall(1, "free_tool"), priceOf)).toEqual([]);
    expect(billableResources([toolCall(1, "a"), toolCall(2, "b")], priceOf)).toEqual(["a", "b"]);
  });

  it("does not throw on entries that are not JSON-RPC messages", () => {
    for (const body of [undefined, null, "x", 1, [null], [1, "x", [null]], { method: 1 }, { method: "__proto__" }, { method: "constructor" }]) {
      expect(billableResources(body, priceOf)).toEqual([]);
    }
    expect(billableResources([null, toolCall(1, "a")], priceOf)).toEqual(["a"]);
  });
});

describe("createMcpL402App", () => {
  const authorize = vi.fn();
  let server: Server;
  let url: string;

  beforeAll(async () => {
    const gatekeeper = { priceOf, authorize, discovery: () => ({}) } as unknown as Gatekeeper;
    const app = createMcpL402App({
      gatekeeper,
      createServer: () => {
        const mcp = new McpServer({ name: "test", version: "0.0.0" });
        mcp.registerTool("search", {}, async () => ({ content: [{ type: "text", text: "found" }] }));
        return mcp;
      },
    });
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/mcp`;
  });

  afterAll(() => {
    server.close();
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });

  async function openSession(): Promise<Record<string, string>> {
    const response = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    });
    await response.text();
    return { "mcp-session-id": response.headers.get("mcp-session-id")! };
  }

  const refused = {
    ok: false,
    code: "missing_credentials",
    reason: "Missing Authorization header",
    challenge: { header: "L402 ", paymentRequest: {} },
  };

  it("rejects a JSON-RPC batch with several paid calls (one voucher would pay for many)", async () => {
    const response = await post([toolCall(1, "search"), toolCall(2, "search")], await openSession());
    expect(response.status).toBe(400);
    expect(authorize).not.toHaveBeenCalled();
  });

  it("answers 404 to an unknown session id instead of creating a new transport", async () => {
    const response = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-session-id": "nope" });
    expect(response.status).toBe(404);
  });

  it("survives malformed JSON-RPC bodies", async () => {
    // An exception in the middleware used to be an unhandled rejection: it stopped the process.
    for (const body of [[null], { jsonrpc: "2.0", id: 1, method: "__proto__" }]) {
      expect((await post(body)).status).toBe(400);
    }
  });

  it("turns a rejection in the payment check into a 500 that does not show the details", async () => {
    authorize.mockRejectedValueOnce(new Error("redis://user:password@host is down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await post(toolCall(1, "search"), await openSession());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("answers a body that is not JSON with a JSON-RPC error, not a stack trace", async () => {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32700 } });
  });

  it("does not take a payment for a call the transport would refuse", async () => {
    authorize.mockClear();
    const session = await openSession();
    const call = toolCall(5, "search");
    const { id: _id, ...notification } = call;
    const cases: [string, unknown, Record<string, string>, number][] = [
      ["unknown session", call, { "mcp-session-id": "closed-or-restarted" }, 404],
      ["no session", call, {}, 400],
      ["wrong Accept", call, { ...session, accept: "application/json" }, 406],
      ["unsupported protocol version", call, { ...session, "mcp-protocol-version": "1999-01-01" }, 400],
      ["invalid JSON-RPC", { ...call, jsonrpc: "1.0" }, session, 400],
      ["notification", notification, session, 400],
    ];
    for (const [name, body, headers, status] of cases) expect((await post(body, headers)).status, name).toBe(status);
    expect(authorize).not.toHaveBeenCalled();

    authorize.mockResolvedValueOnce({ ok: true, payer: "0x", price: 100n, cumulativeAmount: 100n, remaining: 0n });
    const served = await post(call, session);
    expect(served.status).toBe(200);
    expect(await served.text()).toContain("found");
  });

  it("puts the id of the paid call in the error, also in a batch", async () => {
    authorize.mockResolvedValueOnce(refused);
    const response = await post([{ jsonrpc: "2.0", id: 7, method: "ping" }, toolCall(8, "search")], await openSession());
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ id: 8 });
  });

  it("never shows the RPC URL, which may contain an API key", async () => {
    const ADDRESS = "0x1111111111111111111111111111111111111111";
    const payer = privateKeyToAccount(generatePrivateKey());
    const gatekeeper = new Gatekeeper({
      service: "test",
      rootKey: randomBytes(32),
      provider: ADDRESS,
      chainId: 84532,
      escrow: ADDRESS,
      token: ADDRESS,
      tokenSymbol: "cbBTC",
      tokenDecimals: 8,
      publicClient: createPublicClient({ transport: http("http://127.0.0.1:1/v2/SECRET-KEY", { retryCount: 0 }) }),
      store: new MemoryVoucherStore(),
      pricing: { default: 100n },
    });
    const { macaroonEncoded, paymentRequest } = await gatekeeper.challenge({ resource: "search", payer: payer.address });
    const voucher = {
      channelId: paymentRequest.channelId!,
      cumulativeAmount: 100n,
      nonce: 1n,
      validUntil: BigInt(paymentRequest.validUntil),
    };
    const signature = await payer.signTypedData(voucherTypedData(84532, ADDRESS, voucher));
    const failure = await gatekeeper
      .authorize({
        authorization: buildAuthorizationHeader(macaroonEncoded, proofFromSignedVoucher({ voucher, signature })),
        resource: "search",
      })
      .catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).stack).not.toContain("SECRET-KEY"); // what Express would print
    expect(String((failure as Error).cause)).toContain("SECRET-KEY"); // still there for the logs
  });

  it("requires `initialize` to start a session", async () => {
    const response = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(response.status).toBe(400);
  });
});
