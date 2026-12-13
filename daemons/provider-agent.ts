// Attesta provider agent. Runs on a direct GPU host. It heartbeats, refreshes the node
// attestation, attests each assigned job with the job's nonce, samples GPU telemetry and
// signs one meter per funded interval. It never holds buyer funds.
//
//   ATTESTA_URL=https://...  PROVIDER_API_KEY=atk_...  AGENT_PRIVATE_KEY=0x...  NODE_ID=node-1 \
//   GPU_UUIDS=GPU-aaa,GPU-bbb  MEASUREMENT=sha256:...  SKU=H100  [SIMULATE=1]  node daemons/provider-agent.ts
//
// Workload execution (docker run of the job image) is the operator's runtime hook: set
// RUN_HOOK to a script that receives JOB_ID / IMAGE / COMMAND in env.
//
// Onchain verifier usage reports (optional): VERIFIER_REPORTS=1 VERIFIER_GPU_NAME=<nvidia-smi name>
// VERIFIER_VRAM_MIB=<memory.total> and either VERIFIER_BENCH or VERIFIER_TFLOPS_MILLI. VERIFIER_BENCH is the
// throughput benchmark command (bench/ in zyan90/attesta-verifier), e.g. "docker run --rm --gpus all attesta/bench":
// the agent runs it for 20 s before each job's RUN_HOOK, while the GPUs are still idle, and reports that job's
// figure. VERIFIER_TFLOPS_MILLI is a fixed figure you measured yourself (used when the benchmark fails or is unset).
// The verifier fails the throughput field below the SKU floor (H100/H200: 501,300 milli-TFLOPS). After each job the agent signs its report with AGENT_PRIVATE_KEY and Attesta relays it
// (no gas needed). Register the node first: node daemons/verifier-node.ts.
process.env.TZ = 'UTC'; // all times are UTC
import { spawn } from 'node:child_process';
import { createClient } from '../src/sdk/client.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { sampleGpus, signedMeter, signedReport, simulatedSamples, type GpuSample } from './agent-core.ts';
import { ProviderReporter } from '../src/verifierLink/agent.ts';
import { runBench } from '@attesta/core/collectors';

const env = process.env;
const need = (k: string) => env[k] ?? (console.error(`missing ${k}`), process.exit(1));
const client = createClient({ baseUrl: need('ATTESTA_URL'), apiKey: need('PROVIDER_API_KEY') });
const signer = signerFromKey(need('AGENT_PRIVATE_KEY'));
const nodeId = need('NODE_ID');
const uuids = need('GPU_UUIDS').split(',');
const measurement = need('MEASUREMENT');
const sku = env.SKU ?? 'H100';
const simulate = env.SIMULATE === '1';
const nowS = () => Math.floor(Date.now() / 1000);

const reporter =
  env.VERIFIER_REPORTS === '1'
    ? new ProviderReporter({ uuids, gpuName: need('VERIFIER_GPU_NAME'), vramMib: Number(need('VERIFIER_VRAM_MIB')), tflopsMilli: Number(env.VERIFIER_TFLOPS_MILLI ?? (env.VERIFIER_BENCH ? 0 : need('VERIFIER_TFLOPS_MILLI'))), signTypedData: (td) => signer.signTypedData(td), nowS, log: (m) => console.log(m) })
    : null;
const samples = new Map<string, GpuSample[]>(); // job -> samples this interval
const started = new Set<string>();
let lastNodeAttest = 0;

async function telemetry() {
  return simulate ? simulatedSamples(uuids, sku) : ((await sampleGpus()) ?? []);
}

async function loop() {
  if (nowS() - lastNodeAttest > 1800) {
    const { report, signature } = await signedReport(signer, { node_id: nodeId, platform: 'gpu', gpu_uuids: uuids, measurement, nonce: `node:${nowS()}` }, nowS());
    const r = await client.providers.attestNode(report, signature);
    console.log('node attestation', r);
    lastNodeAttest = nowS();
  }
  const hb: any = await client.providers.heartbeat([{ node_id: nodeId, available: true }]);
  reporter?.seen(new Set((hb.assignments as any[]).filter((a) => a.node_id === nodeId && a.action !== 'stop').map((a) => a.job_id)));
  for (const a of hb.assignments as any[]) {
    if (a.node_id !== nodeId) continue;
    if (a.action === 'run' && !started.has(a.job_id)) {
      started.add(a.job_id);
      const hook = () => {
        if (!env.RUN_HOOK) return;
        const child = spawn(env.RUN_HOOK, { stdio: 'inherit', env: { ...env, JOB_ID: a.job_id, IMAGE: a.workload?.image ?? '', COMMAND: a.workload?.command ?? '' } });
        child.on('error', (e) => console.error(`RUN_HOOK failed for ${a.job_id}: ${e.message}`));
      };
      // the throughput benchmark runs first, on idle GPUs, then the workload starts (not awaited: the loop goes on)
      if (reporter && env.VERIFIER_BENCH && !simulate) {
        const jobId = a.job_id;
        runBench(env.VERIFIER_BENCH.split(' ').filter(Boolean))
          .then((b) => {
            reporter.measured(jobId, b.tflopsMilli);
            console.log(`job ${jobId} benchmark: ${b.tflopsMilli / 1000} TFLOPS (lowest of ${b.gpus.length} GPU(s))`);
          })
          .catch((e) => console.error(`job ${jobId} benchmark failed (${(e as Error).message}); reporting VERIFIER_TFLOPS_MILLI`))
          .finally(hook);
      } else hook();
    }
    if (a.state === 'provisioning' && !a.attested) {
      const { report, signature } = await signedReport(signer, { node_id: nodeId, platform: 'gpu', gpu_uuids: uuids, measurement, nonce: a.attestation_nonce }, nowS());
      const r: any = await client.providers.attestJob(a.job_id, report, signature);
      console.log(`job ${a.job_id} attested -> ${r.state}`);
    }
    if (a.interval && a.interval.state === 'streaming') {
      const s = samples.get(a.job_id) ?? [];
      s.push(...(await telemetry()));
      samples.set(a.job_id, s);
      if (nowS() >= a.interval.end && !a.interval.metered) {
        const { meter, signature } = await signedMeter(signer, { job_id: a.job_id, interval_index: a.interval.index, interval_start: a.interval.start, interval_end: a.interval.end, gpu_uuids: uuids, attestation_quote_hash: a.attestation_hash ?? '' }, s);
        await client.providers.pushMeter(a.job_id, meter, signature);
        reporter?.meter(a.job_id, meter.interval_start, meter.interval_end, meter.health !== 'fail' && meter.ecc_uncorrected === 0);
        samples.delete(a.job_id);
        console.log(`job ${a.job_id} interval ${a.interval.index} metered`);
      }
    }
    if (a.action === 'stop') {
      started.delete(a.job_id);
      reporter?.stopped(a.job_id);
    }
  }
  if (reporter) await reporter.tick(client.providers);
}

console.log(`provider agent ${signer.address} node ${nodeId} (${simulate ? 'simulated' : 'nvidia-smi'} telemetry)`);
if (!simulate) {
  const probe = await sampleGpus();
  if (!probe?.length) {
    console.error('nvidia-smi returned no GPUs. Install the NVIDIA driver, or set SIMULATE=1 for a dry run. Exiting.');
    process.exit(1);
  }
  const missing = uuids.filter((u) => !probe.some((g) => g.uuid === u));
  if (missing.length) console.error(`warning: GPU_UUIDS not found on this host: ${missing.join(', ')}`);
}
setInterval(() => loop().catch((e) => console.error('loop error:', e.message)), 10_000);
void loop().catch((e) => console.error('loop error:', e.message));
