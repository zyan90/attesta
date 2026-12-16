// REST API (/v1) on node:http. JSON in/out, error shape { error: { code, message, details? } }.
// Every POST that moves money or inventory needs an Idempotency-Key; replays return the
// stored response.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AppError, bad, conflict, sha256 } from '../lib/util.ts';
import type { Market, Caller } from '../engine/market.ts';
import type { Job, Preview } from '../domain/types.ts';
import { clientIp, connectingIp, requestCountry, viaCloudflare } from '../trust/screening.ts';
import { handleMcp } from '../mcp/server.ts';
import type { FakeBull } from '../settlement/fakeBull.ts';
import type { X402Routes } from '../x402/routes.ts';
import type { FakeChain } from '../x402/facilitator.ts';
import { toRaw } from '../lib/money.ts';
import { forbidden, isAddress, notFound, sameAddr, utcMs } from '../lib/util.ts';
import { LINK_COLL, linkView, type LinkRecord, type VerifierLink } from '../verifierLink/link.ts';
import { LOCKED } from '../config.ts';
import { publicConfig } from './publicConfig.ts';
import { getVerdict, listVerdicts, resolveJobKey, verdictReads, verifierConfig } from '../verifierLink/verdicts.ts';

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
  limited: boolean;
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
    ...(p.priceCheck ? { price_check: p.priceCheck } : {}),
    expires_at: utcMs(p.expiresAt),
  };
}

/** Stored FLOPX price checks for the verifier views: shown next to the verdict, never part of it. */
export function priceEvidence(j: Job) {
  return {
    price_index: {
      source: 'flopx',
      role: 'informational, not part of the verdict',
      quote: j.priceChecks?.quote ?? null,
      pre_funding: j.priceChecks?.pre_funding ?? null,
    },
  };
}

export function buildApi(m: Market, fakeBull?: FakeBull, x402?: X402Routes, x402Chain?: FakeChain, link?: VerifierLink) {
  const routes: Route[] = [];
  const limiter = new StoreLimiter(m);
  const add = (method: string, path: string, h: Handler, opts: { idem?: boolean; status?: number; limited?: boolean } = {}) => {
    const keys: string[] = [];
    const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, h, idem: !!opts.idem, status: opts.status ?? 200, limited: !!opts.limited });
  };
  const n = (v: string | null) => (v === null ? undefined : Number(v));
  const s = (v: string | null) => (v === null ? undefined : v);
  // the same range as the MCP search_offers tool; anything else is refused instead of silently listing nothing
  const limit = (v: string | null) => {
    if (v === null || v === '') return undefined;
    const x = Number(v);
    if (!Number.isInteger(x) || x < 1 || x > 100) throw bad('bad_limit', 'limit must be a whole number from 1 to 100');
    return x;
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
      edge: { trusted: m.d.cfg.trustedEdge, client_ip_from: m.d.cfg.edgeClientIpHeader || 'tcp_peer', client_ip: ip, via_cloudflare: viaCloudflare(req, m.d.cfg.edgeClientIpHeader, m.d.cfg), country: requestCountry(req, m.d.cfg.trustedEdge, m.d.cfg.edgeClientIpHeader, m.d.cfg) },
    };
  });
  // public chain, contract and product parameters (src/api/publicConfig.ts); no secrets
  add('GET', '/v1/config', () => publicConfig(m.d.cfg));
  // the onchain verifier's public record (AttestaRegistry, read-only): verdicts and its seats, fees and subsidy
  add('GET', '/v1/verifier/config', async () => verifierConfig(verdictReads(m, LOCKED.chainId)), { limited: true });
  add('GET', '/v1/verdicts', async ({ query: q }) => listVerdicts(verdictReads(m, LOCKED.chainId), { ...(q.has('limit') ? { limit: Number(q.get('limit')) } : {}), ...(q.get('provider') ? { provider: q.get('provider')! } : {}), ...(q.get('gpu') ? { gpu: q.get('gpu')! } : {}) }), { limited: true });
  add('GET', '/v1/verdicts/:id', async ({ params }) => getVerdict(verdictReads(m, LOCKED.chainId), resolveJobKey(m.d.store, params.id!)), { limited: true });
  add('GET', '/v1/skus', () => ({ skus: m.skus() }));
  add('GET', '/v1/offers', async ({ query: q }) => ({
    offers: await m.offersWithPriceCheck({ sku: s(q.get('sku')) as any, gpus: n(q.get('gpus')), region: s(q.get('region')), trust_class: s(q.get('trust_class')) as any, max_usd_per_hour: s(q.get('max_usd_per_hour')), limit: limit(q.get('limit')) } as any),
  }), { limited: true });
  add('POST', '/v1/quotes', async ({ body }) => m.quoteView(await m.createQuote(body)), { status: 201, limited: true });
  add('GET', '/v1/providers/:id', ({ params }) => m.getProvider(params.id!));
  add('GET', '/v1/receipts/:id', ({ params }) => m.receipt(params.id!));

  // ---------------------------------------------------------------- sign-in with wallet
  // unauthenticated and each challenge is stored: counted against the same per-client budget as the free endpoints
  // purpose "loosen_policy" + changes: a challenge that approves exactly those policy changes (never a sign-in)
  add('POST', '/v1/auth/challenge', ({ body }) => m.challenge(body?.wallet, body?.role === 'provider' ? 'provider' : 'buyer', body?.purpose === 'loosen_policy' ? { changes: body?.changes } : undefined), { limited: true });
  add('POST', '/v1/auth/login', ({ body }) => m.login(body?.nonce, body?.signature, body?.label), { status: 201, limited: true });

  // ---------------------------------------------------------------- buyer spend path (preview mandatory)
  add('POST', '/v1/spend/preview', async ({ body, caller }) => previewView(await m.preview(caller(), body ?? {})), { status: 201, idem: true });
  add('POST', '/v1/jobs/reserve', ({ body, caller }) => m.reserve(caller(), body?.preview_id, body?.quote_id), { status: 201, idem: true });
  add('POST', '/v1/jobs', ({ body, caller }) => m.launch(caller(), body ?? {}), { status: 201, idem: true });
  add('GET', '/v1/jobs', async ({ caller }) => ({ jobs: await m.listJobs(caller()) }));
  add('GET', '/v1/jobs/:id', ({ params, caller }) => m.getJob(caller(), params.id!));
  // the onchain Attesta verifier's record of this job (log-only link): job key and verdict, never acted on
  const buyerJob = (id: string, c: Caller) => {
    const j = m.getJobDoc(id);
    if (!sameAddr(j.buyer, c.key.wallet)) throw notFound('job');
    return j;
  };
  const needLink = () => {
    if (!link) throw conflict('verifier_off', 'the verifier link is off on this server');
    return link;
  };
  add('GET', '/v1/jobs/:id/verifier', async ({ params, caller }) => {
    const j = buyerJob(params.id!, caller());
    return { job_id: j.id, verifier: link ? await link.buyerView(j) : linkView(m.d.store.get<LinkRecord>(LINK_COLL, j.id), LOCKED.chainId), external_evidence: priceEvidence(j) };
  });
  // the buyer's usage report: GPU readings from inside the rental, then the buyer's signed commit (relayed, no gas)
  add('POST', '/v1/jobs/:id/verifier/observation', ({ params, body, caller }) => needLink().buyerObserve(buyerJob(params.id!, caller()), body), { status: 202 });
  add('POST', '/v1/jobs/:id/verifier/commit', ({ params, body, caller }) => needLink().buyerCommit(buyerJob(params.id!, caller()), String(body?.signature ?? '')), { status: 202 });
  add('POST', '/v1/jobs/:id/funded', ({ params, body, caller }) => m.confirmFunded(caller(), params.id!, body ?? {}), { status: 202, idem: true });
  add('POST', '/v1/jobs/:id/close', ({ params, body, caller }) => m.close(caller(), params.id!, body?.preview_id, body?.reason), { status: 202, idem: true });
  add('POST', '/v1/jobs/:id/extend', ({ params, body, caller }) => m.extend(caller(), params.id!, body?.preview_id, Number(body?.extra_hours)), { idem: true });
  // credits list job ids and refunds: only the signed-in wallet may read its own
  add('GET', '/v1/credits', ({ caller }) => m.credits(caller().key.wallet));
  add('GET', '/v1/credits/:wallet', ({ params, caller }) => {
    const me = caller().key.wallet;
    if (!sameAddr(params.wallet!, me)) throw forbidden('not_your_wallet', 'credits are visible only to the wallet they belong to');
    return m.credits(me);
  });
  add('GET', '/v1/policy', ({ caller }) => m.getPolicy(caller().key.wallet));
  add('PUT', '/v1/policy', ({ body, caller }) => m.setPolicy(caller(), body ?? {}));

  // ---------------------------------------------------------------- providers
  add('POST', '/v1/providers/register', ({ body, caller }) => m.registerProvider(caller(), body ?? {}), { status: 201, idem: true });
  add('POST', '/v1/providers/me/bond', ({ body, caller }) => m.confirmBond(caller(), String(body?.agreement_id ?? '')), { idem: true });
  add('POST', '/v1/providers/me/attestation', ({ body, caller }) => m.attestNode(caller(), body?.report, body?.signature));
  add('POST', '/v1/providers/me/heartbeat', ({ body, caller }) => m.heartbeat(caller(), body?.nodes));
  add('POST', '/v1/jobs/:id/attestation', ({ params, body, caller }) => m.attestJob(caller(), params.id!, body?.report, body?.signature));
  add('POST', '/v1/jobs/:id/meters', ({ params, body, caller }) => m.pushMeter(caller(), params.id!, body ?? {}), { status: 202 });
  // the provider's side of the onchain verifier: node record and usage reports (signed by the agent key, relayed)
  const providerJob = (id: string, c: Caller) => {
    const p = m.myProvider(c);
    const j = m.getJobDoc(id);
    if (j.providerId !== p.id) throw notFound('job');
    return j;
  };
  const myNode = (c: Caller, nodeId: unknown) => {
    const p = m.myProvider(c);
    const n = p.nodes.find((x) => x.nodeId === nodeId);
    if (!n) throw notFound('node');
    return { p, n };
  };
  add('GET', '/v1/providers/me/jobs/:id/verifier', async ({ params, caller }) => {
    const j = providerJob(params.id!, caller());
    return { job_id: j.id, verifier: await needLink().providerView(j), external_evidence: priceEvidence(j) };
  });
  add('POST', '/v1/providers/me/jobs/:id/verifier/commit', ({ params, body, caller }) => needLink().providerCommit(providerJob(params.id!, caller()), body?.report, String(body?.signature ?? '')), { status: 202 });
  add('POST', '/v1/providers/me/verifier-node/prepare', ({ body, caller }) => {
    const { p, n } = myNode(caller(), body?.node_id);
    return needLink().nodePrepare(p, n, String(body?.agent ?? ''), String(body?.gpu_name ?? ''), Number(body?.vram_mib));
  });
  add('GET', '/v1/providers/me/verifier-node/:nodeId', ({ params, caller }) => needLink().nodeView(myNode(caller(), params.nodeId).n));
  add('POST', '/v1/providers/me/verifier-node', ({ body, caller }) => {
    const { p, n } = myNode(caller(), body?.node_id);
    return needLink().nodeRegister(p, n, body?.record, String(body?.signature ?? ''));
  }, { status: 202 });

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
    // checked first on every request: with EDGE_SHARED_SECRET set this also strips the secret header
    const fromCloudflare = viaCloudflare(req, m.d.cfg.edgeClientIpHeader, m.d.cfg);
    try {
      if (cloudflareOnly(m.d.cfg) && url.pathname !== '/v1/health' && url.pathname !== '/metrics' && !fromCloudflare) {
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
          return void res.writeHead(204, { 'access-control-allow-methods': 'GET, POST, PUT, OPTIONS', 'access-control-allow-headers': CORS_ALLOW_HEADERS, 'access-control-max-age': '600' }).end();
        }
      }
      // metrics for the operator: off unless METRICS_TOKEN is set, then bearer-protected
      if (req.method === 'GET' && url.pathname === '/metrics') {
        const want = m.d.cfg.metricsToken;
        if (!want || !sameSecret(bearer(req), want) || !m.d.obs) return send(404, { error: { code: 'not_found', message: 'GET /metrics' } });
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
        if (!limiter.allow(clientIp(req, m.d.cfg.trustedEdge, m.d.cfg.edgeClientIpHeader, m.d.cfg))) throw new AppError(429, 'rate_limited', `free requests are limited to ${m.d.cfg.freeRequestsPerMinute}/minute${x402 ? '; POST /x402/v1/quotes is pay-per-call and unlimited' : ''}`);
      };
      if (url.pathname === '/mcp') return await handleMcp(m, req, res, body, freeTier);
      if (x402 && url.pathname.startsWith('/x402/') && (await x402.handle(req, res, url, body, freeTier))) return;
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
      if (route.limited && !limiter.allow(clientIp(req, m.d.cfg.trustedEdge, m.d.cfg.edgeClientIpHeader, m.d.cfg))) {
        return send(429, { error: { code: 'rate_limited', message: `free requests are limited to ${m.d.cfg.freeRequestsPerMinute}/minute${x402 ? '; POST /x402/v1/quotes is pay-per-call and unlimited' : ''}` } });
      }
      const caller = () => ({ key: m.authenticate(bearer(req)), country: requestCountry(req, m.d.cfg.trustedEdge, m.d.cfg.edgeClientIpHeader, m.d.cfg) });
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
        out = await route.h({ req, params, query: url.searchParams, body, caller });
      } catch (e) {
        if (idemKey) m.d.store.delete('idempotency', idemKey); // failed: the same key may be retried
        throw e;
      }
      if (idemKey) m.d.store.put('idempotency', { id: idemKey, at: m.now, status: route.status, payload: JSON.parse(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) });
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

/** Constant-time comparison of a presented secret with the expected one (compares SHA-256 digests). */
export function sameSecret(got: string | undefined, want: string): boolean {
  const d = (s: string) => createHash('sha256').update(s).digest();
  return typeof got === 'string' && timingSafeEqual(d(got), d(want));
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
