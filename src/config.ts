// Product parameters. LOCKED values come from the build brief and must not be changed
// without a recorded product decision. PENDING values are defaults awaiting confirmation
// and can be overridden by env.

import { parseSignerSpec } from './settlement/signerPort.ts';
import { OFAC_SDN_URL } from './trust/ofac.ts';

/**
 * Deployment network (CHAIN_NETWORK). Mainnet is the product; the testnet exists so the on-chain
 * pieces that are deployed there (Permit2 + the x402 proxy) can be exercised with a test token
 * before mainnet. Bull and USDG are NOT on Robinhood testnet (checked 2026-11-30).
 */
export const NETWORKS = {
  robinhood: { name: 'robinhood', chainId: 4663, rpc: 'https://rpc.mainnet.chain.robinhood.com', explorer: 'https://robinhoodchain.blockscout.com', usdg: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', testnet: false, bull: true },
  'robinhood-testnet': { name: 'robinhood-testnet', chainId: 46630, rpc: 'https://rpc.testnet.chain.robinhood.com', explorer: 'https://explorer.testnet.chain.robinhood.com', usdg: '', testnet: true, bull: false },
} as const;
export type NetworkName = keyof typeof NETWORKS;

function resolveNetwork(env: NodeJS.ProcessEnv) {
  const name = (env.CHAIN_NETWORK || 'robinhood') as NetworkName;
  const n = NETWORKS[name];
  if (!n) throw new Error(`config: CHAIN_NETWORK must be one of ${Object.keys(NETWORKS).join(', ')}, got "${env.CHAIN_NETWORK}"`);
  // on testnet USDG is a test token you deploy (scripts/testnet/deploy-test-usdg.ts)
  const usdg = n.testnet ? (env.USDG_ADDRESS ?? '') : n.usdg;
  return { ...n, usdg };
}
export const NETWORK = resolveNetwork(process.env);

/**
 * ENABLE_TEST_SKU=1 adds the RTX4090 test GPU (read once at start-up). Any other value: H100 and H200 only,
 * exactly as before. The test GPU is for trying the product on cheap capacity, not for production.
 */
export const TEST_SKU_ENABLED = process.env.ENABLE_TEST_SKU === '1';
export const TEST_SKU = 'RTX4090' as const;
const SKUS: readonly ('H100' | 'H200' | typeof TEST_SKU)[] = TEST_SKU_ENABLED ? ['H100', 'H200', TEST_SKU] : ['H100', 'H200'];

/** "H100 and H200" / "H100, H200 and RTX4090" (joiner "or" for choices). */
export function skuList(joiner: 'and' | 'or' = 'and'): string {
  return SKUS.length > 1 ? `${SKUS.slice(0, -1).join(', ')} ${joiner} ${SKUS[SKUS.length - 1]}` : SKUS.join('');
}

export const LOCKED = {
  chain: 'robinhood' as const, // Bull's chain name (Bull serves mainnet only)
  chainId: NETWORK.chainId,
  usdg: NETWORK.usdg,
  skus: SKUS,
  vramGb: { H100: 80, H200: 141, RTX4090: 24 } as const,
  /** Name as NVIDIA reports it (nvidia-smi, receipts). */
  gpuName: { H100: 'H100', H200: 'H200', RTX4090: 'RTX 4090' } as const,
  maxGpus: 8,
  /** Per-SKU cap below maxGpus: the RTX4090 test GPU is one per node. */
  maxGpusPerSku: { H100: 8, H200: 8, RTX4090: 1 } as const,
  trustClasses: ['aggregated', 'bonded_attested', 'confidential'] as const,
  takeBps: { default: 500, bondedDirect: 300 },
  maxJobUsdg: '1000', // until Bull is audited
  panel: { size: 3, threshold: 2 },
  // Pinned from https://www.bull.family/api/v1/trust. Re-check before every release (preflight does).
  // Repinned 2026-12-01 (UTC) after Bull redeployed; the old addresses are listed by Bull as previous
  // deployments. Verified before repinning: Bull's live POST /api/v1/streams targets the new Streams
  // contract with the same createStream selector and word layout; the new contracts have code on
  // chain 4663 and emit the same events with the same indexing as the old ones (bytecode topics).
  bull: {
    escrow: '0xb051549B70da74216468BdE2dbCBD0d7d2d5f5F9',
    agreement: '0x68EA365B103f98392B1e5Be9f38d4AD47B5178Ed',
    stream: '0x80ad26c36aAcfC4b846B8B81AA2C7Acc762f9e39',
    createStreamSelector: '0x7257808e',
    approveSelector: '0x095ea7b3',
    // Arbiter calls on the Streams contract, each taking one uint256 stream id (calldata = selector + 1 word).
    // Proven 2026-12-01 UTC: keccak256 of the signature is a PUSH4 in the pinned Streams bytecode, and the same
    // method gives cancel(uint256) = 0x40e58ee5, exactly the selector of Bull's live cancelTransaction.
    pauseSelector: '0x136439dd', // pause(uint256)
    resumeSelector: '0x414000b5', // resume(uint256)
    // SDK repinned three times on 2026-12-01 (UTC), each time for code Attesta does not use (Relay's
    // native-ETH targets; Solana as a bridge destination; NEAR as a bridge destination plus multi-wallet
    // agent links). Repinned 2026-12-06 (UTC): additions only (contract provenance checks, agreement events
    // and receipts, dry runs, idempotency keys); no existing line changed. Streams, createStream, approve,
    // cancel/pause, the stream events and the Robinhood contract pins are unchanged.
    // Repinned 2026-12-20 (UTC): Bull is now Timotheia and serves the SDK at
    // https://api.timotheia.com/sdk/timotheia.mjs. Diffed against the previous pin: the rename, the 0%
    // protocol fee, generated chain tables (more chains), an idempotent-replay guard. The Robinhood v5
    // escrow/agreement/stream addresses, createStream, approve and StreamCreated are unchanged.
    sdkSha256: '781bf69eb48c065fdf65e05286df35792cbe273a45e8b9dd36c3ee7340f303a7',
    /** Superseded pins (2026-11-30 .. 2026-12-01). Not used for new streams; kept for audit. */
    previous: {
      escrow: '0xd961cA37e339E14e0D3478383a252E218fe7aa4a',
      agreement: '0x7AB58fAAe65eFCF0037635382cAA546EaC233DA6',
      stream: '0xF02aD48D7Ae63F17941E78AAF228C1450Db13891',
      sdkSha256: '6b43c5be3cce4a1f0ac3206f51488731744ba973ebf9d40d2ebcac19340638bf',
    },
  },
};

/** Numeric env var; a typo (e.g. INTERVAL_SECONDS=15m) fails startup instead of becoming NaN. */
const num = (v: string | undefined, d: number) => {
  if (v === undefined || v.trim() === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`invalid numeric setting: "${v}"`);
  return n;
};
const str = (v: string | undefined, d: string) => (v === undefined || v === '' ? d : v);
const bool = (v: string | undefined, d: boolean) => (v === undefined || v === '' ? d : v === 'true' || v === '1');

export interface AkashConfig {
  mode: 'off' | 'fake' | 'http';
  apiBase: string;
  apiKey: string;
  payoutAddress: string; // Attesta's settlement wallet for Akash-resold compute
  bondAgreementId: string; // account-level Bull performance bond (required in http mode)
  agentKey: string; // signs Akash lease attestations and meters
  actUsd: number | null; // USD per ACT, used to convert bid prices (uact/block). Required in http mode.
  priceBufferBps: number; // added on top of the Akash market max price; product rule: below 5% (< 500 bps)
  auditors: string[];
  allowlist: string[];
  minUptime7d: number;
  defaultImage: string;
  provisionTimeoutSeconds: number;
  bidWaitSeconds: number;
  inventoryRefreshSeconds: number;
  maxNodesPerShape: number;
  cpuPerGpu: number;
  memGiPerGpu: number;
  storageGi: number;
}

export interface Config {
  akash: AkashConfig;
  x402: import('./x402/routes.ts').X402Config;
  /** Free (unpaid) quotes and offer searches per client IP per minute. */
  freeRequestsPerMinute: number;
  port: number;
  dbPath: string;
  /** Postgres connection string (Railway: ${{Postgres.DATABASE_URL}}); required in http modes. */
  databaseUrl: string;
  /** Ponder indexer base URL (private network); required for BULL_MODE=http. */
  indexerUrl: string;
  /** Refuse funding confirmations (503 indexer_lagging) when the index is further behind the chain than this. */
  indexerMaxLagSeconds: number;
  publicBaseUrl: string;
  bullMode: 'http' | 'fake';
  bullApiBase: string;
  bullPartnerRef: string;
  rpcUrl: string;
  executorPrivateKey: string;
  /** env | turnkey:<org>@<0xaddress> | aws-kms:<key>@<0xaddress> (signerPort.ts); required for BULL_MODE=http */
  executorSigner: string;
  /** the rotated-out executor: still signs pause/resume for streams that name it as arbiter */
  executorSignerPrev: string;
  /** key for EXECUTOR_SIGNER_PREV=env */
  executorPrevPrivateKey: string;
  /** Panel seat keys, seat 0 = the disclosed Attesta seat. Exactly three when BULL_MODE=http. */
  verifierKeys: string[];
  /** The three verifier services (daemons/verifier.ts), seat 0 first. Required for BULL_MODE=http. */
  verifierUrls: string[];
  /** Address of seat 0, the disclosed Attesta seat; the API refuses to start if seat 0 reports another. */
  attestaSeatAddress: string;
  /** Shared bearer token for the private verifier endpoints (defence in depth on the private network). */
  verifierToken: string;
  /** Optional Sentry DSN for Sev-0 and errors (no-op when empty). */
  sentryDsn: string;
  /** Browser origins allowed to call the API (exact scheme://host[:port]); `*` only outside http modes. */
  corsOrigins: string[];
  /** Bearer token for GET /metrics; the endpoint is off when empty. */
  metricsToken: string;
  /**
   * Link to the onchain Attesta verifier (zyan90/attesta-verifier). `off` (default) does nothing; `log` mirrors
   * each rental onto the verifier and records its verdict next to the job, never acting on it (src/verifierLink).
   */
  verifierLink: {
    mode: 'off' | 'log';
    /** the marketplace id from registerMarketplace on the verifier registry */
    marketId: number;
    /** env | turnkey:<org>:<0xaddress> | aws-kms:<key>:<0xaddress>; the marketplace key (env only on testnet) */
    signer: string;
    /** key for ATTESTA_VERIFIER_SIGNER=env */
    privateKey: string;
    rpcUrl: string;
    /** Attesta node id -> verifier node index, as JSON */
    nodes: Record<string, number>;
    /** jobs created before this time (ms) are never linked */
    since: number;
  };
  executorAddress: string;
  treasuryAddress: string;
  // pending defaults
  intervalSeconds: number;
  minJobUsdg: string;
  bondFloorUsdg: { single: string; multi: string; confidential: string };
  // operational
  quoteTtlSeconds: number;
  reserveTtlSeconds: number;
  previewTtlSeconds: number;
  fundingGraceSeconds: number;
  heartbeatTimeoutSeconds: number;
  attestationMaxAgeSeconds: number;
  provisionTimeoutSeconds: number;
  maxMutationsPerHour: number;
  confidentialEnabled: boolean;
  blockedCountries: string[];
  sanctionsDenylist: string[];
  sanctionsFailClosed: boolean;
  /** OpenSanctions yente base URL (self-hosted or https://api.opensanctions.org); required in live modes. */
  sanctionsYenteUrl: string;
  sanctionsYenteApiKey: string;
  sanctionsYenteDataset: string;
  sanctionsYenteTimeoutMs: number;
  /** OFAC SDN list download (src/trust/ofac.ts); required and kept fresh in live modes. */
  sanctionsListUrl: string;
  /** A stored OFAC list older than this fails every screening closed (refreshed daily by the worker). */
  sanctionsListMaxAgeHours: number;
  /** Which edge's country header is trusted: cloudflare (CF-IPCountry from Cloudflare IPs only) or none. */
  trustedEdge: 'cloudflare' | 'none';
  /** Header the hosting platform's proxy sets to the connecting IP (Railway: x-real-ip); empty = TCP peer. */
  edgeClientIpHeader: string;
  /**
   * EDGE_SHARED_SECRET: when set, a request came through Cloudflare only if it carries this value in the
   * EDGE_SECRET_HEADER header (added by a Cloudflare Transform Rule). Empty = Cloudflare IP-range check.
   */
  edgeSharedSecret: string;
  edgeSecretHeader: string;
  /**
   * TESTNET_LOCAL_UNTRUSTED_EDGE: a local run on CHAIN_NETWORK=robinhood-testnet without Cloudflare in front.
   * Lifts the TRUSTED_EDGE=cloudflare requirement and the "unknown country is blocked" rule. Refused on mainnet.
   */
  testnetUntrustedEdge: boolean;
  /** Turnkey API key (sealed Railway variables) for turnkey:... signers. */
  turnkeyApiPublicKey: string;
  turnkeyApiPrivateKey: string;
  turnkeyApiBase: string;
  /** AWS credentials (sealed) for aws-kms:... signers. */
  awsRegion: string;
  awsAccessKeyId: string;
  awsSecretAccessKey: string;
  awsSessionToken: string;
  kmsEndpoint: string;
  /** ALLOW_ENV_SIGNER: an in-process key signer in http modes, on testnet only. */
  allowEnvSigner: boolean;
  /**
   * FLOPX GPU price index (src/priceIndex): a price check on every quote and before escrow funding.
   * Informational unless a buyer's policy says block. Never changes a verifier verdict.
   */
  flopx: {
    mode: 'off' | 'on';
    baseUrl: string;
    apiKey: string;
    timeoutMs: number;
    /** price_tolerance_pct for a wallet that has not set one */
    defaultTolerancePct: number;
    /** also read FlopxOracle.getPrice on Robinhood Chain (read-only cross-check) */
    oracleCheck: boolean;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const list = (v: string | undefined, d = '') => str(v, d).split(',').map((s) => s.trim()).filter(Boolean);
  // a typo like BULL_MODE=HTTP must not silently fall back to simulated payments
  const mode = <T extends string>(name: string, v: string | undefined, allowed: T[], d: T): T => {
    if (v === undefined || v === '') return d;
    if (!(allowed as string[]).includes(v)) throw new Error(`config: ${name} must be one of ${allowed.join(', ')}, got "${v}"`);
    return v as T;
  };
  const cfg: Config = {
    akash: {
      mode: mode('AKASH_MODE', env.AKASH_MODE, ['off', 'fake', 'http'], 'off'),
      apiBase: str(env.AKASH_API_BASE, 'https://console-api.akash.network'),
      apiKey: str(env.AKASH_API_KEY, ''),
      payoutAddress: str(env.AKASH_PAYOUT_ADDRESS, '0x000000000000000000000000000000000000A4A5'),
      bondAgreementId: str(env.AKASH_BOND_AGREEMENT_ID, ''),
      agentKey: str(env.AKASH_AGENT_KEY, ''),
      actUsd: env.AKASH_ACT_USD ? num(env.AKASH_ACT_USD, 0) || null : null,
      priceBufferBps: num(env.AKASH_PRICE_BUFFER_BPS, 400), // must stay below 500 (5%); enforced at startup
      // Overclock Labs auditor, as used in the Akash SDL docs. Override with AKASH_AUDITORS.
      auditors: list(env.AKASH_AUDITORS, 'akash1365yvmc4s7awdyj3n2sav7xfx76adc6dnmlx63'),
      allowlist: list(env.AKASH_PROVIDER_ALLOWLIST),
      minUptime7d: num(env.AKASH_MIN_UPTIME_7D, 0.9),
      defaultImage: str(env.AKASH_DEFAULT_IMAGE, 'nvidia/cuda:12.4.1-base-ubuntu22.04'),
      provisionTimeoutSeconds: num(env.AKASH_PROVISION_TIMEOUT_SECONDS, 900),
      bidWaitSeconds: num(env.AKASH_BID_WAIT_SECONDS, 180),
      inventoryRefreshSeconds: num(env.AKASH_INVENTORY_REFRESH_SECONDS, 60),
      maxNodesPerShape: num(env.AKASH_MAX_NODES_PER_SHAPE, 4),
      cpuPerGpu: num(env.AKASH_CPU_PER_GPU, 8),
      memGiPerGpu: num(env.AKASH_MEM_GI_PER_GPU, 64),
      storageGi: num(env.AKASH_STORAGE_GI, 200),
    },
    x402: {
      mode: mode('X402_MODE', env.X402_MODE, ['off', 'fake', 'http'], 'off'),
      facilitatorKey: str(env.X402_FACILITATOR_PRIVATE_KEY, ''),
      facilitatorSigner: str(env.X402_FACILITATOR_SIGNER, ''),
      quotePriceUsdg: str(env.X402_QUOTE_PRICE_USDG, '0.001'),
      holdPriceUsdg: str(env.X402_HOLD_PRICE_USDG, '0.05'),
      maxTimeoutSeconds: num(env.X402_MAX_TIMEOUT_SECONDS, 60),
    },
    freeRequestsPerMinute: num(env.FREE_REQUESTS_PER_MINUTE, 60),
    port: num(env.PORT, 8787),
    dbPath: str(env.DB_PATH, './attesta.db'),
    databaseUrl: str(env.DATABASE_URL, ''),
    indexerUrl: str(env.INDEXER_URL, ''),
    indexerMaxLagSeconds: num(env.INDEXER_MAX_LAG_SECONDS, 30),
    publicBaseUrl: str(env.PUBLIC_BASE_URL, 'http://localhost:8787'),
    bullMode: mode('BULL_MODE', env.BULL_MODE, ['fake', 'http'], 'fake'),
    bullApiBase: str(env.BULL_API_BASE, 'https://api.timotheia.com'),
    bullPartnerRef: str(env.BULL_PARTNER_REF, ''),
    rpcUrl: str(env.ROBINHOOD_RPC_URL, NETWORK.rpc),
    executorPrivateKey: str(env.EXECUTOR_PRIVATE_KEY, ''),
    executorSigner: str(env.EXECUTOR_SIGNER, ''),
    executorSignerPrev: str(env.EXECUTOR_SIGNER_PREV, ''),
    executorPrevPrivateKey: str(env.EXECUTOR_PREV_PRIVATE_KEY, ''),
    verifierKeys: list(env.VERIFIER_KEYS),
    verifierUrls: list(env.VERIFIER_URLS),
    attestaSeatAddress: str(env.ATTESTA_SEAT_ADDRESS, ''),
    verifierToken: str(env.VERIFIER_TOKEN, ''),
    sentryDsn: str(env.SENTRY_DSN, ''),
    corsOrigins: list(env.CORS_ORIGINS).map((o) => o.replace(/\/$/, '')),
    metricsToken: str(env.METRICS_TOKEN, ''),
    verifierLink: {
      mode: mode('ATTESTA_VERIFIER_MODE', env.ATTESTA_VERIFIER_MODE, ['off', 'log'], 'off'),
      marketId: num(env.ATTESTA_VERIFIER_MARKET_ID, 0),
      signer: str(env.ATTESTA_VERIFIER_SIGNER, ''),
      privateKey: str(env.ATTESTA_VERIFIER_PRIVATE_KEY, ''),
      rpcUrl: str(env.ATTESTA_VERIFIER_RPC_URL, NETWORK.rpc),
      nodes: verifierNodes(env.ATTESTA_VERIFIER_NODES),
      since: env.ATTESTA_VERIFIER_SINCE ? Date.parse(env.ATTESTA_VERIFIER_SINCE) : 0,
    },
    executorAddress: str(env.EXECUTOR_ADDRESS, '0x000000000000000000000000000000000000E1EC'),
    treasuryAddress: str(env.TREASURY_ADDRESS, '0x000000000000000000000000000000000000A77E'),
    intervalSeconds: num(env.INTERVAL_SECONDS, 15 * 60),
    minJobUsdg: str(env.MIN_JOB_USDG, '10'),
    bondFloorUsdg: {
      single: str(env.BOND_FLOOR_SINGLE_USDG, '500'),
      multi: str(env.BOND_FLOOR_MULTI_USDG, '2000'),
      confidential: str(env.BOND_FLOOR_CONFIDENTIAL_USDG, '5000'),
    },
    quoteTtlSeconds: 60,
    reserveTtlSeconds: 300,
    previewTtlSeconds: 600,
    fundingGraceSeconds: num(env.FUNDING_GRACE_SECONDS, 180),
    heartbeatTimeoutSeconds: num(env.HEARTBEAT_TIMEOUT_SECONDS, 30),
    attestationMaxAgeSeconds: num(env.ATTESTATION_MAX_AGE_SECONDS, 24 * 3600),
    provisionTimeoutSeconds: num(env.PROVISION_TIMEOUT_SECONDS, 300),
    maxMutationsPerHour: 10,
    confidentialEnabled: bool(env.CONFIDENTIAL_CLASS_ENABLED, false),
    blockedCountries: str(env.BLOCKED_COUNTRIES, '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
    sanctionsDenylist: str(env.SANCTIONS_DENYLIST, '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    sanctionsFailClosed: true,
    sanctionsYenteUrl: str(env.SANCTIONS_YENTE_URL, ''),
    sanctionsYenteApiKey: str(env.SANCTIONS_YENTE_API_KEY, ''),
    sanctionsYenteDataset: str(env.SANCTIONS_YENTE_DATASET, 'sanctions'),
    sanctionsYenteTimeoutMs: num(env.SANCTIONS_YENTE_TIMEOUT_MS, 5000),
    sanctionsListUrl: str(env.SANCTIONS_LIST_URL, OFAC_SDN_URL),
    sanctionsListMaxAgeHours: num(env.SANCTIONS_LIST_MAX_AGE_HOURS, 168),
    trustedEdge: mode('TRUSTED_EDGE', env.TRUSTED_EDGE, ['cloudflare', 'none'], 'none'),
    edgeClientIpHeader: str(env.EDGE_CLIENT_IP_HEADER, '').toLowerCase(),
    edgeSharedSecret: str(env.EDGE_SHARED_SECRET, ''),
    edgeSecretHeader: str(env.EDGE_SECRET_HEADER, 'x-attesta-edge').toLowerCase(),
    testnetUntrustedEdge: bool(env.TESTNET_LOCAL_UNTRUSTED_EDGE, false),
    turnkeyApiPublicKey: str(env.TURNKEY_API_PUBLIC_KEY, ''),
    turnkeyApiPrivateKey: str(env.TURNKEY_API_PRIVATE_KEY, ''),
    turnkeyApiBase: str(env.TURNKEY_API_BASE, 'https://api.turnkey.com'),
    awsRegion: str(env.AWS_REGION, ''),
    awsAccessKeyId: str(env.AWS_ACCESS_KEY_ID, ''),
    awsSecretAccessKey: str(env.AWS_SECRET_ACCESS_KEY, ''),
    awsSessionToken: str(env.AWS_SESSION_TOKEN, ''),
    kmsEndpoint: str(env.KMS_ENDPOINT, ''),
    allowEnvSigner: bool(env.ALLOW_ENV_SIGNER, false),
    flopx: {
      mode: mode('FLOPX_MODE', env.FLOPX_MODE, ['off', 'on'], 'on'),
      baseUrl: str(env.FLOPX_BASE_URL, 'https://flopx.xyz').replace(/\/+$/, ''),
      apiKey: str(env.FLOPX_API_KEY, ''),
      timeoutMs: num(env.FLOPX_TIMEOUT_MS, 1500),
      defaultTolerancePct: num(env.FLOPX_DEFAULT_TOLERANCE_PCT, 10),
      oracleCheck: bool(env.FLOPX_ORACLE_CHECK, true),
    },
  };
  return validate(cfg);
}

/** ATTESTA_VERIFIER_NODES: a JSON object of Attesta node id -> verifier node index (a whole number). */
function verifierNodes(raw: string | undefined): Record<string, number> {
  if (!raw?.trim()) return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error('config: ATTESTA_VERIFIER_NODES must be JSON like {"node-1": 0}');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('config: ATTESTA_VERIFIER_NODES must be a JSON object');
  for (const [k, n] of Object.entries(v)) if (!Number.isInteger(n) || (n as number) < 0) throw new Error(`config: ATTESTA_VERIFIER_NODES.${k} must be a whole number >= 0`);
  return v as Record<string, number>;
}

/** Refuse to start on settings that would misbehave silently. */
function validate(cfg: Config): Config {
  const fail = (m: string) => {
    throw new Error(`config: ${m}`);
  };
  if (!Number.isInteger(cfg.intervalSeconds) || cfg.intervalSeconds < 30) fail('INTERVAL_SECONDS must be a whole number >= 30');
  for (const [k, v] of Object.entries({ MIN_JOB_USDG: cfg.minJobUsdg, BOND_FLOOR_SINGLE_USDG: cfg.bondFloorUsdg.single, BOND_FLOOR_MULTI_USDG: cfg.bondFloorUsdg.multi, BOND_FLOOR_CONFIDENTIAL_USDG: cfg.bondFloorUsdg.confidential })) {
    if (!/^\d+(\.\d{1,6})?$/.test(v)) fail(`${k} must be a USDG amount, got "${v}"`);
  }
  if (cfg.heartbeatTimeoutSeconds < 5) fail('HEARTBEAT_TIMEOUT_SECONDS must be >= 5');
  if (!/^https?:\/\/\S+$/.test(cfg.flopx.baseUrl)) fail('FLOPX_BASE_URL must be an http(s) URL');
  if (!(Number.isInteger(cfg.flopx.timeoutMs) && cfg.flopx.timeoutMs >= 100 && cfg.flopx.timeoutMs <= 10_000)) fail('FLOPX_TIMEOUT_MS must be a whole number 100-10000');
  if (!(cfg.flopx.defaultTolerancePct >= 0 && cfg.flopx.defaultTolerancePct <= 100)) fail('FLOPX_DEFAULT_TOLERANCE_PCT must be 0-100');
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) fail('PORT must be 1-65535');
  if (cfg.akash.minUptime7d > 1) fail('AKASH_MIN_UPTIME_7D is a ratio between 0 and 1');
  for (const [k, v] of Object.entries({ X402_QUOTE_PRICE_USDG: cfg.x402.quotePriceUsdg, X402_HOLD_PRICE_USDG: cfg.x402.holdPriceUsdg })) {
    if (!/^\d+(\.\d{1,6})?$/.test(v) || Number(v) <= 0) fail(`${k} must be a positive USDG amount, got "${v}"`);
  }
  if (cfg.x402.maxTimeoutSeconds < 30 || cfg.x402.maxTimeoutSeconds > 600) fail('X402_MAX_TIMEOUT_SECONDS must be 30-600');
  if (!/^https?:\/\/\S+$/.test(cfg.sanctionsListUrl)) fail('SANCTIONS_LIST_URL must be an http(s) URL');
  if (!Number.isFinite(cfg.sanctionsListMaxAgeHours) || cfg.sanctionsListMaxAgeHours < 25 || cfg.sanctionsListMaxAgeHours > 720) fail('SANCTIONS_LIST_MAX_AGE_HOURS must be 25-720 (the worker refreshes every 24 h)');
  if (cfg.sanctionsYenteUrl && !/^https?:\/\/[^\s]+$/.test(cfg.sanctionsYenteUrl)) fail('SANCTIONS_YENTE_URL must be an http(s) URL');
  if (!Number.isInteger(cfg.sanctionsYenteTimeoutMs) || cfg.sanctionsYenteTimeoutMs < 500 || cfg.sanctionsYenteTimeoutMs > 30_000) fail('SANCTIONS_YENTE_TIMEOUT_MS must be 500-30000');
  if (cfg.blockedCountries.some((c) => !/^[A-Z]{2}$/.test(c))) fail('BLOCKED_COUNTRIES must be comma-separated ISO 3166-1 alpha-2 codes (e.g. KP,IR,CU,SY)');
  if (cfg.allowEnvSigner && !NETWORK.testnet) fail('ALLOW_ENV_SIGNER is for CHAIN_NETWORK=robinhood-testnet only; mainnet signs through Turnkey or AWS KMS');
  if (cfg.testnetUntrustedEdge && !NETWORK.testnet) fail('TESTNET_LOCAL_UNTRUSTED_EDGE is for local runs on CHAIN_NETWORK=robinhood-testnet only; never on mainnet');
  if (cfg.edgeClientIpHeader && !/^[a-z0-9-]+$/.test(cfg.edgeClientIpHeader)) fail('EDGE_CLIENT_IP_HEADER must be a header name such as x-real-ip');
  if (cfg.edgeSharedSecret && cfg.edgeSharedSecret.length < 32) fail('EDGE_SHARED_SECRET must be at least 32 characters');
  if (!/^[a-z0-9-]+$/.test(cfg.edgeSecretHeader)) fail('EDGE_SECRET_HEADER must be a header name such as x-attesta-edge');
  if (cfg.databaseUrl && !/^postgres(ql)?:\/\/\S+$/.test(cfg.databaseUrl)) fail('DATABASE_URL must be a postgres:// or postgresql:// URL');
  if (cfg.indexerUrl && !/^https?:\/\/\S+$/.test(cfg.indexerUrl)) fail('INDEXER_URL must be an http(s) URL');
  if (!Number.isFinite(cfg.indexerMaxLagSeconds) || cfg.indexerMaxLagSeconds < 1 || cfg.indexerMaxLagSeconds > 3600) fail('INDEXER_MAX_LAG_SECONDS must be 1-3600');
  // key formats only; which keys a mode requires is enforced at boot (app.ts). Never echo key values.
  const key = /^0x[0-9a-fA-F]{64}$/;
  // a preview pattern has one * after a fixed prefix of 3+ characters and before a dotted suffix: https://attesta-*-team.vercel.app
  const corsPattern = (o: string) => /^https:\/\/[A-Za-z0-9.-]{3,}\*[A-Za-z0-9-]*\.[A-Za-z0-9.-]+(:\d{1,5})?$/.test(o) && o.split('*').length === 2;
  if (cfg.corsOrigins.some((o) => o !== '*' && !corsPattern(o) && !/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(o))) fail('CORS_ORIGINS must be exact origins like https://app.example.com (no paths), comma-separated');
  if (cfg.sentryDsn && !/^https:\/\/[^@\s]+@[^/\s]+\/\d+$/.test(cfg.sentryDsn)) fail('SENTRY_DSN must look like https://<key>@<host>/<projectId>');
  if (cfg.metricsToken && cfg.metricsToken.length < 16) fail('METRICS_TOKEN must be at least 16 characters');
  if (cfg.verifierToken && cfg.verifierToken.length < 24) fail('VERIFIER_TOKEN must be at least 24 characters');
  if (cfg.verifierUrls.some((u) => !/^https?:\/\/\S+$/.test(u))) fail('VERIFIER_URLS must be comma-separated http(s) URLs');
  if (cfg.attestaSeatAddress && !/^0x[0-9a-fA-F]{40}$/.test(cfg.attestaSeatAddress)) fail('ATTESTA_SEAT_ADDRESS must be a 0x address');
  if (cfg.verifierKeys.some((k) => !key.test(k))) fail('VERIFIER_KEYS must be comma-separated 0x private keys (64 hex characters each)');
  const vl = cfg.verifierLink;
  if (vl.mode === 'log') {
    if (!Number.isInteger(vl.marketId) || vl.marketId < 1) fail('ATTESTA_VERIFIER_MARKET_ID must be the marketplace id from registerMarketplace (a whole number >= 1)');
    if (!vl.signer) fail('ATTESTA_VERIFIER_SIGNER is required when ATTESTA_VERIFIER_MODE=log');
    if (vl.signer.trim() === 'env' && !NETWORK.testnet) fail('ATTESTA_VERIFIER_SIGNER=env is for CHAIN_NETWORK=robinhood-testnet only; mainnet signs through Turnkey or AWS KMS');
  }
  if (!/^https?:\/\/\S+$/.test(vl.rpcUrl)) fail('ATTESTA_VERIFIER_RPC_URL must be an http(s) URL');
  if (!Number.isFinite(vl.since)) fail('ATTESTA_VERIFIER_SINCE must be an ISO time such as 2026-12-13T00:00:00Z');
  if (vl.privateKey && !key.test(vl.privateKey)) fail('ATTESTA_VERIFIER_PRIVATE_KEY must be a 0x private key (64 hex characters)');
  for (const [k, v] of Object.entries({ EXECUTOR_SIGNER: cfg.executorSigner, EXECUTOR_SIGNER_PREV: cfg.executorSignerPrev, X402_FACILITATOR_SIGNER: cfg.x402.facilitatorSigner, ATTESTA_VERIFIER_SIGNER: vl.signer })) {
    try {
      parseSignerSpec(k, v);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  for (const [k, v] of Object.entries({ EXECUTOR_PRIVATE_KEY: cfg.executorPrivateKey, EXECUTOR_PREV_PRIVATE_KEY: cfg.executorPrevPrivateKey, X402_FACILITATOR_PRIVATE_KEY: cfg.x402.facilitatorKey, AKASH_AGENT_KEY: cfg.akash.agentKey })) {
    if (v && !key.test(v)) fail(`${k} must be a 0x private key (64 hex characters)`);
  }
  return cfg;
}
