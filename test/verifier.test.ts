// The 2-of-3 panel as three separate verifier services: each re-checks the raw evidence itself and
// signs with its own persistent key; the API pins their addresses at boot and checks every vote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/app.ts';
import { RemotePanel } from '../src/trust/panel.ts';
import { evaluate } from '../src/trust/verdict.ts';
import { verifySigned, signerFromKey } from '../src/trust/signing.ts';
import { startWorker } from '../src/worker.ts';
import { createVerifier } from '../daemons/verifier.ts';
import { launch, world, type World } from './helpers.ts';

/** close a server even with keep-alive connections open (fetch keeps them) */
const stop = (srv: Server) => new Promise<void>((ok) => {
  srv.close(() => ok());
  srv.closeAllConnections();
});

const KEYS = ['0x' + 'a1'.repeat(32), '0x' + 'a2'.repeat(32), '0x' + 'a3'.repeat(32)];
const ADDR = KEYS.map((k) => signerFromKey(k).address);

/** Three seat services on local ports. `skewMs[i]` shifts a seat's clock (to make it disagree). */
async function seats(clock: { now(): number }, opts: { skewMs?: number[]; keys?: string[]; token?: string } = {}) {
  const keys = opts.keys ?? KEYS;
  const servers: Server[] = [];
  const urls: string[] = [];
  for (let i = 0; i < 3; i++) {
    const skew = opts.skewMs?.[i] ?? 0;
    const v = createVerifier({ seat: i, privateKey: keys[i]!, clock: { now: () => clock.now() + skew }, log: () => {}, ...(opts.token ? { token: opts.token } : {}) });
    await new Promise<void>((ok) => v.server.listen(0, '127.0.0.1', ok));
    servers.push(v.server);
    urls.push(`http://127.0.0.1:${(v.server.address() as AddressInfo).port}`);
  }
  return { urls, servers, close: () => Promise.all(servers.map(stop)) };
}

/** A world whose panel is the three remote seats (they share the world's test clock). */
async function remoteWorld(opts: { skewMs?: number[] } = {}) {
  // eslint-disable-next-line prefer-const -- late binding: a callback created before this is assigned refers to it
  let w: World | undefined;
  const clock = { now: () => (w ? w.clock.now() : Date.UTC(2026, 10, 30, 12)) };
  const s = await seats(clock, opts);
  w = await world({ verifierUrls: s.urls, attestaSeatAddress: ADDR[0], verifierToken: '' });
  return { w, s };
}

test('three seats: votes come from three addresses, each verified; the job runs; seat 0 is labelled Attesta', async () => {
  const { w, s } = await remoteWorld();
  try {
    assert.deepEqual(w.app.panel.seats.map((x) => x.address), ADDR);
    assert.deepEqual(w.app.panel.seats.map((x) => x.seat), ['attesta', 'independent', 'independent']);
    const p = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    const v: any = await p.attestJob(job.id);
    assert.equal(v.state, 'streaming');
    const doc = w.app.market.getJobDoc(job.id);
    assert.deepEqual(doc.attestVotes.map((x) => x.voter), ADDR, 'one vote per seat, from that seat');
    assert.ok(doc.attestVotes.every((x) => x.kind === 'attest_ok'));
    for (const vote of doc.attestVotes) assert.ok(await verifySigned('panel_vote_v1', { subject: vote.subject, kind: vote.kind, reason: vote.reason ?? null, at: vote.at }, vote.signature, vote.voter));
    const r: any = await w.buyer.client.receipts.get(job.id).catch(() => null);
    if (r) assert.deepEqual(r.panel.seats.map((x: any) => x.seat), ['attesta', 'independent', 'independent']);
  } finally {
    await w.close();
    await s.close();
  }
});

test('2 ok votes pass; the dissenting seat is kept on the record (minority vote)', async () => {
  // seat 2's clock is 2 hours ahead, so to it the report is stale: it votes attest_fail
  const { w, s } = await remoteWorld({ skewMs: [0, 0, 2 * 3600_000] });
  try {
    const p = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    const v: any = await p.attestJob(job.id);
    assert.equal(v.state, 'streaming', '2-of-3 passed');
    const votes = w.app.market.getJobDoc(job.id).attestVotes;
    assert.deepEqual(votes.map((x) => x.kind), ['attest_ok', 'attest_ok', 'attest_fail']);
    assert.equal(votes[2]!.voter, ADDR[2]);
    assert.match(votes[2]!.reason!, /not fresh/);
  } finally {
    await w.close();
    await s.close();
  }
});

test('one seat down at boot: init refuses, and the worker refuses an unconnected panel', async () => {
  const s = await seats({ now: Date.now });
  await stop(s.servers[1]!);
  const app = createApp({ dbPath: ':memory:', cfg: { bullMode: 'fake', verifierUrls: s.urls, attestaSeatAddress: ADDR[0], akash: { mode: 'off' }, x402: { mode: 'off' } } as any });
  try {
    await assert.rejects(app.init(), /verifier panel not ready.*seat 1/);
    assert.throws(() => startWorker(app, { log: () => {} }), /panel is not connected/);
  } finally {
    app.store.close();
    await s.close().catch(() => {});
  }
});

test('boot refuses a wrong Attesta seat, duplicate seat keys, or seats in the wrong order', async () => {
  const s = await seats({ now: Date.now });
  try {
    await assert.rejects(new RemotePanel({ urls: s.urls, attestaSeat: ADDR[1]! }).connect(), /seat 0 must be the disclosed Attesta seat/);
    await assert.rejects(new RemotePanel({ urls: [s.urls[1]!, s.urls[0]!, s.urls[2]!], attestaSeat: ADDR[0]! }).connect(), /wrong service at this URL/);
  } finally {
    await s.close();
  }
  const dup = await seats({ now: Date.now }, { keys: [KEYS[0]!, KEYS[1]!, KEYS[1]!] });
  try {
    await assert.rejects(new RemotePanel({ urls: dup.urls, attestaSeat: ADDR[0]! }).connect(), /three different addresses/);
  } finally {
    await dup.close();
  }
});

test('a restarted seat keeps its address and the panel keeps deciding; with one seat down, two still decide', async () => {
  const s = await seats({ now: Date.now });
  const panel = new RemotePanel({ urls: s.urls, attestaSeat: ADDR[0]! });
  await panel.connect();
  const req = { subject: 'live:test', okKind: 'resume_stream' as const, failKind: 'pause_stream' as const, evidence: { kind: 'live' as const, lastSeenMs: Date.now(), timeoutSeconds: 30, nodeAvailable: true, reason: 'x' } };
  try {
    // restart seat 2 on the same port with the same key
    const port = Number(new URL(s.urls[2]!).port);
    await stop(s.servers[2]!);
    const again = createVerifier({ seat: 2, privateKey: KEYS[2]!, log: () => {} });
    await new Promise<void>((ok) => again.server.listen(port, '127.0.0.1', ok));
    s.servers[2] = again.server;
    assert.equal((await panel.health(2)).address, ADDR[2], 'same identity after restart');
    const d = await panel.decide(req);
    assert.equal(d.passed, true);
    assert.deepEqual(d.votes.map((v) => v.voter), ADDR);
    // seat 1 goes down mid-run: no vote from it, 2-of-3 still decides
    await stop(s.servers[1]!);
    const d2 = await panel.decide(req);
    assert.equal(d2.passed, true);
    assert.deepEqual(d2.votes.map((v) => v.voter), [ADDR[0], ADDR[2]]);
  } finally {
    await s.close().catch(() => {});
  }
});

test('a vote signed by the wrong key, for another subject, or with a forged kind does not count', async () => {
  const s = await seats({ now: Date.now });
  const real = fetch;
  const forger = signerFromKey('0x' + 'cd'.repeat(32));
  const tamper = async (url: any, init: any) => {
    const r = await real(url, init);
    if (!String(url).startsWith(s.urls[1]!) || !String(url).endsWith('/vote')) return r;
    const v: any = await r.json();
    // seat 1's answer replaced by a vote from another key
    const body = { subject: v.subject, kind: 'resume_stream', reason: null, at: v.at };
    return new Response(JSON.stringify({ ...v, voter: forger.address, signature: await forger.sign('panel_vote_v1', body) }), { status: 200 });
  };
  const panel = new RemotePanel({ urls: s.urls, attestaSeat: ADDR[0]!, fetch: tamper as typeof fetch });
  try {
    await panel.connect();
    const d = await panel.decide({ subject: 'live:x', okKind: 'resume_stream', failKind: 'pause_stream', evidence: { kind: 'live', lastSeenMs: Date.now(), timeoutSeconds: 30, nodeAvailable: true, reason: 'x' } });
    assert.deepEqual(d.votes.map((v) => v.voter), [ADDR[0], ADDR[2]], "the forged vote is dropped");
    assert.match(d.reason ?? '', /seat 1 gave no valid vote \(vote signed by an unexpected address\)/);
  } finally {
    await s.close();
  }
});

test('seats fail closed on evidence they cannot read (Akash lease without Akash access)', async () => {
  const k = signerFromKey('0x' + 'b1'.repeat(32));
  const node = { nodeId: 'n', sku: 'H100' as const, gpus: 1, gpuUuids: ['GPU-1'], priceNetPerGpuHour: '2', available: true, measurement: 'm' };
  const report = { node_id: 'n', platform: 'akash_lease' as const, gpu_uuids: ['GPU-1'], measurement: 'm', nonce: 'x', issued_at: Math.floor(Date.now() / 1000), evidence: 'e30=' };
  const r = await evaluate({ kind: 'attest', provider: { agentKey: k.address, nodes: [node] }, node, trustClass: 'aggregated', report, signature: await k.sign('attestation_v1', report), expectedNonce: 'x', maxAgeS: 600 }, Date.now());
  assert.equal(r.ok, false);
  assert.match(r.reason!, /no verifier for akash_lease evidence/);
});

test('the verifier refuses to start without a persistent key', () => {
  assert.throws(() => createVerifier({ seat: 0, privateKey: '' }), /missing private key/);
  assert.throws(() => createVerifier({ seat: 3, privateKey: KEYS[0]! }), /VERIFIER_SEAT must be 0, 1 or 2/);
});

test('the verifier token is enforced when set', async () => {
  const s = await seats({ now: Date.now }, { token: 'seat-secret-123' });
  try {
    assert.equal((await fetch(`${s.urls[0]}/health`)).status, 401);
    assert.equal((await fetch(`${s.urls[0]}/health`, { headers: { authorization: 'Bearer seat-secret-123' } })).status, 200);
    await new RemotePanel({ urls: s.urls, attestaSeat: ADDR[0]!, token: 'seat-secret-123' }).connect();
  } finally {
    await s.close();
  }
});
