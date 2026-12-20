// Testnet scenario run (CHAIN_NETWORK=robinhood-testnet, BULL_MODE=fake, X402_MODE=http).
// Real on chain: test USDG and x402 Permit2 payments. Real processes: API (+ its worker, fake mode),
// provider agent, three verifier seats. Simulated: Bull streams (no Bull on testnet).
//
//   set -a; . ./.env.testnet; set +a; node scripts/testnet/scenarios.ts
//
// Reads the generated test wallets from the environment (never prints keys). Writes a JSON report.
import { spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createPublicClient, http, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import pg from 'pg';
import { createClient } from '../../src/sdk/client.ts';
import { signerFromKey } from '../../src/trust/signing.ts';
import { X402, b64, createPaymentPayload, unb64, type PaymentRequired } from '../../src/x402/protocol.ts';
import { bpsOf, fromRaw, perSeconds, toRaw } from '../../src/lib/money.ts';

const E = process.env;
const need = (k: string) => {
  const v = E[k];
  if (!v) throw new Error(`missing ${k} (load .env.testnet)`);
  return v;
};
const EXPLORER = 'https://explorer.testnet.chain.robinhood.com';
const PORT = Number(E.PORT || 18787);
const URL_ = `http://127.0.0.1:${PORT}`;
const SEAT_PORTS = [18080, 18081, 18082];
const PRICE = '38.84'; // net USDG per GPU-hour: a 15-minute 1-GPU job is just above MIN_JOB_USDG=10 (3% fee)
const report: Record<string, any> = { started_utc: new Date().toISOString(), network: 'robinhood-testnet (46630)', bull: 'fake (no Timotheia on testnet)', scenarios: {} };
const t = () => new Date().toISOString().slice(11, 19);
const log = (s: string) => console.log(`[run ${t()}] ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const procs = new Map<string, ChildProcess>();

const tails = new Map<string, string[]>();
function start(name: string, file: string, env: Record<string, string>) {
  const p = spawn(process.execPath, [file], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const tail: string[] = [];
  tails.set(name, tail);
  const keep = (d: Buffer) => {
    tail.push(...String(d).split(String.fromCharCode(10)).filter(Boolean).map((l) => l.slice(0, 300)));
    tail.splice(0, Math.max(0, tail.length - 20));
  };
  p.stdout!.on('data', keep);
  p.stderr!.on('data', keep);
  const pre = (d: Buffer) => String(d).split('\n').filter(Boolean).map((l) => `  [${name}] ${l.slice(0, 300)}`).join('\n') + '\n';
  p.stdout!.on('data', (d) => process.stdout.write(pre(d)));
  p.stderr!.on('data', (d) => process.stderr.write(pre(d)));
  procs.set(name, p);
  return p;
}
async function stop(name: string) {
  const p = procs.get(name);
  if (!p) return;
  procs.delete(name);
  const gone = new Promise((r) => p.once('exit', r));
  p.kill();
  await Promise.race([gone, sleep(5000)]);
}
async function until<T>(what: string, fn: () => Promise<T | undefined | false>, timeoutS: number, everyMs = 1000): Promise<T> {
  const end = Date.now() + timeoutS * 1000;
  while (Date.now() < end) {
    const v = await fn().catch((e) => {
      if ((e as { fatal?: boolean }).fatal) throw e;
      return undefined;
    });
    if (v) return v;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}`);
}
async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(URL_ + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, headers: r.headers, body: (await r.json().catch(() => null)) as any };
}
async function dev(path: string, body: unknown) {
  const r = await post(path, body);
  if (r.status !== 200) throw new Error(`${path}: ${JSON.stringify(r.body)}`);
  return r.body;
}

// ---------------------------------------------------------------- chain
const rpc = createPublicClient({ transport: http(need('ROBINHOOD_RPC_URL')) });
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const usdgBal = (a: string) => rpc.readContract({ address: need('USDG_ADDRESS') as Hex, abi: erc20, functionName: 'balanceOf', args: [a as Hex] });

// ---------------------------------------------------------------- processes
async function freshDb(name: string) {
  const base = need('DATABASE_URL');
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  return base.replace(/\/[^/?]+(\?|$)/, `/${name}$1`);
}
function startSeat(i: number) {
  start(`seat${i}`, 'daemons/verifier.ts', { VERIFIER_SEAT: String(i), VERIFIER_PRIVATE_KEY: need(`VERIFIER_${i}_KEY`), PORT: String(SEAT_PORTS[i]) });
}
async function seatsUp() {
  for (let i = 0; i < 3; i++) if (!procs.has(`seat${i}`)) startSeat(i);
  await until('3 verifier seats healthy', async () => {
    for (const p of SEAT_PORTS) if ((await fetch(`http://127.0.0.1:${p}/health`, { headers: { authorization: `Bearer ${need('VERIFIER_TOKEN')}` } })).status !== 200) return false;
    return true;
  }, 30);
}
async function startApi(env: Record<string, string>) {
  await stop('api');
  const p = start('api', 'src/main.ts', env);
  let exited: number | null = null;
  p.once('exit', (c) => (exited = c ?? -1));
  await until('api health', async () => {
    if (exited !== null) throw Object.assign(new Error(`api exited (${exited}): ${(tails.get('api') ?? []).filter((l) => /Error:/.test(l)).slice(-1)[0] ?? (tails.get('api') ?? []).slice(-3).join(' | ')}`), { fatal: true });
    return (await fetch(`${URL_}/v1/health`)).ok;
  }, 120);
}

// ---------------------------------------------------------------- actors
async function signIn(key: string, role: 'buyer' | 'provider') {
  const w = signerFromKey(key);
  const c = createClient({ baseUrl: URL_ });
  const ch: any = await c.auth.challenge(w.address, role);
  const l: any = await c.auth.login(ch.nonce, await w.signText(ch.message));
  return { c, address: w.address, apiKey: l.api_key as string };
}
const NODE = 'node-tn-1';
const UUIDS = ['GPU-tn-0001'];
async function provider() {
  const p = await signIn(need('PROVIDER_PAYOUT_KEY'), 'provider');
  const agent = signerFromKey(need('PROVIDER_AGENT_KEY'));
  const reg: any = await p.c.providers.register({ payout_wallet: p.address, agent_key: agent.address, trust_class: 'bonded_attested', region: 'us-east', nodes: [{ node_id: NODE, sku: 'H100', gpus: 1, gpu_uuids: UUIDS, price_net_usdg_per_gpu_hour: PRICE, measurement: 'sha256:tn-good' }] });
  if (reg.bond_transactions?.length) {
    const { agreement_id } = await dev('/dev/wallet/send-bond', { ref: reg.bond_transactions[0].ref });
    await p.c.providers.confirmBond(agreement_id);
  }
  return p;
}
function startAgent(apiKey: string, measurement = 'sha256:tn-good') {
  start('agent', 'daemons/provider-agent.ts', { ATTESTA_URL: URL_, PROVIDER_API_KEY: apiKey, AGENT_PRIVATE_KEY: need('PROVIDER_AGENT_KEY'), NODE_ID: NODE, GPU_UUIDS: UUIDS.join(','), MEASUREMENT: measurement, SKU: 'H100', SIMULATE: '1' });
}
async function listed(buyer: any) {
  return until('offer listed', async () => ((await buyer.c.offers.search({ sku: 'H100' })) as any).offers[0], 90);
}

/** Drive a job: fund what it asks (optionally tampering first), cancel at close, until a final state. */
async function drive(buyer: any, jobId: string, o: { timeoutS: number; onState?: (j: any) => Promise<void> | void; stopWhen?: (j: any) => boolean }) {
  const seen = new Set<string>();
  const end = Date.now() + o.timeoutS * 1000;
  let job: any;
  while (Date.now() < end) {
    job = await buyer.c.jobs.get(jobId);
    const k = `${job.state}/${job.verified_intervals}`;
    if (!seen.has(k)) {
      seen.add(k);
      log(`${jobId} state=${job.state} verified=${job.verified_intervals}/${job.planned_intervals}`);
    }
    await o.onState?.(job);
    if (o.stopWhen?.(job)) return job;
    for (const a of job.next_actions) {
      if (a.kind === 'fund') {
        const s = await dev('/dev/wallet/send-stream', { steps: a.steps });
        await buyer.c.jobs.funded(jobId, a.stream_key, s.stream_id, s.tx_hashes);
        log(`funded ${a.stream_key} (${a.amount_usdg} USDG)`);
      } else if (a.kind === 'cancel' && (job.state === 'closing' || job.state === 'credit_issued')) {
        await dev('/dev/wallet/cancel-stream', { stream_id: a.stream_id, from: buyer.address });
        log(`cancelled ${a.stream_key}: ${a.why}`);
      }
    }
    if (['settled', 'refunded', 'credit_issued', 'expired'].includes(job.state)) return job;
    await sleep(1000);
  }
  return job;
}
async function launch(buyer: any, hours: number, extra: { reserve_id?: string; quote_id?: string } = {}) {
  const q: any = extra.quote_id ? { quote_id: extra.quote_id } : await buyer.c.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours });
  const pv: any = await buyer.c.spend.preview({ action: 'launch', quote_id: q.quote_id });
  if (!pv.allowed) throw new Error(`preview denied: ${pv.denials}`);
  const job: any = await buyer.c.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, ...(extra.reserve_id ? { reserve_id: extra.reserve_id } : {}) });
  return { job, pv, q };
}

/** Pay an x402 route for real (Permit2 signature by the buyer wallet, settled on testnet). */
async function x402Pay(path: string, body: unknown) {
  const first = await post(path, body);
  if (first.status !== 402) throw new Error(`${path}: expected 402, got ${first.status} ${JSON.stringify(first.body)}`);
  const required = unb64<PaymentRequired>(first.headers.get('payment-required')!);
  const nowS = Math.floor(new Date(first.headers.get('date')!).getTime() / 1000);
  const acct = privateKeyToAccount(need('BUYER_KEY') as Hex);
  const payload = await createPaymentPayload({ address: acct.address, signTypedData: (td) => acct.signTypedData(td as any) }, required, required.accepts[0]!, nowS);
  const paid = await post(path, body, { 'payment-signature': b64(payload) });
  const resp = paid.headers.get('payment-response');
  const settle = resp ? unb64<any>(resp) : null;
  return { status: paid.status, body: paid.body, tx: settle?.transaction ?? null, amount: required.accepts[0]!.amount };
}

const sc = (name: string, v: Record<string, unknown>) => {
  report.scenarios[name] = v;
  log(`${name}: ${v.result} ${v.note ?? ''}`);
};

// ================================================================ PHASE F: failure paths (30 s intervals)
async function phaseFailures() {
  log('PHASE F: failure paths (INTERVAL_SECONDS=30)');
  const db = await freshDb('attesta_tn_fail');
  await seatsUp();
  // short 30 s jobs are worth ~$2: the $10 minimum is lowered for this phase only (the happy path keeps MIN_JOB_USDG=10)
  const apiEnv = { DATABASE_URL: db, MIN_JOB_USDG: '0.01', INTERVAL_SECONDS: '30', HEARTBEAT_TIMEOUT_SECONDS: '60', FUNDING_GRACE_SECONDS: '120', PROVISION_TIMEOUT_SECONDS: '120' };
  await startApi(apiEnv);
  const prov = await provider();
  startAgent(prov.apiKey);
  const buyer = await signIn(need('BUYER_KEY'), 'buyer');
  await listed(buyer);

  // (e) above the $1,000 cap
  {
    const q: any = await buyer.c.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 26 });
    const pv: any = await buyer.c.spend.preview({ action: 'launch', quote_id: q.quote_id });
    const capped = pv.denials.some((d: string) => d.startsWith('job_cap_exceeded'));
    sc('e_above_cap', { result: !pv.allowed && capped ? 'PASS' : 'FAIL', quote_total_usdg: q.line_items.totalUsdg, denials: pv.denials });
  }
  // (f1) sanctioned wallet (OFAC list + operator denylist)
  {
    const bad = await signIn(need('SANCTIONED_TEST_KEY'), 'buyer');
    const q: any = await bad.c.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 0.25 });
    const pv: any = await bad.c.spend.preview({ action: 'launch', quote_id: q.quote_id });
    sc('f1_sanctioned_wallet', { result: !pv.allowed && pv.denials.some((d: string) => d.startsWith('sanctions_blocked')) ? 'PASS' : 'FAIL', wallet: bad.address, denials: pv.denials });
  }
  // (d) wrong payee / wrong amount, then (a) verifier kills on the same job
  {
    const { job } = await launch(buyer, (6 * 30) / 3600); // 6 x 30 s intervals
    const fund = job.next_actions.find((a: any) => a.stream_key === 'fee');
    const fs = await dev('/dev/wallet/send-stream', { steps: fund.steps });
    await buyer.c.jobs.funded(job.id, 'fee', fs.stream_id, fs.tx_hashes);
    const slice = (await buyer.c.jobs.get(job.id) as any).next_actions.find((a: any) => a.stream_key === 'slice:0');
    const tamper = (word: number, value: string) => slice.steps.map((s: any) => (s.name !== 'createStream' ? s : { ...s, transaction: { ...s.transaction, data: s.transaction.data.slice(0, 10 + word * 64) + value.padStart(64, '0') + s.transaction.data.slice(10 + (word + 1) * 64) } }));
    const tries: Record<string, string> = {};
    for (const [name, steps] of [['wrong_payee', tamper(0, buyer.address.slice(2).toLowerCase())], ['wrong_amount', tamper(3, (toRaw(slice.amount_usdg) - 1n).toString(16))]] as const) {
      const s = await dev('/dev/wallet/send-stream', { steps });
      try {
        await buyer.c.jobs.funded(job.id, 'slice:0', s.stream_id, s.tx_hashes);
        tries[name] = 'ACCEPTED (bad)';
      } catch (e) {
        tries[name] = (e as Error).message.slice(0, 160);
      }
    }
    sc('d_wrong_payee_or_amount', { result: Object.values(tries).every((m) => /does not match: (payee|deposit) mismatch/.test(m)) ? 'PASS' : 'FAIL', rejections: tries });
    // fund correctly and run
    const ok = await dev('/dev/wallet/send-stream', { steps: slice.steps });
    await buyer.c.jobs.funded(job.id, 'slice:0', ok.stream_id, ok.tx_hashes);
    // (a1) one seat down: still 2-of-3
    await drive(buyer, job.id, { timeoutS: 120, stopWhen: (j) => j.state === 'streaming' });
    await stop('seat2');
    const killed1 = Date.now();
    const j1 = await drive(buyer, job.id, { timeoutS: 150, stopWhen: (j) => j.verified_intervals >= 2 || ['closing', 'paused', 'settled', 'credit_issued'].includes(j.state) });
    const r1 = j1.verified_intervals >= 2 && !['closing', 'paused'].includes(j1.state);
    // (a2) two seats down: no quorum, the stream pauses
    await stop('seat1');
    const killed2 = Date.now();
    let pausedAt = 0;
    let decidedAt = 0;
    const j2 = await drive(buyer, job.id, {
      timeoutS: 180,
      onState: (j) => {
        if (!pausedAt && ['paused', 'closing', 'failover', 'credit_issued', 'settled'].includes(j.state)) pausedAt = Date.now();
        const panelEvent = (j.history ?? []).find((h: any) => h.actor === 'panel' && /fail|pause/.test(h.reason) && Date.parse(h.at_utc ?? h.at) >= killed2);
        if (panelEvent && !decidedAt) decidedAt = Date.parse(panelEvent.at_utc ?? panelEvent.at);
      },
      stopWhen: (j) => !!pausedAt && ['closing', 'credit_issued', 'settled', 'refunded'].includes(j.state),
    });
    const streams = j2.streams.map((s: any) => `${s.key}:${s.status}`);
    sc('a_verifier_kills', {
      result: r1 && pausedAt ? 'PASS' : 'FAIL',
      one_seat_down: { verified_intervals_after: j1.verified_intervals, still_running: r1, seconds_observed: Math.round((Date.now() - killed1) / 1000) },
      two_seats_down: { job_state: j2.state, close_reason: j2.close_reason, seconds_kill_to_pause: pausedAt ? (pausedAt - killed2) / 1000 : null, seconds_panel_decision_to_pause_observed: decidedAt && pausedAt ? Math.max(0, pausedAt - decidedAt) / 1000 : null, streams },
      note: 'pause happens at the next panel decision (interval end); the fake executor pauses instantly, so the 15 s on-chain deadline is not exercised',
    });
    await drive(buyer, job.id, { timeoutS: 120 }); // cancel leftovers and settle
  }
  await seatsUp();
  // restart the API so the RemotePanel reconnects to all seats (it pins them at boot)
  await startApi(apiEnv);
  await stop('agent');
  // (b) failed attestation: launch while the good agent is stopped, then a host with the wrong measurement attests
  {
    await listed(buyer);
    const { job } = await launch(buyer, (2 * 30) / 3600);
    startAgent(prov.apiKey, 'sha256:tampered');
    let attestedAt = 0;
    let pausedAt = 0;
    const j = await drive(buyer, job.id, {
      timeoutS: 180,
      onState: (x) => {
        if (!attestedAt && (x.history ?? []).some((h: any) => h.to === 'attesting')) attestedAt = Date.parse((x.history.find((h: any) => h.to === 'attesting').at_utc ?? x.history.find((h: any) => h.to === 'attesting').at));
        if (!pausedAt && (x.history ?? []).some((h: any) => h.actor === 'panel' && /attestation failed/.test(h.reason))) pausedAt = Date.parse(x.history.find((h: any) => /attestation failed/.test(h.reason)).at_utc ?? x.history.find((h: any) => /attestation failed/.test(h.reason)).at);
      },
    });
    const statuses = j.streams.map((s: any) => `${s.key}:${s.status}`);
    sc('b_failed_attestation', {
      result: pausedAt && !j.streams.some((s: any) => s.status === 'active') ? 'PASS' : 'FAIL',
      job_state: j.state,
      close_reason: j.close_reason,
      seconds_attestation_to_pause: attestedAt && pausedAt ? (pausedAt - attestedAt) / 1000 : null,
      streams: statuses,
      sev0: 'not raised: the fake executor never fails to pause (Sev-0 is raised only when a pause is not mined in 15 s, covered by test/pause.test.ts and test/observability.test.ts)',
    });
    await stop('agent');
  }
  // (f2) yente configured but down: blocked (fail closed)
  {
    await startApi({ ...apiEnv, SANCTIONS_YENTE_URL: 'http://127.0.0.1:9', SANCTIONS_YENTE_TIMEOUT_MS: '1000' }).catch((e) => {
      sc('f2_yente_down', { result: /sanctions screening|unreachable/.test((e as Error).message) ? 'PASS' : 'FAIL', note: `live boot refused while yente is down (fail closed): ${(e as Error).message.slice(0, 300)}` });
    });
    if (!report.scenarios.f2_yente_down) {
      const q: any = await buyer.c.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 0.25 }).catch((e: Error) => ({ err: e.message }));
      let denials: string[] = [];
      let note = '';
      if (q.quote_id) {
        const pv: any = await buyer.c.spend.preview({ action: 'launch', quote_id: q.quote_id });
        denials = pv.denials;
      } else note = `quote failed (${q.err}); screening still blocks at preview`;
      sc('f2_yente_down', { result: denials.some((d) => d.startsWith('sanctions_blocked')) ? 'PASS' : 'FAIL', denials, note: note || 'yente unreachable: the buyer is treated as sanctioned' });
    }
  }
  sc('c_leader_worker_takeover', { result: 'NOT RUN', note: 'with BULL_MODE=fake the simulated chain lives in the API process, so the worker cannot run as a separate process; leader takeover is covered by test/split.test.ts (lease expiry and clean handover)' });
  await stop('api');
}

// ================================================================ PHASE H: happy path (15-minute interval)
async function phaseHappy() {
  log('PHASE H: happy path (INTERVAL_SECONDS=900, 1 GPU, 15 minutes)');
  const db = await freshDb('attesta_tn_happy');
  await seatsUp();
  await startApi({ DATABASE_URL: db, INTERVAL_SECONDS: '900', HEARTBEAT_TIMEOUT_SECONDS: '60', FUNDING_GRACE_SECONDS: '300' });
  const prov = await provider();
  startAgent(prov.apiKey);
  const buyer = await signIn(need('BUYER_KEY'), 'buyer');
  const offer: any = await listed(buyer);
  const treasury = need('TREASURY_ADDRESS');
  const before = { buyer: await usdgBal(buyer.address), treasury: await usdgBal(treasury) };
  // x402: a paid quote, then a paid hold on it, both settled on testnet in test USDG
  const xq = await x402Pay('/x402/v1/quotes', { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 0.25 });
  const xh = xq.status === 200 ? await x402Pay('/x402/v1/holds', { quote_id: xq.body.quote_id }) : null;
  await sleep(3000);
  const after = { buyer: await usdgBal(buyer.address), treasury: await usdgBal(treasury) };
  const paid = BigInt(xq.amount) + BigInt(xh?.amount ?? 0);
  const x402ok = xq.status === 200 && xh?.status === 200 && after.treasury - before.treasury === paid && before.buyer - after.buyer === paid;
  sc('x402_payments', {
    result: x402ok ? 'PASS' : 'FAIL',
    quote: { status: xq.status, tx: xq.tx, url: xq.tx ? `${EXPLORER}/tx/${xq.tx}` : null, amount_atomic: xq.amount },
    hold: { status: xh?.status, tx: xh?.tx, url: xh?.tx ? `${EXPLORER}/tx/${xh.tx}` : null, amount_atomic: xh?.amount, held_for: xh?.body?.held_for },
    tusdg_atomic: { buyer_before: String(before.buyer), buyer_after: String(after.buyer), treasury_before: String(before.treasury), treasury_after: String(after.treasury), expected_delta: String(paid) },
  });
  // the job itself: launched on the held quote, at the minimum job size
  const { job, q } = await launch(buyer, 0.25, { quote_id: xq.body.quote_id, reserve_id: xq.body.quote_id });
  log(`launched ${job.id}: ${q.quote_id}, offer ${offer.id} at ${offer.price_usdg_per_gpu_hour} USDG/h incl. fee`);
  const t0 = Date.now();
  const end = await drive(buyer, job.id, { timeoutS: 25 * 60 });
  const r: any = await buyer.c.receipts.get(job.id).catch(() => null);
  // fee math to the atomic unit (USDG has 6 decimals)
  const net = perSeconds(toRaw(PRICE), 900);
  const fee = bpsOf(net, 300);
  const exp = { provider_net_usdg: fromRaw(net), attesta_fee_usdg: fromRaw(fee), total_usdg: fromRaw(net + fee) };
  const got = r ? { provider_net_usdg: r.amounts.provider_net_usdg, attesta_fee_usdg: r.amounts.attesta_fee_usdg, refunded_usdg: r.amounts.refunded_usdg, fee_bps: r.amounts.attesta_fee_bps } : null;
  const math = !!got && got.provider_net_usdg === exp.provider_net_usdg && got.attesta_fee_usdg === exp.attesta_fee_usdg && got.fee_bps === 300 && toRaw(exp.total_usdg) >= toRaw('10');
  sc('happy_path', {
    result: end?.state === 'settled' && end.verified_intervals === 1 && math ? 'PASS' : 'FAIL',
    job_id: job.id,
    state: end?.state,
    verified_intervals: end?.verified_intervals,
    minutes: Math.round((Date.now() - t0) / 600) / 100,
    expected: exp,
    receipt_amounts: got,
    receipt_hash: r?.receipt_hash ?? null,
    votes: r ? { attest: (r.attestation?.votes ?? []).map((v: any) => `${v.seat}:${v.kind}`), interval0: (r.intervals?.[0]?.votes ?? []).map((v: any) => `${v.seat}:${v.kind}`) } : null,
    streams: r?.bull?.streams?.map((s: any) => ({ key: s.key, payee: s.payee, deposit: s.deposit_usdg, vested: s.vested_usdg, status: s.status })),
    note: 'streams are simulated (fake Timotheia): balances are the simulated vesting, checked to 1e-6 USDG against the fee math',
  });
  await stop('agent');
  await stop('api');
}

let failed = false;
try {
  for (const p of SEAT_PORTS) await fetch(`http://127.0.0.1:${p}/health`).catch(() => null); // seats started outside are reused if up
  if (!process.argv.includes('--happy-only')) await phaseFailures();
  if (!process.argv.includes('--failures-only')) await phaseHappy();
} catch (e) {
  failed = true;
  report.error = (e as Error).stack;
  console.error(`RUN FAILED: ${(e as Error).message}`);
} finally {
  for (const n of [...procs.keys()]) await stop(n);
  report.finished_utc = new Date().toISOString();
  writeFileSync(E.SCENARIO_REPORT ?? 'testnet-report.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.scenarios, null, 2));
  process.exit(failed ? 1 : 0);
}
