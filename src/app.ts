// Wires config, store, Bull, executor, panel and screening into one Market.
import { loadConfig, type Config } from './config.ts';
import { Store } from './lib/store.ts';
import { isAddress, sameAddr, systemClock, type Clock } from './lib/util.ts';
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
    // Fail fast on unsafe live config: fees must go to a real treasury that is not the executor.
    if (!isAddress(cfg.treasuryAddress) || /^0x0{30,}/i.test(cfg.treasuryAddress)) throw new Error('TREASURY_ADDRESS must be set to a real wallet when BULL_MODE=http');
    if (cfg.bullPartnerRef && !isAddress(cfg.bullPartnerRef)) throw new Error('BULL_PARTNER_REF must be a 0x address');
    bull = new HttpBull(cfg.bullApiBase, cfg.bullPartnerRef);
    executor = new ChainExecutor(cfg, bull);
    if (sameAddr(executor.address, cfg.treasuryAddress)) throw new Error('the executor wallet must not be the treasury');
  } else {
    fakeBull = new FakeBull(clock);
    bull = fakeBull;
    executor = new FakeExecutor(fakeBull, cfg.executorAddress);
  }
  const panel = new Panel((process.env.VERIFIER_KEYS ?? '').split(',').filter(Boolean));
  const market = new Market({ cfg, store, clock, bull, executor, panel, sanctions: new DenylistSource(cfg.sanctionsDenylist), ...(opts.log ? { log: opts.log } : {}) });
  return { cfg, market, bull, ...(fakeBull ? { fakeBull } : {}) };
}
