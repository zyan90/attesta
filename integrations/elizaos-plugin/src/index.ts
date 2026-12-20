// elizaOS plugin for Attesta: read onchain GPU verdicts from AttestaRegistry (through the Attesta API),
// quote GPU time, and rent it. Renting never moves funds: it returns the unsigned Timotheia transactions for the
// buyer's wallet, and it takes two steps, a spend preview and then an explicit "confirm".
import type { Action, ActionResult, HandlerCallback, IAgentRuntime, Memory, Plugin, State } from '@elizaos/core';

export const DEFAULT_API = 'https://api.attestagpu.xyz';
const GPUS = ['H100', 'H200'] as const;
const TRUST = ['aggregated', 'bonded_attested', 'confidential'] as const;

type Fetch = typeof fetch;
export interface AttestaApi {
  get(path: string): Promise<any>;
  post(path: string, body: unknown): Promise<any>;
}

export class AttestaError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function attestaApi(o: { baseUrl?: string; apiKey?: string; fetch?: Fetch } = {}): AttestaApi {
  const base = (o.baseUrl || DEFAULT_API).replace(/\/$/, '');
  const f = o.fetch ?? fetch;
  const call = async (method: string, path: string, body?: unknown) => {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (o.apiKey) headers.authorization = `Bearer ${o.apiKey}`;
    if (method === 'POST') headers['idempotency-key'] = `eliza-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const r = await f(`${base}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    const data = text ? JSON.parse(text) : null;
    if (!r.ok) throw new AttestaError(r.status, data?.error?.code ?? 'http_error', data?.error?.message ?? `Attesta API answered ${r.status}`);
    return data;
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b) };
}

// ---------------------------------------------------------------- reading the request
/** Structured fields an agent may pass in message.content, falling back to the message text. */
const field = (m: Memory, k: string) => (m.content as Record<string, unknown> | undefined)?.[k];
const text = (m: Memory) => String(m.content?.text ?? '');

export function parseQuote(m: Memory): { sku: string; gpus: number; trust_class: string; hours: number } | { missing: string } {
  const t = text(m);
  const sku = String(field(m, 'sku') ?? t.match(/\b(h100|h200)\b/i)?.[1] ?? '').toUpperCase();
  const gpus = Number(field(m, 'gpus') ?? t.match(/\b(\d{1,2})\s*(?:x\s*)?(?:gpus?|x?\s*h[12]00)\b/i)?.[1] ?? t.match(/\bx\s*(\d{1,2})\b/i)?.[1] ?? 1);
  const hours = Number(field(m, 'hours') ?? t.match(/\b(\d+(?:\.\d+)?)\s*(?:h|hrs?|hours?)\b/i)?.[1] ?? NaN);
  const trust = String(field(m, 'trust_class') ?? TRUST.find((c) => t.toLowerCase().includes(c.replace('_', ' ')) || t.toLowerCase().includes(c)) ?? 'aggregated');
  if (!(GPUS as readonly string[]).includes(sku)) return { missing: `a GPU (${GPUS.join(' or ')})` };
  if (!Number.isInteger(gpus) || gpus < 1 || gpus > 8) return { missing: 'a GPU count from 1 to 8' };
  if (!Number.isFinite(hours) || hours <= 0) return { missing: 'how many hours' };
  return { sku, gpus, trust_class: trust, hours };
}

const QUOTE_ID = /\bqt_[A-Za-z0-9_-]+\b/;
const PREVIEW_ID = /\bpv_[A-Za-z0-9_-]+\b/;
export function parseRent(m: Memory): { quote_id?: string; preview_id?: string; confirm: boolean } {
  const t = text(m);
  const quote_id = (field(m, 'quote_id') as string | undefined) ?? t.match(QUOTE_ID)?.[0];
  const preview_id = (field(m, 'preview_id') as string | undefined) ?? t.match(PREVIEW_ID)?.[0];
  return { ...(quote_id ? { quote_id } : {}), ...(preview_id ? { preview_id } : {}), confirm: field(m, 'confirm') === true || /\bconfirm(ed)?\b/i.test(t) };
}

export function parseVerdictId(m: Memory): string | undefined {
  const id = field(m, 'id') ?? field(m, 'job_id') ?? field(m, 'job_key');
  if (typeof id === 'string') return id;
  return text(m).match(/\b0x[0-9a-fA-F]{64}\b/)?.[0] ?? text(m).match(/\bjob_[A-Za-z0-9_-]+\b/)?.[0];
}

export function parseVerdictFilter(m: Memory): { limit?: number; provider?: string; gpu?: string } {
  const t = text(m);
  const gpu = (field(m, 'gpu') as string | undefined) ?? t.match(/\b(h100|h200)\b/i)?.[1]?.toUpperCase();
  const provider = (field(m, 'provider') as string | undefined) ?? t.match(/\b0x[0-9a-fA-F]{40}\b/)?.[0];
  const limit = Number(field(m, 'limit') ?? t.match(/\b(?:last|recent|latest)\s+(\d{1,3})\b/i)?.[1] ?? NaN);
  return { ...(Number.isInteger(limit) && limit >= 1 && limit <= 100 ? { limit } : {}), ...(provider ? { provider } : {}), ...(gpu ? { gpu } : {}) };
}

// ---------------------------------------------------------------- actions
const apiFor = (rt: IAgentRuntime, withKey = false) =>
  attestaApi({ baseUrl: String(rt.getSetting('ATTESTA_API_URL') ?? '') || DEFAULT_API, ...(withKey ? { apiKey: String(rt.getSetting('ATTESTA_API_KEY') ?? '') } : {}) });

async function reply(cb: HandlerCallback | undefined, text: string, data: Record<string, unknown>, action: string): Promise<ActionResult> {
  await cb?.({ text, actions: [action], data } as any);
  return { success: true, text, data: data as ActionResult['data'] };
}
async function fail(cb: HandlerCallback | undefined, e: unknown, action: string): Promise<ActionResult> {
  const msg = e instanceof Error ? e.message : String(e);
  await cb?.({ text: `Attesta: ${msg}`, actions: [action] } as any);
  return { success: false, text: msg, error: msg };
}

const verdictLine = (v: any) => `${v.verdict}${v.deciding_field ? ` (deciding field: ${v.deciding_field})` : ''}, finalized in ${v.tx_hash}`;

export const getVerdictAction: Action = {
  name: 'ATTESTA_GET_VERDICT',
  similes: ['GET_GPU_VERDICT', 'CHECK_GPU_VERDICT', 'VERIFY_GPU_RENTAL'],
  description: "Read one GPU rental's onchain verdict from AttestaRegistry on Robinhood Chain (Match, Mismatch or Insufficient Evidence) with the provider's and buyer's report status and transaction hashes. Needs an Attesta job id (job_...) or a 0x job key.",
  validate: async (_rt, m) => parseVerdictId(m) !== undefined,
  handler: async (rt, m, _s?: State, _o?: unknown, cb?: HandlerCallback) => {
    try {
      const id = parseVerdictId(m)!;
      const v = await apiFor(rt).get(`/v1/verdicts/${encodeURIComponent(id)}`);
      const r = v.result
        ? `Verdict: ${verdictLine(v.result)}.`
        : `No verdict yet: the rental is ${v.status}. Provider report ${v.reports.provider.revealed ? 'revealed' : v.reports.provider.committed ? 'committed' : 'not committed'}, buyer report ${v.reports.buyer.revealed ? 'revealed' : v.reports.buyer.committed ? 'committed' : 'not committed'}.`;
      return reply(cb, `${v.gpu ?? 'GPU'} x${v.gpu_count} rental ${v.job_key} on AttestaRegistry ${v.registry}. ${r}`, v, 'ATTESTA_GET_VERDICT');
    } catch (e) {
      return fail(cb, e, 'ATTESTA_GET_VERDICT');
    }
  },
  examples: [
    [
      { name: '{{user}}', content: { text: 'What did the verifier decide for job_8f2k1?' } },
      { name: '{{agent}}', content: { text: 'H100 x1 rental 0x… on AttestaRegistry. Verdict: Match, finalized in 0x….', actions: ['ATTESTA_GET_VERDICT'] } },
    ],
  ],
};

export const listVerdictsAction: Action = {
  name: 'ATTESTA_LIST_VERDICTS',
  similes: ['LIST_GPU_VERDICTS', 'RECENT_GPU_VERDICTS'],
  description: 'List recent finalized GPU verdicts from AttestaRegistry on Robinhood Chain, newest first, optionally for one GPU (H100, H200) or one provider node agent address.',
  validate: async () => true,
  handler: async (rt, m, _s?: State, _o?: unknown, cb?: HandlerCallback) => {
    try {
      const f = parseVerdictFilter(m);
      const q = new URLSearchParams(Object.entries(f).map(([k, v]) => [k, String(v)])).toString();
      const r = await apiFor(rt).get(`/v1/verdicts${q ? `?${q}` : ''}`);
      const lines = r.verdicts.map((v: any) => `- ${v.gpu ?? 'GPU'} x${v.gpu_count}, node ${v.node_index}: ${verdictLine(v)}`);
      return reply(cb, r.count ? `Recent verdicts on AttestaRegistry:\n${lines.join('\n')}` : 'No finalized verdicts on AttestaRegistry yet for that filter.', r, 'ATTESTA_LIST_VERDICTS');
    } catch (e) {
      return fail(cb, e, 'ATTESTA_LIST_VERDICTS');
    }
  },
  examples: [
    [
      { name: '{{user}}', content: { text: 'Show the latest 5 H100 verdicts' } },
      { name: '{{agent}}', content: { text: 'Recent verdicts on AttestaRegistry: …', actions: ['ATTESTA_LIST_VERDICTS'] } },
    ],
  ],
};

export const quoteAction: Action = {
  name: 'ATTESTA_QUOTE',
  similes: ['QUOTE_GPU', 'PRICE_GPU_RENTAL', 'GPU_QUOTE'],
  description: 'Get a 60-second quote for verified H100 or H200 time on Attesta, paid in USDG: give the GPU, the count (1-8) and the hours. No key needed.',
  validate: async (_rt, m) => /\b(h100|h200)\b/i.test(text(m)) || field(m, 'sku') !== undefined,
  handler: async (rt, m, _s?: State, _o?: unknown, cb?: HandlerCallback) => {
    try {
      const p = parseQuote(m);
      if ('missing' in p) return fail(cb, new Error(`to quote I need ${p.missing}`), 'ATTESTA_QUOTE');
      const q = await apiFor(rt).post('/v1/quotes', p);
      return reply(cb, `Quote ${q.quote_id}: ${q.gpus}x ${q.sku} for ${q.hours} h (${q.trust_class}), total ${q.line_items?.totalUsdg ?? '?'} USDG, at most ${q.max_exposure_usdg} USDG at risk at a time. Expires ${q.expires_at}. To rent it, say "rent ${q.quote_id}".`, q, 'ATTESTA_QUOTE');
    } catch (e) {
      return fail(cb, e, 'ATTESTA_QUOTE');
    }
  },
  examples: [
    [
      { name: '{{user}}', content: { text: 'Quote 2 H100 for 6 hours' } },
      { name: '{{agent}}', content: { text: 'Quote qt_…: 2x H100 for 6 h, total … USDG.', actions: ['ATTESTA_QUOTE'] } },
    ],
  ],
};

export const rentAction: Action = {
  name: 'ATTESTA_RENT',
  similes: ['RENT_GPU', 'LAUNCH_GPU_JOB'],
  description: 'Rent GPUs on Attesta from a quote (qt_...). Step 1 shows a spend preview; step 2, "confirm pv_... qt_...", launches the job and returns the unsigned Timotheia transactions for the buyer wallet to sign. Needs ATTESTA_API_KEY. Never moves funds itself.',
  validate: async (rt, m) => Boolean(rt.getSetting('ATTESTA_API_KEY')) && parseRent(m).quote_id !== undefined,
  handler: async (rt, m, _s?: State, _o?: unknown, cb?: HandlerCallback) => {
    try {
      const r = parseRent(m);
      if (!r.quote_id) return fail(cb, new Error('give the quote id (qt_...) to rent'), 'ATTESTA_RENT');
      const api = apiFor(rt, true);
      if (!r.preview_id || !r.confirm) {
        const pv = await api.post('/v1/spend/preview', { action: 'launch', quote_id: r.quote_id });
        if (!pv.allowed) return fail(cb, new Error(`your spend policy refuses this: ${JSON.stringify(pv.denials)}`), 'ATTESTA_RENT');
        return reply(cb, `${pv.summary ?? 'Spend preview'}. At most ${pv.max_exposure_usdg} USDG at risk at a time. To go ahead, say "confirm ${pv.preview_id} ${r.quote_id}" within a few minutes.`, pv, 'ATTESTA_RENT');
      }
      const job = await api.post('/v1/jobs', { preview_id: r.preview_id, quote_id: r.quote_id });
      const steps = (job.next_actions ?? []).flatMap((a: any) => a.steps ?? []);
      return reply(cb, `Job ${job.id ?? job.job_id} launched (${job.state}). Sign and send these ${steps.length} transaction(s) from the buyer wallet, then report each stream id: ${JSON.stringify(steps)}`, job, 'ATTESTA_RENT');
    } catch (e) {
      return fail(cb, e, 'ATTESTA_RENT');
    }
  },
  examples: [
    [
      { name: '{{user}}', content: { text: 'rent qt_abc123' } },
      { name: '{{agent}}', content: { text: 'Launch 1x H100 for 6 h … To go ahead, say "confirm pv_… qt_abc123".', actions: ['ATTESTA_RENT'] } },
    ],
  ],
};

export const attestaPlugin: Plugin = {
  name: 'attesta',
  description: 'Verified GPU compute on Robinhood Chain: read onchain verdicts from AttestaRegistry, quote and rent H100/H200 time paid in USDG.',
  actions: [getVerdictAction, listVerdictsAction, quoteAction, rentAction],
};

export default attestaPlugin;
