// Watches executor transactions after broadcast, off the worker tick. A pause must be mined within
// PAUSE_DEADLINE_MS: if it is still pending after BUMP_AFTER_MS it is re-signed at the SAME nonce
// with higher fees (same target, same calldata, value 0), and if neither copy is mined by the
// deadline the owner gets a failed outcome (Sev-0). Watching continues afterwards, so a late
// confirmation is still reported.
import type { NonceLedger } from './nonces.ts';

export const BUMP_AFTER_MS = 8_000;
export const PAUSE_DEADLINE_MS = 15_000;
export const POLL_MS = 1_000;
export const GIVE_UP_MS = 10 * 60_000;

export interface Fees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export interface Receipt {
  status: 'success' | 'reverted';
}

export interface Tracked {
  kind: 'pause' | 'resume';
  streamId: string;
  /** the signing wallet (current executor, or the previous one during a rotation) */
  from: string;
  nonce: number;
  fees: Fees;
  hashes: string[];
  firstSentAt: number;
  lastSentAt: number;
  deadlineMissed: boolean;
}

export interface TxOutcome {
  kind: 'pause' | 'resume';
  streamId: string;
  nonce: number;
  ok: boolean;
  /** true when mined after the deadline had already been reported as missed */
  late: boolean;
  hash?: string;
  reason?: string;
  /** true when no further outcome will follow for this transaction */
  final: boolean;
  /** when the first copy was broadcast and when this outcome was observed (epoch ms) */
  sentAt: number;
  at: number;
}

export interface ConfirmerDeps {
  /** nonce ledger of the wallet that signed */
  ledger: (from: string) => NonceLedger;
  now: () => number;
  receipt(hash: string): Promise<Receipt | null>;
  /** Re-sign the tracked transaction at its nonce with these fees and broadcast it; returns the new hash. */
  rebroadcast(t: Tracked, fees: Fees): Promise<string>;
  currentFees(): Promise<Fees>;
  log?: (m: string) => void;
  bumpAfterMs?: number;
  deadlineMs?: number;
  giveUpMs?: number;
}

/** At least +50% on both fee fields (well above the usual +10% replacement rule), and never below the market. */
export function bumped(prev: Fees, market: Fees): Fees {
  const up = (x: bigint) => x + x / 2n + 1n;
  const max = (a: bigint, b: bigint) => (a > b ? a : b);
  const prio = max(up(prev.maxPriorityFeePerGas), market.maxPriorityFeePerGas);
  return { maxPriorityFeePerGas: prio, maxFeePerGas: max(max(up(prev.maxFeePerGas), market.maxFeePerGas), prio) };
}

export class Confirmer {
  d: ConfirmerDeps;
  pending = new Map<string, Tracked>(); // by streamId
  private listeners: ((o: TxOutcome) => void)[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling: Promise<void> | null = null;
  constructor(d: ConfirmerDeps) {
    this.d = d;
  }

  onOutcome(cb: (o: TxOutcome) => void) {
    this.listeners.push(cb);
  }

  inFlight(streamId: string, kind: 'pause' | 'resume' = 'pause') {
    const t = this.pending.get(streamId);
    return t && t.kind === kind ? t : undefined;
  }

  track(t: Tracked) {
    this.pending.set(t.streamId, t);
  }

  private emit(o: TxOutcome) {
    for (const l of this.listeners) {
      try {
        l(o);
      } catch (e) {
        this.d.log?.(`confirmer listener failed: ${(e as Error).message}`);
      }
    }
  }

  /** One pass over every tracked transaction. Never overlaps itself. */
  poll(): Promise<void> {
    if (this.polling) return this.polling;
    this.polling = this.pass().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async pass() {
    const bumpAfter = this.d.bumpAfterMs ?? BUMP_AFTER_MS;
    const deadline = this.d.deadlineMs ?? PAUSE_DEADLINE_MS;
    const giveUp = this.d.giveUpMs ?? GIVE_UP_MS;
    for (const t of [...this.pending.values()]) {
      // 1. any copy mined? (newest first: a replacement is the likelier winner)
      let mined: { hash: string; r: Receipt } | null = null;
      for (const hash of [...t.hashes].reverse()) {
        try {
          const r = await this.d.receipt(hash);
          if (r) {
            mined = { hash, r };
            break;
          }
        } catch (e) {
          this.d.log?.(`receipt check for ${hash} failed: ${(e as Error).message}`);
        }
      }
      if (mined) {
        this.pending.delete(t.streamId);
        this.d.ledger(t.from).mark(t.nonce, 'mined');
        const ok = mined.r.status === 'success';
        this.emit({ kind: t.kind, streamId: t.streamId, nonce: t.nonce, ok, late: t.deadlineMissed, hash: mined.hash, final: true, sentAt: t.firstSentAt, at: this.d.now(), ...(ok ? {} : { reason: `${t.kind} ${mined.hash} reverted on chain` }) });
        continue;
      }
      const now = this.d.now();
      // 2. deadline: report once, keep watching
      if (!t.deadlineMissed && now - t.firstSentAt >= deadline) {
        t.deadlineMissed = true;
        this.emit({ kind: t.kind, streamId: t.streamId, nonce: t.nonce, ok: false, late: false, final: false, sentAt: t.firstSentAt, at: now, reason: `${t.kind} not mined within ${Math.round(deadline / 1000)} s (${t.hashes.length} broadcast${t.hashes.length > 1 ? 's' : ''} at nonce ${t.nonce})` });
      }
      if (now - t.firstSentAt >= giveUp) {
        this.pending.delete(t.streamId);
        this.emit({ kind: t.kind, streamId: t.streamId, nonce: t.nonce, ok: false, late: false, final: true, sentAt: t.firstSentAt, at: now, reason: `${t.kind} abandoned after ${Math.round(giveUp / 1000)} s without a receipt` });
        continue;
      }
      // 3. stuck: replace at the same nonce with higher fees
      if (now - t.lastSentAt >= bumpAfter) {
        try {
          const fees = bumped(t.fees, await this.d.currentFees());
          const hash = await this.d.rebroadcast(t, fees);
          t.fees = fees;
          t.hashes.push(hash);
          t.lastSentAt = this.d.now();
          this.d.log?.(`${t.kind} for stream ${t.streamId} stuck: replaced at nonce ${t.nonce} with higher fees (${hash})`);
        } catch (e) {
          this.d.log?.(`replacement for stream ${t.streamId} failed: ${(e as Error).message}`);
        }
      }
    }
  }

  start(intervalMs = POLL_MS) {
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll().catch((e) => this.d.log?.(`confirmer pass failed: ${(e as Error).message}`)), intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
