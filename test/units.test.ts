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

test('take rate is locked: 3% for a hardware-attested direct host, 5% otherwise', () => {
  assert.equal(takeBps('direct', 'bonded_attested', true), 300);
  assert.equal(takeBps('direct', 'confidential', true), 300);
  assert.equal(takeBps('akash', 'aggregated', true), 500);
  // a bonded host whose hardware is not verified pays 5% (decision 2026-12-03)
  assert.equal(takeBps('direct', 'bonded_attested', false), 500);
  assert.equal(takeBps('direct', 'confidential', false), 500);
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
  assert.equal(LOCKED.bull.stream, '0x80ad26c36aAcfC4b846B8B81AA2C7Acc762f9e39');
  assert.equal(LOCKED.bull.agreement, '0x68EA365B103f98392B1e5Be9f38d4AD47B5178Ed');
  assert.equal(LOCKED.bull.escrow, '0xb051549B70da74216468BdE2dbCBD0d7d2d5f5F9');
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

// ---- live boot safety: persistent, unique role wallets (no network: every check runs before any I/O)
import { createApp } from '../src/app.ts';
import { Panel } from '../src/trust/panel.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { VAULT_CFG, turnkey } from './vaultkeys.ts';

const k = (b: string) => `0x${b.repeat(32)}`;
const KEYS = { exec: k('11'), v1: k('21'), v2: k('22'), v3: k('23'), fac: k('31') };
const addr = (key: string) => signerFromKey(key).address;
const TREASURY = addr(k('41'));
const liveCfg = (over: Record<string, unknown> = {}) => ({
  bullMode: 'http',
  executorSigner: turnkey(addr(KEYS.exec)),
  ...VAULT_CFG,
  databaseUrl: 'postgres://unused@localhost/x',
  indexerUrl: 'http://indexer.unused:42069',
  treasuryAddress: TREASURY,
  verifierKeys: [],
  verifierToken: 'test-verifier-token-0123456789', verifierUrls: ['http://seat0.internal:8081', 'http://seat1.internal:8081', 'http://seat2.internal:8081'],
  attestaSeatAddress: addr(KEYS.v1),
  sanctionsYenteUrl: 'https://yente.example',
  trustedEdge: 'cloudflare',
  blockedCountries: ['KP'],
  akash: { mode: 'off' },
  x402: { mode: 'off' },
  ...over,
});
const boot = (over: Record<string, unknown> = {}) => createApp({ dbPath: ':memory:', cfg: liveCfg(over) as any });
const noKeyIn = (re: RegExp) => (e: unknown) => {
  const m = (e as Error).message;
  assert.match(m, re);
  for (const key of Object.values(KEYS)) assert.ok(!m.includes(key) && !m.includes(key.slice(2)), 'error message must not contain key material');
  return true;
};

test('signerFromKey: no key throws unless a throwaway key is explicitly allowed', () => {
  assert.throws(() => signerFromKey(), /missing private key/);
  assert.throws(() => signerFromKey(''), /missing private key/);
  assert.throws(() => signerFromKey('0xnothex'), /invalid private key/);
  assert.match(signerFromKey(undefined, { allowEphemeral: true }).address, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(signerFromKey(KEYS.v1).address, addr(KEYS.v1));
});

test('panel: live seats need exactly three different keys; ephemeral only when allowed', () => {
  assert.throws(() => new Panel([]), /exactly 3/);
  assert.throws(() => new Panel([KEYS.v1, KEYS.v2]), /exactly 3/);
  assert.throws(() => new Panel([KEYS.v1, KEYS.v1, KEYS.v2]), /different keys/);
  assert.equal(new Panel([KEYS.v1, KEYS.v2, KEYS.v3]).seats[0]!.address, addr(KEYS.v1));
  assert.equal(new Panel([], { allowEphemeral: true }).seats.length, 3);
  assert.throws(() => new Panel([KEYS.v1], { allowEphemeral: true }), /or be empty/);
});

test('BULL_MODE=http refuses to boot without three verifier services and the Attesta seat address', () => {
  assert.throws(() => boot({ verifierToken: 'test-verifier-token-0123456789', verifierUrls: [] }), noKeyIn(/requires VERIFIER_URLS.*got 0/));
  assert.throws(() => boot({ verifierToken: 'test-verifier-token-0123456789', verifierUrls: ['http://a:1', 'http://b:1'] }), noKeyIn(/requires VERIFIER_URLS.*got 2/));
  assert.throws(() => boot({ attestaSeatAddress: '' }), noKeyIn(/requires ATTESTA_SEAT_ADDRESS/));
  assert.throws(() => boot({ verifierKeys: [KEYS.v1, KEYS.v2, KEYS.v3] }), noKeyIn(/VERIFIER_KEYS is for local runs and tests only/));
});

test('http boot refuses missing vault credentials, an in-process key, or a zero/placeholder treasury', () => {
  assert.throws(() => boot({ turnkeyApiPrivateKey: '' }), noKeyIn(/TURNKEY_API_PRIVATE_KEY/));
  assert.throws(() => boot({ executorSigner: 'env', executorPrivateKey: KEYS.exec }), noKeyIn(/EXECUTOR_SIGNER=env keeps the key in process memory and is refused/));
  assert.throws(() => boot({ treasuryAddress: '0x' + '0'.repeat(40) }), noKeyIn(/TREASURY_ADDRESS must be a real, non-zero wallet/));
  assert.throws(() => boot({ treasuryAddress: '' }), noKeyIn(/TREASURY_ADDRESS/));
});

test('http boot refuses executor == treasury', () => {
  assert.throws(() => boot({ treasuryAddress: addr(KEYS.exec) }), noKeyIn(/executor and treasury are the same address/));
});

test('http boot refuses executor == Attesta panel seat', () => {
  assert.throws(() => boot({ attestaSeatAddress: addr(KEYS.exec) }), noKeyIn(/executor and Attesta panel seat are the same address/));
});

test('X402_MODE=http requires a facilitator key that is its own wallet', () => {
  assert.throws(() => boot({ x402: { mode: 'http', facilitatorSigner: 'env', facilitatorKey: KEYS.fac } }), noKeyIn(/X402_FACILITATOR_SIGNER=env keeps the key in process memory and is refused/));
  assert.throws(() => boot({ x402: { mode: 'http', facilitatorSigner: turnkey(addr(KEYS.exec)) } }), noKeyIn(/executor and x402 facilitator are the same address/));
  assert.throws(() => boot({ x402: { mode: 'http', facilitatorSigner: turnkey(addr(KEYS.v1)) } }), noKeyIn(/Attesta panel seat and x402 facilitator are the same address/));
  assert.throws(() => boot({ bullMode: 'fake', verifierKeys: [], x402: { mode: 'http', facilitatorSigner: turnkey(addr(KEYS.fac)) }, treasuryAddress: '0x' + '0'.repeat(40) }), noKeyIn(/TREASURY_ADDRESS.*X402_MODE=http/));
});

test('a correct http config passes the boot checks without touching the network', () => {
  const app = boot({ x402: { mode: 'http', facilitatorSigner: turnkey(addr(KEYS.fac)) } });
  assert.equal(app.cfg.bullMode, 'http');
});

test('fake mode still boots with no keys at all (ephemeral panel)', () => {
  const app = createApp({ dbPath: ':memory:', cfg: { bullMode: 'fake', verifierKeys: [], executorPrivateKey: '', akash: { mode: 'off' }, x402: { mode: 'off' } } as any });
  assert.equal(app.cfg.bullMode, 'fake');
});
