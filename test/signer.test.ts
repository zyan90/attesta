// Signer port: every production transaction goes through a RemoteSigner; policy is enforced before
// the signer is ever called; live boot needs an explicit signer setting; key rotation keeps the old
// executor able to pause streams that still name it as arbiter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createApp } from '../src/app.ts';
import { LOCKED, loadConfig } from '../src/config.ts';
import { streamCalldata } from '../src/settlement/bull.ts';
import { memoryStore } from '../src/lib/store.ts';
import { ChainExecutor } from '../src/settlement/executor.ts';
import { EnvHexSigner, parseSignerSpec, restrictSigner, signerCanSign, type RemoteSigner, type TxRequest } from '../src/settlement/signerPort.ts';
import { X402 } from '../src/x402/protocol.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { VAULT_CFG, turnkey } from './vaultkeys.ts';
import { FakeRpc } from './fakeRpc.ts';
import { world, launch } from './helpers.ts';

const k = (b: string) => `0x${b.repeat(32)}`;
const OLD_KEY = k('61');
const NEW_KEY = k('62');
const addr = (key: string) => signerFromKey(key).address;

/** Records every request, then signs with a real key so the result is a valid transaction. */
class MockSigner implements RemoteSigner {
  readonly kind = 'mock' as const;
  readonly address: string;
  calls: TxRequest[] = [];
  private inner: EnvHexSigner;
  constructor(key: string) {
    this.inner = new EnvHexSigner(key);
    this.address = this.inner.address;
  }
  async signTransaction(tx: TxRequest) {
    this.calls.push(tx);
    return this.inner.signTransaction(tx);
  }
}

const pauseFor = (id: string) => ({ to: LOCKED.bull.stream, data: streamCalldata(LOCKED.bull.pauseSelector, id), value: '0' });
const PAUSE = pauseFor('1');
const stubBull = (arbiter: string, pauseTransaction?: unknown) => ({ getStream: async (id: string) => ({ id, arbiter, pauseTransaction: pauseTransaction ?? pauseFor(id), resumeTransaction: null }) }) as any;

test('a mock signer signs the pause to the pinned Streams contract, value 0, chain 4663', async () => {
  const signer = new MockSigner(NEW_KEY);
  const rpc = new FakeRpc(Date.now, () => 0);
  const ex = new ChainExecutor({ current: signer }, stubBull(signer.address), memoryStore(), { rpc });
  const hash = await ex.pause('7');
  assert.match(hash, /^0x[0-9a-f]{64}$/);
  assert.equal(signer.calls.length, 1);
  const c = signer.calls[0]!;
  assert.equal(c.to.toLowerCase(), LOCKED.bull.stream.toLowerCase());
  assert.equal(c.value, 0n);
  assert.equal(c.chainId, LOCKED.chainId);
  assert.equal(c.data, streamCalldata(LOCKED.bull.pauseSelector, '7'), 'exactly pause(7)');
  assert.equal(rpc.sent[0]!.from.toLowerCase(), signer.address.toLowerCase(), 'broadcast from the signer address');
});

test('another target or any ETH value is refused before the signer is called', async () => {
  const signer = new MockSigner(NEW_KEY);
  const rpc = new FakeRpc(Date.now, () => 0);
  const store = memoryStore();
  const mk = (pauseTx: unknown) => new ChainExecutor({ current: signer }, stubBull(signer.address, pauseTx), store, { rpc });
  await assert.rejects(mk({ ...PAUSE, to: '0x000000000000000000000000000000000000dEaD' }).pause('1'), /pinned Streams contract/);
  await assert.rejects(mk({ ...PAUSE, value: '1' }).pause('1'), /carries ETH/);
  // the signer-level policy holds even if a caller skips the executor's own checks
  const exec = restrictSigner(signer, { to: [LOCKED.bull.stream], allowSelfEmpty: true, label: 'executor' });
  const base: TxRequest = { to: LOCKED.bull.stream, data: '0x8456cb59', value: 0n, nonce: 0, gas: 100_000n, fees: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }, chainId: LOCKED.chainId };
  await assert.rejects(exec.signTransaction({ ...base, to: '0x000000000000000000000000000000000000dEaD' }), /not an allowed contract/);
  await assert.rejects(exec.signTransaction({ ...base, value: 1n }), /carries ETH/);
  await assert.rejects(exec.signTransaction({ ...base, to: signer.address, data: '0xa9059cbb' }), /not an allowed contract/, 'self-call with data is not the gap filler');
  const fac = restrictSigner(signer, { to: [X402.proxy], label: 'x402 facilitator' });
  await assert.rejects(fac.signTransaction({ ...base, to: LOCKED.bull.stream }), /not an allowed contract/, 'the facilitator only calls the x402 proxy');
  assert.equal(signer.calls.length, 0, 'the signer never saw a refused request');
  await exec.signTransaction({ ...base, to: signer.address, data: '0x' }); // gap filler allowed
  await fac.signTransaction({ ...base, to: X402.proxy });
  assert.equal(signer.calls.length, 2);
});

// ---- boot
const T = signerFromKey(k('41')).address;
const live = (over: Record<string, unknown> = {}) =>
  createApp({
    dbPath: ':memory:',
    cfg: {
      bullMode: 'http',
      executorSigner: turnkey(addr(NEW_KEY)),
      ...VAULT_CFG,
      databaseUrl: 'postgres://unused@localhost/x',
      indexerUrl: 'http://indexer.unused:42069',
      executorPrivateKey: NEW_KEY,
      treasuryAddress: T,
      verifierKeys: [],
      verifierToken: 'test-verifier-token-0123456789', verifierUrls: ['http://seat0.internal:8081', 'http://seat1.internal:8081', 'http://seat2.internal:8081'],
      attestaSeatAddress: signerFromKey(k('21')).address,
      sanctionsYenteUrl: 'https://yente.example',
      trustedEdge: 'cloudflare',
      blockedCountries: ['KP'],
      akash: { mode: 'off' },
      x402: { mode: 'off' },
      ...over,
    } as any,
  });
const secretsAbsent = (re: RegExp) => (e: unknown) => {
  const m = (e as Error).message;
  assert.match(m, re);
  for (const key of [OLD_KEY, NEW_KEY, k('31')]) assert.ok(!m.includes(key.slice(2)), 'no key material in the message');
  return true;
};

test('http without a signer setting refuses to start', () => {
  assert.throws(() => live({ executorSigner: '' }), secretsAbsent(/BULL_MODE=http requires EXECUTOR_SIGNER/));
  assert.throws(() => live({ executorSigner: 'env' }), secretsAbsent(/EXECUTOR_SIGNER=env keeps the key in process memory and is refused with BULL_MODE=http/));
  assert.throws(() => live({ bullMode: 'fake', verifierKeys: [], x402: { mode: 'http', facilitatorKey: k('31') } }), secretsAbsent(/X402_MODE=http requires X402_FACILITATOR_SIGNER/));
  assert.ok(live(), 'a Turnkey signer boots without touching the network');
});

test('vault signer settings: turnkey:<org>:<account> and aws-kms:<key>:<address> parse and boot; env is refused live', () => {
  const a = addr(k('71'));
  assert.deepEqual(parseSignerSpec('EXECUTOR_SIGNER', `turnkey:org-123:${a}`), { kind: 'turnkey', ref: 'org-123', address: a });
  assert.deepEqual(parseSignerSpec('EXECUTOR_SIGNER', `turnkey:org-123@${a}`), { kind: 'turnkey', ref: 'org-123', address: a }, '@ still accepted');
  assert.deepEqual(parseSignerSpec('EXECUTOR_SIGNER', `aws-kms:arn:aws:kms:us-east-1:1:key/abc:${a}`), { kind: 'aws-kms', ref: 'arn:aws:kms:us-east-1:1:key/abc', address: a });
  assert.throws(() => parseSignerSpec('EXECUTOR_SIGNER', 'vault:x'), /EXECUTOR_SIGNER must be turnkey/);
  assert.throws(() => loadConfig({ EXECUTOR_SIGNER: 'turnkey:org' } as any), /EXECUTOR_SIGNER must be/);
  assert.ok(live({ executorSigner: turnkey(a) }).market.d.executor.address === a);
  assert.throws(() => live({ executorSigner: `aws-kms:key-1:${a}` }), /AWS_REGION/);
  assert.ok(live({ executorSigner: `aws-kms:key-1:${a}`, awsRegion: 'us-east-1', awsAccessKeyId: 'AKIDEXAMPLE', awsSecretAccessKey: 'test-secret' }));
  assert.throws(() => live({ turnkeyApiPublicKey: '' }), /TURNKEY_API_PUBLIC_KEY/);
  assert.throws(() => loadConfig({ ALLOW_ENV_SIGNER: 'true' } as any), /ALLOW_ENV_SIGNER is for CHAIN_NETWORK=robinhood-testnet only/);
});

test('uniqueness checks use signer addresses, the previous executor included', () => {
  assert.throws(() => live({ treasuryAddress: addr(NEW_KEY) }), /executor and treasury are the same address/);
  assert.throws(() => live({ executorSignerPrev: turnkey(addr(OLD_KEY)), treasuryAddress: addr(OLD_KEY) }), /previous executor and treasury are the same address/);
  assert.throws(() => live({ executorSignerPrev: turnkey(addr(NEW_KEY)) }), /executor and previous executor are the same address/);
  assert.throws(() => live({ executorSignerPrev: 'env', executorPrevPrivateKey: OLD_KEY }), /EXECUTOR_SIGNER_PREV=env keeps the key in process memory/);
  assert.ok(live({ executorSignerPrev: turnkey(addr(OLD_KEY)) }));
});

test('the env signer never exposes its key through JSON or inspection', () => {
  const s = new EnvHexSigner(NEW_KEY);
  for (const out of [JSON.stringify(s), inspect(s), String(Object.keys(s)), JSON.stringify(Object.entries(s))]) {
    assert.ok(!out.includes(NEW_KEY.slice(2)), out);
  }
  assert.throws(() => new EnvHexSigner('0x1234'), (e: Error) => !e.message.includes('1234') && /invalid private key/.test(e.message));
});

test('rotation: streams naming the old executor as arbiter are still paused (by the old key)', async () => {
  const OLD = addr(OLD_KEY);
  const w = await world({ executorAddress: OLD }); // jobs launched before the rotation name OLD as arbiter
  try {
    const prov = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    const bull = {
      ...w.bull,
      getStream: async (id: string) => {
        const s = await w.bull.getStream(id);
        return { ...s, pauseTransaction: s.pauseTransaction && { ...s.pauseTransaction, data: streamCalldata(LOCKED.bull.pauseSelector, id) } };
      },
    } as any;
    const oldSigner = new MockSigner(OLD_KEY);
    const newSigner = new MockSigner(NEW_KEY);
    let ex!: ChainExecutor;
    const rpc = new FakeRpc(
      () => w.clock.now(),
      () => 0,
      (s) => {
        const p = ex.ledger(s.from).get(s.nonce)?.purpose ?? '';
        if (p.startsWith('pause:')) w.bull.pause(p.slice(6), s.from);
      },
    );
    ex = new ChainExecutor({ current: newSigner, previous: oldSigner }, bull, w.app.market.d.store, { rpc, clock: w.clock });
    w.app.market.bindExecutor(ex);
    assert.equal(ex.address, newSigner.address, 'new streams get the new arbiter');
    const alerts: unknown[] = [];
    w.app.market.d.onAlert = (a) => alerts.push(a);
    await prov.client.providers.heartbeat([{ node_id: prov.nodeId, available: false }]);
    assert.ok(oldSigner.calls.length >= 1, 'the old key signed the pauses');
    assert.equal(newSigner.calls.length, 0, 'the new key cannot pause a stream it is not arbiter of, and was not asked to');
    assert.ok(rpc.sent.every((s) => s.from.toLowerCase() === OLD.toLowerCase()));
    w.clock.advance(1);
    await ex.confirmer.poll();
    const ids = w.app.market.getJobDoc(job.id).streams.filter((s) => s.streamId).map((s) => s.streamId!);
    const states = await Promise.all(ids.map((id) => w.bull.getStream(id)));
    assert.ok(states.every((s) => s.paused || s.status !== 'active'), 'old-arbiter streams are paused');
    assert.equal(alerts.length, 0);
  } finally {
    await w.close();
  }
});

test('without the previous signer, pausing an old-arbiter stream is refused (the market raises Sev-0)', async () => {
  const OLD = addr(OLD_KEY);
  const ex = new ChainExecutor({ current: new MockSigner(NEW_KEY) }, stubBull(OLD), memoryStore(), { rpc: new FakeRpc(Date.now, () => 0) });
  await assert.rejects(ex.pause('1'), /executor is not the arbiter/);
});

test('preflight "executor signer can sign": PASS when the signature recovers to the executor, FAIL with the signer error text', async () => {
  const chain = { chainId: LOCKED.chainId, nonce: 7, fees: { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n } };
  const good = new MockSigner(NEW_KEY);
  assert.deepEqual(await signerCanSign(good, chain), { ok: true });
  const req = good.calls[0]!;
  assert.equal(req.to.toLowerCase(), good.address.toLowerCase(), 'a self-transfer');
  assert.equal(req.value, 0n);
  assert.equal(req.data, '0x');
  assert.equal(req.nonce, 7);
  assert.equal(req.chainId, LOCKED.chainId);
  assert.equal(req.gas, 21_000n);
  // the vault refuses: FAIL with its own words
  const refusing: RemoteSigner = { kind: 'mock', address: good.address, signTransaction: async () => Promise.reject(new Error('turnkey sign_transaction 403: policy denied for this wallet account')) };
  assert.deepEqual(await signerCanSign(refusing, chain), { ok: false, error: 'turnkey sign_transaction 403: policy denied for this wallet account' });
  // a signer that signs with another key than the declared address
  const other = new EnvHexSigner(OLD_KEY);
  const wrongKey: RemoteSigner = { kind: 'mock', address: good.address, signTransaction: (tx) => other.signTransaction(tx) };
  const r = await signerCanSign(wrongKey, chain);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, new RegExp(`recovers to ${other.address}`, 'i'));
});
