import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { request, type Server } from "node:http";
import express, { type Express } from "express";
import type { PublicClient } from "viem";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { listedPath, listedUri, priceFor, type PricingPolicy } from "./config.js";
import { Gatekeeper } from "./gatekeeper.js";
import { l402Middleware } from "./http.js";
import { createMcpL402App } from "./mcp.js";
import { MemoryVoucherStore } from "./store/memory.js";

/**
 * Every spelling of a resource that reaches the same handler must have the same
 * price. With free-by-default pricing a miss means serving a paid resource for free.
 */

const ADDRESS = "0x1111111111111111111111111111111111111111";

function gatekeeperFor(pricing: PricingPolicy): Gatekeeper {
  return new Gatekeeper({
    service: "test",
    rootKey: randomBytes(32),
    provider: ADDRESS,
    chainId: 84532,
    escrow: ADDRESS,
    token: ADDRESS,
    tokenSymbol: "cbBTC",
    tokenDecimals: 8,
    publicClient: {} as PublicClient, // requests without credentials never read the chain
    store: new MemoryVoucherStore(),
    pricing,
  });
}

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server?.closeAllConnections();
});

async function listen(app: Express): Promise<number> {
  server = app.listen(0);
  await new Promise((resolve) => server!.once("listening", resolve));
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

/** Raw GET: `fetch` would normalize the path before sending it. */
function statusOf(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    })
      .on("error", reject)
      .end();
  });
}

describe("price lookup", () => {
  it("only matches listed names, not Object.prototype", () => {
    const pricing = { default: 100n, resources: { a: 1n } };
    for (const name of ["toString", "constructor", "__proto__"]) expect(priceFor(pricing, name)).toBe(100n);
  });

  it("prefers an exact match, then the highest price", () => {
    const resources = { "/a": 1n, "/A/": 9n, "/b/": 2n };
    expect(listedPath({ default: 0n, resources }, "/a")).toBe("/a");
    expect(listedPath({ default: 0n, resources }, "/a/")).toBe("/A/");
    expect(listedPath({ default: 0n, resources }, "/B")).toBe("/b/");
    expect(listedPath({ default: 0n, resources }, "/c")).toBeUndefined();
  });

  it("keeps different resources apart", () => {
    const pricing = { default: 0n, resources: { "/files/a/b": 5n, search_web: 5n } };
    expect(listedPath(pricing, "/files/a%2Fb")).toBeUndefined();
    expect(listedPath(pricing, "SEARCH_WEB")).toBeUndefined(); // not a path: names are exact
    expect(listedPath(pricing, "/%zz")).toBeUndefined(); // invalid encoding does not throw
  });

  it("bills a URI that is not listed under its canonical form", () => {
    expect(listedUri({ default: 1n }, " DOCS://report/x/../paid")).toBe("docs://report/paid");
    expect(listedUri({ default: 1n }, "not a uri")).toBe("not a uri");
  });
});

describe("l402Middleware", () => {
  const VARIANTS = ["/api/premium", "/api/premium/", "/API/Premium", "/api/./premium", "/api//premium", "/api/x/../premium"];
  const secret = (_req: unknown, res: express.Response) => void res.send("secret");

  it("charges every spelling of a priced path", async () => {
    const gatekeeper = gatekeeperFor({ default: 0n, resources: { "/api/premium": 5_000n, "/files/a": 5_000n } });
    const app = express();
    app.use(l402Middleware(gatekeeper));
    app.get("/api/premium", secret);
    app.get("/files/:name", secret);
    const port = await listen(app);

    for (const path of [...VARIANTS, "/files/a", "/files/%61", "/api/premium?x=1"]) {
      expect(await statusOf(port, path), path).toBe(402);
    }
    expect(await statusOf(port, "/files/b")).toBe(200); // not listed: free by default
  });

  it.each([
    ["the full path", "/api/premium"],
    ["the path relative to the mount point", "/premium"],
  ])("works when mounted on a prefix, with %s in the price list", async (_name, key) => {
    const app = express();
    app.use("/api", l402Middleware(gatekeeperFor({ default: 0n, resources: { [key]: 5_000n } })));
    app.get("/api/premium", secret);
    const port = await listen(app);
    expect(await statusOf(port, "/api/premium")).toBe(402);
    expect(await statusOf(port, "/api/premium/")).toBe(402);
  });

  it("also covers a custom `resourceOf` that returns the path", async () => {
    const middleware = l402Middleware(gatekeeperFor({ default: 0n, resources: { "/api/premium": 5_000n } }), {
      resourceOf: (req) => req.path,
    });
    const app = express();
    app.use("/api", middleware); // `req.path` is "/premium" here
    app.get("/api/premium", secret);
    expect(await statusOf(await listen(app), "/API/premium/")).toBe(402);
  });
});

describe("resources/read", () => {
  it("charges every spelling of a priced URI", async () => {
    const app = createMcpL402App({
      gatekeeper: gatekeeperFor({ default: 0n, resources: { "docs://report/paid": 5_000n } }),
      createServer: () => {
        const mcp = new McpServer({ name: "test", version: "0.0.0" });
        for (const name of ["paid", "free"]) {
          mcp.registerResource(name, `docs://report/${name}`, {}, async (uri) => ({
            contents: [{ uri: uri.href, text: `content of ${name}` }],
          }));
        }
        return mcp;
      },
    });
    const url = `http://127.0.0.1:${await listen(app)}/mcp`;
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(body),
      });
    const initialized = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    });
    await initialized.text();
    const session = { "mcp-session-id": initialized.headers.get("mcp-session-id")! };
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session);
    const read = (uri: string) => post({ jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri } }, session);

    for (const uri of ["docs://report/paid", "DOCS://report/paid", " docs://report/paid", "docs://report/x/../paid", "docs://report/p%61id"]) {
      expect((await read(uri)).status, uri).toBe(402);
    }
    const free = await read("docs://report/free");
    expect(free.status).toBe(200);
    expect(await free.text()).toContain("content of free");
  });
});
