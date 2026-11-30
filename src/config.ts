// Product parameters. LOCKED values come from the build brief and must not be changed
// without a recorded product decision. PENDING values are defaults awaiting confirmation
// and can be overridden by env.

export const LOCKED = {
  chain: 'robinhood' as const,
  chainId: 4663,
  usdg: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
  skus: ['H100', 'H200'] as const,
  vramGb: { H100: 80, H200: 141 } as const,
  maxGpus: 8,
  trustClasses: ['aggregated', 'bonded_attested', 'confidential'] as const,
  takeBps: { default: 500, bondedDirect: 300 },
  maxJobUsdg: '1000', // until Bull is audited
  panel: { size: 3, threshold: 2 },
  // Pinned from https://www.bull.family/api/v1/trust (fetched 2026-11-30). Re-check before every release.
  bull: {
    escrow: '0xd961cA37e339E14e0D3478383a252E218fe7aa4a',
    agreement: '0x7AB58fAAe65eFCF0037635382cAA546EaC233DA6',
    stream: '0xF02aD48D7Ae63F17941E78AAF228C1450Db13891',
    createStreamSelector: '0x7257808e',
    approveSelector: '0x095ea7b3',
    sdkSha256: '6b43c5be3cce4a1f0ac3206f51488731744ba973ebf9d40d2ebcac19340638bf',
  },
};

const num = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : Number(v));
const str = (v: string | undefined, d: string) => (v === undefined || v === '' ? d : v);
const bool = (v: string | undefined, d: boolean) => (v === undefined || v === '' ? d : v === 'true' || v === '1');

export interface Config {
  port: number;
  dbPath: string;
  publicBaseUrl: string;
  bullMode: 'http' | 'fake';
  bullApiBase: string;
  bullPartnerRef: string;
  rpcUrl: string;
  executorPrivateKey: string;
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
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: num(env.PORT, 8787),
    dbPath: str(env.DB_PATH, './attesta.db'),
    publicBaseUrl: str(env.PUBLIC_BASE_URL, 'http://localhost:8787'),
    bullMode: env.BULL_MODE === 'http' ? 'http' : 'fake',
    bullApiBase: str(env.BULL_API_BASE, 'https://www.bull.family'),
    bullPartnerRef: str(env.BULL_PARTNER_REF, ''),
    rpcUrl: str(env.ROBINHOOD_RPC_URL, 'https://rpc.mainnet.chain.robinhood.com'),
    executorPrivateKey: str(env.EXECUTOR_PRIVATE_KEY, ''),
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
  };
}
