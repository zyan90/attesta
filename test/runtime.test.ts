// Railway runtime: bind 0.0.0.0:$PORT, unauthenticated health, graceful shutdown that refuses new
// connections but lets an in-flight worker pass finish (capped), and the SQLite data directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, type App } from '../src/app.ts';
import { ensureDbDir, startRuntime } from '../src/main.ts';
import { startLeaderWorker } from '../src/worker.ts';
import { ChainExecutor } from '../src/settlement/executor.ts';
import { memoryStore } from '../src/lib/store.ts';

const quietLog = () => {};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function testApp(): App {
  return createApp({ dbPath: ':memory:', cfg: { bullMode: 'fake' } as any });
}

test('listens on 0.0.0.0 and serves an unauthenticated health check with no secrets', async () => {
  const app = testApp();
  const rt = await startRuntime(app, { port: 0, tickMs: 60_000, log: quietLog });
  try {
    assert.equal(rt.host, '0.0.0.0');
    const r = await fetch(`http://127.0.0.1:${rt.port}/v1/health`);
    assert.equal(r.status, 200);
    const body: any = await r.json();
    assert.deepEqual(Object.keys(body).sort(), ['bullMode', 'chainId', 'edge', 'status', 'time_utc']);
    assert.equal(body.status, 'ok');
    assert.equal(body.bullMode, 'fake');
    assert.equal(body.chainId, 4663);
    assert.match(body.time_utc, /Z$/);
  } finally {
    await rt.shutdown('test');
  }
});

test('shutdown refuses new connections at once but lets the in-flight worker pass finish', async () => {
  const app = testApp();
  let finished = false;
  let started = false;
  app.tick = async () => {
    started = true;
    await sleep(400);
    finished = true;
  };
  const rt = await startRuntime(app, { port: 0, tickMs: 20, log: quietLog });
  while (!started) await sleep(5);
  assert.equal(rt.tickInFlight(), true);
  const done = rt.shutdown('SIGTERM');
  await sleep(30);
  // the listening socket is closed: new connections are refused while the pass is still running
  await assert.rejects(fetch(`http://127.0.0.1:${rt.port}/v1/health`, { signal: AbortSignal.timeout(2000) }));
  assert.equal(finished, false, 'still finishing the pass');
  await done;
  assert.equal(finished, true, 'shutdown waited for the in-flight pass');
  assert.equal(rt.server.listening, false);
});

test('shutdown does not wait forever on a stuck worker pass (cap)', async () => {
  const app = testApp();
  let started = false;
  app.tick = () => {
    started = true;
    return new Promise<void>(() => {}); // never resolves
  };
  const rt = await startRuntime(app, { port: 0, tickMs: 20, shutdownCapMs: 200, log: quietLog });
  while (!started) await sleep(5);
  const t0 = Date.now();
  await rt.shutdown('SIGTERM');
  const took = Date.now() - t0;
  assert.ok(took >= 190 && took < 2000, `took ${took} ms`);
});

test('no new worker pass starts once shutdown has begun', async () => {
  const app = testApp();
  let passes = 0;
  app.tick = async () => {
    passes++;
  };
  const rt = await startRuntime(app, { port: 0, tickMs: 10, log: quietLog });
  await sleep(60);
  await rt.shutdown('SIGTERM');
  const after = passes;
  await sleep(60);
  assert.equal(passes, after);
});

test('the SQLite directory is created when missing; an unwritable one fails with guidance', () => {
  const base = mkdtempSync(join(tmpdir(), 'attesta-db-'));
  try {
    const db = join(base, 'nested', 'data', 'attesta.db');
    ensureDbDir(db);
    assert.ok(existsSync(join(base, 'nested', 'data')));
    ensureDbDir(':memory:'); // no-op
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const ro = join(base, 'readonly');
      ensureDbDir(join(ro, 'x.db'));
      chmodSync(ro, 0o500);
      assert.throws(() => ensureDbDir(join(ro, 'x.db')), /not writable.*RAILWAY_RUN_UID=0/);
      chmodSync(ro, 0o700);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// A real SIGTERM to the real entrypoint. Windows cannot deliver SIGTERM to a child (it kills it),
// so this runs on Linux/macOS (CI) only.
test('SIGTERM to the server process closes it cleanly (exit 0)', { skip: process.platform === 'win32' }, async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'attesta-sig-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ['src/main.ts'], { cwd: root, env: { ...process.env, PORT: String(port), DB_PATH: join(dir, 'data', 'a.db'), BULL_MODE: 'fake' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  try {
    const deadline = Date.now() + 15_000;
    let up = false;
    while (Date.now() < deadline && !up) {
      try {
        up = (await fetch(`http://127.0.0.1:${port}/v1/health`)).ok;
      } catch {
        await sleep(200);
      }
    }
    assert.ok(up, `server did not start:\n${out}`);
    assert.ok(existsSync(join(dir, 'data')), 'data directory created on boot');
    const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
    child.kill('SIGTERM');
    const code = await exited;
    assert.equal(code, 0, out);
    assert.match(out, /SIGTERM: closed/);
  } finally {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recover() throwing is logged as "recover failed: ..." and the worker tick still runs', async () => {
  const store = memoryStore();
  const app = createApp({ store, cfg: { bullMode: 'fake' } as any });
  // a chain executor whose recovery fails (e.g. the RPC is down)
  const exec = Object.create(ChainExecutor.prototype) as ChainExecutor;
  exec.recover = async () => {
    throw new Error('minedNonce: RPC unreachable');
  };
  app.market.d.executor = exec;
  let ticks = 0;
  app.tick = async () => {
    ticks++;
  };
  const logs: string[] = [];
  const w = startLeaderWorker(app, { tickMs: 10, log: (m) => logs.push(m), holder: 'worker-a' });
  try {
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(ticks > 0, 'the tick ran');
    assert.ok(logs.includes('recover failed: minedNonce: RPC unreachable'), logs.join('\n'));
  } finally {
    await w.stop(1000);
    store.close();
  }
});
