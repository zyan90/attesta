// GET /v1/offers?limit=: a whole number from 1 to 100 (as on the MCP search_offers tool). Anything
// else is a 400, never an empty or shortened list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers.ts';

test('offers limit: valid values cap the list, invalid ones are refused with bad_limit', async () => {
  const w = await world();
  try {
    await w.addProvider();
    await w.addProvider({ price: '2.10' });
    const get = async (qs: string) => {
      const r = await fetch(`${w.url}/v1/offers${qs}`);
      return { status: r.status, body: (await r.json()) as any };
    };
    assert.equal((await get('')).body.offers.length, 2);
    assert.equal((await get('?limit=')).body.offers.length, 2, 'an empty limit is the default');
    assert.equal((await get('?limit=1')).body.offers.length, 1);
    assert.equal((await get('?limit=100')).body.offers.length, 2);
    for (const bad of ['abc', '-1', '0', '1.5', '101', 'Infinity']) {
      const r = await get(`?limit=${bad}`);
      assert.equal(r.status, 400, `limit=${bad}`);
      assert.equal(r.body.error.code, 'bad_limit', `limit=${bad}`);
    }
  } finally {
    await w.close();
  }
});
