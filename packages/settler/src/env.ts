/*
 * Numbers from the environment. Anything but a whole number is an error: `Number("1h")` is
 * NaN, which would silently turn the settler off or make it run without pause.
 */

function wholeNumber(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  if (raw && !/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number, got "${raw}"`);
  return raw || undefined;
}

export function integerFromEnv(name: string, fallback: number, min = 1): number {
  const raw = wholeNumber(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be at least ${min}, got "${raw}"`);
  return value;
}

/** Token amount in base units: with 18 decimals it does not fit in a `number`. */
export function amountFromEnv(name: string, fallback: bigint): bigint {
  const raw = wholeNumber(name);
  return raw === undefined ? fallback : BigInt(raw);
}
