// Wires config, store, Bull, executor, panel, screening and supply adapters into one Market.
import { loadConfig, type Config } from './config.ts';
import { Store } from './lib/store.ts';
import { isAddress, sameAddr, systemClock, type Clock } from './lib/util.ts';
import { Market } from './engine/market.ts';
import { HttpBull, type BullClient } from './settlement/bull.ts';
import { FakeBull } from './settlement/fakeBull.ts';
import { ChainExecutor, FakeExecutor, type Executor } from './settlement/executor.ts';
import { Panel } from './trust/panel.ts';
import { DenylistSource } from './trust/screening.ts';
import { AkashAdapter } from './adapters/akash/adapter.ts';
import { HttpAkash, type AkashClient } from './adapters/akash/client.ts';
import { FakeAkash } from './adapters/akash/fake.ts';

export interface App {
  cfg: Config;
  market: Market;
  bull: BullClient;
  fakeBull?: FakeBull;
  akash?: AkashAdapter;
  fakeAkash?: FakeAkash;
  /** Async startup (supply adapters). Call once before serving. */
  init(): Promise<void>;
  /** One worker pass: supply adapters, then the engine. */
  tick(): Promise<void>;
}

type CfgOverride = Partial<Omit<Config, 'akash'>> & { akash?: Partial<Config['akash']> };

export function createApp(opts: { cfg?: CfgOverride; clock?: Clock; dbPath?: string; log?: (m: string, x?: unknown) => void } = {}): App {
  const base = loadConfig();
  const cfg: Config = { ...base, ...opts.cfg, akash: { ...base.akash, ...opts.cfg?.akash } } as Config;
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

  let akash: AkashAdapter | undefined;
  let fakeAkash: FakeAkash | undefined;
  if (cfg.akash.mode !== 'off') {
    const buf = cfg.akash.priceBufferBps;
    if (!Number.isInteger(buf) || buf < 0 || buf >= 500) throw new Error(`AKASH_PRICE_BUFFER_BPS must be 0-499 (below 5%), got ${buf}`);
    let client: AkashClient;
    if (cfg.akash.mode === 'http') {
      if (!cfg.akash.apiKey) throw new Error('AKASH_API_KEY is required when AKASH_MODE=http');
      if (!(cfg.akash.actUsd && cfg.akash.actUsd > 0)) throw new Error('AKASH_ACT_USD (USD per ACT) is required when AKASH_MODE=http');
      if (/^0x0{30,}/i.test(cfg.akash.payoutAddress)) throw new Error('AKASH_PAYOUT_ADDRESS must be set when AKASH_MODE=http');
      client = new HttpAkash(cfg.akash.apiBase, cfg.akash.apiKey);
    } else {
      fakeAkash = new FakeAkash(clock);
      client = fakeAkash;
      if (!cfg.akash.actUsd) cfg.akash.actUsd = 1;
    }
    akash = new AkashAdapter(market, client, cfg.akash);
  }

  return {
    cfg,
    market,
    bull,
    ...(fakeBull ? { fakeBull } : {}),
    ...(akash ? { akash } : {}),
    ...(fakeAkash ? { fakeAkash } : {}),
    async init() {
      if (!akash) return;
      let bondId: string | null = cfg.akash.bondAgreementId || null;
      if (!bondId && fakeBull) {
        // local/fake: post the account-level bond for the Akash settlement wallet automatically
        const floor = cfg.bondFloorUsdg.multi;
        const r = await fakeBull.createBond({ payer: cfg.akash.payoutAddress, payee: cfg.treasuryAddress, arbiter: executor.address, amountUsdg: floor, terms: 'Attesta account-level bond for resold Akash capacity', expiryHours: 24 * 90 });
        bondId = fakeBull.sendBond((r.steps[0] as { ref: string }).ref);
      }
      if (!bondId) market.log('[akash] no AKASH_BOND_AGREEMENT_ID: Akash capacity stays unlisted until a bond is attached');
      await akash.init(bondId);
    },
    async tick() {
      // adapters first: refresh lease liveness and inventory before the engine judges staleness
      if (akash) await akash.tick();
      await market.tick();
    },
  };
}
