// Fail-closed sanctions screening (yente + denylist) and Cloudflare-trusted geo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import { createClient } from '../src/sdk/client.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { VAULT_CFG, turnkey } from './vaultkeys.ts';
import { DenylistSource, LayeredSource, geoBlocked, requestCountry, screenWallet } from '../src/trust/screening.ts';
import { YenteSource } from '../src/trust/yente.ts';
import { inCidr, isCloudflareIp } from '../src/trust/cloudflare-ips.ts';
import { world, type World } from './helpers.ts';

const W = '0x1111111111111111111111111111111111111111';
const CF_IP = '104.16.0.1'; // inside 104.16.0.0/13
const req = (headers: Record<string, string>, peer = '127.0.0.1') => ({ headers, socket: { remoteAddress: peer } }) as any;

// ---- yente
const yenteFetch = (handler: (url: string, init: any) => Promise<Response>) => handler as unknown as typeof fetch;
const ok = (results: unknown[]) => new Response(JSON.stringify({ responses: { w: { status: 200, results, total: { value: results.length } } }, limit: 5 }), { status: 200 });

test('yente: sends a CryptoWallet publicKey match with the ApiKey header', async () => {
  let seen: any;
  const y = new YenteSource({ url: 'https://yente.example/', apiKey: 'k1', fetch: yenteFetch(async (url, init) => ((seen = { url, init }), ok([]))) });
  assert.equal(await y.isSanctioned(W), false);
  assert.equal(seen.url, 'https://yente.example/match/sanctions');
  assert.equal(seen.init.headers.authorization, 'ApiKey k1');
  assert.deepEqual(JSON.parse(seen.init.body), { queries: { w: { schema: 'CryptoWallet', properties: { publicKey: [W] } } } });
});

test('yente: a match or an exact publicKey listing is a hit', async () => {
  const hitByFlag = new YenteSource({ url: 'https://y.example', fetch: yenteFetch(async () => ok([{ id: 'x', schema: 'CryptoWallet', match: true, properties: {} }])) });
  const hitByKey = new YenteSource({ url: 'https://y.example', fetch: yenteFetch(async () => ok([{ id: 'x', schema: 'CryptoWallet', match: false, properties: { publicKey: [W.toUpperCase().replace('0X', '0x')] } }])) });
  const near = new YenteSource({ url: 'https://y.example', fetch: yenteFetch(async () => ok([{ id: 'x', schema: 'CryptoWallet', match: false, score: 0.4, properties: { publicKey: ['0x2222222222222222222222222222222222222222'] } }])) });
  assert.equal(await hitByFlag.isSanctioned(W), true);
  assert.equal(await hitByKey.isSanctioned(W), true);
  assert.equal(await near.isSanctioned(W), false);
});

test('yente timeout blocks (fail closed)', async () => {
  const hang = yenteFetch(
    (_url, init) =>
      new Promise((_r, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      }),
  );
  const y = new YenteSource({ url: 'https://y.example', timeoutMs: 50, fetch: hang });
  const t0 = Date.now();
  assert.equal(await screenWallet(y, W), true);
  assert.ok(Date.now() - t0 < 2000, 'the timeout is enforced');
});

test('yente errors and malformed answers block (fail closed)', async () => {
  for (const f of [async () => new Response('down', { status: 503 }), async () => new Response('{}', { status: 200 }), async () => new Response('not json', { status: 200 }), async () => Promise.reject(new Error('ECONNREFUSED'))]) {
    assert.equal(await screenWallet(new YenteSource({ url: 'https://y.example', fetch: yenteFetch(f) }), W), true);
  }
});

test('denylist hit blocks, even when yente says clean or is down', async () => {
  const clean = new YenteSource({ url: 'https://y.example', fetch: yenteFetch(async () => ok([])) });
  const down = new YenteSource({ url: 'https://y.example', fetch: yenteFetch(async () => new Response('', { status: 500 })) });
  assert.equal(await screenWallet(new LayeredSource(new DenylistSource([W.toUpperCase().replace('0X', '0x')]), clean), W), true);
  assert.equal(await screenWallet(new LayeredSource(new DenylistSource([W]), down), W), true);
  assert.equal(await screenWallet(new LayeredSource(new DenylistSource([]), clean), W), false);
  assert.equal(await screenWallet(new LayeredSource(new DenylistSource([]), down), W), true);
});

test('screening cache keeps answers briefly and never caches errors', async () => {
  let calls = 0;
  let fail = true;
  const y = new YenteSource({ url: 'https://y.example', fetch: yenteFetch(async () => (calls++, fail ? new Response('', { status: 500 }) : ok([]))) });
  let now = 0;
  const s = new LayeredSource(new DenylistSource([]), y, () => now, 1000);
  assert.equal(await screenWallet(s, W), true);
  fail = false;
  assert.equal(await screenWallet(s, W), false, 'an error is not cached');
  assert.equal(await screenWallet(s, W), false);
  assert.equal(calls, 2, 'a clean answer is cached');
  now = 2000;
  await screenWallet(s, W);
  assert.equal(calls, 3, 'the cache expires');
});

// ---- geo
test('Cloudflare ranges: v4, v6 and IPv4-mapped addresses', () => {
  assert.ok(isCloudflareIp('104.16.0.1'));
  assert.ok(isCloudflareIp('::ffff:173.245.48.9'));
  assert.ok(isCloudflareIp('2606:4700::6810:84e5'));
  assert.ok(!isCloudflareIp('127.0.0.1'));
  assert.ok(!isCloudflareIp('8.8.8.8'));
  assert.ok(!isCloudflareIp('2001:db8::1'));
  assert.ok(!isCloudflareIp('not-an-ip'));
  assert.ok(!isCloudflareIp(undefined));
  assert.ok(inCidr('10.1.2.3', '10.0.0.0/8') && !inCidr('11.0.0.1', '10.0.0.0/8'));
});

test('spoofed x-country-code and vercel headers are ignored', () => {
  assert.equal(requestCountry(req({ 'x-country-code': 'US' }, CF_IP), 'cloudflare'), null);
  assert.equal(requestCountry(req({ 'x-vercel-ip-country': 'US' }, CF_IP), 'cloudflare'), null);
});

test('CF-IPCountry is trusted only from a Cloudflare IP, and only with TRUSTED_EDGE=cloudflare', () => {
  assert.equal(requestCountry(req({ 'cf-ipcountry': 'us' }, CF_IP), 'cloudflare'), 'US');
  assert.equal(requestCountry(req({ 'cf-ipcountry': 'US' }, '8.8.8.8'), 'cloudflare'), null, 'non-Cloudflare peer');
  assert.equal(requestCountry(req({ 'cf-ipcountry': 'US' }, CF_IP), 'none'), null, 'edge not trusted');
  // behind a platform proxy (Railway): the connecting IP comes from the configured header only
  assert.equal(requestCountry(req({ 'cf-ipcountry': 'US', 'x-real-ip': CF_IP }, '10.0.0.5'), 'cloudflare', 'x-real-ip'), 'US');
  assert.equal(requestCountry(req({ 'cf-ipcountry': 'US', 'x-real-ip': '8.8.8.8' }, CF_IP), 'cloudflare', 'x-real-ip'), null);
  assert.equal(requestCountry(req({ 'cf-ipcountry': 'US', 'x-forwarded-for': CF_IP }, '10.0.0.5'), 'cloudflare', 'x-real-ip'), null);
});

test('XX, T1 and malformed countries count as no country', () => {
  for (const c of ['XX', 'T1', 'USA', '', '1']) assert.equal(requestCountry(req({ 'cf-ipcountry': c }, CF_IP), 'cloudflare'), null, c);
});

test('geo decision: blocked list, and missing country blocked only when strict (live)', () => {
  assert.equal(geoBlocked('KP', ['KP'], false), true);
  assert.equal(geoBlocked('US', ['KP'], true), false);
  assert.equal(geoBlocked(null, ['KP'], true), true);
  assert.equal(geoBlocked(null, ['KP'], false), false);
});

// ---- end to end over HTTP (fake money, real API)
async function previewWith(w: World, headers: Record<string, string>) {
  const f: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), ...headers } });
  const c = createClient({ baseUrl: w.url, fetch: f });
  const s = signerFromKey(undefined, { allowEphemeral: true });
  const ch = await c.auth.challenge(s.address, 'buyer');
  await c.auth.login(ch.nonce, await s.signText(ch.message));
  const q: any = await c.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
  return (await c.spend.preview({ action: 'launch', quote_id: q.quote_id })) as any;
}
const geoDenied = (pv: any) => pv.denials.some((d: string) => d.startsWith('geo_blocked'));

test('API: a spoofed x-country-code or a CF header from a non-Cloudflare IP never decides geo', async () => {
  const w = await world({ blockedCountries: ['KP'], trustedEdge: 'cloudflare' });
  try {
    await w.addProvider();
    assert.equal(geoDenied(await previewWith(w, { 'x-country-code': 'KP' })), false, 'x-country-code ignored');
    assert.equal(geoDenied(await previewWith(w, { 'cf-ipcountry': 'KP' })), false, 'CF header from 127.0.0.1 ignored');
    w.app.cfg.edgeClientIpHeader = 'x-real-ip';
    assert.equal(geoDenied(await previewWith(w, { 'cf-ipcountry': 'KP', 'x-real-ip': CF_IP })), true, 'a Cloudflare-sourced country is enforced');
  } finally {
    await w.close();
  }
});

test('API: in live mode a request without a trusted country is blocked', async () => {
  const w = await world({ blockedCountries: ['KP'], trustedEdge: 'cloudflare' });
  try {
    await w.addProvider();
    assert.equal(geoDenied(await previewWith(w, {})), false, 'fake mode: unknown country is allowed');
    w.app.cfg.bullMode = 'http'; // only the geo strictness and the Cloudflare-only gate read this here
    w.app.cfg.edgeClientIpHeader = 'x-real-ip';
    // through Cloudflare but with no usable country (none, XX unknown, T1 Tor): blocked
    assert.equal(geoDenied(await previewWith(w, { 'x-real-ip': CF_IP })), true, 'live: no country = blocked');
    assert.equal(geoDenied(await previewWith(w, { 'x-real-ip': CF_IP, 'cf-ipcountry': 'XX' })), true, 'live: XX = blocked');
    assert.equal(geoDenied(await previewWith(w, { 'x-real-ip': CF_IP, 'cf-ipcountry': 'T1' })), true, 'live: Tor = blocked');
    assert.equal(geoDenied(await previewWith(w, { 'x-real-ip': CF_IP, 'cf-ipcountry': 'DE' })), false, 'live: a trusted, allowed country passes');
    // not through Cloudflare at all (spoofed headers included): refused at the door
    await assert.rejects(previewWith(w, { 'x-real-ip': '8.8.8.8', 'x-country-code': 'US', 'cf-ipcountry': 'US' }), /requests must come through Cloudflare/);
  } finally {
    await w.close();
  }
});

test('API: denylisted buyer is blocked at preview', async () => {
  const w = await world();
  try {
    await w.addProvider();
    w.app.market.d.sanctions = new LayeredSource(new DenylistSource([w.buyer.signer.address]), null);
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.equal(pv.allowed, false);
    assert.ok(pv.denials.some((d: string) => d.startsWith('sanctions_blocked')));
  } finally {
    await w.close();
  }
});

test('API: a screener outage blocks new spending (fail closed)', async () => {
  const w = await world();
  try {
    await w.addProvider();
    w.app.market.d.sanctions = new LayeredSource(new DenylistSource([]), { isSanctioned: async () => Promise.reject(new Error('timeout')) });
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.ok(pv.denials.some((d: string) => d.startsWith('sanctions_blocked')));
  } finally {
    await w.close();
  }
});

// ---- boot
const k = (b: string) => `0x${b.repeat(32)}`;
const live = (over: Record<string, unknown> = {}) =>
  createApp({
    dbPath: ':memory:',
    cfg: {
      bullMode: 'http',
      executorSigner: turnkey(signerFromKey(k('11')).address),
      ...VAULT_CFG,
      databaseUrl: 'postgres://unused@localhost/x',
      indexerUrl: 'http://indexer.unused:42069',
      treasuryAddress: signerFromKey(k('41')).address,
      verifierKeys: [],
      verifierToken: 'test-verifier-token-0123456789', verifierUrls: ['http://seat0.internal:8081', 'http://seat1.internal:8081', 'http://seat2.internal:8081'],
      attestaSeatAddress: signerFromKey(k('21')).address,
      sanctionsYenteUrl: 'https://yente.example',
      trustedEdge: 'cloudflare',
      blockedCountries: ['KP'],
      akash: { mode: 'off' },
      x402: { mode: 'off' },
      ...over,
    } as any,
  });

test('yente is optional: BULL_MODE=http boots without SANCTIONS_YENTE_URL (the OFAC list is the required screen)', () => {
  const app = live({ sanctionsYenteUrl: '' });
  assert.equal(app.cfg.sanctionsYenteUrl, '');
  app.store.close();
});

test('live boot refuses TRUSTED_EDGE=none and an empty BLOCKED_COUNTRIES', () => {
  assert.throws(() => live({ trustedEdge: 'none' }), /requires TRUSTED_EDGE=cloudflare/);
  assert.throws(() => live({ blockedCountries: [] }), /requires BLOCKED_COUNTRIES/);
  assert.throws(() => live({ bullMode: 'fake', verifierKeys: [], x402: { mode: 'http', facilitatorSigner: turnkey(signerFromKey(k('31')).address) }, trustedEdge: 'none' }), /X402_MODE=http requires TRUSTED_EDGE=cloudflare/);
  assert.equal(live().cfg.trustedEdge, 'cloudflare');
});

test('config rejects malformed screening settings', async () => {
  const { loadConfig } = await import('../src/config.ts');
  assert.throws(() => loadConfig({ TRUSTED_EDGE: 'akamai' } as any), /TRUSTED_EDGE/);
  assert.throws(() => loadConfig({ BLOCKED_COUNTRIES: 'KP,North Korea' } as any), /BLOCKED_COUNTRIES/);
  assert.throws(() => loadConfig({ SANCTIONS_YENTE_URL: 'yente.local' } as any), /SANCTIONS_YENTE_URL/);
  assert.throws(() => loadConfig({ SANCTIONS_YENTE_TIMEOUT_MS: '10' } as any), /SANCTIONS_YENTE_TIMEOUT_MS/);
});

test('health reports how this request was classified, and a spoof never earns a country', async () => {
  const w = await world({ trustedEdge: 'cloudflare', edgeClientIpHeader: 'x-real-ip' });
  try {
    const h = async (headers: Record<string, string>) => ((await (await fetch(`${w.url}/v1/health`, { headers })).json()) as any).edge;
    assert.deepEqual(await h({ 'x-real-ip': '8.8.8.8', 'cf-ipcountry': 'KP', 'x-country-code': 'KP' }), { trusted: 'cloudflare', client_ip_from: 'x-real-ip', client_ip: '8.8.8.8', via_cloudflare: false, country: null });
    assert.deepEqual(await h({ 'x-real-ip': CF_IP, 'cf-ipcountry': 'DE' }), { trusted: 'cloudflare', client_ip_from: 'x-real-ip', client_ip: CF_IP, via_cloudflare: true, country: 'DE' });
    w.app.cfg.edgeClientIpHeader = '';
    const peer = await h({ 'x-real-ip': CF_IP, 'cf-ipcountry': 'DE' });
    assert.equal(peer.client_ip_from, 'tcp_peer');
    assert.equal(peer.country, null, 'x-real-ip is ignored unless configured');
  } finally {
    await w.close();
  }
});
