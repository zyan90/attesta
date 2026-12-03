import { LOCKED } from '../config.ts';
import { bpsOf, bullFeeUsd, fromRaw, perSeconds, toRaw, type Raw } from '../lib/money.ts';
import { bad } from '../lib/util.ts';
import type { LineItems, Source, TrustClass } from './types.ts';

/** Locked take: 3% for bonded/attested direct providers, 5% for everyone else. */
/**
 * Attesta's take: 3% only for a direct, bonded node whose hardware vendor evidence verified (NVIDIA
 * attestation); every other node, bonded or pooled, pays 5%.
 */
export function takeBps(source: Source, trustClass: TrustClass, hardwareAttested: boolean): number {
  return source === 'direct' && trustClass !== 'aggregated' && hardwareAttested ? LOCKED.takeBps.bondedDirect : LOCKED.takeBps.default;
}

export interface PlanInput {
  netPerGpuHour: string;
  gpus: number;
  feeBps: number;
  intervalSeconds: number;
  hours: number | null;
  capUsdg: string | null;
}

export interface Plan {
  netPerHour: Raw;
  feePerHour: Raw;
  netPerInterval: Raw;
  feePerInterval: Raw;
  plannedSeconds: number;
  plannedIntervals: number;
  lineItems: LineItems;
  maxExposure: Raw;
}

/**
 * Price a job. Settlement design (brief §5.1.2): one provider stream per interval (net only)
 * and one Attesta fee stream for the planned duration, so an early close refunds unused fee.
 */
export const MAX_HOURS = 24 * 31;

export function plan(input: PlanInput): Plan {
  if (!Number.isInteger(input.gpus) || input.gpus < 1) throw bad('bad_gpus', 'gpus must be a whole number');
  const netPerHour = toRaw(input.netPerGpuHour) * BigInt(input.gpus);
  const netPerInterval = perSeconds(netPerHour, input.intervalSeconds);
  const feePerInterval = bpsOf(netPerInterval, input.feeBps);
  const grossPerInterval = netPerInterval + feePerInterval;
  if (grossPerInterval <= 0n) throw bad('bad_price', 'offer has no price');
  let plannedIntervals: number;
  if (input.hours != null) {
    if (!Number.isFinite(input.hours) || input.hours <= 0 || input.hours > MAX_HOURS) throw bad('bad_duration', `hours must be > 0 and at most ${MAX_HOURS}`);
    plannedIntervals = Math.max(1, Math.ceil(Math.round(input.hours * 3600) / input.intervalSeconds));
  } else if (input.capUsdg != null) {
    // a budget is a ceiling: only whole intervals that fit inside it
    plannedIntervals = Number(toRaw(input.capUsdg) / grossPerInterval);
    if (plannedIntervals < 1) throw bad('cap_too_small', `cap_usdg is below the price of one interval (${fromRaw(grossPerInterval)} USDG)`);
    plannedIntervals = Math.min(plannedIntervals, Math.ceil((MAX_HOURS * 3600) / input.intervalSeconds));
  } else throw bad('bad_duration', 'hours or cap_usdg required');
  return planIntervals(netPerInterval, input.feeBps, input.intervalSeconds, plannedIntervals);
}

/** Price `intervals` intervals at an exact per-interval net (used for quotes and extensions alike). */
export function planIntervals(netPerInterval: Raw, feeBps: number, intervalSeconds: number, intervals: number): Plan {
  const feePerInterval = bpsOf(netPerInterval, feeBps);
  const n = BigInt(intervals);
  const net = netPerInterval * n;
  const fee = feePerInterval * n;
  const bull = bullFeeUsd(netPerInterval) * n + bullFeeUsd(fee);
  const netPerHour = (netPerInterval * 3600n) / BigInt(intervalSeconds);
  return {
    netPerHour,
    feePerHour: bpsOf(netPerHour, feeBps),
    netPerInterval,
    feePerInterval,
    plannedSeconds: intervals * intervalSeconds,
    plannedIntervals: intervals,
    maxExposure: netPerInterval + feePerInterval,
    lineItems: {
      providerNetUsdg: fromRaw(net),
      attestaFeeUsdg: fromRaw(fee),
      attestaFeeBps: feeBps,
      totalUsdg: fromRaw(net + fee),
      bullFeeEstimateUsd: fromRaw(bull),
      bullStreams: intervals + 1,
    },
  };
}
