// Signed usage metering (brief §5.3.2). A meter is billable only if it is signed by the
// provider's registered agent key, covers exactly the funded interval, is bound to the
// verified attestation, and reports healthy GPUs with no uncorrected ECC errors.
import { LOCKED } from '../config.ts';
import { hashOf } from '../lib/util.ts';
import type { Interval, Job, Meter, Provider } from '../domain/types.ts';
import { verifySigned } from './signing.ts';

export async function checkMeter(job: Job, interval: Interval, provider: Provider, meter: Meter, signature: string, seenNonces: { has(nonce: string): boolean }): Promise<{ ok: boolean; reason?: string }> {
  if (!meter || typeof meter !== 'object' || !Array.isArray(meter.gpu_uuids) || typeof meter.gpu_model !== 'string' || typeof meter.nonce !== 'string') return { ok: false, reason: 'malformed meter' };
  if (!(await verifySigned('meter_v1', meter, signature, provider.agentKey))) return { ok: false, reason: 'bad meter signature' };
  if (meter.job_id !== job.id || meter.interval_index !== interval.index) return { ok: false, reason: 'meter is for another job or interval' };
  if (interval.start === undefined || interval.end === undefined) return { ok: false, reason: 'interval not started' };
  const tol = 30;
  if (Math.abs(meter.interval_start - interval.start) > tol || Math.abs(meter.interval_end - interval.end) > tol) return { ok: false, reason: 'meter window does not match the funded interval' };
  if (meter.interval_end <= meter.interval_start) return { ok: false, reason: 'non-monotonic timestamps' };
  if (seenNonces.has(meter.nonce)) return { ok: false, reason: 'replayed meter nonce' };
  if (!job.attestation?.verified || meter.attestation_quote_hash !== job.attestation.hash) return { ok: false, reason: 'meter not bound to the verified attestation' };
  if (meter.ecc_uncorrected > 0) return { ok: false, reason: 'uncorrected ECC errors' };
  if (meter.health === 'fail') return { ok: false, reason: 'GPU health failed' };
  const node = provider.nodes.find((n) => n.nodeId === job.nodeId);
  if (!node || meter.gpu_uuids.length !== job.gpus || !meter.gpu_uuids.every((u) => node.gpuUuids.includes(u))) return { ok: false, reason: 'meter GPUs do not match the job' };
  // the SKU id (H100) or NVIDIA's name for it (RTX4090 -> "RTX 4090"; the same text for H100/H200)
  const model = meter.gpu_model.toUpperCase();
  if (model.indexOf(job.sku) === -1 && model.indexOf(LOCKED.gpuName[job.sku]) === -1) return { ok: false, reason: 'GPU model does not match SKU' };
  return { ok: true };
}

export const meterHash = (meter: Meter, signature: string) => hashOf({ meter, signature });
