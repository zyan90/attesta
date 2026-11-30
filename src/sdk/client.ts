// @attesta/sdk — thin typed client for the REST API. It never sends a transaction: launch,
// extend and close return Bull transactions for your wallet (or session key) to sign.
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

export function createClient(opts: ClientOptions) {
  const f = opts.fetch ?? fetch;
  let apiKey = opts.apiKey;
  const call = async <T = any>(method: string, path: string, body?: unknown, idem = false): Promise<T> => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'attesta-sdk/ts/0.1.0' };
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
  return {
    setApiKey: (k: string) => void (apiKey = k),
    auth: {
      /** Sign-in with wallet: sign `message` with personal_sign, then call login. */
      challenge: (wallet: string, role: 'buyer' | 'provider' = 'buyer') => call<{ nonce: string; message: string }>('POST', '/v1/auth/challenge', { wallet, role }),
      login: async (nonce: string, signature: string, label?: string) => {
        const r = await call<{ api_key: string; wallet: string }>('POST', '/v1/auth/login', { nonce, signature, label });
        apiKey = r.api_key;
        return r;
      },
    },
    skus: { list: () => call('GET', '/v1/skus') },
    offers: { search: (q: Record<string, unknown> = {}) => call('GET', `/v1/offers${qs(q)}`) },
    quotes: { create: (req: { sku: 'H100' | 'H200'; gpus: number; trust_class: string; hours?: number; cap_usdg?: string; region?: string; offer_id?: string }) => call('POST', '/v1/quotes', req) },
    spend: { preview: (req: { action: 'reserve' | 'launch' | 'extend' | 'close'; quote_id?: string; job_id?: string; extra_hours?: number }) => call('POST', '/v1/spend/preview', req, true) },
    jobs: {
      reserve: (preview_id: string, quote_id: string) => call('POST', '/v1/jobs/reserve', { preview_id, quote_id }, true),
      launch: (req: { preview_id: string; quote_id?: string; reserve_id?: string; workload?: { image?: string; command?: string; ports?: number[] } }) => call('POST', '/v1/jobs', req, true),
      funded: (id: string, stream_key: string, stream_id: string, tx_hashes?: string[]) => call('POST', `/v1/jobs/${id}/funded`, { stream_key, stream_id, tx_hashes }, true),
      get: (id: string) => call('GET', `/v1/jobs/${id}`),
      list: () => call('GET', '/v1/jobs'),
      close: (id: string, preview_id: string, reason?: string) => call('POST', `/v1/jobs/${id}/close`, { preview_id, reason }, true),
      extend: (id: string, preview_id: string, extra_hours: number) => call('POST', `/v1/jobs/${id}/extend`, { preview_id, extra_hours }, true),
    },
    receipts: { get: (jobId: string) => call('GET', `/v1/receipts/${jobId}`) },
    policy: { get: () => call('GET', '/v1/policy'), set: (p: Record<string, unknown>) => call('PUT', '/v1/policy', p) },
    credits: { list: (wallet: string) => call('GET', `/v1/credits/${wallet}`) },
    providers: {
      register: (body: unknown) => call('POST', '/v1/providers/register', body, true),
      confirmBond: (agreement_id: string) => call('POST', '/v1/providers/me/bond', { agreement_id }, true),
      attestNode: (report: unknown, signature: string) => call('POST', '/v1/providers/me/attestation', { report, signature }),
      heartbeat: (nodes?: unknown[]) => call('POST', '/v1/providers/me/heartbeat', { nodes }),
      attestJob: (jobId: string, report: unknown, signature: string) => call('POST', `/v1/jobs/${jobId}/attestation`, { report, signature }),
      pushMeter: (jobId: string, meter: unknown, signature: string) => call('POST', `/v1/jobs/${jobId}/meters`, { meter, signature }),
      get: (id: string) => call('GET', `/v1/providers/${id}`),
    },
  };
}
export type AttestaClient = ReturnType<typeof createClient>;
