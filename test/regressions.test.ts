// Regression tests for bugs found in the first diagnosis pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, world } from './helpers.ts';
import { toRaw } from '../src/lib/money.ts';

test('a paid stream id cannot back two jobs', async () => {
  const w = await world();
  try {
    await w.addProvider();
    await w.addProvider();
    const a = await launch(w);
    const b = await launch(w);
    const fa = a.job.next_actions.find((x: any) => x.stream_key === 'slice:0');
    const { streamId } = w.bull.sendStreamSteps(fa.steps);
    await w.buyer.client.jobs.funded(a.job.id, 'slice:0', streamId);
    await assert.rejects(w.buyer.client.jobs.funded(b.job.id, 'slice:0', streamId), (e: any) => e.code === 'stream_reused' || e.code === 'stream_mismatch');
  } finally {
    await w.close();
  }
});

test('two concurrent launches cannot double-book one GPU', async () => {
  const w = await world();
  try {
    await w.addProvider();
    const q1: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const q2: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const p1: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q1.quote_id });
    const p2: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q2.quote_id });
    const results = await Promise.allSettled([
      w.buyer.client.jobs.launch({ preview_id: p1.preview_id, quote_id: q1.quote_id }),
      w.buyer.client.jobs.launch({ preview_id: p2.preview_id, quote_id: q2.quote_id }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const rej = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.equal(rej.reason.code, 'inventory_unavailable');
  } finally {
    await w.close();
  }
});

test('a failed launch does not burn the preview', async () => {
  const w = await world();
  try {
    await w.addProvider();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    const orig = w.bull.createStream.bind(w.bull);
    w.bull.createStream = async () => {
      throw Object.assign(new Error('Bull is down'), {});
    };
    await assert.rejects(w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id }));
    w.bull.createStream = orig;
    const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id });
    assert.equal(job.state, 'bond_ready', 'same preview works once Bull is back, and the node was released');
  } finally {
    await w.close();
  }
});

test('Idempotency-Key replays return the stored response without a second job', async () => {
  const w = await world();
  try {
    await w.addProvider();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    // a fresh login gives this raw-fetch test its own key (same wallet)
    const ch: any = await w.buyer.client.auth.challenge(w.buyer.signer.address);
    const { api_key } = await w.buyer.client.auth.login(ch.nonce, await w.buyer.signer.signText(ch.message));
    const send = () => fetch(`${w.url}/v1/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}`, 'idempotency-key': 'same-key-123' }, body: JSON.stringify({ preview_id: pv.preview_id, quote_id: q.quote_id }) });
    const r1: any = await (await send()).json();
    const r2: any = await (await send()).json();
    assert.ok(r1.id);
    assert.equal(r1.id, r2.id);
    assert.equal((await w.buyer.client.jobs.list()).jobs.length, 1, 'only one job was created');
    const missing = await fetch(`${w.url}/v1/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` }, body: '{}' });
    assert.equal(missing.status, 400);
  } finally {
    await w.close();
  }
});

test('after a failover the interrupted interval stays cancellable while the new host streams', async () => {
  const w = await world();
  try {
    const a = await w.addProvider({ price: '2.00' });
    const { job } = await launch(w);
    const b = await w.addProvider({ price: '1.90' });
    await w.fund(job.id, job);
    await a.attestJob(job.id);
    w.clock.advance(60);
    await b.heartbeat();
    await w.tick();
    let v: any = await w.fund(job.id); // fund replacement without cancelling the old interval
    v = await b.attestJob(job.id);
    assert.equal(v.state, 'streaming');
    const cancel = v.next_actions.find((x: any) => x.kind === 'cancel');
    assert.ok(cancel, 'cancel for the interrupted interval is still offered');
    assert.equal(cancel.stream_key, 'slice:0');
  } finally {
    await w.close();
  }
});

test('extend adds intervals and a fee stream that waits its turn', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const { job } = await launch(w, { hours: 6 });
    await w.fund(job.id, job);
    await p.attestJob(job.id);
    const pv: any = await w.buyer.client.spend.preview({ action: 'extend', job_id: job.id, extra_hours: 1 });
    assert.ok(pv.allowed, pv.denials.join());
    let v: any = await w.buyer.client.jobs.extend(job.id, pv.preview_id, 1);
    assert.equal(v.planned_intervals, 28);
    v = await w.fund(job.id, v);
    const ext = v.streams.find((s: any) => s.key === 'fee:1');
    assert.equal(ext.status, 'paused', 'extension fee does not vest alongside the first fee stream');
    await assert.rejects(w.buyer.client.jobs.extend(job.id, pv.preview_id, 1), (e: any) => e.code === 'preview_used');
  } finally {
    await w.close();
  }
});

test('policy: loosening needs a fresh wallet signature; tightening does not; junk is rejected', async () => {
  const w = await world();
  try {
    await w.buyer.client.policy.set({ hourlyCapUsdg: '50' });
    await assert.rejects(w.buyer.client.policy.set({ hourlyCapUsdg: '500' }), (e: any) => e.code === 'reauth_required');
    const ch: any = await w.buyer.client.auth.policyChallenge(w.buyer.signer.address, { hourlyCapUsdg: '500' });
    const p: any = await w.buyer.client.policy.set({ hourlyCapUsdg: '500', reauth: { nonce: ch.nonce, signature: await w.buyer.signer.signText(ch.message) } });
    assert.equal(p.hourlyCapUsdg, '500');
    await assert.rejects(w.buyer.client.policy.set({ allowTrustClasses: ['made_up'] }), (e: any) => e.code === 'bad_policy');
    await assert.rejects(w.buyer.client.policy.set({ requirePreview: false, hourlyCapUsdg: 7 } as any), (e: any) => e.code === 'bad_policy');
    const cur: any = await w.buyer.client.policy.get();
    assert.equal(cur.requirePreview, true);
  } finally {
    await w.close();
  }
});

test('provider re-registration keeps a busy node busy and cannot swap its hardware', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const { job } = await launch(w);
    const body = { payout_wallet: p.wallet.address, agent_key: p.agent.address, trust_class: 'bonded_attested', region: 'us-east', nodes: [{ node_id: p.nodeId, sku: 'H100', gpus: 1, gpu_uuids: p.uuids, price_net_usdg_per_gpu_hour: '2.50', measurement: p.measurement }] };
    await p.client.providers.register(body);
    const offers: any = await w.buyer.client.offers.search({ sku: 'H100' });
    assert.equal(offers.offers.length, 0, 'node is still busy with the job');
    await assert.rejects(p.client.providers.register({ ...body, nodes: [{ ...body.nodes[0], measurement: 'sha256:other' }] }), (e: any) => e.code === 'node_busy');
    const v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'bond_ready');
  } finally {
    await w.close();
  }
});

test('sign-in rejects a signature from another wallet; API errors are well-formed', async () => {
  const w = await world();
  try {
    const { signerFromKey } = await import('../src/trust/signing.ts');
    const other = signerFromKey(undefined, { allowEphemeral: true });
    const ch: any = await w.buyer.client.auth.challenge(w.buyer.signer.address);
    await assert.rejects(w.buyer.client.auth.login(ch.nonce, await other.signText(ch.message)), (e: any) => e.code === 'bad_signature');
    const r405 = await fetch(`${w.url}/v1/skus`, { method: 'DELETE' });
    assert.equal(r405.status, 405);
    const rbad = await fetch(`${w.url}/v1/quotes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
    assert.equal(rbad.status, 400);
    assert.equal(((await rbad.json()) as any).error.code, 'bad_json');
    const r401 = await fetch(`${w.url}/v1/jobs`);
    assert.equal(r401.status, 401);
  } finally {
    await w.close();
  }
});

test('a meter for an interval that is not streaming is refused', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    await p.attestJob(job.id);
    w.clock.advance(900);
    await p.meter(job.id);
    // replay a meter for the already-verified interval 0
    await assert.rejects(p.client.providers.pushMeter(job.id, { job_id: job.id, interval_index: 0 }, '0x00'), (e: any) => e.code === 'interval_not_open');
    const v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.verified_intervals, 1);
    assert.ok(toRaw(v.current_interval.net_usdg) > 0n);
  } finally {
    await w.close();
  }
});
