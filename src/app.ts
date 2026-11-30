// Wires config, store, Bull, executor, panel, screening and supply adapters into one Market.
import { LOCKED, NETWORK, loadConfig, type Config } from './config.ts';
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
import { Facilitator, FakeChain, HttpChain, type X402Chain } from './x402/facilitator.ts';
import { X402Routes } from './x402/routes.ts';

export interface App {
  cfg: Config;
  market: Market;
  bull: BullClient;
  fakeBull?: FakeBull;
  akash?: AkashAdapter;
  fakeAkash?: FakeAkash;
  x402?: X402Routes;
  x402Chain?: FakeChain;
  /** Async startup (supply adapters). Call once before serving. */
  init(): Promise<void>;
  /** One worker pass: supply adapters, then the engine. */
  tick(): Promise<void>;
}

/**
 * Live money logic compares times with the chain (stream starts, payment windows). Refuse to run
 * with a server clock that disagrees with Robinhood Chain by more than a minute.
 */
async function checkClock(rpcUrl: string, clock: Clock) {
  const { createPublicClient, http } = await import('viem');
  const client = createPublicClient({ transport: http(rpcUrl) });
  const id = await client.getChainId();
  if (id !== LOCKED.chainId) throw new Error(`ROBINHOOD_RPC_URL serves chain ${id}, but CHAIN_NETWORK=${NETWORK.name} expects ${LOCKED.chainId}`);
  const b = await client.getBlock({ blockTag: 'latest' });
  const skew = Math.floor(clock.now() / 1000) - Number(b.timestamp);
  if (Math.abs(skew) > 60) {
    throw new Error(`server clock is ${skew > 0 ? 'ahead of' : 'behind'} Robinhood Chain by ${Math.abs(skew)} s; sync the system clock (NTP) before running live`);
  }
}

type CfgOverride = Partial<Omit<Config, 'akash' | 'x402'>> & { akash?: Partial<Config['akash']>; x402?: Partial<Config['x402']> };

export function createApp(opts: { cfg?: CfgOverride; clock?: Clock; dbPath?: string; log?: (m: string, x?: unknown) => void } = {}): App {
  const base = loadConfig();
  const cfg: Config = { ...base, ...opts.cfg, akash: { ...base.akash, ...opts.cfg?.akash }, x402: { ...base.x402, ...opts.cfg?.x402 } } as Config;
  const clock = opts.clock ?? systemClock;
  if (NETWORK.testnet) {
    if (cfg.bullMode === 'http') throw new Error('Bull has no Robinhood testnet deployment: use BULL_MODE=fake on CHAIN_NETWORK=robinhood-testnet (Bull is tested on mainnet with small amounts)');
    if (cfg.x402.mode === 'http' && !isAddress(NETWORK.usdg)) throw new Error('CHAIN_NETWORK=robinhood-testnet needs USDG_ADDRESS (deploy one with scripts/testnet/deploy-test-usdg.ts)');
  }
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

  let x402: X402Routes | undefined;
  let x402Chain: FakeChain | undefined;
  if (cfg.x402.mode !== 'off') {
    let chain: X402Chain;
    if (cfg.x402.mode === 'http') {
      if (!isAddress(cfg.treasuryAddress) || /^0x0{30,}/i.test(cfg.treasuryAddress)) throw new Error('TREASURY_ADDRESS must be set to a real wallet when X402_MODE=http (it receives x402 payments)');
      chain = new HttpChain(cfg.rpcUrl, cfg.x402.facilitatorKey);
    } else {
      x402Chain = new FakeChain();
      chain = x402Chain;
    }
    x402 = new X402Routes(market, new Facilitator(chain, clock, store), cfg.x402, cfg.treasuryAddress, cfg.publicBaseUrl);
  }

  return {
    cfg,
    market,
    bull,
    ...(x402 ? { x402 } : {}),
    ...(x402Chain ? { x402Chain } : {}),
    ...(fakeBull ? { fakeBull } : {}),
    ...(akash ? { akash } : {}),
    ...(fakeAkash ? { fakeAkash } : {}),
    async init() {
      if (cfg.bullMode === 'http' || cfg.x402.mode === 'http') await checkClock(cfg.rpcUrl, clock);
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
