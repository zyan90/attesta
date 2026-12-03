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
