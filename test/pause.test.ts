// Pauses must land within 15 s and never block the worker on a receipt: broadcast-and-return,
// a confirmer that re-sends a stuck pause at the same nonce, Sev-0 + alert when nothing is mined,
// persisted nonces, and safe-send kept on every copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, type Hex } from 'viem';
import { FakeRpc, type Sent } from './fakeRpc.ts';
import { world, launch, type World } from './helpers.ts';
import { LOCKED } from '../src/config.ts';
import { streamCalldata } from '../src/settlement/bull.ts';
import { ChainExecutor } from '../src/settlement/executor.ts';
import { NonceLedger } from '../src/settlement/nonces.ts';
import { bumped } from '../src/settlement/confirmer.ts';
import { EnvHexSigner } from '../src/settlement/signerPort.ts';
import { memoryStore } from '../src/lib/store.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import type { Alert } from '../src/engine/market.ts';

const EXEC_KEY = `0x${'5a'.repeat(32)}`;
const EXEC = signerFromKey(EXEC_KEY).address;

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
      return { ...s, pauseTransaction: s.pauseTransaction && { ...s.pauseTransaction, data: streamCalldata(LOCKED.bull.pauseSelector, id) } };
    },
  } as any;
  let exec!: ChainExecutor;
  const rpc = new FakeRpc(
    () => w.clock.now(),
    mineAfterMs,
    (s) => {
      const purpose = exec.ledger(s.from).get(s.nonce)?.purpose ?? '';
      if (purpose.startsWith('pause:')) w.bull.pause(purpose.slice(6), EXEC);
    },
  );
  exec = new ChainExecutor({ current: new EnvHexSigner(EXEC_KEY) }, bull, w.app.market.d.store, { rpc, clock: w.clock });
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
    const audit = w.app.market.d.store.auditLog({ action: 'stream.pause' });
    assert.ok(audit.some((r) => /^0x[0-9a-f]{64}$/.test((r.payload as { tx: string }).tx)), 'the pause tx hash is recorded at once');
    const at = await runConfirmer(w, exec, 20, allPaused(w, live));
    assert.ok(at !== null && at >= 12 && at < 15, `paused at ${at}s`);
    assert.equal(alerts.length, 0);
    assert.ok(w.app.market.d.store.auditLog({ action: 'stream.pause_confirmed' }).length >= 1);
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
    const rows = w.app.market.d.store.auditLog({ action: ['stream.pause_failed', 'alert.sev0'] });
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
  const store = memoryStore();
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
    const unmined = exec.ledger().open().filter((e) => e.raws.length);
    assert.ok(unmined.length >= 1);
    // simulate a crash right after reserving a nonce (nothing signed or sent)
    const n = await exec.ledger().reserve('pause:999', () => rpc.pendingNonce(EXEC));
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
    assert.equal(exec.ledger().get(n)!.state, 'replaced_gap');
  } finally {
    await w.close();
  }
});

test('safe-send is kept: wrong target, ETH value or a foreign arbiter is refused', async () => {
  const store = memoryStore();
  const rpc = new FakeRpc(Date.now, () => 0);
  const base = { id: '1', arbiter: EXEC, pauseTransaction: { to: LOCKED.bull.stream, data: streamCalldata(LOCKED.bull.pauseSelector, '1'), value: '0' } };
  const mk = (s: any) => new ChainExecutor({ current: new EnvHexSigner(EXEC_KEY) }, { getStream: async () => s } as any, store, { rpc });
  await assert.rejects(mk({ ...base, pauseTransaction: { ...base.pauseTransaction, to: '0x000000000000000000000000000000000000dEaD' } }).pause('1'), /not the pinned Streams contract/);
  await assert.rejects(mk({ ...base, pauseTransaction: { ...base.pauseTransaction, value: '1' } }).pause('1'), /carries ETH/);
  await assert.rejects(mk({ ...base, arbiter: '0x000000000000000000000000000000000000dEaD' }).pause('1'), /not the arbiter/);
  // only pause(<this id>): another function (e.g. resume, withdraw, cancel) or another stream id is refused
  await assert.rejects(mk({ ...base, pauseTransaction: { ...base.pauseTransaction, data: streamCalldata(LOCKED.bull.resumeSelector, '1') } }).pause('1'), /calldata is not pause\(1\)/);
  await assert.rejects(mk({ ...base, pauseTransaction: { ...base.pauseTransaction, data: streamCalldata('0x2e1a7d4d', '1') } }).pause('1'), /calldata is not pause\(1\)/);
  await assert.rejects(mk({ ...base, pauseTransaction: { ...base.pauseTransaction, data: streamCalldata(LOCKED.bull.pauseSelector, '2') } }).pause('1'), /calldata is not pause\(1\)/);
  await assert.rejects(mk({ ...base, pauseTransaction: { ...base.pauseTransaction, data: streamCalldata(LOCKED.bull.pauseSelector, '1') + '00' } }).pause('1'), /calldata is not pause\(1\)/);
  assert.equal(rpc.sent.length, 0, 'nothing was signed or sent');
  assert.match(await mk(base).pause('1'), /^0x[0-9a-f]{64}$/);
});

test('fee bump: at least +50% and never below the market', () => {
  const b = bumped({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }, { maxFeePerGas: 120n, maxPriorityFeePerGas: 30n });
  assert.equal(b.maxPriorityFeePerGas, 30n);
  assert.equal(b.maxFeePerGas, 151n);
});

// ---- live test fixes: a pause that did nothing is a failure, and aggregated jobs keep retrying it

/** An Akash (aggregated) job launched as the buyer, not yet funded. */
async function akashJob() {
  const w = await world({ akash: { mode: 'fake' } });
  const alerts: Alert[] = [];
  w.app.market.d.onAlert = (a) => alerts.push(a);
  await w.tick();
  const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'aggregated', hours: 6 });
  const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
  const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, workload: { image: 'pytorch/pytorch:latest' } });
  return { w, alerts, job };
}

test("executor.pause returning 'noop' is a failure: the stream is not marked paused and a Sev-0 alert carries the reason", async () => {
  const { w, alerts, job } = await akashJob();
  try {
    const exec = w.app.market.d.executor;
    exec.pause = async () => 'noop';
    const v: any = await w.fund(job.id, job);
    assert.equal(v.state, 'provisioning');
    const doc = w.app.market.getJobDoc(job.id);
    for (const s of doc.streams.filter((x) => x.streamId)) {
      assert.equal(s.status, 'active', `${s.key} is not recorded as paused`);
      assert.equal((await w.bull.getStream(s.streamId!)).paused, false, 'and Bull agrees: still vesting');
    }
    assert.equal(alerts.length, 2, 'one Sev-0 per stream');
    for (const a of alerts) {
      assert.equal(a.severity, 'sev0');
      assert.equal(a.kind, 'pause_broadcast_failed');
      assert.match(a.message, /no pause transaction.*'noop'/);
    }
    // retried every 15 s on the provisioning tick; the same alert is raised again only after a minute
    const failedRows = () => w.app.market.d.store.auditLog({ action: 'stream.pause_failed' }).length;
    const before = failedRows();
    w.clock.advance(16);
    await w.tick();
    assert.equal(failedRows(), before + 2, 'both streams were retried');
    assert.equal(alerts.length, 2, 'not the same alert twice within a minute');
    w.clock.advance(50);
    await w.tick();
    assert.equal(alerts.length, 4, 'raised again after a minute');
  } finally {
    await w.close();
  }
});

test('a stream that failed to pause is paused again on the next provisioning tick and ends paused', async () => {
  const { w, alerts, job } = await akashJob();
  try {
    const exec = w.app.market.d.executor;
    const realPause = exec.pause.bind(exec);
    exec.pause = async () => {
      throw new Error('RPC timeout: The operation was aborted due to timeout');
    };
    await w.fund(job.id, job);
    assert.ok(alerts.length >= 1 && alerts.every((a) => /RPC timeout/.test(a.message)), 'the alert carries the error text');
    exec.pause = realPause; // the RPC is back
    w.clock.advance(5);
    await w.tick();
    let doc = w.app.market.getJobDoc(job.id);
    assert.ok(doc.streams.filter((s) => s.streamId).every((s) => s.status === 'active'), 'not retried within 15 s');
    w.clock.advance(15);
    await w.tick();
    doc = w.app.market.getJobDoc(job.id);
    for (const s of doc.streams.filter((x) => x.streamId)) {
      assert.equal(s.status, 'paused', `${s.key} paused on retry`);
      assert.equal((await w.bull.getStream(s.streamId!)).paused, true);
    }
  } finally {
    await w.close();
  }
});

test('aggregated jobs: each stream is paused as soon as it is confirmed, before the next one is funded', async () => {
  const { w, job } = await akashJob();
  try {
    const actions = job.next_actions.filter((x: any) => x.kind === 'fund');
    assert.equal(actions.length, 2);
    const first = w.bull.sendStreamSteps(actions[0].steps);
    let v: any = await w.buyer.client.jobs.funded(job.id, actions[0].stream_key, first.streamId, first.txHashes);
    assert.equal(v.state, 'bond_ready', 'the other stream is not funded yet');
    assert.equal((await w.bull.getStream(first.streamId)).paused, true, `${actions[0].stream_key} paused right away`);
    assert.equal(v.streams.find((s: any) => s.key === actions[0].stream_key).status, 'paused');
    const second = w.bull.sendStreamSteps(actions[1].steps);
    v = await w.buyer.client.jobs.funded(job.id, actions[1].stream_key, second.streamId, second.txHashes);
    assert.equal(v.state, 'provisioning', 'both confirmed: provisioning starts');
    assert.equal((await w.bull.getStream(second.streamId)).paused, true, `${actions[1].stream_key} paused right away`);
  } finally {
    await w.close();
  }
});
