// Attesta provider agent. Runs on a direct GPU host. It heartbeats, refreshes the node
// attestation, attests each assigned job with the job's nonce, samples GPU telemetry and
// signs one meter per funded interval. It never holds buyer funds.
//
//   ATTESTA_URL=https://...  PROVIDER_API_KEY=atk_...  AGENT_PRIVATE_KEY=0x...  NODE_ID=node-1 \
//   GPU_UUIDS=GPU-aaa,GPU-bbb  MEASUREMENT=sha256:...  SKU=H100  [SIMULATE=1]  node daemons/provider-agent.ts
//
// GPU_EVIDENCE_CMD (optional, needed for bonded+attested at 3%): a command that collects NVIDIA GPU evidence
// for the nonce in ATTESTA_NONCE and prints it as base64 (for example around NVIDIA's nv-attestation-sdk).
// The agent attaches it to every attestation; Attesta verifies it with NVIDIA (NRAS). Without it the node
// attests without hardware evidence and the provider stays bonded (5%).
//
// Workload execution (docker run of the job image) is the operator's runtime hook: set
// RUN_HOOK to a script that receives JOB_ID / IMAGE / COMMAND in env.
import { collectGpuEvidence, newGpuNonce } from '../src/trust/gpuEvidence.ts';
process.env.TZ = 'UTC'; // all times are UTC
import { spawn } from 'node:child_process';
import { createClient } from '../src/sdk/client.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { sampleGpus, signedMeter, signedReport, simulatedSamples, type GpuSample } from './agent-core.ts';

const env = process.env;
const need = (k: string) => env[k] ?? (console.error(`missing ${k}`), process.exit(1));
const client = createClient({ baseUrl: need('ATTESTA_URL'), apiKey: need('PROVIDER_API_KEY') });
const signer = signerFromKey(need('AGENT_PRIVATE_KEY'));
const nodeId = need('NODE_ID');
const uuids = need('GPU_UUIDS').split(',');
const measurement = need('MEASUREMENT');
const sku = env.SKU ?? 'H100';
const simulate = env.SIMULATE === '1';
const evidenceCmd = env.GPU_EVIDENCE_CMD ?? '';
/** NVIDIA evidence for this nonce when GPU_EVIDENCE_CMD is set (hardware attestation), else none. */
const withEvidence = async (nonce: string) => (evidenceCmd ? { evidence: await collectGpuEvidence(evidenceCmd, nonce, { gpus: uuids.length }) } : {});
const nowS = () => Math.floor(Date.now() / 1000);

const samples = new Map<string, GpuSample[]>(); // job -> samples this interval
const started = new Set<string>();
let lastNodeAttest = 0;

async function telemetry() {
  return simulate ? simulatedSamples(uuids, sku) : ((await sampleGpus()) ?? []);
}

async function loop() {
  if (nowS() - lastNodeAttest > 1800) {
    // with GPU evidence the nonce must be 32-byte hex (NVIDIA's format); NRAS tokens are short-lived, so they stay fresh
    const nonce = evidenceCmd ? newGpuNonce() : `node:${nowS()}`;
    const { report, signature } = await signedReport(signer, { node_id: nodeId, platform: 'gpu', gpu_uuids: uuids, measurement, nonce, ...(await withEvidence(nonce)) }, nowS());
    const r = await client.providers.attestNode(report, signature);
    console.log('node attestation', r);
    lastNodeAttest = nowS();
  }
  const hb: any = await client.providers.heartbeat([{ node_id: nodeId, available: true }]);
  for (const a of hb.assignments as any[]) {
    if (a.node_id !== nodeId) continue;
    if (a.action === 'run' && !started.has(a.job_id)) {
      started.add(a.job_id);
      if (env.RUN_HOOK) {
        const child = spawn(env.RUN_HOOK, { stdio: 'inherit', env: { ...env, JOB_ID: a.job_id, IMAGE: a.workload?.image ?? '', COMMAND: a.workload?.command ?? '' } });
        child.on('error', (e) => console.error(`RUN_HOOK failed for ${a.job_id}: ${e.message}`));
      }
    }
    if (a.state === 'provisioning' && !a.attested) {
      const { report, signature } = await signedReport(signer, { node_id: nodeId, platform: 'gpu', gpu_uuids: uuids, measurement, nonce: a.attestation_nonce, ...(await withEvidence(a.attestation_nonce)) }, nowS());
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
        samples.delete(a.job_id);
        console.log(`job ${a.job_id} interval ${a.interval.index} metered`);
      }
    }
    if (a.action === 'stop') started.delete(a.job_id);
  }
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
