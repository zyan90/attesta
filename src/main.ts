import { createApp } from './app.ts';
import { buildApi } from './api/server.ts';

const log = (m: string, x?: unknown) => console.log(`[${new Date().toISOString()}] ${m}`, x ?? '');
const app = createApp({ log });
const api = buildApi(app.market, app.fakeBull);
const server = api.server();

server.listen(app.cfg.port, () => {
  log(`attesta listening on :${app.cfg.port} (bull=${app.cfg.bullMode}, interval=${app.cfg.intervalSeconds}s, executor=${app.market.d.executor.address})`);
  if (app.cfg.bullMode === 'fake') log('BULL_MODE=fake: payments are simulated in memory. Set BULL_MODE=http for Robinhood Chain.');
});

// worker loop: interval verification, heartbeats, deadlines, settlement
const timer = setInterval(() => void app.market.tick(), 5_000);
const stop = () => {
  clearInterval(timer);
  server.close(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
