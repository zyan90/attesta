// The Railway services of a live deployment and the variables each one needs (names only; values live in
// Railway, secrets sealed). Used by `npm run preflight -- --railway` and mirrored in docs/railway.md.
//
//   attesta           API, public behind Cloudflare      node src/main.ts            railway.toml
//   attesta-worker    worker, private, opens no port     node src/worker-main.ts     railway.worker.toml
//   attesta-indexer   Ponder index, private              Dockerfile.indexer          railway.indexer.toml
//   verifier-0        Attesta's verifier seat, private   node daemons/verifier.ts    railway.verifier.toml
//   Postgres          Railway plugin                     -                           -
// Seats 1 and 2 are run by independent operators outside this project (their URLs and addresses go in VERIFIER_URLS).

export type RailwayService = 'attesta' | 'attesta-worker' | 'attesta-indexer' | 'verifier-0';

export interface VarSpec {
  name: string;
  /** What to set in Railway: a literal, a reference such as ${{Postgres.DATABASE_URL}}, or a description. */
  value: string;
  sealed?: boolean;
}

/** Variables both the API and the worker need (the same boot checks run in both). */
const MONEY: VarSpec[] = [
  { name: 'BULL_MODE', value: 'http' },
  { name: 'DATABASE_URL', value: '${{Postgres.DATABASE_URL}}' },
  { name: 'ROBINHOOD_RPC_URL', value: 'a dedicated mainnet RPC (Alchemy)', sealed: true },
  { name: 'EXECUTOR_SIGNER', value: 'turnkey:<organizationId>:<0xwalletAccount> (docs/keys.md)' },
  { name: 'TREASURY_ADDRESS', value: '0x... (receives fees; a wallet Attesta controls)' },
  { name: 'VERIFIER_URLS', value: 'seat 0,1,2 URLs, e.g. http://${{verifier-0.RAILWAY_PRIVATE_DOMAIN}}:8081,<seat 1 URL>,<seat 2 URL>' },
  { name: 'ATTESTA_SEAT_ADDRESS', value: 'the address verifier-0 prints at start-up' },
  { name: 'VERIFIER_TOKEN', value: '${{shared.VERIFIER_TOKEN}} (24+ random characters)', sealed: true },
  { name: 'INDEXER_URL', value: 'http://${{attesta-indexer.RAILWAY_PRIVATE_DOMAIN}}:42069' },
  { name: 'TRUSTED_EDGE', value: 'cloudflare' },
  { name: 'BLOCKED_COUNTRIES', value: 'ISO codes from counsel, e.g. KP,IR,SY,CU' },
];

export const RAILWAY_SERVICES: Record<RailwayService, { role: string; start: string; publicDomain: boolean; vars: VarSpec[] }> = {
  attesta: {
    role: 'API (REST, MCP, x402)',
    start: 'node src/main.ts (Dockerfile, railway.toml)',
    publicDomain: true,
    vars: [
      ...MONEY,
      { name: 'EDGE_CLIENT_IP_HEADER', value: 'x-real-ip' },
      { name: 'CORS_ORIGINS', value: 'https://<app domain>,https://<vercel project>-*-<vercel team>.vercel.app' },
    ],
  },
  'attesta-worker': {
    role: 'worker (ticks, pauses, settlement); leader lease, 1-2 replicas',
    start: 'node src/worker-main.ts (railway.worker.toml)',
    publicDomain: false,
    vars: MONEY,
  },
  'attesta-indexer': {
    role: 'Ponder index of the pinned Bull contracts',
    start: 'Dockerfile.indexer (railway.indexer.toml)',
    publicDomain: false,
    vars: [
      { name: 'PONDER_RPC_URL_4663', value: 'a dedicated mainnet RPC with eth_getLogs (Alchemy)', sealed: true },
      { name: 'DATABASE_URL', value: '${{Postgres.DATABASE_URL}}' },
      { name: 'DATABASE_SCHEMA', value: 'attesta_indexer' },
    ],
  },
  'verifier-0': {
    role: "Attesta's disclosed verifier seat",
    start: 'node daemons/verifier.ts (same Dockerfile as the API, railway.verifier.toml)',
    publicDomain: false,
    vars: [
      { name: 'VERIFIER_SEAT', value: '0' },
      { name: 'VERIFIER_PRIVATE_KEY', value: "this seat's own persistent key", sealed: true },
      { name: 'VERIFIER_TOKEN', value: '${{shared.VERIFIER_TOKEN}}', sealed: true },
    ],
  },
};

/** Extra variables a signer setting needs (Turnkey or AWS KMS credentials). */
export function signerVars(spec: string | undefined): string[] {
  if (spec?.startsWith('turnkey:')) return ['TURNKEY_API_PUBLIC_KEY', 'TURNKEY_API_PRIVATE_KEY'];
  if (spec?.startsWith('aws-kms:')) return ['AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'];
  return [];
}

/** Names this service needs that are missing (or empty) in `env`. Never reads more than presence. */
export function missingVars(service: RailwayService, env: Record<string, string | undefined>): string[] {
  const need = RAILWAY_SERVICES[service].vars.map((v) => v.name);
  if (service === 'attesta' || service === 'attesta-worker') {
    need.push(...signerVars(env.EXECUTOR_SIGNER));
    if (env.X402_MODE === 'http') need.push('X402_FACILITATOR_SIGNER', ...signerVars(env.X402_FACILITATOR_SIGNER));
  }
  return [...new Set(need)].filter((n) => !env[n] || !String(env[n]).trim());
}

/** Map Railway's RAILWAY_SERVICE_NAME (or a --service argument) to a known service. */
export function serviceFromName(name: string | undefined): RailwayService | null {
  return name && name in RAILWAY_SERVICES ? (name as RailwayService) : null;
}
