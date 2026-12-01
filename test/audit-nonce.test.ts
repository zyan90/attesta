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
