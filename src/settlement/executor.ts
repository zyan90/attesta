// The executor wallet is the single onchain arbiter on every Attesta stream. It relays the
// 2-of-3 panel: it pauses or resumes a stream only after quorum. It can never move funds
// (Bull rule) and is never the payer, payee or treasury.
//
// pause() returns as soon as the RPC accepts the transaction; the Confirmer watches the receipt
// off the worker tick, replaces a stuck pause at the same nonce, and reports a pause that is not
// mined within 15 s (Sev-0). Nonces are persisted before use (NonceLedger).
// Signing goes through a RemoteSigner (signerPort.ts); during a key rotation the previous executor
// signer is kept so streams that still name the old address as arbiter can be paused and resumed.
import { createPublicClient, defineChain, http, keccak256, type Hex } from 'viem';
import { LOCKED } from '../config.ts';
import type { Store } from '../lib/store.ts';
import { sameAddr, systemClock, type Clock } from '../lib/util.ts';
import { streamCalldata, type BullClient, type BullTx } from './bull.ts';
import type { FakeBull } from './fakeBull.ts';
import { Confirmer, type Fees, type Receipt, type Tracked, type TxOutcome } from './confirmer.ts';
import { NonceLedger } from './nonces.ts';
import { restrictSigner, type RemoteSigner } from './signerPort.ts';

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
  /** Native (ETH) balance in wei: read by the gas monitor. */
  balanceWei?(address: string): Promise<bigint>;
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
    balanceWei: (a) => c.getBalance({ address: a as Hex }),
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

export interface ExecutorSigners {
  /** arbiter for every new stream */
  current: RemoteSigner;
  /** the rotated-out executor: still signs pause/resume for streams that name it as arbiter */
  previous?: RemoteSigner;
}

export class ChainExecutor implements Executor {
  address: string;
  bull: BullClient;
  rpc: ExecRpc;
  confirmer: Confirmer;
  clock: Clock;
  private signers: RemoteSigner[];
  private ledgers = new Map<string, NonceLedger>();
  private txs = new Map<string, Unsigned>(); // `${from}:${nonce}` -> what was signed (for same-nonce replacement)
  constructor(signers: ExecutorSigners, bull: BullClient, store: Store, opts: { rpc?: ExecRpc; rpcUrl?: string; clock?: Clock; log?: (m: string) => void; bumpAfterMs?: number; deadlineMs?: number } = {}) {
    if (signers.previous && sameAddr(signers.previous.address, signers.current.address)) throw new Error('EXECUTOR_SIGNER_PREV must be a different wallet from EXECUTOR_SIGNER');
    // safe-send at the signer: Bull's pinned Streams contract only (plus the empty self-transfer gap filler), never ETH
    this.signers = [signers.current, ...(signers.previous ? [signers.previous] : [])].map((x) => restrictSigner(x, { to: [LOCKED.bull.stream], allowSelfEmpty: true, label: 'executor' }));
    this.address = signers.current.address;
    this.bull = bull;
    if (!opts.rpc && !opts.rpcUrl) throw new Error('ChainExecutor needs an RPC');
    this.rpc = opts.rpc ?? viemRpc(opts.rpcUrl!);
    this.clock = opts.clock ?? systemClock;
    const now = () => this.clock.now();
    for (const x of this.signers) this.ledgers.set(x.address.toLowerCase(), new NonceLedger(store, x.address, now));
    this.confirmer = new Confirmer({
      ledger: (from) => this.ledger(from),
      now,
      receipt: (h) => this.rpc.receipt(h),
      currentFees: () => this.rpc.fees(),
      rebroadcast: (t, fees) => this.signAndSend(this.signerFor(t.from)!, t.nonce, this.txs.get(`${t.from.toLowerCase()}:${t.nonce}`)!, fees),
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.bumpAfterMs !== undefined ? { bumpAfterMs: opts.bumpAfterMs } : {}),
      ...(opts.deadlineMs !== undefined ? { deadlineMs: opts.deadlineMs } : {}),
    });
  }

  /** The executor wallets that pay gas: the current one, then the rotated-out one if still signing. */
  gasWallets(): { role: 'current' | 'previous'; address: string }[] {
    return this.signers.map((s, i) => ({ role: i === 0 ? ('current' as const) : ('previous' as const), address: s.address }));
  }

  /** The nonce ledger of the current executor (or of `from`). */
  ledger(from: string = this.address): NonceLedger {
    const l = this.ledgers.get(from.toLowerCase());
    if (!l) throw new Error(`no signer for ${from}`);
    return l;
  }
  private signerFor(addr: string) {
    return this.signers.find((x) => sameAddr(x.address, addr));
  }

  onOutcome(cb: (o: TxOutcome) => void) {
    this.confirmer.onOutcome(cb);
  }
  pauseInFlight(streamId: string) {
    return !!this.confirmer.inFlight(streamId, 'pause');
  }

  /** Safe-send: only Bull's own pause/resume calldata, only to the pinned Streams contract, never ETH. */
  private async checked(id: string, pick: 'pauseTransaction' | 'resumeTransaction'): Promise<{ tx: BullTx; signer: RemoteSigner } | null> {
    const s = await this.bull.getStream(id);
    const signer = s.arbiter ? this.signerFor(s.arbiter) : undefined;
    if (!signer) throw new Error(`executor is not the arbiter of stream ${id}`);
    const tx = s[pick] as BullTx | null;
    if (!tx) return null;
    if (!sameAddr(tx.to, LOCKED.bull.stream)) throw new Error(`refusing ${pick}: target is not the pinned Streams contract`);
    if (BigInt(tx.value ?? 0) !== 0n) throw new Error(`refusing ${pick}: carries ETH`);
    // the exact arbiter call for THIS stream: pause(id) / resume(id), nothing else Bull's API might hand us
    const fn = pick === 'pauseTransaction' ? 'pause' : 'resume';
    const want = streamCalldata(fn === 'pause' ? LOCKED.bull.pauseSelector : LOCKED.bull.resumeSelector, id);
    if (String(tx.data).toLowerCase() !== want) throw new Error(`refusing ${pick}: calldata is not ${fn}(${id}) on the Streams contract`);
    return { tx, signer };
  }

  /** Sign at a reserved nonce, record the raw tx (write-ahead), then broadcast. Value is always 0. */
  private async signAndSend(signer: RemoteSigner, nonce: number, u: Unsigned, fees: Fees): Promise<string> {
    const raw = await signer.signTransaction({ to: u.to, data: u.data, value: 0n, nonce, gas: u.gas, fees, chainId: this.rpc.chainId });
    const hash = keccak256(raw as Hex);
    const ledger = this.ledger(signer.address);
    ledger.signed(nonce, raw, hash);
    const accepted = await this.rpc.sendRaw(raw);
    ledger.mark(nonce, 'sent');
    return accepted || hash;
  }

  private async broadcast(signer: RemoteSigner, purpose: string, tx: BullTx): Promise<{ nonce: number; hash: string; fees: Fees }> {
    const gas = ((await this.rpc.estimateGas({ from: signer.address, to: tx.to, data: tx.data })) * 12n) / 10n;
    const fees = await this.rpc.fees();
    const nonce = await this.ledger(signer.address).reserve(purpose, () => this.rpc.pendingNonce(signer.address));
    const u = { to: tx.to, data: tx.data, gas };
    const key = `${signer.address.toLowerCase()}:${nonce}`;
    this.txs.set(key, u);
    let hash: string;
    try {
      hash = await this.signAndSend(signer, nonce, u, fees);
    } catch (e) {
      // signing or sending failed: give the nonce back unless a later one was reserved meanwhile
      // (then it stays recorded and recover() re-sends or fills it, so no hole blocks later pauses)
      if (await this.ledger(signer.address).release(nonce).catch(() => false)) this.txs.delete(key);
      throw e;
    }
    return { nonce, hash, fees };
  }

  async pause(id: string): Promise<string> {
    const inflight = this.confirmer.inFlight(id, 'pause');
    if (inflight) return inflight.hashes.at(-1)!; // already on its way: never queue a second pause behind it
    const c = await this.checked(id, 'pauseTransaction');
    if (!c) return 'noop';
    const { nonce, hash, fees } = await this.broadcast(c.signer, `pause:${id}`, c.tx);
    const now = this.clock.now();
    const t: Tracked = { kind: 'pause', streamId: id, from: c.signer.address, nonce, fees, hashes: [hash], firstSentAt: now, lastSentAt: now, deadlineMissed: false };
    this.confirmer.track(t);
    return hash;
  }

  /** Resume is not time-critical (nothing vests while paused): wait for the receipt as before. */
  async resume(id: string): Promise<string> {
    const c = await this.checked(id, 'resumeTransaction');
    if (!c) return 'noop';
    const { nonce, hash } = await this.broadcast(c.signer, `resume:${id}`, c.tx);
    const until = Date.now() + 60_000;
    for (;;) {
      const r = await this.rpc.receipt(hash);
      if (r) {
        this.ledger(c.signer.address).mark(nonce, 'mined');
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
  async recover(log: (m: string) => void = () => {}, opts: { staleMs?: number } = {}) {
    // staleMs: another live process (the API) may hold a nonce it reserved a moment ago and is about to
    // sign. Only entries untouched this long are re-sent or filled (the worker leader uses 60 s);
    // 0 = everything (a single process restarting after a crash).
    const staleMs = opts.staleMs ?? 0;
    const now = this.clock.now();
    for (const signer of this.signers) {
      const ledger = this.ledger(signer.address);
      const mined = await this.rpc.minedNonce(signer.address);
      for (const e of ledger.open()) {
        if (e.nonce < mined) {
          ledger.mark(e.nonce, 'mined');
          continue;
        }
        const last = e.raws.at(-1);
        if (now - (last?.at ?? e.reservedAt) < staleMs) continue; // fresh: its own process is on it
        if (last) {
          try {
            await this.rpc.sendRaw(last.raw);
            log(`[executor] re-broadcast nonce ${e.nonce} (${e.purpose}) after restart`);
          } catch (err) {
            log(`[executor] re-broadcast of nonce ${e.nonce} failed: ${(err as Error).message}`);
          }
          continue;
        }
        const u = { to: signer.address, data: '0x', gas: 21_000n };
        this.txs.set(`${signer.address.toLowerCase()}:${e.nonce}`, u);
        await this.signAndSend(signer, e.nonce, u, await this.rpc.fees());
        ledger.mark(e.nonce, 'replaced_gap');
        log(`[executor] nonce ${e.nonce} was reserved but never signed (${e.purpose}): filled with a 0-value self-transfer`);
      }
    }
  }
}
