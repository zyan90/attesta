// MCP server (Streamable HTTP, stateless) at POST /mcp, built on the official SDK.
// Auth: the same API key as REST (Authorization: Bearer atk_...). Every tool that can spend
// requires a preview_id from preview_spend AND confirm: true — never default-true. No tool
// can send USDG to an arbitrary address; payment transactions are returned unsigned.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { AppError } from '../lib/util.ts';
import type { Caller, Market } from '../engine/market.ts';
import { bearer, previewView } from '../api/server.ts';
import { requestCountry } from '../trust/screening.ts';

const sku = z.enum(['H100', 'H200']);
const trustClass = z.enum(['aggregated', 'bonded_attested', 'confidential']);
const confirm = z.literal(true).describe('Must be true: you have shown the preview to the user (or your policy allows it) and confirm this spend.');

/** `limit` throws a 429 when the client is over the free-tier limit (same bucket as the REST free routes). */
export function buildMcp(m: Market, caller: () => Caller, limit: () => void = () => {}) {
  const server = new McpServer({ name: 'attesta', version: '0.1.0' });
  const run = async (fn: () => unknown) => {
    try {
      const out = await fn();
      return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
    } catch (e) {
      const err = e instanceof AppError ? { code: e.code, message: e.message, details: e.details } : { code: 'internal', message: (e as Error).message };
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: err }) }] };
    }
  };
  // Registered through an untyped shim: the SDK's zod generics exhaust tsc's memory. Inputs are
  // still validated at runtime by the zod shapes below.
  const tool = (name: string, desc: string, shape: Record<string, unknown>, cb: (a: any) => unknown) => (server as any).tool(name, desc, shape, cb);
  // the free, unauthenticated catalogue calls share the REST free-tier limit (no bypass through MCP)
  const limitedTool = (name: string, desc: string, shape: Record<string, unknown>, cb: (a: any) => unknown) =>
    tool(name, desc, shape, (a: any) => {
      try {
        limit();
      } catch (e) {
        return run(() => {
          throw e;
        });
      }
      return cb(a);
    });

  tool('list_skus', 'List the GPU products sold on Attesta (H100 and H200).', {}, () => run(() => m.skus()));
  limitedTool('search_offers', 'Search available, attested GPU offers. Prices are USDG per GPU-hour.', { sku: sku.optional(), gpus: z.number().int().min(1).max(8).optional(), region: z.string().optional(), trust_class: trustClass.optional(), max_usd_per_hour: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }, (a: any) => run(() => m.offers(a as any)));
  limitedTool('create_quote', 'Bind a 60-second quote. Give exactly one of hours or cap_usdg.', { sku, gpus: z.number().int().min(1).max(8), trust_class: trustClass, hours: z.number().positive().optional(), cap_usdg: z.string().optional(), region: z.string().optional(), offer_id: z.string().optional() }, (a: any) => run(() => m.quoteView(m.createQuote(a as any))));
  tool('preview_spend', 'Show exact USDG cost, fees, and remaining caps before any reservation or payment. Must be called and confirmed before reserve_job, launch_job, extend_job, or close_job.', { action: z.enum(['reserve', 'launch', 'extend', 'close']), quote_id: z.string().optional(), job_id: z.string().optional(), extra_hours: z.number().min(0).optional() }, (a: any) => run(async () => previewView(await m.preview(caller(), a as any))));
  tool('reserve_job', 'Hold the quoted GPUs for 5 minutes. Requires a confirmed reserve preview.', { preview_id: z.string(), quote_id: z.string(), confirm }, (a: any) => run(() => m.reserve(caller(), a.preview_id, a.quote_id)));
  tool('launch_job', 'Launch a job. Returns unsigned Bull transactions (fee stream + first interval) for your wallet to sign and send. Requires a confirmed launch preview.', { preview_id: z.string(), quote_id: z.string(), image: z.string().optional(), command: z.string().optional(), confirm }, (a: any) => run(() => m.launch(caller(), { preview_id: a.preview_id, quote_id: a.quote_id, workload: { ...(a.image ? { image: a.image } : {}), ...(a.command ? { command: a.command } : {}) } })));
  tool('submit_payment', 'After sending a stream transaction, report the stream id (from the StreamCreated event). Attesta confirms it on chain via Bull before marking it funded.', { job_id: z.string(), stream_key: z.string(), stream_id: z.string(), tx_hashes: z.array(z.string()).optional() }, (a: any) => run(() => m.confirmFunded(caller(), a.job_id, { stream_key: a.stream_key, stream_id: a.stream_id, ...(a.tx_hashes ? { tx_hashes: a.tx_hashes } : {}) })));
  tool('get_job', 'Job status, current interval, and next_actions (transactions to fund or cancel).', { job_id: z.string() }, (a: any) => run(() => m.getJob(caller(), a.job_id)));
  tool('list_jobs', 'List your jobs.', {}, () => run(() => m.listJobs(caller())));
  tool('close_job', 'Stop a job now. Streams are paused immediately; next_actions returns the cancel transactions that refund unvested USDG. Requires a confirmed close preview.', { preview_id: z.string(), job_id: z.string(), reason: z.string().optional(), confirm }, (a: any) => run(() => m.close(caller(), a.job_id, a.preview_id, a.reason)));
  tool('extend_job', 'Add hours to a running job under the same caps. Requires a confirmed extend preview.', { preview_id: z.string(), job_id: z.string(), extra_hours: z.number().positive(), confirm }, (a: any) => run(() => m.extend(caller(), a.job_id, a.preview_id, a.extra_hours)));
  tool('get_receipt', 'Public receipt: Bull streams, attestation, signed meters, and every panel vote.', { job_id: z.string() }, (a: any) => run(() => m.receipt(a.job_id)));
  tool('get_policy', 'Your spend policy.', {}, () => run(() => m.getPolicy(caller().key.wallet)));
  tool('set_policy', 'Tighten your spend policy (loosening needs a human wallet sign-in over REST).', { hourly_cap_usdg: z.string().optional(), session_cap_usdg: z.string().optional(), daily_cap_usdg: z.string().optional(), max_hours_per_job: z.number().positive().optional(), allow_trust_classes: z.array(trustClass).optional() }, (a: any) =>
    run(() =>
      m.setPolicy(caller(), {
        ...(a.hourly_cap_usdg ? { hourlyCapUsdg: a.hourly_cap_usdg } : {}),
        ...(a.session_cap_usdg ? { sessionCapUsdg: a.session_cap_usdg } : {}),
        ...(a.daily_cap_usdg ? { dailyCapUsdg: a.daily_cap_usdg } : {}),
        ...(a.max_hours_per_job ? { maxHoursPerJob: a.max_hours_per_job } : {}),
        ...(a.allow_trust_classes ? { allowTrustClasses: a.allow_trust_classes } : {}),
      }),
    ),
  );
  tool('list_credits', 'Credits banked to your wallet (e.g. after a failed provision).', {}, () => run(() => m.credits(caller().key.wallet)));
  return server;
}

export async function handleMcp(m: Market, req: IncomingMessage, res: ServerResponse, body: unknown, limit: () => void = () => {}) {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: POST only)' }, id: null }));
    return;
  }
  let counted = false;
  const caller = () => {
    const c = { key: m.authenticate(bearer(req)), country: requestCountry(req, m.d.cfg.trustedEdge, m.d.cfg.edgeClientIpHeader) };
    if (!counted) {
      counted = true;
      m.limitWallet(c.key.wallet, 'req', m.d.cfg.walletRequestsPerMinute, 60_000, `signed-in requests are limited to ${m.d.cfg.walletRequestsPerMinute}/minute per wallet`);
    }
    return c;
  };
  const server = buildMcp(m, caller, limit);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
