// Spend policy engine (brief §5.14). A preview is mandatory before any spend; this module
// decides whether a spend is allowed and produces the policy hash written into the receipt.
import { LOCKED } from '../config.ts';
import { fromRaw, min, toRaw, type Raw } from '../lib/money.ts';
import { hashOf } from '../lib/util.ts';
import type { Policy, Sku, TrustClass } from './types.ts';

export function defaultPolicy(wallet: string): Policy {
  return {
    id: wallet.toLowerCase(),
    hourlyCapUsdg: '100',
    sessionCapUsdg: LOCKED.maxJobUsdg,
    dailyCapUsdg: LOCKED.maxJobUsdg,
    maxHoursPerJob: 24,
    maxUsdgPerJob: LOCKED.maxJobUsdg,
    allowTrustClasses: ['aggregated', 'bonded_attested', 'confidential'],
    allowSkus: [...LOCKED.skus],
    maxMutationsPerHour: 10,
    requirePreview: true,
    priceCheck: 'flag',
  };
}

/** off < flag < block: a higher rank checks prices more strictly. */
const PRICE_CHECK_RANK = { off: 0, flag: 1, block: 2 } as const;

/** Effective per-job cap: the policy's own cap, never above the locked $1,000 while Bull is unaudited. */
export const effectiveJobCap = (p: Policy): Raw => min(toRaw(p.maxUsdgPerJob), toRaw(LOCKED.maxJobUsdg));

export interface SpendCheck {
  policy: Policy;
  action: string;
  sku: Sku;
  trustClass: TrustClass;
  hours: number; // planned hours for this action
  amount: Raw; // net + fee this action authorizes
  grossPerHour: Raw;
  jobAuthorizedSoFar: Raw; // 0 for launch
  sessionSpent: Raw;
  dailySpent: Raw;
  mutationsLastHour: number;
  minJob: Raw;
  sanctioned: boolean;
  geoBlocked: boolean;
}

export function evaluate(c: SpendCheck): string[] {
  const d: string[] = [];
  const p = c.policy;
  if (c.sanctioned) d.push('sanctions_blocked: wallet failed sanctions screening');
  if (c.geoBlocked) d.push('geo_blocked: request region is blocked');
  if (!p.allowSkus.includes(c.sku)) d.push(`policy_denied: sku ${c.sku} not allowed by policy`);
  if (!p.allowTrustClasses.includes(c.trustClass)) d.push(`policy_denied: trust class ${c.trustClass} not allowed by policy`);
  if (c.hours > p.maxHoursPerJob) d.push(`policy_denied: ${c.hours}h exceeds max_hours_per_job ${p.maxHoursPerJob}`);
  if (c.grossPerHour > toRaw(p.hourlyCapUsdg)) d.push(`policy_denied: ${fromRaw(c.grossPerHour)} USDG/hour exceeds hourly cap ${p.hourlyCapUsdg}`);
  const jobTotal = c.jobAuthorizedSoFar + c.amount;
  if (jobTotal > effectiveJobCap(p)) d.push(`job_cap_exceeded: job total ${fromRaw(jobTotal)} exceeds cap ${fromRaw(effectiveJobCap(p))} USDG`);
  if (c.action === 'launch' && c.amount < c.minJob) d.push(`below_min_job: ${fromRaw(c.amount)} is below the minimum job of ${fromRaw(c.minJob)} USDG`);
  if (c.sessionSpent + c.amount > toRaw(p.sessionCapUsdg)) d.push(`policy_denied: session cap ${p.sessionCapUsdg} USDG would be exceeded`);
  if (c.dailySpent + c.amount > toRaw(p.dailyCapUsdg)) d.push(`policy_denied: daily cap ${p.dailyCapUsdg} USDG would be exceeded`);
  if (c.mutationsLastHour >= p.maxMutationsPerHour) d.push(`rate_limited: ${p.maxMutationsPerHour} confirmed spend actions per hour`);
  return d;
}

/** Tightening is always allowed; loosening needs a fresh wallet signature (handled by the API). */
export function isTightening(cur: Policy, next: Partial<Policy>): boolean {
  const le = (a: string | undefined, b: string) => a === undefined || toRaw(a) <= toRaw(b);
  return (
    le(next.hourlyCapUsdg, cur.hourlyCapUsdg) &&
    le(next.sessionCapUsdg, cur.sessionCapUsdg) &&
    le(next.dailyCapUsdg, cur.dailyCapUsdg) &&
    le(next.maxUsdgPerJob, cur.maxUsdgPerJob) &&
    (next.maxHoursPerJob === undefined || next.maxHoursPerJob <= cur.maxHoursPerJob) &&
    (next.maxMutationsPerHour === undefined || next.maxMutationsPerHour <= cur.maxMutationsPerHour) &&
    (next.allowTrustClasses === undefined || next.allowTrustClasses.every((t) => cur.allowTrustClasses.includes(t))) &&
    (next.allowSkus === undefined || next.allowSkus.every((s) => cur.allowSkus.includes(s))) &&
    // off -> flag -> block and a lower price tolerance are tightening; the reverse needs a fresh signature
    (next.priceCheck === undefined || PRICE_CHECK_RANK[next.priceCheck] >= PRICE_CHECK_RANK[cur.priceCheck ?? 'flag']) &&
    (next.priceTolerancePct === undefined || cur.priceTolerancePct === undefined || next.priceTolerancePct <= cur.priceTolerancePct)
  );
}

export const policyHash = (policy: Policy, context: unknown) => hashOf({ policy, context });
