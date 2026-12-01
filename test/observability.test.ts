// Monitoring, CORS and durable rate limits: a failed pause is visible (alert hook, Sev-0 metric,
// Sentry), metrics are token-protected, logs never carry secrets, the CORS allowlist holds, and the
// free-tier limit is one budget across API instances.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createApp } from '../src/app.ts';
import { Observability, scrub } from '../src/lib/observability.ts';
import { SqliteStore, memoryStore } from '../src/lib/store.ts';
import { LOCKED } from '../src/config.ts';
import { streamCalldata } from '../src/settlement/bull.ts';
import { ChainExecutor } from '../src/settlement/executor.ts';
import { EnvHexSigner } from '../src/settlement/signerPort.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { VAULT_CFG, turnkey } from './vaultkeys.ts';
import { FakeRpc } from './fakeRpc.ts';
import { launch, world } from './helpers.ts';

const EXEC_KEY = '0x' + '5b'.repeat(32);
const EXEC = signerFromKey(EXEC_KEY).address;

test('a pause that is not mined in 15 s reaches the alert hook, the Sev-0 metric and Sentry', async () => {
  const w = await world({ executorAddress: EXEC });
  const sent: { url: string; body: string; auth: string }[] = [];
  const obs = new Observability({ sentryDsn: 'https://publickey123@sentry.example/42', write: () => {}, fetch: (async (url: string, init: any) => (sent.push({ url, body: init.body, auth: init.headers['x-sentry-auth'] }), new Response('{}', { status: 200 }))) as any });
  try {
    const prov = await w.addProvider();
    const { job } = await launch(w);
    await w.fund(job.id, job);
    await prov.attestJob(job.id);
    const bull = { ...w.bull, getStream: async (id: string) => { const s = await w.bull.getStream(id); return { ...s, pauseTransaction: s.pauseTransaction && { ...s.pauseTransaction, data: streamCalldata(LOCKED.bull.pauseSelector, id) } }; } } as any;
    const ex = new ChainExecutor({ current: new EnvHexSigner(EXEC_KEY) }, bull, w.app.market.d.store, { rpc: new FakeRpc(() => w.clock.now(), () => null), clock: w.clock });
    w.app.market.bindExecutor(ex);
    w.app.market.d.obs = obs;
    const alerts: any[] = [];
    w.app.market.d.onAlert = (a) => alerts.push(a);
    await prov.client.providers.heartbeat([{ node_id: prov.nodeId, available: false }]); // pause now
    for (let i = 0; i < 16; i++) {
      w.clock.advance(1);
      await ex.confirmer.poll();
    }
    await new Promise((r) => setTimeout(r, 20)); // Sentry send is fire-and-forget
    assert.ok(alerts.length >= 1, 'alert hook');
    assert.ok((obs.read('attesta_sev0_total{kind="pause_failed"}').counter ?? 0) >= 1, 'Sev-0 counter');
    assert.match(obs.metricsText(), /attesta_sev0_total\{kind="pause_failed"\} \d+/);
    assert.ok(sent.length >= 1, 'Sentry received the event');
    assert.equal(sent[0]!.url, 'https://sentry.example/api/42/envelope/');
    assert.match(sent[0]!.auth, /sentry_key=publickey123/);
    const event = JSON.parse(sent[0]!.body.split('\n')[2]!);
    assert.equal(event.level, 'error');
    assert.match(event.message.formatted, /SEV0 pause_failed/);
  } finally {
    await w.close();
  }
});

test('a confirmed pause records its lag; the screener records latency and errors', async () => {
  const obs = new Observability({ write: () => {} });
  obs.observe('attesta_pause_lag_seconds', 12);
  assert.deepEqual(obs.read('attesta_pause_lag_seconds').summary, { count: 1, sum: 12, max: 12, last: 12 });
  const app = createApp({ dbPath: ':memory:', obs, cfg: { bullMode: 'fake', akash: { mode: 'off' }, x402: { mode: 'off' } } as any });
  try {
    const layered = app.market.d.sanctions as any;
    layered.remote = { isSanctioned: async () => { await new Promise((r) => setTimeout(r, 15)); return false; } };
    await layered.isSanctioned('0x1111111111111111111111111111111111111111');
    layered.remote = { isSanctioned: async () => { throw new Error('yente down'); } };
    await layered.isSanctioned('0x2222222222222222222222222222222222222222').catch(() => {});
    const lat = obs.read('attesta_screener_latency_ms').summary!;
    assert.equal(lat.count, 2);
    assert.ok(lat.max >= 10);
    assert.equal(obs.read('attesta_screener_errors_total').counter, 1);
    await app.tick();
    assert.equal(obs.read('attesta_tick_duration_ms').summary!.count, 1);
  } finally {
    app.store.close();
  }
});

test('GET /metrics is off without METRICS_TOKEN and bearer-protected with it', async () => {
  const off = await world();
  try {
    assert.equal((await fetch(`${off.url}/metrics`)).status, 404);
  } finally {
    await off.close();
  }
  const w = await world({ metricsToken: 'metrics-token-0123456789' });
  try {
    assert.equal((await fetch(`${w.url}/metrics`)).status, 404, 'no token');
    assert.equal((await fetch(`${w.url}/metrics`, { headers: { authorization: 'Bearer wrong' } })).status, 404);
    const r = await fetch(`${w.url}/metrics`, { headers: { authorization: 'Bearer metrics-token-0123456789' } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type')!, /text\/plain/);
    assert.match(await r.text(), /# HELP attesta_/);
  } finally {
    await w.close();
  }
});

test('structured logs are JSON lines in UTC and never carry secrets', () => {
  const lines: string[] = [];
  const obs = new Observability({ write: (l) => lines.push(l) });
  const key = '0x' + 'ab'.repeat(32);
  obs.log('error', `executor failed with key ${key}`, { url: 'postgres://attesta:hunter2secret@db:5432/x', auth: 'Bearer atk_abcdefghijklmnopqrstuvwx', api_key: 'sk-live-zzzzzzzz' });
  const o = JSON.parse(lines[0]!);
  assert.match(o.at_utc, /Z$/);
  assert.equal(o.level, 'error');
  for (const secret of [key.slice(2), 'hunter2secret', 'atk_abcdefghijklmnopqrstuvwx', 'sk-live-zzzzzzzz']) assert.ok(!lines[0]!.includes(secret), secret);
  assert.equal(scrub('pause hash 0x' + '1'.repeat(64) + 'ff'), 'pause hash 0x' + '1'.repeat(64) + 'ff', 'a longer hex string (not a key) is left alone');
});

// ---- CORS
/** node:http so the Origin header is sent exactly as given. */
function call(url: string, method: string, origin?: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((ok, fail) => {
    const u = new URL(url);
    const r = request({ hostname: u.hostname, port: u.port, path: u.pathname, method, headers: { ...(origin ? { origin } : {}), ...(method === 'OPTIONS' ? { 'access-control-request-method': 'POST' } : {}) } }, (res) => {
      res.resume();
      res.on('end', () => ok({ status: res.statusCode!, headers: res.headers }));
    });
    r.on('error', fail);
    r.end();
  });
}

test('CORS: allowed origin passes with the right headers; a disallowed one is denied; no Origin is unaffected', async () => {
  const w = await world({ corsOrigins: ['https://app.attesta.example'] });
  try {
    const ok = await call(`${w.url}/v1/skus`, 'GET', 'https://app.attesta.example');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['access-control-allow-origin'], 'https://app.attesta.example');
    assert.equal(ok.headers.vary, 'Origin');
    const pre = await call(`${w.url}/v1/quotes`, 'OPTIONS', 'https://app.attesta.example');
    assert.equal(pre.status, 204);
    assert.match(String(pre.headers['access-control-allow-headers']), /idempotency-key/);
    const denied = await call(`${w.url}/v1/skus`, 'GET', 'https://evil.example');
    assert.equal(denied.status, 403);
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
    assert.equal((await call(`${w.url}/v1/quotes`, 'OPTIONS', 'https://evil.example')).status, 403);
    assert.equal((await call(`${w.url}/v1/skus`, 'GET')).status, 200, 'servers and agents send no Origin');
  } finally {
    await w.close();
  }
});

test('live boot refuses a CORS wildcard', () => {
  const k = (b: string) => `0x${b.repeat(32)}`;
  assert.throws(
    () =>
      createApp({
        dbPath: ':memory:',
        cfg: { bullMode: 'http', executorSigner: turnkey(signerFromKey(k('11')).address), ...VAULT_CFG, treasuryAddress: signerFromKey(k('41')).address, verifierKeys: [], verifierToken: 'test-verifier-token-0123456789', verifierUrls: ['http://a:1', 'http://b:1', 'http://c:1'], attestaSeatAddress: signerFromKey(k('21')).address, sanctionsYenteUrl: 'https://yente.example', trustedEdge: 'cloudflare', blockedCountries: ['KP'], databaseUrl: 'postgres://u@h/x', indexerUrl: 'http://i:1', corsOrigins: ['*'], akash: { mode: 'off' }, x402: { mode: 'off' } } as any,
      }),
    /CORS_ORIGINS=\* is not allowed/,
  );
});

// ---- durable rate limits
test('the free-tier limit is enforced across two API instances sharing one database', async () => {
  const shared = process.env.TEST_DATABASE_URL ? memoryStore() : new SqliteStore(':memory:');
  const a = await world({}, { store: shared });
  const b = await world({}, { store: shared });
  try {
    // sign-ins count against the same budget, so set up both worlds first, then lower the limit to 3
    // and start a fresh minute
    a.app.cfg.freeRequestsPerMinute = 3;
    b.app.cfg.freeRequestsPerMinute = 3;
    a.clock.advance(61);
    b.clock.advance(61);
    const statuses = [];
    for (const w of [a, b, a]) statuses.push((await fetch(`${w.url}/v1/offers`)).status);
    assert.deepEqual(statuses, [200, 200, 200]);
    assert.equal((await fetch(`${b.url}/v1/offers`)).status, 429, 'the 4th request this minute, on either instance, is refused');
    assert.equal((await fetch(`${a.url}/v1/offers`)).status, 429);
    a.clock.advance(61);
    b.clock.advance(61);
    assert.equal((await fetch(`${a.url}/v1/offers`)).status, 200, 'a new minute, a new budget');
  } finally {
    await a.close();
    await b.close();
  }
});

test('rate-limit windows are pruned by the worker', () => {
  const s = new SqliteStore(':memory:');
  s.hit('ip:1', 100);
  s.hit('ip:1', 100);
  assert.equal(s.hit('ip:1', 100), 3);
  s.pruneHits(101);
  assert.equal(s.hit('ip:1', 100), 1, 'old window gone');
  void LOCKED;
  s.close();
});
