// API and worker run as separate processes in live mode: `npm start` serves HTTP and never ticks,
// `npm run start:worker` ticks and never listens, and of several worker replicas only the holder of
// the leader lease ticks; a standby takes over when the leader stops or dies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createApp, type App } from '../src/app.ts';
import { apiRunsWorker, startRuntime } from '../src/main.ts';
import { LeaderLease, startLeaderWorker } from '../src/worker.ts';
import { memoryStore, type Store } from '../src/lib/store.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = () => {};

function counted(store: Store): { app: App; ticks: () => number } {
  const app = createApp({ store, cfg: { bullMode: 'fake' } as any });
  let n = 0;
  app.tick = async () => {
    n++;
  };
  return { app, ticks: () => n };
}

test('of two worker replicas only the lease holder ticks; the standby takes over when it stops', async () => {
  const store = memoryStore();
  const a = counted(store);
  const b = counted(store);
  const wa = startLeaderWorker(a.app, { tickMs: 10, log: quiet, holder: 'worker-a' });
  await sleep(40);
  const wb = startLeaderWorker(b.app, { tickMs: 10, log: quiet, holder: 'worker-b' });
  try {
    await sleep(120);
    assert.ok(a.ticks() > 0, 'the leader ticks');
    assert.equal(b.ticks(), 0, 'the standby never ticks while the leader holds the lease');
    assert.equal(wa.isLeader(), true);
    assert.equal(wb.isLeader(), false);
    await wa.stop(1000); // leader shuts down and gives the lease up
    const before = b.ticks();
    await sleep(120);
    assert.ok(b.ticks() > before, 'the standby took over');
    assert.equal(wb.isLeader(), true);
  } finally {
    await wa.stop(1000);
    await wb.stop(1000);
    store.close();
  }
});

test('a pass longer than the lease TTL keeps the lease: the standby never ticks alongside it', async () => {
  const store = memoryStore();
  const a = counted(store);
  const b = counted(store);
  let running = 0;
  let overlap = false;
  const slow = async () => {
    running++;
    if (running > 1) overlap = true;
    await sleep(500); // longer than the 150 ms TTL below
    running--;
  };
  a.app.tick = slow;
  b.app.tick = slow;
  const wa = startLeaderWorker(a.app, { tickMs: 10, log: quiet, holder: 'worker-a', ttlMs: 150 });
  await sleep(30);
  const wb = startLeaderWorker(b.app, { tickMs: 10, log: quiet, holder: 'worker-b', ttlMs: 150 });
  try {
    await sleep(900);
    assert.equal(wa.isLeader(), true, 'the leader renewed during its long passes');
    assert.equal(wb.isLeader(), false);
    assert.equal(overlap, false, 'never two passes at once');
  } finally {
    await wa.stop(1000);
    await wb.stop(1000);
    store.close();
  }
});

test('a leader that dies without releasing loses the lease after its TTL', () => {
  const store = memoryStore();
  try {
    let now = 1_000;
    const a = new LeaderLease(store, 'worker-a', () => now, 30_000);
    const b = new LeaderLease(store, 'worker-b', () => now, 30_000);
    assert.equal(a.tryAcquire(), true);
    assert.equal(b.tryAcquire(), false);
    now += 20_000;
    assert.equal(a.tryAcquire(), true, 'renewal');
    now += 29_000;
    assert.equal(b.tryAcquire(), false, 'still inside the renewed TTL');
    now += 2_000; // the leader process was killed: no renewal
    assert.equal(b.tryAcquire(), true, 'standby takes over');
    assert.equal(a.tryAcquire(), false, 'the old leader cannot come back while the new one renews');
  } finally {
    store.close();
  }
});

test('the API process of a live deployment does not tick, but confirms the pauses it sends', async () => {
  const store = memoryStore();
  const { app, ticks } = counted(store);
  let confirming = false;
  app.confirmer = { start: () => (confirming = true), stop: () => (confirming = false) } as any;
  const rt = await startRuntime(app, { port: 0, tickMs: 10, log: quiet, worker: false });
  try {
    await sleep(80);
    assert.equal(ticks(), 0, 'no worker pass in the API process');
    assert.equal(confirming, true, 'its own pauses are still watched (15 s deadline, gas bump, Sev-0)');
    assert.equal((await fetch(`http://127.0.0.1:${rt.port}/v1/health`)).status, 200);
  } finally {
    await rt.shutdown('test');
    store.close();
  }
  assert.equal(confirming, false, 'stopped on shutdown');
});

test('live mode splits API and worker; fake mode keeps them in one process (in-memory chain)', () => {
  assert.equal(apiRunsWorker({ bullMode: 'http' } as any), false);
  assert.equal(apiRunsWorker({ bullMode: 'fake' } as any), true);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.start, 'node src/main.ts');
  assert.equal(pkg.scripts['start:worker'], 'node src/worker-main.ts');
});

test('the worker entry has no HTTP listener and refuses fake mode', () => {
  const src = readFileSync(join(root, 'src/worker-main.ts'), 'utf8');
  assert.doesNotMatch(src, /node:http|createServer|buildApi|startRuntime|\.listen\(/, 'no listener of any kind');
  const r = spawnSync(process.execPath, ['src/worker-main.ts'], { cwd: root, encoding: 'utf8', env: { ...process.env, BULL_MODE: 'fake', DATABASE_URL: '' }, timeout: 30_000 });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /BULL_MODE=http/);
});
