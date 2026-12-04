// EDGE_SHARED_SECRET: behind Cloudflare on Railway, x-real-ip is the end client's IP, so the Cloudflare
// IP-range check cannot work. With the secret set, a request came through Cloudflare only when the
// EDGE_SECRET_HEADER header (added by a Cloudflare Transform Rule) matches; the header is then removed.
// Without the secret the header means nothing and the IP-range check stays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { createApp } from '../src/app.ts';
import { buildApi } from '../src/api/server.ts';
import { loadConfig } from '../src/config.ts';
import { memoryStore } from '../src/lib/store.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { clientIp, requestCountry, viaCloudflare } from '../src/trust/screening.ts';
import { VAULT_CFG, turnkey } from './vaultkeys.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const k = (b: string) => `0x${b.repeat(32)}`;
const CF = '104.16.0.1'; // in Cloudflare's 104.16.0.0/13
const SECRET = 'edge-secret-0123456789-abcdefghijklmnop';
const HEADER = 'x-attesta-edge';
const withSecret = { edgeSharedSecret: SECRET, edgeSecretHeader: HEADER };

async function serve(cfg: Record<string, unknown>) {
  const store = memoryStore();
  const app = createApp({ store, cfg: { bullMode: 'fake', akash: { mode: 'off' }, edgeClientIpHeader: 'x-real-ip', ...cfg } as any });
  const server = buildApi(app.market, app.fakeBull, app.x402, app.x402Chain).server();
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string, headers: Record<string, string>) => fetch(url + path, { headers });
  return { get, close: () => new Promise<void>((ok) => server.close(() => (store.close(), ok()))) };
}
const liveX402 = { x402: { mode: 'http', facilitatorSigner: turnkey(signerFromKey(k('31')).address) }, ...VAULT_CFG, treasuryAddress: signerFromKey(k('41')).address, databaseUrl: 'postgres://unused@localhost/x', blockedCountries: ['KP'], trustedEdge: 'cloudflare' };

function fakeReq(headers: Record<string, string>, peer = '10.0.0.1') {
  const rawHeaders = Object.entries(headers).flat();
  return { headers: { ...headers }, rawHeaders, socket: { remoteAddress: peer } } as unknown as IncomingMessage;
}

test('secret set: a matching header is accepted, even though x-real-ip is the end client', async () => {
  const s = await serve({ ...liveX402, ...withSecret });
  try {
    assert.equal((await s.get('/v1/skus', { 'x-real-ip': '8.8.8.8', [HEADER]: SECRET })).status, 200);
    const h = (await (await s.get('/v1/health', { 'x-real-ip': '8.8.8.8', [HEADER]: SECRET, 'cf-ipcountry': 'DE' })).text());
    assert.equal(JSON.parse(h).edge.via_cloudflare, true);
    assert.equal(JSON.parse(h).edge.country, 'DE');
    assert.ok(!h.includes(SECRET), 'health never returns the secret');
  } finally {
    await s.close();
  }
});

test('secret set: a wrong or missing header is refused, and a Cloudflare IP alone is not enough', async () => {
  const s = await serve({ ...liveX402, ...withSecret });
  try {
    const tries: Record<string, string>[] = [{ 'x-real-ip': '8.8.8.8', [HEADER]: SECRET + 'x' }, { 'x-real-ip': '8.8.8.8', [HEADER]: 'short' }, { 'x-real-ip': '8.8.8.8' }, { 'x-real-ip': CF }];
    for (const headers of tries) {
      const r = await s.get('/v1/skus', headers);
      assert.equal(r.status, 403, JSON.stringify(headers));
      assert.equal(((await r.json()) as any).error.code, 'direct_access_refused');
    }
    const h = (await (await s.get('/v1/health', { 'x-real-ip': CF, [HEADER]: 'wrong', 'cf-ipcountry': 'DE' })).json()) as any;
    assert.equal(h.edge.via_cloudflare, false);
    assert.equal(h.edge.country, null);
  } finally {
    await s.close();
  }
});

test('secret set: CF-Connecting-IP and CF-IPCountry are trusted only with the matching header, which is then stripped', () => {
  const ok = fakeReq({ 'x-real-ip': '8.8.8.8', [HEADER]: SECRET, 'cf-connecting-ip': '1.2.3.4', 'cf-ipcountry': 'de' });
  assert.equal(requestCountry(ok, 'cloudflare', 'x-real-ip', withSecret), 'DE');
  assert.equal(ok.headers[HEADER], undefined, 'header removed after the check');
  assert.ok(!ok.rawHeaders.includes(SECRET), 'raw header removed too');
  assert.equal(clientIp(ok, 'cloudflare', 'x-real-ip', withSecret), '1.2.3.4', 'verdict remembered after stripping');
  assert.equal(viaCloudflare(ok, 'x-real-ip', withSecret), true);

  for (const h of [{ [HEADER]: 'nope' }, {}] as Record<string, string>[]) {
    const bad = fakeReq({ 'x-real-ip': CF, 'cf-connecting-ip': '1.2.3.4', 'cf-ipcountry': 'DE', ...h });
    assert.equal(requestCountry(bad, 'cloudflare', 'x-real-ip', withSecret), null);
    assert.equal(clientIp(bad, 'cloudflare', 'x-real-ip', withSecret), CF);
    assert.equal(bad.headers[HEADER], undefined);
  }
  // TRUSTED_EDGE=none still trusts nothing
  assert.equal(requestCountry(fakeReq({ [HEADER]: SECRET, 'cf-ipcountry': 'DE' }), 'none', '', withSecret), null);
});

test('secret unset: the header is ignored and the Cloudflare IP-range check stays', async () => {
  const req = fakeReq({ 'x-real-ip': '8.8.8.8', [HEADER]: SECRET, 'cf-ipcountry': 'DE', 'cf-connecting-ip': '1.2.3.4' });
  assert.equal(requestCountry(req, 'cloudflare', 'x-real-ip', { edgeSharedSecret: '', edgeSecretHeader: HEADER }), null);
  assert.equal(clientIp(req, 'cloudflare', 'x-real-ip'), '8.8.8.8');
  assert.equal(requestCountry(fakeReq({ 'x-real-ip': CF, 'cf-ipcountry': 'DE' }), 'cloudflare', 'x-real-ip', { edgeSharedSecret: '' }), 'DE');

  const s = await serve(liveX402);
  try {
    assert.equal((await s.get('/v1/skus', { 'x-real-ip': '8.8.8.8', [HEADER]: SECRET })).status, 403);
    assert.equal((await s.get('/v1/skus', { 'x-real-ip': CF })).status, 200);
  } finally {
    await s.close();
  }
});

test('config: EDGE_SHARED_SECRET is 32+ characters when set; EDGE_SECRET_HEADER defaults to x-attesta-edge', () => {
  const c = loadConfig({} as any);
  assert.equal(c.edgeSharedSecret, '');
  assert.equal(c.edgeSecretHeader, 'x-attesta-edge');
  assert.equal(loadConfig({ EDGE_SHARED_SECRET: SECRET, EDGE_SECRET_HEADER: 'X-My-Edge' } as any).edgeSecretHeader, 'x-my-edge');
  assert.throws(() => loadConfig({ EDGE_SHARED_SECRET: 'x'.repeat(31) } as any), (e: Error) => /EDGE_SHARED_SECRET must be at least 32/.test(e.message) && !e.message.includes('x'.repeat(31)));
  assert.throws(() => loadConfig({ EDGE_SECRET_HEADER: 'bad header' } as any), /EDGE_SECRET_HEADER/);
});

test('preflight trusted edge on Railway: PASS with EDGE_SHARED_SECRET, WARN with only the IP-range check; the secret is never printed', () => {
  const run = (extra: Record<string, string>) => {
    const r = spawnSync(process.execPath, ['scripts/preflight.ts'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, RAILWAY_PROJECT_ID: 'p', TRUSTED_EDGE: 'cloudflare', EDGE_CLIENT_IP_HEADER: 'x-real-ip', BULL_MODE: 'fake', X402_MODE: 'off', ROBINHOOD_RPC_URL: 'http://127.0.0.1:9', BULL_API_BASE: 'http://127.0.0.1:9', SANCTIONS_LIST_URL: 'http://127.0.0.1:9/SDN.CSV', DATABASE_URL: '', INDEXER_URL: '', EDGE_SHARED_SECRET: '', ...extra },
    });
    return `${r.stdout}${r.stderr}`;
  };
  const withIt = run({ EDGE_SHARED_SECRET: SECRET });
  assert.match(withIt, /PASS\s+trusted edge\s+cloudflare; verified by the shared-secret header x-attesta-edge/);
  assert.ok(!withIt.includes(SECRET), 'secret not printed');
  assert.match(run({}), /WARN\s+trusted edge\s+only the Cloudflare IP-range check is in use/);
});
