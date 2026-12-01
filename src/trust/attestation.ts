// Attestation checks by trust class (brief §5.3.1).
//
// bonded_attested: the provider agent signs a report binding the job nonce, the GPU UUIDs and
//   the node's registered measurement. Evidence (e.g. an NVIDIA nvtrust token) is carried and
//   hashed into the receipt; vendor-root verification plugs in via EvidenceVerifier.
// confidential: requires TDX/SEV-SNP + NVIDIA CC evidence verified against vendor roots. No
//   verifier plugin ships in the MVP, so this class fails closed unless one is registered.
import { hashOf } from '../lib/util.ts';
import type { AttestationRecord, Provider, ProviderNode, TrustClass } from '../domain/types.ts';
import { verifySigned } from './signing.ts';

export interface AttestationReport {
  node_id: string;
  platform: AttestationRecord['platform'];
  gpu_uuids: string[];
  measurement: string;
  nonce: string;
  evidence?: string; // base64 vendor evidence (nvtrust token, TDX/SNP quote)
  issued_at: number; // unix seconds
}

export interface EvidenceVerifier {
  platforms: AttestationRecord['platform'][];
  verify(report: AttestationReport): Promise<{ ok: boolean; reason?: string }>;
}

let plugins: EvidenceVerifier[] = [];
/** Register a verifier; it replaces any earlier one for the same platforms. Returns an unregister function. */
export function registerEvidenceVerifier(v: EvidenceVerifier): () => void {
  plugins = plugins.filter((p) => !p.platforms.some((x) => v.platforms.includes(x)));
  plugins.push(v);
  return () => {
    plugins = plugins.filter((p) => p !== v);
  };
}

export async function checkAttestation(
  provider: Provider,
  node: ProviderNode,
  trustClass: TrustClass,
  report: AttestationReport,
  signature: string,
  expectedNonce: string | null,
  nowS: number,
  maxAgeS: number,
): Promise<AttestationRecord> {
  const rec = (verified: boolean, reason?: string): AttestationRecord => ({
    hash: hashOf({ report, signature }),
    platform: report.platform,
    measurement: report.measurement,
    nonce: report.nonce,
    at: nowS * 1000,
    verified,
    ...(reason ? { reason } : {}),
  });
  if (!report || typeof report !== 'object' || typeof report.node_id !== 'string' || !Array.isArray(report.gpu_uuids) || typeof report.nonce !== 'string' || typeof report.issued_at !== 'number') return rec(false, 'malformed report');
  if (!(await verifySigned('attestation_v1', report, signature, provider.agentKey))) return rec(false, 'bad signature');
  if (report.node_id !== node.nodeId) return rec(false, 'wrong node');
  if (expectedNonce !== null && report.nonce !== expectedNonce) return rec(false, 'stale nonce');
  if (nowS - report.issued_at > maxAgeS || report.issued_at - nowS > 60) return rec(false, 'report not fresh');
  if (report.measurement !== node.measurement) return rec(false, 'measurement does not match registration');
  if (!report.gpu_uuids.length || !report.gpu_uuids.every((u) => node.gpuUuids.includes(u))) return rec(false, 'unknown GPU');
  if (trustClass === 'confidential') {
    if (!['tdx', 'sev_snp', 'nvidia_cc'].includes(report.platform)) return rec(false, 'confidential class needs TDX/SEV-SNP + NVIDIA CC evidence');
    const p = plugins.find((v) => v.platforms.includes(report.platform));
    if (!p) return rec(false, 'no confidential evidence verifier configured');
    const r = await p.verify(report);
    return rec(r.ok, r.reason);
  }
  const p = plugins.find((v) => v.platforms.includes(report.platform));
  if (p) {
    const r = await p.verify(report);
    if (!r.ok) return rec(false, r.reason);
  } else if (report.platform !== 'gpu') {
    // fail closed: evidence this seat cannot read (e.g. an Akash lease without Akash access) is never waved through
    return rec(false, `no verifier for ${String(report.platform)} evidence on this seat`);
  }
  return rec(true);
}
