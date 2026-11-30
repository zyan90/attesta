// Wires config, store, Bull, executor, panel and screening into one Market.
import { loadConfig, type Config } from './config.ts';
import { Store } from './lib/store.ts';
import { systemClock, type Clock } from './lib/util.ts';
import { Market } from './engine/market.ts';
import { HttpBull, type BullClient } from './settlement/bull.ts';
import { FakeBull } from './settlement/fakeBull.ts';
import { ChainExecutor, FakeExecutor, type Executor } from './settlement/executor.ts';
import { Panel } from './trust/panel.ts';
import { DenylistSource } from './trust/screening.ts';

export interface App {
  cfg: Config;
  market: Market;
  bull: BullClient;
  fakeBull?: FakeBull;
}

export function createApp(opts: { cfg?: Partial<Config>; clock?: Clock; dbPath?: string; log?: (m: string, x?: unknown) => void } = {}): App {
  const cfg: Config = { ...loadConfig(), ...opts.cfg };
  const clock = opts.clock ?? systemClock;
  const store = new Store(opts.dbPath ?? cfg.dbPath);
  let bull: BullClient;
  let executor: Executor;
  let fakeBull: FakeBull | undefined;
  if (cfg.bullMode === 'http') {
    bull = new HttpBull(cfg.bullApiBase, cfg.bullPartnerRef);
    executor = new ChainExecutor(cfg, bull);
  } else {
    fakeBull = new FakeBull(clock);
    bull = fakeBull;
    executor = new FakeExecutor(fakeBull, cfg.executorAddress);
  }
  const panel = new Panel((process.env.VERIFIER_KEYS ?? '').split(',').filter(Boolean));
  const market = new Market({ cfg, store, clock, bull, executor, panel, sanctions: new DenylistSource(cfg.sanctionsDenylist), ...(opts.log ? { log: opts.log } : {}) });
  return { cfg, market, bull, ...(fakeBull ? { fakeBull } : {}) };
}
