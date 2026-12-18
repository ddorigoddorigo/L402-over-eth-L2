import { getAddress, maxUint256, type Address } from "viem";
import {
  buildAuthorizationHeader,
  encodeMacaroon,
  formatUnits,
  macaroonExpiry,
  parseChallengeHeader,
  proofFromSignedVoucher,
  NEXT_CUMULATIVE_HEADER,
  PAYER_HEADER,
  type Macaroon,
  type PaymentRequest,
  type SerializedSignedVoucher,
} from "@l402-el2/core";
import type { ChannelManager } from "./channel.js";

/** Spending limits enforced client-side, before anything is signed. */
export interface SpendingPolicy {
  /**
   * Maximum amount a single call may add to the liability, retries included. With many
   * parallel calls to the same provider keep it at a few times the price: vouchers that
   * arrive out of order are refused and have to be signed again for a higher amount.
   */
  maxPricePerCall: bigint;
  /** Total budget for the whole agent session. */
  totalBudget: bigint;
  /** If set, pay only these providers. */
  allowedProviders?: Address[];
  /** If set, accept only these escrows (defence against fake challenges). */
  allowedEscrows?: Address[];
  /** Accepted chains. The ChannelManager's own chain is always required anyway. */
  allowedChainIds?: number[];
}

export class PaymentRefused extends Error {
  constructor(
    message: string,
    readonly paymentRequest?: PaymentRequest,
  ) {
    super(message);
    this.name = "PaymentRefused";
  }
}

export interface L402FetchOptions {
  channels: ChannelManager;
  policy: SpendingPolicy;
  /** Underlying `fetch`. Default: the global one. */
  fetch?: typeof globalThis.fetch;
  /**
   * Automatically top up the channel when the server reports an insufficient
   * deposit (or a missing / closing channel). If absent, the error reaches the agent.
   */
  autoTopUp?: { amount: bigint; maxTimes?: number };
  /** Observability callback for every payment made. `amount` is the real increment. */
  onPayment?: (info: { provider: Address; amount: bigint; cumulative: bigint; url: string }) => void;
}

/** What the client remembers about a paid resource after a successful call. */
interface CachedCredential {
  macaroon: Macaroon;
  provider: Address;
  price: bigint;
  escrow: Address;
  chainId: number;
  token: Address;
  /** Voucher lifetime the server asked for (seconds). `ChannelManager.voucherTtl` caps it. */
  voucherTtl: number;
  /** When to stop using this macaroon (unix seconds, with a safety margin). */
  expiresAt: number;
}

interface PaymentTerms {
  provider: Address;
  escrow: Address;
  chainId: number;
  token: Address;
  price: bigint;
  /** Cumulative amount requested by the server, if it sent one. */
  cumulativeAmount?: bigint;
  /** Latest voucher the server accepted, used to re-synchronize after a restart. */
  lastVoucher?: SerializedSignedVoucher;
  validUntil: bigint;
  /** Original payment request, attached to errors for diagnostics. */
  source?: PaymentRequest;
}

/** What one call of the paying `fetch` has signed so far, over all its attempts. */
interface CallSpending {
  /** Sum of the increments. */
  signed: bigint;
  /** Cumulative amount of the latest voucher. */
  cumulative: bigint;
}

/** Errors that go away by depositing more funds into the channel. */
const NEEDS_FUNDING = new Set(["insufficient_deposit", "channel_not_found", "channel_closing"]);
/**
 * Errors a new voucher cannot fix: signing anyway would only raise the agent's
 * liability (and eat its budget) for a call the server will refuse again.
 */
const UNPAYABLE = new Set([...NEEDS_FUNDING, "delegation_invalid"]);
/** Retries after the first 402/401 before giving up. */
const MAX_PAYMENT_ATTEMPTS = 3;
/**
 * Waits before presenting a voucher again after a top-up, if the server still says the
 * channel has no funds: its RPC node or its on-chain cache may lag behind the confirmed
 * deposit. Together they outlast the server's default cache TTL (15 s).
 */
const TOP_UP_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000];
/** Stop reusing a cached macaroon this many seconds before it expires. */
const MACAROON_SAFETY_MARGIN = 30;
const DEFAULT_VOUCHER_TTL = 86_400;

const nowSeconds = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function termsFrom(request: PaymentRequest): PaymentTerms {
  return {
    provider: getAddress(request.provider),
    escrow: getAddress(request.escrow),
    chainId: request.chainId,
    token: getAddress(request.token),
    price: BigInt(request.amount),
    ...(request.cumulativeAmount ? { cumulativeAmount: BigInt(request.cumulativeAmount) } : {}),
    ...(request.lastVoucher ? { lastVoucher: request.lastVoucher } : {}),
    validUntil: BigInt(request.validUntil),
    source: request,
  };
}

/**
 * `fetch` that speaks L402-EL2.
 *
 * In steady state it costs a single round trip: after the first 402 the client
 * knows price and macaroon of the resource and attaches the voucher to the very
 * first request. The 402 only comes back when the macaroon expires or the price
 * changes, and then the client re-aligns on its own.
 */
export function createL402Fetch(options: L402FetchOptions): typeof globalThis.fetch {
  const { channels, policy } = options;
  const baseFetch = options.fetch ?? globalThis.fetch;
  const credentials = new Map<string, CachedCredential>();
  /** What the ChannelManager had already spent when the session started, per provider. */
  const baseline = new Map<string, bigint>();
  let topUps = 0;

  /**
   * Real spending of the session.
   *
   * It is not the sum of the prices seen: vouchers are cumulative, so the
   * agent's liability is always the highest amount signed. If a signature is
   * wasted (price changed, re-alignment 402) the next voucher absorbs it and it
   * must not be counted twice. It is not the growth of that amount either, which
   * also rises when the client learns about older vouchers or refunds.
   */
  function spentSoFar(): bigint {
    let total = 0n;
    for (const [provider, start] of baseline) {
      total += channels.getSpent(provider as Address) - start;
    }
    return total;
  }

  function rememberBaseline(provider: Address): void {
    const key = provider.toLowerCase();
    if (!baseline.has(key)) baseline.set(key, channels.getSpent(provider));
  }

  /**
   * Cache key for credentials. It includes the billed resource, not only the
   * URL: on MCP every call hits `POST /mcp`, and reusing the price of one tool
   * for another would sign wrong vouchers.
   */
  function credentialKey(url: string, method: string, body: string | undefined): string {
    const parsed = new URL(url);
    return `${method.toUpperCase()} ${parsed.origin}${parsed.pathname} ${jsonRpcResource(body) ?? ""}`.trimEnd();
  }

  /**
   * Static checks on who we are about to pay. Runs before any signature AND
   * before any auto top-up: a malicious server must not be able to make the
   * agent deposit funds towards a provider the policy does not allow.
   */
  function assertAllowed(terms: PaymentTerms): void {
    const refuse = (message: string): never => {
      throw new PaymentRefused(message, terms.source);
    };
    if (terms.price > policy.maxPricePerCall) {
      refuse(`Price ${terms.price} exceeds the per-call maximum (${policy.maxPricePerCall})`);
    }
    if (policy.allowedProviders && !policy.allowedProviders.some((p) => getAddress(p) === terms.provider)) {
      refuse(`Provider not allowed: ${terms.provider}`);
    }
    if (policy.allowedEscrows && !policy.allowedEscrows.some((e) => getAddress(e) === terms.escrow)) {
      refuse(`Escrow not allowed: ${terms.escrow}`);
    }
    if (policy.allowedChainIds && !policy.allowedChainIds.includes(terms.chainId)) {
      refuse(`Chain not allowed: ${terms.chainId}`);
    }
    // Vouchers are always signed for the ChannelManager's own chain/escrow/token:
    // a challenge asking for anything else could never be honoured.
    if (
      terms.chainId !== channels.chainId ||
      terms.escrow !== getAddress(channels.escrow) ||
      terms.token !== getAddress(channels.token)
    ) {
      refuse(
        `The server asks for chain ${terms.chainId}, escrow ${terms.escrow}, token ${terms.token}, ` +
          `but this wallet pays on chain ${channels.chainId}, escrow ${channels.escrow}, token ${channels.token}`,
      );
    }
  }

  /** Throws if `increment` more does not fit in the limits of the call or of the session. */
  function assertAffordable(terms: PaymentTerms, increment: bigint, call: CallSpending): void {
    if (call.signed + increment > policy.maxPricePerCall) {
      throw new PaymentRefused(
        `The server asks for ${increment} more than already signed, above the per-call maximum (${policy.maxPricePerCall}` +
          `${call.signed > 0n ? `, of which ${call.signed} already used by this call` : ""})`,
        terms.source,
      );
    }
    const spent = spentSoFar();
    if (spent + increment > policy.totalBudget) {
      throw new PaymentRefused(
        `Budget exhausted: spent ${spent}, requested ${increment}, budget ${policy.totalBudget}`,
        terms.source,
      );
    }
  }

  /** Cumulative amount to sign: the server proposes it; if it did not, we compute it. */
  function targetOf(terms: PaymentTerms): bigint {
    return terms.cumulativeAmount ?? channels.getCumulative(terms.provider) + terms.price;
  }

  /** Checks who is asking and how much, after bringing the local counter up to date. Signs nothing. */
  async function review(terms: PaymentTerms, call: CallSpending): Promise<void> {
    rememberBaseline(terms.provider);
    assertAllowed(terms);

    // After a restart the local counter may be behind what the server already holds: a
    // voucher it can prove, or an amount already settled or refunded on-chain.
    const isBehind = () =>
      terms.cumulativeAmount !== undefined &&
      terms.cumulativeAmount > channels.getCumulative(terms.provider) + terms.price;
    if (terms.lastVoucher) await channels.adoptServerState(terms.provider, terms.lastVoucher);
    if (isBehind()) await channels.syncCumulative(terms.provider).catch(() => undefined);

    const increment = targetOf(terms) - channels.getCumulative(terms.provider);
    assertAffordable(terms, increment > 0n ? increment : 0n, call);
  }

  /**
   * Total deposited in the channel: never sign above it (see `ChannelManager.getDeposited`).
   * The chain is read only when the deposits already known do not cover the voucher. If it
   * cannot be read there is no limit: the voucher's short life (`voucherTtl`) has to do.
   *
   * Compare the result with `targetOf` right before signing, without awaiting anything in
   * between: parallel calls move the target.
   */
  async function depositsFor(terms: PaymentTerms): Promise<bigint> {
    if (targetOf(terms) > channels.getDeposited(terms.provider)) {
      try {
        const { deposited } = await channels.snapshot(terms.provider);
        if (deposited > channels.getDeposited(terms.provider)) return deposited;
      } catch {
        return maxUint256;
      }
    }
    return channels.getDeposited(terms.provider);
  }

  /** Whether the automatic top-ups left can add at least `missing` (> 0) to the channel. */
  function canTopUp(missing: bigint): boolean {
    const { amount, maxTimes = 1 } = options.autoTopUp ?? { amount: 0n };
    return amount > 0n && Number((missing + amount - 1n) / amount) <= maxTimes - topUps;
  }

  /** Signs the voucher. Call it after `review`, and only if the deposits cover `targetOf(terms)`. */
  async function authorizationFor(
    terms: PaymentTerms,
    macaroon: Macaroon,
    url: string,
    call: CallSpending,
  ): Promise<string> {
    const target = targetOf(terms);
    const latest = BigInt(nowSeconds() + channels.voucherTtl);
    const signed = await channels.signNext(terms.provider, target, {
      validUntil: terms.validUntil < latest ? terms.validUntil : latest,
      approve: (increment) => assertAffordable(terms, increment, call),
    });

    call.signed += signed.increment;
    call.cumulative = target;
    options.onPayment?.({ provider: terms.provider, amount: signed.increment, cumulative: target, url });

    return buildAuthorizationHeader(
      encodeMacaroon(macaroon),
      proofFromSignedVoucher({ voucher: signed.voucher, signature: signed.signature, signer: signed.signer }),
    );
  }

  /** Whether the server refuses for lack of funds although the channel, on-chain, covers what was signed. */
  async function hasNotSeenDeposit(response: Response, provider: Address): Promise<boolean> {
    if (response.status !== 402 || !NEEDS_FUNDING.has((await readErrorCode(response)) ?? "")) return false;
    const channel = await channels.snapshot(provider).catch(() => undefined);
    // The deposit was confirmed moments ago: if it cannot be read back now, assume it is there.
    return channel === undefined || channel.deposited >= channels.getCumulative(provider);
  }

  /**
   * A lower price never causes a 402, so a cached one would be paid until the macaroon
   * expires. The server announces the next cumulative amount, i.e. the current price.
   */
  function learnLowerPrice(key: string, response: Response, call: CallSpending): void {
    const next = response.headers.get(NEXT_CUMULATIVE_HEADER);
    const cached = credentials.get(key);
    if (!cached || !next || !/^\d{1,78}$/.test(next)) return;
    const price = BigInt(next) - call.cumulative;
    if (price > 0n && price < cached.price) cached.price = price;
  }

  return async function l402Fetch(input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    // The request may be sent several times, but a stream can only be read once.
    if (init?.body instanceof ReadableStream) {
      init = { ...init, body: await new Response(init.body).arrayBuffer() };
    }
    const send = () => baseFetch(input instanceof Request ? input.clone() : input, { ...init, headers });
    const key = credentialKey(url, method, await bodyText(input, init));
    const call: CallSpending = { signed: 0n, cumulative: 0n };

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(PAYER_HEADER, channels.address);

    // Optimistic payment: if price and macaroon are already known, skip the 402.
    const cached = credentials.get(key);
    if (cached && cached.expiresAt > nowSeconds() && !headers.has("authorization")) {
      const terms: PaymentTerms = {
        provider: cached.provider,
        escrow: cached.escrow,
        chainId: cached.chainId,
        token: cached.token,
        price: cached.price,
        validUntil: BigInt(nowSeconds() + cached.voucherTtl),
      };
      try {
        await review(terms, call);
        const deposits = await depositsFor(terms);
        // Otherwise ask without paying: the challenge leads to the top-up below.
        if (targetOf(terms) <= deposits) {
          headers.set("authorization", await authorizationFor(terms, cached.macaroon, url, call));
        }
      } catch (error) {
        if (error instanceof PaymentRefused) throw error;
        credentials.delete(key);
      }
    }

    let response = await send();
    if (response.status !== 402 && response.status !== 401) {
      if (call.cumulative > 0n) learnLowerPrice(key, response, call);
      return response;
    }

    // The cached macaroon is no longer good: start again from the challenge.
    credentials.delete(key);

    for (let attempt = 0; attempt < MAX_PAYMENT_ATTEMPTS; attempt++) {
      const challengeHeader = response.headers.get("www-authenticate");
      if (!challengeHeader) return response;

      let parsed;
      try {
        parsed = parseChallengeHeader(challengeHeader);
      } catch {
        return response; // not an L402 challenge: let the caller handle it
      }
      const { paymentRequest, macaroon } = parsed;
      const terms = termsFrom(paymentRequest);

      const errorCode = (await readErrorCode(response)) ?? "";
      if (UNPAYABLE.has(errorCode) && !(NEEDS_FUNDING.has(errorCode) && canTopUp(1n))) {
        return response; // a new signature would not help: let the caller see the error
      }
      await review(terms, call); // before any deposit, too

      // Top up the channel if the server says it must, or if the deposits do not cover the voucher.
      let toppedUp = false;
      let deposits = await depositsFor(terms);
      while (targetOf(terms) > deposits || (NEEDS_FUNDING.has(errorCode) && !toppedUp)) {
        // All or nothing: a top-up that still leaves the voucher uncovered would only lock funds.
        const missing = targetOf(terms) - deposits;
        if (!canTopUp(missing > 0n ? missing : 1n)) {
          throw new PaymentRefused(
            `Insufficient deposit: the voucher needs ${targetOf(terms)}, ${deposits} were deposited in total. ` +
              "Top up the channel first",
            terms.source,
          );
        }
        topUps++;
        await channels.open(terms.provider, options.autoTopUp!.amount);
        toppedUp = true;
        deposits = await depositsFor(terms);
      }

      headers.set("authorization", await authorizationFor(terms, macaroon, url, call));
      response = await send();
      if (toppedUp) {
        // Same voucher again, nothing new is signed: a second deposit would not help.
        for (const delay of TOP_UP_RETRY_DELAYS_MS) {
          if (!(await hasNotSeenDeposit(response, terms.provider))) break;
          await sleep(delay);
          response = await send();
        }
        // Still ignoring the deposit: give up instead of depositing again.
        if (await hasNotSeenDeposit(response, terms.provider)) return response;
      }

      if (response.status !== 402 && response.status !== 401) {
        const now = nowSeconds();
        credentials.set(key, {
          macaroon,
          provider: terms.provider,
          price: terms.price,
          escrow: terms.escrow,
          chainId: terms.chainId,
          token: terms.token,
          voucherTtl: Math.max(0, paymentRequest.validUntil - now) || DEFAULT_VOUCHER_TTL,
          expiresAt: (macaroonExpiry(macaroon) ?? now + 300) - MACAROON_SAFETY_MARGIN,
        });
        return response;
      }
      headers.delete("authorization");
    }

    return response;
  };
}

/**
 * Body of a request as text, if it may be a JSON-RPC message. Without it the price of one
 * tool could be reused for another: on MCP they all share the same URL.
 */
async function bodyText(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Promise<string | undefined> {
  if (typeof init?.body === "string") return init.body;
  if (init?.body == null && !(input instanceof Request && input.body)) return undefined;
  const type = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("content-type");
  if (!type?.includes("json")) return undefined;
  return init?.body == null ? (input as Request).clone().text() : new Response(init.body).text();
}

/**
 * If the body is a JSON-RPC message (MCP transport), returns the billed
 * resource: the tool name for `tools/call`, otherwise the method.
 */
function jsonRpcResource(body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const parts: string[] = [];
  for (const message of messages as { method?: string; params?: { name?: string; uri?: string } }[]) {
    if (!message?.method) continue;
    parts.push(message.params?.name ?? message.params?.uri ?? message.method);
  }
  return parts.length ? parts.join("+") : undefined;
}

/**
 * Extracts the L402 error code from both the HTTP form (`{ error: "..." }`) and
 * the JSON-RPC form used by the MCP transport (`{ error: { data: { l402: "..." } } }`).
 */
async function readErrorCode(response: Response): Promise<string | undefined> {
  const body = (await response
    .clone()
    .json()
    .catch(() => undefined)) as { error?: string | { data?: { l402?: string } } } | undefined;
  const error = body?.error;
  if (typeof error === "string") return error;
  return error?.data?.l402;
}

/** Human-readable spend summary, for agent logs. */
export function describeSpend(amount: bigint, decimals: number, symbol: string): string {
  return `${formatUnits(amount, decimals)} ${symbol}`;
}
