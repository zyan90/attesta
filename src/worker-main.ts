// The worker process (`npm run start:worker`): interval verification, heartbeats, deadlines,
// settlement and the pause confirmer. It opens no port at all: it talks only to Postgres, the chain,
// Bull, the indexer and the verifier seats. Several replicas may run; only the holder of the leader
// lease ticks (src/worker.ts), and a standby takes over within the lease TTL if the leader dies.
//
// Live mode (BULL_MODE=http) only: with BULL_MODE=fake the payment state lives in the API process's
// memory, so `npm start` runs its own worker there.
process.env.TZ = 'UTC';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { Observability } from './lib/observability.ts';
import { webhookAlerter } from './lib/alertWebhook.ts';
import { startLeaderWorker } from './worker.ts';

const SHUTDOWN_CAP_MS = 10_000;

export async function workerMain() {
  const cfg0 = loadConfig();
  if (cfg0.bullMode !== 'http') throw new Error('the separate worker runs with BULL_MODE=http only; with BULL_MODE=fake the API process (npm start) runs its own worker');
  const obs = new Observability({ service: 'attesta-worker', ...(cfg0.sentryDsn ? { sentryDsn: cfg0.sentryDsn } : {}) });
  const log = (m: string) => obs.log('info', m);
  // ALERT_WEBHOOK_URL: every Sev-0 is also posted to a chat webhook (the URL is never logged)
  const onAlert = cfg0.alertWebhookUrl ? webhookAlerter(cfg0.alertWebhookUrl, { source: 'attesta-worker', log: (m) => obs.log('warn', m) }) : undefined;
  const app = createApp({ log: (m, x) => obs.log('info', m, x === undefined ? {} : { detail: x }), obs, ...(onAlert ? { onAlert } : {}) });
  // all three verifier seats healthy, chain clock in sync, treasury screened: same gates as the API
  await app.init();
  const holder = `${hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`;
  const worker = startLeaderWorker(app, { log, holder });
  log(`attesta worker ${holder} started (no listener); ticks only while it holds the leader lease`);
  const onSignal = (sig: NodeJS.Signals) => {
    setTimeout(() => process.exit(1), SHUTDOWN_CAP_MS + 5_000).unref();
    worker.stop(SHUTDOWN_CAP_MS).then(
      (finished) => {
        if (!finished) log(`${sig}: worker pass still running after ${SHUTDOWN_CAP_MS} ms; exiting anyway`);
        app.store.close();
        log(`${sig}: worker stopped`);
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
  return worker;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  workerMain().catch((e) => {
    console.error(`worker failed to start: ${(e as Error).message}`);
    process.exit(1);
  });
}
