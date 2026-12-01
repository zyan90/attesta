// Sign-in is unauthenticated and stores a challenge per call: it shares the per-client free-tier budget,
// so one client cannot fill the database with challenges or brute-force logins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers.ts';

const W = '0x1111111111111111111111111111111111111111';
const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('auth challenge and login are rate limited per client', async () => {
  const w = await world({ freeRequestsPerMinute: 3 });
  try {
    w.clock.advance(61); // a fresh minute: the world's own setup sign-ins used part of the budget
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) codes.push((await post(`${w.url}/v1/auth/challenge`, { wallet: W })).status);
    assert.deepEqual(codes, [200, 200, 200]);
    const r = await post(`${w.url}/v1/auth/challenge`, { wallet: W });
    assert.equal(r.status, 429, 'the 4th call this minute is refused');
    assert.equal(((await r.json()) as any).error.code, 'rate_limited');
    assert.equal((await post(`${w.url}/v1/auth/login`, { nonce: 'x', signature: '0x00' })).status, 429, 'login shares the budget');
    w.clock.advance(61);
    assert.equal((await post(`${w.url}/v1/auth/challenge`, { wallet: W })).status, 200, 'a new minute, a new budget');
  } finally {
    await w.close();
  }
});
