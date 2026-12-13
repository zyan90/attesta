// Signs the buyer's usage report for the onchain verifier, for buyers that are programs with a wallet key (people
// sign on the job page instead). Run it anywhere once the rental has ended; it waits until the job is closed on the
// verifier, then signs the report Attesta built from daemons/buyer-observer.ts's readings, and Attesta relays it.
//
//   ATTESTA_URL=https://...  BUYER_API_KEY=atk_...  BUYER_PRIVATE_KEY=0x...  JOB_ID=job_...  node daemons/buyer-sign.ts
//
// The key must be the wallet that booked the job. It only signs this one commit; it sends no transaction.
process.env.TZ = 'UTC';
import { createClient } from '../src/sdk/client.ts';
import { signerFromKey } from '../src/trust/signing.ts';

const env = process.env;
const need = (k: string) => env[k] ?? (console.error(`missing ${k}`), process.exit(1));
const client = createClient({ baseUrl: need('ATTESTA_URL'), apiKey: need('BUYER_API_KEY') });
const signer = signerFromKey(need('BUYER_PRIVATE_KEY'));
const jobId = need('JOB_ID');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 180; i++) {
  const v: any = (await client.jobs.verifier(jobId)).verifier;
  if (v.status === 'not_linked' || v.status === 'skipped') {
    console.error(`this job is not on the verifier (${v.reason ?? v.status})`);
    process.exit(1);
  }
  if (v.buyer_report?.state && v.buyer_report.state !== 'none') {
    console.log(`already ${v.buyer_report.state}`);
    process.exit(0);
  }
  const b = v.buyer_report;
  if (b?.typed_data) {
    const r = b.report;
    console.log(`signing: ${r.billedS} s billed at ${r.priceMicroPerHour} micro-USDG/h, uptime ${r.uptimeBps / 100}%, ${r.gpuCount} GPU(s)`);
    const signature = await signer.signTypedData(b.typed_data);
    const out: any = await client.jobs.verifierCommit(jobId, signature);
    console.log(`signed and queued; Attesta commits it now and reveals it after ${out.reveal_after}`);
    process.exit(0);
  }
  if (v.status === 'closed' && !b?.observed) {
    console.error('no readings from inside the rental: run daemons/buyer-observer.ts there next time');
    process.exit(1);
  }
  await sleep(10_000);
}
console.error('gave up waiting for the job to close on the verifier');
process.exit(1);
