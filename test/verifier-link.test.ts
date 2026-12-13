// The log-only link to the onchain Attesta verifier: a job that runs is registered, closed when it ends, and
// the verdict is recorded and shown to its buyer. Nothing about the rental changes, and a verifier outage
// never fails the worker tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, toHex, type Hex } from 'viem';
import { world, launch } from './helpers.ts';
import { jobInputFor, MAX_TRIES, RETRY_MS, VERDICT_POLL_MS, type JobInputV, type VerifierPort, type VerdictV } from '../src/verifierLink/link.ts';
import { loadConfig } from '../src/config.ts';
import type { NodeRecord, Report } from '@attesta/core';
import { COMMIT_WINDOW_S, commitSigner, digestOf, gpuNameForReport } from '../src/verifierLink/reports.ts';
import { ProviderReporter } from '../src/verifierLink/agent.ts';

const REGISTRY = '0x00000000000000000000000000000000000000e1' as Hex;
const CHAIN = 46630;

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
  commits: { jobKey: Hex; party: 0 | 1; digest: Hex; signer: Hex | null }[] = [];
  reveals: { jobKey: Hex; party: 0 | 1; report: Report; other?: Report }[] = [];
  nodes: NodeRecord[] = [];
  async info() {
    return { chainId: CHAIN, registry: REGISTRY, marketId: 1 };
  }
  async commitBySig(jobKey: Hex, party: 0 | 1, digest: Hex, sig: Hex) {
    this.commits.push({ jobKey, party, digest, signer: await commitSigner(CHAIN, REGISTRY, jobKey, party, digest, sig) });
  }
  async reveal(jobKey: Hex, party: 0 | 1, report: Report, other?: Report) {
    this.reveals.push({ jobKey, party, report, ...(other ? { other } : {}) });
  }
  async nodeNonce() {
    return this.nodes.length;
  }
  async registerNodeBySig(n: NodeRecord) {
    this.nodes.push(n);
    return 3;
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

test('gpu names are stated as the alias the registry knows', () => {
  assert.equal(gpuNameForReport('synthetic H100 name'), 'h100');
  assert.equal(gpuNameForReport('synthetic H200 name'), 'h200');
  assert.equal(gpuNameForReport('h100'), 'h100');
  assert.equal(gpuNameForReport('synthetic unknown gpu'), 'synthetic unknown gpu', 'an unknown name is kept and compares as a mismatch');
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

const GPU = 'GPU-4a8a1f2e-90b1-4c55-a1d2-1f00c0ffee01';

async function closed(v: FakeVerifier) {
  const r = await running(v, 7);
  const { w, job } = r;
  await w.tick(); // registered
  const t0 = Math.floor(w.clock.now() / 1000);
  // the buyer's observer, inside the rental
  await w.buyer.client.jobs.verifierObservation(job.id, { uuids: [GPU], gpu_name: 'synthetic H100 name', vram_mib: 81559, up: [[t0 - 60, t0 + 3600]], tflops_milli: 501300 });
  const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
  await w.buyer.client.jobs.close(job.id, cpv.preview_id);
  await w.tick(); // closed on the verifier
  return r;
}

test('provider and buyer reports are relayed without gas, revealed after the commit window, and the verdict follows', async () => {
  const v = new FakeVerifier();
  const { w, prov, job } = await closed(v);
  try {
    const key = v.closed[0]!;
    // the provider agent: its own metered intervals, signed with the agent key
    const reporter = new ProviderReporter({ uuids: prov.uuids, gpuName: 'synthetic H100 name', vramMib: 81559, tflopsMilli: 501300, signTypedData: (td) => prov.agent.signTypedData(td), nowS: () => Math.floor(w.clock.now() / 1000), log: () => {} });
    const pv: any = (await prov.client.providers.jobVerifier(job.id)).verifier;
    assert.equal(pv.status, 'closed');
    assert.equal(pv.commit_open, true);
    reporter.meter(job.id, pv.started_at, pv.ended_at, true);
    reporter.measured(job.id, 612_000); // the benchmark run before this job's handoff
    reporter.stopped(job.id);
    await reporter.tick(prov.client.providers);
    assert.equal(v.commits.length, 0, 'the API only queues; the worker relays');
    await w.tick();
    assert.equal(v.commits.length, 1);
    assert.equal(v.commits[0]!.party, 0);
    assert.equal(v.commits[0]!.signer?.toLowerCase(), prov.agent.address.toLowerCase(), 'signed by the agent key');

    // the buyer signs the report Attesta built from its own readings
    let bv: any = (await w.buyer.client.jobs.verifier(job.id)).verifier;
    assert.equal(bv.buyer_report.state, 'none');
    assert.equal(bv.buyer_report.observed, true);
    assert.equal(bv.buyer_report.report.priceMicroPerHour, pv.price_micro_per_hour, 'both state the listed price');
    const sig = await w.buyer.signer.signTypedData(bv.buyer_report.typed_data);
    const out: any = await w.buyer.client.jobs.verifierCommit(job.id, sig);
    assert.equal(out.status, 'queued');
    assert.equal((await w.buyer.client.jobs.verifier(job.id) as any).verifier.buyer_report.state, 'queued');
    await w.tick();
    assert.equal(v.commits[1]!.party, 1);
    assert.equal(v.commits[1]!.signer?.toLowerCase(), w.buyer.signer.address.toLowerCase());
    await assert.rejects(() => w.buyer.client.jobs.verifierCommit(job.id, sig), /already committed/);

    // nothing is revealed inside the commit window; both are revealed after it
    await w.tick();
    assert.equal(v.reveals.length, 0);
    w.clock.advance(COMMIT_WINDOW_S + 25);
    await w.tick();
    assert.deepEqual(v.reveals.map((x) => x.party).sort(), [0, 1]);
    assert.equal(digestOf(v.reveals.find((x) => x.party === 1)!.report), v.commits[1]!.digest, 'the revealed report is the one the buyer signed');
    assert.equal(v.reveals.find((x) => x.party === 0)!.report.tflopsMilli, 612_000, "the job's own benchmark, not the fallback");
    assert.equal(v.reveals.find((x) => x.party === 1)!.report.tflopsMilli, 501_300);
    assert.equal(v.reveals[0]!.other, undefined);
    assert.equal(digestOf(v.reveals[1]!.other!), digestOf(v.reveals[0]!.report), 'the second reveal carries the first report');
    bv = (await w.buyer.client.jobs.verifier(job.id)).verifier;
    assert.deepEqual(bv.reports, { provider: 'revealed', buyer: 'revealed' });

    // the second reveal judged the job: the verdict is read at once (log only)
    v.verdicts.set(key, { state: 0, flags: 0 });
    await w.tick();
    bv = (await w.buyer.client.jobs.verifier(job.id)).verifier;
    assert.equal(bv.status, 'judged');
    assert.equal(bv.verdict, 'match');
  } finally {
    await w.close();
  }
});

test('commits are refused after the window, with a wrong window, and from the wrong signer', async () => {
  const v = new FakeVerifier();
  const { w, prov, job } = await closed(v);
  try {
    const pv: any = (await prov.client.providers.jobVerifier(job.id)).verifier;
    const reporter = new ProviderReporter({ uuids: prov.uuids, gpuName: 'synthetic H100 name', vramMib: 81559, tflopsMilli: 501300, signTypedData: (td) => prov.agent.signTypedData(td), nowS: () => Math.floor(w.clock.now() / 1000), log: () => {} });
    // a report that does not state the job's window
    const bad = { ...(await w.buyer.client.jobs.verifier(job.id) as any).verifier.buyer_report.report, startedAt: pv.started_at + 5 };
    await assert.rejects(() => prov.client.providers.verifierCommit(job.id, bad, `0x${'11'.repeat(65)}`), /window and price/);
    // the buyer signing with another key
    const bv: any = (await w.buyer.client.jobs.verifier(job.id)).verifier;
    await assert.rejects(async () => w.buyer.client.jobs.verifierCommit(job.id, await prov.agent.signTypedData(bv.buyer_report.typed_data)), /not the buyer/);
    // after the window
    w.clock.advance(COMMIT_WINDOW_S);
    await assert.rejects(async () => w.buyer.client.jobs.verifierCommit(job.id, await w.buyer.signer.signTypedData(bv.buyer_report.typed_data)), /commit window/);
    reporter.meter(job.id, pv.started_at, pv.ended_at, true);
    reporter.stopped(job.id);
    await reporter.tick(prov.client.providers);
    await w.tick();
    assert.equal(v.commits.length, 0, 'the agent stops once the window is over');
    assert.deepEqual(reporter.pending(), []);
    // only the job's own provider sees its provider view
    await assert.rejects(() => w.buyer.client.providers.jobVerifier(job.id), /not found|404|provider/);
  } finally {
    await w.close();
  }
});

test('a node registered through the link is used for its jobs, and its agent must sign the provider report', async () => {
  const v = new FakeVerifier();
  const w = await world(linkCfg({}), { verifierPort: v });
  try {
    const prov = await w.addProvider();
    const prep: any = await prov.client.providers.verifierNodePrepare({ node_id: prov.nodeId, agent: prov.agent.address, gpu_name: 'synthetic H100 name', vram_mib: 81559 });
    assert.equal(prep.record.marketId, 1);
    assert.equal(prep.record.gpuCount, prov.uuids.length);
    const td = { ...prep.typed_data, message: { ...prep.typed_data.message, priceMicroPerHour: BigInt(prep.typed_data.message.priceMicroPerHour) } };
    await assert.rejects(async () => prov.client.providers.verifierNode(prov.nodeId, prep.record, await prov.wallet.signTypedData(td)), /agent key/);
    const r: any = await prov.client.providers.verifierNode(prov.nodeId, prep.record, await prov.agent.signTypedData(td));
    assert.equal(r.status, 'queued');
    await assert.rejects(async () => prov.client.providers.verifierNode(prov.nodeId, prep.record, await prov.agent.signTypedData(td)), /already queued/);
    await w.tick(); // the worker relays it
    assert.deepEqual(await prov.client.providers.verifierNodeStatus(prov.nodeId), { node_id: prov.nodeId, status: 'registered', agent: prov.agent.address, node_idx: 3 });
    await assert.rejects(async () => prov.client.providers.verifierNode(prov.nodeId, prep.record, await prov.agent.signTypedData(td)), /already verifier node/);

    const { job } = await launch(w);
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    await w.tick();
    assert.equal(v.registered[0]!.nodeIdx, 3, 'no ATTESTA_VERIFIER_NODES entry needed');
    const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    await w.buyer.client.jobs.close(job.id, cpv.preview_id);
    await w.tick();
    // a provider report signed by another key than the node's agent is refused before any gas is spent
    const wrong = new ProviderReporter({ uuids: prov.uuids, gpuName: 'synthetic H100 name', vramMib: 81559, tflopsMilli: 501300, signTypedData: (t) => prov.wallet.signTypedData(t), nowS: () => Math.floor(w.clock.now() / 1000), log: () => {} });
    wrong.stopped(job.id);
    await wrong.tick(prov.client.providers);
    await w.tick();
    assert.equal(v.commits.length, 0);
  } finally {
    await w.close();
  }
});
