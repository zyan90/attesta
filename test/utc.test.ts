// Every time field the API returns must be ISO-8601 UTC ("...Z"). The only raw numbers allowed are
// fields covered by a signature (and they always come with a *_utc twin or live inside a signed body).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, world } from './helpers.ts';
import { utcMs, utcS } from '../src/lib/util.ts';

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const TIME_KEY = /(^|_)(at|time|start|end|deadline|lastUpdated|updated|created|expires|issued|settled)(_utc)?$|At$/;
// signed numeric time fields: vote.at (panel signature), meter body (provider signature)
const SIGNED_NUMERIC = new Set(['at']);

function walk(v: unknown, path: string[], bad: string[]) {
  if (Array.isArray(v)) return v.forEach((x, i) => walk(x, [...path, String(i)], bad));
  if (!v || typeof v !== 'object') return;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const here = [...path, k];
    if (k === 'body' && path.includes('meter')) continue; // signed meter body: Unix seconds by design
    if (TIME_KEY.test(k) && x !== null && x !== undefined && typeof x !== 'object') {
      const signedVote = SIGNED_NUMERIC.has(k) && typeof x === 'number' && 'at_utc' in (v as object);
      if (!signedVote && !(typeof x === 'string' && ISO_Z.test(x))) bad.push(`${here.join('.')} = ${JSON.stringify(x)}`);
    }
    walk(x, here, bad);
  }
}

test('helpers format UTC', () => {
  assert.equal(utcMs(0), '1970-01-01T00:00:00.000Z');
  assert.equal(utcS(1796044643), '2026-11-30T13:17:23.000Z');
  assert.equal(utcMs(undefined), null);
});

test('every time field in API responses is ISO-8601 UTC', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const bad: string[] = [];
    const { q, pv, job } = await launch(w);
    walk({ q, pv, job }, [], bad);
    walk(await w.buyer.client.offers.search({}), ['offers'], bad);
    walk(await w.buyer.client.providers.get(p.id), ['provider'], bad);
    await w.fund(job.id, job);
    await p.attestJob(job.id);
    w.clock.advance(900);
    await p.meter(job.id);
    const v = await w.fund(job.id);
    walk(v, ['job'], bad);
    const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    await w.buyer.client.jobs.close(job.id, cpv.preview_id);
    await w.cancelAll(job.id);
    walk(await w.buyer.client.receipts.get(job.id), ['receipt'], bad);
    walk(await w.buyer.client.credits.list(w.buyer.signer.address), ['credits'], bad);
    const health: any = await (await fetch(`${w.url}/v1/health`)).json();
    walk(health, ['health'], bad);
    assert.match(health.time_utc, ISO_Z);
    assert.deepEqual(bad, [], `non-UTC time fields:\n${bad.join('\n')}`);
  } finally {
    await w.close();
  }
});
