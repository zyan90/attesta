// A provider's bond is read again from Bull while its listing is refreshed (at most once an hour): a
// bond that ended, is about to expire or no longer matches delists the provider, Bull being briefly
// unreachable does not, and a bond Bull has not confirmed for a day no longer counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers.ts';
import { BOND_RECHECK_MS, BOND_UNCONFIRMED_MAX_MS } from '../src/engine/market.ts';
import type { Provider } from '../src/domain/types.ts';

const doc = (w: Awaited<ReturnType<typeof world>>, id: string) => w.app.store.get<Provider>('providers', id)!;
const offersFor = async (w: Awaited<ReturnType<typeof world>>, id: string) => ((await w.buyer.client.offers.search({ sku: 'H100' })) as any).offers.filter((o: any) => o.provider_id === id);

test('a bond released on Bull delists the provider at the next re-check; a new valid bond lists it again', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const bondId = doc(w, p.id).bond!.agreementId;
    assert.equal(doc(w, p.id).listed, true);

    // released on Bull, but not due for a re-check yet: still listed
    w.bull.agreements.get(bondId)!.status = 'released';
    await w.tick();
    assert.equal(doc(w, p.id).listed, true, 'no Bull read before BOND_RECHECK_MS');

    w.clock.advance(BOND_RECHECK_MS / 1000 + 1);
    await p.heartbeat();
    await w.tick();
    const d = doc(w, p.id);
    assert.equal(d.listed, false);
    assert.match(d.delistReason ?? '', /bond no longer valid: bond is released/);
    assert.match(d.bond!.problem ?? '', /bond is released/);
    assert.deepEqual(await offersFor(w, p.id), [], 'no offers from a provider whose bond ended');

    // the provider posts and confirms a new bond: listed again, the old problem is gone
    const reg: any = await p.client.providers.register({
      payout_wallet: p.wallet.address,
      agent_key: p.agent.address,
      trust_class: 'bonded_attested',
      region: 'us-east',
      nodes: [{ node_id: p.nodeId, sku: 'H100', gpus: 1, gpu_uuids: p.uuids, price_net_usdg_per_gpu_hour: '2.00', measurement: p.measurement }],
    });
    // the released bond still sits on the record, so register asks for a bond only if it is below the floor
    const ref = reg.bond_transactions[0]?.ref ?? (await w.bull.createBond({ payer: p.wallet.address, payee: w.app.cfg.treasuryAddress, arbiter: w.app.market.d.executor.address, amountUsdg: '500', terms: 'test', expiryHours: 24 * 90 })).steps[0].ref;
    await p.client.providers.confirmBond(w.bull.sendBond(ref));
    await p.heartbeat();
    const again = doc(w, p.id);
    assert.equal(again.listed, true, again.delistReason);
    assert.equal(again.bond!.problem, undefined);
  } finally {
    await w.close();
  }
});

test('a bond that now expires within 7 days delists the provider at the re-check', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const a = w.bull.agreements.get(doc(w, p.id).bond!.agreementId)!;
    w.clock.advance(BOND_RECHECK_MS / 1000 + 1);
    a.expiresAt = Math.floor(w.clock.now() / 1000) + 3 * 86400;
    await p.heartbeat();
    await w.tick();
    assert.equal(doc(w, p.id).listed, false);
    assert.match(doc(w, p.id).delistReason ?? '', /bond expires within 7 days/);
  } finally {
    await w.close();
  }
});

test('a healthy bond is re-read once an hour and the provider stays listed', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const reads: string[] = [];
    const orig = w.bull.getAgreement.bind(w.bull);
    w.bull.getAgreement = async (id: string) => (reads.push(id), orig(id));
    await w.tick();
    await w.tick();
    assert.equal(reads.length, 0, 'not due yet');
    w.clock.advance(BOND_RECHECK_MS / 1000 + 1);
    await p.heartbeat();
    await w.tick();
    await w.tick();
    assert.equal(reads.length, 1, 'one read per hour, not one per tick');
    assert.equal(doc(w, p.id).listed, true);
    assert.equal(doc(w, p.id).bond!.checkedAt, w.clock.now());
  } finally {
    await w.close();
  }
});

test('Bull unreachable: the provider stays listed on its last reading, then is delisted after a day without one', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    w.bull.getAgreement = async () => {
      throw new Error('bull down');
    };
    w.clock.advance(BOND_RECHECK_MS / 1000 + 1);
    await p.heartbeat();
    await w.tick();
    assert.equal(doc(w, p.id).listed, true, 'a failed read alone does not delist');
    assert.equal(doc(w, p.id).bond!.problem, undefined);

    w.clock.advance(BOND_UNCONFIRMED_MAX_MS / 1000);
    await p.heartbeat();
    await w.tick();
    assert.equal(doc(w, p.id).listed, false);
    assert.match(doc(w, p.id).delistReason ?? '', /bond not confirmed with Bull in 24 h/);
  } finally {
    await w.close();
  }
});
