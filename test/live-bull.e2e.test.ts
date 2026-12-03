// LIVE end-to-end against a deployed Attesta in BULL_MODE=http: real USDG, real Bull streams on chain.
// Skipped unless ATTESTA_LIVE_E2E=1. It never runs in CI. See docs/mainnet-runbook.md.
//
// Bull and USDG are NOT deployed on Robinhood testnet (checked 2026-11-30), so "Bull in http mode" means
// Robinhood Chain mainnet (4663). Run it only on purpose, with a dedicated buyer wallet that holds a
// little USDG and ETH, against a deployment whose operator has approved the spend.
//
//   ATTESTA_LIVE_E2E=1                   required: opt in
//   ATTESTA_LIVE_URL=https://...         required: the Attesta API base URL
//   ATTESTA_LIVE_BUYER_KEY=0x...         required: the dedicated test buyer's private key (from your shell only)
//   ATTESTA_LIVE_MAX_USDG=25             refuse if the quote's max exposure is above this (default 25)
//   ATTESTA_LIVE_HOURS=0.5               rental length; 0.5 = two 15-minute intervals (default)
//   ATTESTA_LIVE_SKU=H100                H100 or H200 (default H100)
//   ATTESTA_LIVE_RPC_URL=https://...     optional: RPC for sending; default the public RPC from /v1/config
//
// Covers: /v1/config pins, escrow (streams created paused until the panel verifies the node), the panel
// vote on the attestation, a metered interval verified by the panel, settlement (receipt with vested
// provider and fee amounts) and refund (cancelling the open interval returns the unvested USDG).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicClient, createWalletClient, decodeEventLog, defineChain, http, isAddressEqual, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createClient } from '../src/sdk/client.ts';
import { BullStreamsAbi } from '../indexer/abis/bull.ts';
import { LOCKED } from '../src/config.ts';
import { toRaw } from '../src/lib/money.ts';

const env = process.env;
const on = env.ATTESTA_LIVE_E2E === '1';
const skip = on ? false : 'live Bull e2e: set ATTESTA_LIVE_E2E=1 (real USDG on Robinhood Chain; see docs/mainnet-runbook.md)';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (s: string) => console.log(`[live ${new Date().toISOString().slice(11, 19)}] ${s}`);

async function until<T>(what: string, fn: () => Promise<T | undefined | false>, timeoutS: number, everyS = 10): Promise<T> {
  const end = Date.now() + timeoutS * 1000;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${timeoutS} s waiting for ${what}`);
    await sleep(everyS * 1000);
  }
}

test('live: escrow, panel vote, metered interval, settlement and refund through Bull on Robinhood Chain', { skip, timeout: 60 * 60_000 }, async () => {
  const base = env.ATTESTA_LIVE_URL ?? '';
  const key = env.ATTESTA_LIVE_BUYER_KEY ?? '';
  assert.match(base, /^https?:\/\//, 'ATTESTA_LIVE_URL');
  assert.match(key, /^0x[0-9a-fA-F]{64}$/, 'ATTESTA_LIVE_BUYER_KEY must be a 0x private key');
  const maxUsdg = env.ATTESTA_LIVE_MAX_USDG ?? '25';
  const hours = Number(env.ATTESTA_LIVE_HOURS ?? '0.5');
  const sku = (env.ATTESTA_LIVE_SKU ?? 'H100') as 'H100' | 'H200';

  // 1. the deployment's public config must match the pins this build was made with
  const cfg: any = await (await fetch(`${base.replace(/\/$/, '')}/v1/config`)).json();
  assert.equal(cfg.bull.mode, 'http', 'the deployment must run BULL_MODE=http');
  assert.equal(cfg.chain_id, LOCKED.chainId);
  assert.ok(isAddressEqual(cfg.usdg.address, LOCKED.usdg as Hex), 'USDG pin');
  assert.ok(isAddressEqual(cfg.bull.stream, LOCKED.bull.stream as Hex), 'Bull stream contract pin');
  assert.ok(toRaw(maxUsdg) <= toRaw(cfg.job.max_usdg), `ATTESTA_LIVE_MAX_USDG must not exceed the job cap ${cfg.job.max_usdg}`);
  const chain = defineChain({ id: cfg.chain_id, name: cfg.network, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [env.ATTESTA_LIVE_RPC_URL || cfg.public_rpc_url] } } });
  const account = privateKeyToAccount(key as Hex);
  const wallet = createWalletClient({ account, chain, transport: http() });
  const pub = createPublicClient({ chain, transport: http() });
  log(`buyer ${account.address} on ${cfg.network} (${cfg.chain_id}), cap ${maxUsdg} USDG`);

  // 2. sign in with the wallet
  const c = createClient({ baseUrl: base });
  const ch = await c.auth.challenge(account.address, 'buyer');
  await c.auth.login(ch.nonce, await account.signMessage({ message: ch.message }), 'live-e2e');

  // 3. cheapest 1-GPU offer, a quote under the cap, a spend preview, launch
  const offers: any = await c.offers.search({ sku, gpus: 1 });
  const offer = offers.offers[0]; // ranked by price incl. fees
  assert.ok(offer, `no 1-GPU ${sku} offer is listed`);
  const q: any = await c.quotes.create({ sku, gpus: 1, trust_class: offer.trust_class, hours, offer_id: offer.id });
  assert.ok(toRaw(q.max_exposure_usdg) <= toRaw(maxUsdg), `quote exposure ${q.max_exposure_usdg} USDG is above ATTESTA_LIVE_MAX_USDG=${maxUsdg}`);
  const pv: any = await c.spend.preview({ action: 'launch', quote_id: q.quote_id });
  assert.ok(pv.allowed, `spend policy refused: ${pv.denials?.join('; ')}`);
  let job: any = await c.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, workload: { image: 'nvidia/cuda:12.4.1-base-ubuntu22.04', command: 'nvidia-smi && sleep infinity' } });
  log(`job ${job.id}: ${q.planned_intervals} x ${q.interval_minutes} min, exposure ${q.max_exposure_usdg} USDG`);

  // send every pending fund action from the buyer wallet; the stream id comes from StreamCreated
  const fund = async (view: any) => {
    let v = view;
    for (const a of v.next_actions.filter((x: any) => x.kind === 'fund')) {
      const hashes: Hex[] = [];
      let streamId: string | undefined;
      for (const s of a.steps as { name: string; transaction: { to: Hex; data: Hex; value?: string } }[]) {
        const hash = await wallet.sendTransaction({ to: s.transaction.to, data: s.transaction.data, value: BigInt(s.transaction.value ?? 0) });
        const rc = await pub.waitForTransactionReceipt({ hash });
        assert.equal(rc.status, 'success', `${s.name} reverted: ${hash}`);
        hashes.push(hash);
        for (const l of rc.logs) {
          if (!isAddressEqual(l.address, LOCKED.bull.stream as Hex)) continue;
          try {
            const ev: any = decodeEventLog({ abi: BullStreamsAbi, data: l.data, topics: l.topics });
            if (ev.eventName === 'StreamCreated' && isAddressEqual(ev.args.payer, account.address)) streamId = ev.args.id.toString();
          } catch {
            /* another event */
          }
        }
      }
      assert.ok(streamId, `no StreamCreated for ${a.stream_key}`);
      log(`funded ${a.stream_key}: stream ${streamId} (${a.amount_usdg} USDG)`);
      v = await c.jobs.funded(v.id, a.stream_key, streamId!, hashes);
    }
    return v;
  };

  try {
    // 4. escrow: streams exist on chain and stay paused until the panel verifies the node
    job = await fund(job);
    assert.equal(job.state, 'provisioning');
    assert.ok(job.streams.filter((s: any) => s.stream_id).every((s: any) => s.status === 'paused'), 'streams are paused while provisioning');

    // 5. the panel votes on the attestation, payments resume
    job = await until('streaming', async () => {
      const v: any = await c.jobs.get(job.id);
      assert.ok(!['credit_issued', 'closed', 'failed'].includes(v.state), `job ended early: ${v.state} ${v.close_reason ?? ''}`);
      return v.state === 'streaming' && v;
    }, 30 * 60);
    log('attestation verified by the panel; streaming');

    // 6. the first interval is metered and verified by the panel
    const ivSeconds = q.interval_minutes * 60;
    job = await until('interval 0 verified', async () => {
      const v: any = await c.jobs.get(job.id);
      return v.verified_intervals >= 1 && v;
    }, ivSeconds + 10 * 60, 20);
    log(`interval 0 verified (${job.state})`);

    // 7. fund the next interval, run a minute, close early: refund of the unvested part
    if (job.next_actions.some((x: any) => x.kind === 'fund')) {
      job = await fund(job);
      await sleep(60_000);
    }
  } finally {
    const cpv: any = await c.spend.preview({ action: 'close', job_id: job.id }).catch(() => null);
    if (cpv?.preview_id) await c.jobs.close(job.id, cpv.preview_id).catch((e: Error) => log(`close: ${e.message}`));
    const v: any = await c.jobs.get(job.id);
    for (const a of v.next_actions.filter((x: any) => x.kind === 'cancel')) {
      const hash = await wallet.sendTransaction({ to: a.transaction.to, data: a.transaction.data, value: 0n });
      await pub.waitForTransactionReceipt({ hash });
      log(`cancelled stream ${a.stream_id}: ${hash}`);
    }
  }

  // 8. settlement: the receipt shows the panel's votes, the vested amounts and the refund
  const r: any = await until('receipt', () => c.receipts.get(job.id), 10 * 60, 15);
  assert.equal(r.version, 'attesta.receipt.v1');
  assert.ok(r.attestation?.verified, 'attestation verified');
  assert.ok(r.attestation.votes.filter((x: any) => x.kind === 'attest_ok').length >= r.panel.threshold, 'attestation met the panel threshold');
  const iv0 = r.intervals.find((i: any) => i.index === 0);
  assert.ok(iv0?.meter, 'interval 0 has a signed meter');
  assert.ok(iv0.votes.length >= r.panel.threshold, 'interval 0 has panel votes');
  assert.ok(toRaw(r.amounts.provider_net_usdg) > 0n, 'provider was paid');
  assert.ok(toRaw(r.amounts.attesta_fee_usdg) > 0n, 'fee vested');
  if (r.bull.streams.some((x: any) => x.status === 'cancelled')) assert.ok(toRaw(r.amounts.refunded_usdg) > 0n, 'cancelling the open interval refunded the unvested USDG');
  log(`settled: provider ${r.amounts.provider_net_usdg}, fee ${r.amounts.attesta_fee_usdg}, refunded ${r.amounts.refunded_usdg} USDG; receipt ${r.receipt_hash}`);
});
