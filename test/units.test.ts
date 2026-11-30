import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bpsOf, bullFeeUsd, fromRaw, toRaw } from '../src/lib/money.ts';
import { plan, takeBps } from '../src/domain/pricing.ts';
import { canTransition } from '../src/domain/stateMachine.ts';
import { verifyCreateStream } from '../src/settlement/bull.ts';
import { FakeBull } from '../src/settlement/fakeBull.ts';
import { ManualClock } from '../src/lib/util.ts';
import { LOCKED } from '../src/config.ts';

test('money: whole-unit strings <-> atomic, fee rounding up', () => {
  assert.equal(toRaw('25'), 25_000_000n);
  assert.equal(fromRaw(toRaw('0.000001')), '0.000001');
  assert.throws(() => toRaw('1.0000001'));
  assert.equal(fromRaw(bpsOf(toRaw('1'), 300)), '0.03');
  assert.equal(fromRaw(bullFeeUsd(toRaw('1'))), '0.05', 'Bull min fee');
  assert.equal(fromRaw(bullFeeUsd(toRaw('100000'))), '250', 'Bull max fee');
});

test('take rate is locked: 3% bonded/attested direct, 5% otherwise', () => {
  assert.equal(takeBps('direct', 'bonded_attested'), 300);
  assert.equal(takeBps('direct', 'confidential'), 300);
  assert.equal(takeBps('runpod', 'aggregated'), 500);
  assert.equal(takeBps('akash', 'aggregated'), 500);
});

test('plan: 15-minute slices, exposure = one interval', () => {
  const p = plan({ netPerGpuHour: '2.40', gpus: 2, feeBps: 500, intervalSeconds: 900, hours: 2, capUsdg: null });
  assert.equal(p.plannedIntervals, 8);
  assert.equal(fromRaw(p.netPerInterval), '1.2');
  assert.equal(fromRaw(p.maxExposure), '1.26');
  assert.equal(p.lineItems.totalUsdg, '10.08');
  const capped = plan({ netPerGpuHour: '2', gpus: 1, feeBps: 500, intervalSeconds: 900, hours: null, capUsdg: '21' });
  assert.equal(capped.plannedIntervals, 40);
});

test('state machine follows the brief diagram', () => {
  assert.ok(canTransition('bond_ready', 'funded'));
  assert.ok(canTransition('streaming', 'paused'));
  assert.ok(canTransition('paused', 'failover'));
  assert.ok(canTransition('failover', 'provisioning'));
  assert.ok(!canTransition('settled', 'streaming'));
  assert.ok(!canTransition('reserved', 'streaming'));
});

test('safe-send: tampered Bull responses are refused', async () => {
  const bull = new FakeBull(new ManualClock());
  const req = { payer: '0x1111111111111111111111111111111111111111', payee: '0x2222222222222222222222222222222222222222', arbiter: '0x3333333333333333333333333333333333333333', amountUsdg: '1', durationSeconds: 900 };
  const res = await bull.createStream(req);
  verifyCreateStream(res, req); // passes
  const tamper = (fn: (r: typeof res) => void) => {
    const r = structuredClone(res);
    fn(r);
    assert.throws(() => verifyCreateStream(r, req), /safe-send/);
  };
  tamper((r) => (r.steps[1]!.transaction.to = '0x4444444444444444444444444444444444444444'));
  tamper((r) => (r.steps[1]!.transaction.data = r.steps[1]!.transaction.data.replace('2222222222222222222222222222222222222222', '9999999999999999999999999999999999999999')));
  tamper((r) => (r.steps[1]!.transaction.chainId = 8453));
  tamper((r) => (r.steps[0]!.transaction.to = '0x5555555555555555555555555555555555555555'));
  tamper((r) => (r.steps[1]!.transaction.value = '999999999999999999'));
  assert.equal(LOCKED.bull.stream, '0xF02aD48D7Ae63F17941E78AAF228C1450Db13891');
});

test('fake Bull enforces stream rules: arbiter pauses, only payer cancels, nothing vests while paused', async () => {
  const clock = new ManualClock();
  const bull = new FakeBull(clock);
  const req = { payer: '0x1111111111111111111111111111111111111111', payee: '0x2222222222222222222222222222222222222222', arbiter: '0x3333333333333333333333333333333333333333', amountUsdg: '9', durationSeconds: 900 };
  const { streamId } = bull.sendStreamSteps((await bull.createStream(req)).steps);
  clock.advance(300);
  assert.equal((await bull.getStream(streamId)).vested, '3');
  assert.throws(() => bull.pause(streamId, req.payer));
  bull.pause(streamId, req.arbiter);
  clock.advance(300);
  assert.equal((await bull.getStream(streamId)).vested, '3');
  assert.throws(() => bull.cancel(streamId, req.arbiter));
  bull.cancel(streamId, req.payer);
  const s = await bull.getStream(streamId);
  assert.equal(s.status, 'cancelled');
  assert.equal(s.vested, '3');
});
