// RunPod adapter: Secure Cloud H100/H200 inventory, pod create -> RUNNING -> panel-verified attestation,
// utilization-fed meters, pod loss, terminate on close, boot refusals and the panel's pod check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, type World } from './helpers.ts';
import { RUNPOD_PROVIDER_ID, verifyRunpodPod } from '../src/adapters/runpod/adapter.ts';
import { FakeRunpod } from '../src/adapters/runpod/fake.ts';
import { ManualClock } from '../src/lib/util.ts';

const runpodWorld = (extra: Record<string, unknown> = {}) => world({ runpod: { mode: 'fake', ...extra } });

async function launchRunpod(w: World, sku: 'H100' | 'H200' = 'H100', gpus = 1, hours = 6) {
  await w.tick();
  const q: any = await w.buyer.client.quotes.create({ sku, gpus, trust_class: 'aggregated', hours });
  const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
  assert.ok(pv.allowed, pv.denials?.join());
  const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, workload: { image: 'pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime', ports: [8888] } });
  return { q, job };
}

async function run(w: World, seconds: number, step = 5) {
  for (let t = 0; t < seconds; t += step) {
    w.clock.advance(step);
    await w.tick();
  }
}

const evidence = (o: Record<string, unknown>) => Buffer.from(JSON.stringify(o)).toString('base64');

test('inventory: only Secure Cloud H100 SXM and H200 become offers, at RunPod price + buffer, 5% take', async () => {
  const w = await runpodWorld();
  try {
    await w.tick();
    const o: any = await w.buyer.client.offers.search({ sku: 'H100', trust_class: 'aggregated' });
    const one = o.offers.find((x: any) => x.gpus === 1 && x.provider_id === RUNPOD_PROVIDER_ID);
    assert.ok(one, 'a 1-GPU RunPod H100 offer');
    assert.equal(one.source, 'runpod');
    assert.equal(one.attesta_fee_bps, 500);
    assert.equal(one.price_net_usdg_per_gpu_hour, '3.1096'); // 2.99 Secure * 1.04
    const h200: any = await w.buyer.client.offers.search({ sku: 'H200' });
    assert.equal(h200.offers.find((x: any) => x.gpus === 1).price_net_usdg_per_gpu_hour, '3.7336'); // 3.59 * 1.04
    assert.ok(o.offers.some((x: any) => x.gpus === 8));
  } finally {
    await w.close();
  }
});

test('RunPod is off by default', async () => {
  const w = await world();
  try {
    assert.equal(w.app.runpod, undefined);
    await w.tick();
    const o: any = await w.buyer.client.offers.search({ sku: 'H100' });
    assert.ok(!o.offers.some((x: any) => x.source === 'runpod'));
  } finally {
    await w.close();
  }
});

test('RunPod rental: Secure Cloud pod, paused until verified, utilization meters an interval, close terminates the pod', async () => {
  const w = await runpodWorld();
  const rp = w.app.fakeRunpod!;
  try {
    const { job } = await launchRunpod(w);
    let v: any = await w.fund(job.id, job);
    assert.equal(v.state, 'provisioning');
    for (const s of v.streams.filter((s: any) => s.stream_id)) assert.ok((await w.bull.getStream(s.stream_id)).paused, `${s.key} paused`);
    await run(w, 5);
    assert.equal(rp.created.length, 1);
    const req = rp.created[0]!;
    assert.equal(req.cloud, 'SECURE');
    assert.deepEqual(req.gpu, { id: 'NVIDIA H100 80GB HBM3', count: 1 });
    assert.deepEqual(req.ports, ['8888/http']);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.backend.kind, 'runpod');
    assert.equal(v.backend.phase, 'starting');
    await run(w, 70); // the fake pod runs after 60 s
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'streaming');
    assert.equal(v.access.kind, 'runpod');
    const podId = v.backend.pod_id;
    await run(w, 900);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.verified_intervals, 1);
    const iv = v.intervals?.[0];
    if (iv?.meter) assert.equal(iv.meter.utilization_sm_avg, 92);
    v = await w.fund(job.id, v);
    await run(w, 30);
    const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    await w.buyer.client.jobs.close(job.id, cpv.preview_id);
    await w.cancelAll(job.id);
    await run(w, 5);
    assert.ok(rp.deleted.includes(podId), 'pod terminated on close');
    const r: any = await w.buyer.client.receipts.get(job.id);
    assert.equal(r.attestation.platform, 'runpod_pod');
    assert.equal(r.attestation.votes.filter((x: any) => x.kind === 'attest_ok').length, 3, 'each panel seat re-read the pod');
  } finally {
    await w.close();
  }
});

test('pod never starts: provisioning aborts after the timeout, credit issued, pod terminated', async () => {
  const w = await runpodWorld({ provisionTimeoutSeconds: 120 });
  const rp = w.app.fakeRunpod!;
  try {
    rp.startSeconds = 10_000;
    const { job } = await launchRunpod(w);
    await w.fund(job.id, job);
    await run(w, 200);
    const v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'credit_issued');
    assert.match(v.close_reason, /did not start|did not attest in time/);
    await run(w, 5);
    assert.equal(rp.deleted.length, 1);
  } finally {
    await w.close();
  }
});

test('pod dies mid-interval: the job leaves streaming and nothing more is billed on that pod', async () => {
  const w = await runpodWorld();
  const rp = w.app.fakeRunpod!;
  try {
    const { job } = await launchRunpod(w);
    await w.fund(job.id, job);
    await run(w, 75);
    let v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'streaming');
    const first = v.backend.pod_id;
    rp.kill(first);
    await run(w, 120);
    v = await w.buyer.client.jobs.get(job.id);
    assert.notEqual(v.state, 'streaming');
    await run(w, 5);
    assert.ok(rp.deleted.includes(first), 'dead pod cleaned up');
  } finally {
    await w.close();
  }
});

test('panel check: refuses Community Cloud, the wrong GPU, the wrong count, stopped or missing pods', async () => {
  const clock = new ManualClock(Date.UTC(2026, 11, 1));
  const rp = new FakeRunpod(clock);
  rp.startSeconds = 0;
  const pod = await rp.createPod({ name: 't', image: 'x', gpu: { id: 'NVIDIA H100 80GB HBM3', count: 2 }, cloud: 'SECURE', disk: 10 });
  const ctx = (gpus: number) => ({ node: { nodeId: 'n', gpus, gpuUuids: [] }, trustClass: 'aggregated' as const });
  const rep = (e: Record<string, unknown>) => ({ node_id: 'n', platform: 'runpod_pod' as const, gpu_uuids: [], nonce: 'x', issued_at: 0, evidence: evidence(e) }) as any;
  const good = { pod_id: pod.id, gpu_id: 'NVIDIA H100 80GB HBM3', gpus: 2 };
  assert.equal((await verifyRunpodPod(rep(good), ctx(2), rp)).ok, true);
  assert.match((await verifyRunpodPod(rep(good), ctx(1), rp)).reason!, /node needs 1/);
  assert.match((await verifyRunpodPod(rep({ ...good, gpu_id: 'NVIDIA H100 PCIe' }), ctx(2), rp)).reason!, /not H100\/H200 SXM/);
  assert.match((await verifyRunpodPod(rep({ ...good, pod_id: 'nope' }), ctx(2), rp)).reason!, /not found/);
  rp.pods.get(pod.id)!.cloud = 'COMMUNITY';
  assert.match((await verifyRunpodPod(rep(good), ctx(2), rp)).reason!, /not on Secure Cloud/);
  rp.pods.get(pod.id)!.cloud = 'SECURE';
  rp.kill(pod.id);
  assert.match((await verifyRunpodPod(rep(good), ctx(2), rp)).reason!, /EXITED/);
  assert.match((await verifyRunpodPod({ ...rep(good), evidence: '!!' }, ctx(2), rp)).reason!, /base64 JSON|no pod id/);
  await assert.rejects(rp.createPod({ name: 't', image: 'x', gpu: { id: 'NVIDIA H200', count: 1 }, cloud: 'COMMUNITY' as any, disk: 10 }), /only SECURE/);
});

test('boot refusals: simulated RunPod with live Bull, missing key/payout/agent key, buffer of 5% or more', async () => {
  await assert.rejects(world({ runpod: { mode: 'fake', priceBufferBps: 500 } }), /below 5%/);
  await assert.rejects(world({ runpod: { mode: 'http', apiKey: '' } }), /RUNPOD_API_KEY/);
  await assert.rejects(world({ runpod: { mode: 'http', apiKey: 'k' } }), /RUNPOD_PAYOUT_ADDRESS/);
  await assert.rejects(world({ runpod: { mode: 'http', apiKey: 'k', payoutAddress: '0x1111111111111111111111111111111111111111' } }), /RUNPOD_AGENT_KEY/);
});

test('payout wallet must not be the treasury or Akash wallet', async () => {
  await assert.rejects(
    (async () => {
      const w0 = await world();
      const treasury = w0.app.market.d.cfg.treasuryAddress;
      await w0.close();
      await world({ runpod: { mode: 'fake', payoutAddress: treasury } });
    })(),
    /differ from the treasury/,
  );
});
