// The log-only link to the onchain Attesta verifier: a job that runs is registered, closed when it ends, and
// the verdict is recorded and shown to its buyer. Nothing about the rental changes, and a verifier outage
// never fails the worker tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, toHex, type Hex } from 'viem';
import { world, launch } from './helpers.ts';
import { jobInputFor, MAX_TRIES, RETRY_MS, VERDICT_POLL_MS, type JobInputV, type VerifierPort, type VerdictV } from '../src/verifierLink/link.ts';
import { loadConfig } from '../src/config.ts';

class FakeVerifier implements VerifierPort {
  registered: JobInputV[] = [];
  closed: Hex[] = [];
  verdicts = new Map<Hex, VerdictV>();
  failRegister = 0;
  async registerJob(j: JobInputV) {
    if (this.failRegister > 0) {
      this.failRegister--;
      throw new Error('rpc down');
    }
    this.registered.push(j);
    return { jobKey: keccak256(toHex(`${j.jobId}:${j.segment}`)), feePaid: 25n * 10n ** 18n, subsidy: 575n * 10n ** 18n };
  }
  async closeJob(k: Hex) {
    this.closed.push(k);
  }
  async verdictOf(k: Hex) {
    return this.verdicts.get(k) ?? null;
  }
}

const linkCfg = (nodes: Record<string, number>) => ({ verifierLink: { mode: 'log', marketId: 1, signer: 'env', privateKey: '', rpcUrl: 'http://127.0.0.1:1', nodes, since: 0 } });

async function running(v: FakeVerifier, nodeIdx: number | null = 7) {
  const w = await world(linkCfg({}), { verifierPort: v });
  const prov = await w.addProvider();
  if (nodeIdx !== null) w.app.cfg.verifierLink.nodes[prov.nodeId] = nodeIdx;
  const { job } = await launch(w);
  await w.fund(job.id, job);
  await prov.attestJob(job.id);
  return { w, prov, job };
}

test('the link is off by default and the endpoint says so', async () => {
  assert.equal(loadConfig().verifierLink.mode, 'off');
  const w = await world();
  try {
    assert.equal(w.app.verifierLink, undefined);
    const prov = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    await w.tick();
    const r: any = await w.buyer.client.jobs.verifier(job.id);
    assert.deepEqual(r.verifier, { status: 'not_linked' });
  } finally {
    await w.close();
  }
});

test('a running job is registered, closed when it ends, and its verdict is recorded but not acted on', async () => {
  const v = new FakeVerifier();
  const { w, job } = await running(v, 7);
  try {
    assert.ok(w.app.verifierLink);
    await w.tick();
    assert.equal(v.registered.length, 1);
    const doc = w.app.market.getJobDoc(job.id);
    const input = v.registered[0]!;
    assert.deepEqual(input, jobInputFor(doc, 7));
    assert.equal(input.nodeIdx, 7);
    assert.equal(input.skuId, 1, 'H100 is sku 1 on the verifier');
    assert.equal(input.validated, false);
    assert.equal(input.buyer.toLowerCase(), w.buyer.signer.address.toLowerCase());
    let r: any = await w.buyer.client.jobs.verifier(job.id);
    assert.equal(r.verifier.status, 'registered');
    assert.match(r.verifier.job_key, /^0x[0-9a-f]{64}$/);
    assert.equal(r.verifier.mode, 'log_only');
    const key = r.verifier.job_key as Hex;

    await w.tick();
    assert.equal(v.registered.length, 1, 'registered once');

    // the buyer closes; the link closes the job on the verifier
    const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    await w.buyer.client.jobs.close(job.id, cpv.preview_id);
    await w.tick();
    assert.deepEqual(v.closed, [key]);
    r = await w.buyer.client.jobs.verifier(job.id);
    assert.equal(r.verifier.status, 'closed');

    // no verdict yet; once judged on chain it is recorded and shown, and the rental is untouched
    const stateBefore = w.app.market.getJobDoc(job.id).state;
    v.verdicts.set(key, { state: 2, flags: 0 });
    await w.tick();
    assert.equal((await w.buyer.client.jobs.verifier(job.id) as any).verifier.status, 'closed', 'polled at most every 2 minutes');
    w.clock.advance(VERDICT_POLL_MS / 1000 + 1);
    await w.tick();
    r = await w.buyer.client.jobs.verifier(job.id);
    assert.equal(r.verifier.status, 'judged');
    assert.equal(r.verifier.verdict, 'mismatch');
    assert.equal(w.app.market.getJobDoc(job.id).state === stateBefore || ['settled', 'refunded', 'closing'].includes(w.app.market.getJobDoc(job.id).state), true, 'a verdict never moves the job');
  } finally {
    await w.close();
  }
});

test('a node without a verifier record is skipped with the reason, and the rental runs as before', async () => {
  const v = new FakeVerifier();
  const w = await world(linkCfg({}), { verifierPort: v });
  try {
    const prov = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    await w.tick();
    assert.equal(v.registered.length, 0);
    const r: any = await w.buyer.client.jobs.verifier(job.id);
    assert.equal(r.verifier.status, 'skipped');
    assert.match(r.verifier.reason, /no verifier node record/);
    assert.equal(w.app.market.getJobDoc(job.id).state, 'streaming');
  } finally {
    await w.close();
  }
});

test('a verifier outage is retried with a pause, gives up after the limit, and never fails the tick', async () => {
  const v = new FakeVerifier();
  v.failRegister = 100;
  const w = await world(linkCfg({}), { verifierPort: v });
  try {
    const prov = await w.addProvider();
    w.app.cfg.verifierLink.nodes[prov.nodeId] = 3;
    const { job } = await launch(w);
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    for (let i = 0; i < MAX_TRIES + 3; i++) {
      await prov.heartbeat(); // keep the rental itself healthy while the clock moves
      await w.tick(); // never throws
      w.clock.advance(RETRY_MS / 1000 + 1);
    }
    const rec = w.app.verifierLink!.get(job.id)!;
    assert.equal(rec.status, 'error');
    assert.equal(rec.tries, MAX_TRIES);
    assert.match(rec.reason!, /rpc down/);
    assert.equal(v.failRegister, 100 - MAX_TRIES, 'no attempts past the limit');
    assert.notEqual(w.app.market.getJobDoc(job.id).state, 'closing', 'the outage did not end the rental');
  } finally {
    await w.close();
  }
});

test('the endpoint shows a job only to its own buyer', async () => {
  const v = new FakeVerifier();
  const { w, job } = await running(v);
  try {
    const p = w.providers[0]!;
    await assert.rejects(() => p.client.jobs.verifier(job.id), /not found|404/);
  } finally {
    await w.close();
  }
});

test('mainnet refuses an in-process marketplace key, and log mode needs a market id and signer', () => {
  const env = (e: Record<string, string>) => {
    const saved = { ...process.env };
    Object.assign(process.env, e);
    try {
      return loadConfig();
    } finally {
      for (const k of Object.keys(e)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  };
  assert.throws(() => env({ ATTESTA_VERIFIER_MODE: 'log' }), /ATTESTA_VERIFIER_MARKET_ID/);
  assert.throws(() => env({ ATTESTA_VERIFIER_MODE: 'log', ATTESTA_VERIFIER_MARKET_ID: '1' }), /ATTESTA_VERIFIER_SIGNER is required/);
  assert.throws(() => env({ ATTESTA_VERIFIER_MODE: 'log', ATTESTA_VERIFIER_MARKET_ID: '1', ATTESTA_VERIFIER_SIGNER: 'env' }), /testnet only/);
  assert.throws(() => env({ ATTESTA_VERIFIER_NODES: '[1]' }), /JSON object/);
  assert.throws(() => env({ ATTESTA_VERIFIER_NODES: '{"n": -1}' }), /whole number/);
  assert.throws(() => env({ ATTESTA_VERIFIER_MODE: 'on' }), /ATTESTA_VERIFIER_MODE/);
  const ok = env({ ATTESTA_VERIFIER_MODE: 'log', ATTESTA_VERIFIER_MARKET_ID: '2', ATTESTA_VERIFIER_SIGNER: 'aws-kms:key-1:0x00000000000000000000000000000000000000aa', ATTESTA_VERIFIER_NODES: '{"node-1": 0}' });
  assert.equal(ok.verifierLink.marketId, 2);
  assert.deepEqual(ok.verifierLink.nodes, { 'node-1': 0 });
});
