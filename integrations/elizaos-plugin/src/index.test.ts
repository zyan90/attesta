// The plugin's four actions against a fake Attesta API: what they parse, which routes they call, and that
// renting takes a preview and an explicit confirm before it launches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { attestaPlugin, getVerdictAction, listVerdictsAction, parseQuote, parseRent, quoteAction, rentAction } from './index.ts';

const K = '0x' + '11'.repeat(32);
const calls: { method: string; path: string; auth?: string; idem?: string; body?: any }[] = [];

function fakeApi(): Promise<Server> {
  const s = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({ method: req.method!, path: req.url!, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), ...(req.headers['idempotency-key'] ? { idem: String(req.headers['idempotency-key']) } : {}), ...(body ? { body } : {}) });
      const send = (status: number, j: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(j));
      if (req.url === `/v1/verdicts/job_abc`) return send(200, { job_key: K, registry: '0xB2c9', gpu: 'H100', gpu_count: 1, status: 'finalized', reports: {}, result: { verdict: 'Match', deciding_field: null, tx_hash: '0xfeed' } });
      if (req.url === `/v1/verdicts/${K}`) return send(200, { job_key: K, registry: '0xB2c9', gpu: 'H200', gpu_count: 2, status: 'closed', reports: { provider: { committed: true, revealed: false }, buyer: { committed: false, revealed: false } }, result: null });
      if (req.url === '/v1/verdicts' || req.url?.startsWith('/v1/verdicts?')) return send(200, { count: 1, verdicts: [{ gpu: 'H100', gpu_count: 1, node_index: 0, verdict: 'Mismatch', deciding_field: 'throughput', tx_hash: '0xbeef' }] });
      if (req.url === '/v1/quotes') return send(201, { quote_id: 'qt_1', gpus: body.gpus, sku: body.sku, hours: body.hours, trust_class: body.trust_class, line_items: { totalUsdg: '12.36' }, max_exposure_usdg: '0.515', expires_at: 'soon' });
      if (req.url === '/v1/spend/preview') return send(201, { preview_id: 'pv_1', allowed: true, summary: 'Launch 1x H100', max_exposure_usdg: '0.515' });
      if (req.url === '/v1/jobs') return send(201, { job_id: 'job_new', state: 'bond_ready', next_actions: [{ steps: [{ to: '0xusdg' }, { to: '0xbull' }] }] });
      send(404, { error: { code: 'not_found', message: 'nope' } });
    });
  });
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r(s)));
}

const runtime = (settings: Record<string, string>) => ({ getSetting: (k: string) => settings[k] ?? null }) as any;
const msg = (text: string, extra: Record<string, unknown> = {}) => ({ content: { text, ...extra } }) as any;

test('elizaOS plugin: verdicts, quote and two-step rent against the Attesta API', async () => {
  const s = await fakeApi();
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  try {
    assert.deepEqual(attestaPlugin.actions!.map((a) => a.name), ['ATTESTA_GET_VERDICT', 'ATTESTA_LIST_VERDICTS', 'ATTESTA_QUOTE', 'ATTESTA_RENT']);
    const rt = runtime({ ATTESTA_API_URL: url });
    const out: string[] = [];
    const cb = async (c: any) => (out.push(c.text), []);

    // verdicts
    assert.equal(await getVerdictAction.validate(rt, msg('hello')), false);
    let r: any = await getVerdictAction.handler(rt, msg('verdict for job_abc please'), undefined, undefined, cb);
    assert.equal(r.success, true);
    assert.match(out.at(-1)!, /Verdict: Match, finalized in 0xfeed/);
    r = await getVerdictAction.handler(rt, msg(`check ${K}`), undefined, undefined, cb);
    assert.match(out.at(-1)!, /No verdict yet: the rental is closed\. Provider report committed, buyer report not committed/);
    r = await listVerdictsAction.handler(rt, msg('latest 5 H100 verdicts'), undefined, undefined, cb);
    assert.equal(calls.at(-1)!.path, '/v1/verdicts?limit=5&gpu=H100');
    assert.match(out.at(-1)!, /Mismatch \(deciding field: throughput\)/);

    // quote: free, parsed from the text
    assert.deepEqual(parseQuote(msg('Quote 2 H100 for 6 hours')), { sku: 'H100', gpus: 2, trust_class: 'aggregated', hours: 6 });
    assert.deepEqual(parseQuote(msg('quote H200 x 4 for 2h bonded attested')), { sku: 'H200', gpus: 4, trust_class: 'bonded_attested', hours: 2 });
    assert.deepEqual(parseQuote(msg('quote H100')), { missing: 'how many hours' });
    r = await quoteAction.handler(rt, msg('Quote 2 H100 for 6 hours'), undefined, undefined, cb);
    assert.deepEqual(calls.at(-1)!.body, { sku: 'H100', gpus: 2, trust_class: 'aggregated', hours: 6 });
    assert.equal(calls.at(-1)!.auth, undefined, 'quotes need no key');
    assert.match(out.at(-1)!, /Quote qt_1: 2x H100 for 6 h .* total 12\.36 USDG/);

    // rent: needs the key; preview first, launch only on confirm
    assert.equal(await rentAction.validate(rt, msg('rent qt_1')), false, 'no key, no rent');
    const krt = runtime({ ATTESTA_API_URL: url, ATTESTA_API_KEY: 'atk_test' });
    assert.equal(await rentAction.validate(krt, msg('rent qt_1')), true);
    r = await rentAction.handler(krt, msg('rent qt_1'), undefined, undefined, cb);
    assert.equal(calls.at(-1)!.path, '/v1/spend/preview');
    assert.deepEqual(calls.at(-1)!.body, { action: 'launch', quote_id: 'qt_1' });
    assert.equal(calls.at(-1)!.auth, 'Bearer atk_test');
    assert.ok((calls.at(-1)!.idem ?? '').length >= 8, 'POSTs carry an Idempotency-Key');
    assert.match(out.at(-1)!, /say "confirm pv_1 qt_1"/);
    assert.equal(calls.filter((c) => c.path === '/v1/jobs').length, 0, 'nothing launched before confirm');
    assert.deepEqual(parseRent(msg('pv_1 qt_1')), { quote_id: 'qt_1', preview_id: 'pv_1', confirm: false });
    r = await rentAction.handler(krt, msg('confirm pv_1 qt_1'), undefined, undefined, cb);
    assert.deepEqual(calls.at(-1)!.body, { preview_id: 'pv_1', quote_id: 'qt_1' });
    assert.match(out.at(-1)!, /Job job_new launched \(bond_ready\)\. Sign and send these 2 transaction/);

    // API errors come back as a failed result, not a throw
    r = await getVerdictAction.handler(rt, msg('job_missing'), undefined, undefined, cb);
    assert.equal(r.success, false);
    assert.match(out.at(-1)!, /nope/);
  } finally {
    s.close();
  }
});
