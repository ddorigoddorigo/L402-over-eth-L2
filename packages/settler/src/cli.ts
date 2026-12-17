#!/usr/bin/env node
/**
 * Settler CLI.
 *
 *   l402-settler plan     shows what would be settled, without sending anything
 *   l402-settler once     settles everything that is due and exits (status 1 if something failed)
 *   l402-settler loop     keeps running and settles at a regular interval
 *
 * Configured through environment variables (see .env.example). A `.env` file in
 * the current directory is loaded automatically when present.
 */
import { createPublicClient, createWalletClient, http, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getChain } from "@l402-el2/core";
import { MemoryVoucherStore, RedisVoucherStore, type VoucherStore } from "@l402-el2/server";
import { amountFromEnv, integerFromEnv } from "./env.js";
import { describeFailure, Settler, startSettlerLoop } from "./settler.js";

try {
  process.loadEnvFile?.();
} catch {
  // no .env file: rely on the real environment
}

function required(name: string): string {
  const value = process.env[name];
  if (!value || value === "0x") throw new Error(`Missing environment variable: ${name}`);
  return value;
}

async function buildStore(chainId: number, escrow: `0x${string}`): Promise<VoucherStore> {
  const url = process.env.REDIS_URL;
  if (!url) {
    console.warn("[settler] REDIS_URL is not set: using an in-memory store (no vouchers to settle).");
    return new MemoryVoucherStore();
  }
  // Dynamic import: ioredis is an optional dependency, not needed by memory-store users.
  const ioredis = (await import("ioredis")) as unknown as {
    default: new (url: string) => unknown;
    Redis?: new (url: string) => unknown;
  };
  const Redis = ioredis.Redis ?? ioredis.default;
  const redis = new Redis(url) as never;
  const prefix = process.env.REDIS_PREFIX || "l402";
  // Keys used before they included the escrow. Nothing migrates them: a voucher does not
  // say which escrow it is for.
  const legacy = new RedisVoucherStore(redis, prefix);
  if (process.env.REDIS_LEGACY_KEYS === "1") return legacy;
  const forgotten = (await legacy.listPending()).length;
  if (forgotten > 0) {
    console.warn(
      `[settler] ${forgotten} pending vouchers are stored under the old "${prefix}:*" keys and are NOT examined. ` +
        "Settle them once with REDIS_LEGACY_KEYS=1 and the ESCROW_ADDRESS they were signed for.",
    );
  }
  return new RedisVoucherStore(redis, prefix, { chainId, escrow });
}

async function main() {
  const command = process.argv[2] ?? "plan";
  const chain = getChain(Number(required("CHAIN_ID")));
  const account = privateKeyToAccount(required("PROVIDER_PRIVATE_KEY") as `0x${string}`);
  const transport = http(process.env.RPC_URL || undefined);

  const publicClient = createPublicClient({ chain, transport }) as PublicClient;
  const walletClient = createWalletClient({ account, chain, transport });

  const escrow = required("ESCROW_ADDRESS") as `0x${string}`;
  const intervalMs = integerFromEnv("SETTLE_INTERVAL_MS", 3_600_000);
  const expiryBuffer = integerFromEnv("SETTLE_EXPIRY_BUFFER", 5400);
  const store = await buildStore(chain.id, escrow);
  const settler = new Settler({
    store,
    publicClient,
    walletClient,
    account,
    escrow,
    tokenDecimals: integerFromEnv("TOKEN_DECIMALS", 8, 0),
    tokenSymbol: process.env.TOKEN_SYMBOL || "cbBTC",
    minSettleAmount: amountFromEnv("MIN_SETTLE_AMOUNT", 10_000n),
    batchSize: integerFromEnv("SETTLE_BATCH_SIZE", 50),
    expiryBuffer,
  });

  switch (command) {
    case "plan":
      console.log(await settler.describe());
      break;

    case "once": {
      const { batches, failures } = await settler.settleAll();
      for (const batch of batches) console.log(`Settled ${batch.settled} channels — tx ${batch.txHash}`);
      for (const failure of failures) console.error(describeFailure(failure));
      if (failures.length > 0) process.exitCode = 1;
      else if (batches.length === 0) console.log("Nothing to settle.");
      break;
    }

    case "loop": {
      if (intervalMs / 1000 >= expiryBuffer) {
        console.warn(
          "[settler] SETTLE_EXPIRY_BUFFER should be larger than SETTLE_INTERVAL_MS / 1000: " +
            "a voucher may expire between two runs without ever being urgent.",
        );
      }
      console.log(`[settler] started on ${chain.name}, settling every ${intervalMs / 1000}s`);
      const stop = startSettlerLoop(settler, intervalMs);
      const shutdown = async () => {
        stop();
        await store.close?.();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
      await new Promise(() => {}); // keep running
      break;
    }

    default:
      console.error(`Unknown command: ${command}. Use plan | once | loop.`);
      process.exit(1);
  }
  await store.close?.();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
