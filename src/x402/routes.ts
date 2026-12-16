// x402 paid routes (brief §5.12): pay-per-call, no account. The payer's wallet is the identity.
//   POST /x402/v1/quotes        paid quote (same body as POST /v1/quotes; free quotes are rate-limited)
//   POST /x402/v1/holds         paid 5-minute GPU hold bound to the payer's wallet
//   GET  /x402/discovery/resources  x402 discovery listing (spec §8.1) for Bazaar / agentic.market
// Job escrow, streams, bonds and disputes never go through x402: they stay on Bull.
//
// Order per request: validate and prepare (no money moves) -> verify payment -> settle on chain ->
// fulfil. A request that cannot be fulfilled fails before the buyer pays.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { LOCKED } from '../config.ts';
import { toRaw } from '../lib/money.ts';
import { AppError, bad } from '../lib/util.ts';
import type { Market } from '../engine/market.ts';
import { requestCountry } from '../trust/screening.ts';
import type { Facilitator } from './facilitator.ts';
import { H, X402, X402_VERSION, b64, unb64, type PaymentPayload, type PaymentRequired, type PaymentRequirements } from './protocol.ts';

export interface X402Config {
  mode: 'off' | 'fake' | 'http';
  facilitatorKey: string;
  /** env | turnkey:<org>@<0xaddress> | aws-kms:<key>@<0xaddress>; required for X402_MODE=http */
  facilitatorSigner: string;
  quotePriceUsdg: string;
  holdPriceUsdg: string;
  maxTimeoutSeconds: number;
}

interface PaidRoute {
  method: 'POST';
  path: string;
  priceUsdg: () => string;
  description: string;
  bazaar: { body: Record<string, unknown>; output: Record<string, unknown> };
  /** Validate the request and return the fulfilment step. Throws a 4xx before any payment. */
  prepare(body: any, m: Market): Promise<(payer: string) => Promise<unknown>>;
}

export class X402Routes {
  m: Market;
  f: Facilitator;
  cfg: X402Config;
  payTo: string;
  publicBaseUrl: string;
  routes: PaidRoute[];
  constructor(m: Market, f: Facilitator, cfg: X402Config, payTo: string, publicBaseUrl: string) {
    this.m = m;
    this.f = f;
    this.cfg = cfg;
    this.payTo = payTo;
    this.publicBaseUrl = publicBaseUrl.replace(/\/$/, '');
    toRaw(cfg.quotePriceUsdg);
    toRaw(cfg.holdPriceUsdg);
    this.routes = [
      {
        method: 'POST',
        path: '/x402/v1/quotes',
        priceUsdg: () => cfg.quotePriceUsdg,
        description: `Attesta: bind a 60-second quote for attested ${LOCKED.skus.join('/')} GPU time, paid in USDG`,
        bazaar: { body: { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 }, output: { quote_id: 'qt_…', line_items: { totalUsdg: '12.36' }, max_exposure_usdg: '0.515' } },
        prepare: async (body, mk) => {
          // validate only: nothing is stored until the payment has settled
          mk.buildQuote(body ?? {});
          return async (payer) => ({ ...mk.quoteView(await mk.createQuote(body ?? {})), paid_by: payer });
        },
      },
      {
        method: 'POST',
        path: '/x402/v1/holds',
        priceUsdg: () => cfg.holdPriceUsdg,
        description: 'Attesta: hold the GPUs of a quote for 5 minutes for your wallet (launch with reserve_id)',
        bazaar: { body: { quote_id: 'qt_…' }, output: { reserve_id: 'qt_…', held_for: '0x…', expires_at: '2026-01-01T00:05:00Z' } },
        prepare: async (body, mk) => {
          const quoteId = body?.quote_id;
          if (typeof quoteId !== 'string') throw bad('quote_required', 'quote_id is required');
          mk.checkHoldable(quoteId);
          return async (payer) => mk.holdForWallet(quoteId, payer);
        },
      },
    ];
  }

  requirements(r: PaidRoute): PaymentRequirements {
    return {
      scheme: 'exact',
      network: X402.network,
      amount: toRaw(r.priceUsdg()).toString(),
      asset: X402.asset,
      payTo: this.payTo,
      maxTimeoutSeconds: this.cfg.maxTimeoutSeconds,
      extra: { assetTransferMethod: 'permit2', name: X402.assetName, version: X402.assetVersion },
    };
  }

  paymentRequired(r: PaidRoute, error?: string): PaymentRequired {
    return {
      x402Version: X402_VERSION,
      ...(error ? { error } : {}),
      resource: { url: this.publicBaseUrl + r.path, description: r.description, mimeType: 'application/json', serviceName: 'Attesta', tags: ['gpu', 'compute', 'h100', 'usdg'] },
      accepts: [this.requirements(r)],
      extensions: {
        bazaar: {
          info: { input: { type: 'http', method: 'POST', bodyType: 'json', body: r.bazaar.body }, output: { type: 'json', example: r.bazaar.output } },
        },
      },
    };
  }

  discovery(query: URLSearchParams) {
    const limit = Math.min(100, Math.max(1, Number(query.get('limit') ?? 20) || 20));
    const offset = Math.max(0, Number(query.get('offset') ?? 0) || 0);
    let items = this.routes.map((r) => ({ resource: this.publicBaseUrl + r.path, type: 'http', x402Version: X402_VERSION, accepts: [this.requirements(r)], lastUpdated: new Date(this.m.now).toISOString(), extensions: this.paymentRequired(r).extensions }));
    const network = query.get('network');
    if (network) items = items.filter((i) => i.accepts.some((a) => a.network === network));
    const scheme = query.get('scheme');
    if (scheme) items = items.filter((i) => i.accepts.some((a) => a.scheme === scheme));
    return { x402Version: X402_VERSION, items: items.slice(offset, offset + limit), pagination: { limit, offset, total: items.length } };
  }

  /**
   * Returns true if it handled the request. `freeTier` (throws 429) is applied to every request without a
   * PAYMENT-SIGNATURE: unpaid calls share the free-tier budget; paid calls stay unlimited.
   */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, body: unknown, freeTier?: () => void): Promise<boolean> {
    // Date = the facilitator's authoritative time (chain time when live): clients sign against it
    const date = new Date((await this.f.time()) * 1000).toUTCString();
    const json = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', date, 'access-control-expose-headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, Date', ...headers });
      res.end(JSON.stringify(payload));
    };
    if (req.method === 'GET' && url.pathname === '/x402/discovery/resources') {
      json(200, this.discovery(url.searchParams));
      return true;
    }
    const route = this.routes.find((r) => r.path === url.pathname);
    if (!route) return false;
    if (req.method !== route.method) {
      json(405, { error: { code: 'method_not_allowed', message: `${req.method} ${url.pathname}` } });
      return true;
    }
    try {
      const header = req.headers[H.signature];
      const paying = typeof header === 'string' && !!header;
      if (!paying) freeTier?.();
      // 1. validate and prepare: a request we cannot serve fails before any payment
      const fulfil = await route.prepare(body, this.m);
      if (!paying) {
        const pr = this.paymentRequired(route, 'PAYMENT-SIGNATURE header is required');
        json(402, pr, { 'PAYMENT-REQUIRED': b64(pr) });
        return true;
      }
      let payload: PaymentPayload;
      try {
        payload = unb64<PaymentPayload>(header);
      } catch {
        json(400, { error: { code: 'invalid_payload', message: 'PAYMENT-SIGNATURE is not base64 JSON' } });
        return true;
      }
      // 2. verify
      const req2 = this.requirements(route);
      const v = await this.f.verify(payload, req2);
      if (!v.isValid) {
        if (v.status === 412) {
          json(412, { error: { code: 'PERMIT2_ALLOWANCE_REQUIRED', message: `approve Permit2 (${X402.permit2}) to spend USDG once, then retry`, payer: v.payer } });
        } else {
          const pr = this.paymentRequired(route, v.invalidReason);
          json(402, pr, { 'PAYMENT-REQUIRED': b64(pr) });
        }
        return true;
      }
      // 2b. screen the payer and the request region before taking any money (fail closed)
      const sc = await this.m.screenBuyer(v.payer!, requestCountry(req, this.m.d.cfg.trustedEdge, this.m.d.cfg.edgeClientIpHeader, this.m.d.cfg));
      if (sc.sanctioned || sc.geoBlocked) {
        json(403, { error: sc.sanctioned ? { code: 'sanctions_blocked', message: 'wallet failed sanctions screening; no payment was taken' } : { code: 'geo_blocked', message: 'request region is blocked or unknown; no payment was taken' } });
        return true;
      }
      // 3. settle on chain before serving
      const s = await this.f.settle(payload);
      if (!s.success && s.errorReason === 'settlement_pending' && s.transaction) {
        // broadcast but not confirmed in time: it may still be mined, so keep it for a refund check
        this.m.d.store.put('x402_unfulfilled', { id: s.transaction, payer: v.payer, path: route.path, amount: req2.amount, error: 'settlement pending: not confirmed in time; not fulfilled', pending: true, at: this.m.now });
        this.m.log(`x402 settlement pending, not fulfilled ${s.transaction}: recorded for a refund check`);
        json(402, { error: { code: s.errorReason, message: `payment ${s.transaction} was not confirmed in time; nothing was served and it is recorded for a refund if it is mined`, transaction: s.transaction } }, { 'PAYMENT-RESPONSE': b64(s) });
        return true;
      }
      if (!s.success) {
        json(402, { error: { code: s.errorReason, message: 'payment settlement failed', transaction: s.transaction } }, { 'PAYMENT-RESPONSE': b64(s) });
        return true;
      }
      // 4. fulfil
      try {
        const out = await fulfil(v.payer!);
        json(200, out, { 'PAYMENT-RESPONSE': b64(s) });
      } catch (e) {
        // paid but could not fulfil (e.g. inventory taken in the meantime): record it for a refund
        this.m.d.store.put('x402_unfulfilled', { id: s.transaction, payer: v.payer, path: route.path, amount: req2.amount, error: (e as Error).message, at: this.m.now });
        this.m.log(`x402 paid but unfulfilled ${s.transaction}: ${(e as Error).message}`);
        const err = e instanceof AppError ? e : new AppError(500, 'internal', 'internal error');
        json(err.status, { error: { code: err.code, message: `${err.message} (payment ${s.transaction} recorded for refund)` } }, { 'PAYMENT-RESPONSE': b64(s) });
      }
    } catch (e) {
      if (e instanceof AppError) json(e.status, { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } });
      else {
        this.m.log(`x402 error: ${(e as Error).stack}`);
        json(500, { error: { code: 'internal', message: 'internal error' } });
      }
    }
    return true;
  }
}
