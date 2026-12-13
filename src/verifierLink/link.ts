// Link to the onchain Attesta verifier (zyan90/attesta-verifier, Robinhood Chain 4663), in log-only mode.
//
// Separate from the 2-of-3 panel in src/trust: that panel still decides pauses, refunds and payouts. This link
// only mirrors each rental onto the verifier (registerJob when it runs, closeJob when it ends) and records the
// verifier's verdict next to the job. Nothing here reads a verdict back into billing, and nothing here moves
// USDG: the verifier charges its ATTESTA fee from the marketplace's prepaid credit on chain.
//
// It runs as its own step after the engine tick and works from the job store, so the engine is not changed.
// Every failure is caught and recorded on the link record; a verifier outage never touches a rental.
//
// Usage reports (src/verifierLink/reports.ts): once a job is closed on the verifier, its provider agent and its buyer
// each sign a commit of their own report. The API checks the signature and queues it; the worker (the only process
// that sends with the marketplace key) relays it (commitBySig, so neither party needs gas) and reveals both after the
// commit window. The verifier then judges the job by comparing the two reports. Node records are queued the same way.
import { keccak256, toHex, type Hex } from 'viem';
import type { NodeRecord, Report } from '@attesta/core';
import type { Store } from '../lib/store.ts';
import type { Job, JobState, Provider, ProviderNode } from '../domain/types.ts';
import { toRaw } from '../lib/money.ts';
import { bad, conflict, sameAddr } from '../lib/util.ts';
import {
  COMMIT_WINDOW_S, REVEAL_WINDOW_S, PARTY, buyerReport, commitSigner, commitTypedDataFor, digestOf, newSalt, nodeRecordFor, nodeSigner, nodeTypedDataFor,
  reportFromJson, reportToJson, typedDataJson, type BuyerObservation, type ReportJson, type ReportWindow,
} from './reports.ts';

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

/** The calls the link needs; the real one wraps @attesta/market, tests pass a fake. */
export interface VerifierPort {
  registerJob(j: JobInputV): Promise<{ jobKey: Hex; feePaid: bigint; subsidy: bigint }>;
  closeJob(jobKey: Hex): Promise<void>;
  verdictOf(jobKey: Hex): Promise<VerdictV | null>;
  /** where parties' signatures point: the chain, the registry (EIP-712 verifying contract) and our market id */
  info(): Promise<{ chainId: number; registry: Hex; marketId: number }>;
  /** relays a party's signed commit (AttestaRegistry.commitBySig) */
  commitBySig(jobKey: Hex, party: 0 | 1, digest: Hex, signature: Hex): Promise<void>;
  /** reveals a committed report (anyone may); `other` is the other side's revealed report, which the second reveal must carry */
  reveal(jobKey: Hex, party: 0 | 1, report: Report, other?: Report): Promise<void>;
  /** the next node-record nonce for an agent address */
  nodeNonce(agent: Hex): Promise<number>;
  /** relays a node record signed by its agent (AttestaRegistry.registerNodeBySig); returns the node index */
  registerNodeBySig(record: NodeRecord, signature: Hex): Promise<number>;
}

/** Node records put on the verifier through the link: Attesta node id -> verifier node index and agent. */
export const NODE_COLL = 'verifier_nodes';
export interface NodeLink {
  id: string; // the Attesta node id
  providerId: string;
  status: 'queued' | 'registered' | 'error';
  agent: Hex;
  nodeIdx?: number;
  /** the signed record, until the worker has relayed it */
  record?: Record<string, unknown>;
  signature?: Hex;
  tries?: number;
  error?: string;
  at: number;
}

export interface PartyReport {
  report: ReportJson;
  /** the party's signed commit, queued by the API until the worker relays it */
  signature: Hex;
  queuedAt: number;
  committedAt?: number;
  commitTries?: number;
  commitError?: string;
  revealedAt?: number;
  revealTries?: number;
  revealError?: string;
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
  /** the window both reports state (unix seconds), fixed when the job is closed on the verifier */
  window?: { startedAt: number; endedAt: number; priceMicro: string };
  reports?: { provider?: PartyReport; buyer?: PartyReport };
  /** the buyer's own GPU readings, sent from inside the rental */
  buyerObs?: BuyerObservation & { at: number };
  /** the salt of the buyer's report, kept so the report the buyer signs is the one relayed */
  buyerSalt?: Hex;
  lastRevealAt?: number;
}

/** Reveals start this long after the commit window (the chain's close is a little earlier than ours). */
const REVEAL_MARGIN_MS = 20_000;
const REVEAL_RETRY_MS = 30_000;
/** Commits are refused this long before the window ends, so a relayed commit still lands in time. */
const COMMIT_MARGIN_MS = 60_000;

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
    // queued node records and commits first: commits have a deadline
    for (const n of store.list<NodeLink>(NODE_COLL, (x) => x.status === 'queued')) {
      if (budget-- <= 0) return;
      await this.relayNode(n).catch((e) => this.o.log(`verifier link: node ${n.id}: ${short(e)}`));
    }
    for (const rec of store.list<LinkRecord>(LINK_COLL, (x) => x.status === 'closed' && (['provider', 'buyer'] as const).some((k) => x.reports?.[k] && !x.reports[k]!.committedAt && !x.reports[k]!.commitError))) {
      if (budget-- <= 0) return;
      await this.relayCommits(rec).catch((e) => this.o.log(`verifier link: job ${rec.id}: ${short(e)}`));
    }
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
          await this.close(rec, job);
        } else if (rec.status === 'closed' && this.revealDue(rec)) {
          budget--;
          await this.revealAll(rec);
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
    const nodeIdx = this.nodeIdxOf(job.nodeId);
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

  private async close(rec: LinkRecord, job: Job) {
    try {
      await this.o.port.closeJob(rec.jobKey!);
      const w = windowFor(job, this.o.now());
      this.save({ ...rec, status: 'closed', closedAt: this.o.now(), verdictCheckedAt: this.o.now(), window: { startedAt: w.startedAt, endedAt: w.endedAt, priceMicro: w.priceMicroPerHour.toString() } });
      this.o.log(`verifier link: job ${rec.id} closed on the verifier`);
    } catch (e) {
      this.save({ ...rec, reason: `close failed: ${short(e)}`, lastTryAt: this.o.now() });
      throw e;
    }
  }

  /** A node's verifier index: registered through the link, else from ATTESTA_VERIFIER_NODES. */
  nodeIdxOf(nodeId: string): number | undefined {
    const n = this.o.store.get<NodeLink>(NODE_COLL, nodeId);
    return n?.status === 'registered' ? n.nodeIdx : this.o.nodes[nodeId];
  }

  /** Worker: relays queued commits while the window is open; a refused one is recorded and not retried. */
  private async relayCommits(rec: LinkRecord) {
    const reports = { ...rec.reports };
    const open = rec.closedAt !== undefined && this.o.now() < rec.closedAt + COMMIT_WINDOW_S * 1000;
    for (const k of ['provider', 'buyer'] as const) {
      const pr = reports[k];
      if (!pr || pr.committedAt || pr.commitError) continue;
      if (!open) {
        reports[k] = { ...pr, commitError: 'the commit window ended before it was relayed' };
        continue;
      }
      try {
        await this.o.port.commitBySig(rec.jobKey!, PARTY[k], digestOf(reportFromJson(pr.report)), pr.signature);
        reports[k] = { ...pr, committedAt: this.o.now() };
        this.o.log(`verifier link: job ${rec.id} ${k} report committed`);
      } catch (e) {
        const tries = (pr.commitTries ?? 0) + 1;
        reports[k] = { ...pr, commitTries: tries, ...(tries >= 3 ? { commitError: short(e) } : {}) };
        this.o.log(`verifier link: job ${rec.id} ${k} commit failed (try ${tries}/3): ${short(e)}`);
      }
    }
    this.save({ ...this.get(rec.id)!, reports });
  }

  /** Worker: relays a queued node record and keeps its verifier index. */
  private async relayNode(n: NodeLink) {
    const r = n.record as any;
    const record: NodeRecord = { agent: r.agent, marketId: r.marketId, uuidSetHash: r.uuidSetHash, modelHash: r.modelHash, gpuCount: r.gpuCount, vramMib: r.vramMib, priceMicroPerHour: BigInt(r.priceMicroPerHour), nonce: r.nonce };
    try {
      const nodeIdx = await this.o.port.registerNodeBySig(record, n.signature!);
      this.o.store.put<NodeLink>(NODE_COLL, { id: n.id, providerId: n.providerId, status: 'registered', agent: n.agent, nodeIdx, at: this.o.now() });
      this.o.log(`verifier link: node ${n.id} registered as verifier node ${nodeIdx}`);
    } catch (e) {
      const tries = (n.tries ?? 0) + 1;
      this.o.store.put<NodeLink>(NODE_COLL, { ...n, tries, error: short(e), ...(tries >= 3 ? { status: 'error' as const } : {}) });
      throw e;
    }
  }

  private commitOpen(rec: LinkRecord): boolean {
    return rec.status === 'closed' && rec.closedAt !== undefined && this.o.now() < rec.closedAt + COMMIT_WINDOW_S * 1000 - COMMIT_MARGIN_MS;
  }

  private revealDue(rec: LinkRecord): boolean {
    const now = this.o.now();
    const pending = (['provider', 'buyer'] as const).some((k) => rec.reports?.[k]?.committedAt && !rec.reports[k]!.revealedAt);
    if (!pending || rec.closedAt === undefined) return false;
    const opens = rec.closedAt + COMMIT_WINDOW_S * 1000 + REVEAL_MARGIN_MS;
    const ends = rec.closedAt + (COMMIT_WINDOW_S + REVEAL_WINDOW_S) * 1000;
    return now >= opens && now < ends && now - (rec.lastRevealAt ?? 0) >= REVEAL_RETRY_MS;
  }

  private async revealAll(rec: LinkRecord) {
    const reports = { ...rec.reports };
    for (const k of ['provider', 'buyer'] as const) {
      const pr = reports[k];
      if (!pr || !pr.committedAt || pr.revealedAt) continue;
      // the second reveal carries the first one's report (the verifier judges in that call); we hold it already
      const o = reports[k === 'provider' ? 'buyer' : 'provider'];
      try {
        await this.o.port.reveal(rec.jobKey!, PARTY[k], reportFromJson(pr.report), o?.revealedAt ? reportFromJson(o.report) : undefined);
        reports[k] = { ...pr, revealedAt: this.o.now() };
        this.o.log(`verifier link: job ${rec.id} ${k} report revealed`);
      } catch (e) {
        reports[k] = { ...pr, revealTries: (pr.revealTries ?? 0) + 1, revealError: short(e) };
        this.o.log(`verifier link: job ${rec.id} ${k} reveal failed: ${short(e)}`);
      }
    }
    const all = Object.values(reports).every((x) => !x || !x.committedAt || x.revealedAt);
    // both revealed: the verifier judged in the second reveal, so read the verdict at once
    this.save({ ...rec, reports, lastRevealAt: this.o.now(), ...(all ? { verdictCheckedAt: 0 } : {}) });
  }

  private reportWindow(rec: LinkRecord): ReportWindow {
    return { startedAt: rec.window!.startedAt, endedAt: rec.window!.endedAt, priceMicroPerHour: BigInt(rec.window!.priceMicro) };
  }

  private async relay(rec: LinkRecord, party: 'provider' | 'buyer', report: Report, signature: Hex, expect?: Hex) {
    if (!this.commitOpen(rec)) throw conflict('verifier_commit_closed', rec.status === 'registered' ? 'the job is not closed on the verifier yet; try again shortly' : 'the commit window for this job is over');
    if (rec.reports?.[party]) throw conflict('verifier_already_committed', `the ${party} report is already committed`);
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw bad('bad_signature', 'signature must be a 65-byte hex signature');
    const info = await this.o.port.info();
    const digest = digestOf(report);
    const signer = await commitSigner(info.chainId, info.registry, rec.jobKey!, PARTY[party], digest, signature);
    if (!signer) throw bad('bad_signature', 'the signature does not parse');
    if (expect && !sameAddr(signer, expect)) throw bad('wrong_signer', `the commit is signed by ${signer}, not the ${party} of this job (${expect}); if the report changed, sign it again`);
    // queued: the worker relays it on its next pass (it alone sends with the marketplace key)
    const fresh = this.get(rec.id)!;
    this.save({ ...fresh, reports: { ...fresh.reports, [party]: { report: reportToJson(report), signature, queuedAt: this.o.now() } } });
    return { status: 'queued' as const, job_key: rec.jobKey!, digest, reveal_after: new Date(rec.closedAt! + COMMIT_WINDOW_S * 1000).toISOString() };
  }

  /** What the provider agent needs to build and sign its report. */
  async providerView(job: Job) {
    const rec = this.get(job.id);
    const base = linkView(rec, (await this.o.port.info()).chainId);
    if (!rec?.jobKey) return base;
    const info = await this.o.port.info();
    return {
      ...base,
      registry: info.registry,
      ...(rec.window ? { started_at: rec.window.startedAt, ended_at: rec.window.endedAt, price_micro_per_hour: rec.window.priceMicro } : {}),
      ...(rec.closedAt ? { commit_deadline: new Date(rec.closedAt + COMMIT_WINDOW_S * 1000 - COMMIT_MARGIN_MS).toISOString() } : {}),
      commit_open: this.commitOpen(rec),
      provider_report: partyState(rec.reports?.provider),
    };
  }

  /** Relays the provider agent's signed commit. The report must state the job's window and listed price. */
  async providerCommit(job: Job, reportJson: unknown, signature: string) {
    const rec = this.get(job.id);
    if (!rec?.jobKey) throw conflict('verifier_not_linked', 'this job is not on the verifier');
    let report: Report;
    try {
      report = reportFromJson(reportJson);
    } catch (e) {
      throw bad('bad_report', (e as Error).message);
    }
    if (rec.window && (report.startedAt !== rec.window.startedAt || report.endedAt !== rec.window.endedAt || report.priceMicroPerHour !== BigInt(rec.window.priceMicro))) {
      throw bad('bad_report', 'the report must state the window and price from GET /v1/providers/me/jobs/:id/verifier');
    }
    const n = this.o.store.get<NodeLink>(NODE_COLL, job.nodeId);
    const agent = n?.status === 'registered' ? n.agent : undefined;
    return this.relay(rec, 'provider', report, signature as Hex, agent);
  }

  /** Stores the buyer's GPU readings from inside the rental (replaces earlier ones). */
  buyerObserve(job: Job, body: any) {
    const rec = this.get(job.id);
    if (!rec?.jobKey || (rec.status !== 'registered' && rec.status !== 'closed')) throw conflict('verifier_not_linked', 'this job is not open on the verifier');
    if (rec.reports?.buyer) throw conflict('verifier_already_committed', 'the buyer report is already committed');
    const uuids = body?.uuids, up = body?.up;
    if (!Array.isArray(uuids) || !uuids.length || uuids.length > 16 || !uuids.every((u: unknown) => typeof u === 'string' && /^GPU-[0-9a-fA-F-]{8,64}$/.test(u))) throw bad('bad_observation', 'uuids must be 1 to 16 GPU UUIDs as nvidia-smi prints them');
    if (typeof body?.gpu_name !== 'string' || !body.gpu_name.trim() || body.gpu_name.length > 80) throw bad('bad_observation', 'gpu_name is the nvidia-smi name');
    if (!Number.isSafeInteger(body?.vram_mib) || body.vram_mib <= 0 || body.vram_mib > 2 ** 32 - 1) throw bad('bad_observation', 'vram_mib must be a positive whole number');
    if (!Array.isArray(up) || up.length > 5000 || !up.every((x: unknown) => Array.isArray(x) && x.length === 2 && Number.isSafeInteger(x[0]) && Number.isSafeInteger(x[1]) && x[1] > x[0])) throw bad('bad_observation', 'up must be a list of [from, to] unix seconds');
    const tflops = body?.tflops_milli ?? 0;
    if (!Number.isSafeInteger(tflops) || tflops < 0 || tflops > 2 ** 32 - 1) throw bad('bad_observation', 'tflops_milli is the measured throughput in milli-TFLOPS');
    this.save({ ...rec, buyerObs: { uuids, gpuName: body.gpu_name.trim(), vramMib: body.vram_mib, up, tflopsMilli: tflops, at: this.o.now() }, buyerSalt: rec.buyerSalt ?? newSalt() });
    return { status: 'stored' as const, intervals: up.length };
  }

  private buyerDraft(rec: LinkRecord, job: Job): Report | null {
    if (!rec.window || !rec.buyerObs || !rec.buyerSalt) return null;
    const billedS = job.intervals.filter((i) => i.state === 'streaming' || i.state === 'verified').length * job.intervalSeconds;
    return buyerReport({ window: this.reportWindow(rec), observation: rec.buyerObs, billedS: Math.min(billedS, rec.window.endedAt - rec.window.startedAt), salt: rec.buyerSalt });
  }

  /** The buyer's view: the job's verifier record, and once it is closed the report to sign (built from the buyer's own readings). */
  async buyerView(job: Job) {
    const rec = this.get(job.id);
    const info = await this.o.port.info();
    const base = linkView(rec, info.chainId);
    if (!rec?.jobKey) return base;
    const draft = rec.reports?.buyer ? null : this.buyerDraft(rec, job);
    const open = this.commitOpen(rec);
    return {
      ...base,
      ...(rec.closedAt ? { commit_deadline: new Date(rec.closedAt + COMMIT_WINDOW_S * 1000 - COMMIT_MARGIN_MS).toISOString() } : {}),
      buyer_report: {
        ...partyState(rec.reports?.buyer),
        observed: Boolean(rec.buyerObs),
        ...(draft && open ? { report: reportToJson(draft), typed_data: typedDataJson(commitTypedDataFor(info.chainId, info.registry, rec.jobKey, PARTY.buyer, digestOf(draft))) } : {}),
      },
      provider_report: partyState(rec.reports?.provider),
    };
  }

  /** Relays the buyer's signed commit of the report shown in buyerView. */
  async buyerCommit(job: Job, signature: string) {
    const rec = this.get(job.id);
    if (!rec?.jobKey) throw conflict('verifier_not_linked', 'this job is not on the verifier');
    const draft = this.buyerDraft(rec, job);
    if (!draft) throw conflict('verifier_no_buyer_report', rec.buyerObs ? 'the job is not closed on the verifier yet' : 'no GPU readings from inside the rental (daemons/buyer-observer.ts)');
    return this.relay(rec, 'buyer', draft, signature as Hex, job.buyer as Hex);
  }

  /** The node record a provider's agent key signs to put the node on the verifier. */
  async nodePrepare(p: Provider, node: ProviderNode, agent: string, gpuName: string, vramMib: number) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(agent)) throw bad('bad_agent', 'agent must be the 0x address of the agent key');
    if (typeof gpuName !== 'string' || !gpuName.trim()) throw bad('bad_node', 'gpu_name is the nvidia-smi name');
    if (!Number.isSafeInteger(vramMib) || vramMib <= 0) throw bad('bad_node', 'vram_mib must be a positive whole number');
    if (!node.gpuUuids.length || node.gpuUuids.length > 255) throw bad('bad_node', 'the node has no GPU UUIDs on Attesta');
    const info = await this.o.port.info();
    const nonce = await this.o.port.nodeNonce(agent as Hex);
    const record = nodeRecordFor({ agent: agent as Hex, marketId: info.marketId, uuids: node.gpuUuids, gpuName, vramMib, priceMicroPerHour: toRaw(node.priceNetPerGpuHour) * BigInt(node.gpuUuids.length), nonce });
    void p;
    return { record: typedDataJson(record), typed_data: typedDataJson(nodeTypedDataFor(info.chainId, info.registry, record)) };
  }

  /** A node's state on the verifier, as its provider sees it. */
  nodeView(node: ProviderNode) {
    const n = this.o.store.get<NodeLink>(NODE_COLL, node.nodeId);
    const env = this.o.nodes[node.nodeId];
    if (!n) return env !== undefined ? { node_id: node.nodeId, status: 'registered' as const, node_idx: env } : { node_id: node.nodeId, status: 'none' as const };
    return { node_id: node.nodeId, status: n.status, agent: n.agent, ...(n.nodeIdx !== undefined ? { node_idx: n.nodeIdx } : {}), ...(n.error ? { error: n.error } : {}) };
  }

  /** Checks the signed node record and queues it; the worker relays it and keeps the node's verifier index. */
  async nodeRegister(p: Provider, node: ProviderNode, recordJson: any, signature: string) {
    const prev = this.o.store.get<NodeLink>(NODE_COLL, node.nodeId);
    if (prev && prev.status !== 'error') throw conflict('verifier_node_exists', prev.status === 'registered' ? `node ${node.nodeId} is already verifier node ${prev.nodeIdx}` : `node ${node.nodeId} is already queued for the verifier`);
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw bad('bad_signature', 'signature must be a 65-byte hex signature');
    const r = recordJson ?? {};
    let record: NodeRecord;
    try {
      record = { agent: r.agent, marketId: Number(r.marketId), uuidSetHash: r.uuidSetHash, modelHash: r.modelHash, gpuCount: Number(r.gpuCount), vramMib: Number(r.vramMib), priceMicroPerHour: BigInt(r.priceMicroPerHour), nonce: Number(r.nonce) };
    } catch {
      throw bad('bad_node', 'record must be the one from the prepare call');
    }
    const info = await this.o.port.info();
    const expected = nodeRecordFor({ agent: record.agent, marketId: info.marketId, uuids: node.gpuUuids, gpuName: 'x', vramMib: record.vramMib, priceMicroPerHour: record.priceMicroPerHour, nonce: record.nonce });
    if (record.marketId !== info.marketId || record.uuidSetHash !== expected.uuidSetHash || record.gpuCount !== node.gpuUuids.length) throw bad('bad_node', "the record does not match this node's GPUs or our market");
    const signer = await nodeSigner(info.chainId, info.registry, record, signature as Hex);
    if (!signer || !sameAddr(signer, record.agent)) throw bad('wrong_signer', 'the node record must be signed by its agent key');
    this.o.store.put<NodeLink>(NODE_COLL, { id: node.nodeId, providerId: p.id, status: 'queued', agent: record.agent, record: typedDataJson(record), signature: signature as Hex, at: this.o.now() });
    return { node_id: node.nodeId, status: 'queued' as const, agent: record.agent };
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

/** The rental's window as both reports state it: first running to the end, at the listed price. */
export function windowFor(job: Job, nowMs: number): ReportWindow {
  const start = job.history.find((h) => h.to === 'running')?.at ?? job.createdAt;
  const end = job.history.find((h) => h.at >= start && OVER.has(h.to))?.at ?? nowMs;
  return { startedAt: Math.floor(start / 1000), endedAt: Math.max(Math.floor(start / 1000), Math.floor(end / 1000)), priceMicroPerHour: toRaw(job.netPerHourUsdg) + toRaw(job.feePerHourUsdg) };
}

const stateOf = (pr?: PartyReport) => (!pr ? 'none' : pr.revealedAt ? 'revealed' : pr.committedAt ? 'committed' : pr.commitError ? 'failed' : 'queued');
const partyState = (pr?: PartyReport) => (pr ? { state: stateOf(pr), ...(pr.committedAt ? { committed_at: new Date(pr.committedAt).toISOString() } : {}), ...(pr.commitError ? { error: pr.commitError } : {}) } : { state: 'none' as const });

/** The link record as the job's owner sees it (no internal retry fields). */
export function linkView(r: LinkRecord | undefined, chainId: number) {
  if (!r) return { status: 'not_linked' as const };
  return {
    status: r.status,
    chain_id: chainId,
    ...(r.jobKey ? { job_key: r.jobKey } : {}),
    ...(r.reason && r.status !== 'registered' ? { reason: r.reason } : {}),
    ...(r.verdict ? { verdict: r.verdict.label, verdict_at: new Date(r.verdict.at).toISOString() } : {}),
    ...(r.reports ? { reports: { provider: stateOf(r.reports.provider), buyer: stateOf(r.reports.buyer) } } : {}),
    mode: 'log_only' as const,
  };
}

const short = (e: unknown) => ((e as Error)?.message || String(e)).split('\n')[0]!.slice(0, 240);
