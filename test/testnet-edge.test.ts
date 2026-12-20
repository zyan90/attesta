// TESTNET_LOCAL_UNTRUSTED_EDGE lets a local testnet run go without Cloudflare (no trusted country), and
// is refused on mainnet, where live modes keep requiring TRUSTED_EDGE=cloudflare and a trusted country.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

test('the untrusted-edge switch is refused on mainnet', () => {
  assert.throws(() => loadConfig({ TESTNET_LOCAL_UNTRUSTED_EDGE: 'true' } as any), /robinhood-testnet only; never on mainnet/);
  assert.equal(loadConfig({} as any).testnetUntrustedEdge, false);
});

test('on testnet it lifts the Cloudflare requirement and the unknown-country block, nothing else', () => {
  const k = (b: string) => `0x${b.repeat(32)}`;
  const script = `
    const { createApp } = await import('./src/app.ts');
    const { privateKeyToAccount } = await import('viem/accounts');
    const cfg = { bullMode: 'fake', x402: { mode: 'http', facilitatorSigner: 'env', facilitatorKey: '${k('31')}' }, allowEnvSigner: true, treasuryAddress: privateKeyToAccount('${k('41')}').address, sanctionsYenteUrl: 'https://yente.example', blockedCountries: ['KP'], databaseUrl: 'postgres://u@h/x', trustedEdge: 'none', akash: { mode: 'off' } };
    const out = {};
    try { createApp({ dbPath: ':memory:', cfg }); out.without = 'started'; } catch (e) { out.without = e.message; }
    const app = createApp({ dbPath: ':memory:', cfg: { ...cfg, testnetUntrustedEdge: true } });
    out.strictGeo = app.market.strictGeo;
    out.blockedStill = (await app.market.screenBuyer(privateKeyToAccount('${k('51')}').address, 'KP').catch(() => ({ geoBlocked: 'err' }))).geoBlocked;
    app.store.close();
    console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8', env: { ...process.env, CHAIN_NETWORK: 'robinhood-testnet', USDG_ADDRESS: '0x' + '12'.repeat(20), TEST_DATABASE_URL: '' }, timeout: 60_000 }); // in-memory SQLite, even in the Postgres test run
  const line = r.stdout.trim().split('\n').at(-1) ?? '';
  assert.ok(line.startsWith('{'), r.stderr || r.stdout);
  const out = JSON.parse(line);
  assert.match(out.without, /TRUSTED_EDGE=cloudflare/, 'without the switch, testnet x402 http still needs Cloudflare');
  assert.equal(out.strictGeo, false, 'no trusted country is not a block on this local run');
  assert.equal(out.blockedStill, true, 'a known blocked country is still blocked');
});

test('preflight on a local testnet run: Bull pins skipped (no testnet Bull), the edge switch is a warning', () => {
  const r = spawnSync(process.execPath, ['scripts/preflight.ts'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, CHAIN_NETWORK: 'robinhood-testnet', USDG_ADDRESS: '0x' + '12'.repeat(20), BULL_MODE: 'fake', X402_MODE: 'off', TESTNET_LOCAL_UNTRUSTED_EDGE: 'true', ROBINHOOD_RPC_URL: 'http://127.0.0.1:9', BULL_API_BASE: 'http://127.0.0.1:9', SANCTIONS_LIST_URL: 'http://127.0.0.1:9/SDN.CSV', DATABASE_URL: '', INDEXER_URL: '' },
  });
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /SKIP\s+Timotheia contract pins\s+Timotheia has no robinhood-testnet deployment/);
  assert.match(out, /WARN\s+trusted edge\s+TESTNET_LOCAL_UNTRUSTED_EDGE/);
  assert.doesNotMatch(out, /FAIL\s+trusted edge/);
});
