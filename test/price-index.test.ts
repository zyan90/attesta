// FLOPX price check: the client (timeout, strict shape, cache, fallback), the fair/above rule, the
// off | flag | block policy setting, the checks stored on quotes and jobs, and the verifier views,
// where the check is shown as evidence and never touches the verdict. Runs against a fake FLOPX server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { world, launch, type World } from './helpers.ts';
import { FLOPX_GPU, FlopxIndex, flopxGpu, gpuInterfaceOf, judge, parseCheck, perGpuHour, priceKey, rebase, STALE_MS } from '../src/priceIndex/flopx.ts';
import { defaultPolicy, isTightening } from '../src/domain/policy.ts';
import { linkView, LINK_COLL } from '../src/verifierLink/link.ts';
import { LOCKED } from '../src/config.ts';
import { sha256 } from '../src/lib/util.ts';

interface Fake {
  url: string;
  calls: { gpu: string; price: number; key: string | undefined }[];
  index: Record<string, number>;
  mode: 'ok' | 'slow' | 'malformed' | 'error' | 'down';
  updatedAt: () => string;
  lastBody: string;
  close(): Promise<void>;
}

/** A fake FLOPX /v1/check: vsIndexPct and verdict from a fixed index per GPU. */
async function fakeFlopx(): Promise<Fake> {
  const f: Fake = { url: '', calls: [], index: { H100_SXM: 2.0, H100_PCIE: 1.6, H100_NVL: 2.2, H200: 4.0, RTX4090: 0.4 }, mode: 'ok', updatedAt: () => new Date().toISOString(), lastBody: '', close: async () => {} };
  const server = createServer((req: IncomingMessage, res) => {
    const u = new URL(req.url!, 'http://x');
    const gpu = u.searchParams.get('gpu') ?? '';
    const price = Number(u.searchParams.get('price'));
    f.calls.push({ gpu, price, key: req.headers['x-api-key'] as string | undefined });
    if (f.mode === 'down') return req.socket.destroy();
    if (f.mode === 'slow') return void setTimeout(() => res.end('{}'), 1_000);
    if (f.mode === 'error') return void res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"busy"}');
    if (f.mode === 'malformed') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ gpu, price, index: 'n/a' }));
    const index = f.index[gpu];
    if (index === undefined) return void res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unknown gpu', gpus: Object.keys(f.index) }));
    const vsIndexPct = Math.round((price / index - 1) * 10_000) / 100;
    // a ranking among listed offers, deliberately unrelated to the index (as FLOPX's verdict is)
    const body = JSON.stringify({ gpu, label: gpu, price, index, vsIndexPct, units: 10, marketplaces: 2, cheaperThanPct: 40, dearerThanPct: 60, verdict: 'dearer-than-most', cheapest: index * 0.8, dearest: index * 2, levels: [], byMarketplace: [], thin: false, updatedAt: f.updatedAt(), note: 'test' });
    f.lastBody = body;
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise<void>((r) => server.listen(0, r));
  f.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  f.close = () => new Promise((r) => (server.closeAllConnections(), server.close(() => r())));
  return f;
}

/** A world with the price check on against the fake (provider H100 at 2.00 net = 2.06 with the 3% fee). */
async function priced(f: Fake, extra: Record<string, unknown> = {}): Promise<World> {
  const w = await world({ flopx: { mode: 'on', baseUrl: f.url, timeoutMs: 300, defaultTolerancePct: 10, oracleCheck: false, ...extra } });
  f.updatedAt = () => new Date(w.clock.now()).toISOString();
  return w;
}

const offerPrice = '2.06';

test('price index: strict parsing, the fair/above rule (vsIndexPct vs tolerance, not FLOPX verdict), staleness and helpers', () => {
  assert.deepEqual(FLOPX_GPU, { H100: 'H100_SXM', H200: 'H200', RTX4090: 'RTX4090' });
  for (const sku of LOCKED.skus) assert.ok(FLOPX_GPU[sku], `${sku} maps to a FLOPX id`);
  assert.equal(priceKey('2.060049'), 2.06);
  assert.equal(perGpuHour('8', '0.24', 4), '2.06');

  const now = Date.UTC(2026, 11, 16, 12);
  const body = (o: Record<string, unknown> = {}) => JSON.stringify({ gpu: 'H100_SXM', price: 2.06, index: 2, vsIndexPct: 3, verdict: 'dearer-than-most', thin: false, updatedAt: new Date(now).toISOString(), ...o });
  const ok = parseCheck(body(), 'H100_SXM');
  assert.ok(ok.ok && ok.reading.responseHash === sha256(body()));
  assert.equal(parseCheck('<html>', 'H100_SXM').ok, false);
  assert.equal(parseCheck(body({ index: 0 }), 'H100_SXM').ok, false);
  assert.equal(parseCheck(body({ vsIndexPct: '3' }), 'H100_SXM').ok, false);
  assert.equal(parseCheck(body({ gpu: 'H200' }), 'H100_SXM').ok, false);
  assert.equal(parseCheck(body({ updatedAt: 'yesterday' }), 'H100_SXM').ok, false);
  assert.deepEqual(parseCheck('{"error":"unknown gpu"}', 'H100_SXM'), { ok: false, reason: 'flopx: unknown gpu' });

  const j = (vs: number, tol: number, updatedAt = now) => judge({ fetched: parseCheck(body({ vsIndexPct: vs, updatedAt: new Date(updatedAt).toISOString() }), 'H100_SXM'), gpu: 'H100_SXM', quoted: '2.06', tolerancePct: tol, mode: 'flag', now });
  // FLOPX says dearer-than-most, yet 3% over the index is fair at 10%: their ranking is kept as information only
  assert.equal(j(3, 10).status, 'fair');
  assert.equal(j(3, 10).flopx_verdict, 'dearer-than-most');
  assert.equal(j(-9, 0).status, 'fair');
  assert.equal(j(10, 10).status, 'fair', 'exactly at the tolerance is fair');
  assert.equal(j(10.01, 10).status, 'above_index');
  assert.equal(j(37, 10).status, 'above_index');
  const stale = j(3, 10, now - STALE_MS - 1);
  assert.equal(stale.status, 'unavailable');
  assert.match(stale.reason!, /older than 30 minutes/);
  assert.equal(judge({ fetched: null, gpu: null, quoted: '1', tolerancePct: 10, mode: 'flag', now }).status, 'unavailable');
  assert.equal(judge({ fetched: null, gpu: 'H200', quoted: '1', tolerancePct: 10, mode: 'off', now, skippedReason: 'off' }).status, 'skipped');
  const r = j(3, 10);
  assert.equal(r.usd_per_usdg, 1);
  assert.equal(r.response_hash, sha256(body({ vsIndexPct: 3 })));
  // another offer of the same GPU, compared to the same index: FLOPX's ranking does not carry over
  const other = rebase(r, '2.5');
  assert.equal(other.vs_index_pct, 25);
  assert.equal(other.status, 'above_index');
  assert.equal(other.flopx_verdict, null);
  assert.equal(rebase(stale, '2.5').status, 'unavailable');
});

test('price index: the client times out, rejects bad answers, caches 60 s by GPU and price, and sends the key', async () => {
  const f = await fakeFlopx();
  try {
    let now = Date.UTC(2026, 11, 16, 12);
    f.updatedAt = () => new Date(now).toISOString();
    const logs: string[] = [];
    const idx = new FlopxIndex({ mode: 'on', baseUrl: f.url, apiKey: 'k-test', timeoutMs: 200, defaultTolerancePct: 10, oracleCheck: false }, { now: () => now, log: (m) => logs.push(m) });
    const a = await idx.read('H100_SXM', 2.06);
    assert.ok(a.fetched.ok);
    assert.equal(f.calls.at(-1)!.key, 'k-test');
    await idx.read('H100_SXM', 2.06);
    assert.equal(f.calls.length, 1, 'cached');
    await idx.read('H100_SXM', 2.07);
    assert.equal(f.calls.length, 2, 'another price is another key');
    now += 60_001;
    await idx.read('H100_SXM', 2.06);
    assert.equal(f.calls.length, 3, 'expired after 60 s');

    f.mode = 'slow';
    const t0 = Date.now();
    const slow = await idx.read('H200', 3);
    assert.ok(!slow.fetched.ok && /within 200 ms/.test(slow.fetched.reason));
    assert.ok(Date.now() - t0 < 900, 'the timeout is hard');
    f.mode = 'malformed';
    assert.equal((await idx.read('H200', 3.1)).fetched.ok, false);
    f.mode = 'error';
    const e = await idx.read('H200', 3.2);
    assert.ok(!e.fetched.ok && /503/.test(e.fetched.reason));
    f.mode = 'down';
    assert.equal((await idx.read('H200', 3.3)).fetched.ok, false);
    f.mode = 'ok';
    const unknown = await idx.read('B300', 5);
    assert.ok(!unknown.fetched.ok && /unknown gpu/.test(unknown.fetched.reason));
    assert.ok(logs.length >= 4 && logs.every((l) => !l.includes('k-test')), 'failures are logged, the key never is');
    const calls = f.calls.length;
    await idx.read('H200', 3);
    assert.equal(f.calls.length, calls + 1, 'failures are not cached');

    // the onchain cross-check is read alongside, and its failure is not fatal
    const withOracle = new FlopxIndex({ mode: 'on', baseUrl: f.url, apiKey: '', timeoutMs: 200, defaultTolerancePct: 10, oracleCheck: true }, { now: () => now, oracle: async () => ({ price: 2.01, updatedAt: 1_797_000_000 }) });
    assert.deepEqual((await withOracle.read('H100_SXM', 1.9)).oracle, { price: 2.01, updated_at: new Date(1_797_000_000_000).toISOString() });
    const brokenOracle = new FlopxIndex({ mode: 'on', baseUrl: f.url, apiKey: '', timeoutMs: 200, defaultTolerancePct: 10, oracleCheck: true }, { now: () => now, oracle: async () => Promise.reject(new Error('rpc down')) });
    const b = await brokenOracle.read('H100_SXM', 1.8);
    assert.ok(b.fetched.ok);
    assert.equal(b.oracle, null);
  } finally {
    await f.close();
  }
});

test('price index: loosening the price check needs a re-signature, tightening applies at once', () => {
  const cur = { ...defaultPolicy('0x' + '1'.repeat(40)), priceCheck: 'flag' as const, priceTolerancePct: 10 };
  assert.equal(isTightening(cur, { priceCheck: 'block' }), true);
  assert.equal(isTightening(cur, { priceCheck: 'flag' }), true);
  assert.equal(isTightening(cur, { priceCheck: 'off' }), false);
  assert.equal(isTightening({ ...cur, priceCheck: 'block' }, { priceCheck: 'flag' }), false);
  assert.equal(isTightening({ ...cur, priceCheck: 'off' }, { priceCheck: 'flag' }), true);
  assert.equal(isTightening(cur, { priceTolerancePct: 5 }), true);
  assert.equal(isTightening(cur, { priceTolerancePct: 20 }), false);
});

test('price index: quotes and offers carry the check; flag mode stores both checks on the job; the verifier view shows them beside an unchanged verdict', async () => {
  const f = await fakeFlopx();
  const w = await priced(f);
  try {
    const prov = await w.addProvider();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const pc = q.price_check;
    assert.equal(pc.source, 'flopx');
    assert.equal(pc.status, 'fair');
    assert.equal(pc.gpu, 'H100_SXM');
    assert.equal(pc.quoted_price, offerPrice);
    assert.equal(pc.index_price, 2);
    assert.equal(pc.vs_index_pct, 3);
    assert.equal(pc.tolerance_pct, 10);
    assert.equal(pc.flopx_verdict, 'dearer-than-most');
    assert.equal(pc.mode, 'flag');
    assert.equal(pc.response_hash, sha256(f.lastBody));
    assert.equal(f.calls.at(-1)!.price, 2.06, 'FLOPX is asked about the price including the Attesta fee');

    const offers: any = await (await fetch(`${w.url}/v1/offers?sku=H100`)).json();
    assert.equal(offers.offers[0].price_check.status, 'fair');
    assert.equal(offers.offers[0].price_check.quoted_price, offers.offers[0].price_usdg_per_gpu_hour);

    // the index falls: 2.06 is now 37% above it. flag mode lets it through and records it
    f.index.H100_SXM = 1.5;
    w.clock.advance(61); // past the 60 s cache
    await prov.heartbeat();
    const job = (await launch(w)).job;
    assert.equal(job.price_check.quote.status, 'above_index');
    assert.equal(job.price_check.pre_funding.status, 'above_index');
    assert.equal(job.price_check.pre_funding.vs_index_pct, 37.33);
    assert.equal(job.price_check.pre_funding.mode, 'flag');
    const got: any = await w.buyer.client.jobs.get(job.id);
    assert.deepEqual(got.price_check, job.price_check);

    const view: any = await w.buyer.client.jobs.verifier(job.id);
    assert.equal(view.external_evidence.price_index.role, 'informational, not part of the verdict');
    assert.deepEqual(view.external_evidence.price_index.pre_funding, job.price_check.pre_funding);
    assert.deepEqual(view.verifier, linkView(w.app.store.get(LINK_COLL, job.id), LOCKED.chainId), 'the verifier record itself is untouched');
  } finally {
    await w.close();
    await f.close();
  }
});

test('price index: block mode refuses above the index and without a reading, before any node is taken or stream prepared', async () => {
  const f = await fakeFlopx();
  const w = await priced(f);
  try {
    const prov = await w.addProvider();
    const c: any = w.buyer.client;
    // tightening to block needs no signature
    const pol: any = await c.policy.set({ price_check: 'block', price_tolerance_pct: 5 });
    assert.equal(pol.priceCheck, 'block');
    assert.equal(pol.priceTolerancePct, 5);
    assert.equal((await c.policy.get()).priceCheck, 'block');

    // fair: allowed
    let q: any = await c.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    let pv: any = await c.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.equal(pv.allowed, true);
    assert.equal(pv.price_check.status, 'fair');
    assert.equal(pv.price_check.mode, 'block');

    // the buyer tightens the tolerance after the preview: the pre-funding check uses the policy as it is now,
    // refuses the launch (2.06 is 3% over the index) and takes nothing
    await c.policy.set({ price_tolerance_pct: 1 });
    let prepared = 0;
    const createStream = w.bull.createStream.bind(w.bull);
    w.bull.createStream = (async (a: any) => (prepared++, createStream(a))) as any;
    await assert.rejects(c.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id }), (e: any) => e.status === 403 && e.code === 'price_above_index' && e.details.price_check.status === 'above_index');
    assert.equal((await c.jobs.list()).jobs.length, 0, 'no job');
    assert.equal(prepared, 0, 'no stream prepared');
    const offers: any = await (await fetch(`${w.url}/v1/offers?sku=H100`)).json();
    assert.equal(offers.offers.length, 1, 'the node is still free');

    // a new preview above the index is refused there already
    q = await c.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    pv = await c.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.equal(pv.allowed, false);
    assert.ok(pv.denials.some((d: string) => d.startsWith('price_above_index:')));

    // strict: no reading at all also refuses in block mode
    f.mode = 'error';
    w.clock.advance(61); // past the 60 s cache
    await prov.heartbeat();
    q = await c.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    assert.equal(q.price_check.status, 'unavailable', 'the quote still answers, carrying the result');
    pv = await c.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.equal(pv.allowed, false);
    assert.ok(pv.denials.some((d: string) => d.startsWith('price_check_unavailable:')));

    // loosening block -> flag needs a fresh wallet signature; then unavailable never blocks
    await assert.rejects(c.policy.set({ price_check: 'flag' }), (e: any) => e.code === 'reauth_required');
    await assert.rejects(c.policy.set({ price_tolerance_pct: 50 }), (e: any) => e.code === 'reauth_required');
    assert.equal((await c.policy.get()).priceTolerancePct, 1);
    const ch = await c.auth.policyChallenge(w.buyer.signer.address, { priceCheck: 'flag' });
    await c.policy.set({ price_check: 'flag', reauth: { nonce: ch.nonce, signature: await w.buyer.signer.signText(ch.message) } });
    pv = await c.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.equal(pv.allowed, true, 'flag: unavailable is information only');
    assert.equal(pv.price_check.status, 'unavailable');
    const job: any = await c.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id });
    assert.equal(job.price_check.pre_funding.status, 'unavailable');
  } finally {
    await w.close();
    await f.close();
  }
});

test('price index: off in the policy skips the call; FLOPX_MODE=off skips it for everyone and quotes still work', async () => {
  const f = await fakeFlopx();
  let w = await priced(f);
  try {
    await w.addProvider();
    const c: any = w.buyer.client;
    // off is a loosening from the default flag
    const ch = await c.auth.policyChallenge(w.buyer.signer.address, { priceCheck: 'off' });
    await c.policy.set({ price_check: 'off', reauth: { nonce: ch.nonce, signature: await w.buyer.signer.signText(ch.message) } });
    const q: any = await c.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const before = f.calls.length;
    const pv: any = await c.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.equal(pv.price_check.status, 'skipped');
    const job: any = await c.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id });
    assert.equal(job.price_check.pre_funding.status, 'skipped');
    assert.equal(f.calls.length, before, 'no FLOPX call for a wallet with the check off');
  } finally {
    await w.close();
  }
  w = await priced(f, { mode: 'off' });
  try {
    await w.addProvider();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    assert.ok(q.quote_id);
    assert.equal(q.price_check.status, 'skipped');
    assert.match(q.price_check.reason, /off on this server/);
  } finally {
    await w.close();
    await f.close();
  }
});

test('price index: the MCP price_check tool and search_offers return the same result', async () => {
  const f = await fakeFlopx();
  const w = await priced(f);
  try {
    await w.addProvider();
    const client = new Client({ name: 'test-agent', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${w.url}/mcp`)));
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === 'price_check')!;
    assert.equal(t.title, 'Check a price against the FLOPX index');
    assert.equal(t.annotations!.readOnlyHint, true);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r: any = await client.callTool({ name, arguments: args });
      return { error: !!r.isError, body: JSON.parse(r.content[0].text) };
    };
    const byPrice = await call('price_check', { sku: 'H200', price_per_gpu_hour: 5 });
    assert.equal(byPrice.body.status, 'above_index');
    assert.equal(byPrice.body.vs_index_pct, 25);
    const offers = await call('search_offers', { sku: 'H100' });
    const byOffer = await call('price_check', { sku: 'H100', offer_id: offers.body[0].id });
    assert.equal(byOffer.body.status, 'fair');
    assert.equal(byOffer.body.quoted_price, offers.body[0].price_usdg_per_gpu_hour);
    assert.equal(offers.body[0].price_check.vs_index_pct, byOffer.body.vs_index_pct);
    assert.equal((await call('price_check', { sku: 'H100' })).error, true, 'a price or an offer is required');
    const quote = await call('create_quote', { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    assert.equal(quote.body.price_check.status, 'fair');
    await client.close();
  } finally {
    await w.close();
    await f.close();
  }
});

test('price index: an H100 PCIe or NVL is checked against its own FLOPX index, never the SXM one', async () => {
  assert.equal(flopxGpu('H100'), 'H100_SXM');
  assert.equal(flopxGpu('H100', 'sxm'), 'H100_SXM');
  assert.equal(flopxGpu('H100', 'pcie'), 'H100_PCIE');
  assert.equal(flopxGpu('H100', 'nvl'), 'H100_NVL');
  assert.equal(flopxGpu('H200', 'nvl'), 'H200_NVL');
  assert.equal(flopxGpu('H200', 'pcie'), 'H200', 'no H200 PCIe index: the SKU default');
  assert.equal(flopxGpu('RTX4090', 'pcie'), 'RTX4090');
  assert.equal(gpuInterfaceOf('SXM5'), 'sxm');
  assert.equal(gpuInterfaceOf('PCIe'), 'pcie');
  assert.equal(gpuInterfaceOf('NVIDIA H100 PCIe'), 'pcie');
  assert.equal(gpuInterfaceOf('NVIDIA H100 NVL'), 'nvl');
  assert.equal(gpuInterfaceOf('NVIDIA H100 80GB HBM3'), 'sxm');
  assert.equal(gpuInterfaceOf('NVIDIA H100'), undefined);
  assert.equal(gpuInterfaceOf(null), undefined);

  const f = await fakeFlopx();
  const w = await priced(f);
  try {
    // two H100 providers at the same price: an SXM (index 2.00) and a PCIe card (index 1.60)
    await w.addProvider();
    const pcie = await w.addProvider({ gpuInterface: 'pcie' });
    const offers: any = await (await fetch(`${w.url}/v1/offers?sku=H100`)).json();
    const byIface = (i: string | null) => offers.offers.find((o: any) => o.gpu_interface === i);
    assert.equal(byIface(null).price_check.gpu, 'H100_SXM');
    assert.equal(byIface(null).price_check.status, 'fair');
    assert.equal(byIface('pcie').price_check.gpu, 'H100_PCIE');
    assert.equal(byIface('pcie').price_check.index_price, 1.6);
    assert.equal(byIface('pcie').price_check.vs_index_pct, 28.75);
    assert.equal(byIface('pcie').price_check.status, 'above_index', '2.06 is fair for an SXM but 29% over the PCIe index');
    assert.ok(f.calls.some((c) => c.gpu === 'H100_PCIE') && f.calls.some((c) => c.gpu === 'H100_SXM'), 'one reading per form factor');

    // the quote, the preview and the stored job checks all use the node's form factor
    const offerId = byIface('pcie').id;
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6, offer_id: offerId });
    assert.equal(q.price_check.gpu, 'H100_PCIE');
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.equal(pv.price_check.gpu, 'H100_PCIE');
    const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id });
    assert.equal(job.price_check.quote.gpu, 'H100_PCIE');
    assert.equal(job.price_check.pre_funding.gpu, 'H100_PCIE');
    assert.equal(job.provider_id, pcie.id);

    // a bad form factor is refused at registration
    const bad = w.addProvider({ gpuInterface: 'pci' as any });
    await assert.rejects(bad, (e: any) => e.code === 'bad_gpu_interface');

    // the MCP tool takes a form factor for a bare price
    const client = new Client({ name: 'test-agent', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${w.url}/mcp`)));
    const r: any = await client.callTool({ name: 'price_check', arguments: { sku: 'H100', price_per_gpu_hour: 1.7, gpu_interface: 'pcie' } });
    const body = JSON.parse(r.content[0].text);
    assert.equal(body.gpu, 'H100_PCIE');
    assert.equal(body.status, 'fair');
    await client.close();
  } finally {
    await w.close();
    await f.close();
  }
});
