// MCP server (Streamable HTTP, stateless) at POST /mcp, built on the official SDK.
// Auth: the same API key as REST (Authorization: Bearer atk_...). Every tool that can spend
// requires a preview_id from preview_spend AND confirm: true — never default-true. No tool
// can send USDG to an arbitrary address; payment transactions are returned unsigned.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { AppError } from '../lib/util.ts';
import { LOCKED, skuList } from '../config.ts';
import type { Sku } from '../domain/types.ts';
import type { Caller, Market } from '../engine/market.ts';
import { bearer, previewView } from '../api/server.ts';
import { requestCountry } from '../trust/screening.ts';
import { publicConfig } from '../api/publicConfig.ts';
import { getVerdict, listVerdicts, resolveJobKey, verdictReads, verifierConfig } from '../verifierLink/verdicts.ts';

const sku = z.enum(LOCKED.skus as readonly Sku[] as [Sku, ...Sku[]]);
const trustClass = z.enum(['aggregated', 'bonded_attested', 'confidential']);
const confirm = z.literal(true).describe('Must be true: you have shown the preview to the user (or your policy allows it) and confirm this spend.');

/** `limit` throws a 429 when the client is over the free-tier limit (same bucket as the REST free routes). */
export function buildMcp(m: Market, caller: () => Caller, limit: () => void = () => {}) {
  const server = new McpServer(
    { name: 'attesta', version: '0.1.0' },
    {
      instructions:
        'Attesta verifies GPU compute on Robinhood Chain. Each rental is judged by the onchain AttestaRegistry: the provider and buyer commit usage reports, reveal them, and the registry finalizes a verdict (Match, Mismatch or Insufficient Evidence) that anyone can recompute. Use get_verdict, list_verdicts and get_verifier_config to read that record. Rentals come second: list_skus, search_offers and create_quote are free; reserving, launching, extending or closing a job needs an API key, a preview_spend first and confirm: true. Payments are Timotheia streams in USDG that your wallet signs; no tool can move funds. Attesta settles only on Robinhood Chain (4663) in USDG: if your funds are on Base (8453), first bridge them to your own address on Robinhood Chain with the Timotheia bridge (POST https://api.timotheia.com/api/v1/bridge/quote with fromChain base, toChain robinhood, asset stable; sign the returned steps on Base; poll GET https://api.timotheia.com/api/v1/bridge/status?id=<quote id> at most every 10 seconds until confirmed). Attesta never bridges or holds funds.',
    },
  );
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
  // Every tool carries a title and MCP annotations: read-only tools say so; tools that change state say
  // whether they can undo or remove something (destructiveHint) and whether a repeat call changes nothing more.
  /** The signed-in wallet when the request carries an API key, else undefined (free tools work without one). */
  const optionalWallet = () => {
    try {
      return caller().key.wallet;
    } catch {
      return undefined;
    }
  };
  type Hints = { title: string; readOnly?: boolean; destructive?: boolean; idempotent?: boolean; openWorld?: boolean };
  const tool = (name: string, h: Hints, desc: string, shape: Record<string, unknown>, cb: (a: any) => unknown) =>
    (server as any).registerTool(
      name,
      {
        title: h.title,
        description: desc,
        inputSchema: shape,
        annotations: { title: h.title, readOnlyHint: !!h.readOnly, destructiveHint: h.readOnly ? false : !!h.destructive, idempotentHint: h.readOnly ? true : !!h.idempotent, openWorldHint: !!h.openWorld },
      },
      cb,
    );
  // the free, unauthenticated catalogue calls share the REST free-tier limit (no bypass through MCP)
  const limitedTool = (name: string, h: Hints, desc: string, shape: Record<string, unknown>, cb: (a: any) => unknown) =>
    tool(name, h, desc, shape, (a: any) => {
      try {
        limit();
      } catch (e) {
        return run(() => {
          throw e;
        });
      }
      return cb(a);
    });

  // verification first: the onchain record of each rental, readable by anyone
  const reads = () => verdictReads(m, LOCKED.chainId);
  limitedTool('get_verdict', { title: 'Get a GPU verdict', readOnly: true, openWorld: true }, 'Verification: the onchain verdict for one rental, read from AttestaRegistry on Robinhood Chain: Match, Mismatch or Insufficient Evidence, the result for every field, whether the provider and buyer committed and revealed their usage reports, and the transaction hashes. Give an Attesta job id (job_…) or the registry job key (0x…). No key needed.', { id: z.string().describe('Attesta job id (job_…) or 0x job key') }, (a: any) => run(() => getVerdict(reads(), resolveJobKey(m.d.store, a.id))));
  limitedTool('list_verdicts', { title: 'List recent verdicts', readOnly: true, openWorld: true }, 'Verification: recent finalized verdicts from AttestaRegistry, newest first, optionally for one provider (its node agent address) or one GPU (e.g. H100). No key needed.', { limit: z.number().int().min(1).max(100).optional(), provider: z.string().optional().describe('node agent 0x address'), gpu: z.string().optional().describe('GPU product, e.g. H100') }, (a: any) => run(() => listVerdicts(reads(), a)));
  limitedTool('get_verifier_config', { title: 'Get verifier configuration', readOnly: true, openWorld: true }, "Verification: the verifier as deployed on Robinhood Chain: contract addresses, validator seats, fees in ATTESTA, how the subsidy splits the base fee, and the vault balance; plus this marketplace's chain, panel and fee tiers (GET /v1/config). No key needed.", {}, () => run(async () => ({ marketplace: publicConfig(m.d.cfg), verifier: await verifierConfig(reads()) })));

  // rentals
  tool('list_skus', { title: 'List GPU products', readOnly: true }, `List the GPU products sold on Attesta (${skuList()}).`, {}, () => run(() => m.skus()));
  limitedTool('search_offers', { title: 'Search GPU offers', readOnly: true, openWorld: true }, 'Search available, attested GPU offers. Prices are USDG per GPU-hour.', { sku: sku.optional(), gpus: z.number().int().min(1).max(8).optional(), region: z.string().optional(), trust_class: trustClass.optional(), max_usd_per_hour: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }, (a: any) => run(() => m.offersWithPriceCheck(a as any)));
  limitedTool('create_quote', { title: 'Create a quote' }, 'Bind a 60-second quote. Give exactly one of hours or cap_usdg.', { sku, gpus: z.number().int().min(1).max(8), trust_class: trustClass, hours: z.number().positive().optional(), cap_usdg: z.string().optional(), region: z.string().optional(), offer_id: z.string().optional() }, (a: any) => run(async () => m.quoteView(await m.createQuote(a as any))));
  limitedTool('price_check', { title: 'Check a price against the FLOPX index', readOnly: true, openWorld: true }, 'Compare a GPU price with the FLOPX GPU price index: give sku and price_per_gpu_hour (USDG, Attesta fee included), or an offer_id to check that offer. status is fair, above_index (more than tolerance_pct above the index), unavailable or skipped; flopx_verdict is the FLOPX ranking among listed offers, for information. Never part of a verifier verdict. No key needed.', { sku, price_per_gpu_hour: z.union([z.number().positive(), z.string()]).optional(), offer_id: z.string().optional(), gpu_interface: z.enum(['sxm', 'pcie', 'nvl']).optional().describe('form factor for a price: an H100 PCIe or NVL has its own index (default SXM); an offer_id uses the offer\'s') }, (a: any) => run(() => m.priceCheckFor(a, optionalWallet())));
  tool('preview_spend', { title: 'Preview a spend' }, 'Show exact USDG cost, fees, and remaining caps before any reservation or payment. Must be called and confirmed before reserve_job, launch_job, extend_job, or close_job.', { action: z.enum(['reserve', 'launch', 'extend', 'close']), quote_id: z.string().optional(), job_id: z.string().optional(), extra_hours: z.number().min(0).optional() }, (a: any) => run(async () => previewView(await m.preview(caller(), a as any))));
  tool('reserve_job', { title: 'Reserve GPUs', openWorld: true }, 'Hold the quoted GPUs for 5 minutes. Requires a confirmed reserve preview.', { preview_id: z.string(), quote_id: z.string(), confirm }, (a: any) => run(() => m.reserve(caller(), a.preview_id, a.quote_id)));
  tool('launch_job', { title: 'Rent GPUs (launch a job)', openWorld: true }, 'Launch a job. Returns unsigned Timotheia transactions (fee stream + first interval) for your wallet to sign and send. Requires a confirmed launch preview.', { preview_id: z.string(), quote_id: z.string(), image: z.string().optional(), command: z.string().optional(), confirm }, (a: any) => run(() => m.launch(caller(), { preview_id: a.preview_id, quote_id: a.quote_id, workload: { ...(a.image ? { image: a.image } : {}), ...(a.command ? { command: a.command } : {}) } })));
  tool('submit_payment', { title: 'Report a payment stream', idempotent: true, openWorld: true }, 'After sending a stream transaction, report the stream id (from the StreamCreated event). Attesta confirms it on chain via Timotheia before marking it funded.', { job_id: z.string(), stream_key: z.string(), stream_id: z.string(), tx_hashes: z.array(z.string()).optional() }, (a: any) => run(() => m.confirmFunded(caller(), a.job_id, { stream_key: a.stream_key, stream_id: a.stream_id, ...(a.tx_hashes ? { tx_hashes: a.tx_hashes } : {}) })));
  tool('get_job', { title: 'Get a job', readOnly: true }, 'Job status, current interval, and next_actions (transactions to fund or cancel).', { job_id: z.string() }, (a: any) => run(() => m.getJob(caller(), a.job_id)));
  tool('list_jobs', { title: 'List your jobs', readOnly: true }, 'List your jobs.', {}, () => run(() => m.listJobs(caller())));
  tool('close_job', { title: 'Stop a job', destructive: true, openWorld: true }, 'Stop a job now. Streams are paused immediately; next_actions returns the cancel transactions that refund unvested USDG. Requires a confirmed close preview.', { preview_id: z.string(), job_id: z.string(), reason: z.string().optional(), confirm }, (a: any) => run(() => m.close(caller(), a.job_id, a.preview_id, a.reason)));
  tool('extend_job', { title: 'Extend a job', openWorld: true }, 'Add hours to a running job under the same caps. Requires a confirmed extend preview.', { preview_id: z.string(), job_id: z.string(), extra_hours: z.number().positive(), confirm }, (a: any) => run(() => m.extend(caller(), a.job_id, a.preview_id, a.extra_hours)));
  tool('get_receipt', { title: 'Get a job receipt', readOnly: true }, 'Public receipt: Timotheia streams, attestation, signed meters, and every panel vote.', { job_id: z.string() }, (a: any) => run(() => m.receipt(a.job_id)));
  tool('get_policy', { title: 'Get your spend policy', readOnly: true }, 'Your spend policy.', {}, () => run(() => m.getPolicy(caller().key.wallet)));
  tool('set_policy', { title: 'Tighten your spend policy', destructive: true, idempotent: true }, 'Tighten your spend policy (loosening needs a human wallet sign-in over REST). price_check: off | flag | block (block refuses a launch priced more than price_tolerance_pct above the FLOPX index, or with no index reading); moving towards block or lowering the tolerance is tightening.', { hourly_cap_usdg: z.string().optional(), session_cap_usdg: z.string().optional(), daily_cap_usdg: z.string().optional(), max_hours_per_job: z.number().positive().optional(), allow_trust_classes: z.array(trustClass).optional(), price_check: z.enum(['off', 'flag', 'block']).optional(), price_tolerance_pct: z.number().min(0).max(100).optional() }, (a: any) =>
    run(() =>
      m.setPolicy(caller(), {
        ...(a.hourly_cap_usdg ? { hourlyCapUsdg: a.hourly_cap_usdg } : {}),
        ...(a.session_cap_usdg ? { sessionCapUsdg: a.session_cap_usdg } : {}),
        ...(a.daily_cap_usdg ? { dailyCapUsdg: a.daily_cap_usdg } : {}),
        ...(a.max_hours_per_job ? { maxHoursPerJob: a.max_hours_per_job } : {}),
        ...(a.allow_trust_classes ? { allowTrustClasses: a.allow_trust_classes } : {}),
        ...(a.price_check ? { priceCheck: a.price_check } : {}),
        ...(a.price_tolerance_pct !== undefined ? { priceTolerancePct: a.price_tolerance_pct } : {}),
      }),
    ),
  );
  tool('list_credits', { title: 'List your credits', readOnly: true }, 'Credits owed to your wallet for compute that was not delivered (a failed provision or interval). Attesta pays them back in USDG from its treasury; each shows open or paid with the payout transaction.', {}, () => run(() => m.credits(caller().key.wallet)));
  return server;
}

export async function handleMcp(m: Market, req: IncomingMessage, res: ServerResponse, body: unknown, limit: () => void = () => {}) {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: POST only)' }, id: null }));
    return;
  }
  const caller = () => ({ key: m.authenticate(bearer(req)), country: requestCountry(req, m.d.cfg.trustedEdge, m.d.cfg.edgeClientIpHeader, m.d.cfg) });
  const server = buildMcp(m, caller, limit);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
