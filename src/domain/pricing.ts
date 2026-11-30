import { LOCKED } from '../config.ts';
import { bpsOf, bullFeeUsd, fromRaw, perSeconds, toRaw, type Raw } from '../lib/money.ts';
import type { LineItems, Source, TrustClass } from './types.ts';

/** Locked take: 3% for bonded/attested direct providers, 5% for everyone else. */
export function takeBps(source: Source, trustClass: TrustClass): number {
  return source === 'direct' && trustClass !== 'aggregated' ? LOCKED.takeBps.bondedDirect : LOCKED.takeBps.default;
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
export function plan(input: PlanInput): Plan {
  const netPerHour = toRaw(input.netPerGpuHour) * BigInt(input.gpus);
  const feePerHour = bpsOf(netPerHour, input.feeBps);
  const grossPerHour = netPerHour + feePerHour;
  let plannedSeconds: number;
  if (input.hours != null) plannedSeconds = Math.round(input.hours * 3600);
  else if (input.capUsdg != null) plannedSeconds = Number((toRaw(input.capUsdg) * 3600n) / grossPerHour);
  else throw new Error('hours or cap required');
  const plannedIntervals = Math.max(1, Math.ceil(plannedSeconds / input.intervalSeconds));
  const billedSeconds = plannedIntervals * input.intervalSeconds;

  const netPerInterval = perSeconds(netPerHour, input.intervalSeconds);
  const feePerInterval = bpsOf(netPerInterval, input.feeBps);
  const net = netPerInterval * BigInt(plannedIntervals);
  const fee = feePerInterval * BigInt(plannedIntervals);
  const bull = bullFeeUsd(netPerInterval) * BigInt(plannedIntervals) + bullFeeUsd(fee);

  return {
    netPerHour,
    feePerHour,
    netPerInterval,
    feePerInterval,
    plannedSeconds: billedSeconds,
    plannedIntervals,
    maxExposure: netPerInterval + feePerInterval,
    lineItems: {
      providerNetUsdg: fromRaw(net),
      attestaFeeUsdg: fromRaw(fee),
      attestaFeeBps: input.feeBps,
      totalUsdg: fromRaw(net + fee),
      bullFeeEstimateUsd: fromRaw(bull),
      bullStreams: plannedIntervals + 1,
    },
  };
}
