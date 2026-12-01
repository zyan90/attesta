// Fixes from the 2026-12-01 audit: atomic store updates and claims (no lost writes across instances),
// failover that never takes a node someone else just took, a stream claim released when funding
// fails, per-client rate limiting behind proxies, and no free-tier bypass through MCP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SqliteStore, memoryStore } from '../src/lib/store.ts';
import { PostgresStore } from '../src/lib/store.postgres.ts';
import { clientIp } from '../src/trust/screening.ts';
import { launch, world } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const PG = process.env.TEST_DATABASE_URL;

// ---- store primitives (both stores)
test('store.create is insert-only and store.update works on the fresh copy', () => {
  for (const s of [new SqliteStore(':memory:'), memoryStore()]) {
    try {
      assert.equal(s.create('claims', { id: 'stream-1', jobId: 'a' }), true);
      assert.equal(s.create('claims', { id: 'stream-1', jobId: 'b' }), false, 'a second claim loses');
      assert.deepEqual(s.get('claims', 'stream-1'), { id: 'stream-1', jobId: 'a' });
      assert.equal(s.update('claims', 'missing', () => assert.fail('not called')), undefined);
      s.put('p', { id: 'p1', n: 1, busy: null as string | null });
      s.put('p', { id: 'p1', n: 1, busy: 'job_other' }); // someone else's write
      const out = s.update<{ id: string; n: number; busy: string | null }>('p', 'p1', (d) => void (d.n += 1));
      assert.deepEqual(out, { id: 'p1', n: 2, busy: 'job_other' }, 'the other write survives');
      assert.throws(() => s.update('p', 'p1', () => { throw new Error('abort'); }), /abort/);
      assert.equal(s.get<{ n: number }>('p', 'p1')!.n, 2, 'an aborted update writes nothing');
    } finally {
      s.close();
    }
  }
});

test('Postgres update holds the row: another instance mid-write is waited for, never overwritten', { skip: PG ? false : 'needs TEST_DATABASE_URL' }, async () => {
  const schema = `t_${randomBytes(6).toString('hex')}`;
  const s = new PostgresStore(PG!, { schema, dropSchemaOnClose: true });
  try {
    s.put('providers', { id: 'prv', nodes: [{ nodeId: 'n1', busyJobId: null as string | null }], heartbeats: 0 });
    // another instance (separate process) locks the row, books the node, commits after 1.5 s
    const other = spawn(process.execPath, ['-e', `
      const pg = require('pg');
      (async () => {
        const c = new pg.Client({ connectionString: process.env.U });
        await c.connect();
        await c.query('SET search_path TO "${schema}"');
        await c.query('BEGIN');
        const r = await c.query("SELECT body FROM docs WHERE coll = 'providers' AND id = 'prv' FOR UPDATE");
        const d = JSON.parse(r.rows[0].body); d.nodes[0].busyJobId = 'job_other_instance';
        console.log('locked');
        await new Promise((ok) => setTimeout(ok, 1500));
        await c.query("UPDATE docs SET body = $1 WHERE coll = 'providers' AND id = 'prv'", [JSON.stringify(d)]);
        await c.query('COMMIT'); await c.end();
      })().catch((e) => { console.error(e); process.exit(1); });`], { cwd: root, env: { ...process.env, U: PG } });
    await new Promise<void>((ok, fail) => {
      other.stdout.on('data', (d) => String(d).includes('locked') && ok());
      other.on('exit', (c) => c && fail(new Error('helper failed')));
    });
    const t0 = Date.now();
    // this instance's heartbeat-style update: must wait, then build on the booked node
    const out = s.update<any>('providers', 'prv', (d) => void (d.heartbeats += 1))!;
    assert.ok(Date.now() - t0 >= 1000, 'waited for the other instance to commit');
    assert.equal(out.nodes[0].busyJobId, 'job_other_instance', 'the booking survived');
    assert.equal(out.heartbeats, 1);
    await new Promise((ok) => other.on('exit', ok));
  } finally {
    s.close();
  }
});

// ---- engine
test('failover skips a candidate node that was taken meanwhile and never overwrites its booking', async () => {
  const w = await world();
  try {
    const a = await w.addProvider({ price: '2.00' });
    const { job } = await launch(w);
    const b = await w.addProvider({ price: '1.90' });
    const c = await w.addProvider({ price: '1.95' });
    await w.fund(job.id, job);
    await a.attestJob(job.id);
    // b's node gets booked by someone else, but the offer list the failover read still shows it first
    const m = w.app.market as any;
    const realOffers = m.offers.bind(m);
    m.offers = (q: any) => {
      const list = realOffers(q);
      w.app.market.d.store.update<any>('providers', b.id, (p) => (p.nodes[0].busyJobId = 'job_someone_else'));
      return list;
    };
    w.clock.advance(60);
    await b.heartbeat();
    await c.heartbeat(); // a stays silent -> missed heartbeat -> failover
    await w.tick();
    m.offers = realOffers;
    const doc = w.app.market.getJobDoc(job.id);
    assert.equal(doc.providerId, c.id, 'moved to the next free host');
    assert.equal(w.app.market.d.store.get<any>('providers', b.id).nodes[0].busyJobId, 'job_someone_else', 'the other booking is untouched');
  } finally {
    await w.close();
  }
});

test('if recording a funded stream fails, its claim is released so the buyer can confirm it again', async () => {
  const w = await world();
  try {
    await w.addProvider();
    const { job } = await launch(w);
    const fee = job.next_actions.find((x: any) => x.stream_key === 'fee');
    const { streamId } = w.bull.sendStreamSteps(fee.steps);
    const m = w.app.market as any;
    const real = m.onStreamFunded.bind(m);
    m.onStreamFunded = async () => {
      throw new Error('resume failed');
    };
    await assert.rejects(w.buyer.client.jobs.funded(job.id, 'fee', String(streamId)));
    m.onStreamFunded = real;
    const v: any = await w.buyer.client.jobs.funded(job.id, 'fee', String(streamId));
    assert.ok(v.streams.find((s: any) => s.key === 'fee').status !== 'awaiting_funding', 'confirmed on retry, not stream_reused');
  } finally {
    await w.close();
  }
});

// ---- per-client limits behind proxies
const req = (headers: Record<string, string>, peer: string) => ({ headers, socket: { remoteAddress: peer } }) as any;
test('clientIp: the real client behind Railway and Cloudflare; client-sent headers never trusted from elsewhere', () => {
  assert.equal(clientIp(req({}, '100.64.0.2'), 'none'), '100.64.0.2');
  assert.equal(clientIp(req({ 'x-real-ip': '203.0.113.7' }, '100.64.0.2'), 'none', 'x-real-ip'), '203.0.113.7', 'Railway sets x-real-ip');
  assert.equal(clientIp(req({ 'x-real-ip': '104.16.0.1', 'cf-connecting-ip': '198.51.100.9' }, '100.64.0.2'), 'cloudflare', 'x-real-ip'), '198.51.100.9', 'via Cloudflare');
  assert.equal(clientIp(req({ 'x-real-ip': '203.0.113.7', 'cf-connecting-ip': '198.51.100.9' }, '100.64.0.2'), 'cloudflare', 'x-real-ip'), '203.0.113.7', 'a spoofed CF header from a non-Cloudflare IP is ignored');
  assert.equal(clientIp(req({ 'x-real-ip': '104.16.0.1', 'cf-connecting-ip': 'not an ip; drop table' }, '100.64.0.2'), 'cloudflare', 'x-real-ip'), '104.16.0.1');
});

test('the free tier is per client: two clients behind the same proxy do not share a bucket', async () => {
  const w = await world({ freeRequestsPerMinute: 2, edgeClientIpHeader: 'x-real-ip' });
  try {
    const get = (ip: string) => fetch(`${w.url}/v1/offers`, { headers: { 'x-real-ip': ip } }).then((r) => r.status);
    assert.deepEqual([await get('203.0.113.1'), await get('203.0.113.1'), await get('203.0.113.2'), await get('203.0.113.2')], [200, 200, 200, 200]);
    assert.equal(await get('203.0.113.1'), 429, 'the first client is over its own limit');
  } finally {
    await w.close();
  }
});

test('MCP search_offers and create_quote share the free-tier limit (no bypass)', async () => {
  const w = await world({});
  try {
    const prov = await w.addProvider();
    // sign-ins count against the free-tier budget: set up first, then lower the limit and start a fresh
    // minute with the provider still live
    w.app.cfg.freeRequestsPerMinute = 2;
    w.clock.advance(61);
    await prov.client.providers.heartbeat([{ node_id: prov.nodeId, available: true }]);
    const client = new Client({ name: 'limit-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${w.url}/mcp`)));
    const call = async (name: string, args: Record<string, unknown>) => {
      const r: any = await client.callTool({ name, arguments: args });
      return { error: !!r.isError, body: JSON.parse(r.content[0].text) };
    };
    assert.equal((await call('search_offers', { sku: 'H100' })).error, false);
    assert.equal((await call('create_quote', { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 1 })).error, false);
    const third = await call('create_quote', { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 1 });
    assert.equal(third.error, true);
    assert.equal(third.body.error.code, 'rate_limited');
    assert.equal((await call('list_skus', {})).error, false, 'other tools are not limited');
    await client.close();
  } finally {
    await w.close();
  }
});

test('a concurrent duplicate (same Idempotency-Key) never runs twice; a finished one replays', async () => {
  const w = await world();
  try {
    await w.addProvider();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const ch: any = await w.buyer.client.auth.challenge(w.buyer.signer.address);
    const { api_key } = await w.buyer.client.auth.login(ch.nonce, await w.buyer.signer.signText(ch.message), 'idem');
    const send = () =>
      fetch(`${w.url}/v1/spend/preview`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}`, 'idempotency-key': 'same-key-12345' }, body: JSON.stringify({ action: 'launch', quote_id: q.quote_id }) }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
    const results = await Promise.all([send(), send(), send()]);
    const ok = results.filter((r) => r.status === 201);
    assert.ok(ok.length >= 1);
    assert.equal(new Set(ok.map((r) => r.body.preview_id)).size, 1, 'one preview only, however many succeeded');
    for (const r of results.filter((x) => x.status !== 201)) assert.equal(r.body.error.code, 'idempotency_in_progress');
    const again = await send();
    assert.equal(again.status, 201);
    assert.equal(again.body.preview_id, ok[0]!.body.preview_id, 'a finished request is replayed');
    assert.equal(w.app.market.d.store.list<any>('previews', (p) => p.quoteId === q.quote_id).length, 1, 'the action ran once');
  } finally {
    await w.close();
  }
});
