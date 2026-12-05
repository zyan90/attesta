// Regression tests for the second full-codebase bug scan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, world } from './helpers.ts';
import { fromRaw, sum, toRaw } from '../src/lib/money.ts';
import { loadConfig } from '../src/config.ts';

const post = (url: string, body: string, key?: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}`, 'idempotency-key': crypto.randomUUID() } : {}) }, body });

test('bad inputs are 400s, never 500s', async () => {
  const w = await world();
  try {
    await w.addProvider();
    for (const body of [
      { sku: 'H100', gpus: 1.5, trust_class: 'bonded_attested', hours: 6 },
      { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', cap_usdg: 'abc' },
      { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: '6' },
      { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 100000 },
    ]) {
      const r = await post(`${w.url}/v1/quotes`, JSON.stringify(body));
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    const offers = await fetch(`${w.url}/v1/offers?max_usd_per_hour=lots`);
    assert.equal(offers.status, 400);
    const p = w.providers[0]!;
    for (const bad of [{ nodes: 'x' }, { nodes: [{ node_id: 'n', sku: 'H100', gpus: 1, gpu_uuids: ['g'], price_net_usdg_per_gpu_hour: 'free', measurement: 'm' }] }, { nodes: [null] }]) {
      await assert.rejects(p.client.providers.register({ payout_wallet: p.wallet.address, agent_key: p.agent.address, trust_class: 'bonded_attested', region: 'us', ...bad }), (e: any) => e.status === 400);
    }
  } finally {
    await w.close();
  }
});

test('a cap_usdg budget is a ceiling, and a cap below one interval is refused', async () => {
  const w = await world();
  try {
    await w.addProvider({ price: '2.00' });
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', cap_usdg: '20' });
    assert.ok(toRaw(q.line_items.totalUsdg) <= toRaw('20'), `total ${q.line_items.totalUsdg} exceeds the cap`);
    await assert.rejects(w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', cap_usdg: '0.1' }), (e: any) => e.code === 'cap_too_small');
  } finally {
    await w.close();
  }
});

test('closing is never blocked by the spend rate limit', async () => {
  const w = await world();
  try {
    await w.addProvider();
    await w.buyer.client.policy.set({ maxMutationsPerHour: 1 });
    const { job } = await launch(w); // uses the one allowed action
    const pv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    assert.equal(pv.allowed, true, pv.denials.join());
    const v: any = await w.buyer.client.jobs.close(job.id, pv.preview_id);
    assert.equal(v.state, 'expired');
  } finally {
    await w.close();
  }
});

test('launches that expired unfunded do not use up spend caps', async () => {
  const w = await world();
  try {
    await w.addProvider();
    await w.buyer.client.policy.set({ sessionCapUsdg: '20', dailyCapUsdg: '20' });
    await launch(w); // 12.36 USDG authorized, never funded
    w.clock.advance(400);
    await w.tick();
    await w.providers[0]!.heartbeat();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.equal(pv.allowed, true, pv.denials.join());
  } finally {
    await w.close();
  }
});

test('an extension costs exactly what its preview said', async () => {
  const w = await world();
  try {
    await w.addProvider({ price: '2.33' }); // a price that does not divide evenly
    const { job } = await launch(w, { hours: 6 });
    const before = toRaw(job.authorized_usdg);
    const pv: any = await w.buyer.client.spend.preview({ action: 'extend', job_id: job.id, extra_hours: 1.3 });
    const v: any = await w.buyer.client.jobs.extend(job.id, pv.preview_id, 1.3);
    assert.equal(toRaw(v.authorized_usdg) - before, toRaw(pv.line_items.totalUsdg));
  } finally {
    await w.close();
  }
});

test('extending during provisioning never leaves two fee streams vesting', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const { job } = await launch(w);
    let v: any = await w.fund(job.id, job);
    const pv: any = await w.buyer.client.spend.preview({ action: 'extend', job_id: job.id, extra_hours: 1 });
    v = await w.buyer.client.jobs.extend(job.id, pv.preview_id, 1);
    v = await w.fund(job.id, v);
    v = await p.attestJob(job.id);
    assert.equal(v.state, 'streaming');
    let vesting = 0;
    for (const s of v.streams.filter((s: any) => s.kind === 'fee')) {
      const st = await w.bull.getStream(s.stream_id);
      if (!st.paused && toRaw(st.unvested) > 0n) vesting++;
    }
    assert.equal(vesting, 1);
  } finally {
    await w.close();
  }
});

test('a stream that started before Attesta prepared it is refused', async () => {
  const w = await world();
  try {
    await w.addProvider();
    const { job } = await launch(w);
    const fund = job.next_actions.find((a: any) => a.stream_key === 'slice:0');
    const { streamId } = w.bull.sendStreamSteps(fund.steps);
    w.bull.streams.get(streamId)!.start -= 3600; // pretend it was created an hour earlier
    await assert.rejects(w.buyer.client.jobs.funded(job.id, 'slice:0', streamId), (e: any) => e.code === 'stream_mismatch' && /before Attesta prepared/.test(e.message));
    await assert.rejects(w.buyer.client.jobs.funded(job.id, 'slice:0', '999999'), (e: any) => e.status === 400 && e.code === 'stream_not_found');
  } finally {
    await w.close();
  }
});

test('repeated failovers count against the job cap and stop when it is reached', async () => {
  const w = await world();
  try {
    const a = await w.addProvider({ price: '2.00' });
    await w.buyer.client.policy.set({ maxUsdgPerJob: '13' });
    const { job } = await launch(w); // 12.36 authorized
    const b = await w.addProvider({ price: '1.90' });
    const c = await w.addProvider({ price: '1.80' });
    await w.fund(job.id, job);
    await a.attestJob(job.id);
    w.clock.advance(60);
    await b.heartbeat();
    await c.heartbeat();
    await w.tick();
    let v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'failover', 'first failover fits under the cap (12.86 <= 13)');
    assert.equal(v.authorized_usdg, '12.86');
    const to = w.providers.find((p) => p.id === v.provider_id)!;
    v = await w.fund(job.id, v);
    await to.attestJob(job.id);
    w.clock.advance(60);
    for (const p of w.providers) if (p !== to) await p.heartbeat();
    await w.tick();
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'closing', 'second failover would exceed the cap, so the job closes');
    assert.match(v.close_reason, /no qualifying replacement/);
  } finally {
    await w.close();
  }
});

test('Akash failover never reuses the slot that just failed', async () => {
  const w = await world({ akash: { mode: 'fake' } });
  const ak = w.app.fakeAkash!;
  try {
    await w.tick();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'aggregated', hours: 6 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id });
    await w.fund(job.id, job);
    for (let t = 0; t < 45; t += 5) {
      w.clock.advance(5);
      await w.tick();
    }
    const slot = w.app.market.getJobDoc(job.id).nodeId;
    ak.killLease(w.app.market.getJobDoc(job.id).akash!.dseq!);
    for (let t = 0; t < 40; t += 5) {
      w.clock.advance(5);
      await w.tick();
    }
    const after = w.app.market.getJobDoc(job.id);
    assert.equal(after.state, 'failover');
    assert.notEqual(after.nodeId, slot);
  } finally {
    await w.close();
  }
});

test('config typos fail startup instead of silently changing behaviour', () => {
  assert.throws(() => loadConfig({ BULL_MODE: 'HTTP' } as any), /BULL_MODE/);
  assert.throws(() => loadConfig({ AKASH_MODE: 'live' } as any), /AKASH_MODE/);
  assert.throws(() => loadConfig({ INTERVAL_SECONDS: '15m' } as any), /invalid numeric/);
  assert.throws(() => loadConfig({ INTERVAL_SECONDS: '0' } as any), /INTERVAL_SECONDS/);
  assert.throws(() => loadConfig({ MIN_JOB_USDG: 'ten' } as any), /MIN_JOB_USDG/);
  assert.equal(loadConfig({} as any).bullMode, 'fake');
});

test('credit_issued follows the chain: streams that kept vesting top up the credit, the receipt shows the refund, then it stops', async () => {
  const w = await world({ akash: { mode: 'fake', bidWaitSeconds: 60 } });
  const ak = w.app.fakeAkash!;
  const run = async (s: number) => {
    for (let t = 0; t < s; t += 5) {
      w.clock.advance(5);
      await w.tick();
    }
  };
  try {
    ak.bidPrices = { akash1auditedcheap: 99999, akash1auditedpricey: 99999 }; // no bid under the cap: provisioning fails
    // the pause never lands, so the streams keep vesting after the job is credited
    w.app.market.d.executor.pause = async () => {
      throw new Error('RPC unreachable');
    };
    await w.tick();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'aggregated', hours: 6 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, workload: { image: 'pytorch/pytorch:latest' } });
    await w.fund(job.id, job);
    await run(90);
    let v: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'credit_issued');
    const credited = () => sum(...w.app.market.credits(w.buyer.signer.address).credits.filter((c: any) => c.job_id === job.id).map((c: any) => toRaw(c.amount_usdg)));
    const atFailure = credited();
    assert.ok(atFailure > 0n, 'what vested before the failure was credited');
    // the streams keep vesting for a few minutes: each minute the credit is topped up from Bull
    await run(300);
    const ids = v.streams.filter((s: any) => s.stream_id).map((s: any) => s.stream_id as string);
    assert.ok(credited() > atFailure, 'topped up');
    const topUps = w.app.market.credits(w.buyer.signer.address).credits.filter((c: any) => c.job_id === job.id && /reconciled/.test(c.reason));
    assert.ok(topUps.length >= 4 && topUps.length <= 6, `about one top-up a minute, got ${topUps.length}`);
    assert.equal(w.app.market.d.store.auditLog({ action: 'credit.issue' }).filter((r) => r.subject === job.id).length, topUps.length + 1, 'every credit is audited');
    // the buyer cancels: vesting stops; the next reconcile credits the rest and rewrites the receipt
    await w.cancelAll(job.id);
    await run(65);
    const final = await Promise.all(ids.map((id: string) => w.bull.getStream(id)));
    assert.ok(final.every((s) => s.status === 'cancelled'));
    assert.equal(credited(), sum(...final.map((s) => toRaw(s.vested))), 'credit = everything that vested');
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'credit_issued', 'no new job state');
    assert.ok(v.streams.filter((s: any) => s.stream_id).every((s: any) => s.status === 'cancelled'));
    const r: any = await w.buyer.client.receipts.get(job.id);
    assert.equal(r.state, 'credit_issued');
    assert.ok(r.bull.streams.every((s: any) => s.status === 'cancelled'), 'receipt stream statuses follow the chain');
    assert.equal(r.amounts.refunded_usdg, fromRaw(sum(...final.map((s) => toRaw(s.deposit) - toRaw(s.vested)))), 'refund = deposits - vested');
    assert.equal(r.amounts.credits_issued_usdg, fromRaw(credited()));
    // every stream is done: reconciling stops
    const doc = w.app.market.getJobDoc(job.id);
    const reads = { n: 0 };
    const get = w.bull.getStream.bind(w.bull);
    w.bull.getStream = async (id: string) => (ids.includes(id) && reads.n++, get(id));
    const creditsBefore = credited();
    await run(180);
    assert.equal(reads.n, 0, 'no more reads of these streams');
    assert.equal(credited(), creditsBefore);
    assert.equal(w.app.market.getJobDoc(job.id).reconciledAt, doc.reconciledAt);
  } finally {
    await w.close();
  }
});
