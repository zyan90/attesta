// 2-of-3 verifier panel (locked). One seat is openly held by Attesta and disclosed on every
// receipt; two seats are independent. In the MVP all three seats run in this process with
// separate keys (VERIFIER_KEYS); independent operators replace seats 2 and 3 before beta.
// Every vote is signed and published, minority votes included.
import { LOCKED } from '../config.ts';
import type { Vote } from '../domain/types.ts';
import { signerFromKey, type Signer } from './signing.ts';

export interface Seat {
  signer: Signer;
  seat: 'attesta' | 'independent';
}

export const PANEL_DISCLOSURE =
  'One of three verifier seats is operated by Attesta. A separate Attesta executor wallet relays panel decisions to Bull (pause/resume only) and does not vote.';

export class Panel {
  seats: Seat[];
  /**
   * One key per seat; seat 0 is the disclosed Attesta seat. Generated (ephemeral) seat keys are
   * allowed only when `allowEphemeral` is set (fake modes, tests): live receipts need panel
   * identities that survive restarts.
   */
  constructor(keys: string[] = [], opts: { allowEphemeral?: boolean } = {}) {
    if (!opts.allowEphemeral && keys.length !== LOCKED.panel.size) {
      throw new Error(`VERIFIER_KEYS must hold exactly ${LOCKED.panel.size} private keys (got ${keys.length})`);
    }
    if (keys.length && keys.length !== LOCKED.panel.size) throw new Error(`VERIFIER_KEYS must hold exactly ${LOCKED.panel.size} private keys or be empty (got ${keys.length})`);
    this.seats = Array.from({ length: LOCKED.panel.size }, (_, i) => ({
      signer: signerFromKey(keys[i], opts),
      seat: i === 0 ? ('attesta' as const) : ('independent' as const),
    }));
    const addrs = new Set(this.seats.map((s) => s.signer.address.toLowerCase()));
    if (addrs.size !== this.seats.length) throw new Error('VERIFIER_KEYS must be three different keys (each seat needs its own wallet)');
  }

  /**
   * Each seat runs `check` independently and signs its vote. Returns the votes and whether
   * the threshold of `ok` votes was reached.
   */
  async decide(subject: string, okKind: Vote['kind'], failKind: Vote['kind'], check: (seatIndex: number) => Promise<{ ok: boolean; reason?: string }>, now: number) {
    const votes: Vote[] = [];
    for (let i = 0; i < this.seats.length; i++) {
      const seat = this.seats[i]!;
      let r: { ok: boolean; reason?: string };
      try {
        r = await check(i);
      } catch (e) {
        r = { ok: false, reason: `verifier error: ${(e as Error).message}` };
      }
      const body = { subject, kind: r.ok ? okKind : failKind, reason: r.reason ?? null, at: now };
      votes.push({
        voter: seat.signer.address,
        seat: seat.seat,
        kind: body.kind,
        subject,
        ...(r.reason ? { reason: r.reason } : {}),
        signature: await seat.signer.sign('panel_vote_v1', body),
        at: now,
      });
    }
    const yes = votes.filter((v) => v.kind === okKind).length;
    return { votes, passed: yes >= LOCKED.panel.threshold, reason: votes.find((v) => v.kind === failKind)?.reason };
  }
}
