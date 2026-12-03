// RunPod supply adapter (trust class `aggregated`, 5% take), behind RUNPOD_ENABLED (default off).
//
// Attesta lists RunPod Secure Cloud H100/H200 capacity as one Attesta-operated provider, the same way as
// Akash: buyers pay USDG through Bull, the provider-net streams go to Attesta's RunPod settlement wallet,
// and Attesta pays RunPod from its own account (USD). Secure Cloud only, on-demand pods only (the v2 API
// has no spot flag), H100 SXM and H200 SXM only. Production use needs RunPod's written reseller consent.
//
// Per job: create a pod -> wait for RUNNING -> attest (every panel seat re-reads the pod from RunPod:
// status, Secure Cloud, GPU type and count) -> payments resume. The pod's RUNNING state is the heartbeat;
// GPU utilization polled each pass feeds the interval's adapter-signed meter. The pod is terminated when
// the job leaves it (stop, failover, end).
import { LOCKED, type RunpodConfig } from '../../config.ts';
import { fromRaw, toRaw } from '../../lib/money.ts';
import { isAddress, sameAddr } from '../../lib/util.ts';
import type { Market, Caller } from '../../engine/market.ts';
import type { Job, Meter, Provider, ProviderNode, Sku } from '../../domain/types.ts';
import { registerEvidenceVerifier, type AttestationReport, type EvidenceContext, type EvidenceResult } from '../../trust/attestation.ts';
import { signerFromKey, type Signer } from '../../trust/signing.ts';
import type { RunpodClient, RunpodPod } from './client.ts';

export const RUNPOD_PROVIDER_ID = 'prv_runpod';
/** Attesta SKU -> RunPod GPU type id (RunPod GPU types reference): SXM parts only. */
export const RUNPOD_GPU: Record<Sku, string> = { H100: 'NVIDIA H100 80GB HBM3', H200: 'NVIDIA H200' };
const LIVE = new Set(['provisioning', 'attesting', 'running', 'streaming', 'slice_verified']);
const SHAPES = [1, 2, 4, 8];
const DEAD = new Set(['EXITED', 'ERROR', 'TERMINATED']);

export interface RunpodJobState {
  nodeId: string;
  /** the job's attestation nonce when this pod was made; a failover issues a new one */
  nonce: string;
  podId: string;
  gpuTypeId: string;
  phase: 'starting' | 'attesting' | 'live' | 'closed';
  createdAt: number; // unix s
  lost?: boolean;
  /** utilization samples of the current interval, polled each pass */
  samples: { interval: number; util: number; memoryUtil: number }[];
  error?: string;
}

/** The evidence a RunPod attestation carries (base64 JSON). */
interface PodEvidence {
  pod_id: string;
  gpu_id: string;
  gpus: number;
}

/** Panel check, run by every seat with its own RunPod access: the pod is running, Secure Cloud, right GPUs. */
export async function verifyRunpodPod(r: AttestationReport, ctx: EvidenceContext, client: RunpodClient): Promise<EvidenceResult> {
  let ev: PodEvidence;
  try {
    ev = JSON.parse(Buffer.from(r.evidence ?? '', 'base64').toString('utf8'));
  } catch {
    return { ok: false, reason: 'RunPod evidence is not base64 JSON' };
  }
  if (typeof ev?.pod_id !== 'string' || !ev.pod_id) return { ok: false, reason: 'RunPod evidence has no pod id' };
  const want = Object.values(RUNPOD_GPU);
  if (!want.includes(ev.gpu_id)) return { ok: false, reason: `GPU type ${ev.gpu_id} is not H100/H200 SXM` };
  let pod: RunpodPod | null;
  try {
    pod = await client.getPod(ev.pod_id);
  } catch (e) {
    return { ok: false, reason: `RunPod unreachable: ${(e as Error).message}` };
  }
  if (!pod) return { ok: false, reason: `RunPod pod ${ev.pod_id} not found` };
  if (pod.status !== 'RUNNING') return { ok: false, reason: `RunPod pod ${ev.pod_id} is ${pod.status}` };
  if (pod.cloud !== 'SECURE') return { ok: false, reason: `RunPod pod ${ev.pod_id} is not on Secure Cloud` };
  if (pod.gpu?.id !== ev.gpu_id || pod.gpu?.count !== ctx.node.gpus) return { ok: false, reason: `RunPod pod has ${pod.gpu?.count ?? 0} x ${pod.gpu?.id ?? 'none'}, node needs ${ctx.node.gpus} x ${ev.gpu_id}` };
  return { ok: true };
}

export class RunpodAdapter {
  m: Market;
  client: RunpodClient;
  cfg: RunpodConfig;
  signer: Signer;
  caller!: Caller;
  lastInventoryAt = 0;
  constructor(m: Market, client: RunpodClient, cfg: RunpodConfig) {
    this.m = m;
    this.client = client;
    this.cfg = cfg;
    this.signer = signerFromKey(cfg.agentKey || undefined, { allowEphemeral: cfg.mode !== 'http' });
  }
  log(s: string) {
    this.m.log(`[runpod] ${s}`);
  }

  async init(bondAgreementId: string | null) {
    const wallet = this.cfg.payoutAddress.toLowerCase();
    if (!isAddress(wallet)) throw new Error('RUNPOD_PAYOUT_ADDRESS must be a 0x address');
    if (sameAddr(wallet, this.m.d.cfg.treasuryAddress) || sameAddr(wallet, this.m.d.executor.address)) throw new Error('RUNPOD_PAYOUT_ADDRESS must differ from the treasury and executor');
    if (sameAddr(wallet, this.m.d.cfg.akash.payoutAddress) && this.m.d.cfg.akash.mode !== 'off') throw new Error('RUNPOD_PAYOUT_ADDRESS must differ from AKASH_PAYOUT_ADDRESS');
    const existing = this.m.d.store.get<Provider>('providers', RUNPOD_PROVIDER_ID);
    const fields = { wallet, payoutWallet: wallet, agentKey: this.signer.address, source: 'runpod' as const, trustClass: 'aggregated' as const, region: 'runpod' };
    if (existing) this.m.d.store.update<Provider>('providers', RUNPOD_PROVIDER_ID, (p) => void Object.assign(p, fields));
    else this.m.d.store.create<Provider>('providers', { id: RUNPOD_PROVIDER_ID, ...fields, listed: false, nodes: [], score: { verifiedIntervals: 0, failedIntervals: 0, failovers: 0, slashes: 0 }, createdAt: this.m.now });
    this.caller = { key: this.m.issueKeyUnsafe(wallet, 'provider').key };
    if (bondAgreementId && existing?.bond?.agreementId !== bondAgreementId) await this.m.attachBond(RUNPOD_PROVIDER_ID, bondAgreementId);
    registerEvidenceVerifier({ platforms: ['runpod_pod'], verify: (r, ctx) => verifyRunpodPod(r, ctx, this.client) });
    await this.refreshInventory(true);
  }

  async tick() {
    try {
      await this.refreshInventory(false);
    } catch (e) {
      this.log(`inventory refresh failed: ${(e as Error).message}`);
    }
    for (const j of this.m.d.store.list<Job>('jobs', (x) => x.providerId === RUNPOD_PROVIDER_ID || (!!x.runpod && x.runpod.phase !== 'closed'))) {
      try {
        await this.tickJob(j.id);
      } catch (e) {
        this.log(`job ${j.id}: ${(e as Error).message}`);
      }
    }
  }

  // ---------------------------------------------------------------- inventory (Secure Cloud catalog)
  async refreshInventory(force: boolean) {
    const now = this.m.now;
    if (force || now - this.lastInventoryAt > this.cfg.inventoryRefreshSeconds * 1000) {
      const types = await this.client.gpuTypes();
      const nodes: ProviderNode[] = [];
      for (const sku of LOCKED.skus as readonly Sku[]) {
        const t = types.find((g) => g.id === RUNPOD_GPU[sku]);
        const price = t?.price?.secure;
        if (!t || t.secure === false || t.availability === 'NONE' || !(typeof price === 'number' && price > 0)) continue;
        // RunPod's Secure Cloud on-demand price plus a buffer (below 5%) for rounding and price moves
        const net = fromRaw(toRaw(((price * (10_000 + this.cfg.priceBufferBps)) / 10_000).toFixed(6)));
        for (const gpus of SHAPES) {
          if (gpus > (t.maxCount ?? 8)) continue;
          for (let i = 0; i < this.cfg.maxNodesPerShape; i++) {
            const nodeId = `runpod-${sku.toLowerCase()}-x${gpus}-${i}`;
            nodes.push({ nodeId, sku, gpus, gpuUuids: Array.from({ length: gpus }, (_, j) => `${nodeId}-gpu${j}`), priceNetPerGpuHour: net, available: true, measurement: `runpod:${t.id}` });
          }
        }
      }
      this.lastInventoryAt = now;
      this.m.updateProviderDoc(RUNPOD_PROVIDER_ID, (p) => {
        const busy = p.nodes.filter((n) => n.busyJobId);
        const fresh = nodes.filter((n) => !busy.some((b) => b.nodeId === n.nodeId));
        p.nodes = [...busy, ...fresh.map((n) => {
          const old = p.nodes.find((o) => o.nodeId === n.nodeId);
          return { ...n, ...(old?.reservedUntil ? { reservedUntil: old.reservedUntil, ...(old.reservedFor ? { reservedFor: old.reservedFor } : {}) } : {}) };
        })];
      });
    }
    // the RunPod catalog being reachable is this provider's heartbeat (per-job liveness is the pod)
    if (now - this.lastInventoryAt < 5 * 60_000) this.m.updateProviderDoc(RUNPOD_PROVIDER_ID, (p) => (p.lastHeartbeatAt = now));
    await this.m.refreshListing(this.m.d.store.get<Provider>('providers', RUNPOD_PROVIDER_ID)!);
  }

  // ---------------------------------------------------------------- per job
  async tickJob(id: string) {
    let attest: { report: AttestationReport; signature: string } | null = null;
    let meter: { meter: Meter; signature: string } | null = null;
    let abort: string | null = null;
    await this.m.locked(`job:${id}`, async () => {
      const job = this.m.getJobDoc(id);
      const onRunpod = job.providerId === RUNPOD_PROVIDER_ID;
      const st = job.runpod;
      const moved = (s: RunpodJobState) => s.nodeId !== job.nodeId || s.nonce !== job.attestationNonce;
      // the job left this pod (stop, failover, end): terminate what we started
      if (st && st.phase !== 'closed' && (!onRunpod || moved(st) || !LIVE.has(job.state))) await this.terminate(job, `job ${job.state}`);
      if (!onRunpod || !LIVE.has(job.state)) return this.m.d.store.put('jobs', job);
      const nowS = this.m.nowS;
      const node = this.m.d.store.get<Provider>('providers', RUNPOD_PROVIDER_ID)!.nodes.find((n) => n.nodeId === job.nodeId)!;

      if (job.state === 'provisioning' && (!job.runpod || moved(job.runpod) || job.runpod.phase === 'closed')) {
        const gpuTypeId = RUNPOD_GPU[job.sku];
        const pod = await this.client.createPod({
          name: `attesta-${job.id}`.slice(0, 64),
          image: job.workload.image || this.cfg.defaultImage,
          gpu: { id: gpuTypeId, count: job.gpus },
          cloud: 'SECURE',
          disk: this.cfg.diskGb,
          ports: (job.workload.ports ?? []).map((p) => `${p}/http`),
          env: { ATTESTA_JOB_ID: job.id },
        });
        job.runpod = { nodeId: job.nodeId, nonce: job.attestationNonce, podId: pod.id, gpuTypeId, phase: 'starting', createdAt: nowS, samples: [] };
        this.log(`job ${job.id}: pod ${pod.id} created (${job.gpus} x ${gpuTypeId}, Secure Cloud)`);
        return this.m.d.store.put('jobs', job);
      }
      const s = job.runpod;
      if (!s) return;
      const pod = await this.client.getPod(s.podId);

      if (s.phase === 'starting') {
        if (!pod || DEAD.has(pod.status)) abort = `RunPod pod ${s.podId} ${pod ? pod.status.toLowerCase() : 'vanished'} before the workload started`;
        else if (pod.status === 'RUNNING' && pod.runtime) {
          if (pod.cloud !== 'SECURE' || pod.gpu?.id !== s.gpuTypeId || pod.gpu?.count !== job.gpus) abort = `RunPod pod ${s.podId} does not match the order`;
          else {
            const report: AttestationReport = {
              node_id: node.nodeId,
              platform: 'runpod_pod',
              gpu_uuids: node.gpuUuids,
              measurement: node.measurement,
              nonce: job.attestationNonce,
              evidence: Buffer.from(JSON.stringify({ pod_id: s.podId, gpu_id: s.gpuTypeId, gpus: job.gpus } satisfies PodEvidence)).toString('base64'),
              issued_at: nowS,
            };
            attest = { report, signature: await this.signer.sign('attestation_v1', report) };
            s.phase = 'attesting';
            job.lastLiveAt = this.m.now;
            job.access = { kind: 'runpod', pod_id: s.podId, ports: (pod.runtime.ports ?? []).map((p) => ({ private: p.private, public: p.public, ip: p.ip, type: p.type })) };
          }
        } else if (nowS - s.createdAt > this.cfg.provisionTimeoutSeconds) abort = `RunPod pod ${s.podId} did not start within ${this.cfg.provisionTimeoutSeconds} s`;
        return this.m.d.store.put('jobs', job);
      }

      // live: a RUNNING pod is the heartbeat; utilization polled each pass feeds the interval's meter
      const running = !!pod && pod.status === 'RUNNING';
      if (running) job.lastLiveAt = this.m.now;
      else if (!s.lost) {
        s.lost = true;
        this.log(`job ${job.id}: pod ${s.podId} is ${pod?.status ?? 'gone'}`);
      }
      if (s.phase === 'attesting' && job.state === 'streaming') s.phase = 'live';
      const iv = job.intervals.at(-1);
      if (iv && running && pod?.runtime?.gpus?.length) {
        const g = pod.runtime.gpus;
        const avg = (f: (x: { util?: number; memoryUtil?: number }) => number | undefined) => g.reduce((a, x) => a + (f(x) ?? 0), 0) / g.length;
        s.samples = [...s.samples.filter((x) => x.interval === iv.index), { interval: iv.index, util: avg((x) => x.util), memoryUtil: avg((x) => x.memoryUtil) }].slice(-500);
      }
      if (iv && iv.state === 'streaming' && iv.start !== undefined && iv.end !== undefined && nowS >= iv.end && !iv.meter && job.attestation?.verified) {
        const mine = s.samples.filter((x) => x.interval === iv.index);
        const mean = (f: (x: { util: number; memoryUtil: number }) => number) => (mine.length ? mine.reduce((a, x) => a + f(x), 0) / mine.length : 0);
        const body: Meter = {
          job_id: job.id,
          interval_index: iv.index,
          interval_start: iv.start,
          interval_end: iv.end,
          gpu_uuids: node.gpuUuids,
          gpu_model: `${s.gpuTypeId} (RunPod pod ${s.podId})`,
          utilization_sm_avg: Math.round(mean((x) => x.util) * 100) / 100,
          hbm_used_avg: Math.round(mean((x) => x.memoryUtil) * 100) / 100, // RunPod reports GPU memory use in percent
          power_avg_w: 0, // not exposed by RunPod
          ecc_uncorrected: 0, // not exposed by RunPod
          health: running && !s.lost && mine.length > 0 ? 'pass' : 'fail',
          attestation_quote_hash: job.attestation.hash,
          nonce: `${s.podId}:${iv.index}:${nowS}`,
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
        this.log(`job ${id}: attestation call failed: ${(e as Error).message}`);
        await this.m.locked(`job:${id}`, async () => {
          const job = this.m.getJobDoc(id);
          if (job.state === 'provisioning' && job.runpod?.phase === 'attesting') {
            job.runpod.phase = 'starting';
            this.m.d.store.put('jobs', job);
          }
        });
      }
    }
    if (meter) await this.m.pushMeter(this.caller, id, meter as { meter: Meter; signature: string });
  }

  private async terminate(job: Job, why: string) {
    const s = job.runpod!;
    try {
      await this.client.deletePod(s.podId);
      s.phase = 'closed';
      this.log(`job ${job.id}: terminated pod ${s.podId} (${why})`);
    } catch (e) {
      s.error = `terminate failed: ${(e as Error).message}`;
      this.log(`job ${job.id}: ${s.error}`);
    }
  }
}
