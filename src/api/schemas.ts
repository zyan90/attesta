// Request schemas for every REST route (body, query, path params). Checked before a handler runs; a
// failure is one consistent 400: { error: { code: "invalid_request", message, details: { issues } } }.
// Shapes and limits follow what the engine accepts; the engine keeps its own checks as a second line
// (MCP, x402 and the worker call it directly). Money stays a decimal string here: the engine's exact
// USDG parser (toRaw) decides, so a malformed amount still answers `bad_amount`.
import { z } from 'zod';
import { LOCKED } from '../config.ts';
import { AppError } from '../lib/util.ts';

const id = z.string().min(1).max(200);
// preview and quote ids: the engine answers missing ones with its own codes (preview_required, quote_required)
const ref = z.string().max(200).optional();
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address');
const money = z.string().min(1).max(40);
const sku = z.enum(LOCKED.skus);
const trustClass = z.enum(LOCKED.trustClasses);
const gpus = z.number().int().min(1).max(LOCKED.maxGpus);
const hex = z.string().max(20_000);
const none = z.object({});

/** Query values arrive as strings: numbers are coerced, empty strings are treated as absent. */
const qNum = (s: z.ZodNumber) => z.preprocess((v) => (v === '' || v === undefined ? undefined : Number(v)), s.optional());
const qStr = (max = 100) => z.preprocess((v) => (v === '' ? undefined : v), z.string().max(max).optional());

const attestationReport = z.object({
  node_id: id,
  platform: z.enum(['gpu', 'platform', 'tdx', 'sev_snp', 'nvidia_cc', 'akash_lease']),
  gpu_uuids: z.array(z.string().min(1).max(100)).min(1).max(LOCKED.maxGpus),
  measurement: z.string().min(1).max(200),
  nonce: z.string().min(1).max(200),
  evidence: z.string().max(200_000).optional(),
  issued_at: z.number().int().nonnegative(),
});

// job and interval decide whether a meter is accepted at all (interval_not_open first); the measured
// fields are typed when present and judged by the panel (a missing one fails verification, not here)
const meter = z.object({
  job_id: id,
  interval_index: z.number().int().nonnegative(),
  interval_start: z.number().int().nonnegative().optional(),
  interval_end: z.number().int().nonnegative().optional(),
  gpu_uuids: z.array(z.string().min(1).max(100)).max(LOCKED.maxGpus).optional(),
  gpu_model: z.string().max(100).optional(),
  utilization_sm_avg: z.number().optional(),
  hbm_used_avg: z.number().optional(),
  power_avg_w: z.number().optional(),
  ecc_uncorrected: z.number().int().nonnegative().optional(),
  health: z.enum(['pass', 'warn', 'fail']).optional(),
  attestation_quote_hash: z.string().max(200).optional(),
  nonce: z.string().min(1).max(200).optional(),
});

const bullStep = z.object({
  name: z.string().max(50),
  transaction: z.object({ chainId: z.number(), from: z.string(), to: z.string(), value: z.union([z.string(), z.number()]), data: hex }).loose(),
});

export interface RouteSchema {
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
  /** error code for this route's 400s when clients already rely on one (default invalid_request) */
  code?: string;
}

/** Keyed by "METHOD path" exactly as registered in server.ts; every route must have an entry (tested). */
export const ROUTE_SCHEMAS: Record<string, RouteSchema> = {
  'GET /v1/health': { query: none },
  'GET /v1/config': { query: none },
  'GET /v1/skus': { query: none },
  'GET /v1/offers': {
    query: z.object({ sku: z.preprocess((v) => (v === '' ? undefined : v), sku.optional()), gpus: qNum(gpus), region: qStr(64), trust_class: z.preprocess((v) => (v === '' ? undefined : v), trustClass.optional()), max_usd_per_hour: qStr(40), limit: qNum(z.number().int().min(1).max(100)) }),
  },
  'POST /v1/quotes': {
    body: z
      .object({ sku, gpus, trust_class: trustClass, hours: z.number().positive().optional(), cap_usdg: money.optional(), region: z.string().min(1).max(64).optional(), offer_id: id.optional() })
      .refine((b) => (b.hours === undefined) !== (b.cap_usdg === undefined), { message: 'give exactly one of hours or cap_usdg', path: ['hours'] }),
  },
  'GET /v1/providers/:id': { params: z.object({ id }) },
  'GET /v1/receipts/:id': { params: z.object({ id }) },
  'GET /v1/credits/:wallet': { params: z.object({ wallet: address }) },
  'POST /v1/auth/challenge': { body: z.object({ wallet: address, role: z.enum(['buyer', 'provider']).optional() }) },
  'POST /v1/auth/login': { body: z.object({ nonce: z.string().min(1).max(200), signature: z.string().regex(/^0x[0-9a-fA-F]+$/, 'must be a 0x signature').max(1000), label: z.string().max(100).optional() }) },
  'POST /v1/spend/preview': { body: z.object({ action: z.enum(['reserve', 'launch', 'extend', 'close']), quote_id: ref, job_id: ref, extra_hours: z.number().min(0).optional() }) },
  'POST /v1/jobs/reserve': { body: z.object({ preview_id: ref, quote_id: ref }) },
  'POST /v1/jobs': {
    body: z.object({
      preview_id: ref,
      quote_id: ref,
      reserve_id: ref,
      workload: z.object({ image: z.string().max(200).optional(), command: z.string().max(2000).optional(), ports: z.array(z.number().int().min(1).max(65535)).max(5).optional() }).optional(),
    }),
  },
  'GET /v1/jobs': { query: none },
  'GET /v1/jobs/:id': { params: z.object({ id }) },
  'POST /v1/jobs/:id/funded': { params: z.object({ id }), body: z.object({ stream_key: z.string().min(1).max(100), stream_id: z.string().min(1).max(80), tx_hashes: z.array(z.string().max(100)).max(10).optional() }) },
  'POST /v1/jobs/:id/close': { params: z.object({ id }), body: z.object({ preview_id: ref, reason: z.string().max(500).optional() }) },
  'POST /v1/jobs/:id/extend': { params: z.object({ id }), body: z.object({ preview_id: ref, extra_hours: z.number().positive() }) },
  'GET /v1/policy': { query: none },
  'PUT /v1/policy': {
    code: 'bad_policy',
    body: z.object({
      hourlyCapUsdg: money.optional(),
      sessionCapUsdg: money.optional(),
      dailyCapUsdg: money.optional(),
      maxUsdgPerJob: money.optional(),
      maxHoursPerJob: z.number().positive().optional(),
      maxMutationsPerHour: z.number().int().positive().optional(),
      allowTrustClasses: z.array(trustClass).optional(),
      allowSkus: z.array(sku).optional(),
      reauth: z.object({ nonce: z.string().min(1).max(200), signature: z.string().min(1).max(1000) }).optional(),
    }),
  },
  'POST /v1/providers/register': {
    body: z.object({
      payout_wallet: address,
      agent_key: address,
      trust_class: trustClass,
      region: z.string().min(1).max(64),
      nodes: z.array(z.object({ node_id: z.string().min(1).max(100), sku, gpus, gpu_uuids: z.array(z.string().min(1).max(100)).min(1).max(LOCKED.maxGpus), price_net_usdg_per_gpu_hour: money, measurement: z.string().min(1).max(200) })).min(1).max(64),
    }),
  },
  'POST /v1/providers/me/bond': { body: z.object({ agreement_id: z.string().min(1).max(100) }) },
  'POST /v1/providers/me/attestation': { body: z.object({ report: attestationReport, signature: z.string().min(1).max(1000) }) },
  'POST /v1/providers/me/heartbeat': { body: z.object({ nodes: z.array(z.object({ node_id: z.string().min(1).max(100), available: z.boolean().optional(), price_net_usdg_per_gpu_hour: money.optional() })).max(64).optional() }) },
  'POST /v1/jobs/:id/attestation': { params: z.object({ id }), body: z.object({ report: attestationReport, signature: z.string().min(1).max(1000) }) },
  'POST /v1/jobs/:id/meters': { params: z.object({ id }), body: z.object({ meter, signature: z.string().min(1).max(1000) }) },
  // local dev only (BULL_MODE=fake / X402_MODE=fake)
  'POST /dev/wallet/send-stream': { body: z.object({ steps: z.array(bullStep).min(1).max(5) }) },
  'POST /dev/wallet/cancel-stream': { body: z.object({ stream_id: z.string().min(1).max(80), from: address }) },
  'POST /dev/wallet/send-bond': { body: z.object({ ref: z.string().min(1).max(200) }) },
  'POST /dev/x402/fund': { body: z.object({ address, amount_usdg: money.optional(), approve_permit2: z.boolean().optional() }) },
};

/** Parse one part of a request, or throw the consistent 400. */
export function check<T>(schema: z.ZodType<T> | undefined, value: unknown, where: 'body' | 'query' | 'params', code = 'invalid_request'): T {
  if (!schema) return value as T;
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const issues = r.error.issues.map((i) => ({ path: [where, ...i.path.map(String)].join('.'), message: i.message }));
  throw new AppError(400, code, `${issues[0]!.path}: ${issues[0]!.message}`, { issues });
}
