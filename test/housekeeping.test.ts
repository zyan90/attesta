// Records that nothing needs any more are deleted, and spend previews are rate-limited per wallet,
// so a signed-in wallet (sign-in is free) cannot grow the database without bound.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, launch } from './helpers.ts';
import { PREVIEWS_PER_HOUR } from '../src/engine/market.ts';

test('a wallet may create a limited number of spend previews per hour; closing is never limited', async () => {
  const w = await world();
  try {
    await w.addProvider();
    await w.addProvider(); // a second node stays free after the launch
    const m = w.app.market;
    const { job } = await launch(w); // one launch preview already used
    const caller = { key: m.issueKeyUnsafe(w.buyer.signer.address).key, country: null };
    const q = await m.createQuote({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 } as any);
    for (let i = 1; i < PREVIEWS_PER_HOUR; i++) await m.preview(caller, { action: 'launch', quote_id: q.id });
    await assert.rejects(m.preview(caller, { action: 'launch', quote_id: q.id }), (e: any) => e.status === 429 && e.code === 'rate_limited');
    await assert.rejects(m.preview(caller, { action: 'extend', job_id: job.id, extra_hours: 1 }), (e: any) => e.status === 429);
    const close = await m.preview(caller, { action: 'close', job_id: job.id });
    assert.equal(close.allowed, true, 'a close preview is always available');
    // another wallet has its own budget; an hour later the first wallet may preview again
    const other = { key: m.issueKeyUnsafe('0x' + '77'.repeat(20)).key, country: null };
    await m.preview(other, { action: 'launch', quote_id: q.id });
    w.clock.advance(3601);
    await m.preview(caller, { action: 'extend', job_id: job.id, extra_hours: 1 });
  } finally {
    await w.close();
  }
});

test('housekeeping deletes stale previews, idempotency replies and x402 nonces, and keeps what is still cited', async () => {
  const w = await world();
  try {
    await w.addProvider();
    await w.addProvider(); // a second node stays free after the launch
    const m = w.app.market;
    const s = m.d.store;
    const { job } = await launch(w);
    const usedId = m.getJobDoc(job.id).previewIds[0]!;
    const idem: any[] = s.list('idempotency');
    assert.ok(idem.length >= 1 && idem.every((r) => typeof r.at === 'number'), 'idempotency replies carry their time');
    const caller = { key: m.issueKeyUnsafe(w.buyer.signer.address).key, country: null };
    const q = await m.createQuote({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 } as any);
    const unused = await m.preview(caller, { action: 'launch', quote_id: q.id });
    s.put('idempotency', { id: 'legacy-no-time', status: 200, payload: {} });
    s.create('x402_nonces', { id: '0xabc:1', at: m.now });
    s.put('x402_unfulfilled', { id: '0xrefund', payer: '0xabc', amount: '1000', at: m.now });
    // nothing is old yet: only the record without a time goes
    m.housekeeping();
    assert.ok(s.get('previews', unused.id));
    assert.ok(s.get('x402_nonces', '0xabc:1'));
    assert.equal(s.get('idempotency', 'legacy-no-time'), undefined);
    w.clock.advance(2 * 86_400);
    m.housekeeping();
    assert.equal(s.get('previews', unused.id), undefined, 'an unused preview older than a day is deleted');
    assert.ok(s.get('previews', usedId), 'a used preview is kept: the job cites it');
    assert.equal(s.list('idempotency').length, 0);
    assert.equal(s.get('x402_nonces', '0xabc:1'), undefined);
    assert.ok(s.get('x402_unfulfilled', '0xrefund'), 'refund records are never deleted');
  } finally {
    await w.close();
  }
});

test('the worker runs housekeeping at most every 10 minutes', async () => {
  const w = await world();
  try {
    const m = w.app.market;
    let runs = 0;
    const orig = m.housekeeping.bind(m);
    m.housekeeping = () => (runs++, orig());
    await m.tick();
    await m.tick();
    assert.equal(runs, 1);
    w.clock.advance(600);
    await m.tick();
    assert.equal(runs, 2);
  } finally {
    await w.close();
  }
});
