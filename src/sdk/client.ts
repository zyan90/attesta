// @attesta/sdk — thin typed client for the REST API. It never sends a transaction: launch,
// extend and close return Bull transactions for your wallet (or session key) to sign.
import { createPaymentPayload, serverNowS } from './x402.ts';

/** UTF-8 <-> base64 without Node's Buffer, so the SDK also runs in browsers and edge runtimes. */
function toB64(text: string): string {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}
function fromB64(b64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
}

/** Package version (kept equal to sdk/typescript/package.json; the release workflow checks it). */
export const SDK_VERSION = '0.1.0';


/** GPU products. RTX4090 is a test GPU the server accepts only when it runs with ENABLE_TEST_SKU=1. */
export type Sku = 'H100' | 'H200' | 'RTX4090';

export interface ClientOptions {
  baseUrl: string;
  apiKey?: string;
  fetch?: typeof fetch;
}

export class AttestaError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Anything that can sign EIP-712 typed data for a wallet (a viem account works as-is). */
export interface X402Signer {
  address: string;
  signTypedData(td: any): Promise<string>;
}

export interface X402Result<T> {
  data: T;
  /** Decoded PAYMENT-RESPONSE (settlement) header. */
  payment: { success: boolean; transaction: string; network: string; payer?: string; errorReason?: string } | null;
}

export function createClient(opts: ClientOptions) {
  const f = opts.fetch ?? fetch;
  let apiKey = opts.apiKey;
  const call = async <T = any>(method: string, path: string, body?: unknown, idem = false): Promise<T> => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': `attesta-sdk/ts/${SDK_VERSION}` };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    if (idem) headers['idempotency-key'] = crypto.randomUUID();
    const res = await f(opts.baseUrl.replace(/\/$/, '') + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new AttestaError(res.status, json?.error?.code ?? 'http_error', json?.error?.message ?? res.statusText, json?.error?.details);
    return json as T;
  };
  const qs = (o: Record<string, unknown>) => {
    const p = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)] as [string, string]));
    const s = p.toString();
    return s ? `?${s}` : '';
  };
  /**
   * x402 pay-per-call: POST once, and on 402 sign the Permit2 payment the server asked for
   * (USDG on Robinhood Chain) and retry with PAYMENT-SIGNATURE. The wallet must have approved
   * Permit2 for USDG once (a 412 says so). `maxUsdg` refuses to pay more than you expect.
   */
  const x402Post = async <T = any>(path: string, body: unknown, signer: X402Signer, maxUsdg = '1'): Promise<X402Result<T>> => {
        const url = opts.baseUrl.replace(/\/$/, '') + path;
    const init = (extra: Record<string, string> = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': `attesta-sdk/ts/${SDK_VERSION}`, ...extra }, body: JSON.stringify(body) });
    const first = await f(url, init());
    if (first.status !== 402) {
      const j: any = await first.json().catch(() => ({}));
      if (!first.ok) throw new AttestaError(first.status, j?.error?.code ?? 'http_error', j?.error?.message ?? first.statusText, j?.error?.details);
      return { data: j as T, payment: null };
    }
    const hdr = first.headers.get('payment-required');
    if (!hdr) throw new AttestaError(402, 'invalid_payment_requirements', '402 without a PAYMENT-REQUIRED header');
    const required = JSON.parse(fromB64(hdr));
    const accepted = required.accepts?.find((a: any) => a.scheme === 'exact' && a.extra?.assetTransferMethod === 'permit2');
    if (!accepted) throw new AttestaError(402, 'invalid_scheme', 'no supported payment option offered');
    const maxRaw = BigInt(Math.round(Number(maxUsdg) * 1e6));
    if (BigInt(accepted.amount) > maxRaw) throw new AttestaError(402, 'price_too_high', `server asks ${Number(accepted.amount) / 1e6} USDG, above your max ${maxUsdg}`);
    // sign against the server's (chain-aligned) clock, not ours
    const payload = await createPaymentPayload(signer, required, accepted, serverNowS(first.headers.get('date')));
    const paid = await f(url, init({ 'payment-signature': toB64(JSON.stringify(payload)) }));
    const j: any = await paid.json().catch(() => ({}));
    const pr = paid.headers.get('payment-response');
    const payment = pr ? JSON.parse(fromB64(pr)) : null;
    if (!paid.ok) throw new AttestaError(paid.status, j?.error?.code ?? (paid.status === 402 ? (j?.error ?? 'payment_failed') : 'http_error'), typeof j?.error === 'string' ? j.error : (j?.error?.message ?? paid.statusText), { payment });
    return { data: j as T, payment };
  };

  return {
    setApiKey: (k: string) => void (apiKey = k),
    x402: {
      /** Paid quote (no account, unlimited). */
      quote: (req: { sku: Sku; gpus: number; trust_class: string; hours?: number; cap_usdg?: string }, signer: X402Signer, maxUsdg?: string) => x402Post('/x402/v1/quotes', req, signer, maxUsdg),
      /** Paid 5-minute hold of a quote's GPUs for the signer's wallet. Launch later with reserve_id. */
      hold: (quote_id: string, signer: X402Signer, maxUsdg?: string) => x402Post('/x402/v1/holds', { quote_id }, signer, maxUsdg),
      discovery: () => call('GET', '/x402/discovery/resources'),
    },
    auth: {
      /** Sign-in with wallet: sign `message` with personal_sign, then call login. */
      challenge: (wallet: string, role: 'buyer' | 'provider' = 'buyer') => call<{ nonce: string; message: string }>('POST', '/v1/auth/challenge', { wallet, role }),
      /** To loosen a spend policy: a challenge naming exactly these changes; sign it and pass reauth to policy.set. */
      policyChallenge: (wallet: string, changes: Record<string, unknown>) => call<{ nonce: string; message: string }>('POST', '/v1/auth/challenge', { wallet, purpose: 'loosen_policy', changes }),
      login: async (nonce: string, signature: string, label?: string) => {
        const r = await call<{ api_key: string; wallet: string }>('POST', '/v1/auth/login', { nonce, signature, label });
        apiKey = r.api_key;
        return r;
      },
    },
    /** chain id, contract addresses (USDG, Bull, the verifier), caps and the verifier panel */
    config: { get: () => call('GET', '/v1/config') },
    /** every enabled SKU; `available` is how many offers it has right now */
    skus: { list: () => call('GET', '/v1/skus') },
    offers: { search: (q: Record<string, unknown> = {}) => call('GET', `/v1/offers${qs(q)}`) },
    quotes: { create: (req: { sku: Sku; gpus: number; trust_class: string; hours?: number; cap_usdg?: string; region?: string; offer_id?: string }) => call('POST', '/v1/quotes', req) },
    spend: { preview: (req: { action: 'reserve' | 'launch' | 'extend' | 'close'; quote_id?: string; job_id?: string; extra_hours?: number }) => call('POST', '/v1/spend/preview', req, true) },
    jobs: {
      reserve: (preview_id: string, quote_id: string) => call('POST', '/v1/jobs/reserve', { preview_id, quote_id }, true),
      launch: (req: { preview_id: string; quote_id?: string; reserve_id?: string; workload?: { image?: string; command?: string; ports?: number[] } }) => call('POST', '/v1/jobs', req, true),
      funded: (id: string, stream_key: string, stream_id: string, tx_hashes?: string[]) => call('POST', `/v1/jobs/${id}/funded`, { stream_key, stream_id, tx_hashes }, true),
      get: (id: string) => call('GET', `/v1/jobs/${id}`),
      /** The onchain Attesta verifier's record of the job (log-only): job key and verdict. */
      verifier: (id: string) => call('GET', `/v1/jobs/${id}/verifier`),
      /** The buyer's GPU readings from inside the rental (daemons/buyer-observer.ts). */
      verifierObservation: (id: string, obs: { uuids: string[]; gpu_name: string; vram_mib: number; up: [number, number][]; tflops_milli?: number }) => call('POST', `/v1/jobs/${id}/verifier/observation`, obs),
      /** The buyer's signature over the report shown in verifier(id).buyer_report.typed_data. */
      verifierCommit: (id: string, signature: string) => call('POST', `/v1/jobs/${id}/verifier/commit`, { signature }),
      list: () => call('GET', '/v1/jobs'),
      close: (id: string, preview_id: string, reason?: string) => call('POST', `/v1/jobs/${id}/close`, { preview_id, reason }, true),
      extend: (id: string, preview_id: string, extra_hours: number) => call('POST', `/v1/jobs/${id}/extend`, { preview_id, extra_hours }, true),
    },
    receipts: { get: (jobId: string) => call('GET', `/v1/receipts/${jobId}`) },
    policy: { get: () => call('GET', '/v1/policy'), set: (p: Record<string, unknown>) => call('PUT', '/v1/policy', p) },
    /** Your own credits (needs sign-in); a wallet argument must be your own wallet. */
    credits: { list: (wallet?: string) => call('GET', wallet ? `/v1/credits/${wallet}` : '/v1/credits') },
    providers: {
      register: (body: unknown) => call('POST', '/v1/providers/register', body, true),
      confirmBond: (agreement_id: string) => call('POST', '/v1/providers/me/bond', { agreement_id }, true),
      attestNode: (report: unknown, signature: string) => call('POST', '/v1/providers/me/attestation', { report, signature }),
      heartbeat: (nodes?: unknown[]) => call('POST', '/v1/providers/me/heartbeat', { nodes }),
      attestJob: (jobId: string, report: unknown, signature: string) => call('POST', `/v1/jobs/${jobId}/attestation`, { report, signature }),
      pushMeter: (jobId: string, meter: unknown, signature: string) => call('POST', `/v1/jobs/${jobId}/meters`, { meter, signature }),
      get: (id: string) => call('GET', `/v1/providers/${id}`),
      jobVerifier: (jobId: string) => call('GET', `/v1/providers/me/jobs/${jobId}/verifier`),
      verifierCommit: (jobId: string, report: unknown, signature: string) => call('POST', `/v1/providers/me/jobs/${jobId}/verifier/commit`, { report, signature }),
      verifierNodePrepare: (body: { node_id: string; agent: string; gpu_name: string; vram_mib: number }) => call('POST', '/v1/providers/me/verifier-node/prepare', body),
      verifierNode: (node_id: string, record: unknown, signature: string) => call('POST', '/v1/providers/me/verifier-node', { node_id, record, signature }),
      verifierNodeStatus: (node_id: string) => call('GET', `/v1/providers/me/verifier-node/${encodeURIComponent(node_id)}`),
    },
  };
}
export type AttestaClient = ReturnType<typeof createClient>;
