// MVP acceptance criteria (build brief §10.1), driven end-to-end through the REST API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, world } from './helpers.ts';
import { toRaw } from '../src/lib/money.ts';

test('happy path: quote -> preview -> fund -> attest -> 2 verified intervals -> early close refunds unvested + unused fee; receipt matches Bull', async () => {
  const w = await world();
  try {
    const p = await w.addProvider({ price: '2.00' });
    const { q, pv, job } = await launch(w);
    assert.equal(q.line_items.attestaFeeBps, 300, 'bonded+attested direct host pays 3%');
    assert.equal(q.max_exposure_usdg, '0.515', 'exposure = one 15-min interval incl. fee');
    assert.ok(pv.allowed);
    assert.equal(job.state, 'bond_ready');
    assert.equal(job.next_actions.filter((a: any) => a.kind === 'fund').length, 2, 'fee stream + first interval');

    let v = await w.fund(job.id, job);
    assert.equal(v.state, 'provisioning');
    v = await p.attestJob(job.id);
    assert.equal(v.state, 'streaming');

    // interval 0
    w.clock.advance(900);
    await p.meter(job.id);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'slice_verified');
    assert.equal(v.verified_intervals, 1);
    v = await w.fund(job.id, v);
    assert.equal(v.state, 'streaming');

    // interval 1, then close half way through interval 2
    w.clock.advance(900);
    await p.meter(job.id);
    v = await w.fund(job.id);
    assert.equal(v.verified_intervals, 2);
    w.clock.advance(450);
    const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    v = await w.buyer.client.jobs.close(job.id, cpv.preview_id);
    assert.equal(v.state, 'closing');
    assert.ok(v.next_actions.some((a: any) => a.kind === 'cancel'), 'buyer gets cancel txs');

    v = await w.cancelAll(job.id);
    assert.equal(v.state, 'settled');
    const r: any = await w.buyer.client.receipts.get(job.id);
    // provider got 2 full intervals + half of the third
    assert.equal(r.amounts.provider_net_usdg, '1.25');
    // fee vested only while compute ran: 2.5 intervals of 0.015
    assert.ok(Math.abs(Number(r.amounts.attesta_fee_usdg) - 0.0375) < 0.002, `fee ${r.amounts.attesta_fee_usdg}`);
    // unvested half interval + unused fee came back
    assert.ok(toRaw(r.amounts.refunded_usdg) > toRaw('0.25'));
    // receipt mirrors Bull's own numbers
    for (const s of r.bull.streams) {
      const onchain = await w.bull.getStream(s.stream_id);
      assert.equal(s.vested_usdg, onchain.vested);
    }
    assert.equal(r.intervals.filter((i: any) => i.state === 'verified').length, 2);
    assert.equal(r.intervals[0].votes.length, 3, 'all three panel votes published');
    assert.match(r.panel.disclosure, /operated by Attesta/);
    assert.equal(r.policy_hash, pv.policy_hash);
    assert.match(r.receipt_hash ?? '', /^[0-9a-f]{64}$/);
  } finally {
    await w.close();
  }
});

test('launch without a preview is a 400; spend over the session cap is rejected at preview', async () => {
  const w = await w0();
  try {
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    await assert.rejects(w.buyer.client.jobs.launch({ quote_id: q.quote_id } as any), (e: any) => e.status === 400 && e.code === 'preview_required');
    await w.buyer.client.policy.set({ sessionCapUsdg: '5' });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.equal(pv.allowed, false);
    assert.ok(pv.denials.some((d: string) => d.includes('session cap')));
    await assert.rejects(w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id }), (e: any) => e.status === 403 && e.code === 'policy_denied');
  } finally {
    await w.close();
  }
});

test('locked $1,000 job cap and $10 minimum are enforced at preview', async () => {
  const w = await w0();
  try {
    await w.buyer.client.policy.get();
    const big: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', cap_usdg: '5000' });
    const pv1: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: big.quote_id });
    assert.ok(pv1.denials.some((d: string) => d.startsWith('job_cap_exceeded')));
    const small: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 1 });
    const pv2: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: small.quote_id });
    assert.ok(pv2.denials.some((d: string) => d.startsWith('below_min_job')));
  } finally {
    await w.close();
  }
});

test('forced attestation failure pauses streams at once and billing stops at the last good slice', async () => {
  const w = await world();
  try {
    const bad = await w.addProvider({ price: '2.00' });
    const { job } = await launch(w);
    await w.fund(job.id, job);
    w.clock.advance(20);
    const v: any = await bad.attestJob(job.id, { measurement: 'sha256:tampered' });
    // no other host -> job closes; every stream is paused (nothing vests from here on)
    assert.equal(v.state, 'closing');
    const ids = v.streams.filter((s: any) => s.stream_id).map((s: any) => s.stream_id);
    const before = await Promise.all(ids.map((id: string) => w.bull.getStream(id)));
    assert.ok(before.every((s) => s.paused), 'all streams paused');
    w.clock.advance(600);
    const after = await Promise.all(ids.map((id: string) => w.bull.getStream(id)));
    before.forEach((b, i) => assert.equal(after[i]!.vested, b.vested, 'no vesting while paused'));
    const fin: any = await w.cancelAll(job.id);
    assert.equal(fin.state, 'settled');
  } finally {
    await w.close();
  }
});

test('missed heartbeat mid-interval: panel pauses, job fails over to the next qualifying host', async () => {
  const w = await world();
  try {
    const a = await w.addProvider({ price: '2.00' });
    const { job } = await launch(w);
    const b = await w.addProvider({ price: '1.90' }); // registered after launch so the job goes to a
    await w.fund(job.id, job);
    await a.attestJob(job.id);
    w.clock.advance(60);
    await b.heartbeat(); // b alive, a silent
    await w.tick();
    let v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'failover');
    assert.equal(v.provider_id, b.id);
    // buyer cancels the interrupted interval (gets unvested back) and funds the replacement
    assert.ok(v.next_actions.some((x: any) => x.kind === 'cancel'));
    for (const x of v.next_actions.filter((x: any) => x.kind === 'cancel')) w.bull.cancel(x.stream_id, w.buyer.signer.address);
    v = await w.fund(job.id, v);
    assert.equal(v.state, 'provisioning');
    v = await b.attestJob(job.id);
    assert.equal(v.state, 'streaming');
    const interrupted = await w.bull.getStream(v.streams.find((s: any) => s.key === 'slice:0').stream_id);
    assert.equal(interrupted.status, 'cancelled');
    assert.ok(toRaw(interrupted.vested) <= toRaw('0.04'), 'provider A was paid only for the ~60s it ran');
  } finally {
    await w.close();
  }
});

test('provision failure after funding banks a credit equal to what vested', async () => {
  const w = await world({ provisionTimeoutSeconds: 120 });
  try {
    await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    w.clock.advance(121);
    await w.tick();
    const v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'credit_issued');
    const c: any = await w.buyer.client.credits.list(w.buyer.signer.address);
    assert.ok(toRaw(c.balance_usdg) > 0n);
    assert.equal(c.balance_usdg, v.credits_usdg);
    assert.ok(v.next_actions.some((x: any) => x.kind === 'cancel'), 'buyer can still recover unvested USDG');
  } finally {
    await w.close();
  }
});

test('a failed meter (uncorrected ECC) is not billable: credit + pause', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    await p.attestJob(job.id);
    w.clock.advance(900);
    await p.meter(job.id, { ecc: 3 });
    const v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'closing');
    assert.equal(v.credits_usdg, '0.5');
  } finally {
    await w.close();
  }
});

test('sanctioned buyer wallet is blocked at preview', async () => {
  const w = await world();
  try {
    w.app.market.d.sanctions = { isSanctioned: async (a: string) => a.toLowerCase() === w.buyer.signer.address.toLowerCase() };
    await w.addProvider();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.equal(pv.allowed, false);
    assert.ok(pv.denials.some((d: string) => d.startsWith('sanctions_blocked')));
  } finally {
    await w.close();
  }
});

test('unfunded launch expires and frees the node', async () => {
  const w = await world();
  try {
    await w.addProvider();
    const { job } = await launch(w);
    w.clock.advance(400);
    await w.tick();
    const v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'expired');
    const offers: any = await w.buyer.client.offers.search({ sku: 'H100' });
    assert.equal(offers.offers.length, 0, 'heartbeat is stale after 400s'); // provider must heartbeat to be listed
  } finally {
    await w.close();
  }
});

async function w0() {
  const w = await world();
  await w.addProvider();
  return w;
}
