// Real-process, real-time smoke test: starts the API server (with its worker loop) and the
// provider-agent daemon as separate processes, then rents a GPU as a buyer through the REST API.
// Uses BULL_MODE=fake plus the /dev/wallet endpoints in place of a browser wallet, and 30-second
// intervals so the run takes ~3 minutes.   npm run e2e
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '../src/sdk/client.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { generatePrivateKey } from 'viem/accounts';

const PORT = Number(process.env.E2E_PORT ?? 8790);
const URL_ = `http://127.0.0.1:${PORT}`;
const INTERVAL = 30;
const dir = mkdtempSync(join(tmpdir(), 'attesta-e2e-'));
const procs: ChildProcess[] = [];
const log = (s: string) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}] ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function start(name: string, file: string, env: Record<string, string>) {
  const p = spawn(process.execPath, [file], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout!.on('data', (d) => process.stdout.write(`  [${name}] ${d}`));
  p.stderr!.on('data', (d) => process.stderr.write(`  [${name}!] ${d}`));
  procs.push(p);
  return p;
}
async function post(path: string, body: unknown) {
  const r = await fetch(URL_ + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${path}: ${JSON.stringify(j)}`);
  return j;
}
async function until<T>(what: string, fn: () => Promise<T | undefined | false>, timeoutS: number): Promise<T> {
  const end = Date.now() + timeoutS * 1000;
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    await sleep(1000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

let failed = false;
const pauses: string[] = [];
try {
  start('api', 'src/main.ts', { PORT: String(PORT), DB_PATH: join(dir, 'e2e.db'), BULL_MODE: 'fake', INTERVAL_SECONDS: String(INTERVAL), MIN_JOB_USDG: '0.01', FUNDING_GRACE_SECONDS: '60', DIRECT_PROVIDERS_ENABLED: 'true' });
  await until('api health', async () => (await fetch(`${URL_}/v1/health`)).ok, 20);
  log('api up');

  // provider: sign in, register, post bond, start the agent daemon
  const provWallet = signerFromKey(undefined, { allowEphemeral: true });
  const agentKey = generatePrivateKey();
  const agent = signerFromKey(agentKey);
  const prov = createClient({ baseUrl: URL_ });
  const pch = await prov.auth.challenge(provWallet.address, 'provider');
  const plogin = await prov.auth.login(pch.nonce, await provWallet.signText(pch.message));
  const uuids = ['GPU-e2e-0001'];
  const reg: any = await prov.providers.register({ payout_wallet: provWallet.address, agent_key: agent.address, trust_class: 'bonded_attested', region: 'us-east', nodes: [{ node_id: 'node-e2e', sku: 'H100', gpus: 1, gpu_uuids: uuids, price_net_usdg_per_gpu_hour: '2.00', measurement: 'sha256:e2e' }] });
  const { agreement_id } = await post('/dev/wallet/send-bond', { ref: reg.bond_transactions[0].ref });
  await prov.providers.confirmBond(agreement_id);
  log(`provider ${reg.provider.id} bonded (${reg.bond_required_usdg} USDG)`);
  start('agent', 'daemons/provider-agent.ts', { ATTESTA_URL: URL_, PROVIDER_API_KEY: plogin.api_key, AGENT_PRIVATE_KEY: agentKey, NODE_ID: 'node-e2e', GPU_UUIDS: uuids.join(','), MEASUREMENT: 'sha256:e2e', SKU: 'H100', SIMULATE: '1' });

  // buyer
  const buyerWallet = signerFromKey(undefined, { allowEphemeral: true });
  const buyer = createClient({ baseUrl: URL_ });
  const bch = await buyer.auth.challenge(buyerWallet.address);
  await buyer.auth.login(bch.nonce, await buyerWallet.signText(bch.message));
  const offers: any = await until('offer listed', async () => {
    const o: any = await buyer.offers.search({ sku: 'H100' });
    return o.offers.length ? o : undefined;
  }, 40);
  log(`offer listed: ${offers.offers[0].id} at ${offers.offers[0].price_usdg_per_gpu_hour} USDG/h`);

  const q: any = await buyer.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: (3 * INTERVAL) / 3600 });
  const pv: any = await buyer.spend.preview({ action: 'launch', quote_id: q.quote_id });
  if (!pv.allowed) throw new Error(`preview denied: ${pv.denials}`);
  let job: any = await buyer.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, workload: { image: 'pytorch/pytorch:latest' } });
  log(`launched ${job.id}: ${q.planned_intervals} intervals of ${INTERVAL}s, total ${q.line_items.totalUsdg} USDG`);

  const seen = new Set<string>();
  const deadline = Date.now() + 6 * 60_000;
  // this loop wakes every ~2 s; a much longer gap means the whole host was paused (sleep / Modern
  // Standby froze every process), and a real-time test cannot pass across that
  let lastLoopAt = Date.now();
  while (Date.now() < deadline) {
    const gap = Date.now() - lastLoopAt;
    if (gap > 20_000) pauses.push(`${Math.round(gap / 1000)} s ending ${new Date().toISOString().slice(11, 19)} UTC`);
    lastLoopAt = Date.now();
    job = await buyer.jobs.get(job.id);
    const key = `${job.state}/${job.verified_intervals}`;
    if (!seen.has(key)) {
      seen.add(key);
      log(`state=${job.state} verified=${job.verified_intervals}/${job.planned_intervals}`);
    }
    for (const a of job.next_actions) {
      if (a.kind === 'fund') {
        const s = await post('/dev/wallet/send-stream', { steps: a.steps });
        await buyer.jobs.funded(job.id, a.stream_key, s.stream_id, s.tx_hashes);
        log(`funded ${a.stream_key} (${a.amount_usdg} USDG)`);
      } else if (a.kind === 'cancel' && (job.state === 'closing' || job.state === 'credit_issued')) {
        await post('/dev/wallet/cancel-stream', { stream_id: a.stream_id, from: buyerWallet.address });
        log(`cancelled ${a.stream_key}: ${a.why}`);
      }
    }
    if (['settled', 'refunded', 'credit_issued', 'expired'].includes(job.state)) break;
    await sleep(2000);
  }
  // on failure, say why: the close reason and the job's state history (UTC), and any host pause
  const why = () => `${pauses.length ? `HOST WAS PAUSED (sleep/standby) for ${pauses.join(', ')}: real-time test invalid; ` : ''}close_reason=${JSON.stringify(job.close_reason ?? null)} history=${JSON.stringify((job.history ?? []).map((h: any) => `${h.at_utc ?? h.at} ${h.from}->${h.to} by ${h.actor}: ${h.reason}`))}`;
  if (job.state !== 'settled') throw new Error(`job ended in ${job.state}; ${why()}`);
  if (job.verified_intervals !== q.planned_intervals) throw new Error(`only ${job.verified_intervals}/${q.planned_intervals} intervals verified; ${why()}`);
  const r: any = await buyer.receipts.get(job.id);
  log(`SETTLED. receipt ${r.receipt_hash}`);
  console.log(JSON.stringify({ amounts: r.amounts, streams: r.bull.streams.map((s: any) => [s.key, s.vested_usdg, s.status]), intervals: r.intervals.map((i: any) => [i.index, i.state, i.meter?.body?.utilization_sm_avg]) }, null, 2));
  log('E2E PASSED');
} catch (e) {
  failed = true;
  console.error(`E2E FAILED: ${(e as Error).message}`);
} finally {
  for (const p of procs) p.kill();
  await sleep(500);
  // on failure keep the database for inspection (E2E_KEEP=1 keeps it always)
  if (failed || process.env.E2E_KEEP) console.error(`E2E database kept at ${join(dir, 'e2e.db')}`);
  else rmSync(dir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
