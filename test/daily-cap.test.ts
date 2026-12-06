// The daily cap counts every authorization (launch, extension) by when it was made: extending a job
// launched more than a day ago still counts against today's cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, launch } from './helpers.ts';
import { fromRaw, toRaw } from '../src/lib/money.ts';

test('extensions of a job launched yesterday count against today\'s daily cap', async () => {
  const w = await world();
  try {
    await w.addProvider();
    const { job } = await launch(w, { hours: 6 });
    w.clock.advance(25 * 3600); // the launch is now outside the 24 h window
    const pv1: any = await w.buyer.client.spend.preview({ action: 'extend', job_id: job.id, extra_hours: 1 });
    const e = toRaw(pv1.line_items.totalUsdg);
    // room for one extension today, not two
    await w.buyer.client.policy.set({ dailyCapUsdg: fromRaw((e * 3n) / 2n) });
    const pv2: any = await w.buyer.client.spend.preview({ action: 'extend', job_id: job.id, extra_hours: 1 });
    assert.equal(pv2.allowed, true, 'yesterday\'s launch no longer counts');
    await w.buyer.client.jobs.extend(job.id, pv2.preview_id, 1);
    const pv3: any = await w.buyer.client.spend.preview({ action: 'extend', job_id: job.id, extra_hours: 1 });
    assert.equal(pv3.allowed, false, 'today\'s extension counts toward today\'s cap');
    assert.ok(pv3.denials.some((d: string) => /daily cap/.test(d)));
    const doc = w.app.market.getJobDoc(job.id);
    assert.equal(doc.authorizations!.length, 2);
    assert.equal(toRaw(doc.authorizedUsdg), doc.authorizations!.reduce((s, a) => s + toRaw(a.usdg), 0n), 'authorizations add up to the total');
    // a day later the extension is outside the window as well
    w.clock.advance(25 * 3600);
    const pv4: any = await w.buyer.client.spend.preview({ action: 'extend', job_id: job.id, extra_hours: 1 });
    assert.equal(pv4.allowed, true);
  } finally {
    await w.close();
  }
});

test('a job stored before authorizations were recorded still counts by its launch time', async () => {
  const w = await world();
  try {
    await w.addProvider();
    const { job } = await launch(w, { hours: 6 });
    const s = w.app.market.d.store;
    const doc: any = s.get('jobs', job.id);
    delete doc.authorizations;
    s.put('jobs', doc);
    await w.buyer.client.policy.set({ dailyCapUsdg: fromRaw(toRaw(doc.authorizedUsdg)) });
    const pv: any = await w.buyer.client.spend.preview({ action: 'extend', job_id: job.id, extra_hours: 1 });
    assert.equal(pv.allowed, false, 'the legacy launch still fills today\'s cap');
    w.clock.advance(25 * 3600);
    const pv2: any = await w.buyer.client.spend.preview({ action: 'extend', job_id: job.id, extra_hours: 1 });
    assert.equal(pv2.allowed, true);
    await w.buyer.client.jobs.extend(job.id, pv2.preview_id, 1);
    const after = w.app.market.getJobDoc(job.id);
    assert.equal(after.authorizations!.length, 2, 'the legacy launch is kept as the first entry');
    assert.equal(after.authorizations![0]!.at, doc.createdAt);
  } finally {
    await w.close();
  }
});
