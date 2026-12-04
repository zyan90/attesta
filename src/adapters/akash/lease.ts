// Akash lease evidence, shared by the adapter (in the API) and every verifier seat (daemons/verifier.ts),
// so each seat re-reads the lease from Akash itself instead of trusting the API.
import type { AttestationReport } from '../../trust/attestation.ts';
import type { Sku } from '../../domain/types.ts';
import type { AkashClient, AkashDeployment, AkashLease, AkashProvider } from './client.ts';
import { AKASH_GPU } from './sdl.ts';

export interface EligibilityRules {
  minUptime7d: number;
  allowlist: string[];
  auditors: string[];
}

/** Audited, online, reliable providers only (and on the allowlist / audited by our auditors, when set). */
export function isEligibleAkashProvider(p: AkashProvider, r: EligibilityRules): boolean {
  if (!p.isOnline || !p.isAudited || p.uptime7d < r.minUptime7d) return false;
  if (r.allowlist.length && !r.allowlist.includes(p.owner)) return false;
  if (r.auditors.length && !(p.attributes ?? []).some((a) => a.auditedBy.some((x) => r.auditors.includes(x)))) return false;
  return true;
}

export function activeLease(dep: AkashDeployment): AkashLease | undefined {
  if (dep.deployment.state !== 'active') return undefined;
  return dep.leases.find((l) => l.state === 'active' && !l.closed_on);
}

/** Re-read the lease named in the evidence and check it is active, on an eligible provider, with the GPUs. */
export async function verifyAkashLease(r: AttestationReport, client: AkashClient, isEligibleOwner: (owner: string) => boolean): Promise<{ ok: boolean; reason?: string }> {
  let ev: { dseq: string; provider: string; sku: Sku; gpus: number };
  try {
    ev = JSON.parse(Buffer.from(r.evidence ?? '', 'base64').toString('utf8'));
  } catch {
    return { ok: false, reason: 'unreadable lease evidence' };
  }
  if (!ev || typeof ev.dseq !== 'string' || !AKASH_GPU[ev.sku]) return { ok: false, reason: 'unreadable lease evidence' };
  const dep = await client.deployment(ev.dseq);
  const lease = activeLease(dep);
  if (!lease) return { ok: false, reason: 'Akash lease is not active' };
  if (lease.id.provider !== ev.provider) return { ok: false, reason: 'lease provider differs from evidence' };
  if (!isEligibleOwner(lease.id.provider)) return { ok: false, reason: 'lease provider is not on the audited allowlist' };
  const want = AKASH_GPU[ev.sku]!.model;
  const found = (lease.detectedGpus?.services ?? []).flatMap((s) => s.gpus).filter((g) => g.model === want).reduce((n, g) => n + g.count, 0);
  if (found < ev.gpus || r.gpu_uuids.length !== ev.gpus) return { ok: false, reason: `Akash detected ${found} x ${want}, expected ${ev.gpus}` };
  return { ok: true };
}
