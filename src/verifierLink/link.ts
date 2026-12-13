// Link to the onchain Attesta verifier (zyan90/attesta-verifier, Robinhood Chain 4663), in log-only mode.
//
// Separate from the 2-of-3 panel in src/trust: that panel still decides pauses, refunds and payouts. This link
// only mirrors each rental onto the verifier (registerJob when it runs, closeJob when it ends) and records the
// verifier's verdict next to the job. Nothing here reads a verdict back into billing, and nothing here moves
// USDG: the verifier charges its ATTESTA fee from the marketplace's prepaid credit on chain.
//
// It runs as its own step after the engine tick and works from the job store, so the engine is not changed.
// Every failure is caught and recorded on the link record; a verifier outage never touches a rental.
import { keccak256, toHex, type Hex } from 'viem';
import type { Store } from '../lib/store.ts';
import type { Job, JobState } from '../domain/types.ts';
import { toRaw } from '../lib/money.ts';

export const LINK_COLL = 'verifier_links';
/** Registration attempts before a job is left as `error` (each retry waits RETRY_MS). */
export const MAX_TRIES = 5;
export const RETRY_MS = 60_000;
/** How often a closed job's verdict is read again until there is one. */
export const VERDICT_POLL_MS = 120_000;
/** Jobs handled per pass, so one slow RPC cannot stretch the worker tick. */
export const PER_PASS = 10;

/** What the verifier SKU table calls our SKUs (verifier policy v1: H100 = 1, H200 = 2). */
export const SKU_IDS: Record<string, number> = { H100: 1, H200: 2 };

export interface JobInputV {
  jobId: Hex;
  segment: number;
  nodeIdx: number;
  buyer: Hex;
  skuId: number;
  gpuCount: number;
  listedPriceMicroPerHour: bigint;
  maxEnd: number;
  validated: boolean;
}

export interface VerdictV {
  state: number;
  flags: number;
}

/** The three calls the link needs; the real one wraps @attesta/market, tests pass a fake. */
export interface VerifierPort {
  registerJob(j: JobInputV): Promise<{ jobKey: Hex; feePaid: bigint; subsidy: bigint }>;
  closeJob(jobKey: Hex): Promise<void>;
  verdictOf(jobKey: Hex): Promise<VerdictV | null>;
}

export type LinkStatus = 'registered' | 'closed' | 'judged' | 'skipped' | 'error';

export interface LinkRecord {
  id: string; // the Attesta job id
  status: LinkStatus;
  jobKey?: Hex;
  nodeIdx?: number;
  reason?: string;
  tries: number;
  lastTryAt?: number;
  feePaid?: string; // ATTESTA wei, as text
  subsidy?: string;
  registeredAt?: number;
  closedAt?: number;
  verdict?: { state: number; label: string; flags: number; at: number };
  verdictCheckedAt?: number;
}

export const VERDICT_LABELS = ['match', 'insufficient_evidence', 'mismatch'] as const;
const label = (s: number) => VERDICT_LABELS[s] ?? `state_${s}`;

/** States a job only reaches after its attestation passed (it has run at least once). */
const RAN: ReadonlySet<JobState> = new Set<JobState>(['running', 'streaming', 'slice_verified', 'paused', 'degraded', 'failover', 'closing', 'disputed', 'settled', 'refunded', 'credit_issued']);
/** The rental is over: close it on the verifier. */
const OVER: ReadonlySet<JobState> = new Set<JobState>(['closing', 'disputed', 'settled', 'refunded', 'credit_issued', 'expired', 'blocked']);

const ranOnce = (j: Job) => j.history.some((h) => h.to === 'running');

/** The verifier's job input for an Attesta job. Throws with a reason when it cannot be built. */
export function jobInputFor(job: Job, nodeIdx: number): JobInputV {
  const skuId = SKU_IDS[job.sku];
  if (!skuId) throw new Error(`sku ${job.sku} is not on the verifier`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(job.buyer)) throw new Error('the buyer is not a wallet address');
  // the listed price is what the buyer pays per hour: provider net plus the Attesta fee (USDG has 6 decimals = micro)
  const listed = toRaw(job.netPerHourUsdg) + toRaw(job.feePerHourUsdg);
  const plannedEndMs = job.createdAt + job.plannedIntervals * job.intervalSeconds * 1000;
  return {
    jobId: keccak256(toHex(`attesta:${job.id}`)),
    segment: 0,
    nodeIdx,
    buyer: job.buyer as Hex,
    skuId,
    gpuCount: job.gpus,
    listedPriceMicroPerHour: listed,
    maxEnd: Math.floor(plannedEndMs / 1000),
    validated: false,
  };
}

export interface LinkOptions {
  store: Store;
  port: VerifierPort;
  /** Attesta node id -> the node's index on the verifier registry (ATTESTA_VERIFIER_NODES). */
  nodes: Record<string, number>;
  /** Jobs created before this time (ms) are never registered: they started before the link existed. */
  since: number;
  now: () => number;
  log: (m: string) => void;
}

export class VerifierLink {
  o: LinkOptions;
  constructor(o: LinkOptions) {
    this.o = o;
  }

  get(jobId: string): LinkRecord | undefined {
    return this.o.store.get<LinkRecord>(LINK_COLL, jobId);
  }

  /** One pass: register running jobs, close finished ones, read verdicts. Never throws. */
  async pass(): Promise<void> {
    const { store, now } = this.o;
    let budget = PER_PASS;
    const jobs = store.list<Job>('jobs', (j) => RAN.has(j.state) && j.createdAt >= this.o.since);
    for (const job of jobs) {
      if (budget <= 0) return;
      const rec = this.get(job.id);
      try {
        if (!rec || rec.status === 'error') {
          if (!ranOnce(job)) continue;
          if (rec && (rec.tries >= MAX_TRIES || now() - (rec.lastTryAt ?? 0) < RETRY_MS)) continue;
          if (!rec && OVER.has(job.state)) {
            this.save({ id: job.id, status: 'skipped', reason: 'the job ended before the verifier link saw it running', tries: 0 });
            continue;
          }
          budget--;
          await this.register(job, rec);
        } else if (rec.status === 'registered' && OVER.has(job.state)) {
          budget--;
          await this.close(rec);
        } else if (rec.status === 'closed' && now() - (rec.verdictCheckedAt ?? 0) >= VERDICT_POLL_MS) {
          budget--;
          await this.readVerdict(rec);
        }
      } catch (e) {
        this.o.log(`verifier link: job ${job.id}: ${(e as Error)?.message || String(e)}`);
      }
    }
  }

  private save(r: LinkRecord) {
    this.o.store.put(LINK_COLL, r);
  }

  private async register(job: Job, prev?: LinkRecord) {
    const tries = (prev?.tries ?? 0) + 1;
    const nodeIdx = this.o.nodes[job.nodeId];
    if (nodeIdx === undefined) {
      this.save({ id: job.id, status: 'skipped', reason: `node ${job.nodeId} has no verifier node record (ATTESTA_VERIFIER_NODES)`, tries: 0 });
      return;
    }
    let input: JobInputV;
    try {
      input = jobInputFor(job, nodeIdx);
    } catch (e) {
      this.save({ id: job.id, status: 'skipped', reason: (e as Error).message, tries: 0 });
      return;
    }
    try {
      const r = await this.o.port.registerJob(input);
      this.save({ id: job.id, status: 'registered', jobKey: r.jobKey, nodeIdx, tries, lastTryAt: this.o.now(), registeredAt: this.o.now(), feePaid: r.feePaid.toString(), subsidy: r.subsidy.toString() });
      this.o.log(`verifier link: job ${job.id} registered as ${r.jobKey} (fee ${r.feePaid} wei ATTESTA, subsidy ${r.subsidy})`);
    } catch (e) {
      const reason = short(e);
      this.save({ id: job.id, status: 'error', nodeIdx, reason, tries, lastTryAt: this.o.now() });
      this.o.log(`verifier link: job ${job.id} registration failed (try ${tries}/${MAX_TRIES}): ${reason}`);
    }
  }

  private async close(rec: LinkRecord) {
    try {
      await this.o.port.closeJob(rec.jobKey!);
      this.save({ ...rec, status: 'closed', closedAt: this.o.now(), verdictCheckedAt: this.o.now() });
      this.o.log(`verifier link: job ${rec.id} closed on the verifier`);
    } catch (e) {
      this.save({ ...rec, reason: `close failed: ${short(e)}`, lastTryAt: this.o.now() });
      throw e;
    }
  }

  private async readVerdict(rec: LinkRecord) {
    const v = await this.o.port.verdictOf(rec.jobKey!);
    if (!v) {
      this.save({ ...rec, verdictCheckedAt: this.o.now() });
      return;
    }
    // log-only: the verdict is recorded and shown, never acted on
    this.save({ ...rec, status: 'judged', verdictCheckedAt: this.o.now(), verdict: { state: v.state, label: label(v.state), flags: v.flags, at: this.o.now() } });
    this.o.log(`verifier link: job ${rec.id} verdict ${label(v.state)} (log only, not acted on)`);
  }
}

/** The link record as the job's owner sees it (no internal retry fields). */
export function linkView(r: LinkRecord | undefined, chainId: number) {
  if (!r) return { status: 'not_linked' as const };
  return {
    status: r.status,
    chain_id: chainId,
    ...(r.jobKey ? { job_key: r.jobKey } : {}),
    ...(r.reason && r.status !== 'registered' ? { reason: r.reason } : {}),
    ...(r.verdict ? { verdict: r.verdict.label, verdict_at: new Date(r.verdict.at).toISOString() } : {}),
    mode: 'log_only' as const,
  };
}

const short = (e: unknown) => ((e as Error)?.message || String(e)).split('\n')[0]!.slice(0, 240);
