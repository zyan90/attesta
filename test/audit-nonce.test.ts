// Executor nonces are shared by every process that signs for the executor wallet (the API pauses on a
// heartbeat or meter failure, the worker pauses on its tick). Two processes must never reserve the same
// nonce, and recovery in one process must never fill a nonce another process has just reserved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NonceLedger } from '../src/settlement/nonces.ts';
import { ChainExecutor } from '../src/settlement/executor.ts';
import { EnvHexSigner } from '../src/settlement/signerPort.ts';
import { memoryStore } from '../src/lib/store.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { FakeRpc } from './fakeRpc.ts';
import { LOCKED } from '../src/config.ts';
import { streamCalldata } from '../src/settlement/bull.ts';
import type { RemoteSigner, TxRequest } from '../src/settlement/signerPort.ts';

const KEY = `0x${'6c'.repeat(32)}`;
const ADDR = signerFromKey(KEY).address;
const tick = () => new Promise((r) => setTimeout(r, 5));

test('two processes on one database never reserve the same executor nonce', async () => {
  const store = memoryStore();
  try {
    // two ledgers = two processes (API and worker); the chain's pending count answers after a delay
    const api = new NonceLedger(store, ADDR);
    const worker = new NonceLedger(store, ADDR);
    const pending = async () => (await tick(), 0);
    const got = await Promise.all([api.reserve('pause:a', pending), worker.reserve('pause:b', pending), api.reserve('pause:c', pending), worker.reserve('pause:d', pending)]);
    assert.equal(new Set(got).size, got.length, `distinct nonces, got ${got.join(',')}`);
    assert.deepEqual([...got].sort((a, b) => a - b), [0, 1, 2, 3]);
    // each reservation recorded its own purpose (none overwritten by another process)
    assert.deepEqual(got.map((n) => api.get(n)!.purpose).sort(), ['pause:a', 'pause:b', 'pause:c', 'pause:d']);
  } finally {
    store.close();
  }
});

test('recovery leaves a fresh reservation of another process alone and fills only stale gaps', async () => {
  const store = memoryStore();
  try {
    let now = 1_000_000;
    const rpc = new FakeRpc(() => now, () => null);
    const exec = new ChainExecutor({ current: new EnvHexSigner(KEY) }, { getStream: async () => ({}) } as any, store, { rpc, clock: { now: () => now } as any });
    // another process reserved nonce 0 a moment ago and is about to sign its pause
    const other = new NonceLedger(store, ADDR, () => now);
    const n = await other.reserve('pause:live', () => rpc.pendingNonce(ADDR));
    await exec.recover(() => {}, { staleMs: 60_000 });
    assert.equal(rpc.sent.length, 0, 'nothing was sent at a nonce another process is using');
    assert.equal(exec.ledger().get(n)!.state, 'reserved');
    // the other process died: after the stale window the gap is filled so later pauses are not stuck
    now += 61_000;
    await exec.recover(() => {}, { staleMs: 60_000 });
    assert.equal(rpc.sent.length, 1);
    assert.equal(rpc.sent[0]!.nonce, n);
    assert.equal(rpc.sent[0]!.to.toLowerCase(), ADDR.toLowerCase());
    assert.equal(rpc.sent[0]!.value, 0n);
    assert.equal(exec.ledger().get(n)!.state, 'replaced_gap');
  } finally {
    store.close();
  }
});

/** A stream the executor may pause, and a signer that fails on chosen calls. */
function failingSigner(failOn: (call: number) => Error | null, before?: () => Promise<void>) {
  const inner = new EnvHexSigner(KEY);
  let calls = 0;
  const signer: RemoteSigner = {
    kind: 'mock',
    address: inner.address,
    async signTransaction(tx: TxRequest) {
      calls++;
      await before?.();
      const err = failOn(calls);
      if (err) throw err;
      return inner.signTransaction(tx);
    },
  };
  return signer;
}
const STREAM = { id: '1', arbiter: ADDR, pauseTransaction: { to: LOCKED.bull.stream, data: streamCalldata(LOCKED.bull.pauseSelector, '1'), value: '0' } };

test('a signer that throws on its first call leaves no nonce hole: the next pause uses nonce 0', async () => {
  const store = memoryStore();
  try {
    const rpc = new FakeRpc(Date.now, () => null);
    const signer = failingSigner((n) => (n === 1 ? new Error('turnkey: 503 service unavailable') : null));
    const exec = new ChainExecutor({ current: signer }, { getStream: async () => STREAM } as any, store, { rpc });
    await assert.rejects(exec.pause('1'), /turnkey: 503/);
    assert.equal(exec.ledger().get(0), undefined, 'nonce 0 was given back');
    assert.deepEqual(exec.ledger().open(), [], 'nothing left for recover() to fill');
    await exec.pause('1');
    assert.equal(rpc.sent.length, 1);
    assert.equal(rpc.sent[0]!.nonce, 0, 'the next pause used nonce 0');
  } finally {
    store.close();
  }
});

test('a failed signature is not given back once a later nonce was reserved: recover() fills it as before', async () => {
  const store = memoryStore();
  try {
    let now = 1_000_000;
    const rpc = new FakeRpc(() => now, () => null);
    const other = new NonceLedger(store, ADDR, () => now); // another process signing for the executor
    let otherNonce = -1;
    const signer = failingSigner(
      (n) => (n === 1 ? new Error('kms: throttled') : null),
      async () => {
        if (otherNonce < 0) otherNonce = await other.reserve('pause:other', () => rpc.pendingNonce(ADDR));
      },
    );
    const exec = new ChainExecutor({ current: signer }, { getStream: async () => STREAM } as any, store, { rpc, clock: { now: () => now } as any });
    await assert.rejects(exec.pause('1'), /kms: throttled/);
    assert.equal(otherNonce, 1);
    assert.equal(exec.ledger().get(0)!.state, 'reserved', 'nonce 0 is kept: nonce 1 is already taken');
    now += 61_000;
    await exec.recover(() => {}, { staleMs: 60_000 });
    const fill = rpc.sent.find((s) => s.nonce === 0)!;
    assert.ok(fill, 'recover() filled nonce 0');
    assert.equal(fill.to.toLowerCase(), ADDR.toLowerCase());
    assert.equal(exec.ledger().get(0)!.state, 'replaced_gap');
  } finally {
    store.close();
  }
});
