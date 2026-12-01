// Attesta's own sanctions list: every EVM wallet on the OFAC SDN list, stored and refreshed daily,
// required fresh in live modes (missing or stale = every screening blocked), yente optional on top.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AnySource, OFAC_MIN_EVM_ADDRESSES, OFAC_REFRESH_MS, OfacSource, fetchOfacList, ofacStatus, parseOfacEvmAddresses, readOfacList, refreshOfacIfDue, refreshOfacList, requireFreshOfacList } from '../src/trust/ofac.ts';
import { DenylistSource, LayeredSource, screenWallet } from '../src/trust/screening.ts';
import { memoryStore } from '../src/lib/store.ts';

const addr = (i: number) => '0x' + i.toString(16).padStart(40, '0');
const MIXED = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
const MAX_AGE = 168 * 3_600_000;
/** A CSV in OFAC's SDN.CSV shape: wallets in the remarks, mixed currencies, one record wrapped over two lines. */
function sdnCsv(n: number) {
  const rows = ['36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- '];
  for (let i = 1; i <= n; i++) rows.push(`${1000 + i},"ENTITY ${i}","entity",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Digital Currency Address - XBT 12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL; alt. Digital Currency Address - ETH ${addr(i)}; Digital Currency Address - TRX TXyz123;"`);
  rows.push(`9001,"WRAPPED",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Digital Currency Address - USDT ${MIXED}; alt. Digital Currency Addres\r\ns - ETH ${addr(1)};"`);
  return rows.join('\r\n');
}

test('parses every EVM digital currency address (any code, any case), ignores other chains, dedupes', () => {
  const got = parseOfacEvmAddresses(sdnCsv(3));
  assert.deepEqual(got, [addr(1), addr(2), addr(3), MIXED.toLowerCase()].sort());
  assert.ok(got.every((a) => /^0x[0-9a-f]{40}$/.test(a)), 'only lowercase EVM addresses');
});

async function serve(handler: (n: number) => { status: number; body: string }) {
  let hits = 0;
  const uas: string[] = [];
  const srv = createServer((req, res) => {
    hits++;
    uas.push(String(req.headers['user-agent'] ?? ''));
    const r = handler(hits);
    res.writeHead(r.status, { 'content-type': 'text/csv' }).end(r.body);
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/SDN.CSV`;
  return { url, hits: () => hits, uas, close: () => new Promise<void>((ok) => srv.close(() => ok())) };
}
const down = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;

test('download: User-Agent sent, a flaky answer retried, a truncated list refused, a 4xx not retried', async () => {
  const s = await serve((n) => (n === 1 ? { status: 503, body: 'busy' } : { status: 200, body: sdnCsv(OFAC_MIN_EVM_ADDRESSES) }));
  try {
    const l = await fetchOfacList({ url: s.url, retryDelayMs: 1 });
    assert.equal(s.hits(), 2, 'a 5xx is retried');
    assert.ok(s.uas.every((u) => u.startsWith('attesta-sanctions-list/')), 'OFAC refuses requests without a User-Agent');
    assert.equal(l.addresses.length, OFAC_MIN_EVM_ADDRESSES + 1);
    assert.match(l.sha256, /^[0-9a-f]{64}$/);
  } finally {
    await s.close();
  }
  const small = await serve(() => ({ status: 200, body: sdnCsv(3) }));
  try {
    await assert.rejects(fetchOfacList({ url: small.url, retryDelayMs: 1 }), /format changed or truncated/);
  } finally {
    await small.close();
  }
  const gone = await serve(() => ({ status: 404, body: '' }));
  try {
    await assert.rejects(fetchOfacList({ url: gone.url, retryDelayMs: 1 }), /HTTP 404/);
    assert.equal(gone.hits(), 1, 'a 4xx is not retried');
  } finally {
    await gone.close();
  }
});

test('a listed wallet is blocked; a required list that is missing or stale fails every screening closed', async () => {
  const store = memoryStore();
  try {
    let now = 1_000_000_000_000;
    const live = new OfacSource(store, { required: true, maxAgeMs: MAX_AGE, now: () => now, cacheMs: 0 });
    const local = new OfacSource(store, { required: false, maxAgeMs: MAX_AGE, now: () => now, cacheMs: 0 });
    assert.equal(await screenWallet(live, addr(9)), true, 'no list yet: live screening is blocked');
    assert.equal(await screenWallet(local, addr(9)), false, 'local/fake mode without a list matches nothing');
    store.put('sanctions_lists', { id: 'ofac_sdn_evm', source: 'test', fetchedAt: now, sha256: 'x', addresses: [addr(1), MIXED.toLowerCase()] });
    assert.equal(await screenWallet(live, MIXED), true, 'listed (case-insensitive)');
    assert.equal(await screenWallet(live, addr(9)), false, 'not listed');
    now += MAX_AGE + 1;
    assert.equal(await screenWallet(live, addr(9)), true, 'stale list: blocked');
    const layered = new LayeredSource(new AnySource([new DenylistSource([addr(7)]), new OfacSource(store, { required: true, maxAgeMs: Number.POSITIVE_INFINITY, now: () => now })]), null);
    assert.equal(await layered.isSanctioned(addr(7)), true, 'operator denylist');
    assert.equal(await layered.isSanctioned(addr(1)), true, 'OFAC list');
    assert.equal(await layered.isSanctioned(addr(8)), false);
  } finally {
    store.close();
  }
});

test('refresh: due after a day, a failed download keeps the old copy, boot refuses without a fresh one', async () => {
  const store = memoryStore();
  let up = false;
  const s = await serve(() => (up ? { status: 200, body: sdnCsv(OFAC_MIN_EVM_ADDRESSES) } : { status: 503, body: '' }));
  try {
    let now = 1_000_000_000_000;
    const o = () => ({ url: s.url, now: () => now, maxAgeMs: MAX_AGE });
    await assert.rejects(requireFreshOfacList(store, { ...o(), fetch: down }), /OFAC sanctions list is unavailable.*refuses to start/);
    up = true;
    await requireFreshOfacList(store, o());
    const first = readOfacList(store)!;
    assert.equal(first.addresses.length, OFAC_MIN_EVM_ADDRESSES + 1);
    assert.equal(store.auditLog({ action: 'sanctions.list_refreshed' }).length, 1, 'each refresh is audited');
    const hits = s.hits();
    assert.equal(await refreshOfacIfDue(store, o()), null);
    assert.equal(s.hits(), hits, 'not due within a day');
    now += OFAC_REFRESH_MS;
    assert.match((await refreshOfacIfDue(store, { ...o(), fetch: down }))!, /HTTP 503/);
    assert.deepEqual(readOfacList(store), first, 'old copy kept after a failed download');
    assert.equal(ofacStatus(store, now, MAX_AGE).fresh, true, 'still inside the max age');
    await requireFreshOfacList(store, { ...o(), fetch: down }); // boots on the kept copy
    now += MAX_AGE;
    await assert.rejects(requireFreshOfacList(store, { ...o(), fetch: down }), /unavailable/);
    await refreshOfacList(store, { url: s.url, now: () => now });
    assert.equal(ofacStatus(store, now, MAX_AGE).fresh, true);
  } finally {
    await s.close();
    store.close();
  }
});
