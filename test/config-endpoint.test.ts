// GET /v1/config serves the pins the API itself runs on, and never an operator secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers.ts';
import { LOCKED, NETWORK } from '../src/config.ts';

test('GET /v1/config returns the chain, USDG, Bull pins, enabled tiers and caps, and no secret RPC', async () => {
  const secretRpc = 'https://rpc.example/v2/OPERATOR-SECRET-KEY';
  const w = await world({ rpcUrl: secretRpc, corsOrigins: ['https://app.example'] });
  try {
    const res = await fetch(`${w.url}/v1/config`, { headers: { origin: 'https://app.example' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://app.example');
    const raw = await res.text();
    assert.ok(!raw.includes('OPERATOR-SECRET-KEY'), 'the operator RPC URL must never be served');
    const c = JSON.parse(raw);
    assert.equal(c.chain_id, LOCKED.chainId);
    assert.equal(c.public_rpc_url, NETWORK.rpc);
    assert.equal(c.usdg.address, LOCKED.usdg);
    assert.equal(c.usdg.decimals, 6);
    assert.deepEqual([c.bull.escrow, c.bull.agreement, c.bull.stream], [LOCKED.bull.escrow, LOCKED.bull.agreement, LOCKED.bull.stream]);
    assert.equal(c.bull.selectors.create_stream, LOCKED.bull.createStreamSelector);
    assert.equal(c.caps.max_job_usdg, '1000');
    assert.equal(c.caps.min_job_usdg, '10');
    // the test world enables direct providers; the confidential class stays off
    assert.deepEqual(c.tiers, [{ id: 'aggregated', fee_bps: 500 }, { id: 'bonded_attested', fee_bps: 300 }]);
  } finally {
    await w.close();
  }
});
