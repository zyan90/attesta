// Pauses must land within 15 s and never block the worker on a receipt: broadcast-and-return,
// a confirmer that re-sends a stuck pause at the same nonce, Sev-0 + alert when nothing is mined,
// persisted nonces, and safe-send kept on every copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, parseTransaction, type Hex } from 'viem';
import { world, launch, type World } from './helpers.ts';
import { LOCKED } from '../src/config.ts';
import { ChainExecutor, type ExecRpc } from '../src/settlement/executor.ts';
import { NonceLedger } from '../src/settlement/nonces.ts';
import { bumped } from '../src/settlement/confirmer.ts';
import { Store } from '../src/lib/store.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import type { Alert } from '../src/engine/market.ts';

const EXEC_KEY = `0x${'5a'.repeat(32)}`;
const EXEC = signerFromKey(EXEC_KEY).address;

interface Sent {
  hash: string;
  nonce: number;
  maxFee: bigint;
  at: number;
  to: string;
  value: bigint;
}

/** A chain whose miner we control: `mineAfterMs(tx, copyIndex)` = ms after broadcast, or null = never. */
class FakeRpc implements ExecRpc {
  chainId = LOCKED.chainId;
  sent: Sent[] = [];
  mined = new Set<number>(); // nonces
  now: () => number;
  mineAfterMs: (s: Sent, copy: number) => number | null;
  onMined: (s: Sent) => void;
  constructor(now: () => number, mineAfterMs: (s: Sent, copy: number) => number | null, onMined: (s: Sent) => void = () => {}) {
    this.now = now;
    this.mineAfterMs = mineAfterMs;
    this.onMined = onMined;
  }
  async pendingNonce() {
    return this.sent.reduce((m, s) => Math.max(m, s.nonce + 1), 0);
  }
  async minedNonce() {
    return this.mined.size ? Math.max(...this.mined) + 1 : 0;
  }
  async fees() {
    return { maxFeePerGas: 100n, maxPriorityFeePerGas: 10n };
  }
  async estimateGas() {
    return 100_000n;
  }
  async sendRaw(raw: string) {
    const t = parseTransaction(raw as Hex);
    const s: Sent = { hash: keccak256(raw as Hex), nonce: t.nonce!, maxFee: t.maxFeePerGas!, at: this.now(), to: t.to!, value: t.value ?? 0n };
    if (!this.sent.some((x) => x.hash === s.hash)) this.sent.push(s);
    return s.hash;
  }
  async receipt(hash: string) {
    const s = this.sent.find((x) => x.hash === hash);
    if (!s) return null;
    const copies = this.sent.filter((x) => x.nonce === s.nonce);
    if (this.mined.has(s.nonce)) return (s as any).won ? { status: 'success' as const } : null;
    const after = this.mineAfterMs(s, copies.indexOf(s));
    if (after === null || this.now() - s.at < after) return null;
    this.mined.add(s.nonce);
    (s as any).won = true;
    this.onMined(s);
    return { status: 'success' as const };
  }
}

/** A launched, streaming job on a world whose executor is a real ChainExecutor over FakeRpc. */
async function streamingJob(mineAfterMs: (s: Sent, copy: number) => number | null) {
  const w = await world({ executorAddress: EXEC });
  const prov = await w.addProvider();
  const { job } = await launch(w);
  await w.fund(job.id, job);
  await prov.attestJob(job.id);
  // Bull's real pause calldata is the stream contract's pause(); the fake carries a label, so hand the executor valid hex
  const bull = {
    ...w.bull,
    getStream: async (id: string) => {
      const s = await w.bull.getStream(id);
      return { ...s, pauseTransaction: s.pauseTransaction && { ...s.pauseTransaction, data: '0x8456cb59' } };
    },
  } as any;
  let exec!: ChainExecutor;
  const rpc = new FakeRpc(
    () => w.clock.now(),
    mineAfterMs,
    (s) => {
      const purpose = exec.ledger.get(s.nonce)?.purpose ?? '';
      if (purpose.startsWith('pause:')) w.bull.pause(purpose.slice(6), EXEC);
    },
  );
  exec = new ChainExecutor({ ...w.app.cfg, executorPrivateKey: EXEC_KEY }, bull, w.app.market.d.store, { rpc, clock: w.clock });
  w.app.market.bindExecutor(exec);
  const alerts: Alert[] = [];
  w.app.market.d.onAlert = (a) => alerts.push(a);
  const streamIds = (j: any) => j.streams.filter((s: any) => s.streamId).map((s: any) => s.streamId as string);
  const live = streamIds(w.app.market.getJobDoc(job.id));
  return { w, prov, job, exec, rpc, alerts, live };
}

/** Advance the clock one second at a time, running the confirmer, until `done` or `maxS`. */
async function runConfirmer(w: World, exec: ChainExecutor, maxS: number, done: () => Promise<boolean>) {
  for (let s = 1; s <= maxS; s++) {
    w.clock.advance(1);
    await exec.confirmer.poll();
    if (await done()) return s;
  }
  return null;
}

const allPaused = (w: World, ids: string[]) => async () => (await Promise.all(ids.map((id) => w.bull.getStream(id)))).every((s) => s.paused || s.status !== 'active');

test('a pause mined at 12 s: the failure handler returns its hash in under 2 s, the job is paused before 15 s', async () => {
  const { w, prov, exec, rpc, alerts, live } = await streamingJob(() => 12_000);
  try {
    const t0 = Date.now();
    await prov.client.providers.heartbeat([{ node_id: prov.nodeId, available: false }]); // failure: pause right here
    assert.ok(Date.now() - t0 < 2000, 'the request did not wait for a receipt');
    assert.ok(rpc.sent.length >= 1, 'pauses broadcast');
    assert.equal(rpc.mined.size, 0, 'nothing mined yet when the handler returned');
    const audit = w.app.market.d.store.db.prepare(`SELECT payload FROM audit WHERE action = 'stream.pause'`).all() as { payload: string }[];
    assert.ok(audit.some((r) => /^0x[0-9a-f]{64}$/.test(JSON.parse(r.payload).tx)), 'the pause tx hash is recorded at once');
    const at = await runConfirmer(w, exec, 20, allPaused(w, live));
    assert.ok(at !== null && at >= 12 && at < 15, `paused at ${at}s`);
    assert.equal(alerts.length, 0);
    assert.ok((w.app.market.d.store.db.prepare(`SELECT count(*) n FROM audit WHERE action = 'stream.pause_confirmed'`).get() as { n: number }).n >= 1);
  } finally {
    await w.close();
  }
});

test('a stuck pause is replaced at the same nonce with higher fees before 15 s', async () => {
  // the first copy never mines; the replacement mines as soon as it is seen
  const { w, prov, exec, rpc, alerts, live } = await streamingJob((_s, copy) => (copy === 0 ? null : 0));
  try {
    await prov.client.providers.heartbeat([{ node_id: prov.nodeId, available: false }]);
    const at = await runConfirmer(w, exec, 20, allPaused(w, live));
    assert.ok(at !== null && at < 15, `paused at ${at}s`);
    const byNonce = new Map<number, Sent[]>();
    for (const s of rpc.sent) byNonce.set(s.nonce, [...(byNonce.get(s.nonce) ?? []), s]);
    const replaced = [...byNonce.values()].filter((c) => c.length > 1);
    assert.ok(replaced.length >= 1, 'a second copy was sent at the same nonce');
    for (const c of replaced) {
      assert.ok(c[1]!.maxFee > c[0]!.maxFee, 'with higher fees');
      assert.ok(c[1]!.at - c[0]!.at >= 8000 && c[1]!.at - c[0]!.at < 15_000, 'after ~8 s, before the deadline');
      assert.equal(c[1]!.to.toLowerCase(), LOCKED.bull.stream.toLowerCase(), 'still the pinned Streams contract');
      assert.equal(c[1]!.value, 0n, 'still no ETH');
    }
    assert.equal(alerts.length, 0);
  } finally {
    await w.close();
  }
});

test('neither copy mined by 15 s: Sev-0 audit row and an onAlert call; the stream is not counted as paused', async () => {
  const { w, prov, job, exec, alerts } = await streamingJob(() => null);
  try {
    await prov.client.providers.heartbeat([{ node_id: prov.nodeId, available: false }]);
    await runConfirmer(w, exec, 14, async () => false);
    assert.equal(alerts.length, 0, 'no alert before the deadline');
    await runConfirmer(w, exec, 1, async () => false);
    assert.ok(alerts.length >= 1, 'alerted at 15 s');
    assert.equal(alerts[0]!.severity, 'sev0');
    assert.equal(alerts[0]!.kind, 'pause_failed');
    assert.match(alerts[0]!.message, /not mined within 15 s/);
    assert.match(alerts[0]!.at_utc, /Z$/);
    const rows = w.app.market.d.store.db.prepare(`SELECT action FROM audit WHERE action IN ('stream.pause_failed', 'alert.sev0')`).all() as { action: string }[];
    assert.ok(rows.some((r) => r.action === 'stream.pause_failed') && rows.some((r) => r.action === 'alert.sev0'));
    const doc = w.app.market.getJobDoc(job.id);
    const failed = doc.streams.find((s) => s.streamId === alerts[0]!.stream_id)!;
    assert.equal(failed.status, 'active', 'not known to be paused');
  } finally {
    await w.close();
  }
});

test('the worker tick is not blocked by an unmined pause', async () => {
  const { w, prov } = await streamingJob(() => null);
  try {
    await prov.client.providers.heartbeat([{ node_id: prov.nodeId, available: false }]);
    const t0 = Date.now();
    await w.tick();
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    await w.close();
  }
});

test('nonces are persisted: a restart never reuses one, even if the chain lags', async () => {
  const store = new Store(':memory:');
  let chainPending = 0;
  const a = new NonceLedger(store, EXEC);
  assert.equal(await a.reserve('pause:1', async () => chainPending), 0);
  assert.equal(await a.reserve('pause:2', async () => chainPending), 1);
  const [x, y] = await Promise.all([a.reserve('pause:3', async () => chainPending), a.reserve('pause:4', async () => chainPending)]);
  assert.notEqual(x, y, 'concurrent reservations get different nonces');
  const restarted = new NonceLedger(store, EXEC); // same database after a crash
  assert.equal(await restarted.reserve('pause:5', async () => chainPending), 4);
  chainPending = 9; // someone else used the wallet: follow the chain upwards
  assert.equal(await restarted.reserve('pause:6', async () => chainPending), 9);
});

test('recovery re-broadcasts recorded transactions and fills reserved-but-unsigned nonces', async () => {
  const { w, prov, exec, rpc } = await streamingJob(() => null);
  try {
    await prov.client.providers.heartbeat([{ node_id: prov.nodeId, available: false }]); // leaves signed, unmined pauses
    const unmined = exec.ledger.open().filter((e) => e.raws.length);
    assert.ok(unmined.length >= 1);
    // simulate a crash right after reserving a nonce (nothing signed or sent)
    const n = await exec.ledger.reserve('pause:999', () => rpc.pendingNonce());
    const before = rpc.sent.length;
    const resent: string[] = [];
    const send = rpc.sendRaw.bind(rpc);
    rpc.sendRaw = async (raw: string) => (resent.push(keccak256(raw as Hex)), send(raw));
    await exec.recover();
    for (const e of unmined) assert.ok(resent.includes(e.raws.at(-1)!.hash), `nonce ${e.nonce}: the recorded raw tx was re-sent unchanged`);
    const fill = rpc.sent.slice(before).find((s) => s.nonce === n)!;
    assert.ok(fill, 'the gap nonce was used');
    assert.equal(fill.to.toLowerCase(), EXEC.toLowerCase(), 'a self-transfer');
    assert.equal(fill.value, 0n, 'moving nothing');
    assert.equal(exec.ledger.get(n)!.state, 'replaced_gap');
  } finally {
    await w.close();
  }
});

test('safe-send is kept: wrong target, ETH value or a foreign arbiter is refused', async () => {
  const store = new Store(':memory:');
  const rpc = new FakeRpc(Date.now, () => 0);
  const base = { id: '1', arbiter: EXEC, pauseTransaction: { to: LOCKED.bull.stream, data: '0x8456cb59', value: '0' } };
  const mk = (s: any) => new ChainExecutor({ executorPrivateKey: EXEC_KEY, rpcUrl: 'http://unused' } as any, { getStream: async () => s } as any, store, { rpc });
  await assert.rejects(mk({ ...base, pauseTransaction: { ...base.pauseTransaction, to: '0x000000000000000000000000000000000000dEaD' } }).pause('1'), /not the pinned Streams contract/);
  await assert.rejects(mk({ ...base, pauseTransaction: { ...base.pauseTransaction, value: '1' } }).pause('1'), /carries ETH/);
  await assert.rejects(mk({ ...base, arbiter: '0x000000000000000000000000000000000000dEaD' }).pause('1'), /not the arbiter/);
  assert.equal(rpc.sent.length, 0, 'nothing was signed or sent');
  assert.match(await mk(base).pause('1'), /^0x[0-9a-f]{64}$/);
});

test('fee bump: at least +50% and never below the market', () => {
  const b = bumped({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }, { maxFeePerGas: 120n, maxPriorityFeePerGas: 30n });
  assert.equal(b.maxPriorityFeePerGas, 30n);
  assert.equal(b.maxFeePerGas, 151n);
});
