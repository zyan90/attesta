// The buyer's own GPU readings for the onchain verifier. Run it INSIDE the rental (it needs nvidia-smi there):
//
//   ATTESTA_URL=https://...  BUYER_API_KEY=atk_...  JOB_ID=job_...  BUYER_BENCH=/usr/local/bin/bench  node daemons/buyer-observer.ts
//
// Start it before your own workload: with BUYER_BENCH (the throughput benchmark from zyan90/attesta-verifier bench/,
// as a binary or a docker command) it first measures the GPUs for 20 s. Or set BUYER_TFLOPS_MILLI to a figure you
// measured yourself. Without either your report states 0 and the verifier's throughput field fails, so the verdict
// cannot be a match.
//
// Every minute it reads the GPUs it can see; when all of them answer, that minute counts as up. It sends the readings
// to Attesta every 5 minutes. They become the buyer's usage report, which the buyer then signs after the rental
// (on the job page, or with daemons/buyer-sign.ts). It needs no wallet key and never moves money.
process.env.TZ = 'UTC';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createClient } from '../src/sdk/client.ts';
import { runBench } from '@attesta/core/collectors';

const env = process.env;
const need = (k: string) => env[k] ?? (console.error(`missing ${k}`), process.exit(1));
const client = createClient({ baseUrl: need('ATTESTA_URL'), apiKey: need('BUYER_API_KEY') });
const jobId = need('JOB_ID');
const EVERY_S = 60;
const SEND_EVERY_S = 300;
const nowS = () => Math.floor(Date.now() / 1000);

async function read(): Promise<{ uuid: string; name: string; mem: number }[] | null> {
  try {
    const { stdout } = await promisify(execFile)('nvidia-smi', ['--query-gpu=uuid,name,memory.total', '--format=csv,noheader,nounits'], { timeout: 10_000 });
    return stdout.trim().split('\n').filter(Boolean).map((l) => {
      const [uuid, name, mem] = l.split(',').map((x) => x.trim());
      return { uuid: uuid!, name: name!, mem: Number(mem) };
    });
  } catch {
    return null;
  }
}

const first = await read();
if (!first?.length) {
  console.error('nvidia-smi shows no GPUs here. Run this inside the rental.');
  process.exit(1);
}
const expected = first.map((g) => g.uuid);
let tflopsMilli = Number(env.BUYER_TFLOPS_MILLI ?? 0);
if (env.BUYER_BENCH) {
  try {
    const b = await runBench(env.BUYER_BENCH.split(' ').filter(Boolean));
    tflopsMilli = b.tflopsMilli;
    console.log(`benchmark: ${b.tflopsMilli / 1000} TFLOPS (lowest of ${b.gpus.length} GPU(s))`);
  } catch (e) {
    console.error(`benchmark failed: ${(e as Error).message}${tflopsMilli ? '; using BUYER_TFLOPS_MILLI' : ''}`);
  }
}
const up: [number, number][] = [];
let last = nowS();
let sentAt = 0;

async function step() {
  const now = nowS();
  const gpus = await read();
  const healthy = Boolean(gpus && expected.every((u) => gpus.some((g) => g.uuid === u)));
  const prev = up[up.length - 1];
  if (healthy) {
    if (prev && prev[1] >= last) prev[1] = now;
    else up.push([last, now]);
  }
  last = now;
  if (now - sentAt >= SEND_EVERY_S) {
    await client.jobs.verifierObservation(jobId, { uuids: expected, gpu_name: first![0]!.name, vram_mib: Math.min(...first!.map((g) => g.mem)), up, tflops_milli: tflopsMilli });
    sentAt = now;
    console.log(`readings sent (${up.length} up periods)`);
  }
}

console.log(`watching ${expected.length} GPU(s) for job ${jobId}`);
setInterval(() => step().catch((e) => console.error('observer:', e.message)), EVERY_S * 1000);
