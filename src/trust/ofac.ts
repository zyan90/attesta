// Attesta's own sanctions list: every EVM wallet address on the US Treasury OFAC SDN list.
//
// OFAC publishes SDN.CSV for free (no key). Wallets appear in the remarks as
// "Digital Currency Address - <CODE> <address>"; every 0x + 40-hex address there is an EVM address
// (ETH, USDT, USDC, ETC, ...), and the same address format is used on Robinhood Chain.
//
// The list lives in the store (collection sanctions_lists), so every API and worker process reads the
// same copy. The worker refreshes it daily; live boot refuses to start without a fresh copy; and once a
// copy is older than SANCTIONS_LIST_MAX_AGE_HOURS every screening fails closed (blocked), so the list
// can never go stale silently. Matching is exact and case-insensitive: it only catches addresses that
// OFAC has published (the same limit as a yente CryptoWallet match).
import { createHash } from 'node:crypto';
import type { Store } from '../lib/store.ts';
import type { SanctionsSource } from './screening.ts';

export const OFAC_SDN_URL = 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV';
/** A download with fewer EVM addresses than this means the format changed: refuse it (94 on 2026-12-01). */
export const OFAC_MIN_EVM_ADDRESSES = 50;
/** The worker downloads a new copy once the stored one is this old. */
export const OFAC_REFRESH_MS = 24 * 3_600_000;
const COLL = 'sanctions_lists';
const ID = 'ofac_sdn_evm';

export interface OfacList {
  id: typeof ID;
  source: string;
  /** epoch ms (UTC) of the download */
  fetchedAt: number;
  /** sha256 of the downloaded file, for audit */
  sha256: string;
  /** lowercase, unique, sorted */
  addresses: string[];
}

/** Every EVM address OFAC lists as a digital currency address (lowercase, unique, sorted). */
export function parseOfacEvmAddresses(csv: string): string[] {
  const flat = csv.replace(/\r?\n/g, ''); // a field never needs its line breaks to be matched
  const re = /Digital\s*Currency\s*Address\s*-\s*[A-Za-z0-9]+?\s*(0x[0-9a-fA-F]{40})(?![0-9a-fA-F])/g;
  return [...new Set([...flat.matchAll(re)].map((m) => m[1]!.toLowerCase()))].sort();
}

/**
 * Download and parse the SDN list. The OFAC service drops connections now and then, so a network error
 * or a 5xx is retried (3 tries, 2 s apart). Throws on a final failure or a suspiciously small result.
 */
export async function fetchOfacList(opts: { url?: string; fetch?: typeof fetch; now?: () => number; timeoutMs?: number; tries?: number; retryDelayMs?: number } = {}): Promise<OfacList> {
  const url = opts.url ?? OFAC_SDN_URL;
  const f = opts.fetch ?? fetch;
  const tries = opts.tries ?? 3;
  let body: string;
  for (let i = 1; ; i++) {
    try {
      // the OFAC service refuses requests without a User-Agent
      const res = await f(url, { headers: { 'user-agent': 'attesta-sanctions-list/1.0', accept: 'text/csv,*/*' }, redirect: 'follow', signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000) });
      if (res.status !== 200) throw Object.assign(new Error(`OFAC SDN download returned HTTP ${res.status}`), { retry: res.status >= 500 });
      body = await res.text();
      break;
    } catch (e) {
      const retry = (e as { retry?: boolean }).retry ?? true; // network errors and timeouts are retried
      if (!retry || i >= tries) throw e;
      await new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 2_000));
    }
  }
  const addresses = parseOfacEvmAddresses(body);
  if (addresses.length < OFAC_MIN_EVM_ADDRESSES) throw new Error(`OFAC SDN download has ${addresses.length} EVM addresses (expected at least ${OFAC_MIN_EVM_ADDRESSES}): format changed or truncated; keeping the previous list`);
  return { id: ID, source: url, fetchedAt: (opts.now ?? Date.now)(), sha256: createHash('sha256').update(body).digest('hex'), addresses };
}

export const readOfacList = (store: Store) => store.get<OfacList>(COLL, ID);

/** Download a fresh copy and store it. A failed download leaves the stored copy untouched. */
export async function refreshOfacList(store: Store, opts: Parameters<typeof fetchOfacList>[0] = {}): Promise<OfacList> {
  const list = await fetchOfacList(opts);
  store.put(COLL, list);
  store.audit('attesta', 'sanctions.list_refreshed', ID, { source: list.source, sha256: list.sha256, count: list.addresses.length, fetchedAt: list.fetchedAt });
  return list;
}

/** Is the stored copy fresh enough to screen with? */
export function ofacStatus(store: Store, now: number, maxAgeMs: number) {
  const l = readOfacList(store);
  if (!l) return { present: false as const, fresh: false, count: 0, ageMs: Number.POSITIVE_INFINITY };
  const ageMs = now - l.fetchedAt;
  return { present: true as const, fresh: ageMs <= maxAgeMs, count: l.addresses.length, ageMs, sha256: l.sha256, fetchedAt: l.fetchedAt };
}

/**
 * Screens against the stored OFAC list. `required` (live modes): a missing or stale list THROWS, so the
 * caller fails closed (blocked). Not required (local/fake): a missing list simply matches nothing.
 */
export class OfacSource implements SanctionsSource {
  private cache: { at: number; fetchedAt: number; set: Set<string> } | null = null;
  private store: Store;
  private o: { required: boolean; maxAgeMs: number; now?: () => number; cacheMs?: number };
  constructor(store: Store, o: { required: boolean; maxAgeMs: number; now?: () => number; cacheMs?: number }) {
    this.store = store;
    this.o = o;
  }
  async isSanctioned(wallet: string): Promise<boolean> {
    const now = (this.o.now ?? Date.now)();
    if (!this.cache || now - this.cache.at > (this.o.cacheMs ?? 60_000)) {
      const l = readOfacList(this.store);
      this.cache = l ? { at: now, fetchedAt: l.fetchedAt, set: new Set(l.addresses) } : null;
    }
    if (!this.cache) {
      if (this.o.required) throw new Error('OFAC sanctions list missing: screening fails closed');
      return false;
    }
    if (this.o.required && now - this.cache.fetchedAt > this.o.maxAgeMs) throw new Error(`OFAC sanctions list is older than ${Math.round(this.o.maxAgeMs / 3_600_000)} h: screening fails closed`);
    return this.cache.set.has(wallet.toLowerCase());
  }
}

/** Matches if any source matches; an error in any source propagates (callers fail closed). */
export class AnySource implements SanctionsSource {
  private sources: SanctionsSource[];
  constructor(sources: SanctionsSource[]) {
    this.sources = sources;
  }
  async isSanctioned(wallet: string): Promise<boolean> {
    for (const s of this.sources) if (await s.isSanctioned(wallet)) return true;
    return false;
  }
}

/** Download a new copy when the stored one is OFAC_REFRESH_MS old (or missing). Returns the error, or null. */
export async function refreshOfacIfDue(store: Store, o: { url: string; now: () => number; maxAgeMs: number; log?: (m: string) => void; fetch?: typeof fetch }): Promise<string | null> {
  const st = ofacStatus(store, o.now(), o.maxAgeMs);
  if (st.present && st.ageMs < OFAC_REFRESH_MS) return null;
  try {
    const l = await refreshOfacList(store, { url: o.url, now: o.now, ...(o.fetch ? { fetch: o.fetch } : {}) });
    o.log?.(`sanctions: OFAC SDN list refreshed (${l.addresses.length} EVM addresses, sha256 ${l.sha256.slice(0, 12)})`);
    return null;
  } catch (e) {
    o.log?.(`sanctions: OFAC SDN refresh failed: ${(e as Error).message}`);
    return (e as Error).message;
  }
}

/** Live boot gate: refresh if due, then refuse unless a fresh copy is stored. */
export async function requireFreshOfacList(store: Store, o: Parameters<typeof refreshOfacIfDue>[1]): Promise<void> {
  const err = await refreshOfacIfDue(store, o);
  if (!ofacStatus(store, o.now(), o.maxAgeMs).fresh) throw new Error(`the OFAC sanctions list is unavailable (${err ?? 'stale'}): live mode refuses to start without it (SANCTIONS_LIST_URL)`);
}
