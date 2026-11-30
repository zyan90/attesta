// Akash Console API client (https://console-api.akash.network, Managed Wallet API).
// Shapes follow the live OpenAPI at /v1/doc and the official docs, fetched 2026-11-30:
//   POST /v1/deployments {data:{sdl}} -> {data:{dseq,...}}         (x-api-key)
//   GET  /v1/bids?dseq=  -> {data:[{bid:{id,state,price},...}]}      (x-api-key)
//   POST /v1/leases {leases:[{dseq,gseq,oseq,provider}]}            (x-api-key)
//   GET  /v1/deployments/{dseq} -> {data:{deployment,leases,...}}   (x-api-key)
//   DELETE /v1/deployments/{dseq}                                     (x-api-key)
//   GET  /v1/providers, /v1/gpu-prices, /v1/blocks                    (public, not enveloped)
// Attesta funds deployments from its own Console credits (USD). Buyers never touch AKT/ACT.
import { AppError } from '../../lib/util.ts';

export interface AkashGpuModel {
  vendor: string;
  model: string;
  ram: string;
  interface: string;
}
export interface AkashProvider {
  owner: string;
  hostUri?: string;
  isOnline: boolean;
  isAudited: boolean;
  uptime7d: number;
  ipRegion?: string | null;
  ipCountryCode?: string | null;
  gpuModels: AkashGpuModel[];
  stats: { gpu: { available: number; total: number } };
  attributes?: { key: string; value: string; auditedBy: string[] }[];
}
export interface AkashGpuPrice {
  vendor: string;
  model: string;
  ram: string;
  interface: string;
  availability: { total: number; available: number };
  price: { currency: string; min: number; max: number; avg: number; weightedAverage: number; med: number };
}
export interface AkashBidId {
  owner: string;
  dseq: string;
  gseq: number;
  oseq: number;
  provider: string;
  bseq: number;
}
export interface AkashBid {
  bid: { id: AkashBidId; state: string; price: { denom: string; amount: string } };
}
export interface AkashLease {
  id: AkashBidId;
  state: string;
  price: { denom: string; amount: string };
  closed_on?: string;
  reason?: string;
  detectedGpus?: { services: { service: string; gpus: { vendor: string | null; model: string | null; displayName: string; memoryMb?: number; interface?: string | null; count: number }[] }[]; driverVersion?: string | null; detectedAt?: string };
  status?: { forwarded_ports?: Record<string, unknown>; ips?: Record<string, unknown>; services?: Record<string, { uris?: string[]; ready_replicas?: number; available_replicas?: number; total?: number }> } | null;
}
export interface AkashDeployment {
  deployment: { id: { owner: string; dseq: string }; state: string };
  leases: AkashLease[];
}

export interface AkashClient {
  providers(): Promise<AkashProvider[]>;
  gpuPrices(): Promise<AkashGpuPrice[]>;
  /** Average blocks per hour over recent blocks (prices on chain are per block). */
  blocksPerHour(): Promise<number>;
  createDeployment(sdl: string): Promise<{ dseq: string }>;
  bids(dseq: string): Promise<AkashBid[]>;
  /** Throws AkashError with code provider_unreachable / manifest_not_delivered on 502. */
  createLease(id: { dseq: string; gseq: number; oseq: number; provider: string }): Promise<AkashDeployment>;
  deployment(dseq: string): Promise<AkashDeployment>;
  closeDeployment(dseq: string): Promise<void>;
}

export class AkashError extends AppError {
  constructor(status: number, code: string, message: string) {
    super(502, code, message, { akash_status: status });
  }
}

export class HttpAkash implements AkashClient {
  base: string;
  apiKey: string;
  cache = new Map<string, { at: number; v: unknown }>();
  constructor(base: string, apiKey: string) {
    this.base = base.replace(/\/$/, '');
    this.apiKey = apiKey;
  }
  async call<T>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'attesta/0.1' };
    if (auth) {
      if (!this.apiKey) throw new AkashError(0, 'akash_not_configured', 'AKASH_API_KEY is not set');
      headers['x-api-key'] = this.apiKey;
    }
    const res = await fetch(this.base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
    const text = await res.text();
    let json: any = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      /* non-JSON */
    }
    if (!res.ok) {
      const code = json?.code ?? json?.error?.code ?? json?.data?.code ?? `akash_http_${res.status}`;
      throw new AkashError(res.status, String(code), `Akash ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    }
    return json as T;
  }
  private async cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const c = this.cache.get(key);
    if (c && Date.now() - c.at < ttlMs) return c.v as T;
    const v = await fn();
    this.cache.set(key, { at: Date.now(), v });
    return v;
  }
  providers() {
    return this.cached('providers', 60_000, () => this.call<AkashProvider[]>('GET', '/v1/providers', undefined, false));
  }
  gpuPrices() {
    return this.cached('gpu-prices', 60_000, async () => (await this.call<{ models: AkashGpuPrice[] }>('GET', '/v1/gpu-prices', undefined, false)).models);
  }
  blocksPerHour() {
    return this.cached('bph', 600_000, async () => {
      const blocks = await this.call<{ height: number; datetime: string }[]>('GET', '/v1/blocks?limit=50', undefined, false);
      if (blocks.length < 2) throw new AkashError(0, 'akash_blocks', 'not enough blocks to measure block time');
      const ts = blocks.map((b) => Date.parse(b.datetime)).sort((a, b) => a - b);
      const spanS = (ts.at(-1)! - ts[0]!) / 1000;
      if (!(spanS > 0)) throw new AkashError(0, 'akash_blocks', 'bad block timestamps');
      return ((ts.length - 1) / spanS) * 3600;
    });
  }
  async createDeployment(sdl: string) {
    const r = await this.call<{ data: { dseq: string } }>('POST', '/v1/deployments', { data: { sdl } });
    return { dseq: String(r.data.dseq) };
  }
  async bids(dseq: string) {
    return (await this.call<{ data: AkashBid[] }>('GET', `/v1/bids?dseq=${encodeURIComponent(dseq)}`)).data ?? [];
  }
  async createLease(id: { dseq: string; gseq: number; oseq: number; provider: string }) {
    return (await this.call<{ data: AkashDeployment }>('POST', '/v1/leases', { leases: [id] })).data;
  }
  async deployment(dseq: string) {
    return (await this.call<{ data: AkashDeployment }>('GET', `/v1/deployments/${encodeURIComponent(dseq)}`)).data;
  }
  async closeDeployment(dseq: string) {
    await this.call('DELETE', `/v1/deployments/${encodeURIComponent(dseq)}`);
  }
}
