// REST API (/v1) on node:http. JSON in/out, error shape { error: { code, message, details? } }.
// Every POST that moves money or inventory needs an Idempotency-Key; replays return the
// stored response.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { AppError, bad, conflict, sha256 } from '../lib/util.ts';
import type { Market, Caller } from '../engine/market.ts';
import type { Preview } from '../domain/types.ts';
import { clientIp, connectingIp, requestCountry } from '../trust/screening.ts';
import { isCloudflareIp } from '../trust/cloudflare-ips.ts';
import { handleMcp } from '../mcp/server.ts';
import type { FakeBull } from '../settlement/fakeBull.ts';
import type { X402Routes } from '../x402/routes.ts';
import type { FakeChain } from '../x402/facilitator.ts';
import { toRaw } from '../lib/money.ts';
import { isAddress, utcMs } from '../lib/util.ts';
import { LOCKED } from '../config.ts';
import { publicConfig } from './publicConfig.ts';
import { ROUTE_SCHEMAS, check, type RouteSchema } from './schemas.ts';

interface Ctx {
  req: IncomingMessage;
  params: Record<string, string>;
  query: any;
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
  limited: boolean;
  schema: RouteSchema;
  name: string;
}

/**
 * Fixed-window per-client limiter for the free public endpoints, counted in the database so every API
 * instance shares one budget per client (Postgres in production; no Redis needed for this).
 */
class StoreLimiter {
  m: Market;
  constructor(m: Market) {
    this.m = m;
  }
  allow(ip: string): boolean {
    const ok = this.m.d.store.hit(`ip:${ip}`, Math.floor(this.m.now / 60_000)) <= this.m.d.cfg.freeRequestsPerMinute;
    if (!ok) this.m.d.obs?.inc('attesta_rate_limited_total');
    return ok;
  }
}

/**
 * Browser CORS: an allowlist (CORS_ORIGINS) of exact origins, plus patterns with one `*` for preview
 * deployments (e.g. https://attesta-*-team.vercel.app; the `*` matches letters, digits and dashes only,
 * never a dot). A bare `*` is accepted only outside live modes (refused at boot).
 */
const CORS_ALLOW_HEADERS = 'authorization, content-type, idempotency-key, payment-signature, x-api-key';
const CORS_EXPOSE_HEADERS = 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, Date';
export function corsAllowed(origin: string, allow: string[]): boolean {
  const o = origin.replace(/\/$/, '').toLowerCase();
  return allow.some((a) => {
    if (a === '*') return true;
    if (!a.includes('*')) return a.toLowerCase() === o;
    const [pre, post] = a.toLowerCase().split('*') as [string, string];
    return o.length > pre.length + post.length && o.startsWith(pre) && o.endsWith(post) && /^[a-z0-9-]+$/.test(o.slice(pre.length, o.length - post.length));
  });
}

/**
 * Live mode behind Cloudflare: a request that did not come through Cloudflare (e.g. straight to the
 * *.up.railway.app host) is refused, so the country check can never be bypassed. Health (Railway's own
 * check) and the bearer-protected metrics stay reachable.
 */
export function cloudflareOnly(cfg: Market['d']['cfg']): boolean {
  return cfg.trustedEdge === 'cloudflare' && !cfg.testnetUntrustedEdge && (cfg.bullMode === 'http' || cfg.x402.mode === 'http');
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
    expires_at: utcMs(p.expiresAt),
  };
}

export function buildApi(m: Market, fakeBull?: FakeBull, x402?: X402Routes, x402Chain?: FakeChain) {
  const routes: Route[] = [];
  const limiter = new StoreLimiter(m);
  const add = (method: string, path: string, h: Handler, opts: { idem?: boolean; status?: number; limited?: boolean } = {}) => {
    const keys: string[] = [];
    const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    const name = `${method} ${path}`;
    const schema = ROUTE_SCHEMAS[name];
    if (!schema) throw new Error(`no request schema for ${name} (src/api/schemas.ts)`);
    routes.push({ method, re, keys, h, idem: !!opts.idem, status: opts.status ?? 200, limited: !!opts.limited, schema, name });
  };

  // ---------------------------------------------------------------- public
  // unauthenticated liveness for Railway's healthcheck: never include keys, wallet addresses or secrets
  // `edge` shows the caller how THIS request was classified (their own IP, never anyone else's), so an
  // operator can check that only Cloudflare-routed requests get a country and direct ones cannot fake it
  add('GET', '/v1/health', ({ req }) => {
    const ip = connectingIp(req, m.d.cfg.edgeClientIpHeader);
    return {
      status: 'ok',
      time_utc: utcMs(m.now),
      bullMode: m.d.cfg.bullMode,
      chainId: LOCKED.chainId,
      edge: { trusted: m.d.cfg.trustedEdge, client_ip_from: m.d.cfg.edgeClientIpHeader || 'tcp_peer', client_ip: ip, via_cloudflare: isCloudflareIp(ip), country: requestCountry(req, m.d.cfg.trustedEdge, m.d.cfg.edgeClientIpHeader) },
    };
  });
  // public chain and product parameters (pins, cap, fees) so clients never hand-copy contract addresses
  add('GET', '/v1/config', () => publicConfig(m.d.cfg), { limited: true });
  add('GET', '/v1/skus', () => ({ skus: m.skus() }), { limited: true });
  add('GET', '/v1/offers', ({ query: q }) => ({ offers: m.offers(q) }), { limited: true });
  add('POST', '/v1/quotes', ({ body }) => m.quoteView(m.createQuote(body)), { status: 201, limited: true });
  add('GET', '/v1/providers/:id', ({ params }) => m.getProvider(params.id!), { limited: true });
  add('GET', '/v1/receipts/:id', ({ params }) => m.receipt(params.id!), { limited: true });
  add('GET', '/v1/credits/:wallet', ({ params }) => m.credits(params.wallet!), { limited: true });

  // ---------------------------------------------------------------- sign-in with wallet
  // unauthenticated and each challenge is stored: counted against the same per-client budget as the free endpoints
  add('POST', '/v1/auth/challenge', ({ body }) => m.challenge(body?.wallet, body?.role === 'provider' ? 'provider' : 'buyer'), { limited: true });
  add('POST', '/v1/auth/login', ({ body }) => m.login(body?.nonce, body?.signature, body?.label), { status: 201, limited: true });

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
  if (x402Chain) {
    // X402_MODE=fake: give a wallet test USDG (and its one-time Permit2 approval)
    add('POST', '/dev/x402/fund', ({ body }) => {
      if (!isAddress(body?.address)) throw bad('bad_wallet', 'address must be a 0x address');
      x402Chain.fund(body.address, toRaw(String(body?.amount_usdg ?? '10')), body?.approve_permit2 !== false);
      return { ok: true };
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://local');
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(payload, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    };
    try {
      if (cloudflareOnly(m.d.cfg) && url.pathname !== '/v1/health' && url.pathname !== '/metrics' && !isCloudflareIp(connectingIp(req, m.d.cfg.edgeClientIpHeader))) {
        return send(403, { error: { code: 'direct_access_refused', message: 'requests must come through Cloudflare' } });
      }
      // CORS: requests without an Origin (servers, agents, curl) are not affected; a browser origin
      // must be on the allowlist, and a disallowed one is refused outright
      const origin = req.headers.origin;
      if (typeof origin === 'string') {
        if (!corsAllowed(origin, m.d.cfg.corsOrigins)) {
          if (req.method === 'OPTIONS') return void res.writeHead(403, { vary: 'Origin' }).end();
          return send(403, { error: { code: 'cors_denied', message: `origin ${origin.slice(0, 100)} is not allowed` } });
        }
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('vary', 'Origin');
        res.setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS);
        if (req.method === 'OPTIONS') {
          return void res.writeHead(204, { 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': CORS_ALLOW_HEADERS, 'access-control-max-age': '600' }).end();
        }
      }
      // metrics for the operator: off unless METRICS_TOKEN is set, then bearer-protected
      if (req.method === 'GET' && url.pathname === '/metrics') {
        const want = m.d.cfg.metricsToken;
        if (!want || bearer(req) !== want || !m.d.obs) return send(404, { error: { code: 'not_found', message: 'GET /metrics' } });
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'cache-control': 'no-store' });
        return void res.end(m.d.obs.metricsText());
      }
      const raw = await readBody(req);
      let body: any;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        throw bad('bad_json', 'request body is not valid JSON');
      }
      const freeTier = () => {
        if (!limiter.allow(clientIp(req, m.d.cfg.trustedEdge, m.d.cfg.edgeClientIpHeader))) throw new AppError(429, 'rate_limited', `free requests are limited to ${m.d.cfg.freeRequestsPerMinute}/minute${x402 ? '; POST /x402/v1/quotes is pay-per-call and unlimited' : ''}`);
      };
      if (url.pathname === '/mcp') return await handleMcp(m, req, res, body, freeTier);
      if (x402 && url.pathname.startsWith('/x402/') && (await x402.handle(req, res, url, body))) return;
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
      // per end client: behind Railway/Cloudflare the TCP peer is a shared proxy, never the client
      if (route.limited && !limiter.allow(clientIp(req, m.d.cfg.trustedEdge, m.d.cfg.edgeClientIpHeader))) {
        return send(429, { error: { code: 'rate_limited', message: `free requests are limited to ${m.d.cfg.freeRequestsPerMinute}/minute${x402 ? '; POST /x402/v1/quotes is pay-per-call and unlimited' : ''}` } });
      }
      const input = {
        params: check(route.schema.params, params, 'params', route.schema.code) as Record<string, string>,
        query: check(route.schema.query, Object.fromEntries(url.searchParams), 'query', route.schema.code),
        body: route.method === 'GET' ? undefined : check(route.schema.body, body ?? {}, 'body', route.schema.code),
      };
      let counted = false;
      const caller = () => {
        const c = { key: m.authenticate(bearer(req)), country: requestCountry(req, m.d.cfg.trustedEdge, m.d.cfg.edgeClientIpHeader) };
        if (!counted) {
          counted = true;
          m.limitWallet(c.key.wallet, 'req', m.d.cfg.walletRequestsPerMinute, 60_000, `signed-in requests are limited to ${m.d.cfg.walletRequestsPerMinute}/minute per wallet`);
        }
        return c;
      };
      let idemKey: string | null = null;
      if (route.idem) {
        const k = req.headers['idempotency-key'];
        if (typeof k !== 'string' || k.length < 8) throw bad('idempotency_key_required', 'Idempotency-Key header (8+ chars) is required');
        idemKey = sha256(`${caller().key.id}:${req.method}:${url.pathname}:${k}`);
        // claim the key before running (insert-only, any instance): a concurrent duplicate is told to
        // retry instead of running the action a second time; a finished one gets the stored response
        const claim = () => m.d.store.create('idempotency', { id: idemKey!, pending: true, at: m.now });
        if (!claim()) {
          const prior = m.d.store.get<{ id: string; pending?: boolean; at?: number; status: number; payload: unknown }>('idempotency', idemKey);
          if (prior && !prior.pending) return send(prior.status, prior.payload);
          // a claim left behind by a crash mid-request is abandoned after 5 minutes
          const stale = prior?.pending && m.now - (prior.at ?? 0) > 5 * 60_000;
          if (stale) m.d.store.delete('idempotency', idemKey);
          if (!stale || !claim()) throw conflict('idempotency_in_progress', 'a request with this Idempotency-Key is still running; retry shortly');
        }
      }
      let out: unknown;
      try {
        out = await route.h({ req, params: input.params, query: input.query, body: input.body, caller });
      } catch (e) {
        if (idemKey) m.d.store.delete('idempotency', idemKey); // failed: the same key may be retried
        throw e;
      }
      if (idemKey) m.d.store.put('idempotency', { id: idemKey, status: route.status, payload: JSON.parse(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) });
      return send(route.status, out);
    } catch (e) {
      if (e instanceof AppError) return send(e.status, { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } });
      m.log(`unhandled: ${(e as Error).stack}`);
      void m.d.obs?.capture({ level: 'error', message: `unhandled ${req.method} ${url.pathname}: ${(e as Error).message}`, extra: { stack: (e as Error).stack } });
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
