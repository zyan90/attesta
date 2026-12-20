// The chain index is the source of truth for stream funding: a stream is accepted only when the
// index of the pinned Streams contract agrees, whatever Bull's HTTP API says; a lagging index
// answers 503; preflight fails on any drift between LOCKED pins and Bull's trust document.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LOCKED } from '../src/config.ts';
import { trustPinDrift } from '../src/settlement/bull.ts';
import { HttpIndexer, type IndexedStream } from '../src/settlement/indexer.ts';
import { launch, world, type World } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const OTHER = '0x000000000000000000000000000000000000dEaD';

/** Launch a job and send the buyer's slice:0 stream through FakeBull; returns the Bull stream id. */
async function sentStream(w: World) {
  await w.addProvider();
  const { job } = await launch(w);
  const fa = job.next_actions.find((x: any) => x.stream_key === 'slice:0');
  const { streamId } = w.bull.sendStreamSteps(fa.steps);
  return { job, streamId: String(streamId) };
}
const indexed = async (w: World, id: string) => (await w.app.fakeIndex!.stream(id)) as IndexedStream;

test('a stream that matches on the index is accepted', async () => {
  const w = await world();
  try {
    const { job, streamId } = await sentStream(w);
    const ix = await indexed(w, streamId);
    w.app.fakeIndex!.overrides.set(streamId, { ...ix }); // served from the index, not Bull
    const v: any = await w.buyer.client.jobs.funded(job.id, 'slice:0', streamId);
    assert.ok(v.streams.find((s: any) => s.key === 'slice:0').status !== 'awaiting_funding');
  } finally {
    await w.close();
  }
});

test('a wrong payee on the index is rejected even when Bull HTTP says the stream is fine', async () => {
  const w = await world();
  try {
    const { job, streamId } = await sentStream(w);
    const bullView = await w.bull.getStream(streamId);
    const expectedPayee = job.streams?.find?.((s: any) => s.key === 'slice:0')?.payee ?? bullView.payee;
    assert.equal(bullView.payee.toLowerCase(), expectedPayee.toLowerCase(), 'Bull HTTP reports the right payee');
    const good = await indexed(w, streamId); // what the chain says when it agrees
    w.app.fakeIndex!.overrides.set(streamId, { ...good, payee: OTHER });
    await assert.rejects(w.buyer.client.jobs.funded(job.id, 'slice:0', streamId), (e: any) => e.code === 'stream_mismatch' && /payee mismatch/.test(e.message));
    // and every other field the index decides
    for (const bad of [{ arbiter: OTHER }, { payer: OTHER }, { amount: '1' }, { cancelled: true }, { asset: OTHER }, { end: 0 }]) {
      w.app.fakeIndex!.overrides.set(streamId, { ...good, ...bad });
      await assert.rejects(w.buyer.client.jobs.funded(job.id, 'slice:0', streamId), (e: any) => e.code === 'stream_mismatch', JSON.stringify(bad));
    }
    // the same stream, as the index really has it, is accepted
    w.app.fakeIndex!.overrides.set(streamId, good);
    await w.buyer.client.jobs.funded(job.id, 'slice:0', streamId);
  } finally {
    await w.close();
  }
});

test('a stream the index has not seen yet is not accepted', async () => {
  const w = await world();
  try {
    const { job, streamId } = await sentStream(w);
    w.app.fakeIndex!.overrides.set(streamId, null); // mined on Bull's side, not indexed yet
    await assert.rejects(w.buyer.client.jobs.funded(job.id, 'slice:0', streamId), (e: any) => e.code === 'stream_not_found' && e.message.includes(LOCKED.bull.stream));
  } finally {
    await w.close();
  }
});

test('a stale index answers 503 indexer_lagging; once caught up the same stream is accepted', async () => {
  const w = await world({ indexerMaxLagSeconds: 30 });
  try {
    const { job, streamId } = await sentStream(w);
    w.app.fakeIndex!.lag = 31;
    await assert.rejects(w.buyer.client.jobs.funded(job.id, 'slice:0', streamId), (e: any) => e.status === 503 && e.code === 'indexer_lagging');
    w.app.fakeIndex!.lag = 2;
    const v: any = await w.buyer.client.jobs.funded(job.id, 'slice:0', streamId);
    assert.ok(v.streams.find((s: any) => s.key === 'slice:0').status !== 'awaiting_funding');
  } finally {
    await w.close();
  }
});

// ---- the HTTP client against a stand-in for the Ponder service
async function fakePonder(routes: Record<string, [number, unknown]>) {
  const srv: Server = createServer((req, res) => {
    const r = routes[req.url ?? ''] ?? [404, { error: 'not_indexed' }];
    res.writeHead(r[0], { 'content-type': 'application/json' }).end(JSON.stringify(r[1]));
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => new Promise<void>((ok) => srv.close(() => ok())) };
}
const row = (over: Partial<IndexedStream> = {}): IndexedStream => ({ contract: LOCKED.bull.stream.toLowerCase(), id: '7', payer: OTHER, payee: OTHER, arbiter: OTHER, asset: LOCKED.usdg, amount: '12360000', start: 100, end: 1000, paused: false, cancelled: false, ...over });

test('HttpIndexer: reads streams, refuses another contract, measures lag against the chain head', async () => {
  const p = await fakePonder({
    '/status': [200, { robinhood: { id: LOCKED.chainId, block: { number: 5, timestamp: 1_000 } } }],
    '/attesta/pins': [200, { chainId: LOCKED.chainId, stream: LOCKED.bull.stream.toLowerCase(), agreement: LOCKED.bull.agreement.toLowerCase() }],
    '/attesta/streams/7': [200, row()],
    '/attesta/streams/8': [200, row({ id: '8', contract: LOCKED.bull.previous.stream.toLowerCase() })],
  });
  try {
    const ix = new HttpIndexer(p.url, 'http://unused', async () => 1_012);
    assert.deepEqual(await ix.stream('7'), row());
    assert.equal(await ix.stream('9'), null, 'not indexed');
    await assert.rejects(ix.stream('8'), /not the pinned Streams contract/);
    assert.equal(await ix.lagSeconds(), 12);
    assert.equal((await ix.pins()).stream, LOCKED.bull.stream.toLowerCase());
  } finally {
    await p.close();
  }
  const empty = await fakePonder({ '/status': [200, {}] });
  try {
    assert.equal(await new HttpIndexer(empty.url, 'http://unused', async () => 1).lagSeconds(), Number.POSITIVE_INFINITY, 'no status for our chain = not caught up');
  } finally {
    await empty.close();
  }
});

// ---- pins
const trust = (contracts: Record<string, string>, extra: Record<string, unknown> = {}) => ({ chains: [{ chainId: LOCKED.chainId, contracts, ...extra }], sdk: { sha256: LOCKED.bull.sdkSha256 } });

test('trustPinDrift: equal pins pass; a redeploy is reported with the old address as previous', () => {
  assert.deepEqual(trustPinDrift(trust({ escrow: LOCKED.bull.escrow, agreement: LOCKED.bull.agreement, stream: LOCKED.bull.stream })).drift, []);
  const r = trustPinDrift(trust({ escrow: LOCKED.bull.escrow, agreement: LOCKED.bull.agreement, stream: '0x1111111111111111111111111111111111111111' }, { previousStreams: [LOCKED.bull.stream] }));
  assert.deepEqual(r.drift.map((d) => [d.contract, d.pinnedIsPrevious]), [['stream', true]]);
  assert.equal(trustPinDrift({ chains: [] }).chainListed, false);
});

test('a pin mismatch fails preflight', async () => {
  const p = await fakePonder({
    '/api/v1/trust': [200, trust({ escrow: LOCKED.bull.escrow, agreement: LOCKED.bull.agreement, stream: '0x1111111111111111111111111111111111111111' }, { previousStreams: [LOCKED.bull.stream] })],
    '/': [500, { error: 'no rpc here' }],
  });
  try {
    const out = await new Promise<{ code: number | null; text: string }>((ok) => {
      const child = spawn(process.execPath, ['scripts/preflight.ts'], { cwd: root, env: { ...process.env, BULL_API_BASE: p.url, ROBINHOOD_RPC_URL: p.url, SANCTIONS_LIST_URL: 'http://127.0.0.1:9/SDN.CSV', BULL_MODE: 'fake', DATABASE_URL: '', INDEXER_URL: '' } });
      let text = '';
      child.stdout.on('data', (d) => (text += d));
      child.stderr.on('data', (d) => (text += d));
      child.on('close', (code) => ok({ code, text }));
    });
    assert.equal(out.code, 1, out.text);
    assert.match(out.text, /FAIL\s+Timotheia contract pins\s+stream: pinned 0x80ad26c3/);
    assert.match(out.text, /PREVIOUS deployment: Timotheia redeployed/);
  } finally {
    await p.close();
  }
});
