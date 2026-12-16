// FLOPX GPU price index (https://flopx.xyz): checks a buyer's price per GPU-hour against the index.
// Read-only and best effort: every failure (timeout, HTTP error, bad shape, unknown GPU, stale index)
// becomes status "unavailable" and nothing here ever throws into the rental path. The result is
// information for the buyer and, if their policy says block, a reason to refuse a spend. It never
// changes a verifier verdict (docs/price-index.md).
import { createPublicClient, http, parseAbi, stringToHex } from 'viem';
import type { Config } from '../config.ts';
import type { Sku, GpuInterface } from '../domain/types.ts';
import { sha256 } from '../lib/util.ts';

export type PriceCheckMode = 'off' | 'flag' | 'block';
export type PriceCheckStatus = 'fair' | 'above_index' | 'unavailable' | 'skipped';

/** One price check as stored with a quote or job and returned by the API and MCP. */
export interface PriceCheck {
  source: 'flopx';
  status: PriceCheckStatus;
  /** FLOPX GPU id the check used (null for an Attesta SKU FLOPX does not index) */
  gpu: string | null;
  /** what the buyer pays per GPU-hour including the Attesta fee, in USDG (taken as USD, 1:1) */
  quoted_price: string;
  index_price: number | null;
  vs_index_pct: number | null;
  tolerance_pct: number;
  /** FLOPX's own ranking of the price among listed offers: information only, never the fair/above decision */
  flopx_verdict: string | null;
  thin: boolean | null;
  flopx_updated_at: string | null;
  checked_at: string;
  /** sha256 of the raw FLOPX response body */
  response_hash: string | null;
  /** FlopxOracle.getPrice on Robinhood Chain, when read */
  onchain_index?: { price: number; updated_at: string } | null;
  mode: PriceCheckMode;
  /** why the check is unavailable or skipped */
  reason?: string;
  usd_per_usdg: 1;
}

/** Attesta SKU -> FLOPX GPU id (confirmed against GET https://flopx.xyz/v1/gpus). The default form factor of each SKU. */
export const FLOPX_GPU: Record<Sku, string> = { H100: 'H100_SXM', H200: 'H200', RTX4090: 'RTX4090' };

/** Form factors FLOPX prices separately: H100 PCIe and NVL, H200 NVL (an H200 is SXM unless NVL). */
const FLOPX_VARIANT: Partial<Record<Sku, Partial<Record<GpuInterface, string>>>> = {
  H100: { sxm: 'H100_SXM', pcie: 'H100_PCIE', nvl: 'H100_NVL' },
  H200: { sxm: 'H200', nvl: 'H200_NVL' },
};

/** The FLOPX GPU id for a SKU in a given form factor (unknown: the SKU's default). */
export function flopxGpu(sku: Sku, iface?: GpuInterface | null): string | null {
  return (iface && FLOPX_VARIANT[sku]?.[iface]) || FLOPX_GPU[sku] || null;
}

/** A form factor from free text: an Akash interface ("SXM5", "PCIe"), a nvidia-smi name ("NVIDIA H100 PCIe", "NVIDIA H100 NVL"). */
export function gpuInterfaceOf(text: unknown): GpuInterface | undefined {
  if (typeof text !== 'string') return undefined;
  const t = text.toLowerCase();
  if (/\bnvl\b/.test(t)) return 'nvl';
  if (/pcie/.test(t)) return 'pcie';
  if (/sxm|hbm3/.test(t)) return 'sxm';
  return undefined;
}

export const FLOPX_ORACLE = '0xc2d1cacea37a0bc7f25e3396f69608f52cab50d5' as const;
const ORACLE_ABI = parseAbi(['function getPrice(bytes32 gpu) view returns (uint64 price, uint32 updatedAt)']);
const CACHE_TTL_MS = 60_000;
/** An index older than this is not used. */
export const STALE_MS = 30 * 60_000;

/** The fields of a /v1/check answer this module relies on, validated. */
export interface FlopxReading {
  gpu: string;
  price: number;
  index: number;
  vsIndexPct: number;
  verdict: string;
  thin: boolean;
  updatedAt: string;
  responseHash: string;
}

export type Fetched = { ok: true; reading: FlopxReading } | { ok: false; reason: string };

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Strict shape check of a /v1/check body. Returns the reason it is unusable, or the reading. */
export function parseCheck(body: string, gpu: string): Fetched {
  let j: any;
  try {
    j = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'flopx answered with something that is not JSON' };
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, reason: 'flopx answer is not an object' };
  if (typeof j.error === 'string') return { ok: false, reason: `flopx: ${j.error}` };
  if (j.gpu !== gpu) return { ok: false, reason: 'flopx answered for another GPU' };
  if (!finite(j.price) || !finite(j.index) || !(j.index > 0) || !finite(j.vsIndexPct)) return { ok: false, reason: 'flopx answer is missing price, index or vsIndexPct' };
  if (typeof j.verdict !== 'string' || typeof j.thin !== 'boolean' || typeof j.updatedAt !== 'string' || Number.isNaN(Date.parse(j.updatedAt))) return { ok: false, reason: 'flopx answer is missing verdict, thin or updatedAt' };
  return { ok: true, reading: { gpu: j.gpu, price: j.price, index: j.index, vsIndexPct: j.vsIndexPct, verdict: j.verdict, thin: j.thin, updatedAt: new Date(j.updatedAt).toISOString(), responseHash: sha256(body) } };
}

/** USDG per GPU-hour as FLOPX takes it: a plain number, rounded to 4 decimals (the cache key). */
export const priceKey = (usdg: string) => Math.round(Number(usdg) * 10_000) / 10_000;

/** The buyer's price per GPU-hour including the Attesta fee: (net + fee per hour, all GPUs) / gpus. */
export function perGpuHour(netPerHourUsdg: string, feePerHourUsdg: string, gpus: number): string {
  const total = Number(netPerHourUsdg) + Number(feePerHourUsdg);
  return (Math.round((total / gpus) * 1e6) / 1e6).toFixed(6).replace(/\.?0+$/, '');
}

export interface PriceIndexDeps {
  now: () => number;
  fetch?: typeof fetch;
  /** reads FlopxOracle.getPrice(bytes32 gpu); null disables the cross-check */
  oracle?: ((gpu: string) => Promise<{ price: number; updatedAt: number }>) | null;
  log?: (msg: string) => void;
}

/** FLOPX client: /v1/check with a hard timeout, strict validation and a 60 s cache per GPU and price. */
export class FlopxIndex {
  private cache = new Map<string, { at: number; value: Fetched; oracle: PriceCheck['onchain_index'] }>();
  private cfg: Config['flopx'];
  private deps: PriceIndexDeps;
  constructor(cfg: Config['flopx'], deps: PriceIndexDeps) {
    this.cfg = cfg;
    this.deps = deps;
  }

  get enabled() {
    return this.cfg.mode === 'on';
  }

  /** One FLOPX reading for this GPU and price (cached 60 s), plus the onchain index when read. Never throws. */
  async read(gpu: string, price: number): Promise<{ fetched: Fetched; oracle: PriceCheck['onchain_index'] }> {
    const key = `${gpu}|${price.toFixed(4)}`;
    const now = this.deps.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < CACHE_TTL_MS) return { fetched: hit.value, oracle: hit.oracle };
    const [fetched, oracle] = await Promise.all([this.fetchCheck(gpu, price), this.readOracle(gpu)]);
    // only good answers are cached: a failure is retried on the next call
    if (fetched.ok) {
      this.cache.set(key, { at: now, value: fetched, oracle });
      if (this.cache.size > 2_000) for (const [k, v] of this.cache) if (now - v.at >= CACHE_TTL_MS) this.cache.delete(k);
    }
    return { fetched, oracle };
  }

  private async fetchCheck(gpu: string, price: number): Promise<Fetched> {
    const url = `${this.cfg.baseUrl}/v1/check?gpu=${encodeURIComponent(gpu)}&price=${price}`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.cfg.timeoutMs);
    try {
      const res = await (this.deps.fetch ?? fetch)(url, { signal: ctl.signal, headers: { accept: 'application/json', ...(this.cfg.apiKey ? { 'x-api-key': this.cfg.apiKey } : {}) } });
      const body = await res.text();
      if (!res.ok) {
        const parsed = parseCheck(body, gpu);
        return this.fail(`flopx answered ${res.status}${!parsed.ok && parsed.reason.startsWith('flopx: ') ? ` (${parsed.reason.slice(7)})` : ''}`);
      }
      const parsed = parseCheck(body, gpu);
      return parsed.ok ? parsed : this.fail(parsed.reason);
    } catch (e) {
      return this.fail(ctl.signal.aborted ? `flopx did not answer within ${this.cfg.timeoutMs} ms` : `flopx request failed: ${(e as Error).message || 'network error'}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readOracle(gpu: string): Promise<PriceCheck['onchain_index']> {
    if (!this.deps.oracle) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const r = await Promise.race([this.deps.oracle(gpu), new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error('timeout')), this.cfg.timeoutMs)))]);
      return { price: r.price, updated_at: new Date(r.updatedAt * 1000).toISOString() };
    } catch (e) {
      this.deps.log?.(`flopx oracle read for ${gpu} failed: ${(e as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private fail(reason: string): Fetched {
    this.deps.log?.(`flopx price check unavailable: ${reason}`);
    return { ok: false, reason };
  }
}

/** FlopxOracle.getPrice over an RPC, read-only. */
export function viemOracle(rpcUrl: string) {
  const client = createPublicClient({ transport: http(rpcUrl) });
  return async (gpu: string) => {
    const [price, updatedAt] = await client.readContract({ address: FLOPX_ORACLE, abi: ORACLE_ABI, functionName: 'getPrice', args: [stringToHex(gpu, { size: 32 })] });
    return { price: Number(price) / 1e6, updatedAt: Number(updatedAt) };
  };
}

/**
 * Turns a reading into a result. above_index iff vs_index_pct > tolerance_pct (FLOPX's own verdict ranks
 * the price among listed offers and is kept only as information). A stale index is unavailable.
 */
export function judge(o: { fetched: Fetched | null; oracle?: PriceCheck['onchain_index']; gpu: string | null; quoted: string; tolerancePct: number; mode: PriceCheckMode; now: number; skippedReason?: string }): PriceCheck {
  const base = { source: 'flopx' as const, gpu: o.gpu, quoted_price: o.quoted, tolerance_pct: o.tolerancePct, checked_at: new Date(o.now).toISOString(), mode: o.mode, usd_per_usdg: 1 as const };
  const empty = { index_price: null, vs_index_pct: null, flopx_verdict: null, thin: null, flopx_updated_at: null, response_hash: null };
  if (o.skippedReason !== undefined) return { ...base, ...empty, status: 'skipped', reason: o.skippedReason };
  const f = o.fetched;
  if (!f || !f.ok) return { ...base, ...empty, status: 'unavailable', reason: f && !f.ok ? f.reason : 'no FLOPX index for this GPU', ...(o.oracle !== undefined ? { onchain_index: o.oracle } : {}) };
  const r = f.reading;
  const found = { index_price: r.index, flopx_verdict: r.verdict, thin: r.thin, flopx_updated_at: r.updatedAt, response_hash: r.responseHash, ...(o.oracle !== undefined ? { onchain_index: o.oracle } : {}) };
  if (o.now - Date.parse(r.updatedAt) > STALE_MS) return { ...base, ...found, vs_index_pct: null, status: 'unavailable', reason: `the FLOPX index is older than ${STALE_MS / 60_000} minutes` };
  return { ...base, ...found, vs_index_pct: r.vsIndexPct, status: r.vsIndexPct > o.tolerancePct ? 'above_index' : 'fair' };
}

/**
 * The same reading for another price of the same GPU (offer lists read the index once per GPU). FLOPX's
 * ranking verdict belongs to the price it was asked about, so it is dropped for a different price.
 */
export function rebase(c: PriceCheck, price: string): PriceCheck {
  if (c.quoted_price === price) return c;
  if ((c.status !== 'fair' && c.status !== 'above_index') || c.index_price === null) return { ...c, quoted_price: price };
  const vs = Math.round((Number(price) / c.index_price - 1) * 10_000) / 100;
  return { ...c, quoted_price: price, vs_index_pct: vs, status: vs > c.tolerance_pct ? 'above_index' : 'fair', flopx_verdict: null };
}

/** A short sentence for errors and denials. */
export function describe(c: PriceCheck): string {
  if (c.status === 'above_index') return `${c.quoted_price} USDG per GPU-hour is ${c.vs_index_pct}% above the FLOPX index (${c.index_price}), over the ${c.tolerance_pct}% tolerance`;
  if (c.status === 'unavailable') return `the FLOPX price check is unavailable (${c.reason ?? 'no reading'}) and the policy blocks without one`;
  return `price check ${c.status}`;
}
