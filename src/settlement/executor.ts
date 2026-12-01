// The executor wallet is the single onchain arbiter on every Attesta stream. It relays the
// 2-of-3 panel: it pauses or resumes a stream only after quorum. It can never move funds
// (Bull rule) and is never the payer, payee or treasury.
//
// pause() returns as soon as the RPC accepts the transaction; the Confirmer watches the receipt
// off the worker tick, replaces a stuck pause at the same nonce, and reports a pause that is not
// mined within 15 s (Sev-0). Nonces are persisted before use (NonceLedger).
import { createPublicClient, defineChain, http, keccak256, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { LOCKED, type Config } from '../config.ts';
import type { Store } from '../lib/store.ts';
import { sameAddr, systemClock, type Clock } from '../lib/util.ts';
import type { BullClient, BullTx } from './bull.ts';
import type { FakeBull } from './fakeBull.ts';
import { Confirmer, type Fees, type Receipt, type Tracked, type TxOutcome } from './confirmer.ts';
import { NonceLedger } from './nonces.ts';

export interface Executor {
  address: string;
  /** Broadcast a pause; resolves with the tx hash once the RPC has accepted it (not mined). */
  pause(streamId: string): Promise<string>;
  resume(streamId: string): Promise<string>;
  /** Mined / failed / late results for broadcast pauses (chain executors only). */
  onOutcome?(cb: (o: TxOutcome) => void): void;
  /** A pause for this stream is broadcast and not yet mined. */
  pauseInFlight?(streamId: string): boolean;
}

export class FakeExecutor implements Executor {
  address: string;
  bull: FakeBull;
  constructor(bull: FakeBull, address: string) {
    this.bull = bull;
    this.address = address;
  }
  async pause(id: string) {
    this.bull.pause(id, this.address);
    return `fake-pause-${id}`;
  }
  async resume(id: string) {
    this.bull.resume(id, this.address);
    return `fake-resume-${id}`;
  }
}

/** The few RPC calls the executor needs (viem in production, a fake chain in tests). */
export interface ExecRpc {
  chainId: number;
  pendingNonce(address: string): Promise<number>;
  minedNonce(address: string): Promise<number>;
  fees(): Promise<Fees>;
  estimateGas(tx: { from: string; to: string; data: string }): Promise<bigint>;
  /** Resolves with the hash once the node has accepted the raw transaction. */
  sendRaw(raw: string): Promise<string>;
  receipt(hash: string): Promise<Receipt | null>;
}

export function viemRpc(rpcUrl: string): ExecRpc {
  const chain = defineChain({ id: LOCKED.chainId, name: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const c = createPublicClient({ chain, transport: http(rpcUrl) });
  return {
    chainId: LOCKED.chainId,
    pendingNonce: (a) => c.getTransactionCount({ address: a as Hex, blockTag: 'pending' }),
    minedNonce: (a) => c.getTransactionCount({ address: a as Hex, blockTag: 'latest' }),
    fees: async () => {
      const f = await c.estimateFeesPerGas();
      return { maxFeePerGas: f.maxFeePerGas!, maxPriorityFeePerGas: f.maxPriorityFeePerGas! };
    },
    estimateGas: (t) => c.estimateGas({ account: t.from as Hex, to: t.to as Hex, data: t.data as Hex, value: 0n }),
    sendRaw: (raw) => c.sendRawTransaction({ serializedTransaction: raw as Hex }),
    receipt: async (hash) => {
      try {
        const r = await c.getTransactionReceipt({ hash: hash as Hex });
        return { status: r.status === 'success' ? 'success' : 'reverted' };
      } catch (e) {
        if ((e as Error).name === 'TransactionReceiptNotFoundError') return null;
        throw e;
      }
    },
  };
}

interface Unsigned {
  to: string;
  data: string;
  gas: bigint;
}

export class ChainExecutor implements Executor {
  address: string;
  bull: BullClient;
  rpc: ExecRpc;
  ledger: NonceLedger;
  confirmer: Confirmer;
  clock: Clock;
  private account: PrivateKeyAccount;
  private txs = new Map<number, Unsigned>(); // nonce -> what was signed (for same-nonce replacement)
  constructor(cfg: Config, bull: BullClient, store: Store, opts: { rpc?: ExecRpc; clock?: Clock; log?: (m: string) => void; bumpAfterMs?: number; deadlineMs?: number } = {}) {
    if (!cfg.executorPrivateKey) throw new Error('EXECUTOR_PRIVATE_KEY is required when BULL_MODE=http');
    this.account = privateKeyToAccount(cfg.executorPrivateKey as Hex);
    this.address = this.account.address;
    this.bull = bull;
    this.rpc = opts.rpc ?? viemRpc(cfg.rpcUrl);
    this.clock = opts.clock ?? systemClock;
    const now = () => this.clock.now();
    this.ledger = new NonceLedger(store, this.address, now);
    this.confirmer = new Confirmer({
      ledger: this.ledger,
      now,
      receipt: (h) => this.rpc.receipt(h),
      currentFees: () => this.rpc.fees(),
      rebroadcast: (t, fees) => this.signAndSend(t.nonce, this.txs.get(t.nonce)!, fees),
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.bumpAfterMs !== undefined ? { bumpAfterMs: opts.bumpAfterMs } : {}),
      ...(opts.deadlineMs !== undefined ? { deadlineMs: opts.deadlineMs } : {}),
    });
  }

  onOutcome(cb: (o: TxOutcome) => void) {
    this.confirmer.onOutcome(cb);
  }
  pauseInFlight(streamId: string) {
    return !!this.confirmer.inFlight(streamId, 'pause');
  }

  /** Safe-send: only Bull's own pause/resume calldata, only to the pinned Streams contract, never ETH. */
  private async checked(id: string, pick: 'pauseTransaction' | 'resumeTransaction'): Promise<BullTx | null> {
    const s = await this.bull.getStream(id);
    if (!sameAddr(s.arbiter, this.address)) throw new Error(`executor is not the arbiter of stream ${id}`);
    const tx = s[pick] as BullTx | null;
    if (!tx) return null;
    if (!sameAddr(tx.to, LOCKED.bull.stream)) throw new Error(`refusing ${pick}: target is not the pinned Streams contract`);
    if (BigInt(tx.value ?? 0) !== 0n) throw new Error(`refusing ${pick}: carries ETH`);
    return tx;
  }

  /** Sign at a reserved nonce, record the raw tx (write-ahead), then broadcast. Value is always 0. */
  private async signAndSend(nonce: number, u: Unsigned, fees: Fees): Promise<string> {
    // every copy (replacements included) goes to the pinned Streams contract; the only other shape is
    // the recovery gap filler: an empty self-transfer, which can move nothing
    const gapFill = sameAddr(u.to, this.address) && u.data === '0x';
    if (!sameAddr(u.to, LOCKED.bull.stream) && !gapFill) throw new Error('refusing to sign: target is not the pinned Streams contract');
    const raw = await this.account.signTransaction({ chainId: this.rpc.chainId, type: 'eip1559', to: u.to as Hex, data: u.data as Hex, value: 0n, nonce, gas: u.gas, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
    const hash = keccak256(raw);
    this.ledger.signed(nonce, raw, hash);
    const accepted = await this.rpc.sendRaw(raw);
    this.ledger.mark(nonce, 'sent');
    return accepted || hash;
  }

  private async broadcast(purpose: string, tx: BullTx): Promise<{ nonce: number; hash: string; fees: Fees }> {
    const gas = ((await this.rpc.estimateGas({ from: this.address, to: tx.to, data: tx.data })) * 12n) / 10n;
    const fees = await this.rpc.fees();
    const nonce = await this.ledger.reserve(purpose, () => this.rpc.pendingNonce(this.address));
    const u = { to: tx.to, data: tx.data, gas };
    this.txs.set(nonce, u);
    const hash = await this.signAndSend(nonce, u, fees);
    return { nonce, hash, fees };
  }

  async pause(id: string): Promise<string> {
    const inflight = this.confirmer.inFlight(id, 'pause');
    if (inflight) return inflight.hashes.at(-1)!; // already on its way: never queue a second pause behind it
    const tx = await this.checked(id, 'pauseTransaction');
    if (!tx) return 'noop';
    const { nonce, hash, fees } = await this.broadcast(`pause:${id}`, tx);
    const now = this.clock.now();
    const t: Tracked = { kind: 'pause', streamId: id, nonce, fees, hashes: [hash], firstSentAt: now, lastSentAt: now, deadlineMissed: false };
    this.confirmer.track(t);
    return hash;
  }

  /** Resume is not time-critical (nothing vests while paused): wait for the receipt as before. */
  async resume(id: string): Promise<string> {
    const tx = await this.checked(id, 'resumeTransaction');
    if (!tx) return 'noop';
    const { nonce, hash } = await this.broadcast(`resume:${id}`, tx);
    const until = Date.now() + 60_000;
    for (;;) {
      const r = await this.rpc.receipt(hash);
      if (r) {
        this.ledger.mark(nonce, 'mined');
        if (r.status !== 'success') throw new Error(`resumeTransaction ${hash} reverted on chain`);
        return hash;
      }
      if (Date.now() > until) throw new Error(`resumeTransaction ${hash} not mined within 60 s`);
      await new Promise((ok) => setTimeout(ok, 1000));
    }
  }

  /**
   * After a restart: re-broadcast every recorded raw transaction that is not known to be mined, and
   * fill nonces that were reserved but never signed with a 0-value self-transfer (no data), so a
   * crash between reserve and sign cannot block every later pause. A nonce is never handed out twice.
   */
  async recover(log: (m: string) => void = () => {}) {
    const mined = await this.rpc.minedNonce(this.address);
    for (const e of this.ledger.open()) {
      if (e.nonce < mined) {
        this.ledger.mark(e.nonce, 'mined');
        continue;
      }
      const last = e.raws.at(-1);
      if (last) {
        try {
          await this.rpc.sendRaw(last.raw);
          log(`[executor] re-broadcast nonce ${e.nonce} (${e.purpose}) after restart`);
        } catch (err) {
          log(`[executor] re-broadcast of nonce ${e.nonce} failed: ${(err as Error).message}`);
        }
        continue;
      }
      const u = { to: this.address, data: '0x', gas: 21_000n };
      this.txs.set(e.nonce, u);
      await this.signAndSend(e.nonce, u, await this.rpc.fees());
      this.ledger.mark(e.nonce, 'replaced_gap');
      log(`[executor] nonce ${e.nonce} was reserved but never signed (${e.purpose}): filled with a 0-value self-transfer`);
    }
  }
}
