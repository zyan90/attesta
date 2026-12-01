// A chain whose miner the test controls (shared by the pause and signer tests).
// Nonces are per sending wallet, recovered from each signed transaction like a real node does.
import { keccak256, parseTransaction, recoverTransactionAddress, type Hex } from 'viem';
import { LOCKED } from '../src/config.ts';
import type { ExecRpc } from '../src/settlement/executor.ts';

export interface Sent {
  hash: string;
  from: string;
  nonce: number;
  maxFee: bigint;
  at: number;
  to: string;
  value: bigint;
  won?: boolean;
}

/** `mineAfterMs(tx, copyIndex)` = ms after broadcast at which it mines, or null = never. */
export class FakeRpc implements ExecRpc {
  chainId = LOCKED.chainId;
  sent: Sent[] = [];
  mined = new Set<string>(); // `${from}:${nonce}`
  now: () => number;
  mineAfterMs: (s: Sent, copy: number) => number | null;
  onMined: (s: Sent) => void;
  constructor(now: () => number, mineAfterMs: (s: Sent, copy: number) => number | null, onMined: (s: Sent) => void = () => {}) {
    this.now = now;
    this.mineAfterMs = mineAfterMs;
    this.onMined = onMined;
  }
  private key(from: string, nonce: number) {
    return `${from.toLowerCase()}:${nonce}`;
  }
  async pendingNonce(address: string) {
    return this.sent.filter((s) => s.from.toLowerCase() === address.toLowerCase()).reduce((m, s) => Math.max(m, s.nonce + 1), 0);
  }
  async minedNonce(address: string) {
    const mine = [...this.mined].filter((k) => k.startsWith(address.toLowerCase() + ':')).map((k) => Number(k.split(':')[1]));
    return mine.length ? Math.max(...mine) + 1 : 0;
  }
  async fees() {
    return { maxFeePerGas: 100n, maxPriorityFeePerGas: 10n };
  }
  async estimateGas() {
    return 100_000n;
  }
  async sendRaw(raw: string) {
    const t = parseTransaction(raw as Hex);
    const from = await recoverTransactionAddress({ serializedTransaction: raw as any });
    const s: Sent = { hash: keccak256(raw as Hex), from, nonce: t.nonce!, maxFee: t.maxFeePerGas!, at: this.now(), to: t.to!, value: t.value ?? 0n };
    if (!this.sent.some((x) => x.hash === s.hash)) this.sent.push(s);
    return s.hash;
  }
  async receipt(hash: string) {
    const s = this.sent.find((x) => x.hash === hash);
    if (!s) return null;
    const k = this.key(s.from, s.nonce);
    if (this.mined.has(k)) return s.won ? { status: 'success' as const } : null;
    const copies = this.sent.filter((x) => this.key(x.from, x.nonce) === k);
    const after = this.mineAfterMs(s, copies.indexOf(s));
    if (after === null || this.now() - s.at < after) return null;
    this.mined.add(k);
    s.won = true;
    this.onMined(s);
    return { status: 'success' as const };
  }
}
