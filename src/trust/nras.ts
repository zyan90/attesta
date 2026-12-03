// NVIDIA GPU attestation through NVIDIA's Remote Attestation Service (NRAS), for `gpu` reports from
// direct bonded providers. Contract taken from NVIDIA's own SDK (github.com/NVIDIA/nvtrust,
// guest_tools/attestation_sdk: gpu/attest_gpu_remote.py build_payload/attest, utils/nras_utils.py
// decode_nras_token, utils/config.py, utils/unified_eat_parser.py; read 2026-12-03 UTC):
//   POST <NRAS>/v3/attest/gpu   {"nonce": "<hex>", "evidence_list": [{"evidence", "certificate"}],
//                                "arch": "HOPPER", "claims_version": "<x.y>"}
//   optional header Authorization: Bearer <service key>
//   200 -> [["JWT", <overall EAT>], {"GPU-0": <detached EAT>, ...}]  (detached EATs, RFC 9711)
//   tokens are ES384, verified with the key whose kid matches in <NRAS origin>/.well-known/jwks.json
//   (each key carries an x5c chain: an NVIDIA leaf signed by "NVIDIA Attestation Service GPU Intermediate").
// Claims used (NVIDIA claims guide, gpu_claims.html): x-nvidia-overall-att-result, eat_nonce, submods
// (overall); measres, x-nvidia-gpu-attestation-report-nonce-match, secboot, dbgstat, hwmodel, ueid
// (per GPU).
//
// The verifier itself sends the provider's raw evidence to NVIDIA and checks NVIDIA's signed answer
// against Attesta's nonce: a provider can never vouch for its own hardware. NVIDIA's tokens identify a
// GPU by `ueid`, not by the nvidia-smi UUID, so the caller pins the ueids on first verification.
import { X509Certificate, createPublicKey, verify as verifySig, type KeyObject } from 'node:crypto';
import type { AttestationReport, EvidenceContext, EvidenceResult, EvidenceVerifier } from './attestation.ts';

export const NRAS_DEFAULT_URL = 'https://nras.attestation.nvidia.com/v3/attest/gpu';
const CLAIMS_VERSION = '3.0';

export interface NrasOptions {
  url?: string;
  serviceKey?: string;
  fetch?: typeof fetch;
  /** epoch ms */
  now?: () => number;
  timeoutMs?: number;
  jwksTtlMs?: number;
}

interface Jwk {
  kid: string;
  kty: string;
  crv?: string;
  x?: string;
  y?: string;
  x5c?: string[];
}

const b64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** Decode the raw evidence a GPU host collected: SDK get_evidence() output, or {arch, evidence_list}. */
export function parseGpuEvidence(b64: string): { arch: string; evidence_list: { evidence: string; certificate: string }[] } {
  let j: any;
  try {
    j = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    throw new Error('evidence is not base64 JSON');
  }
  const items: any[] = Array.isArray(j) ? j : Array.isArray(j?.evidence_list) ? j.evidence_list : [];
  const arch = String((Array.isArray(j) ? items[0]?.arch : j?.arch) ?? '');
  if (!items.length || !items.every((x) => typeof x?.evidence === 'string' && x.evidence && typeof x?.certificate === 'string' && x.certificate)) throw new Error('evidence_list needs evidence and certificate for every GPU');
  if (Array.isArray(j) && items.some((x) => x.arch !== arch)) throw new Error('inconsistent arch across GPUs');
  if (arch !== 'HOPPER') throw new Error(`arch ${arch || 'missing'}: H100 and H200 are HOPPER`);
  return { arch, evidence_list: items.map((x) => ({ evidence: x.evidence, certificate: x.certificate })) };
}

export class NrasGpuVerifier implements EvidenceVerifier {
  platforms: AttestationReport['platform'][] = ['gpu'];
  url: string;
  serviceKey: string;
  f: typeof fetch;
  now: () => number;
  timeoutMs: number;
  jwksTtlMs: number;
  private jwks: { at: number; keys: Map<string, Jwk> } | null = null;

  constructor(o: NrasOptions = {}) {
    this.url = o.url ?? NRAS_DEFAULT_URL;
    this.serviceKey = o.serviceKey ?? '';
    this.f = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.jwksTtlMs = o.jwksTtlMs ?? 10 * 60_000;
  }

  get origin() {
    return new URL(this.url).origin;
  }

  private async loadJwks(force = false): Promise<Map<string, Jwk>> {
    if (!force && this.jwks && this.now() - this.jwks.at < this.jwksTtlMs) return this.jwks.keys;
    const res = await this.f(`${this.origin}/.well-known/jwks.json`, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`NRAS JWKS returned HTTP ${res.status}`);
    const body: any = await res.json();
    const keys = new Map<string, Jwk>((Array.isArray(body?.keys) ? body.keys : []).filter((k: any) => typeof k?.kid === 'string').map((k: Jwk) => [k.kid, k]));
    this.jwks = { at: this.now(), keys };
    return keys;
  }

  /** The signing key for a kid: an NVIDIA leaf certificate, valid now, signed by the intermediate it ships with. */
  private keyFor(jwk: Jwk): KeyObject {
    if (jwk.kty !== 'EC' || (jwk.crv && jwk.crv !== 'P-384')) throw new Error(`NRAS key ${jwk.kid} is not EC P-384`);
    if (jwk.x5c?.length) {
      const leaf = new X509Certificate(Buffer.from(jwk.x5c[0]!, 'base64'));
      const t = this.now();
      if (t < Date.parse(leaf.validFrom) || t > Date.parse(leaf.validTo)) throw new Error(`NRAS key ${jwk.kid}: certificate not valid now`);
      if (!/(^|\n|; ?)O=NVIDIA Corporation/.test(leaf.subject)) throw new Error(`NRAS key ${jwk.kid}: certificate is not NVIDIA's`);
      if (jwk.x5c[1]) {
        const ca = new X509Certificate(Buffer.from(jwk.x5c[1], 'base64'));
        if (!/CN=NVIDIA Attestation Service/.test(ca.subject) || !leaf.verify(ca.publicKey)) throw new Error(`NRAS key ${jwk.kid}: certificate chain does not verify`);
      }
      return leaf.publicKey;
    }
    if (!jwk.x || !jwk.y) throw new Error(`NRAS key ${jwk.kid} has no certificate or coordinates`);
    return createPublicKey({ key: { kty: 'EC', crv: 'P-384', x: jwk.x, y: jwk.y }, format: 'jwk' });
  }

  /** Verify one ES384 token against NVIDIA's keys and return its claims. */
  async verifyToken(token: string): Promise<Record<string, any>> {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('NRAS token is not a JWT');
    const header = JSON.parse(b64url(parts[0]!).toString('utf8'));
    if (header.alg !== 'ES384' || typeof header.kid !== 'string') throw new Error(`NRAS token header must be ES384 with a kid, got ${header.alg}`);
    let jwk = (await this.loadJwks()).get(header.kid);
    if (!jwk) jwk = (await this.loadJwks(true)).get(header.kid); // keys rotate: refresh once
    if (!jwk) throw new Error(`NRAS token signed by an unknown key ${header.kid}`);
    const ok = verifySig('sha384', Buffer.from(`${parts[0]}.${parts[1]}`), { key: this.keyFor(jwk), dsaEncoding: 'ieee-p1363' }, b64url(parts[2]!));
    if (!ok) throw new Error('NRAS token signature does not verify');
    const claims = JSON.parse(b64url(parts[1]!).toString('utf8'));
    const nowS = Math.floor(this.now() / 1000);
    if (typeof claims.exp === 'number' && claims.exp < nowS) throw new Error('NRAS token expired');
    if (typeof claims.iat === 'number' && claims.iat > nowS + 60) throw new Error('NRAS token issued in the future');
    if (typeof claims.nbf === 'number' && claims.nbf > nowS + 60) throw new Error('NRAS token not yet valid');
    return claims;
  }

  async verify(report: AttestationReport, ctx: EvidenceContext): Promise<EvidenceResult> {
    try {
      if (!/^[0-9a-f]{64}$/i.test(report.nonce)) return { ok: false, reason: 'GPU evidence needs a 32-byte hex nonce (64 hex characters)' };
      if (!report.evidence) return { ok: false, reason: 'no GPU evidence' };
      const ev = parseGpuEvidence(report.evidence);
      if (ev.evidence_list.length !== ctx.node.gpus) return { ok: false, reason: `evidence for ${ev.evidence_list.length} GPU(s), node registered ${ctx.node.gpus}` };
      const res = await this.f(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.serviceKey ? { authorization: `Bearer ${this.serviceKey}` } : {}) },
        body: JSON.stringify({ nonce: report.nonce.toLowerCase(), evidence_list: ev.evidence_list, arch: ev.arch, claims_version: CLAIMS_VERSION }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await res.text();
      if (!res.ok) return { ok: false, reason: `NVIDIA attestation service answered HTTP ${res.status}` };
      const { overall, detached } = splitEat(JSON.parse(text));
      const top = await this.verifyToken(overall);
      if (top['x-nvidia-overall-att-result'] !== true) return { ok: false, reason: 'NVIDIA attestation result is false' };
      if (String(top.eat_nonce ?? '').toLowerCase() !== report.nonce.toLowerCase()) return { ok: false, reason: 'NVIDIA token is for another nonce' };
      if (typeof top.iss === 'string' && !top.iss.startsWith(this.origin)) return { ok: false, reason: `NVIDIA token issuer ${top.iss} is not ${this.origin}` };
      const names = Object.keys(detached).sort();
      if (names.length !== ctx.node.gpus) return { ok: false, reason: `NVIDIA returned ${names.length} GPU token(s), node registered ${ctx.node.gpus}` };
      const sub = top.submods && typeof top.submods === 'object' ? Object.keys(top.submods).sort() : names;
      if (sub.join() !== names.join()) return { ok: false, reason: 'NVIDIA per-GPU tokens do not match the overall token' };
      const ueids: string[] = [];
      for (const name of names) {
        // each per-GPU token is signed by NVIDIA and carries our nonce, which binds it to this request; the
        // overall token's submods digest is not checked because NVIDIA does not document its exact input
        const c = await this.verifyToken(detached[name]!);
        if (String(c.eat_nonce ?? '').toLowerCase() !== report.nonce.toLowerCase()) return { ok: false, reason: `${name}: token is for another nonce` };
        if (c['x-nvidia-gpu-attestation-report-nonce-match'] === false) return { ok: false, reason: `${name}: evidence was not made with this nonce` };
        if (c.measres !== 'success') return { ok: false, reason: `${name}: measurements do not match NVIDIA's reference values` };
        if (c.secboot === false) return { ok: false, reason: `${name}: secure boot is off` };
        if (typeof c.dbgstat === 'string' && c.dbgstat !== 'disabled') return { ok: false, reason: `${name}: debug mode is ${c.dbgstat}` };
        if (typeof c.hwmodel === 'string' && !/GH100/i.test(c.hwmodel)) return { ok: false, reason: `${name}: ${c.hwmodel} is not an H100/H200 (GH100)` };
        if (typeof c.ueid !== 'string' || !c.ueid) return { ok: false, reason: `${name}: token has no ueid` };
        ueids.push(c.ueid);
      }
      if (new Set(ueids).size !== ueids.length) return { ok: false, reason: 'the same GPU appears twice' };
      return { ok: true, hardware: true, gpuIds: ueids.sort() };
    } catch (e) {
      return { ok: false, reason: `GPU evidence: ${(e as Error).message}` };
    }
  }
}

/** [["JWT", overall], {"GPU-0": token, ...}], or the same nested under one verifier name (SDK envelope). */
export function splitEat(body: any): { overall: string; detached: Record<string, string> } {
  if (!Array.isArray(body) || !Array.isArray(body[0]) || body[0][0] !== 'JWT' || typeof body[0][1] !== 'string') throw new Error('NVIDIA response is not an EAT bundle');
  let detached = body[1] && typeof body[1] === 'object' ? body[1] : {};
  const nested = Object.values(detached).find((v) => Array.isArray(v) && Array.isArray((v as any)[0]) && (v as any)[0][0] === 'JWT');
  if (nested) return splitEat(nested);
  detached = Object.fromEntries(Object.entries(detached).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  return { overall: body[0][1], detached };
}
