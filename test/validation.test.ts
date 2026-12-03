// Every REST route is validated by a zod schema (src/api/schemas.ts) before its handler runs, and every
// failure is the same 400 shape: { error: { code, message, details: { issues: [{ path, message }] } } }.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers.ts';
import { ROUTE_SCHEMAS, check } from '../src/api/schemas.ts';
import { AppError } from '../src/lib/util.ts';

const call = async (url: string, method: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  return { status: res.status, json: (await res.json()) as any };
};

test('every registered route has a schema (the API refuses to build without one)', async () => {
  const w = await world();
  try {
    // world() built the API: had a route no schema, buildApi would have thrown
    assert.ok(Object.keys(ROUTE_SCHEMAS).length >= 30);
    for (const [name, s] of Object.entries(ROUTE_SCHEMAS)) assert.ok(s.body || s.query || s.params, `${name} has no schema part`);
  } finally {
    await w.close();
  }
});

test('bad body, query and path all answer one 400 shape naming the field', async () => {
  const w = await world();
  try {
    const q = await call(`${w.url}/v1/quotes`, 'POST', { sku: 'A100', gpus: 1, trust_class: 'bonded_attested', hours: 1 });
    assert.equal(q.status, 400);
    assert.equal(q.json.error.code, 'invalid_request');
    assert.match(q.json.error.message, /^body\.sku: /);
    assert.equal(q.json.error.details.issues[0].path, 'body.sku');

    const both = await call(`${w.url}/v1/quotes`, 'POST', { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 1, cap_usdg: '10' });
    assert.equal(both.status, 400);
    assert.match(both.json.error.message, /exactly one of hours or cap_usdg/);

    const gpus = await call(`${w.url}/v1/offers?gpus=abc`, 'GET');
    assert.equal(gpus.status, 400);
    assert.equal(gpus.json.error.details.issues[0].path, 'query.gpus');

    const nine = await call(`${w.url}/v1/offers?gpus=9`, 'GET');
    assert.equal(nine.status, 400);

    const ok = await call(`${w.url}/v1/offers?gpus=1&sku=&limit=5`, 'GET');
    assert.equal(ok.status, 200, 'empty query values are treated as absent');

    const wallet = await call(`${w.url}/v1/credits/not-a-wallet`, 'GET');
    assert.equal(wallet.status, 400);
    assert.equal(wallet.json.error.details.issues[0].path, 'params.wallet');

    const challenge = await call(`${w.url}/v1/auth/challenge`, 'POST', {});
    assert.equal(challenge.status, 400, 'a missing body is validated like an empty one');
    assert.equal(challenge.json.error.details.issues[0].path, 'body.wallet');

    const notJson = await call(`${w.url}/v1/quotes`, 'POST', '{nope');
    assert.equal(notJson.status, 400);
    assert.equal(notJson.json.error.code, 'bad_json');
  } finally {
    await w.close();
  }
});

test('signed-in routes validate too, and a money string is still judged by the USDG parser', async () => {
  const w = await world();
  try {
    await w.addProvider({ price: '2.00' });
    const key = w.app.market.issueKeyUnsafe(w.buyer.signer.address).secret;
    const auth = { authorization: `Bearer ${key}`, 'idempotency-key': 'validation-test-1' };
    const pv = await call(`${w.url}/v1/spend/preview`, 'POST', { action: 'teleport' }, auth);
    assert.equal(pv.status, 400);
    assert.equal(pv.json.error.details.issues[0].path, 'body.action');

    const cap = await call(`${w.url}/v1/quotes`, 'POST', { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', cap_usdg: '1e5' });
    assert.equal(cap.status, 400);
    assert.equal(cap.json.error.code, 'bad_amount');
  } finally {
    await w.close();
  }
});

test('check() strips unknown fields and keeps a route\'s established error code', () => {
  const s = ROUTE_SCHEMAS['POST /v1/jobs/reserve']!.body!;
  assert.deepEqual(check(s, { preview_id: 'pv_1', quote_id: 'qt_1', extra: 'dropped' }, 'body'), { preview_id: 'pv_1', quote_id: 'qt_1' });
  assert.throws(
    () => check(ROUTE_SCHEMAS['PUT /v1/policy']!.body, { allowTrustClasses: ['made_up'] }, 'body', ROUTE_SCHEMAS['PUT /v1/policy']!.code),
    (e: unknown) => e instanceof AppError && e.status === 400 && e.code === 'bad_policy',
  );
});
