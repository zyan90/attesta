// All times are UTC. Pin the process timezone so nothing can ever render local time.
process.env.TZ = 'UTC';
import { createApp } from './app.ts';
import { buildApi } from './api/server.ts';

const log = (m: string, x?: unknown) => console.log(`[${new Date().toISOString()}] ${m}`, x ?? '');
const app = createApp({ log });
const api = buildApi(app.market, app.fakeBull, app.x402, app.x402Chain);
const server = api.server();
await app.init();

server.listen(app.cfg.port, () => {
  log(`attesta listening on :${app.cfg.port} (bull=${app.cfg.bullMode}, akash=${app.cfg.akash.mode}, interval=${app.cfg.intervalSeconds}s, executor=${app.market.d.executor.address})`);
  if (app.cfg.bullMode === 'fake') log('BULL_MODE=fake: payments are simulated in memory. Set BULL_MODE=http for Robinhood Chain.');
});

// worker loop: interval verification, heartbeats, deadlines, settlement, supply adapters
let running = false;
const timer = setInterval(() => {
  if (running) return; // never overlap passes
  running = true;
  app
    .tick()
    .catch((e) => log(`tick failed: ${(e as Error).message}`))
    .finally(() => (running = false));
}, 5_000);
const stop = () => {
  clearInterval(timer);
  server.close(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
