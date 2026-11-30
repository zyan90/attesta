// In-memory Akash Console for tests and local runs. Same shapes as HttpAkash; bids arrive
// after `bidDelayS`, leases report detected GPUs, and tests can kill a lease or fake a GPU.
import type { Clock } from '../../lib/util.ts';
import { AkashError, type AkashBid, type AkashClient, type AkashDeployment, type AkashGpuPrice, type AkashLease, type AkashProvider } from './client.ts';

interface FakeDep {
  dseq: string;
  sdl: string;
  createdAt: number;
  state: 'active' | 'closed';
  lease?: AkashLease;
  gpus: number;
  model: string;
  maxUact: number;
}

export class FakeAkash implements AkashClient {
  clock: Clock;
  seq = 1000;
  deps = new Map<string, FakeDep>();
  bidDelayS = 30;
  /** provider owner -> bid price (uact/block). Missing = provider doesn't bid. */
  bidPrices: Record<string, number> = {};
  unreachable = new Set<string>();
  detectedOverride: string | null = null;
  calls: string[] = [];
  provs: AkashProvider[];
  prices: AkashGpuPrice[];
  constructor(clock: Clock) {
    this.clock = clock;
    const p = (owner: string, audited: boolean, online: boolean, available: number, model = 'h100', ram = '80Gi', uptime7d = 0.999): AkashProvider => ({
      owner,
      isOnline: online,
      isAudited: audited,
      uptime7d,
      ipRegion: 'us-west',
      ipCountryCode: 'US',
      gpuModels: [{ vendor: 'nvidia', model, ram, interface: 'SXM5' }],
      stats: { gpu: { available, total: 32 } },
      attributes: audited ? [{ key: 'host', value: 'akash', auditedBy: ['akash1365yvmc4s7awdyj3n2sav7xfx76adc6dnmlx63'] }] : [],
    });
    this.provs = [
      p('akash1auditedcheap', true, true, 8),
      p('akash1auditedpricey', true, true, 24),
      p('akash1unaudited', false, true, 16),
      p('akash1offline', true, false, 8),
    ];
    // uact per block at 600 blocks/h: 4300 -> $2.58/h, 4900 -> $2.94/h (at 1 ACT = $1)
    this.bidPrices = { akash1auditedcheap: 4300, akash1auditedpricey: 4900, akash1unaudited: 3000 };
    this.prices = [{ vendor: 'nvidia', model: 'h100', ram: '80Gi', interface: 'SXM5', availability: { total: 64, available: 28 }, price: { currency: 'USD', min: 2.55, max: 3.16, avg: 2.76, weightedAverage: 2.78, med: 2.56 } }];
  }
  nowS() {
    return Math.floor(this.clock.now() / 1000);
  }
  async providers() {
    return this.provs;
  }
  async gpuPrices() {
    return this.prices;
  }
  async blocksPerHour() {
    return 600; // 6 s blocks
  }
  async createDeployment(sdl: string) {
    this.calls.push('createDeployment');
    const dseq = String(++this.seq);
    const gpus = Number(/gpu:\n\s+units: (\d+)/.exec(sdl)?.[1] ?? 1);
    const model = /- model: (\w+)/.exec(sdl)?.[1] ?? 'h100';
    const maxUact = Number(/denom: uact\n\s+amount: (\d+)/.exec(sdl)?.[1] ?? 0);
    this.deps.set(dseq, { dseq, sdl, createdAt: this.nowS(), state: 'active', gpus, model, maxUact });
    return { dseq };
  }
  async bids(dseq: string): Promise<AkashBid[]> {
    const d = this.deps.get(dseq);
    if (!d || d.state !== 'active' || d.lease || this.nowS() - d.createdAt < this.bidDelayS) return [];
    const audited = /signedBy:/.test(d.sdl);
    return this.provs
      .filter((p) => this.bidPrices[p.owner] !== undefined && p.isOnline && (!audited || p.isAudited) && p.gpuModels.some((g) => g.model === d.model) && p.stats.gpu.available >= d.gpus)
      .filter((p) => this.bidPrices[p.owner]! <= d.maxUact)
      .map((p, i) => ({ bid: { id: { owner: 'akash1attesta', dseq, gseq: 1, oseq: 1, provider: p.owner, bseq: i + 1 }, state: 'open', price: { denom: 'uact', amount: `${this.bidPrices[p.owner]}.000000000000000000` } } }));
  }
  async createLease(id: { dseq: string; gseq: number; oseq: number; provider: string }): Promise<AkashDeployment> {
    this.calls.push(`createLease:${id.provider}`);
    const d = this.deps.get(id.dseq);
    if (!d || d.state !== 'active') throw new AkashError(404, 'not_found', 'deployment not found');
    if (this.unreachable.has(id.provider)) throw new AkashError(502, 'provider_unreachable', 'provider unreachable');
    const model = this.detectedOverride ?? d.model;
    d.lease = {
      id: { owner: 'akash1attesta', dseq: id.dseq, gseq: id.gseq, oseq: id.oseq, provider: id.provider, bseq: 1 },
      state: 'active',
      price: { denom: 'uact', amount: String(this.bidPrices[id.provider] ?? 0) },
      closed_on: '',
      detectedGpus: { services: [{ service: 'job', gpus: [{ vendor: 'nvidia', model, displayName: model.toUpperCase(), memoryMb: 81559, interface: 'sxm', count: d.gpus }] }], driverVersion: '570.86', detectedAt: new Date(this.clock.now()).toISOString() },
      status: { services: { job: { uris: [`${id.dseq}.ingress.example.akash`], ready_replicas: 1, available_replicas: 1, total: 1 } }, forwarded_ports: {}, ips: {} },
    };
    return this.deployment(id.dseq);
  }
  async deployment(dseq: string): Promise<AkashDeployment> {
    const d = this.deps.get(dseq);
    if (!d) throw new AkashError(404, 'not_found', 'deployment not found');
    return { deployment: { id: { owner: 'akash1attesta', dseq }, state: d.state }, leases: d.lease ? [d.lease] : [] };
  }
  async closeDeployment(dseq: string) {
    this.calls.push(`close:${dseq}`);
    const d = this.deps.get(dseq);
    if (!d) return;
    d.state = 'closed';
    if (d.lease) {
      d.lease.state = 'closed';
      d.lease.closed_on = String(this.nowS());
    }
  }
  /** Test helper: the provider drops the lease. */
  killLease(dseq: string) {
    const d = this.deps.get(dseq)!;
    d.lease!.state = 'closed';
    d.lease!.closed_on = String(this.nowS());
    d.lease!.reason = 'provider closed lease';
  }
  openDeployments() {
    return [...this.deps.values()].filter((d) => d.state === 'active');
  }
}
