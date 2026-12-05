// Akash adapter: audited inventory, deployment -> bid -> lease -> panel-verified attestation,
// paused payments during spin-up, liveness, metering, failover, and cleanup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, type World } from './helpers.ts';
import { buildSdl } from '../src/adapters/akash/sdl.ts';
import { AKASH_PROVIDER_ID } from '../src/adapters/akash/adapter.ts';
import { AkashError, type AkashDeployment } from '../src/adapters/akash/client.ts';
import { toRaw } from '../src/lib/money.ts';

const akashWorld = (extra: Record<string, unknown> = {}) => world({ akash: { mode: 'fake', ...extra } });

async function launchAkash(w: World, hours = 6) {
  await w.tick();
  const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'aggregated', hours });
  const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
  assert.ok(pv.allowed, pv.denials?.join());
  const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, workload: { image: 'pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime', command: 'python train.py', ports: [8888] } });
  return { q, job };
}

/** Run worker passes, advancing the clock in small steps (the real loop ticks every 5 s). */
async function run(w: World, seconds: number, step = 5) {
  for (let t = 0; t < seconds; t += step) {
    w.clock.advance(step);
    await w.tick();
  }
}

test('inventory: only audited, online, reliable Akash providers become offers, priced at market max + buffer, 5% take', async () => {
  const w = await akashWorld();
  try {
    await w.tick();
    const o: any = await w.buyer.client.offers.search({ sku: 'H100', trust_class: 'aggregated' });
    assert.ok(o.offers.length > 0);
    const one = o.offers.find((x: any) => x.gpus === 1);
    assert.equal(one.provider_id, AKASH_PROVIDER_ID);
    assert.equal(one.source, 'akash');
    assert.equal(one.attesta_fee_bps, 500);
    assert.equal(one.price_net_usdg_per_gpu_hour, '3.2864'); // 3.16 max * 1.04
    // audited capacity: 8 + 24 GPUs (the unaudited 16 and offline 8 are excluded) -> 8-GPU shape exists
    assert.ok(o.offers.some((x: any) => x.gpus === 8));
    const h200: any = await w.buyer.client.offers.search({ sku: 'H200' });
    assert.equal(h200.offers.length, 0, 'no audited H200 capacity, no H200 offers');
  } finally {
    await w.close();
  }
});

test('a price buffer of 5% or more is refused at startup', async () => {
  await assert.rejects(world({ akash: { mode: 'fake', priceBufferBps: 500 } }), /below 5%/);
  await assert.rejects(world({ akash: { mode: 'fake', priceBufferBps: 1000 } }), /below 5%/);
});

test('SDL requests the right GPU, audited providers only, and a price cap', () => {
  const sdl = buildSdl({ sku: 'H100', gpus: 2, image: 'nvidia/cuda:12.4.1-base-ubuntu22.04', ports: [8888], auditors: ['akash1365yvmc4s7awdyj3n2sav7xfx76adc6dnmlx63'], maxUactPerBlock: 5793.9, cpuPerGpu: 8, memGiPerGpu: 64, storageGi: 200 });
  assert.match(sdl, /gpu:\n\s+units: 2\n\s+attributes:\n\s+vendor:\n\s+nvidia:\n\s+- model: h100\n\s+ram: 80Gi/);
  assert.match(sdl, /signedBy:\n\s+anyOf:\n\s+- "akash1365yvmc4s7awdyj3n2sav7xfx76adc6dnmlx63"/);
  assert.match(sdl, /denom: uact\n\s+amount: 5793\n/);
  assert.match(sdl, /units: 16\n/);
  assert.throws(() => buildSdl({ sku: 'H100', gpus: 1, image: 'bad image; rm -rf /', ports: [], auditors: [], maxUactPerBlock: 1, cpuPerGpu: 1, memGiPerGpu: 1, storageGi: 1 }));
});

test('Akash rental: paused until the lease is verified, cheapest audited bid, metered intervals, close tears down', async () => {
  const w = await akashWorld();
  const ak = w.app.fakeAkash!;
  try {
    const { q, job } = await launchAkash(w);
    assert.equal(q.line_items.attestaFeeBps, 500);
    let v: any = await w.fund(job.id, job);
    assert.equal(v.state, 'provisioning');
    // payments are held paused while Akash spins up
    for (const s of v.streams.filter((s: any) => s.stream_id)) assert.ok((await w.bull.getStream(s.stream_id)).paused, `${s.key} paused`);
    await run(w, 5);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.backend.phase, 'bidding');
    const dep = ak.openDeployments()[0]!;
    assert.match(dep.sdl, /signedBy/);
    assert.equal(dep.maxUact, 5477, 'cap = 3.2864 USD/h at 1 ACT=$1 and 600 blocks/h');
    const vestedDuringSpinUp = (await w.bull.getStream(v.streams.find((s: any) => s.key === 'slice:0').stream_id)).vested;
    await run(w, 40); // bids arrive after 30 s
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'streaming');
    assert.equal(v.backend.provider, 'akash1auditedcheap', 'cheapest audited bid (the cheaper unaudited bid is ignored)');
    assert.deepEqual(v.access.uris, [`${dep.dseq}.ingress.example.akash`]);
    assert.ok(toRaw(vestedDuringSpinUp) <= toRaw('0.01'), 'buyer paid ~nothing during spin-up');
    // interval 0 runs to completion and is metered by the adapter
    await run(w, 900);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.verified_intervals, 1);
    assert.equal(v.state, 'slice_verified');
    v = await w.fund(job.id, v);
    assert.equal(v.state, 'streaming');
    await run(w, 60);
    const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    v = await w.buyer.client.jobs.close(job.id, cpv.preview_id);
    await w.cancelAll(job.id);
    assert.equal(ak.openDeployments().length, 0, 'Akash deployment closed');
    const r: any = await w.buyer.client.receipts.get(job.id);
    assert.equal(r.trust_class, 'aggregated');
    assert.equal(r.attestation.platform, 'akash_lease');
    assert.equal(r.attestation.votes.filter((x: any) => x.kind === 'attest_ok').length, 3, 'each panel seat re-read the lease');
  } finally {
    await w.close();
  }
});

test('lease lost mid-interval: panel pauses, job fails over to a new deployment on a different audited provider', async () => {
  const w = await akashWorld();
  const ak = w.app.fakeAkash!;
  try {
    const { job } = await launchAkash(w);
    await w.fund(job.id, job);
    await run(w, 45);
    let v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'streaming');
    const first = v.backend.dseq;
    ak.killLease(first);
    await run(w, 40);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'failover');
    // buyer cancels the interrupted interval and funds the replacement
    for (const x of v.next_actions.filter((x: any) => x.kind === 'cancel')) w.bull.cancel(x.stream_id, w.buyer.signer.address);
    v = await w.fund(job.id, v);
    assert.equal(v.state, 'provisioning');
    await run(w, 45);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'streaming');
    assert.notEqual(v.backend.dseq, first);
    assert.equal(v.backend.provider, 'akash1auditedpricey', 'does not go back to the provider that failed');
    assert.ok(ak.calls.includes(`close:${first}`), 'old deployment closed');
  } finally {
    await w.close();
  }
});

test('no audited bid under the cap: provisioning aborts, credit issued, deployment closed', async () => {
  const w = await akashWorld({ bidWaitSeconds: 60 });
  const ak = w.app.fakeAkash!;
  try {
    ak.bidPrices = { akash1auditedcheap: 99999, akash1auditedpricey: 99999, akash1unaudited: 10 };
    const { job } = await launchAkash(w);
    await w.fund(job.id, job);
    await run(w, 90);
    const v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'credit_issued');
    assert.match(v.close_reason, /no audited Akash bid/);
    assert.equal(ak.openDeployments().length, 0);
  } finally {
    await w.close();
  }
});

test('unreachable provider: falls through to the next audited bid', async () => {
  const w = await akashWorld();
  const ak = w.app.fakeAkash!;
  try {
    ak.unreachable.add('akash1auditedcheap');
    const { job } = await launchAkash(w);
    await w.fund(job.id, job);
    await run(w, 45);
    const v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'streaming');
    assert.equal(v.backend.provider, 'akash1auditedpricey');
  } finally {
    await w.close();
  }
});

test('wrong GPU on the lease: the panel rejects the attestation and nothing is billed', async () => {
  const w = await akashWorld();
  const ak = w.app.fakeAkash!;
  try {
    ak.detectedOverride = 'a100';
    const { job } = await launchAkash(w);
    await w.fund(job.id, job);
    await run(w, 45);
    const v: any = await w.buyer.client.jobs.get(job.id);
    assert.notEqual(v.state, 'streaming');
    const ids = v.streams.filter((s: any) => s.stream_id).map((s: any) => s.stream_id);
    for (const id of ids) assert.ok(toRaw((await w.bull.getStream(id)).vested) <= toRaw('0.01'));
  } finally {
    await w.close();
  }
});

// ---- live test fixes: keep-alive command, block-time fallback, repeated errors, lease grace

async function launchWith(w: World, workload: Record<string, unknown>) {
  await w.tick();
  const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'aggregated', hours: 6 });
  const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
  return (await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, workload })) as any;
}

test('no command and no image: the default image runs the keep-alive sh -c "sleep 86400"', async () => {
  const w = await akashWorld();
  const ak = w.app.fakeAkash!;
  try {
    const job = await launchWith(w, {});
    await w.fund(job.id, job);
    await run(w, 5);
    const sdl = ak.openDeployments()[0]!.sdl;
    assert.match(sdl, /image: "nvidia\/cuda:12\.4\.1-base-ubuntu22\.04"/);
    assert.match(sdl, /command:\n\s+- "sh"\n\s+- "-c"\n\s+args:\n\s+- "sleep 86400"\n/);
  } finally {
    await w.close();
  }
});

test("a buyer's own image without a command keeps the image's own startup (no command added)", async () => {
  const w = await akashWorld();
  const ak = w.app.fakeAkash!;
  try {
    const job = await launchWith(w, { image: 'pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime' });
    await w.fund(job.id, job);
    await run(w, 5);
    const sdl = ak.openDeployments()[0]!.sdl;
    assert.match(sdl, /image: "pytorch\/pytorch:2\.5\.1-cuda12\.4-cudnn9-runtime"/);
    assert.doesNotMatch(sdl, /command:|args:|sleep/);
  } finally {
    await w.close();
  }
});

test('/v1/blocks failing: blocks per hour falls back to 600 (logged) and the deployment is still created', async () => {
  const logs: string[] = [];
  const w = await akashWorld();
  const ak = w.app.fakeAkash!;
  w.app.market.d.log = (m: string) => void logs.push(m);
  try {
    ak.blocksPerHour = async () => {
      throw new AkashError(503, 'akash_http_503', 'Akash GET /v1/blocks?limit=50 -> 503: upstream unavailable');
    };
    const job = await launchWith(w, { image: 'pytorch/pytorch:latest' });
    await w.fund(job.id, job);
    await run(w, 5);
    const dep = ak.openDeployments()[0];
    assert.ok(dep, 'deployment created');
    assert.equal(dep.maxUact, 5477, 'cap computed with 600 blocks/h');
    const v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'provisioning');
    assert.equal(v.backend_error, null);
    assert.ok(logs.some((l) => /blocks per hour unavailable .*503.*using 600/.test(l)), logs.join('\n'));
  } finally {
    await w.close();
  }
});

test('createDeployment failing for over 120 s: backend_error shows it, then the job aborts with that error text', async () => {
  const w = await akashWorld();
  const ak = w.app.fakeAkash!;
  try {
    ak.createDeployment = async () => {
      throw new AkashError(402, 'insufficient_credits', 'Akash POST /v1/deployments -> 402: insufficient Console credits');
    };
    const job = await launchWith(w, { image: 'pytorch/pytorch:latest' });
    await w.fund(job.id, job);
    await run(w, 60);
    let v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'provisioning', 'still retrying');
    assert.equal(v.backend_error.step, 'createDeployment');
    assert.match(v.backend_error.message, /insufficient Console credits/);
    assert.ok(v.backend_error.count >= 10);
    assert.match(v.backend_error.first_at, /Z$/);
    await run(w, 70);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'credit_issued');
    assert.match(v.close_reason, /createDeployment kept failing for over 120 s: Akash POST \/v1\/deployments -> 402: insufficient Console credits/);
  } finally {
    await w.close();
  }
});

test('no active lease on the first read after the lease is created: no abort inside the 30 s grace', async () => {
  const w = await akashWorld();
  const ak = w.app.fakeAkash!;
  try {
    // the first two reads after the lease exists show it not yet active
    let hide = 2;
    const read = ak.deployment.bind(ak);
    ak.deployment = async (dseq: string): Promise<AkashDeployment> => {
      const d = await read(dseq);
      if (d.leases.length && hide > 0) {
        hide--;
        return { ...d, leases: [] };
      }
      return d;
    };
    const job = await launchWith(w, { image: 'pytorch/pytorch:latest' });
    await w.fund(job.id, job);
    let v: any;
    for (let t = 0; t < 60 && hide > 0; t += 5) {
      w.clock.advance(5);
      await w.tick();
    }
    assert.equal(hide, 0, 'both hidden reads happened');
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'provisioning', 'not aborted');
    assert.equal(v.backend.phase, 'starting');
    await run(w, 15);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'streaming', 'the lease showed up and was verified');
  } finally {
    await w.close();
  }
});
