// Provider side of NVIDIA GPU attestation: collect raw GPU evidence for a nonce, to send with an attestation
// report. Attesta (and every verifier seat) then sends that evidence to NVIDIA's NRAS itself (src/trust/nras.ts).
//
// The collector is the operator's own command (GPU_EVIDENCE_CMD), for example a short script around NVIDIA's
// nv-attestation-sdk that collects evidence for the nonce in ATTESTA_NONCE and prints it. It must print the
// base64 of the evidence JSON that parseGpuEvidence accepts (the SDK's evidence list, or
// {"arch":"HOPPER","evidence_list":[{"evidence","certificate"}]}).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { parseGpuEvidence } from './nras.ts';

/** A fresh 32-byte hex nonce, the form NVIDIA's attestation needs. */
export const newGpuNonce = () => randomBytes(32).toString('hex');

export async function collectGpuEvidence(cmd: string, nonce: string, opts: { timeoutMs?: number; gpus?: number } = {}): Promise<string> {
  if (!/^[0-9a-f]{64}$/i.test(nonce)) throw new Error('GPU evidence needs a 32-byte hex nonce (64 hex characters)');
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(cmd, { shell: true, env: { ...process.env, ATTESTA_NONCE: nonce.toLowerCase() }, stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`GPU_EVIDENCE_CMD timed out after ${(opts.timeoutMs ?? 120_000) / 1000} s`));
    }, opts.timeoutMs ?? 120_000);
    child.stdout.on('data', (d) => {
      buf += d;
      if (buf.length > 1_000_000) child.kill();
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(buf.trim());
      else reject(new Error(`GPU_EVIDENCE_CMD exited with ${code}`));
    });
  });
  if (!out || !/^[A-Za-z0-9+/=\s]+$/.test(out)) throw new Error('GPU_EVIDENCE_CMD must print base64 evidence');
  const b64 = out.replace(/\s+/g, '');
  const ev = parseGpuEvidence(b64); // throws on a shape NRAS would not accept
  if (opts.gpus !== undefined && ev.evidence_list.length !== opts.gpus) throw new Error(`GPU_EVIDENCE_CMD returned evidence for ${ev.evidence_list.length} GPUs, the node has ${opts.gpus}`);
  return b64;
}
