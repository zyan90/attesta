// End-to-end demo over the real REST API with simulated Bull + a simulated clock:
// a provider lists an H100, a buyer rents it, two 15-minute intervals verify, the buyer stops
// early, gets unvested USDG back, and a public receipt is printed.
import { launch, world } from '../test/helpers.ts';

const say = (s: string) => console.log(`\n▸ ${s}`);
const w = await world();
try {
  const p = await w.addProvider({ price: '2.40' });
  say(`provider ${p.id} bonded, attested and listed (H100, 2.40 USDG/GPU-hour net)`);
  console.log(await w.buyer.client.offers.search({ sku: 'H100' }));

  const { q, pv, job } = await launch(w, { hours: 6 });
  say('quote');
  console.log(q);
  say('spend preview (mandatory)');
  console.log(pv);
  say(`launched ${job.id}: buyer signs ${job.next_actions.length} Timotheia stream transactions (fee + first interval)`);

  await w.fund(job.id, job);
  let v: any = await p.attestJob(job.id);
  say(`2-of-3 panel verified the attestation -> ${v.state}`);

  for (let i = 0; i < 2; i++) {
    w.clock.advance(900);
    await p.meter(job.id);
    v = await w.fund(job.id);
    say(`interval ${i} metered + verified; next interval funded -> ${v.state} (${v.verified_intervals} verified)`);
  }
  w.clock.advance(300);
  const cpv: any = await w.buyer.client.spend.preview({ action: 'close', job_id: job.id });
  v = await w.buyer.client.jobs.close(job.id, cpv.preview_id);
  say(`buyer closes early -> ${v.state}; streams paused, cancel transactions returned`);
  v = await w.cancelAll(job.id);
  say(`buyer cancelled -> ${v.state}`);
  const r: any = await w.buyer.client.receipts.get(job.id);
  say('public receipt (summary)');
  console.log({ receipt_hash: r.receipt_hash, amounts: r.amounts, streams: r.bull.streams.map((s: any) => ({ key: s.key, vested: s.vested_usdg, status: s.status })), panel: r.panel.disclosure });
} finally {
  await w.close();
}
