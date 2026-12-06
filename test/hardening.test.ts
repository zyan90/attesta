// Policy loosening needs a signature over exactly those changes (a sign-in signature never approves
// one), browsers may PUT /v1/policy, and the metrics token is compared in constant time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers.ts';
import { sameSecret } from '../src/api/server.ts';

test('a sign-in signature cannot loosen a policy; a policy approval covers only the changes it names', async () => {
  const w = await world();
  try {
    const c = w.buyer.client;
    const me = w.buyer.signer;
    await c.policy.set({ hourlyCapUsdg: '50' });
    // a sign-in challenge, signed, is refused as reauth
    const signIn: any = await c.auth.challenge(me.address);
    await assert.rejects(c.policy.set({ hourlyCapUsdg: '500', reauth: { nonce: signIn.nonce, signature: await me.signText(signIn.message) } }), (e: any) => e.code === 'reauth_required');
    // the approval names its changes in the signed message
    const ch: any = await c.auth.policyChallenge(me.address, { hourlyCapUsdg: '200' });
    assert.match(ch.message, /^Attesta: loosen spend policy\n/);
    assert.match(ch.message, /Changes: \{"hourlyCapUsdg":"200"\}/);
    const sig = await me.signText(ch.message);
    // other changes than the ones signed are refused
    await assert.rejects(c.policy.set({ hourlyCapUsdg: '900', reauth: { nonce: ch.nonce, signature: sig } }), (e: any) => e.code === 'reauth_required');
    await assert.rejects(c.policy.set({ hourlyCapUsdg: '200', dailyCapUsdg: '1000', reauth: { nonce: ch.nonce, signature: sig } }), (e: any) => e.code === 'reauth_required');
    const p: any = await c.policy.set({ hourlyCapUsdg: '200', reauth: { nonce: ch.nonce, signature: sig } });
    assert.equal(p.hourlyCapUsdg, '200');
    assert.equal(w.app.market.d.store.get('challenges', ch.nonce), undefined, 'an approval is used once');
  } finally {
    await w.close();
  }
});

test('a policy-change challenge can never be used to sign in', async () => {
  const w = await world();
  try {
    const me = w.buyer.signer;
    const ch: any = await w.buyer.client.auth.policyChallenge(me.address, { hourlyCapUsdg: '200' });
    await assert.rejects(w.buyer.client.auth.login(ch.nonce, await me.signText(ch.message)), (e: any) => e.code === 'wrong_challenge');
    await assert.rejects(w.buyer.client.auth.policyChallenge(me.address, {}), (e: any) => e.code === 'bad_policy');
    await assert.rejects(w.buyer.client.auth.policyChallenge(me.address, { hourlyCapUsdg: 'lots' }), (e: any) => e.code === 'bad_amount' || e.code === 'bad_policy');
  } finally {
    await w.close();
  }
});

test('browsers may PUT /v1/policy (CORS preflight allows PUT)', async () => {
  const w = await world({ corsOrigins: ['https://app.attesta.example'] });
  try {
    const r = await fetch(`${w.url}/v1/policy`, { method: 'OPTIONS', headers: { origin: 'https://app.attesta.example', 'access-control-request-method': 'PUT' } });
    assert.equal(r.status, 204);
    assert.match(r.headers.get('access-control-allow-methods') ?? '', /\bPUT\b/);
  } finally {
    await w.close();
  }
});

test('the metrics token is checked in constant time and still gates /metrics', async () => {
  assert.equal(sameSecret('metrics-token-0123456789', 'metrics-token-0123456789'), true);
  assert.equal(sameSecret('metrics-token-012345678', 'metrics-token-0123456789'), false);
  assert.equal(sameSecret(undefined, 'metrics-token-0123456789'), false);
  const w = await world({ metricsToken: 'metrics-token-0123456789' });
  try {
    assert.equal((await fetch(`${w.url}/metrics`, { headers: { authorization: 'Bearer wrong' } })).status, 404);
    assert.equal((await fetch(`${w.url}/metrics`, { headers: { authorization: 'Bearer metrics-token-0123456789' } })).status, 200);
  } finally {
    await w.close();
  }
});

test('credits are visible only to the signed-in wallet they belong to', async () => {
  const w = await world();
  try {
    const me = w.buyer.signer.address;
    assert.equal((await fetch(`${w.url}/v1/credits/${me}`)).status, 401, 'no longer public');
    assert.equal((await fetch(`${w.url}/v1/credits`)).status, 401);
    const mine: any = await w.buyer.client.credits.list();
    assert.equal(mine.wallet, me.toLowerCase());
    const same: any = await w.buyer.client.credits.list(me.toUpperCase().replace('0X', '0x'));
    assert.equal(same.wallet, me.toLowerCase());
    await assert.rejects(w.buyer.client.credits.list('0x' + '77'.repeat(20)), (e: any) => e.status === 403 && e.code === 'not_your_wallet');
  } finally {
    await w.close();
  }
});
