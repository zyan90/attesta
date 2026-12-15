// Credits are paid back by hand from the treasury, and recorded only against a verified onchain USDG
// transfer: at least the amount owed, from the treasury, to that wallet, and each transaction once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers.ts';
import { LOCKED } from '../src/config.ts';
import { main } from '../scripts/credits.ts';
import { CREDITS, TRANSFER_TOPIC, type PayoutReader, type TxLog } from '../src/settlement/creditPayout.ts';
import type { Credit } from '../src/domain/types.ts';

const TREASURY = '0x' + 'aa'.repeat(20);
const OTHER = '0x' + 'bb'.repeat(20);
const topic = (a: string) => '0x' + a.slice(2).toLowerCase().padStart(64, '0');
const transfer = (from: string, to: string, usdg6: bigint, token = LOCKED.usdg): TxLog => ({ address: token, topics: [TRANSFER_TOPIC, topic(from), topic(to)], data: '0x' + usdg6.toString(16).padStart(64, '0') });
const TX = (n: number) => '0x' + n.toString(16).padStart(64, '0');

function reader(receipts: Record<string, { status: 'success' | 'reverted'; logs: TxLog[] } | null>): PayoutReader {
  return { receipt: async (tx) => receipts[tx] ?? null };
}

test('credits: listed as owed, paid only against a verified treasury transfer, each tx once', async () => {
  const w = await world();
  try {
    const store = w.app.store;
    const me = w.buyer.signer.address.toLowerCase();
    const credit = (id: string, amount: string, at: number): Credit => store.put(CREDITS, { id, wallet: me, amountUsdg: amount, reason: 'interval 0 failed verification', jobId: 'job_x', createdAt: at });
    credit('cr_a', '1.5', 1);
    credit('cr_b', '2', 2);
    credit('cr_c', '0.25', 3);
    const run = (argv: string[], r: PayoutReader) => main(argv, { store, reader: r, treasury: TREASURY, now: () => 1_000 });

    const listed = await run(['list'], reader({}));
    assert.equal(listed.code, 0);
    assert.match(listed.out, new RegExp(`${me}  owed 3.75 USDG`));
    assert.match(listed.out, /total owed 3.75 USDG to 1 wallet/);

    let mine: any = await w.buyer.client.credits.list();
    assert.equal(mine.balance_usdg, '3.75');
    assert.ok(mine.credits.every((c: any) => c.status === 'open' && c.paid_tx === null));

    const receipts = {
      [TX(1)]: { status: 'success' as const, logs: [transfer(TREASURY, me, 3_000_000n)] }, // 3 USDG: short of 3.75
      [TX(2)]: { status: 'success' as const, logs: [transfer(OTHER, me, 9_000_000n)] }, // not from the treasury
      [TX(3)]: { status: 'success' as const, logs: [transfer(TREASURY, me, 9_000_000n, OTHER)] }, // not USDG
      [TX(4)]: { status: 'reverted' as const, logs: [transfer(TREASURY, me, 9_000_000n)] },
      [TX(5)]: { status: 'success' as const, logs: [transfer(TREASURY, me, 2_000_000n), transfer(TREASURY, me, 1_750_000n)] }, // 3.75 in two transfers
    };
    const r = reader(receipts);
    const fails: [string, RegExp][] = [
      [TX(1), /moved 3 USDG but these credits total 3.75/],
      [TX(2), /no USDG transfer from the treasury/],
      [TX(3), /no USDG transfer from the treasury/],
      [TX(4), /reverted/],
      [TX(9), /not found or not mined/],
      ['0x1234', /transaction hash/],
    ];
    for (const [tx, re] of fails) {
      const out = await run(['mark-paid', '--wallet', me, '--tx', tx], r);
      assert.equal(out.code, 1, tx);
      assert.match(out.out, re, tx);
    }
    assert.equal((await run(['mark-paid', '--wallet', me, '--tx', TX(1), '--credit', 'cr_zz'], r)).out.includes('not open credits'), true);

    // 3 USDG covers a subset (cr_a + cr_c = 1.75)
    const part = await run(['mark-paid', '--wallet', me, '--tx', TX(1), '--credit', 'cr_a,cr_c'], r);
    assert.equal(part.code, 0, part.out);
    assert.match(part.out, /PAID  2 credit\(s\), 1.75 USDG owed, 3 USDG transferred/);
    mine = await w.buyer.client.credits.list();
    assert.equal(mine.balance_usdg, '2');
    const a = mine.credits.find((c: any) => c.id === 'cr_a');
    assert.equal(a.status, 'paid');
    assert.equal(a.paid_tx, TX(1));
    assert.ok(a.paid_at);

    // the same transaction can never settle more credits
    const again = await run(['mark-paid', '--wallet', me, '--tx', TX(1)], r);
    assert.equal(again.code, 1);
    assert.match(again.out, /moved 3 USDG but these credits total 2|already settled/);
    const rerun = await run(['mark-paid', '--wallet', me, '--tx', TX(5)], reader({ ...receipts, [TX(5)]: { status: 'success', logs: [transfer(TREASURY, me, 2_000_000n)] } }));
    assert.equal(rerun.code, 0, rerun.out);
    assert.equal((await run(['mark-paid', '--wallet', me, '--tx', TX(5)], r)).out, `FAIL  ${me} has no open credits`);
    assert.equal(((await w.buyer.client.credits.list()) as any).balance_usdg, '0');
    assert.equal((await run(['list'], r)).out, 'no open credits');
    assert.equal(store.auditLog({ action: 'credit.paid' }).length, 2);
  } finally {
    await w.close();
  }
});

test('a transaction already used for one wallet cannot be recorded again', async () => {
  const w = await world();
  try {
    const store = w.app.store;
    const me = w.buyer.signer.address.toLowerCase();
    store.put(CREDITS, { id: 'cr_1', wallet: me, amountUsdg: '1', reason: 'r', jobId: 'j', createdAt: 1 });
    const r = reader({ [TX(7)]: { status: 'success', logs: [transfer(TREASURY, me, 5_000_000n)] } });
    const run = () => main(['mark-paid', '--wallet', me, '--tx', TX(7)], { store, reader: r, treasury: TREASURY, now: () => 1 });
    assert.equal((await run()).code, 0);
    store.put(CREDITS, { id: 'cr_2', wallet: me, amountUsdg: '1', reason: 'r', jobId: 'j', createdAt: 2 });
    const second = await run();
    assert.equal(second.code, 1);
    assert.match(second.out, /already settled credits/);
  } finally {
    await w.close();
  }
});
