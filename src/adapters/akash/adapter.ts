// Akash supply adapter (trust class `aggregated`, 5% take).
//
// Attesta lists audited Akash H100/H200 capacity as one Attesta-operated provider. Buyers pay
// in USDG through Bull exactly as for any host; the provider-net streams go to Attesta's Akash
// settlement wallet, and Attesta pays Akash from its own Console credits (USD). Buyers never
// hold AKT/ACT.
//
// Per job: create a deployment (audited-only SDL, price cap) -> take the cheapest audited bid
// under the cap -> wait for the lease to report the expected GPUs -> attest (every panel seat
// re-reads the lease from Akash) -> payments resume. Lease liveness is the heartbeat; each
// interval gets a meter signed by the adapter. The deployment closes when the job leaves Akash.
import { LOCKED, type AkashConfig } from '../../config.ts';
import { fromRaw, toRaw } from '../../lib/money.ts';
import { isAddress, sameAddr } from '../../lib/util.ts';
import type { Market, Caller } from '../../engine/market.ts';
import type { Job, Meter, Provider, ProviderNode, Sku } from '../../domain/types.ts';
import { registerEvidenceVerifier, type AttestationReport } from '../../trust/attestation.ts';
import { signerFromKey, type Signer } from '../../trust/signing.ts';
import { AkashError, type AkashClient, type AkashDeployment, type AkashLease, type AkashProvider } from './client.ts';
import { AKASH_GPU, KEEP_ALIVE_COMMAND, akashResources, buildSdl } from './sdl.ts';
import { activeLease, isEligibleAkashProvider, verifyAkashLease } from './lease.ts';
import { gpuInterfaceOf } from '../../priceIndex/flopx.ts';

export const AKASH_PROVIDER_ID = 'prv_akash';
const LIVE = new Set(['provisioning', 'attesting', 'running', 'streaming', 'slice_verified']);
const SHAPES = [1, 2, 4, 8];
/** Akash averages ~6 s blocks: used when /v1/blocks cannot be read. */
export const FALLBACK_BLOCKS_PER_HOUR = 600;
/** The same provisioning step failing for longer than this aborts the job with its error. */
const PROVISION_ERROR_ABORT_MS = 120_000;
/** After the lease is created, how long a missing active lease is tolerated before aborting. */
const LEASE_GRACE_S = 30;

export interface AkashJobState {
  nodeId: string;
  /** The job's attestation nonce when this deployment was made; a failover issues a new one. */
  nonce?: string;
  dseq?: string;
  phase: 'bidding' | 'starting' | 'attesting' | 'live' | 'closed' | 'failed';
  createdAt: number; // unix s
  /** When the lease was created (unix s). */
  leasedAt?: number;
  capUactPerBlock: number;
  provider?: string;
  priceUact?: string;
  leaseLost?: boolean;
  triedProviders: string[];
  error?: string;
}

export class AkashAdapter {
  m: Market;
  client: AkashClient;
  cfg: AkashConfig;
  signer: Signer;
  caller!: Caller;
  eligible: AkashProvider[] = [];
  lastInventoryAt = 0;
  constructor(m: Market, client: AkashClient, cfg: AkashConfig) {
    this.m = m;
    this.client = client;
    this.cfg = cfg;
    // a generated agent key only outside http mode (app.ts requires AKASH_AGENT_KEY for http)
    this.signer = signerFromKey(cfg.agentKey || undefined, { allowEphemeral: cfg.mode !== 'http' });
  }
  log(s: string) {
    this.m.log(`[akash] ${s}`);
  }

  /** Create/refresh the Attesta-operated Akash provider record and its internal key. */
  async init(bondAgreementId: string | null) {
    const wallet = this.cfg.payoutAddress.toLowerCase();
    if (!isAddress(wallet)) throw new Error('AKASH_PAYOUT_ADDRESS must be a 0x address');
    if (sameAddr(wallet, this.m.d.cfg.treasuryAddress) || sameAddr(wallet, this.m.d.executor.address)) throw new Error('AKASH_PAYOUT_ADDRESS must differ from the treasury and executor');
    const existing = this.m.d.store.get<Provider>('providers', AKASH_PROVIDER_ID);
    const fields = { wallet, payoutWallet: wallet, agentKey: this.signer.address, source: 'akash' as const, trustClass: 'aggregated' as const, region: 'akash' };
    // another instance may be booking Akash slots right now: update the record in place (row-locked),
    // never rewrite it from a stale copy
    if (existing) this.m.d.store.update<Provider>('providers', AKASH_PROVIDER_ID, (p) => void Object.assign(p, fields));
    else this.m.d.store.create<Provider>('providers', { id: AKASH_PROVIDER_ID, ...fields, listed: false, nodes: [], score: { verifiedIntervals: 0, failedIntervals: 0, failovers: 0, slashes: 0 }, createdAt: this.m.now });
    this.caller = { key: this.m.issueKeyUnsafe(wallet, 'provider').key };
    if (bondAgreementId && existing?.bond?.agreementId !== bondAgreementId) await this.m.attachBond(AKASH_PROVIDER_ID, bondAgreementId);
    registerEvidenceVerifier({ platforms: ['akash_lease'], verify: (r) => this.verifyLeaseEvidence(r) });
    await this.refreshInventory(true);
  }

  async tick() {
    try {
      await this.refreshInventory(false);
    } catch (e) {
      this.log(`inventory refresh failed: ${(e as Error).message}`);
    }
    for (const j of this.m.d.store.list<Job>('jobs', (x) => x.providerId === AKASH_PROVIDER_ID || (!!x.akash && x.akash.phase !== 'closed'))) {
      try {
        await this.tickJob(j.id);
      } catch (e) {
        this.log(`job ${j.id}: ${(e as Error).message}`);
      }
    }
  }

  // ---------------------------------------------------------------- inventory
  isEligible(p: AkashProvider) {
    return isEligibleAkashProvider(p, this.cfg);
  }

  async refreshInventory(force: boolean) {
    const now = this.m.now;
    if (force || now - this.lastInventoryAt > this.cfg.inventoryRefreshSeconds * 1000) {
      const [provs, prices] = await Promise.all([this.client.providers(), this.client.gpuPrices()]);
      this.eligible = provs.filter((p) => this.isEligible(p));
      const nodes: ProviderNode[] = [];
      for (const sku of LOCKED.skus as readonly Sku[]) {
        const g = AKASH_GPU[sku]!;
        const perNode = akashResources(sku, this.cfg).maxGpusPerNode;
        const price = prices.find((x) => x.vendor === 'nvidia' && x.model === g.model);
        const avail = this.eligible.filter((p) => p.gpuModels.some((m) => m.model === g.model)).map((p) => p.stats.gpu.available);
        if (!price || !avail.length) continue;
        // Charge the top of the Akash market plus a buffer, so any bid under the cap is covered.
        const net = fromRaw(toRaw(((price.price.max * (10_000 + this.cfg.priceBufferBps)) / 10_000).toFixed(6)));
        const most = Math.max(...avail);
        const total = avail.reduce((a, b) => a + b, 0);
        for (const gpus of SHAPES) {
          if (gpus > most || gpus > perNode) continue;
          const k = Math.min(this.cfg.maxNodesPerShape, Math.floor(total / gpus));
          for (let i = 0; i < k; i++) {
            const nodeId = `akash-${sku.toLowerCase()}-x${gpus}-${i}`;
            // the form factor of the Akash price row this offer is priced from (an H100 PCIe is priced lower than an SXM)
            const gpuInterface = gpuInterfaceOf(price.interface);
            nodes.push({ nodeId, sku, gpus, gpuUuids: Array.from({ length: gpus }, (_, j) => `${nodeId}-gpu${j}`), priceNetPerGpuHour: net, available: true, measurement: `akash:${g.model}:${g.ram}`, ...(gpuInterface ? { gpuInterface } : {}) });
          }
        }
      }
      this.lastInventoryAt = now;
      this.m.updateProviderDoc(AKASH_PROVIDER_ID, (p) => {
        // keep nodes that are running jobs even if the market shrank; refresh the rest
        const busy = p.nodes.filter((n) => n.busyJobId);
        const fresh = nodes.filter((n) => !busy.some((b) => b.nodeId === n.nodeId));
        p.nodes = [...busy, ...fresh.map((n) => ({ ...n, ...(p.nodes.find((o) => o.nodeId === n.nodeId)?.reservedUntil ? { reservedUntil: p.nodes.find((o) => o.nodeId === n.nodeId)!.reservedUntil!, reservedFor: p.nodes.find((o) => o.nodeId === n.nodeId)!.reservedFor! } : {}) }))];
      });
    }
    // Akash inventory being reachable is this provider's heartbeat (per-job liveness is the lease).
    if (now - this.lastInventoryAt < 5 * 60_000) this.m.updateProviderDoc(AKASH_PROVIDER_ID, (p) => (p.lastHeartbeatAt = now));
    await this.m.refreshListing(this.m.d.store.get<Provider>('providers', AKASH_PROVIDER_ID)!);
  }

  // ---------------------------------------------------------------- per job
  private async capUact(job: Job): Promise<number> {
    if (!this.cfg.actUsd) throw new AkashError(0, 'akash_not_configured', 'AKASH_ACT_USD is required to convert prices');
    let bph: number;
    try {
      bph = await this.client.blocksPerHour();
      if (!(bph > 0)) throw new Error(`bad value ${bph}`);
    } catch (e) {
      // never fail a job over the block-time estimate
      this.log(`blocks per hour unavailable (${(e as Error)?.message || String(e)}); using ${FALLBACK_BLOCKS_PER_HOUR}`);
      bph = FALLBACK_BLOCKS_PER_HOUR;
    }
    const usdPerHour = Number(job.netPerHourUsdg); // what the buyer pays net, all GPUs
    return Math.floor(((usdPerHour / this.cfg.actUsd) * 1_000_000) / bph);
  }

  async tickJob(id: string) {
    let attest: { report: AttestationReport; signature: string } | null = null;
    let meter: { meter: Meter; signature: string } | null = null;
    let abort: string | null = null;
    await this.m.locked(`job:${id}`, async () => {
      const job = this.m.getJobDoc(id);
      const onAkash = job.providerId === AKASH_PROVIDER_ID;
      const a = job.akash;
      // a failover always issues a new attestation nonce, even onto the same Akash slot
      const moved = (s: AkashJobState) => s.nodeId !== job.nodeId || (s.nonce !== undefined && s.nonce !== job.attestationNonce);
      // the job left Akash, moved to another Akash slot, or finished: close what we opened
      if (a && a.phase !== 'closed' && a.dseq && (!onAkash || moved(a) || !LIVE.has(job.state))) {
        await this.close(job, `job ${job.state}`);
      }
      if (!onAkash || !LIVE.has(job.state)) return this.m.d.store.put('jobs', job);
      const nowS = this.m.nowS;

      if (job.state === 'provisioning' && (!job.akash || moved(job.akash) || job.akash.phase === 'closed')) {
        let step = 'price cap';
        try {
          const cap = await this.capUact(job);
          step = 'SDL';
          const res = akashResources(job.sku, this.cfg);
          // no image and no command: keep the default image up; a buyer's own image keeps its own startup
          const command = job.workload.command || (job.workload.image ? undefined : KEEP_ALIVE_COMMAND);
          const sdl = buildSdl({ sku: job.sku, gpus: job.gpus, image: job.workload.image || this.cfg.defaultImage, ...(command ? { command } : {}), ports: job.workload.ports ?? [], auditors: this.cfg.auditors, maxUactPerBlock: cap, cpuPerGpu: res.cpuPerGpu, memGiPerGpu: res.memGiPerGpu, storageGi: res.storageGi });
          step = 'createDeployment';
          const { dseq } = await this.client.createDeployment(sdl);
          // after an Akash-to-Akash failover, don't go back to the provider that just failed
          const avoid = job.akash ? [...job.akash.triedProviders, ...(job.akash.provider ? [job.akash.provider] : [])] : [];
          job.akash = { nodeId: job.nodeId, nonce: job.attestationNonce, dseq, phase: 'bidding', createdAt: nowS, capUactPerBlock: cap, triedProviders: [...new Set(avoid)] };
          delete job.provisionError;
          this.log(`job ${job.id}: deployment ${dseq} created (cap ${cap} uact/block)`);
        } catch (e) {
          // remember it (shown as backend_error); the same step failing for over 120 s aborts with its text
          const msg = (e as Error)?.message || String(e);
          const now = this.m.now;
          const pe = job.provisionError?.step === step ? job.provisionError : undefined;
          job.provisionError = { step, message: msg, firstAt: pe?.firstAt ?? now, lastAt: now, count: (pe?.count ?? 0) + 1 };
          this.log(`job ${job.id}: ${step} failed (${job.provisionError.count}x): ${msg}`);
          if (now - job.provisionError.firstAt > PROVISION_ERROR_ABORT_MS) abort = `Akash ${step} kept failing for over ${PROVISION_ERROR_ABORT_MS / 1000} s: ${msg}`;
        }
        return this.m.d.store.put('jobs', job);
      }
      const st = job.akash;
      if (!st?.dseq) return;

      if (st.phase === 'bidding') {
        const bids = (await this.client.bids(st.dseq))
          .filter((b) => b.bid.state === 'open' && b.bid.price.denom === 'uact' && Number(b.bid.price.amount) <= st.capUactPerBlock)
          .filter((b) => this.eligible.some((p) => p.owner === b.bid.id.provider) && !st.triedProviders.includes(b.bid.id.provider))
          .sort((x, y) => Number(x.bid.price.amount) - Number(y.bid.price.amount));
        for (const b of bids) {
          st.triedProviders.push(b.bid.id.provider);
          try {
            await this.client.createLease({ dseq: st.dseq, gseq: b.bid.id.gseq, oseq: b.bid.id.oseq, provider: b.bid.id.provider });
            st.phase = 'starting';
            st.leasedAt = nowS;
            st.provider = b.bid.id.provider;
            st.priceUact = b.bid.price.amount;
            this.log(`job ${job.id}: lease with ${st.provider} at ${st.priceUact} uact/block`);
            break;
          } catch (e) {
            const code = e instanceof AkashError ? e.code : '';
            if (code === 'manifest_not_delivered') {
              // lease exists without a manifest: close and give up on this deployment
              abort = `Akash provider ${b.bid.id.provider} did not take the manifest`;
              break;
            }
            this.log(`job ${job.id}: lease with ${b.bid.id.provider} failed (${code || (e as Error).message}); trying next bid`);
          }
        }
        if (st.phase === 'bidding' && !abort && nowS - st.createdAt > this.cfg.bidWaitSeconds) abort = 'no audited Akash bid under the price cap';
        return this.m.d.store.put('jobs', job);
      }

      const dep = await this.client.deployment(st.dseq);
      const lease = activeLease(dep);
      if (st.phase === 'starting') {
        if (!lease) {
          // a new lease can take a moment to show as active: wait out the grace period first
          if (st.leasedAt !== undefined && nowS - st.leasedAt < LEASE_GRACE_S) return this.m.d.store.put('jobs', job);
          abort = 'Akash lease closed before the workload started';
          const leases = dep.leases.map((l) => `${l.id.provider} state=${l.state} closed_on=${l.closed_on || '-'}${l.reason ? ` reason=${l.reason}` : ''}`).join('; ');
          this.log(`job ${job.id}: no active lease on deployment ${st.dseq} ${st.leasedAt !== undefined ? `${nowS - st.leasedAt} s after the lease was created` : ''}: deployment state=${dep.deployment.state}, leases: ${leases || 'none'}`);
        } else if (ready(lease)) {
          const node = this.m.d.store.get<Provider>('providers', AKASH_PROVIDER_ID)!.nodes.find((n) => n.nodeId === job.nodeId)!;
          const report: AttestationReport = {
            node_id: node.nodeId,
            platform: 'akash_lease',
            gpu_uuids: node.gpuUuids,
            measurement: node.measurement,
            nonce: job.attestationNonce,
            evidence: Buffer.from(JSON.stringify({ dseq: st.dseq, provider: lease.id.provider, sku: job.sku, gpus: job.gpus })).toString('base64'),
            issued_at: nowS,
          };
          attest = { report, signature: await this.signer.sign('attestation_v1', report) };
          st.phase = 'attesting';
          job.lastLiveAt = this.m.now; // the lease is live right now
          job.access = { kind: 'akash', provider: lease.id.provider, dseq: st.dseq, uris: Object.values(lease.status?.services ?? {}).flatMap((s) => s.uris ?? []), forwarded_ports: lease.status?.forwarded_ports ?? {} };
        }
        return this.m.d.store.put('jobs', job);
      }

      // live: lease health is the heartbeat; one adapter-signed meter per interval
      if (lease) job.lastLiveAt = this.m.now;
      else if (!st.leaseLost) {
        st.leaseLost = true;
        this.log(`job ${job.id}: lease on ${st.provider} is gone`);
      }
      if (st.phase === 'attesting' && job.state === 'streaming') st.phase = 'live';
      const iv = job.intervals.at(-1);
      if (iv && iv.state === 'streaming' && iv.start !== undefined && iv.end !== undefined && nowS >= iv.end && !iv.meter && job.attestation?.verified) {
        const healthy = !!lease && !st.leaseLost;
        const body: Omit<Meter, 'nonce'> & { nonce: string } = {
          job_id: job.id,
          interval_index: iv.index,
          interval_start: iv.start,
          interval_end: iv.end,
          gpu_uuids: this.m.d.store.get<Provider>('providers', AKASH_PROVIDER_ID)!.nodes.find((n) => n.nodeId === job.nodeId)!.gpuUuids,
          gpu_model: `NVIDIA ${LOCKED.gpuName[job.sku]} (Akash lease ${st.dseq})`,
          utilization_sm_avg: 0, // not exposed by Akash; aggregated class makes no utilization claim
          hbm_used_avg: 0,
          power_avg_w: 0,
          ecc_uncorrected: 0,
          health: healthy ? 'pass' : 'fail',
          attestation_quote_hash: job.attestation.hash,
          nonce: `${st.dseq}:${iv.index}:${nowS}`,
        };
        meter = { meter: body, signature: await this.signer.sign('meter_v1', body) };
      }
      this.m.d.store.put('jobs', job);
    });
    if (abort) await this.m.abortProvisioning(id, abort);
    if (attest) {
      const a = attest as { report: AttestationReport; signature: string };
      try {
        await this.m.attestJob(this.caller, id, a.report, a.signature);
      } catch (e) {
        // the call itself failed (not a panel verdict): go back and retry on the next pass
        this.log(`job ${id}: attestation call failed: ${(e as Error).message}`);
        await this.m.locked(`job:${id}`, async () => {
          const job = this.m.getJobDoc(id);
          if (job.state === 'provisioning' && job.akash?.phase === 'attesting') {
            job.akash.phase = 'starting';
            this.m.d.store.put('jobs', job);
          }
        });
      }
    }
    if (meter) {
      const mt = meter as { meter: Meter; signature: string };
      await this.m.pushMeter(this.caller, id, mt);
    }
  }

  private async close(job: Job, why: string) {
    const st = job.akash!;
    try {
      await this.client.closeDeployment(st.dseq!);
      st.phase = 'closed';
      this.log(`job ${job.id}: closed Akash deployment ${st.dseq} (${why})`);
    } catch (e) {
      st.error = `close failed: ${(e as Error).message}`;
      this.log(`job ${job.id}: ${st.error}`);
    }
  }

  /** Panel evidence check: each seat independently re-reads the lease from Akash. */
  verifyLeaseEvidence(r: AttestationReport): Promise<{ ok: boolean; reason?: string }> {
    return verifyAkashLease(r, this.client, (owner) => this.eligible.some((p) => p.owner === owner));
  }
}

function ready(l: AkashLease) {
  const svcs = Object.values(l.status?.services ?? {});
  return !!l.detectedGpus && svcs.length > 0 && svcs.every((s) => (s.ready_replicas ?? s.available_replicas ?? 0) >= 1);
}
