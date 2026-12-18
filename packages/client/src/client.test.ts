import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { toFunctionSelector, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, type HDAccount } from "viem/accounts";
import {
  buildChallengeHeader,
  computeChannelId,
  mintMacaroon,
  parseAuthorizationHeader,
  proofFromSignedVoucher,
  voucherTypedData,
  type PaymentRequest,
  type Voucher,
} from "@l402-el2/core";

import { startEvm } from "../../contracts/tools/evm.mjs";

import { ChannelManager, type ChannelSnapshot } from "./channel.js";
import { createL402Fetch, PaymentRefused } from "./fetch.js";
import { createEoaWallet, type L402Wallet } from "./wallet.js";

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

  describe("vouchers the payer could regret", () => {
    const HOUR = 3_600;
    const now = () => Math.floor(Date.now() / 1000);

    /** Channels with a real deposit counter, recording every voucher signed. */
    function funded(deposited: bigint, options: { voucherTtl?: number } = {}) {
      const signed: Voucher[] = [];
      const chain = { deposited };
      const channels = new ChannelManager({
        wallet: {
          address: owner.address,
          signerAddress: owner.address,
          signVoucher: async (chainId, escrow, voucher) => {
            signed.push(voucher);
            return owner.signTypedData(voucherTypedData(chainId, escrow, voucher));
          },
          sendCalls: async () => "0x",
        },
        publicClient: {
          readContract: async () => ({ deposited: chain.deposited, claimed: 0n, refunded: 0n, exists: true }),
        } as unknown as PublicClient,
        chainId: CHAIN_ID,
        escrow: ESCROW,
        token: TOKEN,
        ...options,
      });
      const open = vi.spyOn(channels, "open").mockImplementation(async (_provider, amount) => {
        chain.deposited += amount;
        return "0x";
      });
      return { channels, signed, open };
    }
    const generous = { maxPricePerCall: 1_000_000n, totalBudget: 1_000_000n };

    it("caps their life, whatever the server asks for", async () => {
      const validity = async (options: { voucherTtl?: number }) => {
        const { channels, signed } = funded(1_000n, options);
        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValueOnce(challengeResponse({ validUntil: now() + 400 * 24 * HOUR }))
          .mockImplementation(async () => new Response("ok"));
        const l402Fetch = createL402Fetch({ channels, policy: generous, fetch });
        await l402Fetch("http://server.test/tool");
        await l402Fetch("http://server.test/tool"); // optimistic: uses the remembered lifetime
        return signed.map((voucher) => Math.round((Number(voucher.validUntil) - now()) / HOUR));
      };
      expect(await validity({})).toEqual([24, 24]);
      expect(await validity({ voucherTtl: 72 * HOUR })).toEqual([72, 72]);
    });

    it("never signs above the deposits", async () => {
      const { channels, signed } = funded(1_000n);
      const l402Fetch = createL402Fetch({
        channels,
        policy: generous,
        fetch: async () => challengeResponse({ cumulativeAmount: "1001" }),
      });
      await expect(l402Fetch("http://server.test/tool")).rejects.toThrow(/needs 1001, 1000 were deposited/);
      expect(signed).toEqual([]);
    });

    it("tops up before signing, not after", async () => {
      const { channels, signed, open } = funded(1_000n);
      const server = countingServer({ floor: 950n });
      channels.setCumulative(PROVIDER, 950n);
      open.mockImplementationOnce(async (_provider, amount) => {
        expect(signed).toEqual([]);
        return open.getMockImplementation()!(_provider, amount);
      });
      const l402Fetch = createL402Fetch({ channels, policy: generous, autoTopUp: { amount: 500n }, fetch: server.fetch });
      expect((await l402Fetch("http://server.test/tool")).status).toBe(200);
      expect(signed.map((voucher) => voucher.cumulativeAmount)).toEqual([1_050n]);
      expect(open).toHaveBeenCalledTimes(1);
    });

    it("does not deposit for an amount the policy refuses", async () => {
      const { channels, open } = funded(1_000n);
      const l402Fetch = createL402Fetch({
        channels,
        policy: { maxPricePerCall: 500n, totalBudget: 10_000n },
        autoTopUp: { amount: 1_000_000n },
        fetch: async () => challengeResponse({ cumulativeAmount: "90000" }, "insufficient_deposit"),
      });
      await expect(l402Fetch("http://server.test/tool")).rejects.toThrow(/per-call maximum/);
      expect(open).not.toHaveBeenCalled();
    });

    it("tops up as many times as needed, or not at all", async () => {
      const ask = async (maxTimes: number) => {
        const { channels, signed, open } = funded(0n);
        const l402Fetch = createL402Fetch({
          channels,
          policy: generous,
          autoTopUp: { amount: 100n, maxTimes },
          fetch: async (_input, init) =>
            (init!.headers as Headers).has("authorization")
              ? new Response("ok")
              : challengeResponse({ cumulativeAmount: "250" }),
        });
        const outcome = await l402Fetch("http://server.test/tool").then((r) => r.status, () => "refused");
        return [outcome, open.mock.calls.length, signed.length];
      };
      expect(await ask(3)).toEqual([200, 3, 1]);
      expect(await ask(2)).toEqual(["refused", 0, 0]);
    });

    it("stays within the deposits with parallel optimistic payments", async () => {
      const { channels, signed } = funded(450n);
      const l402Fetch = createL402Fetch({ channels, policy: generous, fetch: countingServer({}).fetch });
      await l402Fetch("http://server.test/tool");
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => l402Fetch("http://server.test/tool")));
      expect(results.some((result) => result.status === "rejected")).toBe(true);
      expect(signed.every((voucher) => voucher.cumulativeAmount <= 450n)).toBe(true);
      expect(channels.getCumulative(PROVIDER)).toBe(400n);
    });

    it("a withdrawal voids everything the client signed, even at the channel's natural expiry", async () => {
      const evm = await startEvm();
      const [deployer, provider, payer] = evm.accounts as [HDAccount, HDAccount, HDAccount];
      const publicClient = evm.publicClient as PublicClient;
      const token = await evm.deploy("MockBTC");
      const escrow = await evm.deploy("L402Escrow", [deployer.address, deployer.address, 0]);
      const send = async (index: number, contract: { address: Address; abi: unknown }, functionName: string, args: unknown[]) => {
        const hash = await evm.wallets[index]!.writeContract({
          address: contract.address,
          abi: contract.abi as never,
          functionName,
          args: args as never,
          account: evm.accounts[index]!,
          chain: evm.chain,
        });
        await publicClient.waitForTransactionReceipt({ hash });
      };
      await send(0, token, "mint", [payer.address, 1_000_000n]);

      const signed: { voucher: Voucher; signature: Hex }[] = [];
      const wallet = createEoaWallet({ account: payer, walletClient: evm.wallets[2]!, publicClient });
      const channels = new ChannelManager({
        wallet: {
          ...wallet,
          signVoucher: async (chainId, escrowAddress, voucher) => {
            const signature = await wallet.signVoucher(chainId, escrowAddress, voucher);
            signed.push({ voucher, signature });
            return signature;
          },
        },
        publicClient,
        chainId: evm.chain.id,
        escrow: escrow.address,
        token: token.address,
      });
      await channels.open(provider.address, 1_000n, 3n * 3_600n);
      await evm.increaseTime(2 * HOUR); // one hour left: a voucher can easily outlive the channel

      // A server that asks for as much as it can get, valid for as long as possible.
      let cumulativeAmount = "1000";
      const l402Fetch = createL402Fetch({
        channels,
        policy: generous,
        fetch: async (_input, init) =>
          (init!.headers as Headers).has("authorization")
            ? new Response("ok")
            : challengeResponse({
                provider: provider.address,
                escrow: escrow.address,
                token: token.address,
                chainId: evm.chain.id,
                cumulativeAmount,
                validUntil: now() + 400 * 24 * HOUR,
              }),
      });
      await l402Fetch("http://server.test/a");
      cumulativeAmount = "4000";
      await expect(l402Fetch("http://server.test/b")).rejects.toThrow(/Insufficient deposit/);
      expect(signed.map(({ voucher }) => voucher.cumulativeAmount)).toEqual([1_000n]);

      await evm.increaseTime(HOUR + 1);
      await channels.withdraw(provider.address);
      await channels.open(provider.address, 5_000n);
      const { voucher, signature } = signed[0]!;
      const chainTime = (await publicClient.getBlock()).timestamp;
      expect(voucher.validUntil).toBeGreaterThan(chainTime); // not simply expired
      await expect(send(1, escrow, "settle", [voucher, signature, zeroAddress])).rejects.toThrow(
        toFunctionSelector("VoucherNotMonotonic()"),
      );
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
