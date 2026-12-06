// All times are UTC. Pin the process timezone so nothing can ever render local time.
process.env.TZ = 'UTC';
import { accessSync, constants, mkdirSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, type App } from './app.ts';
import { buildApi } from './api/server.ts';
import { Observability } from './lib/observability.ts';
import { webhookAlerter } from './lib/alertWebhook.ts';
import { startWorker } from './worker.ts';
import { LOCKED, loadConfig } from './config.ts';

/** Bind on all interfaces: Railway (and any container) routes traffic to 0.0.0.0:$PORT. */
export const LISTEN_HOST = '0.0.0.0';
export { TICK_MS } from './worker.ts';
/** On shutdown, wait at most this long for a worker pass that is already running. */
export const SHUTDOWN_TICK_CAP_MS = 10_000;

type Log = (m: string, x?: unknown) => void;
// structured JSON lines (UTC, scrubbed of secrets); Railway and log alerts parse them as-is
const stdoutObs = new Observability({ service: 'attesta-api' });
const defaultLog: Log = (m, x) => stdoutObs.log('info', m, x === undefined ? {} : { detail: x });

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

/**
 * Does the API process run the worker loop itself? Only in fake Bull mode, where the simulated chain
 * lives in this process's memory. In live mode the worker is its own process (npm run start:worker).
 */
export const apiRunsWorker = (cfg: Pick<App['cfg'], 'bullMode'>) => cfg.bullMode !== 'http';

export async function startRuntime(app: App, opts: { port: number; host?: string; tickMs?: number; shutdownCapMs?: number; log?: Log; worker?: boolean }): Promise<Runtime> {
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

  // worker loop (src/worker.ts): only on an initialised app, so never with a verifier seat down. In live
  // mode the API does not tick (the worker process does), but it still confirms the pauses it sends
  // itself (heartbeat-down, meter and attestation failures): 15 s deadline, gas bump, Sev-0.
  const worker = opts.worker === false ? null : startWorker(app, { ...(opts.tickMs ? { tickMs: opts.tickMs } : {}), log });
  if (!worker) app.confirmer?.start();

  let done: Promise<void> | null = null;
  const shutdown = (reason = 'shutdown') =>
    (done ??= (async () => {
      log(`${reason}: refusing new connections, finishing in-flight work`);
      const closed = new Promise<void>((r) => server.close(() => r())); // stops accepting immediately
      server.closeIdleConnections();
      if (worker && !(await worker.stop(cap))) log(`worker pass still running after ${cap} ms; closing anyway`);
      if (!worker) app.confirmer?.stop();
      server.closeAllConnections();
      await closed;
      log(`${reason}: closed`);
    })());

  return { server, port: addr.port, host: addr.address, shutdown, tickInFlight: () => worker?.inFlight() ?? false };
}

export async function main(log: Log = defaultLog) {
  const cfg0 = loadConfig();
  // one observability instance: JSON logs to stdout, metrics on GET /metrics (METRICS_TOKEN), Sentry (SENTRY_DSN)
  const obs = new Observability({ service: 'attesta-api', ...(cfg0.sentryDsn ? { sentryDsn: cfg0.sentryDsn } : {}) });
  const boot = cfg0;
  if (!boot.databaseUrl) ensureDbDir(boot.dbPath);
  // Sev-0 alerts go to the log with a fixed prefix so a Railway log alert can match on it
  // Sev-0 is logged as {level:error, sev0:true}, counted (attesta_sev0_total) and sent to Sentry by obs
  // ALERT_WEBHOOK_URL: every Sev-0 is also posted to a chat webhook (the URL is never logged)
  const onAlert = cfg0.alertWebhookUrl ? webhookAlerter(cfg0.alertWebhookUrl, { source: 'attesta-api', log: (m) => obs.log('warn', m) }) : undefined;
  const app = createApp({ log: (m, x) => obs.log('info', m, x === undefined ? {} : { detail: x }), obs, ...(onAlert ? { onAlert } : {}) });
  await app.init();
  const withWorker = apiRunsWorker(app.cfg);
  const rt = await startRuntime(app, { port: app.cfg.port, log, worker: withWorker });
  log(withWorker ? 'BULL_MODE=fake: this process also runs the worker (the simulated chain is in memory)' : 'API only: run the worker as its own service (npm run start:worker)');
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
