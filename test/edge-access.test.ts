// Live mode behind Cloudflare: requests that bypass Cloudflare (e.g. the *.up.railway.app host) are
// refused, health stays reachable for Railway's check; Vercel preview origins match a CORS pattern; and
// `preflight -- --railway` lists missing variables per service without printing any value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { buildApi, corsAllowed } from '../src/api/server.ts';
import { loadConfig } from '../src/config.ts';
import { memoryStore } from '../src/lib/store.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { RAILWAY_SERVICES, missingVars } from '../scripts/railway-services.ts';
import { VAULT_CFG, turnkey } from './vaultkeys.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const k = (b: string) => `0x${b.repeat(32)}`;
const CF = '104.16.0.1'; // in Cloudflare's 104.16.0.0/13

async function serve(cfg: Record<string, unknown>) {
  const store = memoryStore();
  const app = createApp({ store, cfg: { bullMode: 'fake', akash: { mode: 'off' }, edgeClientIpHeader: 'x-real-ip', ...cfg } as any });
  const server = buildApi(app.market, app.fakeBull, app.x402, app.x402Chain).server();
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string, ip: string) => fetch(url + path, { headers: { 'x-real-ip': ip } });
  return { get, close: () => new Promise<void>((ok) => server.close(() => (store.close(), ok()))) };
}
const liveX402 = { x402: { mode: 'http', facilitatorSigner: turnkey(signerFromKey(k('31')).address) }, ...VAULT_CFG, treasuryAddress: signerFromKey(k('41')).address, databaseUrl: 'postgres://unused@localhost/x', blockedCountries: ['KP'], trustedEdge: 'cloudflare' };

test('live mode refuses requests that did not come through Cloudflare; health stays reachable', async () => {
  const s = await serve(liveX402);
  try {
    const direct = await s.get('/v1/skus', '8.8.8.8');
    assert.equal(direct.status, 403);
    assert.equal(((await direct.json()) as any).error.code, 'direct_access_refused');
    assert.equal((await s.get('/x402/v1/quotes', '8.8.8.8')).status, 403, 'paid routes too');
    assert.equal((await s.get('/v1/health', '8.8.8.8')).status, 200, "Railway's health check is not behind Cloudflare");
    assert.equal((await s.get('/v1/skus', CF)).status, 200, 'via Cloudflare');
  } finally {
    await s.close();
  }
});

test('fake mode (the current demo deployment) is not gated, even with TRUSTED_EDGE=cloudflare', async () => {
  const s = await serve({ trustedEdge: 'cloudflare' });
  try {
    assert.equal((await s.get('/v1/skus', '8.8.8.8')).status, 200);
  } finally {
    await s.close();
  }
});

test('CORS: exact origins and one-* Vercel preview patterns (no dots, no other domains)', () => {
  const allow = ['https://app.attesta.example', 'https://attesta-*-team.vercel.app'];
  assert.equal(corsAllowed('https://app.attesta.example', allow), true);
  assert.equal(corsAllowed('https://attesta-git-feat-x-team.vercel.app', allow), true);
  assert.equal(corsAllowed('https://attesta-abc123-team.vercel.app/', allow), true);
  for (const bad of ['https://evil-team.vercel.app', 'https://attesta-a.b-team.vercel.app', 'https://attesta-x-team.vercel.app.evil.com', 'http://attesta-x-team.vercel.app', 'https://attesta--team.vercel.app.x']) assert.equal(corsAllowed(bad, allow), false, bad);
  assert.equal(loadConfig({ CORS_ORIGINS: 'https://app.attesta.example,https://attesta-*-team.vercel.app' } as any).corsOrigins.length, 2);
  assert.throws(() => loadConfig({ CORS_ORIGINS: 'https://*.vercel.app' } as any), /CORS_ORIGINS/);
  assert.throws(() => loadConfig({ CORS_ORIGINS: 'https://a*b*-team.vercel.app' } as any), /CORS_ORIGINS/);
});

test('railway variables: missing names per service; preflight --railway never prints values', () => {
  const api = Object.fromEntries(RAILWAY_SERVICES.attesta.vars.map((v) => [v.name, 'set']));
  assert.deepEqual(missingVars('attesta', { ...api, EXECUTOR_SIGNER: 'turnkey:o:0x' + '1'.repeat(40) }), ['TURNKEY_API_PUBLIC_KEY', 'TURNKEY_API_PRIVATE_KEY']);
  assert.deepEqual(missingVars('attesta-indexer', {}), ['PONDER_RPC_URL_4663', 'DATABASE_URL', 'DATABASE_SCHEMA']);
  const SECRET = 'very-secret-verifier-key-value';
  const r = spawnSync(process.execPath, ['scripts/preflight.ts', '--railway', '--service', 'verifier-0'], { cwd: root, encoding: 'utf8', env: { ...process.env, VERIFIER_SEAT: '0', VERIFIER_PRIVATE_KEY: SECRET, VERIFIER_TOKEN: '' }, timeout: 60_000 });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 1);
  assert.match(out, /FAIL\s+railway verifier-0\s+missing: VERIFIER_TOKEN/);
  assert.ok(!out.includes(SECRET), 'no value is printed');
});
