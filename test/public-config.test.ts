// GET /v1/config serves the public chain, contract and product parameters from the pins and config the
// API runs on; GET /v1/skus says how many offers each SKU has right now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressesFor } from '@attesta/contracts';
import { world } from './helpers.ts';
import { LOCKED } from '../src/config.ts';

const get = async (url: string) => {
  const r = await fetch(url);
  return { status: r.status, body: (await r.json()) as any };
};

test('GET /v1/config serves the pins, the verifier contracts, the caps and the panel', async () => {
  const w = await world();
  try {
    const { status, body: c } = await get(`${w.url}/v1/config`);
    assert.equal(status, 200);
    assert.equal(c.chain_id, LOCKED.chainId);
    assert.equal(c.usdg.address, LOCKED.usdg);
    assert.equal(c.usdg.decimals, 6);
    assert.equal(c.bull.stream, LOCKED.bull.stream);
    assert.deepEqual(c.bull.selectors, { approve: LOCKED.bull.approveSelector, create_stream: LOCKED.bull.createStreamSelector });
    const a = addressesFor(LOCKED.chainId);
    assert.deepEqual(c.verifier, { registry: a.registry, fees: a.fees, subsidy: a.subsidy });
    assert.deepEqual(c.caps, { max_job_usdg: LOCKED.maxJobUsdg, min_job_usdg: '10', interval_seconds: 900, max_gpus: LOCKED.maxGpus });
    assert.deepEqual(c.panel, { size: 3, threshold: 2 });
    assert.deepEqual(
      c.tiers,
      [
        { id: 'aggregated', fee_bps: LOCKED.takeBps.default },
        { id: 'bonded_attested', fee_bps: LOCKED.takeBps.bondedDirect },
      ],
      'confidential is off by default',
    );
    assert.equal(JSON.stringify(c).match(/private|secret|token|rpc_url":"(?!https:\/\/rpc\.)/i), null, 'nothing private in the response');
  } finally {
    await w.close();
  }
});

test('GET /v1/config follows the running config, not copied values', async () => {
  const w = await world({ minJobUsdg: '25', intervalSeconds: 600, confidentialEnabled: true });
  try {
    const { body: c } = await get(`${w.url}/v1/config`);
    assert.equal(c.caps.min_job_usdg, '25');
    assert.equal(c.caps.interval_seconds, 600);
    assert.deepEqual(
      c.tiers.map((t: any) => t.id),
      ['aggregated', 'bonded_attested', 'confidential'],
    );
  } finally {
    await w.close();
  }
});

test('GET /v1/skus counts the offers each SKU has, and keeps the old fields', async () => {
  const w = await world();
  try {
    let skus = (await get(`${w.url}/v1/skus`)).body.skus;
    for (const s of skus) {
      assert.deepEqual(Object.keys(s), ['id', 'vram_gb', 'gpus_min', 'gpus_max', 'available']);
      assert.equal(s.available, 0, `${s.id}: nothing listed yet`);
    }
    await w.addProvider(); // one H100 node
    await w.addProvider({ price: '2.50' });
    skus = (await get(`${w.url}/v1/skus`)).body.skus;
    const count = (id: string) => skus.find((s: any) => s.id === id).available;
    assert.equal(count('H100'), 2);
    assert.equal(count('H200'), 0);
    const offers = (await get(`${w.url}/v1/offers?sku=H100&limit=100`)).body.offers;
    assert.equal(count('H100'), offers.length, 'the same offers GET /v1/offers lists');
  } finally {
    await w.close();
  }
});
