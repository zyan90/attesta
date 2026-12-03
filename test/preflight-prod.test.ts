// Preflight with a production-shaped env (BULL_MODE=http on chain 4663) must pass every configuration row with
// real-shaped values, and fail loudly on every dummy or
// default value: a wildcard CORS origin, no geo policy, env-var signing keys, simulated Akash supply and a
// placeholder Akash payout wallet. Network checks point at a closed local port so the test is offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createECDH } from 'node:crypto';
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

// The positive case. A full exit 0 needs the real services (mainnet RPC, Bull's trust API, Turnkey, the three
// verifier seats, the indexer, OFAC, NRAS): run `railway run npm run preflight` for that. Offline, with
// production-shaped values, every configuration row must PASS and the only blockers left must be rows that
// reach a network service.
const NETWORK_ROWS = new Set([
  'RPC reachable',
  'contract checks',
  'executor gas balance',
  'Postgres (DATABASE_URL)',
  'verifier seats (2-of-3)',
  'Bull contract pins',
  'indexer',
  'Bull API',
  'GPU attestation (NVIDIA NRAS)',
  'sanctions list (OFAC SDN)',
  'sanctions screening (yente)',
]);

test('production-shaped values: every configuration row passes; only network reachability is left', () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const r = preflight({
    BULL_MODE: 'http',
    X402_MODE: 'off',
    AKASH_MODE: 'off',
    DATABASE_URL: 'postgres://attesta:unused@127.0.0.1:9/attesta',
    CORS_ORIGINS: 'https://attesta8.vercel.app',
    BLOCKED_COUNTRIES: 'KP,IR,SY,CU',
    EXECUTOR_SIGNER: 'turnkey:org-0000:0x1111111111111111111111111111111111111111',
    TURNKEY_API_PUBLIC_KEY: ecdh.getPublicKey('hex', 'compressed'),
    TURNKEY_API_PRIVATE_KEY: ecdh.getPrivateKey('hex').padStart(64, '0'),
    TREASURY_ADDRESS: '0x2222222222222222222222222222222222222222',
    TRUSTED_EDGE: 'cloudflare',
    EDGE_CLIENT_IP_HEADER: 'x-real-ip',
    VERIFIER_URLS: `${closed},${closed},${closed}`,
    ATTESTA_SEAT_ADDRESS: '0x3333333333333333333333333333333333333333',
    VERIFIER_TOKEN: 'test-verifier-token-0123456789',
    INDEXER_URL: closed,
    GPU_ATTESTATION: 'nras',
    NRAS_GPU_URL: 'https://127.0.0.1:9/v3/attest/gpu',
  });
  const rows = [...r.out.matchAll(/^(PASS|FAIL|WARN|SKIP)\s{2}(.+?)\s{2,}/gm)].map((m) => ({ status: m[1], name: m[2]!.trim() }));
  const pass = (name: string) => assert.ok(rows.some((x) => x.name === name && x.status === 'PASS'), `${name} should PASS\n${r.out}`);
  for (const name of ['executor signer (stream arbiter)', 'treasury address', 'CORS_ORIGINS', 'geo policy', 'trusted edge']) pass(name);
  const blockers = rows.filter((x) => x.status === 'FAIL').map((x) => x.name);
  assert.deepEqual(blockers.filter((n) => !NETWORK_ROWS.has(n)), [], `non-network blockers:\n${r.out}`);
  assert.ok(!/Akash supply|CORS_ORIGINS=\*|BLOCKED_COUNTRIES is empty|EXECUTOR_SIGNER=env/.test(r.out));
});
