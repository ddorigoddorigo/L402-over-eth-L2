import type { Address, Hex } from "viem";

/** Latest voucher accepted for a channel: all the server needs to remember. */
export interface StoredVoucher {
  channelId: Hex;
  payer: Address;
  cumulativeAmount: string;
  nonce: number;
  validUntil: number;
  signature: Hex;
  signer?: Address;
  /** Acceptance timestamp (ms). */
  updatedAt: number;
}

export interface AdvanceResult {
  ok: boolean;
  /** Voucher that is current after the operation. */
  current: StoredVoucher | undefined;
  reason?: "not_monotonic" | "conflict";
}

/**
 * Storage for the latest vouchers.
 *
 * `advance` MUST be atomic per `channelId`, price check included: the caller works
 * out `minCumulative` from a voucher it read earlier, and another request may have
 * advanced the channel in the meantime. A store that only checks that amounts grow
 * lets a malicious client fire N requests in parallel, each 1 unit above the
 * previous one, and pay for a single call.
 */
export interface VoucherStore {
  /** Latest voucher accepted for the channel. */
  get(channelId: Hex): Promise<StoredVoucher | undefined>;

  /**
   * Accepts the voucher only if `cumulativeAmount >= minCumulative` and it exceeds
   * the voucher stored at that moment by at least `minIncrement` (the price of the
   * call; default 1, i.e. strictly greater). Atomic.
   */
  advance(voucher: StoredVoucher, minCumulative: bigint, minIncrement?: bigint): Promise<AdvanceResult>;

  /** Lists vouchers with an unsettled amount (used by the settler). */
  listPending(limit?: number): Promise<StoredVoucher[]>;

  /** Records that there is nothing left to settle up to `settledCumulative` (settled, void or expired). */
  markSettled(channelId: Hex, settledCumulative: bigint): Promise<void>;

  /** Latest amount passed to `markSettled`, to compute what is pending. */
  getSettled(channelId: Hex): Promise<bigint>;

  /** Revokes a macaroon by tokenId. */
  revoke(tokenId: string, ttlSeconds: number): Promise<void>;
  isRevoked(tokenId: string): Promise<boolean>;

  close?(): Promise<void>;
}

export { MemoryVoucherStore } from "./memory.js";
export { RedisVoucherStore, type RedisLike } from "./redis.js";
