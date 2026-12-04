// Preflight with a production-shaped env (BULL_MODE=http on chain 4663) must fail loudly on every dummy or
// default value: a wildcard CORS origin, no geo policy, env-var signing keys, simulated Akash supply and a
// placeholder Akash payout wallet. Network checks point at a closed local port so the test is offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const closed = 'http://127.0.0.1:9';
const offline = { ROBINHOOD_RPC_URL: closed, BULL_API_BASE: closed, SANCTIONS_LIST_URL: `${closed}/SDN.CSV`, INDEXER_URL: '', DATABASE_URL: '', CHAIN_NETWORK: 'robinhood' };

function preflight(env: Record<string, string>) {
  const r = spawnSync(process.execPath, ['scripts/preflight.ts'], { cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...offline, ...env } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('production-shaped preflight fails on each dummy or default value', () => {
  const r = preflight({
    BULL_MODE: 'http',
    X402_MODE: 'off',
    AKASH_MODE: 'fake',
    CORS_ORIGINS: '*',
    BLOCKED_COUNTRIES: '',
    EXECUTOR_SIGNER: 'env',
    TREASURY_ADDRESS: '',
    TRUSTED_EDGE: 'cloudflare',
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /FAIL\s+CORS_ORIGINS\s+CORS_ORIGINS=\* is refused/);
  assert.match(r.out, /FAIL\s+Akash supply\s+AKASH_MODE=fake with BULL_MODE=http/);
  assert.match(r.out, /FAIL\s+geo policy\s+BLOCKED_COUNTRIES is empty/);
  assert.match(r.out, /FAIL\s+executor signer.*EXECUTOR_SIGNER=env is refused/);
  assert.match(r.out, /FAIL\s+treasury address/);
});

test('real Akash with the default placeholder payout wallet fails preflight', () => {
  const r = preflight({ BULL_MODE: 'fake', X402_MODE: 'off', AKASH_MODE: 'http', AKASH_PAYOUT_ADDRESS: '' });
  assert.match(r.out, /FAIL\s+Akash settlement wallet\s+AKASH_PAYOUT_ADDRESS missing/);
});

test('boot refuses simulated Akash with real Bull, and real Akash with the placeholder payout', () => {
  const base = { databaseUrl: 'postgres://u@h/x', trustedEdge: 'cloudflare', blockedCountries: ['KP'] };
  assert.throws(() => createApp({ dbPath: ':memory:', cfg: { ...base, bullMode: 'http', akash: { mode: 'fake' } } as any }), /AKASH_MODE=fake cannot run with BULL_MODE=http/);
  assert.throws(() => createApp({ dbPath: ':memory:', cfg: { akash: { mode: 'http', payoutAddress: '0x000000000000000000000000000000000000A4A5', agentKey: `0x${'11'.repeat(32)}` } } as any }), /AKASH_PAYOUT_ADDRESS/);
});

// The launch env: one hot wallet as the executor (SIGNER_MODE=env), Akash as the only supply, direct
// providers and confidential off. Offline, every configuration row must pass; the only blockers left are
// rows that reach a network service. A full exit 0 needs the real services (railway run npm run preflight).
const NETWORK_ROWS = new Set([
  'RPC reachable',
  'contract checks',
  'Postgres (DATABASE_URL)',
  'executor gas balance',
  'verifier seats (2-of-3)',
  'Bull contract pins',
  'indexer',
  'Bull API',
  'Akash Console API',
  'sanctions list (OFAC SDN)',
]);
const launchEnv = {
  BULL_MODE: 'http',
  X402_MODE: 'off',
  SIGNER_MODE: 'env',
  HOT_WALLET_PRIVATE_KEY: `0x${'5a'.repeat(32)}`,
  HOT_WALLET_MAX_USDG: '500',
  AKASH_MODE: 'http',
  AKASH_API_KEY: 'test-akash-key',
  AKASH_API_BASE: closed,
  AKASH_AGENT_KEY: `0x${'6b'.repeat(32)}`,
  AKASH_ACT_USD: '1',
  AKASH_PAYOUT_ADDRESS: '0x4444444444444444444444444444444444444444',
  AKASH_BOND_AGREEMENT_ID: '17',
  DATABASE_URL: 'postgres://attesta:unused@127.0.0.1:9/attesta',
  CORS_ORIGINS: 'https://attesta8.vercel.app',
  BLOCKED_COUNTRIES: 'KP,IR,SY,CU',
  TREASURY_ADDRESS: '0x2222222222222222222222222222222222222222',
  TRUSTED_EDGE: 'cloudflare',
  EDGE_CLIENT_IP_HEADER: 'x-real-ip',
  VERIFIER_URLS: `${closed},${closed},${closed}`,
  ATTESTA_SEAT_ADDRESS: '0x3333333333333333333333333333333333333333',
  VERIFIER_TOKEN: 'test-verifier-token-0123456789',
  INDEXER_URL: closed,
};
const rowsOf = (out: string) => [...out.matchAll(/^(PASS|FAIL|WARN|SKIP)\s{2}(.+?)\s{2,}/gm)].map((m) => ({ status: m[1], name: m[2]!.trim() }));

test('launch env: every configuration row passes, the env signer only warns, only network rows are left', () => {
  const r = preflight(launchEnv);
  const rows = rowsOf(r.out);
  const has = (status: string, name: string) => assert.ok(rows.some((x) => x.status === status && x.name === name), `${status} ${name}\n${r.out}`);
  for (const name of ['executor signer (stream arbiter)', 'treasury address', 'Akash settlement wallet', 'AKASH_ACT_USD', 'Akash account-level bond', 'CORS_ORIGINS', 'geo policy', 'trusted edge', 'launch tiers']) has('PASS', name);
  has('WARN', 'env signer in use');
  assert.match(r.out, /launch tiers\s+open: aggregated \(direct providers off\), confidential off/);
  const blockers = rows.filter((x) => x.status === 'FAIL').map((x) => x.name);
  assert.deepEqual(blockers.filter((n) => !NETWORK_ROWS.has(n)), [], `non-network blockers:\n${r.out}`);
});

test('launch env without AKASH_PAYOUT_ADDRESS, without BLOCKED_COUNTRIES, or without Akash fails', () => {
  assert.match(preflight({ ...launchEnv, AKASH_PAYOUT_ADDRESS: '' }).out, /FAIL\s+Akash settlement wallet\s+AKASH_PAYOUT_ADDRESS missing/);
  assert.match(preflight({ ...launchEnv, BLOCKED_COUNTRIES: '' }).out, /FAIL\s+geo policy/);
  assert.match(preflight({ ...launchEnv, AKASH_MODE: 'off' }).out, /FAIL\s+launch supply\s+AKASH_MODE=off with DIRECT_PROVIDERS_ENABLED=false/);
});
