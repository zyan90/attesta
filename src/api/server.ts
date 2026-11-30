// REST API (/v1) on node:http. JSON in/out, error shape { error: { code, message, details? } }.
// Every POST that moves money or inventory needs an Idempotency-Key; replays return the
// stored response.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { AppError, bad, sha256 } from '../lib/util.ts';
import type { Market, Caller } from '../engine/market.ts';
import type { Preview } from '../domain/types.ts';
import { requestCountry } from '../trust/screening.ts';
import { handleMcp } from '../mcp/server.ts';
import type { FakeBull } from '../settlement/fakeBull.ts';

interface Ctx {
  req: IncomingMessage;
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
  caller: () => Caller;
}
type Handler = (c: Ctx) => Promise<unknown> | unknown;
interface Route {
  method: string;
  re: RegExp;
  keys: string[];
  h: Handler;
  idem: boolean;
  status: number;
}

export function previewView(p: Preview) {
  return {
    preview_id: p.id,
    action: p.action,
    allowed: p.allowed,
    denials: p.denials,
    summary: p.summary,
    line_items: p.lineItems,
    max_exposure_usdg: p.maxExposureUsdg,
    policy_hash: p.policyHash,
    expires_at: new Date(p.expiresAt).toISOString(),
  };
}

export function buildApi(m: Market, fakeBull?: FakeBull) {
  const routes: Route[] = [];
  const add = (method: string, path: string, h: Handler, opts: { idem?: boolean; status?: number } = {}) => {
    const keys: string[] = [];
    const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, h, idem: !!opts.idem, status: opts.status ?? 200 });
  };
  const n = (v: string | null) => (v === null ? undefined : Number(v));
  const s = (v: string | null) => (v === null ? undefined : v);

  // ---------------------------------------------------------------- public
  add('GET', '/v1/health', () => ({ status: 'ok' }));
  add('GET', '/v1/skus', () => ({ skus: m.skus() }));
  add('GET', '/v1/offers', ({ query: q }) => ({
    offers: m.offers({ sku: s(q.get('sku')) as any, gpus: n(q.get('gpus')), region: s(q.get('region')), trust_class: s(q.get('trust_class')) as any, max_usd_per_hour: s(q.get('max_usd_per_hour')), limit: n(q.get('limit')) } as any),
  }));
  add('POST', '/v1/quotes', ({ body }) => m.quoteView(m.createQuote(body)), { status: 201 });
  add('GET', '/v1/providers/:id', ({ params }) => m.getProvider(params.id!));
  add('GET', '/v1/receipts/:id', ({ params }) => m.receipt(params.id!));
  add('GET', '/v1/credits/:wallet', ({ params }) => m.credits(params.wallet!));

  // ---------------------------------------------------------------- sign-in with wallet
  add('POST', '/v1/auth/challenge', ({ body }) => m.challenge(body?.wallet, body?.role === 'provider' ? 'provider' : 'buyer'));
  add('POST', '/v1/auth/login', ({ body }) => m.login(body?.nonce, body?.signature, body?.label), { status: 201 });

  // ---------------------------------------------------------------- buyer spend path (preview mandatory)
  add('POST', '/v1/spend/preview', async ({ body, caller }) => previewView(await m.preview(caller(), body ?? {})), { status: 201, idem: true });
  add('POST', '/v1/jobs/reserve', ({ body, caller }) => m.reserve(caller(), body?.preview_id, body?.quote_id), { status: 201, idem: true });
  add('POST', '/v1/jobs', ({ body, caller }) => m.launch(caller(), body ?? {}), { status: 201, idem: true });
  add('GET', '/v1/jobs', async ({ caller }) => ({ jobs: await m.listJobs(caller()) }));
  add('GET', '/v1/jobs/:id', ({ params, caller }) => m.getJob(caller(), params.id!));
  add('POST', '/v1/jobs/:id/funded', ({ params, body, caller }) => m.confirmFunded(caller(), params.id!, body ?? {}), { status: 202, idem: true });
  add('POST', '/v1/jobs/:id/close', ({ params, body, caller }) => m.close(caller(), params.id!, body?.preview_id, body?.reason), { status: 202, idem: true });
  add('POST', '/v1/jobs/:id/extend', ({ params, body, caller }) => m.extend(caller(), params.id!, body?.preview_id, Number(body?.extra_hours)), { idem: true });
  add('GET', '/v1/policy', ({ caller }) => m.getPolicy(caller().key.wallet));
  add('PUT', '/v1/policy', ({ body, caller }) => m.setPolicy(caller(), body ?? {}));

  // ---------------------------------------------------------------- providers
  add('POST', '/v1/providers/register', ({ body, caller }) => m.registerProvider(caller(), body ?? {}), { status: 201, idem: true });
  add('POST', '/v1/providers/me/bond', ({ body, caller }) => m.confirmBond(caller(), String(body?.agreement_id ?? '')), { idem: true });
  add('POST', '/v1/providers/me/attestation', ({ body, caller }) => m.attestNode(caller(), body?.report, body?.signature));
  add('POST', '/v1/providers/me/heartbeat', ({ body, caller }) => m.heartbeat(caller(), body?.nodes));
  add('POST', '/v1/jobs/:id/attestation', ({ params, body, caller }) => m.attestJob(caller(), params.id!, body?.report, body?.signature));
  add('POST', '/v1/jobs/:id/meters', ({ params, body, caller }) => m.pushMeter(caller(), params.id!, body ?? {}), { status: 202 });

  // ---------------------------------------------------------------- local dev only (BULL_MODE=fake)
  // Stand-ins for a wallet sending Bull transactions, so the whole flow runs on one machine.
  if (fakeBull) {
    add('POST', '/dev/wallet/send-stream', ({ body }) => {
      if (!Array.isArray(body?.steps)) throw bad('bad_steps', 'steps from a fund action are required');
      const r = fakeBull.sendStreamSteps(body.steps);
      return { stream_id: r.streamId, tx_hashes: r.txHashes };
    });
    add('POST', '/dev/wallet/cancel-stream', ({ body }) => {
      try {
        fakeBull.cancel(String(body?.stream_id), String(body?.from));
      } catch (e) {
        throw bad('cancel_refused', (e as Error).message);
      }
      return { ok: true };
    });
    add('POST', '/dev/wallet/send-bond', ({ body }) => {
      if (!fakeBull.pendingBonds.has(String(body?.ref))) throw bad('unknown_bond', 'unknown bond ref');
      return { agreement_id: fakeBull.sendBond(String(body.ref)) };
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://local');
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(payload, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    };
    try {
      const raw = await readBody(req);
      let body: any;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        throw bad('bad_json', 'request body is not valid JSON');
      }
      if (url.pathname === '/mcp') return await handleMcp(m, req, res, body);
      const route = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
      if (!route) {
        const other = routes.some((r) => r.re.test(url.pathname));
        return send(other ? 405 : 404, { error: { code: other ? 'method_not_allowed' : 'not_found', message: `${req.method} ${url.pathname}` } });
      }
      const match = url.pathname.match(route.re)!;
      let params: Record<string, string>;
      try {
        params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(match[i + 1]!)]));
      } catch {
        throw bad('bad_path', 'malformed path');
      }
      const caller = () => ({ key: m.authenticate(bearer(req)), country: requestCountry(req.headers) });
      let idemKey: string | null = null;
      if (route.idem) {
        const k = req.headers['idempotency-key'];
        if (typeof k !== 'string' || k.length < 8) throw bad('idempotency_key_required', 'Idempotency-Key header (8+ chars) is required');
        idemKey = sha256(`${caller().key.id}:${req.method}:${url.pathname}:${k}`);
        const prior = m.d.store.get<{ id: string; status: number; payload: unknown }>('idempotency', idemKey);
        if (prior) return send(prior.status, prior.payload);
      }
      const out = await route.h({ req, params, query: url.searchParams, body, caller });
      if (idemKey) m.d.store.put('idempotency', { id: idemKey, status: route.status, payload: JSON.parse(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) });
      return send(route.status, out);
    } catch (e) {
      if (e instanceof AppError) return send(e.status, { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } });
      m.log(`unhandled: ${(e as Error).stack}`);
      return send(500, { error: { code: 'internal', message: 'internal error' } });
    }
  }
  return { handle, server: () => createServer((req, res) => void handle(req, res)) };
}

export function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) return h.slice(7).trim();
  const k = req.headers['x-api-key'];
  return typeof k === 'string' ? k : undefined;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(new AppError(413, 'too_large', 'body over 1 MB'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
