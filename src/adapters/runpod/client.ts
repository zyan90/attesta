// RunPod REST API v2 client (https://api.runpod.io/v2; v1 and GraphQL are deprecated). Fields follow
// RunPod's own reference, read 2026-12-03 UTC:
//   POST   /v2/pods            create (name, image, gpu {id, count}, cloud SECURE|COMMUNITY, disk, ports, env)
//   GET    /v2/pods/{id}       status PROVISIONING|STARTING|RUNNING|EXITED|ERROR|TERMINATED, gpu, cloud, cost,
//                              runtime { uptime, gpus [{ util, memoryUtil }], ports [...] } (null unless RUNNING)
//   DELETE /v2/pods/{id}       terminate (204, irreversible)
//   GET    /v2/catalog/gpus    { gpus: [{ id, memory, secure, price { secure }, maxCount, availability? }] }
// Auth: Authorization: Bearer <RunPod API key> (scopes pods:read, pods:write, catalog:read).

export type PodStatus = 'PROVISIONING' | 'STARTING' | 'RUNNING' | 'EXITED' | 'ERROR' | 'TERMINATED';

export interface RunpodGpuType {
  id: string;
  name?: string;
  memory?: number;
  secure?: boolean;
  maxCount?: number;
  price?: { secure?: number; community?: number };
  availability?: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH';
}

export interface RunpodPod {
  id: string;
  name?: string;
  status: PodStatus;
  cloud?: 'SECURE' | 'COMMUNITY';
  gpu?: { id: string; count: number; memory?: number } | null;
  cost?: number;
  dataCenterId?: string;
  startedAt?: string | null;
  runtime?: { uptime?: number; gpus?: { util?: number; memoryUtil?: number }[]; ports?: { private: number; public: number; type: string; ip: string }[] } | null;
}

export interface CreatePod {
  name: string;
  image: string;
  gpu: { id: string; count: number };
  cloud: 'SECURE';
  disk: number;
  ports?: string[];
  env?: Record<string, string>;
}

export class RunpodError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface RunpodClient {
  gpuTypes(): Promise<RunpodGpuType[]>;
  createPod(req: CreatePod): Promise<RunpodPod>;
  getPod(id: string): Promise<RunpodPod | null>;
  deletePod(id: string): Promise<void>;
}

export class HttpRunpod implements RunpodClient {
  base: string;
  key: string;
  f: typeof fetch;
  constructor(base: string, key: string, f: typeof fetch = fetch) {
    this.base = base.replace(/\/+$/, '');
    this.key = key;
    this.f = f;
  }
  private async call<T>(method: string, path: string, body?: unknown): Promise<T | null> {
    const res = await this.f(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.key}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 204) return null;
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (res.status === 404 && method === 'GET') return null;
    if (!res.ok) throw new RunpodError(res.status, res.status === 402 ? 'insufficient_balance' : res.status === 429 ? 'rate_limited' : 'runpod_error', `RunPod ${method} ${path}: HTTP ${res.status} ${String(json?.detail ?? json?.message ?? text).slice(0, 200)}`);
    return json as T;
  }
  async gpuTypes() {
    const r = await this.call<{ gpus: RunpodGpuType[] }>('GET', '/v2/catalog/gpus?cloud=SECURE&include=AVAILABILITY&product=POD');
    return r?.gpus ?? [];
  }
  async createPod(req: CreatePod) {
    const p = await this.call<RunpodPod>('POST', '/v2/pods', req);
    if (!p?.id) throw new RunpodError(502, 'runpod_error', 'RunPod create pod returned no id');
    return p;
  }
  getPod(id: string) {
    return this.call<RunpodPod>('GET', `/v2/pods/${encodeURIComponent(id)}`);
  }
  async deletePod(id: string) {
    await this.call('DELETE', `/v2/pods/${encodeURIComponent(id)}`);
  }
}
