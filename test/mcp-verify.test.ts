// MCP metadata and the verification tools: every tool has a title and annotations; get_verdict,
// list_verdicts and get_verifier_config read AttestaRegistry (a fake chain here) without a key, and the
// same reads are served over REST.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { skuTable } from '@attesta/core';
import { world } from './helpers.ts';
import { LINK_COLL } from '../src/verifierLink/link.ts';
import { setVerdictReads, type VerifierReads } from '../src/verifierLink/verdicts.ts';

const K1 = '0x' + '11'.repeat(32);
const K2 = '0x' + '22'.repeat(32);
const AGENT = '0x' + 'ab'.repeat(20);
const H100 = skuTable().find((s) => s.sku === 'H100')!.skuId;
const H200 = skuTable().find((s) => s.sku === 'H200')!.skuId;
const TX = (n: number) => '0x' + String(n).padStart(64, '0');
const E18 = 10n ** 18n;

function fakeChain(): VerifierReads {
  const jobs: Record<string, { meta: unknown[]; terms: unknown[]; commits: unknown[] }> = {
    [K1]: { meta: [1, 0, '0x' + 'cd'.repeat(20), 1n, 1_797_000_000, 3], terms: [1, 0, H100, 1, 2_000_000n, false, 81920, 501300], commits: ['0x' + 'aa'.repeat(32), '0x' + 'bb'.repeat(32), 3] },
    [K2]: { meta: [1, 1, '0x' + 'cd'.repeat(20), 2n, 1_797_000_100, 3], terms: [1, 0, H200, 2, 3_000_000n, false, 143360, 501300], commits: ['0x' + 'aa'.repeat(32), '0x' + '0'.repeat(64), 1] },
  };
  const events: Record<string, { args: Record<string, unknown>; transactionHash: string; blockNumber: bigint }[]> = {
    JobRegistered: [{ args: { jobKey: K1, jobId: '0x' + '01'.repeat(32) }, transactionHash: TX(1), blockNumber: 10n }],
    Committed: [
      { args: { jobKey: K1, party: 0 }, transactionHash: TX(2), blockNumber: 11n },
      { args: { jobKey: K1, party: 1 }, transactionHash: TX(3), blockNumber: 11n },
    ],
    Revealed: [
      { args: { jobKey: K1, party: 0 }, transactionHash: TX(4), blockNumber: 12n },
      { args: { jobKey: K1, party: 1 }, transactionHash: TX(5), blockNumber: 12n },
    ],
    VerdictFinalized: [
      { args: { jobKey: K1, state: 0, field: 0, results: 0, independent: 2, deviating: 0, missing: 0, flags: 0 }, transactionHash: TX(6), blockNumber: 13n },
      // mismatch on throughput (field 4), insufficient elsewhere-free
      { args: { jobKey: K2, state: 2, field: 4, results: 1 << 8, independent: 0, deviating: 0, missing: 0, flags: 128 }, transactionHash: TX(7), blockNumber: 14n },
    ],
  };
  const views: Record<string, unknown> = {
    'fees.schedule': { baseFee: 2000n * E18, liveAddOn: 6000n * E18, disputeFee: 6000n * E18, canaryCap: 0n, seedBounty: 0n, marketDeposit: 3_000_000n * E18, burnBps: 3000, lastChanged: 1 },
    'subsidy.params': { rateBps: 7000, marketCap: 1n, newMarketBps: 2500, globalCap: 1n, lastChanged: 1 },
    'subsidy.balance': 0n,
    'validators.PANEL': 3,
    'validators.GENESIS_SEATS': 3,
    'validators.OPEN_SEATS': 5,
    'validators.seatsOpen': 5,
    'validators.independentActive': 0,
    'validators.activeValidators': [],
    'registry.marketCount': 1,
    'registry.policy': { version: 1, commitWindowS: 600, revealWindowS: 600 },
  };
  return {
    chainId: 4663,
    addresses: { registry: '0xB2c9002fC057d5A7499b7402dB18DB44440b73C0', fees: '0x1', subsidy: '0x2', validators: '0x3' },
    async read(c, fn, args = []) {
      if (c === 'registry' && fn in { jobMeta: 1, jobTerms: 1, commitsOf: 1 }) {
        const j = jobs[String(args[0])];
        const empty = { jobMeta: [0, 0, '0x' + '0'.repeat(40), 0n, 0, 0], jobTerms: [0, 0, 0, 0, 0n, false, 0, 0], commitsOf: ['0x' + '0'.repeat(64), '0x' + '0'.repeat(64), 0] } as Record<string, unknown[]>;
        return j ? { jobMeta: j.meta, jobTerms: j.terms, commitsOf: j.commits }[fn] : empty[fn];
      }
      if (c === 'registry' && fn === 'nodeOf') return [{ agent: Number(args[0]) === 0 ? AGENT : '0x' + 'ef'.repeat(20) }, H100];
      const v = views[`${c}.${fn}`];
      if (v === undefined) throw new Error(`fake chain: no ${c}.${fn}`);
      return v;
    },
    async events(name, jobKey) {
      return (events[name] ?? []).filter((e) => !jobKey || e.args.jobKey === jobKey);
    },
  };
}

test('MCP: every tool has a title and annotations; the verification tools read the registry without a key', async () => {
  const w = await world();
  try {
    setVerdictReads(w.app.market, fakeChain());
    w.app.store.put(LINK_COLL, { id: 'job_linked', jobKey: K1 } as any);
    const client = new Client({ name: 'test-agent', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${w.url}/mcp`)));
    const { tools } = await client.listTools();
    assert.equal(tools.length, 19);
    assert.deepEqual(tools.slice(0, 3).map((t) => t.name), ['get_verdict', 'list_verdicts', 'get_verifier_config'], 'verification tools come first');
    for (const t of tools) {
      assert.ok(t.title, `${t.name} has a title`);
      const a = t.annotations!;
      for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) assert.equal(typeof a[k], 'boolean', `${t.name}.${k}`);
      if (a.readOnlyHint) assert.equal(a.destructiveHint, false, `${t.name}: read-only is never destructive`);
    }
    const hint = (n: string) => tools.find((t) => t.name === n)!.annotations!;
    for (const n of ['get_verdict', 'list_verdicts', 'get_verifier_config', 'list_skus', 'search_offers', 'price_check', 'get_job', 'list_jobs', 'get_receipt', 'get_policy', 'list_credits']) assert.equal(hint(n).readOnlyHint, true, n);
    for (const n of ['create_quote', 'preview_spend', 'reserve_job', 'launch_job', 'submit_payment', 'close_job', 'extend_job', 'set_policy']) assert.equal(hint(n).readOnlyHint, false, n);
    assert.equal(hint('close_job').destructiveHint, true);
    assert.equal(hint('launch_job').destructiveHint, false);
    assert.match(tools[0].description!, /^Verification:/);

    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r: any = await client.callTool({ name, arguments: args });
      return { error: !!r.isError, body: JSON.parse(r.content[0].text) };
    };
    const v = await call('get_verdict', { id: 'job_linked' });
    assert.equal(v.error, false, JSON.stringify(v.body));
    assert.equal(v.body.job_key, K1);
    assert.equal(v.body.status, 'finalized');
    assert.equal(v.body.gpu, 'H100');
    assert.equal(v.body.result.verdict, 'Match');
    assert.equal(v.body.result.tx_hash, TX(6));
    assert.deepEqual(v.body.reports.provider, { committed: true, commit_tx: TX(2), revealed: true, reveal_tx: TX(4) });
    assert.equal(v.body.registered_tx, TX(1));

    const v2 = await call('get_verdict', { id: K2 });
    assert.equal(v2.body.result.verdict, 'Mismatch');
    assert.equal(v2.body.result.deciding_field, 'throughput');
    assert.equal(v2.body.result.fields.throughput, 'mismatch');
    assert.deepEqual(v2.body.result.flags, ['attestaOnlyEvidence']);
    assert.equal(v2.body.reports.buyer.committed, false);
    assert.equal(v2.body.reports.provider.revealed, true);

    assert.equal((await call('get_verdict', { id: 'job_unknown' })).body.error.code, 'not_found');
    assert.equal((await call('get_verdict', { id: '0x' + '99'.repeat(32) })).body.error.code, 'not_found');
    assert.equal((await call('get_verdict', { id: 'nope' })).body.error.code, 'bad_job');

    const all = await call('list_verdicts');
    assert.deepEqual(all.body.verdicts.map((x: any) => x.job_key), [K2, K1], 'newest first');
    assert.deepEqual((await call('list_verdicts', { gpu: 'h100' })).body.verdicts.map((x: any) => x.job_key), [K1]);
    assert.deepEqual((await call('list_verdicts', { provider: AGENT })).body.verdicts.map((x: any) => x.job_key), [K1]);
    assert.equal((await call('list_verdicts', { limit: 1 })).body.count, 1);
    assert.equal((await call('list_verdicts', { gpu: 'A100' })).body.error.code, 'bad_gpu');

    const cfg = await call('get_verifier_config');
    assert.equal(cfg.body.verifier.seats.panel_size, 3);
    assert.equal(cfg.body.verifier.fees_attesta.base_fee, '2000');
    assert.deepEqual(cfg.body.verifier.subsidy.split_of_base_fee_attesta, { subsidy_pays: '1400', marketplace_pays: '600' });
    assert.equal(cfg.body.verifier.subsidy.vault_balance_attesta, '0');
    assert.equal(cfg.body.marketplace.chain_id, 4663);
    await client.close();

    // REST serves the same reads, no key
    const get = async (p: string) => {
      const r = await fetch(`${w.url}${p}`);
      return { status: r.status, body: (await r.json()) as any };
    };
    assert.equal((await get('/v1/verdicts/job_linked')).body.result.verdict, 'Match');
    assert.equal((await get('/v1/verdicts?gpu=H200&limit=5')).body.verdicts[0].verdict, 'Mismatch');
    assert.equal((await get('/v1/verdicts?limit=0')).status, 400);
    assert.equal((await get('/v1/verifier/config')).body.seats.open_seats, 5);
  } finally {
    await w.close();
  }
});
