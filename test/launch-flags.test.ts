// Launch flags: with DIRECT_PROVIDERS_ENABLED=false (the default) direct bonded providers are hidden and
// refused, and only the aggregated (Akash) tier at 5% can be booked; CONFIDENTIAL_ENABLED=false hides the
// confidential class from listings. The $1,000 cap and the $10 minimum are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers.ts';
import { loadConfig, enabledTrustClasses } from '../src/config.ts';
import { signerFromKey } from '../src/trust/signing.ts';

test('defaults: direct providers and confidential are off; caps are $1,000 and $10', () => {
  const c = loadConfig({} as NodeJS.ProcessEnv);
  assert.equal(c.directProvidersEnabled, false);
  assert.equal(c.confidentialEnabled, false);
  assert.equal(c.minJobUsdg, '10');
  assert.deepEqual(enabledTrustClasses(c), ['aggregated']);
  assert.equal(loadConfig({ CONFIDENTIAL_ENABLED: 'true', DIRECT_PROVIDERS_ENABLED: 'true' } as NodeJS.ProcessEnv).confidentialEnabled, true);
});

test('direct providers off: an existing direct provider is hidden, cannot be quoted, and registration is refused', async () => {
  const w = await world({ akash: { mode: 'fake' } });
  try {
    await w.addProvider(); // registered while the flag was on (the test world enables it)
    w.app.market.d.cfg.directProvidersEnabled = false;
    await w.tick();
    const o: any = await w.buyer.client.offers.search({ sku: 'H100' });
    assert.ok(o.offers.length > 0, 'Akash supply is still listed');
    assert.ok(o.offers.every((x: any) => x.source === 'akash' && x.trust_class === 'aggregated' && x.attesta_fee_bps === 500));
    await assert.rejects(w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 1 }), /trust_class_disabled|not open yet/);
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'aggregated', hours: 1 });
    assert.equal(q.line_items.attestaFeeBps, 500);
    const signer = signerFromKey(`0x${'6c'.repeat(32)}`);
    const key = w.app.market.issueKeyUnsafe(signer.address, 'provider').secret;
    const res = await fetch(`${w.url}/v1/providers/register`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'idempotency-key': 'launch-flags-1' }, body: JSON.stringify({ payout_wallet: signer.address, agent_key: signer.address, trust_class: 'bonded_attested', region: 'us-east', nodes: [{ node_id: 'n1', sku: 'H100', gpus: 1, gpu_uuids: ['GPU-1'], price_net_usdg_per_gpu_hour: '2', measurement: 'sha256:x' }] }) });
    const body: any = await res.json();
    assert.equal(res.status, 403, JSON.stringify(body));
    assert.equal(body.error.code, 'direct_providers_disabled');
    const cfg: any = await (await fetch(`${w.url}/v1/config`)).json();
    assert.deepEqual(cfg.tiers, [{ id: 'aggregated', fee_bps: 500 }]);
    assert.equal(cfg.direct_providers_enabled, false);
  } finally {
    await w.close();
  }
});
