// Attestation checks by trust class (brief §5.3.1).
//
// bonded_attested: the provider agent signs a report binding the nonce, the GPU UUIDs and the node's
//   registered measurement. That signature proves who sent the report, not the hardware: a node is
//   "hardware attested" only when a registered EvidenceVerifier checked vendor evidence (platform `gpu`:
//   NVIDIA's attestation service, src/trust/nras.ts). A report without evidence, or with no GPU verifier
//   configured, is accepted as self-reported: the provider is `bonded` (5% take), never
//   `bonded_attested` (3%). Evidence that is present and fails is a failed attestation.
// confidential: requires TDX/SEV-SNP + NVIDIA CC evidence verified against vendor roots. No such
//   verifier ships yet, so this class fails closed until one is registered for tdx/sev_snp/nvidia_cc.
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

/** What a verifier may check the evidence against: the registered node (GPU count, pinned GPU ids). */
export interface EvidenceContext {
  node: Pick<ProviderNode, 'nodeId' | 'gpus' | 'gpuUuids' | 'gpuIds'>;
  trustClass: TrustClass;
}
export interface EvidenceResult {
  ok: boolean;
  reason?: string;
  /** true when vendor evidence proved the hardware (not just the provider's own signature) */
  hardware?: boolean;
  /** vendor GPU identities found in the evidence (NVIDIA: ueid), pinned on first verification */
  gpuIds?: string[];
}
/** A vendor evidence verifier. Register one per platform: gpu (NVIDIA NRAS), tdx, sev_snp, nvidia_cc. */
export interface EvidenceVerifier {
  platforms: AttestationRecord['platform'][];
  verify(report: AttestationReport, ctx: EvidenceContext): Promise<EvidenceResult>;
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
  const rec = (verified: boolean, reason?: string, hw?: EvidenceResult): AttestationRecord => ({
    hash: hashOf({ report, signature }),
    platform: report.platform,
    measurement: report.measurement,
    nonce: report.nonce,
    at: nowS * 1000,
    verified,
    hardware: verified && !!hw?.hardware,
    ...(verified && hw?.gpuIds?.length ? { gpuIds: hw.gpuIds } : {}),
    ...(reason ? { reason } : {}),
  });
  const ctx: EvidenceContext = { node, trustClass };
  // a node's vendor GPU identities, once verified, never change while it stays registered
  const samePins = (r: EvidenceResult) => !node.gpuIds?.length || !r.gpuIds?.length || [...r.gpuIds].sort().join() === [...node.gpuIds].sort().join();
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
    const r = await p.verify(report, ctx);
    if (r.ok && !samePins(r)) return rec(false, 'GPU identity changed since it was verified');
    return rec(r.ok && r.hardware === true, r.ok && !r.hardware ? 'confidential evidence was not hardware-verified' : r.reason, r);
  }
  const p = plugins.find((v) => v.platforms.includes(report.platform));
  if (report.platform === 'gpu') {
    // no evidence, or no GPU verifier configured: self-reported (bonded, never hardware attested), unless
    // this node was already hardware verified: then every later attestation must be verified again
    if (!report.evidence || !p) return node.gpuIds?.length ? rec(false, 'this node is hardware attested: its GPU evidence must be verified again') : rec(true);
    const r = await p.verify(report, ctx);
    if (!r.ok) return rec(false, r.reason);
    if (!samePins(r)) return rec(false, 'GPU identity changed since it was verified');
    return rec(true, undefined, r);
  }
  if (!p) {
    // fail closed: evidence this seat cannot read (e.g. an Akash lease without Akash access) is never waved through
    return rec(false, `no verifier for ${String(report.platform)} evidence on this seat`);
  }
  const r = await p.verify(report, ctx);
  return r.ok ? rec(true, undefined, r) : rec(false, r.reason);
}
