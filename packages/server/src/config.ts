import type { Address, PublicClient } from "viem";
import type { VoucherStore } from "./store/index.js";

/** Price of a resource, in token base units (satoshis for cbBTC). */
export type Price = bigint;

export interface PricingPolicy {
  /** Price of any resource not listed below. `0n` = free. */
  default: Price;
  /**
   * Price per MCP tool name, resource URI or HTTP path. Equivalent spellings of a path
   * (case, trailing slash, percent-encoding) or of a URI get the same price.
   */
  resources?: Record<string, Price>;
}

export interface GatekeeperConfig {
  /** Service name; it ends up in the macaroon identifier. */
  service: string;
  /**
   * HMAC key for macaroons (at least 32 bytes). Rotating it invalidates every
   * macaroon issued so far: keep it in a secret manager, not in the code.
   */
  rootKey: Buffer;
  /** Address that collects the vouchers (the MCP server's wallet). */
  provider: Address;
  chainId: number;
  escrow: Address;
  token: Address;
  tokenSymbol: string;
  tokenDecimals: number;
  /** Read-only RPC client on the L2. */
  publicClient: PublicClient;
  /** Where the latest vouchers are stored. */
  store: VoucherStore;
  pricing: PricingPolicy;

  /** Lifetime of the macaroon issued in the challenge (seconds). Default 3600. */
  macaroonTtl?: number;
  /**
   * Suggested voucher lifetime put in the payment request (seconds). Default 86400.
   * Must be larger than `minVoucherTimeLeft`.
   */
  voucherTtl?: number;
  /**
   * Minimum remaining lifetime a voucher must have to be accepted (seconds).
   * The provider can only settle a voucher before its `validUntil`, so accepting
   * a voucher that expires in a few seconds means working for free. Keep it
   * larger than the settler interval plus its `expiryBuffer`. Default 7200.
   */
  minVoucherTimeLeft?: number;
  /**
   * Cumulative cap granted by a single macaroon, on top of the current amount.
   * Limits the damage if the macaroon leaks. Default: 1000x the highest price.
   */
  macaroonMaxCumulative?: bigint;
  /** Suggested minimum deposit sent to the client. Default: 1000x the highest price. */
  minDeposit?: bigint;
  /** TTL of the on-chain read cache (ms). Default 15000. */
  chainCacheTtlMs?: number;
  /**
   * Minimum remaining lifetime of the channel (and of the session key, when one
   * is used) for the server to accept vouchers (seconds). Below this threshold
   * the provider risks not settling in time. Default 7200 (2 hours).
   */
  minChannelTimeLeft?: number;
  /**
   * Also accept vouchers signed through ERC-1271, i.e. by a smart account instead
   * of by a private key. Default false.
   *
   * ERC-1271 signatures are REVOCABLE: the account decides at settlement time
   * whether a signature is valid, so a dishonest payer can use the service, switch
   * its signature logic and withdraw the deposit. Turn this on only for payers you
   * trust, and settle often. Smart accounts do not need it when they sign with a
   * session key (`createSessionKeyWallet`), whose signatures cannot be revoked
   * faster than the 24-hour grace period.
   */
  acceptErc1271Signatures?: boolean;
}

export interface ResolvedConfig extends Required<Omit<GatekeeperConfig, "pricing">> {
  pricing: PricingPolicy;
}

/** Highest price in the pricing policy: used to derive sensible defaults. */
export function highestPrice(pricing: PricingPolicy): Price {
  return Object.values(pricing.resources ?? {}).reduce((max, price) => (price > max ? price : max), pricing.default);
}

export function resolveConfig(config: GatekeeperConfig): ResolvedConfig {
  if (config.rootKey.length < 32) {
    throw new Error("rootKey must be at least 32 bytes long");
  }
  const referencePrice = highestPrice(config.pricing);
  const resolved: ResolvedConfig = {
    ...config,
    macaroonTtl: config.macaroonTtl ?? 3600,
    voucherTtl: config.voucherTtl ?? 86_400,
    minVoucherTimeLeft: config.minVoucherTimeLeft ?? 7200,
    macaroonMaxCumulative: config.macaroonMaxCumulative ?? referencePrice * 1000n,
    minDeposit: config.minDeposit ?? referencePrice * 1000n,
    chainCacheTtlMs: config.chainCacheTtlMs ?? 15_000,
    minChannelTimeLeft: config.minChannelTimeLeft ?? 7200,
    acceptErc1271Signatures: config.acceptErc1271Signatures ?? false,
  };
  if (resolved.voucherTtl <= resolved.minVoucherTimeLeft) {
    throw new Error(
      `voucherTtl (${resolved.voucherTtl}s) must be larger than minVoucherTimeLeft (${resolved.minVoucherTimeLeft}s), ` +
        "otherwise the vouchers the server asks for would be rejected by the server itself",
    );
  }
  return resolved;
}

export function priceFor(pricing: PricingPolicy, resource: string): Price {
  return isListed(pricing, resource) ? pricing.resources![resource]! : pricing.default;
}

/** Own keys only: a resource called "constructor" must not match `Object.prototype`. */
function isListed(pricing: PricingPolicy, resource: string): boolean {
  return pricing.resources !== undefined && Object.hasOwn(pricing.resources, resource);
}

/**
 * Routers and file servers treat several spellings of a path as the same one: Express
 * ignores case and a trailing slash, parameters are percent-decoded, `express.static`
 * resolves `//` and `/./`. All of them must lead to the same price, or the resource
 * could be had at the default price (possibly 0) by changing one character.
 */
function canonicalPath(path: string): string {
  const segments: string[] = [];
  for (const raw of path.split("/")) {
    let segment = raw;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      // not valid percent-encoding: keep it as it is
    }
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(encodeURIComponent(segment.toLowerCase()));
  }
  return `/${segments.join("/")}`;
}

/**
 * The MCP SDK looks resources up by `new URL(uri).toString()`, which lowercases the
 * scheme, strips whitespace and resolves `..`. Percent-encoded characters that did not
 * need it are decoded as well (RFC 3986 considers the two forms equivalent).
 */
function canonicalUri(uri: string): string {
  let href: string;
  try {
    href = new URL(uri).href;
  } catch {
    return uri; // the SDK refuses it too
  }
  return href.replace(/%[0-9a-f]{2}/gi, (encoded) => {
    const char = String.fromCharCode(parseInt(encoded.slice(1), 16));
    return /[\w.~-]/.test(char) ? char : encoded.toUpperCase();
  });
}

/** The listed resource equivalent to `resource`. An exact match wins, then the highest price. */
function findListed(
  pricing: PricingPolicy,
  resource: string,
  canonical: (value: string) => string,
): string | undefined {
  if (isListed(pricing, resource)) return resource;
  const wanted = canonical(resource);
  return Object.entries(pricing.resources ?? {})
    .filter(([name]) => canonical(name) === wanted)
    .reduce<[string, Price] | undefined>((best, entry) => (best && best[1] >= entry[1] ? best : entry), undefined)?.[0];
}

/** The priced path that `path` is an equivalent spelling of, if any. */
export function listedPath(pricing: PricingPolicy, path: string): string | undefined {
  return findListed(pricing, path, (value) => (value.startsWith("/") ? canonicalPath(value) : value));
}

/** The name a resource URI is billed under: the listed one if it is equivalent, its canonical form otherwise. */
export function listedUri(pricing: PricingPolicy, uri: string): string {
  return findListed(pricing, uri, canonicalUri) ?? canonicalUri(uri);
}
