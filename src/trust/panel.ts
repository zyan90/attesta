// 2-of-3 verifier panel (locked). One seat is openly held by Attesta and disclosed on every
// receipt; two seats are independent. Every vote is signed and published, minority votes included.
//
//   RemotePanel  production: three verifier services (daemons/verifier.ts), each with its own
//                persistent key, re-running the checks itself. Required for BULL_MODE=http.
//   Panel        in-process seats for unit tests and fake mode only.
import { LOCKED } from '../config.ts';
import type { Vote } from '../domain/types.ts';
import { signerFromKey, type Signer } from './signing.ts';
import { checkVote, signVote, type VoteRequest } from './verdict.ts';

export type SeatLabel = 'attesta' | 'independent';

export const PANEL_DISCLOSURE =
  'One of three verifier seats is operated by Attesta. A separate Attesta executor wallet relays panel decisions to Timotheia (pause/resume only) and does not vote.';

export interface Decision {
  votes: Vote[];
  passed: boolean;
  reason: string | undefined;
}

export interface VerifierPanel {
  /** seat 0 is the disclosed Attesta seat */
  readonly seats: { address: string; seat: SeatLabel }[];
  decide(req: VoteRequest): Promise<Decision>;
}

const label = (i: number): SeatLabel => (i === 0 ? 'attesta' : 'independent');

function tally(req: VoteRequest, votes: Vote[], problems: string[]): Decision {
  const yes = votes.filter((v) => v.kind === req.okKind).length;
  const reason = votes.find((v) => v.kind === req.failKind)?.reason ?? (problems.length ? problems.join('; ') : undefined);
  return { votes, passed: yes >= LOCKED.panel.threshold, reason };
}

/** In-process seats: unit tests and fake mode only (production seats are separate services). */
export class Panel implements VerifierPanel {
  private signers: Signer[];
  readonly seats: { address: string; seat: SeatLabel }[];
  now: () => number;
  /**
   * One key per seat; seat 0 is the disclosed Attesta seat. Generated (ephemeral) seat keys are
   * allowed only when `allowEphemeral` is set: live receipts need identities that survive restarts.
   */
  constructor(keys: string[] = [], opts: { allowEphemeral?: boolean; now?: () => number } = {}) {
    if (!opts.allowEphemeral && keys.length !== LOCKED.panel.size) {
      throw new Error(`VERIFIER_KEYS must hold exactly ${LOCKED.panel.size} private keys (got ${keys.length})`);
    }
    if (keys.length && keys.length !== LOCKED.panel.size) throw new Error(`VERIFIER_KEYS must hold exactly ${LOCKED.panel.size} private keys or be empty (got ${keys.length})`);
    this.signers = Array.from({ length: LOCKED.panel.size }, (_, i) => signerFromKey(keys[i], opts));
    const addrs = new Set(this.signers.map((s) => s.address.toLowerCase()));
    if (addrs.size !== this.signers.length) throw new Error('VERIFIER_KEYS must be three different keys (each seat needs its own wallet)');
    this.seats = this.signers.map((s, i) => ({ address: s.address, seat: label(i) }));
    this.now = opts.now ?? Date.now;
  }

  async decide(req: VoteRequest): Promise<Decision> {
    const at = this.now();
    const votes = await Promise.all(this.signers.map((s, i) => signVote(s, label(i), req, at)));
    return tally(req, votes, []);
  }
}

export interface RemoteSeatHealth {
  address: string;
  seat: number;
}

/**
 * Client of three verifier services. connect() pins each seat's address from GET /health (all three
 * must answer, with three different addresses, seat i at URL i, and seat 0 = the configured Attesta
 * seat). Every vote is then checked against the pinned address before it counts. A seat that is
 * down or answers badly at vote time simply has no vote: 2 good seats still decide.
 */
export class RemotePanel implements VerifierPanel {
  urls: string[];
  attestaSeat: string;
  token: string;
  timeoutMs: number;
  seats: { address: string; seat: SeatLabel }[] = [];
  private f: typeof fetch;
  constructor(o: { urls: string[]; attestaSeat: string; token?: string; timeoutMs?: number; fetch?: typeof fetch }) {
    if (o.urls.length !== LOCKED.panel.size) throw new Error(`VERIFIER_URLS must list exactly ${LOCKED.panel.size} verifier services (got ${o.urls.length})`);
    this.urls = o.urls.map((u) => u.replace(/\/$/, ''));
    this.attestaSeat = o.attestaSeat;
    this.token = o.token ?? '';
    this.timeoutMs = o.timeoutMs ?? 10_000;
    this.f = o.fetch ?? fetch;
  }

  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) };
  }

  async health(i: number): Promise<RemoteSeatHealth> {
    const r = await this.f(`${this.urls[i]}/health`, { headers: this.headers(), signal: AbortSignal.timeout(this.timeoutMs) });
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    const h = (await r.json()) as RemoteSeatHealth;
    if (typeof h?.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(h.address) || h.seat !== i) throw new Error(`reported seat ${h?.seat}: wrong service at this URL`);
    return h;
  }

  /** Boot gate: refuses unless all three seats are up, distinct, in order, and seat 0 is Attesta's. */
  async connect(): Promise<void> {
    const got = await Promise.allSettled(this.urls.map((_, i) => this.health(i)));
    const down = got.map((g, i) => (g.status === 'rejected' ? `seat ${i} (${this.urls[i]}): ${(g.reason as Error).message}` : null)).filter(Boolean);
    if (down.length) throw new Error(`verifier panel not ready (all ${LOCKED.panel.size} seats must be healthy to start): ${down.join('; ')}`);
    const hs = got.map((g) => (g as PromiseFulfilledResult<RemoteSeatHealth>).value);
    if (new Set(hs.map((h) => h.address.toLowerCase())).size !== hs.length) throw new Error('verifier seats must have three different addresses');
    if (hs[0]!.address.toLowerCase() !== this.attestaSeat.toLowerCase()) throw new Error(`verifier seat 0 is ${hs[0]!.address}, but ATTESTA_SEAT_ADDRESS is ${this.attestaSeat}: seat 0 must be the disclosed Attesta seat`);
    this.seats = hs.map((h, i) => ({ address: h.address, seat: label(i) }));
  }

  async decide(req: VoteRequest): Promise<Decision> {
    if (this.seats.length !== LOCKED.panel.size) throw new Error('verifier panel is not connected');
    const problems: string[] = [];
    const results = await Promise.allSettled(
      this.urls.map(async (url, i) => {
        const r = await this.f(`${url}/vote`, { method: 'POST', headers: this.headers(), body: JSON.stringify(req), signal: AbortSignal.timeout(this.timeoutMs) });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        const vote = (await r.json()) as Vote;
        const bad = await checkVote(vote, { address: this.seats[i]!.address, subject: req.subject, okKind: req.okKind, failKind: req.failKind });
        if (bad) throw new Error(bad);
        return { ...vote, seat: label(i) } as Vote;
      }),
    );
    const votes: Vote[] = [];
    results.forEach((r, i) => (r.status === 'fulfilled' ? votes.push(r.value) : problems.push(`seat ${i} gave no valid vote (${(r.reason as Error).message})`)));
    return tally(req, votes, problems);
  }
}
