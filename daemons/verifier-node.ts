// Puts a provider node on the onchain Attesta verifier, once per node. The agent key signs the node record and
// Attesta relays it (registerNodeBySig), so the agent needs no gas. Run it on the GPU host with the agent's env:
//
//   ATTESTA_URL=https://...  PROVIDER_API_KEY=atk_...  AGENT_PRIVATE_KEY=0x...  NODE_ID=node-1 \
//   VERIFIER_GPU_NAME="NVIDIA H100 80GB HBM3"  VERIFIER_VRAM_MIB=81559  node daemons/verifier-node.ts
//
// The GPU name and memory are read from nvidia-smi when the two VERIFIER_ values are not set.
process.env.TZ = 'UTC';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createClient } from '../src/sdk/client.ts';
import { signerFromKey } from '../src/trust/signing.ts';

const env = process.env;
const need = (k: string) => env[k] ?? (console.error(`missing ${k}`), process.exit(1));

async function gpuInfo(): Promise<{ name: string; vramMib: number } | null> {
  try {
    const { stdout } = await promisify(execFile)('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { timeout: 10_000 });
    const rows = stdout.trim().split('\n').filter(Boolean).map((l) => l.split(',').map((x) => x.trim()));
    if (!rows.length) return null;
    return { name: rows[0]![0]!, vramMib: Math.min(...rows.map((r) => Number(r[1]))) };
  } catch {
    return null;
  }
}

const client = createClient({ baseUrl: need('ATTESTA_URL'), apiKey: need('PROVIDER_API_KEY') });
const signer = signerFromKey(need('AGENT_PRIVATE_KEY'));
const nodeId = need('NODE_ID');
const probe = env.VERIFIER_GPU_NAME && env.VERIFIER_VRAM_MIB ? null : await gpuInfo();
const gpuName = env.VERIFIER_GPU_NAME ?? probe?.name;
const vramMib = Number(env.VERIFIER_VRAM_MIB ?? probe?.vramMib);
if (!gpuName || !Number.isSafeInteger(vramMib) || vramMib <= 0) {
  console.error('set VERIFIER_GPU_NAME and VERIFIER_VRAM_MIB (nvidia-smi was not available to read them)');
  process.exit(1);
}

const prep: any = await client.providers.verifierNodePrepare({ node_id: nodeId, agent: signer.address, gpu_name: gpuName, vram_mib: vramMib });
console.log(`node ${nodeId}: ${prep.record.gpuCount} x ${gpuName}, ${vramMib} MiB, agent ${signer.address}`);
const signature = await signer.signTypedData({ ...prep.typed_data, message: { ...prep.typed_data.message, priceMicroPerHour: BigInt(prep.typed_data.message.priceMicroPerHour) } });
await client.providers.verifierNode(nodeId, prep.record, signature);
console.log('signed; Attesta is putting the node on the verifier');
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  const s: any = await client.providers.verifierNodeStatus(nodeId);
  if (s.status === 'registered') {
    console.log(`registered on the verifier as node ${s.node_idx}`);
    process.exit(0);
  }
  if (s.status === 'error') {
    console.error(`the verifier refused the node: ${s.error}`);
    process.exit(1);
  }
}
console.error('still queued after 5 minutes: check later with GET /v1/providers/me/verifier-node/<node id>');
