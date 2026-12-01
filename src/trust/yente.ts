// OpenSanctions yente screening for wallet addresses (self-hosted yente or api.opensanctions.org).
// Request: POST {base}/match/{dataset} with a CryptoWallet example keyed by its `publicKey`.
// Response: { responses: { <key>: { status, results: [{ id, schema, score, match, properties }] } } }.
// A wallet counts as sanctioned if any result has `match: true` or lists the address as a publicKey.
// Any non-200, malformed body or timeout THROWS: callers deny (fail closed), never allow.
// Unverified against a live key: the per-result `match` flag and the `publicKey` property name
// come from the yente OpenAPI spec and the FtM schema reference, not from a recorded response.
import type { SanctionsSource } from './screening.ts';

export interface YenteOptions {
  url: string;
  apiKey?: string;
  dataset?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class YenteSource implements SanctionsSource {
  private base: string;
  private dataset: string;
  private timeoutMs: number;
  private f: typeof fetch;
  private o: YenteOptions;
  constructor(o: YenteOptions) {
    this.o = o;
    if (!/^https?:\/\//.test(o.url)) throw new Error('SANCTIONS_YENTE_URL must be an http(s) URL');
    this.base = o.url.replace(/\/+$/, '');
    this.dataset = o.dataset || 'sanctions';
    this.timeoutMs = o.timeoutMs ?? 5000;
    this.f = o.fetch ?? fetch;
  }

  async isSanctioned(wallet: string): Promise<boolean> {
    const addr = wallet.toLowerCase();
    const res = await this.f(`${this.base}/match/${encodeURIComponent(this.dataset)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.o.apiKey ? { authorization: `ApiKey ${this.o.apiKey}` } : {}) },
      body: JSON.stringify({ queries: { w: { schema: 'CryptoWallet', properties: { publicKey: [wallet] } } } }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status !== 200) throw new Error(`yente /match returned HTTP ${res.status}`);
    const body: any = await res.json();
    const r = body?.responses?.w;
    if (!r || !Array.isArray(r.results) || (r.status !== undefined && r.status !== 200)) throw new Error('yente /match returned an unexpected body');
    return r.results.some((x: any) => x?.match === true || (Array.isArray(x?.properties?.publicKey) && x.properties.publicKey.some((k: unknown) => String(k).toLowerCase() === addr)));
  }
}
