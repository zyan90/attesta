// USDG money math. All amounts are bigint atomic units (6 decimals) internally,
// decimal strings in whole units at every boundary (API, Bull REST).
import { bad } from './util.ts';

export const USDG_DECIMALS = 6;
const SCALE = 10n ** BigInt(USDG_DECIMALS);

export type Raw = bigint;

/** Parse a whole-unit amount. Bad input is a client error (400), never a crash. */
export function toRaw(whole: string | number): Raw {
  if (typeof whole === 'number' && !Number.isFinite(whole)) throw bad('bad_amount', `invalid USDG amount: ${whole}`);
  if (typeof whole !== 'string' && typeof whole !== 'number') throw bad('bad_amount', 'amount must be a decimal string');
  const s = typeof whole === 'number' ? whole.toFixed(USDG_DECIMALS) : whole.trim();
  if (!/^\d{1,15}(\.\d+)?$/.test(s)) throw bad('bad_amount', `invalid USDG amount: ${String(whole).slice(0, 40)}`);
  const [int, frac = ''] = s.split('.');
  if (frac.length > USDG_DECIMALS && /[1-9]/.test(frac.slice(USDG_DECIMALS))) {
    throw bad('bad_amount', `USDG amount has more than ${USDG_DECIMALS} decimals: ${whole}`);
  }
  return BigInt(int!) * SCALE + BigInt((frac + '000000').slice(0, USDG_DECIMALS));
}

export function fromRaw(raw: Raw): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const int = v / SCALE;
  const frac = (v % SCALE).toString().padStart(USDG_DECIMALS, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + int.toString() + (frac ? '.' + frac : '');
}

/** amount * bps / 10_000, rounded up so Attesta never under-discloses a fee. */
export function bpsOf(raw: Raw, bps: number): Raw {
  return (raw * BigInt(bps) + 9_999n) / 10_000n;
}

/**
 * Timotheia (formerly Bull) protocol fee in USD for a stream of `valueRaw`: always 0. Timotheia
 * charges no protocol fee on streams (network gas only), verified 2026-12-20 against
 * https://api.timotheia.com/api/v1 (fees: 0% on every chain; a dry-run POST /api/v1/streams on
 * robinhood returned feeWei 0). The name and signature stay so callers and API keys are unchanged;
 * the safe-send check still requires the ETH value to equal whatever fee Timotheia quotes.
 */
export function bullFeeUsd(_valueRaw: Raw): Raw {
  return 0n;
}

/** Price of `seconds` of compute at `perHourRaw`, rounded up to the atomic unit. */
export function perSeconds(perHourRaw: Raw, seconds: number): Raw {
  return (perHourRaw * BigInt(seconds) + 3_599n) / 3_600n;
}

export const sum = (...xs: Raw[]): Raw => xs.reduce((a, b) => a + b, 0n);
export const min = (a: Raw, b: Raw): Raw => (a < b ? a : b);
