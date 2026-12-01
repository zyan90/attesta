// Panel evidence and votes. The engine never asks a seat "is this OK?"; it sends the raw evidence
// (the signed attestation report, the signed meter, the liveness timestamps) and every seat re-runs
// the same checks itself with its own clock and signs its own verdict. The in-process panel (unit
// tests, fake mode) and the remote verifier service (daemons/verifier.ts) both use evaluate().
import type { AttestationReport } from './attestation.ts';
import { checkAttestation } from './attestation.ts';
import { checkMeter } from './metering.ts';
import { verifySigned, type Signer } from './signing.ts';
import type { Job, Interval, Meter, Provider, ProviderNode, TrustClass, Vote } from '../domain/types.ts';

export type VoteKind = Vote['kind'];

/** A new attestation for a job (or node): the seat re-verifies signature, nonce, freshness, hardware, evidence. */
export interface AttestEvidence {
  kind: 'attest';
  provider: Pick<Provider, 'agentKey' | 'nodes'>;
  node: ProviderNode;
  trustClass: TrustClass;
  report: AttestationReport;
  signature: string;
  expectedNonce: string | null;
  maxAgeS: number;
}

/** One interval's meter: the seat re-verifies signature, window, binding to the attestation, health. */
export interface MeterEvidence {
  kind: 'meter';
  job: Pick<Job, 'id' | 'gpus' | 'sku' | 'nodeId' | 'attestation'>;
  interval: Pick<Interval, 'index' | 'start' | 'end'>;
  provider: Pick<Provider, 'agentKey' | 'nodes'>;
  meter: Meter | null;
  signature: string | null;
  /** the meter nonce was already used (the store is the engine's; a seat cannot see it) */
  nonceSeen: boolean;
}

/** Liveness of the host or backend: last heartbeat / lease reading and whether the node reports itself up. */
export interface LiveEvidence {
  kind: 'live';
  lastSeenMs: number | null;
  timeoutSeconds: number;
  nodeAvailable: boolean;
  reason: string;
}

export type VoteEvidence = AttestEvidence | MeterEvidence | LiveEvidence;

export interface VoteRequest {
  subject: string;
  okKind: VoteKind;
  failKind: VoteKind;
  evidence: VoteEvidence;
}

/** The verdict one seat reaches on the evidence, with its own clock. */
export async function evaluate(e: VoteEvidence, nowMs: number): Promise<{ ok: boolean; reason?: string }> {
  switch (e.kind) {
    case 'attest': {
      const rec = await checkAttestation(e.provider as Provider, e.node, e.trustClass, e.report, e.signature, e.expectedNonce, Math.floor(nowMs / 1000), e.maxAgeS);
      return { ok: rec.verified, ...(rec.reason ? { reason: rec.reason } : {}) };
    }
    case 'meter': {
      if (!e.meter || !e.signature) return { ok: false, reason: 'no meter received' };
      return checkMeter(e.job as Job, e.interval as Interval, e.provider as Provider, e.meter, e.signature, { has: () => e.nonceSeen });
    }
    case 'live': {
      if (!e.nodeAvailable) return { ok: false, reason: e.reason };
      if (e.lastSeenMs === null || nowMs - e.lastSeenMs > e.timeoutSeconds * 1000) return { ok: false, reason: e.reason };
      return { ok: true };
    }
    default:
      return { ok: false, reason: 'unknown evidence kind' };
  }
}

/** The body every seat signs (unchanged since the in-process panel, so old receipts still verify). */
export const voteBody = (subject: string, kind: VoteKind, reason: string | null, at: number) => ({ subject, kind, reason, at });

export async function signVote(signer: Signer, seat: 'attesta' | 'independent', req: VoteRequest, nowMs: number): Promise<Vote> {
  const r = await evaluate(req.evidence, nowMs).catch((err: Error) => ({ ok: false, reason: `verifier error: ${err.message}` }));
  const kind = r.ok ? req.okKind : req.failKind;
  const body = voteBody(req.subject, kind, r.reason ?? null, nowMs);
  return { voter: signer.address, seat, kind, subject: req.subject, ...(r.reason ? { reason: r.reason } : {}), signature: await signer.sign('panel_vote_v1', body), at: nowMs };
}

/** A vote counts only if the expected seat signed exactly this subject with one of the two allowed kinds. */
export async function checkVote(v: unknown, expect: { address: string; subject: string; okKind: VoteKind; failKind: VoteKind }): Promise<string | null> {
  const vote = v as Partial<Vote>;
  if (!vote || typeof vote !== 'object' || typeof vote.signature !== 'string' || typeof vote.at !== 'number') return 'malformed vote';
  if (typeof vote.voter !== 'string' || vote.voter.toLowerCase() !== expect.address.toLowerCase()) return 'vote signed by an unexpected address';
  if (vote.subject !== expect.subject) return 'vote is for another subject';
  if (vote.kind !== expect.okKind && vote.kind !== expect.failKind) return 'vote kind does not match the question';
  const ok = await verifySigned('panel_vote_v1', voteBody(vote.subject, vote.kind, vote.reason ?? null, vote.at), vote.signature, expect.address);
  return ok ? null : 'bad vote signature';
}
