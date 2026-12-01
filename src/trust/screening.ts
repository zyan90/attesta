// Wallet sanctions screening and IP geo-blocking (no KYB). Both fail closed: a screener error or
// timeout counts as a hit, and in live (http) modes a request without a trusted country is blocked.
import type { IncomingMessage } from 'node:http';
import { isCloudflareIp } from './cloudflare-ips.ts';

export interface SanctionsSource {
  isSanctioned(wallet: string): Promise<boolean>;
}

export class DenylistSource implements SanctionsSource {
  set: Set<string>;
  constructor(list: string[]) {
    this.set = new Set(list.map((a) => a.toLowerCase()));
  }
  async isSanctioned(wallet: string) {
    return this.set.has(wallet.toLowerCase());
  }
}

/**
 * The hard lists are checked first (SANCTIONS_DENYLIST and the OFAC SDN wallet list, src/trust/ofac.ts):
 * they block even when yente is down or not configured; then the optional remote source (yente). Remote answers are cached briefly per wallet; errors are never cached.
 */
export class LayeredSource implements SanctionsSource {
  private cache = new Map<string, { hit: boolean; at: number }>();
  private deny: SanctionsSource;
  private remote: SanctionsSource | null;
  private now: () => number;
  private ttlMs: number;
  /** called after every remote call with its latency and whether it answered */
  onRemoteCall?: (ms: number, ok: boolean) => void;
  constructor(deny: SanctionsSource, remote: SanctionsSource | null, now: () => number = Date.now, ttlMs = 10 * 60_000) {
    this.deny = deny;
    this.remote = remote;
    this.now = now;
    this.ttlMs = ttlMs;
  }
  async isSanctioned(wallet: string) {
    if (await this.deny.isSanctioned(wallet)) return true;
    if (!this.remote) return false;
    const k = wallet.toLowerCase();
    const c = this.cache.get(k);
    if (c && this.now() - c.at < this.ttlMs) return c.hit;
    const t0 = performance.now();
    let hit: boolean;
    try {
      hit = await this.remote.isSanctioned(wallet);
    } catch (e) {
      this.onRemoteCall?.(performance.now() - t0, false);
      throw e;
    }
    this.onRemoteCall?.(performance.now() - t0, true);
    this.cache.set(k, { hit, at: this.now() });
    return hit;
  }
}

export async function screenWallet(src: SanctionsSource, wallet: string, failClosed = true): Promise<boolean> {
  try {
    return await src.isSanctioned(wallet);
  } catch {
    return failClosed; // treat as sanctioned when the screener is down or slow
  }
}

export type TrustedEdge = 'cloudflare' | 'none';

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** The connecting IP as this deployment sees it: the platform proxy's header, or the TCP peer. */
export function connectingIp(req: Pick<IncomingMessage, 'headers' | 'socket'>, clientIpHeader = ''): string | null {
  return (clientIpHeader ? one(req.headers[clientIpHeader.toLowerCase()])?.trim() : req.socket?.remoteAddress) || null;
}

/**
 * The end client's IP, for per-client limits. Behind Cloudflare the connecting IP is a shared edge,
 * so CF-Connecting-IP is used, but only when the connection really came from Cloudflare; anywhere
 * else a client-sent CF-Connecting-IP is ignored. Falls back to the platform's verified client IP.
 */
export function clientIp(req: Pick<IncomingMessage, 'headers' | 'socket'>, edge: TrustedEdge, clientIpHeader = ''): string {
  const peer = connectingIp(req, clientIpHeader);
  if (edge === 'cloudflare' && isCloudflareIp(peer)) {
    const cf = one(req.headers['cf-connecting-ip'])?.trim();
    if (cf && cf.length <= 45 && /^[0-9a-fA-F:.]+$/.test(cf)) return cf;
  }
  return peer ?? 'unknown';
}

/**
 * The client country, or null when it cannot be trusted. Only Cloudflare's CF-IPCountry is read,
 * and only when the connecting IP is in Cloudflare's published ranges. Generic headers such as
 * x-country-code are never trusted. `clientIpHeader` names a header that the hosting platform's
 * own proxy sets to the connecting IP (Railway: x-real-ip); empty means the TCP peer address.
 * XX (unknown) and T1 (Tor) count as no country.
 */
export function requestCountry(req: Pick<IncomingMessage, 'headers' | 'socket'>, edge: TrustedEdge, clientIpHeader = ''): string | null {
  if (edge !== 'cloudflare') return null;
  const peer = connectingIp(req, clientIpHeader);
  if (!isCloudflareIp(peer)) return null;
  const c = one(req.headers['cf-ipcountry'])?.trim().toUpperCase();
  if (!c || !/^[A-Z]{2}$/.test(c) || c === 'XX' || c === 'T1') return null;
  return c;
}

/** Geo decision: a blocked country, or (strict, i.e. live) no trusted country at all. */
export function geoBlocked(country: string | null | undefined, blocked: string[], strict: boolean): boolean {
  if (!country) return strict;
  return blocked.includes(country);
}
