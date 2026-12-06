// x402 v2 "exact" (Permit2) on Robinhood Chain: 402 shape, paid calls, replay/tamper/412 handling,
// no charge for requests that cannot be served, wallet-bound holds, discovery, free-tier limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, launch, type World } from './helpers.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { createClient } from '../src/sdk/client.ts';
import { createPaymentPayload, X402, b64, unb64, type PaymentRequired } from '../src/x402/protocol.ts';

const x402World = (extra: Record<string, unknown> = {}) => world({ x402: { mode: 'fake' }, ...extra });
const QUOTE = { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 };

async function unpaid(w: World, path: string, body: unknown) {
  const r = await fetch(w.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { r, required: r.headers.get('payment-required') ? unb64<PaymentRequired>(r.headers.get('payment-required')!) : null };
}
async function paidRaw(w: World, path: string, body: unknown, header: string) {
  return fetch(w.url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': header }, body: JSON.stringify(body) });
}

test('402 carries a spec-shaped PAYMENT-REQUIRED for USDG on eip155:4663 via Permit2, with bazaar metadata', async () => {
  const w = await x402World();
  try {
    await w.addProvider();
    const { r, required } = await unpaid(w, '/x402/v1/quotes', QUOTE);
    assert.equal(r.status, 402);
    assert.ok(required);
    assert.equal(required.x402Version, 2);
    assert.equal(required.resource.url.endsWith('/x402/v1/quotes'), true);
    const a = required.accepts[0]!;
    assert.deepEqual([a.scheme, a.network, a.asset, a.amount, a.payTo], ['exact', 'eip155:4663', X402.asset, '1000', w.app.cfg.treasuryAddress]);
    assert.equal(a.extra?.assetTransferMethod, 'permit2');
    assert.ok((required.extensions as any).bazaar.info.input.method === 'POST');
  } finally {
    await w.close();
  }
});

test('paid quote: verified, settled to the treasury, served with PAYMENT-RESPONSE; replay is refused', async () => {
  const w = await x402World();
  const chain = w.app.x402Chain!;
  try {
    await w.addProvider();
    const agent = signerFromKey(undefined, { allowEphemeral: true });
    chain.fund(agent.address, 5_000_000n);
    const { required } = await unpaid(w, '/x402/v1/quotes', QUOTE);
    const payload = await createPaymentPayload(agent, required!, required!.accepts[0]!, Math.floor(w.clock.now() / 1000));
    const r = await paidRaw(w, '/x402/v1/quotes', QUOTE, b64(payload));
    assert.equal(r.status, 200);
    const body: any = await r.json();
    assert.match(body.quote_id, /^qt_/);
    assert.equal(body.paid_by.toLowerCase(), agent.address.toLowerCase());
    const pay = unb64<any>(r.headers.get('payment-response')!);
    assert.equal(pay.success, true);
    assert.equal(pay.network, 'eip155:4663');
    assert.equal(await chain.balanceOf(X402.asset, w.app.cfg.treasuryAddress), 1000n);
    assert.equal(await chain.balanceOf(X402.asset, agent.address), 4_999_000n);
    const again = await paidRaw(w, '/x402/v1/quotes', QUOTE, b64(payload));
    assert.equal(again.status, 402, 'same signature cannot pay twice');
    assert.equal(chain.settled.length, 1);
  } finally {
    await w.close();
  }
});

test('tampered or foreign payments are refused with the spec error codes', async () => {
  const w = await x402World();
  const chain = w.app.x402Chain!;
  try {
    await w.addProvider();
    const agent = signerFromKey(undefined, { allowEphemeral: true });
    chain.fund(agent.address, 5_000_000n);
    const { required } = await unpaid(w, '/x402/v1/quotes', QUOTE);
    const now = Math.floor(w.clock.now() / 1000);
    const good = await createPaymentPayload(agent, required!, required!.accepts[0]!, now);
    const err = async (p: unknown) => {
      const r = await paidRaw(w, '/x402/v1/quotes', QUOTE, b64(p));
      return { status: r.status, error: r.headers.get('payment-required') ? unb64<PaymentRequired>(r.headers.get('payment-required')!).error : ((await r.json()) as any).error?.code };
    };
    // cheaper than asked
    const cheap = structuredClone(good);
    cheap.accepted.amount = '1';
    assert.deepEqual(await err(cheap), { status: 402, error: 'invalid_payment_requirements' });
    // money redirected elsewhere (witness.to changed after signing)
    const redirected = structuredClone(good);
    redirected.payload.permit2Authorization.witness.to = agent.address;
    assert.deepEqual(await err(redirected), { status: 402, error: 'invalid_exact_evm_payload_recipient_mismatch' });
    // signed by someone else
    const other = signerFromKey(undefined, { allowEphemeral: true });
    const forged = await createPaymentPayload(other, required!, required!.accepts[0]!, now);
    forged.payload.permit2Authorization.from = agent.address;
    assert.deepEqual(await err(forged), { status: 402, error: 'invalid_exact_evm_payload_signature' });
    // expired
    const old = await createPaymentPayload(agent, required!, required!.accepts[0]!, now - 3600);
    assert.deepEqual(await err(old), { status: 402, error: 'invalid_exact_evm_payload_authorization_valid_before' });
    // not base64 JSON
    const junk = await paidRaw(w, '/x402/v1/quotes', QUOTE, '%%%');
    assert.equal(junk.status, 400);
    assert.equal(chain.settled.length, 0, 'nothing was charged');
  } finally {
    await w.close();
  }
});

test('412 when Permit2 is not approved; 402 insufficient_funds when the wallet is short', async () => {
  const w = await x402World();
  const chain = w.app.x402Chain!;
  try {
    await w.addProvider();
    const { required } = await unpaid(w, '/x402/v1/quotes', QUOTE);
    const now = Math.floor(w.clock.now() / 1000);
    const noApproval = signerFromKey(undefined, { allowEphemeral: true });
    chain.fund(noApproval.address, 5_000_000n, false);
    const r1 = await paidRaw(w, '/x402/v1/quotes', QUOTE, b64(await createPaymentPayload(noApproval, required!, required!.accepts[0]!, now)));
    assert.equal(r1.status, 412);
    assert.equal(((await r1.json()) as any).error.code, 'PERMIT2_ALLOWANCE_REQUIRED');
    const broke = signerFromKey(undefined, { allowEphemeral: true });
    chain.fund(broke.address, 10n);
    const r2 = await paidRaw(w, '/x402/v1/quotes', QUOTE, b64(await createPaymentPayload(broke, required!, required!.accepts[0]!, now)));
    assert.equal(r2.status, 402);
    assert.equal(unb64<PaymentRequired>(r2.headers.get('payment-required')!).error, 'insufficient_funds');
  } finally {
    await w.close();
  }
});

test('a request that cannot be served fails before payment (no charge)', async () => {
  const w = await x402World();
  const chain = w.app.x402Chain!;
  try {
    await w.addProvider();
    const agent = signerFromKey(undefined, { allowEphemeral: true });
    chain.fund(agent.address, 5_000_000n);
    const client = createClient({ baseUrl: w.url });
    await assert.rejects(client.x402.quote({ sku: 'H100', gpus: 3, trust_class: 'bonded_attested', hours: 6 } as any, agent), (e: any) => e.status === 409 && e.code === 'inventory_unavailable');
    await assert.rejects(client.x402.quote({ sku: 'B200', gpus: 1, trust_class: 'bonded_attested', hours: 6 } as any, agent), (e: any) => e.status === 400);
    assert.equal(chain.settled.length, 0);
  } finally {
    await w.close();
  }
});

test('paid hold: bound to the payer wallet, outlives the 60 s quote TTL, other wallets cannot launch on it', async () => {
  const w = await x402World();
  const chain = w.app.x402Chain!;
  try {
    w.clock.t = Date.now(); // the SDK signs with the real time
    await w.addProvider();
    const sdk = createClient({ baseUrl: w.url });
    // the buyer's own wallet pays for the hold (same wallet signs in later to launch)
    chain.fund(w.buyer.signer.address, 5_000_000n);
    const q = await sdk.x402.quote(QUOTE as any, w.buyer.signer);
    const h = await sdk.x402.hold(q.data.quote_id, w.buyer.signer, '0.1');
    assert.equal(h.data.held_for, w.buyer.signer.address.toLowerCase());
    assert.equal(h.payment?.success, true);
    // another signed-in wallet cannot launch on the hold
    const other = signerFromKey(undefined, { allowEphemeral: true });
    const oc = createClient({ baseUrl: w.url });
    const ch: any = await oc.auth.challenge(other.address);
    await oc.auth.login(ch.nonce, await other.signText(ch.message));
    const opv: any = await oc.spend.preview({ action: 'launch', quote_id: q.data.quote_id });
    await assert.rejects(oc.jobs.launch({ preview_id: opv.preview_id, quote_id: q.data.quote_id }), (e: any) => e.code === 'inventory_unavailable' && /held for another wallet/.test(e.message));
    // two minutes later (quote TTL is 60 s) the holder can still launch on its hold
    w.clock.advance(120);
    await w.providers[0]!.heartbeat();
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.data.quote_id });
    assert.ok(pv.allowed, pv.denials?.join());
    const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, reserve_id: q.data.quote_id });
    assert.equal(job.state, 'bond_ready');
  } finally {
    await w.close();
  }
});

test('discovery lists the paid resources in the spec shape', async () => {
  const w = await x402World();
  try {
    const r: any = await (await fetch(`${w.url}/x402/discovery/resources?network=eip155:4663`)).json();
    assert.equal(r.x402Version, 2);
    assert.equal(r.items.length, 2);
    for (const i of r.items) {
      assert.equal(i.type, 'http');
      assert.equal(i.accepts[0].network, 'eip155:4663');
      assert.ok(i.lastUpdated);
    }
    const none: any = await (await fetch(`${w.url}/x402/discovery/resources?network=eip155:8453`)).json();
    assert.equal(none.items.length, 0);
  } finally {
    await w.close();
  }
});

test('free quotes are rate-limited and point to the paid endpoint', async () => {
  const w = await x402World({});
  try {
    const prov = await w.addProvider();
    // sign-ins count against the free-tier budget: set up first, then lower the limit and start a fresh
    // minute with the provider still live
    w.app.cfg.freeRequestsPerMinute = 3;
    w.clock.advance(61);
    await prov.client.providers.heartbeat([{ node_id: prov.nodeId, available: true }]);
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await fetch(`${w.url}/v1/quotes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(QUOTE) })).status);
    assert.deepEqual(codes, [201, 201, 201, 429, 429]);
    const r: any = await (await fetch(`${w.url}/v1/quotes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(QUOTE) })).json();
    assert.match(r.error.message, /x402/);
  } finally {
    await w.close();
  }
});

test('x402 off by default: paid routes are not exposed', async () => {
  const w = await world();
  try {
    const r = await fetch(`${w.url}/x402/v1/quotes`, { method: 'POST', body: '{}' });
    assert.equal(r.status, 404);
    void launch;
  } finally {
    await w.close();
  }
});

test('a sanctioned or geo-blocked payer is refused after verify and before settlement (no charge)', async () => {
  const { DenylistSource, LayeredSource } = await import('../src/trust/screening.ts');
  const w = await x402World({ blockedCountries: ['KP'], trustedEdge: 'cloudflare' });
  const chain = w.app.x402Chain!;
  try {
    await w.addProvider();
    const agent = signerFromKey(undefined, { allowEphemeral: true });
    chain.fund(agent.address, 5_000_000n);
    w.app.market.d.sanctions = new LayeredSource(new DenylistSource([agent.address]), null);
    const pay = async () => {
      const { required } = await unpaid(w, '/x402/v1/quotes', QUOTE);
      return b64(await createPaymentPayload(agent, required!, required!.accepts[0]!, Math.floor(w.clock.now() / 1000)));
    };
    const r = await paidRaw(w, '/x402/v1/quotes', QUOTE, await pay());
    assert.equal(r.status, 403);
    assert.equal(((await r.json()) as any).error.code, 'sanctions_blocked');
    // live: no trusted country -> blocked before settlement too
    w.app.market.d.sanctions = new LayeredSource(new DenylistSource([]), null);
    const payment = await pay();
    w.app.cfg.x402.mode = 'http'; // only the geo strictness and the Cloudflare-only gate read this here
    w.app.cfg.edgeClientIpHeader = 'x-real-ip';
    const send = (ip: string) => fetch(w.url + '/x402/v1/quotes', { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': payment, 'x-real-ip': ip }, body: JSON.stringify(QUOTE) });
    const g = await send('104.16.0.1'); // through Cloudflare, no country
    assert.equal(g.status, 403);
    assert.equal(((await g.json()) as any).error.code, 'geo_blocked');
    const d = await send('8.8.8.8'); // not through Cloudflare
    assert.equal(d.status, 403);
    assert.equal(((await d.json()) as any).error.code, 'direct_access_refused');
    assert.equal(chain.settled.length, 0, 'nothing was settled');
    assert.equal(await chain.balanceOf(X402.asset, agent.address), 5_000_000n);
  } finally {
    await w.close();
  }
});

test('an unpaid x402 quote stores nothing; only a settled payment creates the quote', async () => {
  const w = await x402World();
  const chain = w.app.x402Chain!;
  try {
    await w.addProvider();
    const store = w.app.market.d.store;
    const before = store.list('quotes').length;
    for (let i = 0; i < 3; i++) assert.equal((await unpaid(w, '/x402/v1/quotes', QUOTE)).r.status, 402);
    assert.equal(store.list('quotes').length, before, 'a 402 leaves no quote behind');
    const agent = signerFromKey(undefined, { allowEphemeral: true });
    chain.fund(agent.address, 5_000_000n);
    const { required } = await unpaid(w, '/x402/v1/quotes', QUOTE);
    const payload = await createPaymentPayload(agent, required!, required!.accepts[0]!, Math.floor(w.clock.now() / 1000));
    const r = await paidRaw(w, '/x402/v1/quotes', QUOTE, b64(payload));
    assert.equal(r.status, 200);
    const body: any = await r.json();
    assert.equal(store.list('quotes').length, before + 1);
    assert.ok(store.get('quotes', body.quote_id), 'the paid quote is stored and usable');
  } finally {
    await w.close();
  }
});

test('unpaid x402 calls share the free-tier limit; paid calls are not limited', async () => {
  const w = await x402World();
  const chain = w.app.x402Chain!;
  try {
    const prov = await w.addProvider();
    const agent = signerFromKey(undefined, { allowEphemeral: true });
    chain.fund(agent.address, 5_000_000n);
    const { required } = await unpaid(w, '/x402/v1/quotes', QUOTE);
    w.app.cfg.freeRequestsPerMinute = 2;
    w.clock.advance(61);
    await prov.client.providers.heartbeat([{ node_id: prov.nodeId, available: true }]);
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) codes.push((await unpaid(w, '/x402/v1/quotes', QUOTE)).r.status);
    assert.deepEqual(codes, [402, 402, 429]);
    const payload = await createPaymentPayload(agent, required!, required!.accepts[0]!, Math.floor(w.clock.now() / 1000));
    assert.equal((await paidRaw(w, '/x402/v1/quotes', QUOTE, b64(payload))).status, 200, 'paying is never rate-limited');
  } finally {
    await w.close();
  }
});

test('a settlement broadcast but not confirmed in time is recorded for a refund check and nothing is served', async () => {
  const w = await x402World();
  const chain = w.app.x402Chain!;
  try {
    await w.addProvider();
    const agent = signerFromKey(undefined, { allowEphemeral: true });
    chain.fund(agent.address, 5_000_000n);
    chain.settle = async () => {
      throw Object.assign(new Error('settlement unconfirmed: timeout'), { hash: '0x' + 'ab'.repeat(32), pending: true });
    };
    const { required } = await unpaid(w, '/x402/v1/quotes', QUOTE);
    const before = w.app.market.d.store.list('quotes').length;
    const payload = await createPaymentPayload(agent, required!, required!.accepts[0]!, Math.floor(w.clock.now() / 1000));
    const r = await paidRaw(w, '/x402/v1/quotes', QUOTE, b64(payload));
    assert.equal(r.status, 402);
    const body: any = await r.json();
    assert.equal(body.error.code, 'settlement_pending');
    const rec: any = w.app.market.d.store.get('x402_unfulfilled', '0x' + 'ab'.repeat(32));
    assert.ok(rec, 'recorded for a refund check');
    assert.equal(rec.pending, true);
    assert.equal(rec.payer.toLowerCase(), agent.address.toLowerCase());
    assert.equal(rec.amount, required!.accepts[0]!.amount);
    assert.equal(w.app.market.d.store.list('quotes').length, before, 'nothing served');
  } finally {
    await w.close();
  }
});
