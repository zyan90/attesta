// Executor nonce ledger, persisted in the store before anything is broadcast (write-ahead):
//   reserve() -> the nonce is recorded as taken before it is used, so a crash never hands it out twice
//   signed()  -> the exact raw transaction is recorded before broadcast, so recovery can re-send it
//   release() -> signing or sending failed and no later nonce was taken: the nonce is given back
// On restart, recover() re-broadcasts recorded raw transactions and fills nonces that were reserved
// but never signed with a 0-value self-transfer, so a gap can never stall later pauses.
import type { Store } from '../lib/store.ts';

const COLL = 'executor_nonces';

export type NonceState = 'reserved' | 'signed' | 'sent' | 'mined' | 'replaced_gap';

export interface NonceEntry {
  id: string; // `${address}:${nonce}`
  address: string;
  nonce: number;
  purpose: string; // e.g. pause:<streamId>
  state: NonceState;
  /** raw signed transactions for this nonce, oldest first (gas bumps add more) */
  raws: { raw: string; hash: string; at: number }[];
  reservedAt: number;
}

interface Head {
  id: string;
  next: number;
}

export class NonceLedger {
  store: Store;
  address: string;
  now: () => number;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(store: Store, address: string, now: () => number = Date.now) {
    this.store = store;
    this.address = address.toLowerCase();
    this.now = now;
  }

  private headId() {
    return `${this.address}:head`;
  }

  /** Serialize reservations: two concurrent pauses must never get the same nonce. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Reserve the next nonce: max(the persisted next, the chain's pending count). The head is advanced
   * with an atomic read-modify-write (row-locked on Postgres), so the API and worker processes, which
   * both sign for the executor wallet, can never take the same nonce. Persisted before return.
   */
  reserve(purpose: string, chainPending: () => Promise<number>): Promise<number> {
    return this.serial(async () => {
      const onChain = await chainPending(); // no database lock is held across this network call
      this.store.create<Head>(COLL, { id: this.headId(), next: 0 });
      let nonce = -1;
      this.store.update<Head>(COLL, this.headId(), (h) => {
        nonce = Math.max(h.next, onChain);
        h.next = nonce + 1;
      });
      if (nonce < 0) throw new Error('executor nonce head missing');
      this.store.put<NonceEntry>(COLL, { id: `${this.address}:${nonce}`, address: this.address, nonce, purpose, state: 'reserved', raws: [], reservedAt: this.now() });
      return nonce;
    });
  }

  /**
   * Give a nonce back after signing or sending failed, but only while no later nonce has been reserved
   * (the head is still nonce + 1). Otherwise it stays recorded and recover() re-sends or fills it.
   * Returns true when the nonce was given back.
   */
  release(nonce: number): Promise<boolean> {
    return this.serial(async () => {
      let back = false;
      this.store.update<Head>(COLL, this.headId(), (h) => {
        if (h.next === nonce + 1) {
          h.next = nonce;
          back = true;
        }
      });
      if (back) this.store.delete(COLL, `${this.address}:${nonce}`);
      return back;
    });
  }

  get(nonce: number) {
    return this.store.get<NonceEntry>(COLL, `${this.address}:${nonce}`);
  }

  /** Record a signed transaction for this nonce BEFORE it is broadcast. */
  signed(nonce: number, raw: string, hash: string) {
    const e = this.get(nonce);
    if (!e) throw new Error(`nonce ${nonce} was never reserved`);
    e.raws.push({ raw, hash, at: this.now() });
    if (e.state === 'reserved') e.state = 'signed';
    this.store.put(COLL, e);
  }

  mark(nonce: number, state: NonceState) {
    const e = this.get(nonce);
    if (!e) return;
    e.state = state;
    this.store.put(COLL, e);
  }

  /** Entries not yet known to be mined, oldest nonce first. */
  open(): NonceEntry[] {
    return this.store
      .list<NonceEntry>(COLL, (e) => e.address === this.address && typeof e.nonce === 'number' && e.state !== 'mined' && e.state !== 'replaced_gap')
      .sort((a, b) => a.nonce - b.nonce);
  }
}
