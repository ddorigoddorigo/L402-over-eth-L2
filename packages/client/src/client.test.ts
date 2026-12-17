import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import type { Address, Hex, PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildChallengeHeader,
  computeChannelId,
  mintMacaroon,
  parseAuthorizationHeader,
  proofFromSignedVoucher,
  voucherTypedData,
  type PaymentRequest,
} from "@l402-el2/core";

import { ChannelManager, type ChannelSnapshot } from "./channel.js";
import { createL402Fetch, PaymentRefused } from "./fetch.js";
import type { L402Wallet } from "./wallet.js";

const PAYER = "0x1111111111111111111111111111111111111111" as Address;
const PROVIDER = "0x2222222222222222222222222222222222222222" as Address;
const ESCROW = "0x3333333333333333333333333333333333333333" as Address;
const TOKEN = "0x4444444444444444444444444444444444444444" as Address;
const CHAIN_ID = 84532;

function fakeChannels(): ChannelManager {
  const wallet: L402Wallet = {
    address: PAYER,
    signerAddress: PAYER,
    signVoucher: async () => `0x${"ab".repeat(65)}` as Hex,
    sendCalls: vi.fn(async () => "0x" as Hex),
  };
  return new ChannelManager({
    wallet,
    publicClient: {} as PublicClient,
    chainId: CHAIN_ID,
    escrow: ESCROW,
    token: TOKEN,
  });
}

function challengeResponse(overrides: Partial<PaymentRequest> = {}, error = "missing_credentials"): Response {
  const request: PaymentRequest = {
    scheme: "l402-el2",
    version: 1,
    chainId: CHAIN_ID,
    escrow: ESCROW,
    token: TOKEN,
    tokenSymbol: "cbBTC",
    tokenDecimals: 8,
    provider: PROVIDER,
    amount: "100",
    cumulativeAmount: "100",
    validUntil: Math.floor(Date.now() / 1000) + 86_400,
    ...overrides,
  };
  const macaroon = mintMacaroon({ rootKey: randomBytes(32), service: "test" });
  return new Response(JSON.stringify({ error }), {
    status: 402,
    headers: { "www-authenticate": buildChallengeHeader(macaroon, request) },
  });
}

describe("ChannelManager.signNext", () => {
  it("handles concurrent signatures for the same target without throwing", async () => {
    const channels = fakeChannels();
    const [a, b] = await Promise.all([channels.signNext(PROVIDER, 100n), channels.signNext(PROVIDER, 100n)]);
    expect(a.increment + b.increment).toBe(100n); // the liability is counted once
    expect(channels.getCumulative(PROVIDER)).toBe(100n);
    expect(a.voucher.nonce).not.toBe(b.voucher.nonce);
  });

  it("reserves amounts synchronously, so concurrent increments stack up", async () => {
    const channels = fakeChannels();
    await Promise.all([
      channels.signNext(PROVIDER, channels.getCumulative(PROVIDER) + 100n),
      channels.signNext(PROVIDER, channels.getCumulative(PROVIDER) + 100n),
    ]);
    // The first call reserved 100 before awaiting its signature, so the second one
    // (started while the first was still signing) already builds on top of it.
    expect(channels.getCumulative(PROVIDER)).toBe(200n);
  });

  it("refuses an increment above the limit", async () => {
    const channels = fakeChannels();
    await expect(channels.signNext(PROVIDER, 1_000n, { maxIncrement: 500n })).rejects.toThrow(/too high/);
    expect(channels.getCumulative(PROVIDER)).toBe(0n);
  });
});

describe("createL402Fetch", () => {
  it("pays a 402 and retries", async () => {
    const channels = fakeChannels();
    const baseFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(challengeResponse())
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const payments: bigint[] = [];
    const l402Fetch = createL402Fetch({
      channels,
      policy: { maxPricePerCall: 1_000n, totalBudget: 10_000n },
      fetch: baseFetch,
      onPayment: ({ amount }) => payments.push(amount),
    });

    const response = await l402Fetch("http://server.test/tool", { method: "POST" });
    expect(response.status).toBe(200);
    expect(payments).toEqual([100n]);
    const retried = baseFetch.mock.calls[1]![1]!.headers as Headers;
    expect(retried.get("authorization")).toMatch(/^L402 /);
  });

  it("never auto-deposits towards a provider the policy does not allow", async () => {
    const channels = fakeChannels();
    const open = vi.spyOn(channels, "open");
    const evil = "0x9999999999999999999999999999999999999999" as Address;
    const l402Fetch = createL402Fetch({
      channels,
      policy: { maxPricePerCall: 1_000n, totalBudget: 10_000n, allowedProviders: [PROVIDER] },
      fetch: vi.fn<typeof fetch>().mockResolvedValue(challengeResponse({ provider: evil }, "channel_not_found")),
      autoTopUp: { amount: 1_000_000n },
    });

    await expect(l402Fetch("http://server.test/tool")).rejects.toBeInstanceOf(PaymentRefused);
    expect(open).not.toHaveBeenCalled();
  });

  it("refuses challenges for another escrow or token than the wallet's", async () => {
    const channels = fakeChannels();
    const l402Fetch = createL402Fetch({
      channels,
      policy: { maxPricePerCall: 1_000n, totalBudget: 10_000n },
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        challengeResponse({ escrow: "0x5555555555555555555555555555555555555555" }),
      ),
    });
    await expect(l402Fetch("http://server.test/tool")).rejects.toThrow(/this wallet pays/);
  });

  it("checks the budget against the real increment, not the advertised price", async () => {
    const channels = fakeChannels();
    // The server advertises a price of 100 but asks for a cumulative amount of 900.
    const l402Fetch = createL402Fetch({
      channels,
      policy: { maxPricePerCall: 1_000n, totalBudget: 500n },
      fetch: vi.fn<typeof fetch>().mockResolvedValue(challengeResponse({ cumulativeAmount: "900" })),
    });
    await expect(l402Fetch("http://server.test/tool")).rejects.toThrow(/Budget exhausted/);
    expect(channels.getCumulative(PROVIDER)).toBe(0n);
  });
});

describe("recovery and unpayable challenges", () => {
  const owner = privateKeyToAccount(`0x${"42".repeat(32)}`);
  const stranger = privateKeyToAccount(`0x${"43".repeat(32)}`);

  function realChannels(): ChannelManager {
    const wallet: L402Wallet = {
      address: owner.address,
      signerAddress: owner.address,
      signVoucher: (chainId, escrow, voucher) => owner.signTypedData(voucherTypedData(chainId, escrow, voucher)),
      sendCalls: vi.fn(async () => "0x" as Hex),
    };
    return new ChannelManager({ wallet, publicClient: {} as PublicClient, chainId: CHAIN_ID, escrow: ESCROW, token: TOKEN });
  }

  async function serverVoucher(signer: typeof owner, cumulativeAmount: bigint) {
    const voucher = {
      channelId: computeChannelId(owner.address, PROVIDER, TOKEN),
      cumulativeAmount,
      nonce: 9n,
      validUntil: BigInt(Math.floor(Date.now() / 1000) + 86_400),
    };
    const signature = await signer.signTypedData(voucherTypedData(CHAIN_ID, ESCROW, voucher));
    const proof = proofFromSignedVoucher({ voucher, signature });
    if (proof.type !== "voucher") throw new Error("unreachable");
    const { type: _type, ...serialized } = proof;
    return serialized;
  }

  it("re-synchronizes after a restart from a voucher it can verify, without counting it as new spending", async () => {
    const channels = realChannels(); // fresh process: local counter at 0
    const lastVoucher = await serverVoucher(owner, 25_000n);
    const payments: bigint[] = [];
    const l402Fetch = createL402Fetch({
      channels,
      policy: { maxPricePerCall: 1_000n, totalBudget: 1_000n },
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(challengeResponse({ cumulativeAmount: "25100", lastVoucher }, "missing_credentials"))
        .mockResolvedValueOnce(new Response("ok")),
      onPayment: ({ amount }) => payments.push(amount),
    });

    expect((await l402Fetch("http://server.test/tool")).status).toBe(200);
    expect(payments).toEqual([100n]); // only the new call, not the 25 000 already owed
    expect(channels.getCumulative(PROVIDER)).toBe(25_100n);
  });

  it("does not adopt a voucher signed by someone else", async () => {
    const channels = realChannels();
    const forged = await serverVoucher(stranger, 25_000n);
    const l402Fetch = createL402Fetch({
      channels,
      policy: { maxPricePerCall: 1_000n, totalBudget: 100_000n },
      fetch: vi.fn<typeof fetch>().mockResolvedValue(challengeResponse({ cumulativeAmount: "25100", lastVoucher: forged })),
    });
    await expect(l402Fetch("http://server.test/tool")).rejects.toBeInstanceOf(PaymentRefused);
    expect(channels.getCumulative(PROVIDER)).toBe(0n);
  });

  /** A server that keeps its own floor, like the real one, and checks nothing else. */
  function countingServer({ floor = 0n, price = 100n, lastVoucher }: { floor?: bigint; price?: bigint; lastVoucher?: PaymentRequest["lastVoucher"] }) {
    const server = {
      price,
      floor,
      fetch: vi.fn<typeof fetch>(async (_input, init) => {
        const authorization = (init!.headers as Headers).get("authorization");
        const required = server.floor + server.price;
        const refuse = (error: string) =>
          challengeResponse({ amount: `${server.price}`, cumulativeAmount: `${required}`, lastVoucher }, error);
        if (!authorization) return refuse("missing_credentials");
        const { proof } = parseAuthorizationHeader(authorization);
        const signed = proof.type === "voucher" ? BigInt(proof.cumulativeAmount) : 0n;
        if (signed < required) return refuse("insufficient_payment");
        server.floor = signed;
        return new Response("ok", { headers: { "x-l402-next-cumulative": `${signed + server.price}` } });
      }),
    };
    return server;
  }

  it("parallel calls after a restart cannot stretch the budget", async () => {
    const channels = realChannels();
    const server = countingServer({ floor: 25_000n, lastVoucher: await serverVoucher(owner, 25_000n) });
    let paid = 0n;
    const l402Fetch = createL402Fetch({
      channels,
      policy: { maxPricePerCall: 1_000n, totalBudget: 1_000n },
      fetch: server.fetch,
      onPayment: ({ amount }) => (paid += amount),
    });
    // All of them adopt the same 25 000 voucher: it must not be credited to the budget.
    await Promise.allSettled(Array.from({ length: 5 }, (_, i) => l402Fetch(`http://server.test/${i}`)));
    await expect(
      (async () => {
        for (let i = 0; i < 50; i++) await l402Fetch("http://server.test/loop");
      })(),
    ).rejects.toThrow(/Budget exhausted/);
    expect(paid).toBe(1_000n);
    expect(channels.getSpent(PROVIDER)).toBe(1_000n);
  });

  it("caps what one call adds to the liability over all its attempts", async () => {
    const channels = realChannels();
    // Always asks for a bit more, and never serves anything.
    const greedy = vi.fn<typeof fetch>(async () =>
      challengeResponse({ amount: "1", cumulativeAmount: `${channels.getCumulative(PROVIDER) + 900n}` }, "insufficient_payment"),
    );
    const l402Fetch = createL402Fetch({ channels, policy: { maxPricePerCall: 1_000n, totalBudget: 100_000n }, fetch: greedy });
    await expect(l402Fetch("http://server.test/tool")).rejects.toBeInstanceOf(PaymentRefused);
    expect(channels.getSpent(PROVIDER)).toBe(900n);
  });

  describe("when the server counts from an amount consumed on-chain", () => {
    const onChain = (channels: ChannelManager, cumulativeFloor: bigint) =>
      vi.spyOn(channels, "snapshot").mockResolvedValue({ deposited: 1_000_000n, cumulativeFloor } as ChannelSnapshot);

    it("re-synchronizes from the chain if the last voucher has expired", async () => {
      const channels = realChannels();
      onChain(channels, 25_000n);
      const expired = { ...(await serverVoucher(owner, 25_000n)), validUntil: Math.floor(Date.now() / 1000) - 60 };
      const server = countingServer({ floor: 25_000n, lastVoucher: expired });
      const l402Fetch = createL402Fetch({ channels, policy: { maxPricePerCall: 1_000n, totalBudget: 1_000n }, fetch: server.fetch });
      expect((await l402Fetch("http://server.test/tool")).status).toBe(200);
      expect(channels.getSpent(PROVIDER)).toBe(100n); // a refund or an old settlement is not spending
    });

    it("refuses an amount that neither a voucher nor the chain can explain", async () => {
      const channels = realChannels();
      onChain(channels, 5_000n);
      const l402Fetch = createL402Fetch({
        channels,
        policy: { maxPricePerCall: 1_000n, totalBudget: 100_000n },
        fetch: countingServer({ floor: 25_000n }).fetch,
      });
      await expect(l402Fetch("http://server.test/tool")).rejects.toThrow(/asks for 20100 more than already signed/);
      expect(channels.getSpent(PROVIDER)).toBe(0n);
    });
  });

  it("stops paying the old price when the server lowers it", async () => {
    const server = countingServer({ price: 1_000n });
    const paid: bigint[] = [];
    const l402Fetch = createL402Fetch({
      channels: realChannels(),
      policy: { maxPricePerCall: 5_000n, totalBudget: 100_000n },
      fetch: server.fetch,
      onPayment: ({ amount }) => paid.push(amount),
    });
    await l402Fetch("http://server.test/tool");
    server.price = 10n;
    for (let i = 0; i < 3; i++) await l402Fetch("http://server.test/tool");
    expect(paid).toEqual([1_000n, 1_000n, 10n, 10n]); // one call to find out
    server.price = 50n;
    expect((await l402Fetch("http://server.test/tool")).status).toBe(200);
  });

  describe("request bodies", () => {
    const body = (name: string) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } });
    const json = { "content-type": "application/json" };

    it.each<[string, () => Parameters<typeof fetch>]>([
      ["a Request", () => [new Request("http://server.test/mcp", { method: "POST", headers: json, body: body("a") })]],
      ["a stream", () => ["http://server.test/mcp", { method: "POST", headers: json, body: new Blob([body("a")]).stream(), duplex: "half" } as RequestInit]],
    ])("sends the body of %s again after paying", async (_name, args) => {
      const received: string[] = [];
      const server = countingServer({});
      const l402Fetch = createL402Fetch({
        channels: realChannels(),
        policy: { maxPricePerCall: 1_000n, totalBudget: 10_000n },
        fetch: async (input, init) => {
          received.push(await new Request(input, init).text());
          return server.fetch(input, init);
        },
      });
      expect((await l402Fetch(...args())).status).toBe(200);
      expect(received).toEqual([body("a"), body("a")]);
    });

    it("does not reuse the price of one tool for another when the body is not a string", async () => {
      const prices: Record<string, bigint> = { expensive: 5_000n, cheap: 10n };
      const server = countingServer({});
      const paid: bigint[] = [];
      const l402Fetch = createL402Fetch({
        channels: realChannels(),
        policy: { maxPricePerCall: 5_000n, totalBudget: 100_000n },
        fetch: async (input, init) => {
          server.price = prices[JSON.parse(await new Request(input, init).text()).params.name]!;
          return server.fetch(input, init);
        },
        onPayment: ({ amount }) => paid.push(amount),
      });
      const call = (name: string) => new Request("http://server.test/mcp", { method: "POST", headers: json, body: body(name) });
      await l402Fetch(call("expensive"));
      await l402Fetch(call("cheap"));
      expect(paid).toEqual([5_000n, 10n]);
    });
  });

  describe("when the server has not seen the top-up yet", () => {
    function setup(responses: () => Response, maxTimes: number) {
      const channels = realChannels();
      const open = vi.spyOn(channels, "open").mockResolvedValue("0x");
      vi.spyOn(channels, "snapshot").mockResolvedValue({ deposited: 1_000_000n } as ChannelSnapshot);
      const baseFetch = vi.fn<typeof fetch>(async () => responses());
      const l402Fetch = createL402Fetch({
        channels,
        policy: { maxPricePerCall: 1_000n, totalBudget: 10_000n },
        autoTopUp: { amount: 1_000_000n, maxTimes },
        fetch: baseFetch,
      });
      return { channels, open, baseFetch, l402Fetch };
    }
    const sentAuthorizations = (baseFetch: ReturnType<typeof setup>["baseFetch"]) =>
      baseFetch.mock.calls.map(([, init]) => (init!.headers as Headers).get("authorization"));

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("waits and presents the same voucher, without a second deposit", async () => {
      const queue = [
        ...Array.from({ length: 3 }, () => challengeResponse({}, "channel_not_found")), // 1 before and 2 after the top-up
        new Response("ok"),
      ];
      const { channels, open, l402Fetch } = setup(() => queue.shift()!, 3);
      const pending = l402Fetch("http://server.test/tool");
      await vi.waitFor(() => vi.advanceTimersByTimeAsync(5_000).then(() => expect(queue).toHaveLength(0)));

      expect((await pending).status).toBe(200);
      expect(open).toHaveBeenCalledTimes(1);
      expect(channels.getCumulative(PROVIDER)).toBe(100n);
    });

    it("gives up instead of depositing again", async () => {
      const { open, baseFetch, l402Fetch } = setup(() => challengeResponse({}, "channel_not_found"), 3);
      let response: Response | undefined;
      void l402Fetch("http://server.test/tool").then((r) => (response = r));
      await vi.waitFor(() => vi.advanceTimersByTimeAsync(5_000).then(() => expect(response).toBeDefined()));

      expect(response!.status).toBe(402);
      expect(open).toHaveBeenCalledTimes(1);
      const [, first, ...retries] = sentAuthorizations(baseFetch);
      expect(retries).toHaveLength(5);
      expect(new Set([first, ...retries]).size).toBe(1); // one signature, sent again as it is
    });
  });

  it("does not sign when the server says the channel cannot be paid", async () => {
    const channels = fakeChannels();
    const baseFetch = vi.fn<typeof fetch>().mockResolvedValue(challengeResponse({}, "insufficient_deposit"));
    const l402Fetch = createL402Fetch({ channels, policy: { maxPricePerCall: 1_000n, totalBudget: 10_000n }, fetch: baseFetch });

    const response = await l402Fetch("http://server.test/tool");
    expect(response.status).toBe(402);
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(channels.getCumulative(PROVIDER)).toBe(0n); // nothing signed, budget untouched
  });
});
