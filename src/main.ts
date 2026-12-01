// All times are UTC. Pin the process timezone so nothing can ever render local time.
process.env.TZ = 'UTC';
import { accessSync, constants, mkdirSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, type App } from './app.ts';
import { buildApi } from './api/server.ts';
import { LOCKED, loadConfig } from './config.ts';

/** Bind on all interfaces: Railway (and any container) routes traffic to 0.0.0.0:$PORT. */
export const LISTEN_HOST = '0.0.0.0';
export const TICK_MS = 5_000;
/** On shutdown, wait at most this long for a worker pass that is already running. */
export const SHUTDOWN_TICK_CAP_MS = 10_000;

type Log = (m: string, x?: unknown) => void;
const defaultLog: Log = (m, x) => console.log(`[${new Date().toISOString()}] ${m}`, x ?? '');

/**
 * SQLite lives on a volume (Railway: /app/data); create its directory on first boot and fail fast
 * if it is not writable. Railway documents that volumes are a permission problem for non-root
 * images; the image runs as `node`, so say exactly what to do instead of failing inside SQLite.
 */
export function ensureDbDir(dbPath: string) {
  if (dbPath === ':memory:' || dbPath.startsWith('file:')) return;
  const dir = dirname(resolve(dbPath));
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
  } catch (e) {
    throw new Error(
      `database directory ${dir} is not writable (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}). ` +
        'On Railway, mount the volume at /app/data; if the volume is root-owned, set RAILWAY_RUN_UID=0 on the service (Railway docs: Volumes).',
    );
  }
}

export interface Runtime {
  server: Server;
  port: number;
  host: string;
  /** Stop the worker, refuse new connections, let an in-flight pass finish (capped), close. */
  shutdown(reason?: string): Promise<void>;
  tickInFlight(): boolean;
}

export async function startRuntime(app: App, opts: { port: number; host?: string; tickMs?: number; shutdownCapMs?: number; log?: Log }): Promise<Runtime> {
  const log = opts.log ?? defaultLog;
  const host = opts.host ?? LISTEN_HOST;
  const cap = opts.shutdownCapMs ?? SHUTDOWN_TICK_CAP_MS;
  const server = buildApi(app.market, app.fakeBull, app.x402, app.x402Chain).server();
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(opts.port, host, () => {
      server.off('error', fail);
      ok();
    });
  });
  const addr = server.address() as AddressInfo;

  // worker loop: interval verification, heartbeats, deadlines, settlement, supply adapters
  let current: Promise<void> | null = null;
  let stopping = false;
  // pause receipts are watched on their own 1 s loop, never inside a worker pass
  app.confirmer?.start();
  const timer = setInterval(() => {
    if (current || stopping) return; // never overlap passes, never start one while stopping
    current = app
      .tick()
      .catch((e) => log(`tick failed: ${(e as Error).message}`))
      .finally(() => {
        current = null;
      });
  }, opts.tickMs ?? TICK_MS);

  let done: Promise<void> | null = null;
  const shutdown = (reason = 'shutdown') =>
    (done ??= (async () => {
      stopping = true;
      clearInterval(timer);
      app.confirmer?.stop();
      log(`${reason}: refusing new connections, finishing in-flight work`);
      const closed = new Promise<void>((r) => server.close(() => r())); // stops accepting immediately
      server.closeIdleConnections();
      if (current) {
        const finished = await Promise.race([current.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), cap).unref())]);
        if (!finished) log(`worker pass still running after ${cap} ms; closing anyway`);
      }
      server.closeAllConnections();
      await closed;
      log(`${reason}: closed`);
    })());

  return { server, port: addr.port, host: addr.address, shutdown, tickInFlight: () => current !== null };
}

export async function main(log: Log = defaultLog) {
  const boot = loadConfig();
  if (!boot.databaseUrl) ensureDbDir(boot.dbPath);
  // Sev-0 alerts go to the log with a fixed prefix so a Railway log alert can match on it
  const app = createApp({ log, onAlert: (a) => log(`[ALERT ${a.severity.toUpperCase()}] ${a.kind} job=${a.job_id} stream=${a.stream_id}: ${a.message}`) });
  await app.init();
  const rt = await startRuntime(app, { port: app.cfg.port, log });
  log(`attesta listening on ${rt.host}:${rt.port} (chain ${LOCKED.chainId}, bull=${app.cfg.bullMode}, akash=${app.cfg.akash.mode}, x402=${app.cfg.x402.mode}, interval=${app.cfg.intervalSeconds}s, executor=${app.market.d.executor.address})`);
  if (app.cfg.bullMode === 'fake') log('BULL_MODE=fake: payments are simulated in memory. Set BULL_MODE=http for Robinhood Chain.');
  log(`store: ${app.store.kind}${app.store.kind === 'sqlite' ? ` (${app.cfg.dbPath})` : ''}`);
  if (app.store.kind === 'sqlite' && process.env.RAILWAY_ENVIRONMENT_NAME) log('DEPRECATED: the SQLite volume at /app/data is deprecated on Railway; add Postgres, set DATABASE_URL and run scripts/migrate-sqlite.ts once');
  const onSignal = (sig: NodeJS.Signals) => {
    // hard stop if anything hangs past the cap
    setTimeout(() => process.exit(1), SHUTDOWN_TICK_CAP_MS + 5_000).unref();
    rt.shutdown(sig).then(
      () => {
        app.store.close(); // flush SQLite (WAL) / end the Postgres session before exit
        process.exit(0);
      },
      (e) => {
        log(`shutdown failed: ${(e as Error).message}`);
        process.exit(1);
      },
    );
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  return rt;
}

// run only when executed directly (tests import the functions above)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
