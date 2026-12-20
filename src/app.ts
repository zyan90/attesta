// Wires config, store, Bull, executor, panel, screening and supply adapters into one Market.
import { LOCKED, NETWORK, loadConfig, type Config } from './config.ts';
import { openStore, type Store } from './lib/store.ts';
import { Observability } from './lib/observability.ts';
import { FakeIndexer, HttpIndexer, type StreamIndex } from './settlement/indexer.ts';
import { isAddress, sameAddr, systemClock, type Clock } from './lib/util.ts';
import { Market, type Alert } from './engine/market.ts';
import { FlopxIndex, viemOracle } from './priceIndex/flopx.ts';
import type { Confirmer } from './settlement/confirmer.ts';
import { HttpBull, type BullClient } from './settlement/bull.ts';
import { FakeBull } from './settlement/fakeBull.ts';
import { ChainExecutor, FakeExecutor, type Executor } from './settlement/executor.ts';
import { GasMonitor } from './settlement/gasMonitor.ts';
import { Panel, RemotePanel, type VerifierPanel } from './trust/panel.ts';
import { isPrivateKey } from './trust/signing.ts';
import { parseSignerSpec, signerFromSpec, type RemoteSigner } from './settlement/signerPort.ts';
import { DenylistSource, LayeredSource, screenWallet } from './trust/screening.ts';
import { YenteSource } from './trust/yente.ts';
import { AnySource, OfacSource, ofacStatus, refreshOfacIfDue, requireFreshOfacList } from './trust/ofac.ts';
import { AkashAdapter } from './adapters/akash/adapter.ts';
import { HttpAkash, type AkashClient } from './adapters/akash/client.ts';
import { FakeAkash } from './adapters/akash/fake.ts';
import { Facilitator, FakeChain, HttpChain, type X402Chain } from './x402/facilitator.ts';
import { X402Routes } from './x402/routes.ts';
import { VerifierLink, type VerifierPort } from './verifierLink/link.ts';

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
  /** Fake mode: the stream index mirrors FakeBull; tests override single streams and the lag. */
  fakeIndex?: FakeIndexer;
  /** Metrics, structured logs, Sentry. */
  obs: Observability;
  /** The 2-of-3 verifier panel (remote services in live mode). */
  panel: VerifierPanel;
  /** The document store (Postgres or SQLite); closed by the runtime on shutdown. */
  store: Store;
  /** Watches broadcast pauses off the tick (chain executor only); started and stopped by the runtime. */
  confirmer?: Confirmer;
  /** Link to the onchain Attesta verifier, log-only (ATTESTA_VERIFIER_MODE=log); absent when off. */
  verifierLink?: VerifierLink;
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

/**
 * A live transaction signer from its setting: Turnkey or AWS KMS. An in-process key (env) is refused in
 * http modes, except on testnet with ALLOW_ENV_SIGNER=true. Messages name variables, never values.
 */
function liveSigner(cfg: Config, mode: string, name: string, spec: string, envKey: string, keyName: string, role: string): RemoteSigner {
  const parsed = parseSignerSpec(name, spec);
  if (!parsed) throw new Error(`${mode}=http requires ${name} (${role}): turnkey:<organizationId>:<0xwalletAccount> or aws-kms:<keyId>:<0xaddress>`);
  if (parsed.kind === 'env') {
    if (!(cfg.allowEnvSigner && NETWORK.testnet)) throw new Error(`${name}=env keeps the key in process memory and is refused with ${mode}=http: use turnkey:<organizationId>:<0xwalletAccount> or aws-kms:<keyId>:<0xaddress> (ALLOW_ENV_SIGNER=true is accepted on testnet only)`);
    if (!isPrivateKey(envKey)) throw new Error(`${name}=env requires ${keyName} (${role})`);
  }
  return signerFromSpec(parsed, envKey, keyName, {
    turnkey: { apiPublicKey: cfg.turnkeyApiPublicKey, apiPrivateKey: cfg.turnkeyApiPrivateKey, baseUrl: cfg.turnkeyApiBase },
    aws: { region: cfg.awsRegion, accessKeyId: cfg.awsAccessKeyId, secretAccessKey: cfg.awsSecretAccessKey, ...(cfg.awsSessionToken ? { sessionToken: cfg.awsSessionToken } : {}), ...(cfg.kmsEndpoint ? { endpoint: cfg.kmsEndpoint } : {}) },
  });
}

type CfgOverride = Partial<Omit<Config, 'akash' | 'x402' | 'verifierLink' | 'flopx'>> & { akash?: Partial<Config['akash']>; x402?: Partial<Config['x402']>; verifierLink?: Partial<Config['verifierLink']>; flopx?: Partial<Config['flopx']> };

export function createApp(opts: { cfg?: CfgOverride; clock?: Clock; dbPath?: string; store?: Store; log?: (m: string, x?: unknown) => void; onAlert?: (a: Alert) => void; obs?: Observability; verifierPort?: VerifierPort } = {}): App {
  const base = loadConfig();
  const cfg: Config = { ...base, ...opts.cfg, akash: { ...base.akash, ...opts.cfg?.akash }, x402: { ...base.x402, ...opts.cfg?.x402 }, verifierLink: { ...base.verifierLink, ...opts.cfg?.verifierLink }, flopx: { ...base.flopx, ...opts.cfg?.flopx } } as Config;
  const clock = opts.clock ?? systemClock;
  if (NETWORK.testnet) {
    if (cfg.bullMode === 'http') throw new Error('Timotheia has no Robinhood testnet deployment: use BULL_MODE=fake on CHAIN_NETWORK=robinhood-testnet (Timotheia is tested on mainnet with small amounts)');
    if (cfg.x402.mode === 'http' && !isAddress(NETWORK.usdg)) throw new Error('CHAIN_NETWORK=robinhood-testnet needs USDG_ADDRESS (deploy one with scripts/testnet/deploy-test-usdg.ts)');
  }
  // ---- live-safety checks: all before the database is opened, and no message ever contains a key
  const httpBull = cfg.bullMode === 'http';
  const httpX402 = cfg.x402.mode === 'http';
  const zeroAddr = (a: string) => !isAddress(a) || /^0x0+$/i.test(a) || /^0x0{30,}/i.test(a);
  // the 2-of-3 panel: separate verifier services with their own persistent keys in live mode
  if (httpBull) {
    if (cfg.verifierUrls.length !== LOCKED.panel.size) throw new Error(`BULL_MODE=http requires VERIFIER_URLS: the ${LOCKED.panel.size} verifier services, seat 0 (the disclosed Attesta seat) first; got ${cfg.verifierUrls.length}`);
    if (!isAddress(cfg.attestaSeatAddress)) throw new Error('BULL_MODE=http requires ATTESTA_SEAT_ADDRESS (the address of verifier seat 0, the disclosed Attesta seat)');
    if (cfg.verifierToken.length < 24) throw new Error('BULL_MODE=http requires VERIFIER_TOKEN (24+ random characters, the same on the API and all three seats): without it anyone who can reach a seat can get votes signed');
    if (cfg.verifierKeys.length) throw new Error('VERIFIER_KEYS is for local runs and tests only: with BULL_MODE=http the seat keys live in the verifier services (VERIFIER_URLS)');
  }
  if (cfg.verifierUrls.length && cfg.verifierUrls.length !== LOCKED.panel.size) throw new Error(`VERIFIER_URLS must list exactly ${LOCKED.panel.size} verifier services`);
  // production transaction signers (signerPort.ts): declared explicitly; env is the interim in-process key
  const execSigner = httpBull ? liveSigner(cfg, 'BULL_MODE', 'EXECUTOR_SIGNER', cfg.executorSigner, cfg.executorPrivateKey, 'EXECUTOR_PRIVATE_KEY', 'the stream arbiter') : null;
  const prevSigner = httpBull && cfg.executorSignerPrev ? liveSigner(cfg, 'BULL_MODE', 'EXECUTOR_SIGNER_PREV', cfg.executorSignerPrev, cfg.executorPrevPrivateKey, 'EXECUTOR_PREV_PRIVATE_KEY', 'the previous arbiter, kept for in-flight streams') : null;
  const facSigner = httpX402 ? liveSigner(cfg, 'X402_MODE', 'X402_FACILITATOR_SIGNER', cfg.x402.facilitatorSigner, cfg.x402.facilitatorKey, 'X402_FACILITATOR_PRIVATE_KEY', 'pays settlement gas') : null;
  // the onchain verifier's marketplace key (log-only link): a vault signer, like the executor; a test may inject the port
  const linkOn = cfg.verifierLink.mode === 'log';
  const linkSigner = linkOn && !opts.verifierPort ? liveSigner(cfg, 'ATTESTA_VERIFIER_MODE', 'ATTESTA_VERIFIER_SIGNER', cfg.verifierLink.signer, cfg.verifierLink.privateKey, 'ATTESTA_VERIFIER_PRIVATE_KEY', 'the verifier marketplace key') : null;
  if ((httpBull || httpX402) && zeroAddr(cfg.treasuryAddress)) throw new Error(`TREASURY_ADDRESS must be a real, non-zero wallet when ${httpBull ? 'BULL_MODE' : 'X402_MODE'}=http`);
  if (cfg.akash.mode === 'http' && !isPrivateKey(cfg.akash.agentKey)) throw new Error('AKASH_MODE=http requires AKASH_AGENT_KEY (signs Akash lease attestations and meters)');
  if (cfg.bullPartnerRef && !isAddress(cfg.bullPartnerRef)) throw new Error('BULL_PARTNER_REF must be a 0x address');
  // browsers: an explicit allowlist in live modes, never a wildcard
  if ((httpBull || httpX402) && cfg.corsOrigins.includes('*')) throw new Error(`CORS_ORIGINS=* is not allowed with ${httpBull ? 'BULL_MODE' : 'X402_MODE'}=http: list the exact browser origins`);
  // stream funding is confirmed from the chain index, never from Bull's HTTP view
  if (httpBull && !cfg.indexerUrl) throw new Error('BULL_MODE=http requires INDEXER_URL (the Ponder indexer of the pinned Timotheia contracts)');
  // money state lives in Postgres: SQLite is for local runs and tests only
  if ((httpBull || httpX402) && !cfg.databaseUrl) throw new Error(`${httpBull ? 'BULL_MODE' : 'X402_MODE'}=http requires DATABASE_URL (Postgres); SQLite is for local runs and tests only`);
  // compliance gates for live money: an unspoofable country and an operator geo policy (wallet screening:
  // the OFAC SDN list, required fresh at boot and on every check, plus optional yente; see init())
  if (httpBull || httpX402) {
    const m = httpBull ? 'BULL_MODE' : 'X402_MODE';
    if (cfg.trustedEdge !== 'cloudflare' && !cfg.testnetUntrustedEdge) throw new Error(`${m}=http requires TRUSTED_EDGE=cloudflare (country is read only from CF-IPCountry on Cloudflare IPs)`);
    if (!cfg.blockedCountries.length) throw new Error(`${m}=http requires BLOCKED_COUNTRIES (the operator's geo policy, ISO codes)`);
  }
  const obs = opts.obs ?? new Observability({ ...(cfg.sentryDsn ? { sentryDsn: cfg.sentryDsn } : {}), write: () => {} });
  const executorAddress = execSigner ? execSigner.address : cfg.executorAddress;
  // remote seats whenever configured (always in live mode); in-process seats only for local runs and tests
  const panel: VerifierPanel = cfg.verifierUrls.length
    ? new RemotePanel({ urls: cfg.verifierUrls, attestaSeat: cfg.attestaSeatAddress, token: cfg.verifierToken })
    : new Panel(cfg.verifierKeys, { allowEphemeral: true, now: () => clock.now() });
  const attestaSeat = panel instanceof RemotePanel ? cfg.attestaSeatAddress : panel.seats[0]!.address;
  // every money role is a different wallet: executor (arbiter), treasury (payee), facilitator (gas), Attesta seat (voter)
  const roles: [string, string][] = [
    ['executor', executorAddress],
    ...(prevSigner ? ([['previous executor', prevSigner.address]] as [string, string][]) : []),
    ['treasury', cfg.treasuryAddress],
    ['Attesta panel seat', attestaSeat],
  ];
  if (facSigner) roles.push(['x402 facilitator', facSigner.address]);
  if (linkSigner) roles.push(['verifier marketplace key', linkSigner.address]);
  for (let i = 0; i < roles.length; i++) {
    for (let j = i + 1; j < roles.length; j++) {
      if (sameAddr(roles[i]![1], roles[j]![1])) throw new Error(`wallet roles must be different wallets: ${roles[i]![0]} and ${roles[j]![0]} are the same address`);
    }
  }
  // an explicit store or dbPath (tests, scripts) wins; otherwise Postgres when configured, else the local SQLite file
  const store: Store = opts.store ? opts.store : opts.dbPath !== undefined ? openStore({ sqlitePath: opts.dbPath }) : openStore({ ...(cfg.databaseUrl ? { databaseUrl: cfg.databaseUrl } : {}), sqlitePath: cfg.dbPath });
  // wallet screening: SANCTIONS_DENYLIST + the stored OFAC SDN wallet list (hard blocks, required fresh in live
  // modes: a missing or stale list fails every check closed), then yente when configured (optional)
  const liveMoney = httpBull || httpX402;
  const listMaxAgeMs = cfg.sanctionsListMaxAgeHours * 3_600_000;
  const ofac = new OfacSource(store, { required: liveMoney, maxAgeMs: listMaxAgeMs, now: () => clock.now() });
  const sanctions = new LayeredSource(
    new AnySource([new DenylistSource(cfg.sanctionsDenylist), ofac]),
    cfg.sanctionsYenteUrl ? new YenteSource({ url: cfg.sanctionsYenteUrl, apiKey: cfg.sanctionsYenteApiKey, dataset: cfg.sanctionsYenteDataset, timeoutMs: cfg.sanctionsYenteTimeoutMs }) : null,
    () => clock.now(),
  );
  const listOpts = () => ({ url: cfg.sanctionsListUrl, now: () => clock.now(), maxAgeMs: listMaxAgeMs, log: (m: string) => market.log(m) });
  let lastListCheck = 0;
  let bull: BullClient;
  let executor: Executor;
  let fakeBull: FakeBull | undefined;
  if (httpBull) {
    bull = new HttpBull(cfg.bullApiBase, cfg.bullPartnerRef);
    // nonces live in the store: a restart never reuses one
    executor = new ChainExecutor({ current: execSigner!, ...(prevSigner ? { previous: prevSigner } : {}) }, bull, store, { rpcUrl: cfg.rpcUrl, clock, ...(opts.log ? { log: (m: string) => opts.log!(m) } : {}) });
  } else {
    fakeBull = new FakeBull(clock);
    bull = fakeBull;
    executor = new FakeExecutor(fakeBull, cfg.executorAddress);
  }
  let lastLagSample = 0;
  // the executor pays gas for every pause: its balance is read every 5 min while the worker runs
  const rpc = executor instanceof ChainExecutor ? executor.rpc : undefined;
  const gas = executor instanceof ChainExecutor && rpc?.balanceWei ? new GasMonitor({ wallets: executor.gasWallets(), balanceWei: (a) => rpc.balanceWei!(a), obs, now: () => Date.now() }) : undefined;
  const index: StreamIndex = httpBull ? new HttpIndexer(cfg.indexerUrl, cfg.rpcUrl) : new FakeIndexer(fakeBull ?? null);
  sanctions.onRemoteCall = (ms, ok) => {
    obs.observe('attesta_screener_latency_ms', ms);
    if (!ok) obs.inc('attesta_screener_errors_total');
  };
  // FLOPX price index: read-only HTTP check plus, optionally, FlopxOracle on the same RPC (never a transaction)
  const priceIndex = new FlopxIndex(cfg.flopx, { now: () => clock.now(), oracle: cfg.flopx.oracleCheck ? viemOracle(cfg.rpcUrl) : null, log: (m) => market.log(m) });
  const market = new Market({ cfg, store, clock, bull, executor, panel, sanctions, index, obs, priceIndex, ...(opts.log ? { log: opts.log } : {}), ...(opts.onAlert ? { onAlert: opts.onAlert } : {}) });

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
      chain = new HttpChain(cfg.rpcUrl, facSigner!);
    } else {
      x402Chain = new FakeChain();
      chain = x402Chain;
    }
    x402 = new X402Routes(market, new Facilitator(chain, clock, store), cfg.x402, cfg.treasuryAddress, cfg.publicBaseUrl);
  }

  let verifierLink: VerifierLink | undefined;
  if (linkOn) {
    // the verifier SDK is imported only when the link is on; a test may pass its own port
    const portP: Promise<VerifierPort> = opts.verifierPort
      ? Promise.resolve(opts.verifierPort)
      : import('./verifierLink/port.ts').then((m) => m.verifierPort({ signer: linkSigner!, marketId: cfg.verifierLink.marketId, chainId: NETWORK.chainId, rpcUrl: cfg.verifierLink.rpcUrl }));
    // every call waits for the port to load
    const port = new Proxy({} as VerifierPort, { get: (_t, k) => async (...a: unknown[]) => ((await portP) as any)[k](...a) });
    verifierLink = new VerifierLink({ store, port, nodes: cfg.verifierLink.nodes, since: cfg.verifierLink.since, now: () => clock.now(), log: (m) => market.log(m) });
  }

  return {
    cfg,
    obs,
    ...(verifierLink ? { verifierLink } : {}),
    panel,
    store,
    market,
    bull,
    ...(x402 ? { x402 } : {}),
    ...(x402Chain ? { x402Chain } : {}),
    ...(fakeBull ? { fakeBull } : {}),
    ...(index instanceof FakeIndexer ? { fakeIndex: index } : {}),
    ...(akash ? { akash } : {}),
    ...(fakeAkash ? { fakeAkash } : {}),
    ...(executor instanceof ChainExecutor ? { confirmer: executor.confirmer } : {}),
    async init() {
      // all three seats must be up, distinct and in order before anything is served or ticked
      if (panel instanceof RemotePanel) await panel.connect();
      if (cfg.bullMode === 'http' || cfg.x402.mode === 'http') {
        await checkClock(cfg.rpcUrl, clock);
        // executor recovery (re-send unmined transactions, fill reserved-but-unsigned nonces) runs in the
        // leader worker only (src/worker.ts), never here: the API may sign pauses while the worker runs
        // the OFAC list must be present and fresh before anything is screened (downloaded now if due)
        await requireFreshOfacList(store, listOpts());
        // the treasury receives every fee: refuse to serve if it is listed or cannot be screened
        if (await screenWallet(sanctions, cfg.treasuryAddress, true)) throw new Error('TREASURY_ADDRESS failed sanctions screening, or a configured screener (yente) is unreachable');
      }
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
      const t0 = performance.now();
      // adapters first: refresh lease liveness and inventory before the engine judges staleness
      if (akash) await akash.tick();
      await market.tick();
      // the onchain verifier link (log-only): after the engine, and it never fails the tick
      if (verifierLink) await verifierLink.pass().catch((e) => market.log(`verifier link: ${(e as Error)?.message || String(e)}`));
      obs.observe('attesta_tick_duration_ms', performance.now() - t0);
      // live modes: keep the OFAC list fresh (checked every 10 min, downloaded once a day)
      if (liveMoney && Date.now() - lastListCheck > 600_000) {
        lastListCheck = Date.now();
        await refreshOfacIfDue(store, listOpts());
        const st = ofacStatus(store, clock.now(), listMaxAgeMs);
        obs.gauge('attesta_sanctions_list_age_hours', st.present ? st.ageMs / 3_600_000 : -1);
        if (!st.fresh) market.log('sanctions: the OFAC list is missing or stale: every screening is failing closed');
      }
      // indexer lag is sampled every 30 s, not only when someone funds a stream
      if (index instanceof HttpIndexer && Date.now() - lastLagSample > 30_000) {
        lastLagSample = Date.now();
        const lag = await index.lagSeconds().catch(() => Number.POSITIVE_INFINITY);
        obs.gauge('attesta_indexer_lag_seconds', Number.isFinite(lag) ? lag : -1);
      }
      if (gas) await gas.maybeCheck();
    },
  };
}
