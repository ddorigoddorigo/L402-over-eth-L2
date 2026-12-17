import {
  getAddress,
  zeroAddress,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { CLOSE_CHALLENGE_PERIOD, escrowAbi, formatUnits } from "@l402-el2/core";
import type { StoredVoucher, VoucherStore } from "@l402-el2/server";

export interface SettlerConfig {
  store: VoucherStore;
  publicClient: PublicClient;
  walletClient: WalletClient;
  /** The provider's account: only the provider can settle its own channels. */
  account: Account;
  escrow: Address;
  tokenDecimals: number;
  tokenSymbol: string;
  /**
   * Settle a channel only when the pending amount reaches this threshold. Avoids
   * burning more gas than the amount being collected.
   */
  minSettleAmount: bigint;
  /** Vouchers per batch transaction. Default 50. `settleAll` sends as many transactions as needed. */
  batchSize?: number;
  /**
   * Safety margin (seconds): a voucher whose settlement deadline (voucher expiry,
   * channel expiry, end of a close challenge period or session key expiry) falls
   * within this window is settled right away, regardless of `minSettleAmount`.
   * Keep it larger than the interval between two settler runs (with the default
   * one-hour interval, 5400 guarantees at least 30 minutes of slack), and smaller
   * than the server's `minVoucherTimeLeft` / `minChannelTimeLeft` (7200). Default 5400.
   */
  expiryBuffer?: number;
  /** Maximum number of parallel RPC reads while planning. Default 10. */
  readConcurrency?: number;
  /**
   * How many pending channels to examine per run. Default: all of them. A low
   * cap can starve channels: if the first N are all below the threshold, the
   * others (maybe urgent) would never be looked at.
   */
  maxScan?: number;
  /** Logging callback. */
  onSettle?: (info: { txHash: Hex; channels: number; total: bigint }) => void;
}

export type SkipReason =
  | "below_threshold"
  | "already_settled_or_void"
  | "channel_not_found"
  | "deadline_passed"
  | "read_failed"
  | "simulation_failed"
  | "transaction_failed";

export interface PlannedSettlement {
  voucher: StoredVoucher;
  /** Amount this settlement would transfer (cumulative minus on-chain floor). */
  amount: bigint;
  /**
   * Unix time after which the voucher may no longer be settleable. It can be in the past:
   * once the channel expires or its close matures the payer can withdraw, but until it
   * does the escrow still pays.
   */
  deadline: number;
  urgent: boolean;
}

/** A voucher that is not being settled, and why. */
export interface SkippedVoucher {
  channelId: Hex;
  reason: SkipReason;
  pending: bigint;
  detail?: string;
}

/** One batch. */
export interface SettlementPlan {
  items: PlannedSettlement[];
  /** Same vouchers as `items`, kept for convenience. */
  vouchers: StoredVoucher[];
  total: bigint;
  skipped: SkippedVoucher[];
  /** Vouchers worth settling that did not fit in this batch. */
  deferred: number;
}

export interface SettlementResult {
  txHash: Hex;
  settled: number;
  total: bigint;
  /** Vouchers dropped from the batch because their simulation failed. */
  dropped: SkippedVoucher[];
}

export interface FullSettlementResult {
  /** One entry per transaction sent. */
  batches: SettlementResult[];
  /** Vouchers that should have been settled (or examined) but could not be. */
  failures: SkippedVoucher[];
}

/** There was something to settle, but nothing could be. */
export class SettlementFailed extends Error {
  constructor(readonly failures: SkippedVoucher[]) {
    const [first] = failures;
    super(`None of ${failures.length} vouchers could be settled: ${first?.detail ?? first?.reason}`);
    this.name = "SettlementFailed";
  }
}

/**
 * A voucher that expired this long ago (seconds) is reported no more and dropped from the
 * pending ones. Not earlier, in case the local clock is ahead of the chain's.
 */
const FORGET_EXPIRED_AFTER = 3600;

/** Reasons that need someone's attention: money is at risk, or its state is unknown. */
const PROBLEMS: ReadonlySet<SkipReason> = new Set(["read_failed", "channel_not_found", "deadline_passed"]);

interface OnChainChannel {
  deposited: bigint;
  claimed: bigint;
  refunded: bigint;
  expiry: bigint;
  closeRequestedAt: bigint;
  exists: boolean;
}

/** Runs `task` over `items` with at most `limit` promises in flight. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function firstLine(error: unknown): string {
  return ((error as Error)?.message ?? String(error)).split("\n")[0] ?? "error";
}

/**
 * Settlement service.
 *
 * This is where thousands of off-chain micro-payments become a handful of L2
 * transactions. The rule: settle when it is worth it (pending amount above the
 * threshold) or when you must (the voucher, the channel or the session key is
 * about to stop being settleable).
 */
export class Settler {
  private readonly config: Required<Omit<SettlerConfig, "onSettle">> & Pick<SettlerConfig, "onSettle">;

  constructor(config: SettlerConfig) {
    for (const name of ["batchSize", "expiryBuffer", "readConcurrency", "maxScan"] as const) {
      const value = config[name];
      // NaN or 0 would silently turn the settler off (empty batches, nothing ever urgent).
      if (value !== undefined && !(Number.isInteger(value) && value > 0)) {
        throw new Error(`${name} must be a positive integer, got ${value}`);
      }
    }
    this.config = {
      ...config,
      batchSize: config.batchSize ?? 50,
      expiryBuffer: config.expiryBuffer ?? 5400,
      readConcurrency: config.readConcurrency ?? 10,
      maxScan: config.maxScan ?? Number.MAX_SAFE_INTEGER,
    };
  }

  /* --------------------------------- PLAN ---------------------------------- */

  /** Decides what the next batch settles, without sending anything. */
  async plan(): Promise<SettlementPlan> {
    const { items, skipped } = await this.evaluateAll();
    return this.batchOf(items.slice(0, this.config.batchSize), skipped, items.length);
  }

  private batchOf(items: PlannedSettlement[], skipped: SkippedVoucher[], available = items.length): SettlementPlan {
    return {
      items,
      vouchers: items.map((item) => item.voucher),
      total: items.reduce((sum, item) => sum + item.amount, 0n),
      skipped,
      deferred: available - items.length,
    };
  }

  /** Every voucher worth settling, most urgent first, and every other one with the reason. */
  private async evaluateAll(): Promise<{ items: PlannedSettlement[]; skipped: SkippedVoucher[] }> {
    const now = Math.floor(Date.now() / 1000);
    const pending = await this.config.store.listPending(this.config.maxScan);

    // One failed read must not abort the whole run: that voucher is retried next time.
    const evaluated = await mapWithConcurrency(pending, this.config.readConcurrency, (voucher) =>
      this.evaluate(voucher, now).catch((error: unknown) => ({
        skip: {
          channelId: voucher.channelId,
          reason: "read_failed" as const,
          pending: BigInt(voucher.cumulativeAmount),
          detail: firstLine(error),
        },
      })),
    );

    const items: PlannedSettlement[] = [];
    const skipped: SkippedVoucher[] = [];
    for (const outcome of evaluated) {
      if ("skip" in outcome) skipped.push(outcome.skip);
      else items.push(outcome.item);
    }

    // Most urgent first, so the closest deadlines always make it into the batch.
    items.sort((a, b) => a.deadline - b.deadline);
    return { items, skipped };
  }

  private async evaluate(
    voucher: StoredVoucher,
    now: number,
  ): Promise<{ item: PlannedSettlement } | { skip: SkippedVoucher }> {
    const cumulative = BigInt(voucher.cumulativeAmount);
    const channel = await this.readChannel(voucher.channelId);
    const skip = (reason: SkipReason, pendingAmount: bigint, detail?: string) => ({
      skip: { channelId: voucher.channelId, reason, pending: pendingAmount, ...(detail ? { detail } : {}) },
    });

    if (!channel.exists) return skip("channel_not_found", cumulative);

    // Everything at or below the on-chain floor was already settled or refunded.
    const onChainFloor = channel.claimed + channel.refunded;
    if (cumulative <= onChainFloor) {
      await this.config.store.markSettled(voucher.channelId, cumulative);
      return skip("already_settled_or_void", 0n);
    }
    const amount = cumulative - onChainFloor;

    const { signature, channel: closing } = await this.deadlinesOf(voucher, channel);
    if (signature < now) {
      // Without this it would be examined on every run forever. An expired session key is
      // not enough: the payer may extend its delegation while the voucher is still valid.
      if (voucher.validUntil < now - FORGET_EXPIRED_AFTER) {
        await this.config.store.markSettled(voucher.channelId, cumulative);
      }
      return skip("deadline_passed", amount);
    }

    const deadline = Math.min(signature, closing);
    const urgent = deadline - now <= this.config.expiryBuffer;
    if (amount < this.config.minSettleAmount && !urgent) return skip("below_threshold", amount);

    return { item: { voucher, amount, deadline, urgent } };
  }

  /**
   * Last moments the voucher can be settled.
   *  - `signature`: expiry of the voucher or of the session key. After it the escrow
   *    refuses the voucher (unless the payer extends the delegation).
   *  - `channel`: expiry of the channel or end of the challenge period of a close request.
   *    After it the payer can withdraw at any moment, but the escrow keeps paying until then.
   */
  private async deadlinesOf(
    voucher: StoredVoucher,
    channel: OnChainChannel,
  ): Promise<{ signature: number; channel: number }> {
    let signature = voucher.validUntil;
    let closing = channel.expiry;
    if (channel.closeRequestedAt !== 0n && channel.closeRequestedAt + CLOSE_CHALLENGE_PERIOD < closing) {
      closing = channel.closeRequestedAt + CLOSE_CHALLENGE_PERIOD;
    }
    if (voucher.signer && getAddress(voucher.signer) !== getAddress(voucher.payer)) {
      const [, validUntil] = (await this.config.publicClient.readContract({
        address: this.config.escrow,
        abi: escrowAbi,
        functionName: "delegations",
        args: [voucher.payer, voucher.signer],
      })) as readonly [bigint, bigint, boolean];
      signature = Math.min(signature, Number(validUntil));
    }
    return { signature, channel: Number(closing) };
  }

  private async readChannel(channelId: Hex): Promise<OnChainChannel> {
    return (await this.config.publicClient.readContract({
      address: this.config.escrow,
      abi: escrowAbi,
      functionName: "getChannel",
      args: [channelId],
    })) as OnChainChannel;
  }

  /* -------------------------------- EXECUTE -------------------------------- */

  /**
   * Settles everything that is worth settling now, in as many `settleBatch` transactions
   * as needed. A batch that fails does not stop the following ones: its vouchers are
   * reported in `failures` and retried on the next run.
   */
  async settleAll(): Promise<FullSettlementResult> {
    const { items, skipped } = await this.evaluateAll();
    const batches: SettlementResult[] = [];
    const failures = skipped.filter(({ reason }) => PROBLEMS.has(reason));

    for (let start = 0; start < items.length; start += this.config.batchSize) {
      const batch = items.slice(start, start + this.config.batchSize);
      try {
        const result = await this.settle(this.batchOf(batch, []));
        if (!result) continue;
        batches.push(result);
        failures.push(...result.dropped);
      } catch (error) {
        if (error instanceof SettlementFailed) failures.push(...error.failures);
        else {
          failures.push(
            ...batch.map(({ voucher, amount }) => ({
              channelId: voucher.channelId,
              reason: "transaction_failed" as const,
              pending: amount,
              detail: firstLine(error),
            })),
          );
        }
      }
    }
    return { batches, failures };
  }

  /**
   * Executes one batch (the given plan, or the next one) in a single `settleBatch`
   * transaction. Returns `undefined` if there is nothing to settle, and throws
   * `SettlementFailed` if there is but nothing could be. See also `settleAll`.
   *
   * The batch is all-or-nothing on-chain, so it is simulated first. If the
   * simulation fails, each voucher is simulated on its own and the failing ones
   * (channel drained, key revoked, ...) are dropped, so one bad voucher can never
   * block every other settlement.
   */
  async settle(plan?: SettlementPlan): Promise<SettlementResult | undefined> {
    const target = plan ?? (await this.plan());
    let items = target.items;
    const dropped: SkippedVoucher[] = [];
    if (items.length === 0) {
      const unread = target.skipped.filter(({ reason }) => reason === "read_failed");
      if (unread.length > 0) throw new SettlementFailed(unread);
      return undefined;
    }

    let request;
    try {
      request = await this.simulateBatch(items);
    } catch {
      items = await this.keepSettleable(items, dropped);
      if (items.length === 0) throw new SettlementFailed(dropped);
      request = await this.simulateBatch(items);
    }

    const txHash = await this.config.walletClient.writeContract(request);
    const receipt = await this.config.publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") {
      throw new Error(`settleBatch reverted on-chain (tx ${txHash}): nothing was marked as settled`);
    }

    for (const { voucher } of items) {
      await this.config.store.markSettled(voucher.channelId, BigInt(voucher.cumulativeAmount));
    }

    const total = items.reduce((sum, item) => sum + item.amount, 0n);
    this.config.onSettle?.({ txHash, channels: items.length, total });
    return { txHash, settled: items.length, total, dropped };
  }

  /**
   * Settles channels one transaction at a time. More expensive than `settle`,
   * but isolates vouchers that fail instead of aborting the whole batch.
   */
  async settleIndividually(): Promise<{ ok: number; failed: { channelId: Hex; error: string }[] }> {
    const { items } = await this.evaluateAll();
    const failed: { channelId: Hex; error: string }[] = [];
    let ok = 0;

    for (const { voucher } of items) {
      try {
        const { request } = await this.config.publicClient.simulateContract({
          address: this.config.escrow,
          abi: escrowAbi,
          functionName: "settle",
          args: this.settleArgs(voucher),
          account: this.config.account,
        });
        const hash = await this.config.walletClient.writeContract(request);
        const receipt = await this.config.publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error(`settle reverted on-chain (tx ${hash})`);
        await this.config.store.markSettled(voucher.channelId, BigInt(voucher.cumulativeAmount));
        ok++;
      } catch (error) {
        failed.push({ channelId: voucher.channelId, error: firstLine(error) });
      }
    }
    return { ok, failed };
  }

  private settleArgs(voucher: StoredVoucher) {
    return [
      {
        channelId: voucher.channelId,
        cumulativeAmount: BigInt(voucher.cumulativeAmount),
        nonce: BigInt(voucher.nonce),
        validUntil: BigInt(voucher.validUntil),
      },
      voucher.signature,
      voucher.signer ? getAddress(voucher.signer) : zeroAddress,
    ] as const;
  }

  private async simulateBatch(items: PlannedSettlement[]) {
    const args = items.map(({ voucher }) => this.settleArgs(voucher));
    const { request } = await this.config.publicClient.simulateContract({
      address: this.config.escrow,
      abi: escrowAbi,
      functionName: "settleBatch",
      args: [args.map((a) => a[0]), args.map((a) => a[1]), args.map((a) => a[2])],
      account: this.config.account,
    });
    return request;
  }

  /** Simulates each voucher alone and keeps only those that would succeed. */
  private async keepSettleable(
    items: PlannedSettlement[],
    dropped: SkippedVoucher[],
  ): Promise<PlannedSettlement[]> {
    const verdicts = await mapWithConcurrency(items, this.config.readConcurrency, async (item) => {
      try {
        await this.config.publicClient.simulateContract({
          address: this.config.escrow,
          abi: escrowAbi,
          functionName: "settle",
          args: this.settleArgs(item.voucher),
          account: this.config.account,
        });
        return undefined;
      } catch (error) {
        return firstLine(error);
      }
    });
    return items.filter((item, index) => {
      const error = verdicts[index];
      if (error === undefined) return true;
      dropped.push({ channelId: item.voucher.channelId, reason: "simulation_failed", pending: item.amount, detail: error });
      return false;
    });
  }

  /* -------------------------------- REPORTS -------------------------------- */

  /** Human-readable summary of what `settleAll` would do now. */
  async describe(): Promise<string> {
    const { items, skipped } = await this.evaluateAll();
    const total = items.reduce((sum, item) => sum + item.amount, 0n);
    const transactions = Math.ceil(items.length / this.config.batchSize);
    const format = (amount: bigint) => `${formatUnits(amount, this.config.tokenDecimals)} ${this.config.tokenSymbol}`;
    return [
      `To settle: ${items.length} channels for ${format(total)}${transactions > 1 ? ` in ${transactions} transactions` : ""}`,
      ...items
        .filter((item) => item.urgent)
        .map((item) => `  urgent   ${item.voucher.channelId.slice(0, 10)}… deadline ${new Date(item.deadline * 1000).toISOString()}`),
      ...skipped.map((s) => `  skipped  ${s.channelId.slice(0, 10)}… (${s.reason}, ${format(s.pending)})`),
    ].join("\n");
  }
}

/** One line about a voucher that could not be settled, for logs. */
export function describeFailure({ channelId, reason, pending, detail }: SkippedVoucher): string {
  return `NOT settled ${channelId.slice(0, 10)}… (${pending} base units pending): ${reason}${detail ? `, ${detail}` : ""}`;
}

/**
 * Runs the settler at a fixed interval. Returns a stop function.
 * A run never overlaps the previous one: if a settlement takes longer than the
 * interval, the next tick is skipped instead of sending a duplicate transaction.
 */
export function startSettlerLoop(settler: Settler, intervalMs: number): () => void {
  // setInterval turns NaN and anything above 2^31 - 1 into 1 ms.
  if (!(intervalMs >= 1 && intervalMs < 2 ** 31)) {
    throw new Error(`The interval must be between 1 and ${2 ** 31 - 1} ms, got ${intervalMs}`);
  }
  let stopped = false;
  let running = false;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const { batches, failures } = await settler.settleAll();
      for (const batch of batches) {
        console.log(`[settler] settled ${batch.settled} channels — tx ${batch.txHash}`);
      }
      for (const failure of failures) console.warn(`[settler] ${describeFailure(failure)}`);
    } catch (error) {
      console.error("[settler] error:", firstLine(error));
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  void tick();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
