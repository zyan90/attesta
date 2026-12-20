// The job view shows, per stream, what has vested (paid to the payee) and what is still unvested (the
// buyer's, recoverable by cancelling): read from Bull for a single job, the last reading in job lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, launch } from './helpers.ts';
import { toRaw } from '../src/lib/money.ts';

test('a single job view shows live vested and unvested USDG per stream, matching Bull', async () => {
  const w = await world();
  try {
    const prov = await w.addProvider();
    const { job } = await launch(w);
    let v: any = await w.buyer.client.jobs.get(job.id);
    assert.ok(v.streams.every((s: any) => s.vested_usdg === null && s.unvested_usdg === null), 'nothing funded yet: null');
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    w.clock.advance(300); // five minutes of streaming
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'streaming');
    const funded = v.streams.filter((s: any) => s.stream_id);
    assert.ok(funded.length >= 2);
    for (const s of funded) {
      const st = await w.bull.getStream(s.stream_id);
      assert.equal(s.vested_usdg, st.vested, `${s.key}: vested as Bull reports it now`);
      assert.equal(s.unvested_usdg, st.unvested, `${s.key}: unvested as Bull reports it now`);
      assert.equal(toRaw(s.vested_usdg) + toRaw(s.unvested_usdg), toRaw(s.amount_usdg), `${s.key}: vested + unvested = deposit`);
    }
    const slice = funded.find((s: any) => s.kind === 'provider');
    assert.ok(toRaw(slice.vested_usdg) > 0n, 'the provider stream has vested something');
  } finally {
    await w.close();
  }
});

test('job lists show the last reading without calling Bull; a failed read falls back to the last reading', async () => {
  const w = await world();
  try {
    const prov = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    w.clock.advance(120);
    const fresh: any = await w.buyer.client.jobs.get(job.id);
    const get = w.bull.getStream.bind(w.bull);
    let reads = 0;
    w.bull.getStream = async (id: string) => (reads++, get(id));
    const list: any = await w.buyer.client.jobs.list();
    const listed = (list.jobs ?? list).find((j: any) => j.id === job.id);
    assert.equal(reads, 0, 'listing jobs reads nothing from Bull');
    for (const s of listed.streams.filter((x: any) => x.stream_id)) {
      assert.ok(s.vested_usdg === null || /^\d+(\.\d+)?$/.test(s.vested_usdg), 'last reading (or null if never read)');
      assert.ok(s.unvested_usdg === null || /^\d+(\.\d+)?$/.test(s.unvested_usdg));
    }
    // Bull is unreachable for one stream: the view still answers, with the last reading for that stream
    const sliceId = fresh.streams.find((s: any) => s.kind === 'provider').stream_id;
    w.bull.getStream = async (id: string) => {
      if (id === sliceId) throw new Error('Bull API 503');
      return get(id);
    };
    const doc = w.app.market.getJobDoc(job.id);
    const stored = doc.streams.find((s) => s.streamId === sliceId)!;
    const v: any = await w.buyer.client.jobs.get(job.id);
    const s = v.streams.find((x: any) => x.stream_id === sliceId);
    assert.equal(s.vested_usdg, stored.vestedUsdg ?? null);
    assert.equal(s.unvested_usdg, stored.unvestedUsdg ?? null);
  } finally {
    await w.close();
  }
});

test('after the buyer cancels, each stream shows its final vested amount and nothing unvested', async () => {
  const w = await world();
  try {
    const prov = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    w.clock.advance(600);
    const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    await w.buyer.client.jobs.close(job.id, cpv.preview_id);
    const v: any = await w.cancelAll(job.id);
    for (const s of v.streams.filter((x: any) => x.stream_id)) {
      const st = await w.bull.getStream(s.stream_id);
      assert.equal(s.status, 'cancelled');
      assert.equal(s.vested_usdg, st.vested, `${s.key}: final vested`);
      assert.equal(toRaw(s.unvested_usdg), 0n, `${s.key}: nothing left to recover`);
    }
  } finally {
    await w.close();
  }
});

test('funded_until, planned_until and spend_per_hour_usdg tell an agent when to fund or extend', async () => {
  const w = await world();
  try {
    const prov = await w.addProvider();
    const { job } = await launch(w, { hours: 6 }); // 24 intervals of 15 min
    let v: any = await w.buyer.client.jobs.get(job.id);
    const doc = w.app.market.getJobDoc(job.id);
    assert.equal(toRaw(v.spend_per_hour_usdg), toRaw(doc.netPerHourUsdg) + toRaw(doc.feePerHourUsdg), 'provider net + Attesta fee, all GPUs');
    assert.ok(toRaw(v.spend_per_hour_usdg) > 0n);
    assert.equal(v.funded_until, null, 'not billing before it is funded');
    assert.equal(v.planned_until, null);
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'streaming');
    assert.equal(v.planned_intervals, 24);
    assert.equal(v.funded_until, v.current_interval.end, 'the interval already paid into Bull');
    const ms = (iso: string) => Date.parse(iso);
    assert.equal(ms(v.planned_until) - ms(v.funded_until), 23 * 900 * 1000, 'then 23 more planned intervals');
    assert.match(v.funded_until, /Z$/);
    // extending by an hour moves planned_until by four intervals; what is funded now does not change
    const pv: any = await w.buyer.client.spend.preview({ action: 'extend', job_id: job.id, extra_hours: 1 });
    await w.buyer.client.jobs.extend(job.id, pv.preview_id, 1);
    const after: any = await w.buyer.client.jobs.get(job.id);
    assert.equal(after.funded_until, v.funded_until);
    assert.equal(ms(after.planned_until) - ms(v.planned_until), 4 * 900 * 1000);
    assert.equal(after.spend_per_hour_usdg, v.spend_per_hour_usdg, 'the rate does not change');
    // closing stops billing: no funded_until any more
    const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    const closed: any = await w.buyer.client.jobs.close(job.id, cpv.preview_id);
    assert.notEqual(closed.state, 'streaming');
    assert.equal(closed.funded_until, null);
    assert.equal(closed.planned_until, null);
  } finally {
    await w.close();
  }
});

test('while closing, a failed Timotheia read for one stream skips its cancel action instead of failing the view', async () => {
  const w = await world();
  try {
    const prov = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    w.clock.advance(300);
    const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    const closed: any = await w.buyer.client.jobs.close(job.id, cpv.preview_id);
    const cancels = closed.next_actions.filter((a: any) => a.kind === 'cancel');
    assert.ok(cancels.length >= 2, 'every funded stream has a cancel action');
    // Timotheia's API fails for one stream: the view still answers, with the other streams' cancels
    const down = cancels[0].stream_id;
    const get = w.bull.getStream.bind(w.bull);
    w.bull.getStream = async (id: string) => {
      if (id === down) throw new Error('Timotheia API 503');
      return get(id);
    };
    const v: any = await w.buyer.client.jobs.get(job.id);
    const after = v.next_actions.filter((a: any) => a.kind === 'cancel').map((a: any) => a.stream_id);
    assert.ok(!after.includes(down), 'the unreadable stream is skipped for now');
    assert.deepEqual(after.sort(), cancels.map((a: any) => a.stream_id).filter((id: string) => id !== down).sort());
    // once Timotheia answers again, its cancel is offered again
    w.bull.getStream = get;
    const back: any = await w.buyer.client.jobs.get(job.id);
    assert.ok(back.next_actions.some((a: any) => a.kind === 'cancel' && a.stream_id === down));
  } finally {
    await w.close();
  }
});
