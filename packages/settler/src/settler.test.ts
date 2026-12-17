import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getAddress, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { computeChannelId, voucherTypedData, type Voucher } from "@l402-el2/core";
import { MemoryVoucherStore } from "@l402-el2/server";

import { startEvm, type TestEvm } from "../../contracts/tools/evm.mjs";
import { amountFromEnv, integerFromEnv } from "./env.js";
import { SettlementFailed, Settler, startSettlerLoop } from "./settler.js";

const DAY = 86_400n;
const DEPOSIT = 1_000_000n;

interface Ctx {
  evm: TestEvm;
  publicClient: PublicClient;
  escrow: { address: Address; abi: unknown };
  token: { address: Address; abi: unknown };
  provider: Address;
  send(index: number, contract: { address: Address; abi: unknown }, functionName: string, args: unknown[]): Promise<void>;
  openChannel(payerIndex: number, duration: bigint): Promise<Hex>;
  signedVoucher(payerIndex: number, channelId: Hex, cumulativeAmount: bigint): Promise<{ voucher: Voucher; signature: Hex }>;
  balanceOf(address: Address): Promise<bigint>;
}

let ctx: Ctx;

beforeAll(async () => {
  const evm = await startEvm();
  const publicClient = evm.publicClient as PublicClient;
  const [deployer, providerAccount] = evm.accounts;
  const token = await evm.deploy("MockBTC");
  const escrow = await evm.deploy("L402Escrow", [deployer!.address, deployer!.address, 0]);

  const send: Ctx["send"] = async (index, contract, functionName, args) => {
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

  ctx = {
    evm,
    publicClient,
    escrow,
    token,
    provider: getAddress(providerAccount!.address),
    send,
    async openChannel(payerIndex, duration) {
      const payer = evm.accounts[payerIndex]!;
      await send(0, token, "mint", [payer.address, DEPOSIT]);
      await send(payerIndex, token, "approve", [escrow.address, DEPOSIT]);
      await send(payerIndex, escrow, "openChannel", [providerAccount!.address, token.address, DEPOSIT, duration]);
      return computeChannelId(getAddress(payer.address), getAddress(providerAccount!.address), token.address);
    },
    async signedVoucher(payerIndex, channelId, cumulativeAmount) {
      const voucher: Voucher = {
        channelId,
        cumulativeAmount,
        nonce: cumulativeAmount,
        validUntil: BigInt(Math.floor(Date.now() / 1000)) + 10n * DAY,
      };
      const signature = await evm.accounts[payerIndex]!.signTypedData(
        voucherTypedData(evm.chain.id, escrow.address, voucher),
      );
      return { voucher, signature };
    },
    async balanceOf(address) {
      return (await publicClient.readContract({
        address: token.address,
        abi: token.abi as never,
        functionName: "balanceOf",
        args: [address] as never,
      })) as bigint;
    },
  };
}, 60_000);

function settlerFor(store: MemoryVoucherStore, minSettleAmount = 1n, expiryBuffer = 2 * 3600) {
  return new Settler(settlerConfig(store, minSettleAmount, expiryBuffer));
}

function channelOf(payerIndex: number): Hex {
  return computeChannelId(getAddress(ctx.evm.accounts[payerIndex]!.address), ctx.provider, ctx.token.address);
}

/** Stores a valid voucher of each payer, all towards the test provider. */
async function storeWith(...vouchers: { payer: number; channelId: Hex; amount: bigint }[]) {
  const store = new MemoryVoucherStore();
  for (const { payer, channelId, amount } of vouchers) {
    const { voucher, signature } = await ctx.signedVoucher(payer, channelId, amount);
    await remember(store, payer, voucher, signature);
  }
  return store;
}

function settlerConfig(store: MemoryVoucherStore, minSettleAmount = 1n, expiryBuffer = 2 * 3600) {
  const providerAccount = ctx.evm.accounts[1]!;
  return {
    store,
    publicClient: ctx.publicClient,
    walletClient: ctx.evm.wallets[1]!,
    account: providerAccount,
    escrow: ctx.escrow.address,
    tokenDecimals: 8,
    tokenSymbol: "cbBTC",
    minSettleAmount,
    expiryBuffer,
  };
}

async function remember(store: MemoryVoucherStore, payerIndex: number, voucher: Voucher, signature: Hex) {
  await store.advance(
    {
      channelId: voucher.channelId,
      payer: getAddress(ctx.evm.accounts[payerIndex]!.address),
      cumulativeAmount: voucher.cumulativeAmount.toString(),
      nonce: Number(voucher.nonce),
      validUntil: Number(voucher.validUntil),
      signature,
      updatedAt: Date.now(),
    },
    0n,
  );
}

describe("Settler", () => {
  it("drops a voucher that would revert instead of blocking the whole batch", async () => {
    const store = new MemoryVoucherStore();
    const good = await ctx.openChannel(2, 30n * DAY);
    const bad = await ctx.openChannel(3, 30n * DAY);

    const goodVoucher = await ctx.signedVoucher(2, good, 1_000n);
    await remember(store, 2, goodVoucher.voucher, goodVoucher.signature);

    // Signed by the wrong account: settleBatch would revert with InvalidSignature.
    const forged = await ctx.signedVoucher(4, bad, 2_000n);
    await remember(store, 3, forged.voucher, forged.signature);

    const before = await ctx.balanceOf(ctx.provider);
    const result = await settlerFor(store).settle();

    expect(result?.settled).toBe(1);
    expect(result?.dropped.map((d) => d.channelId)).toEqual([bad]);
    expect((await ctx.balanceOf(ctx.provider)) - before).toBe(1_000n);
    expect(await store.getSettled(good)).toBe(1_000n);
    expect(await store.getSettled(bad)).toBe(0n);
  });

  it("settles small amounts early when the channel is about to expire", async () => {
    const store = new MemoryVoucherStore();
    const shortLived = await ctx.openChannel(5, 3_600n); // expires in 1 hour
    const longLived = await ctx.openChannel(6, 30n * DAY);

    for (const [payerIndex, channelId] of [
      [5, shortLived],
      [6, longLived],
    ] as const) {
      const { voucher, signature } = await ctx.signedVoucher(payerIndex, channelId, 50n);
      await remember(store, payerIndex, voucher, signature);
    }

    // Both amounts are below the threshold: only the expiring channel is urgent.
    const plan = await settlerFor(store, 10_000n).plan();
    expect(plan.items.map((item) => item.voucher.channelId)).toEqual([shortLived]);
    expect(plan.items[0]!.urgent).toBe(true);
    expect(plan.skipped.find((s) => s.channelId === longLived)?.reason).toBe("below_threshold");
  });

  it("forgets vouchers that are already settled on-chain", async () => {
    const store = new MemoryVoucherStore();
    const channelId = await ctx.openChannel(7, 30n * DAY);
    const { voucher, signature } = await ctx.signedVoucher(7, channelId, 3_000n);
    await ctx.send(1, ctx.escrow, "settle", [voucher, signature, zeroAddress]); // settled by someone else
    await remember(store, 7, voucher, signature);

    const plan = await settlerFor(store).plan();
    expect(plan.items).toHaveLength(0);
    expect(plan.skipped[0]?.reason).toBe("already_settled_or_void");
    expect(await store.listPending()).toHaveLength(0);
  });

  it("does not starve channels beyond the first page of pending vouchers", async () => {
    const store = new MemoryVoucherStore();
    const small = await ctx.openChannel(8, 30n * DAY);
    const big = await ctx.openChannel(9, 30n * DAY);
    for (const [payerIndex, channelId, amount] of [
      [8, small, 10n], // below threshold, listed first
      [9, big, 50_000n],
    ] as const) {
      const { voucher, signature } = await ctx.signedVoucher(payerIndex, channelId, amount);
      await remember(store, payerIndex, voucher, signature);
    }
    // With a fixed page (the old behaviour, here a page of one) the big channel is never seen...
    const starved = await new Settler({ ...settlerConfig(store, 10_000n), maxScan: 1 }).plan();
    expect(starved.items).toHaveLength(0);
    // ...while the default scans every pending channel.
    const plan = await settlerFor(store, 10_000n).plan();
    expect(plan.items.map((item) => item.voucher.channelId)).toEqual([big]);
  });

  it("settles everything that is due, in as many transactions as needed", async () => {
    await ctx.openChannel(4, 30n * DAY);
    const store = await storeWith(...[2, 3, 4].map((payer) => ({ payer, channelId: channelOf(payer), amount: 5_000n })));
    const settler = new Settler({ ...settlerConfig(store), batchSize: 2 });
    expect((await settler.plan()).deferred).toBe(1);
    expect(await settler.describe()).toMatch(/3 channels .* in 2 transactions/);

    const { batches, failures } = await settler.settleAll();
    expect(batches.map((batch) => batch.settled)).toEqual([2, 1]);
    expect(failures).toEqual([]);
    expect(await store.listPending()).toHaveLength(0);
  });

  it("goes on with the next batch when one fails, and reports what was left out", async () => {
    const store = await storeWith({ payer: 2, channelId: channelOf(2), amount: 6_000n }, { payer: 3, channelId: channelOf(3), amount: 6_000n });
    const wallet = ctx.evm.wallets[1]!;
    let sent = 0;
    const flaky = new Proxy(wallet, {
      get: (target, property, receiver) =>
        property === "writeContract" && sent++ === 0
          ? async () => Promise.reject(new Error("nonce too low"))
          : Reflect.get(target, property, receiver),
    });
    const { batches, failures } = await new Settler({ ...settlerConfig(store), walletClient: flaky, batchSize: 1 }).settleAll();
    expect(batches).toHaveLength(1);
    expect(failures).toMatchObject([{ reason: "transaction_failed", pending: 1_000n, detail: "nonce too low" }]);
    expect(await store.listPending()).toHaveLength(1); // retried on the next run
  });

  it("does not report a failure as nothing to settle", async () => {
    const store = await storeWith({ payer: 2, channelId: channelOf(2), amount: 7_000n });

    // Wrong key: the escrow refuses every voucher.
    const stranger = { account: ctx.evm.accounts[6]!, walletClient: ctx.evm.wallets[6]! };
    const wrongKey = new Settler({ ...settlerConfig(store), ...stranger });
    await expect(wrongKey.settle()).rejects.toBeInstanceOf(SettlementFailed);
    expect((await wrongKey.settleAll()).failures).toMatchObject([{ reason: "simulation_failed" }]);

    // RPC node down.
    const publicClient = new Proxy(ctx.publicClient, {
      get: (target, property, receiver) =>
        property === "readContract" ? async () => Promise.reject(new Error("ECONNREFUSED")) : Reflect.get(target, property, receiver),
    });
    const offline = new Settler({ ...settlerConfig(store), publicClient });
    await expect(offline.settle()).rejects.toThrow(/ECONNREFUSED/);
    expect((await offline.settleAll()).failures).toMatchObject([{ reason: "read_failed", detail: "ECONNREFUSED" }]);
  });

  // These two move the clocks forward: keep them last.
  describe("after a deadline", () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    async function sleepFor(seconds: number) {
      await ctx.evm.increaseTime(seconds);
      vi.setSystemTime(Date.now() + seconds * 1000);
    }

    it("still collects from an expired channel if the payer has not withdrawn", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const channelId = await ctx.openChannel(0, 3_600n);
      const store = await storeWith({ payer: 0, channelId, amount: 9_000n });
      await sleepFor(3 * 3_600); // the settler was down for three hours

      const before = await ctx.balanceOf(ctx.provider);
      const { batches, failures } = await settlerFor(store, 10_000n).settleAll();
      expect(failures).toEqual([]);
      expect(batches).toHaveLength(1);
      expect((await ctx.balanceOf(ctx.provider)) - before).toBe(9_000n);
    });

    it("keeps a voucher whose session key has expired: the payer may extend the delegation", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const chainNow = async () => (await ctx.publicClient.getBlock()).timestamp;
      vi.setSystemTime(Number(await chainNow()) * 1000);
      const key = ctx.evm.accounts[8]!;
      const channelId = await ctx.openChannel(9, 30n * DAY);
      await ctx.send(9, ctx.escrow, "authorizeSigner", [key.address, DEPOSIT, (await chainNow()) + 3_600n]);
      const { voucher, signature } = await ctx.signedVoucher(8, channelId, 2_000n);
      const store = new MemoryVoucherStore();
      await store.advance(
        {
          channelId,
          payer: getAddress(ctx.evm.accounts[9]!.address),
          signer: getAddress(key.address),
          cumulativeAmount: "2000",
          nonce: Number(voucher.nonce),
          validUntil: Number(voucher.validUntil),
          signature,
          updatedAt: 0,
        },
        0n,
      );
      const settler = settlerFor(store);

      await sleepFor(3 * 3_600);
      expect((await settler.settleAll()).failures).toMatchObject([{ reason: "deadline_passed" }]);
      await ctx.send(9, ctx.escrow, "authorizeSigner", [key.address, DEPOSIT, (await chainNow()) + DAY]);
      expect((await settler.settleAll()).batches).toHaveLength(1);
    });

    it("reports an expired voucher, then forgets it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Number((await ctx.publicClient.getBlock()).timestamp) * 1000);
      const store = await storeWith({ payer: 3, channelId: channelOf(3), amount: 8_000n }); // valid for 10 days
      const settler = settlerFor(store);
      const reasons = async () => (await settler.settleAll()).failures.map((failure) => failure.reason);

      await sleepFor(10 * 86_400 + 60);
      expect(await reasons()).toEqual(["deadline_passed"]);
      expect(await store.listPending()).toHaveLength(1);
      await sleepFor(2 * 3_600);
      expect(await reasons()).toEqual(["deadline_passed"]);
      expect(await reasons()).toEqual([]);
      expect(await store.listPending()).toHaveLength(0);
    });
  });
});

describe("settler configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses numbers that would silently turn the settler off", () => {
    for (const batchSize of [NaN, 0, -1, 1.5]) {
      expect(() => new Settler({ ...settlerConfig(new MemoryVoucherStore()), batchSize }), `${batchSize}`).toThrow(/batchSize/);
    }
    expect(() => settlerFor(new MemoryVoucherStore(), 1n, NaN)).toThrow(/expiryBuffer/);
    for (const interval of [NaN, 0, 2 ** 31]) {
      expect(() => startSettlerLoop(settlerFor(new MemoryVoucherStore()), interval), `${interval}`).toThrow(/interval/);
    }
  });

  it("reads only whole numbers from the environment", () => {
    for (const value of ["1h", "0.0001", "-1", "1e3"]) {
      vi.stubEnv("SETTLE_TEST", value);
      expect(() => integerFromEnv("SETTLE_TEST", 5), value).toThrow(/SETTLE_TEST/);
      expect(() => amountFromEnv("SETTLE_TEST", 5n), value).toThrow(/SETTLE_TEST/);
    }
    vi.stubEnv("SETTLE_TEST", "0");
    expect(() => integerFromEnv("SETTLE_TEST", 5)).toThrow(/at least 1/);
    expect(amountFromEnv("SETTLE_TEST", 5n)).toBe(0n);
    vi.stubEnv("SETTLE_TEST", "");
    expect(integerFromEnv("SETTLE_TEST", 5)).toBe(5);
    vi.stubEnv("SETTLE_TEST", "20000000000000000"); // 0.02 of an 18-decimal token
    expect(amountFromEnv("SETTLE_TEST", 5n)).toBe(20_000_000_000_000_000n);
  });
});
