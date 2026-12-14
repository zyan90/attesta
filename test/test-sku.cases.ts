// The RTX4090 test GPU, run by test/test-sku.test.ts once with ENABLE_TEST_SKU unset and once with
// ENABLE_TEST_SKU=1 (LOCKED.skus is read at start-up, so each mode needs its own process).
// Off: everything is exactly H100 and H200. On: RTX4090 is listed, quoted, ordered on Akash with its own
// smaller resources, its lease evidence verifies, and the receipt names it "NVIDIA RTX 4090".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { world, type World } from './helpers.ts';
import { LOCKED, TEST_SKU_ENABLED } from '../src/config.ts';
import { defaultPolicy } from '../src/domain/policy.ts';
import { AKASH_GPU, akashResources, buildSdl } from '../src/adapters/akash/sdl.ts';
import { verifyAkashLease } from '../src/adapters/akash/lease.ts';
import { FakeAkash } from '../src/adapters/akash/fake.ts';

const ON = TEST_SKU_ENABLED;
const SKUS = ON ? ['H100', 'H200', 'RTX4090'] : ['H100', 'H200'];

async function apiError(p: Promise<unknown>) {
  try {
    await p;
  } catch (e: any) {
    return { code: e.code as string, message: e.message as string };
  }
  return null;
}

async function mcpClient(w: World) {
  const ch: any = await w.buyer.client.auth.challenge(w.buyer.signer.address);
  const { api_key }: any = await w.buyer.client.auth.login(ch.nonce, await w.buyer.signer.signText(ch.message), 'mcp');
  const client = new Client({ name: 'test-sku', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${w.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${api_key}` } } }));
  return client;
}

test(`mode: ENABLE_TEST_SKU=${process.env.ENABLE_TEST_SKU ?? '(unset)'} -> ${ON ? 'on' : 'off'}`, () => {
  assert.equal(ON, process.env.ENABLE_TEST_SKU === '1');
  assert.deepEqual([...LOCKED.skus], SKUS);
  assert.deepEqual(Object.keys(AKASH_GPU), SKUS);
  assert.deepEqual(defaultPolicy('0x' + '1'.repeat(40)).allowSkus, SKUS);
});

test('catalog, quotes, MCP and x402 text', async () => {
  const w = await world({ x402: { mode: 'fake' } });
  try {
    const skus: any = await w.buyer.client.skus.list();
    // available: offers listed now (none in this world)
    const expected = [{ id: 'H100', vram_gb: 80, gpus_min: 1, gpus_max: 8, available: 0 }, { id: 'H200', vram_gb: 141, gpus_min: 1, gpus_max: 8, available: 0 }];
    if (ON) expected.push({ id: 'RTX4090', vram_gb: 24, gpus_min: 1, gpus_max: 1, available: 0 });
    assert.deepEqual(skus.skus ?? skus, expected);

    const q4090 = await apiError(w.buyer.client.quotes.create({ sku: 'RTX4090', gpus: 1, trust_class: 'aggregated', hours: 6 }));
    if (ON) assert.notEqual(q4090?.code, 'bad_sku', 'RTX4090 is accepted');
    else assert.deepEqual(q4090, { code: 'bad_sku', message: 'sku must be H100 or H200' });
    const two = await apiError(w.buyer.client.quotes.create({ sku: 'RTX4090', gpus: 2, trust_class: 'aggregated', hours: 6 }));
    assert.deepEqual(two, ON ? { code: 'bad_gpus', message: 'gpus must be a whole number 1-1' } : { code: 'bad_sku', message: 'sku must be H100 or H200' });
    const h100 = await apiError(w.buyer.client.quotes.create({ sku: 'H100', gpus: 9, trust_class: 'aggregated', hours: 6 }));
    assert.deepEqual(h100, { code: 'bad_gpus', message: 'gpus must be a whole number 1-8' }, 'H100 limits unchanged');
    const badSku = await apiError(w.buyer.client.quotes.create({ sku: 'A100' as any, gpus: 1, trust_class: 'aggregated', hours: 6 }));
    assert.equal(badSku?.message, ON ? 'sku must be H100, H200 or RTX4090' : 'sku must be H100 or H200');

    const client = await mcpClient(w);
    const tools = (await client.listTools()).tools;
    assert.equal(tools.find((t) => t.name === 'list_skus')!.description, ON ? 'List the GPU products sold on Attesta (H100, H200 and RTX4090).' : 'List the GPU products sold on Attesta (H100 and H200).');
    assert.deepEqual((tools.find((t) => t.name === 'create_quote')!.inputSchema.properties as any).sku.enum, SKUS);
    const r: any = await client.callTool({ name: 'create_quote', arguments: { sku: 'RTX4090', gpus: 1, trust_class: 'aggregated', hours: 6 } });
    const text = String(r.content?.[0]?.text ?? '');
    if (ON) assert.doesNotMatch(text, /Invalid (enum|option)/i);
    else assert.ok(r.isError && /RTX4090|Invalid/i.test(text), text);
    await client.close();

    assert.equal((w.app.x402 as any).routes[0].description, `Attesta: bind a 60-second quote for attested ${ON ? 'H100/H200/RTX4090' : 'H100/H200'} GPU time, paid in USDG`);
  } finally {
    await w.close();
  }
});

test('Akash SDL and resources', () => {
  const base = { gpus: 1, image: 'nvidia/cuda:12.4.1-base-ubuntu22.04', ports: [], auditors: [], maxUactPerBlock: 100 };
  const cfg = { cpuPerGpu: 8, memGiPerGpu: 64, storageGi: 200 };
  assert.deepEqual(akashResources('H100', cfg), { ...cfg, maxGpusPerNode: 8 });
  assert.deepEqual(akashResources('H200', cfg), { ...cfg, maxGpusPerNode: 8 });
  assert.match(buildSdl({ ...base, sku: 'H100', ...cfg }), /units: 8\n[\s\S]*size: 64Gi[\s\S]*size: 200Gi[\s\S]*model: h100\n\s+ram: 80Gi/);
  if (ON) {
    assert.deepEqual(akashResources('RTX4090', cfg), { cpuPerGpu: 4, memGiPerGpu: 16, storageGi: 50, maxGpusPerNode: 1 });
    assert.deepEqual(AKASH_GPU.RTX4090, { model: 'rtx4090', ram: '24Gi' });
    const { maxGpusPerNode: _, ...r } = akashResources('RTX4090', cfg);
    assert.match(buildSdl({ ...base, sku: 'RTX4090', ...r }), /cpu:\n\s+units: 4\n\s+memory:\n\s+size: 16Gi\n\s+storage:\n\s+- size: 50Gi\n[\s\S]*- model: rtx4090\n\s+ram: 24Gi/);
  } else {
    assert.equal(AKASH_GPU.RTX4090, undefined);
    assert.throws(() => buildSdl({ ...base, sku: 'RTX4090', ...cfg }), /RTX4090 is not enabled/);
  }
});

test('lease evidence for an RTX4090 lease', async () => {
  const clock = { now: () => 1_800_000_000_000 };
  const ak = new FakeAkash(clock as any);
  ak.provs.push({ ...ak.provs[0]!, owner: 'akash1rtx', gpuModels: [{ vendor: 'nvidia', model: 'rtx4090', ram: '24Gi', interface: 'PCIe' }] });
  ak.bidPrices['akash1rtx'] = 100;
  const sdl = 'gpu:\n  units: 1\n  attributes:\n    vendor:\n      nvidia:\n        - model: rtx4090\ndenom: uact\n  amount: 500\n';
  const { dseq } = await ak.createDeployment(sdl);
  ak.bidDelayS = 0;
  const bid = (await ak.bids(dseq)).find((b) => b.bid.id.provider === 'akash1rtx')!;
  await ak.createLease(bid.bid.id);
  const evidence = Buffer.from(JSON.stringify({ dseq, provider: 'akash1rtx', sku: 'RTX4090', gpus: 1 })).toString('base64');
  const res = await verifyAkashLease({ evidence, gpu_uuids: ['g0'] } as any, ak, () => true);
  assert.deepEqual(res, ON ? { ok: true } : { ok: false, reason: 'unreadable lease evidence' });
});

test('Akash rental on RTX4090: one GPU per node, small resources, receipt names the GPU', { skip: !ON && 'test GPU off' }, async () => {
  const w = await world({ akash: { mode: 'fake' } });
  const ak = w.app.fakeAkash!;
  ak.provs.push({ ...ak.provs[0]!, owner: 'akash1rtx', stats: { gpu: { available: 6, total: 8 } }, gpuModels: [{ vendor: 'nvidia', model: 'rtx4090', ram: '24Gi', interface: 'PCIe' }] });
  ak.bidPrices['akash1rtx'] = 500;
  ak.prices.push({ vendor: 'nvidia', model: 'rtx4090', ram: '24Gi', interface: 'PCIe', availability: { total: 8, available: 6 }, price: { currency: 'USD', min: 0.3, max: 0.4, avg: 0.35, weightedAverage: 0.35, med: 0.35 } } as any);
  const run = async (seconds: number) => {
    for (let t = 0; t < seconds; t += 5) {
      w.clock.advance(5);
      await w.tick();
    }
  };
  try {
    w.clock.advance(3600); // past the inventory refresh, so the RTX 4090 host above is read
    await w.tick();
    const o: any = await w.buyer.client.offers.search({ sku: 'RTX4090', trust_class: 'aggregated' });
    assert.ok(o.offers.length > 0, 'RTX4090 listed');
    assert.ok(o.offers.every((x: any) => x.gpus === 1), 'one GPU per node');
    // 24 h: at ~0.44 USDG/GPU-h a shorter job is under the 10 USDG minimum
    const q: any = await w.buyer.client.quotes.create({ sku: 'RTX4090', gpus: 1, trust_class: 'aggregated', hours: 24 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    assert.ok(pv.allowed, pv.denials?.join());
    const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, workload: { image: 'nvidia/cuda:12.4.1-base-ubuntu22.04' } });
    let v: any = await w.fund(job.id, job);
    await run(5);
    const dep = ak.openDeployments()[0]!;
    assert.match(dep.sdl, /cpu:\n\s+units: 4\n\s+memory:\n\s+size: 16Gi\n\s+storage:\n\s+- size: 50Gi\n/);
    assert.match(dep.sdl, /- model: rtx4090\n\s+ram: 24Gi/);
    await run(40);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.state, 'streaming', 'lease evidence verified by the panel');
    await run(900);
    v = await w.buyer.client.jobs.get(job.id);
    assert.equal(v.verified_intervals, 1, 'the meter (gpu_model "NVIDIA RTX 4090 ...") passed the SKU check');
    const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
    await w.buyer.client.jobs.close(job.id, cpv.preview_id);
    await w.cancelAll(job.id);
    const r: any = await w.buyer.client.receipts.get(job.id);
    const models = JSON.stringify(r).match(/NVIDIA [^"]*\(Akash lease \d+\)/g) ?? [];
    assert.ok(models.length > 0, 'receipt has the meter');
    assert.ok(models.every((m) => m.startsWith('NVIDIA RTX 4090 (Akash lease')), models.join());
  } finally {
    await w.close();
  }
});
