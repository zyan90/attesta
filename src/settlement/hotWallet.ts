// SIGNER_MODE=env: a single hot wallet (HOT_WALLET_PRIVATE_KEY) signs Attesta's live transactions, for the
// launch, until Turnkey/AWS KMS is set up (that code is unchanged in signerPort.ts / vault.ts).
//
// Guards, enforced here, in front of the key:
//  - HOT_WALLET_MAX_USDG: every transaction is decoded before it is signed. Any USDG it would move out of
//    or authorise from the hot wallet (USDG transfer, transferFrom, approve, or a Bull stream it would
//    fund) counts as outflow; a signature that would push the last 24 hours above the cap is refused.
//    Today the executor only signs Bull pause/resume (no USDG, never ETH), so its outflow is 0; the cap
//    holds for any path that ever tries to pay out from this wallet.
//  - Every signature is logged and written to the audit log with its job id and purpose.
//  - ETH is never sent (restrictSigner in the executor already refuses it; refused here too).
import type { Store } from '../lib/store.ts';
import type { Clock } from '../lib/util.ts';
import { sameAddr } from '../lib/util.ts';
import { fromRaw, toRaw } from '../lib/money.ts';
import { EnvHexSigner, type RemoteSigner, type TxRequest } from './signerPort.ts';

const DAY_MS = 24 * 3600_000;
const COLL = 'hot_wallet_outflow';

const SEL = {
  transfer: '0xa9059cbb', // transfer(address,uint256)
  transferFrom: '0x23b872dd', // transferFrom(address,address,uint256)
  approve: '0x095ea7b3', // approve(address,uint256)
};

const word = (data: string, i: number) => data.slice(10 + i * 64, 10 + (i + 1) * 64);
const wordInt = (data: string, i: number) => BigInt(`0x${word(data, i) || '0'}`);
const wordAddr = (data: string, i: number) => `0x${word(data, i).slice(24)}`;

/** USDG (raw, 6 decimals) this transaction would move out of, or authorise from, `from`. */
export function usdgOutflow(tx: Pick<TxRequest, 'to' | 'data'>, from: string, pins: { usdg: string; stream: string; createStreamSelector: string }): bigint {
  const data = String(tx.data || '0x').toLowerCase();
  const sel = data.slice(0, 10);
  if (sameAddr(tx.to, pins.usdg)) {
    if (sel === SEL.transfer || sel === SEL.approve) return wordInt(data, 1);
    if (sel === SEL.transferFrom) return sameAddr(wordAddr(data, 0), from) ? wordInt(data, 2) : 0n;
    return 0n;
  }
  // a Bull stream funded by this wallet: createStream(payee, arbiter, asset, amount, start, ...)
  if (sameAddr(tx.to, pins.stream) && sel === pins.createStreamSelector.toLowerCase() && sameAddr(wordAddr(data, 2), pins.usdg)) return wordInt(data, 3);
  return 0n;
}

interface OutflowRow {
  id: string;
  at: number;
  amountRaw: string;
  purpose: string;
  jobId: string | null;
  to: string;
  nonce: number;
}

export interface HotWalletOptions {
  maxUsdg: string;
  /** the store opens after the signers are built, so it is read when signing */
  store: () => Store;
  clock: Clock;
  log: (m: string) => void;
  pins: { usdg: string; stream: string; createStreamSelector: string };
}

export class HotWalletSigner implements RemoteSigner {
  readonly kind = 'env' as const;
  readonly address: string;
  #inner: RemoteSigner;
  #o: HotWalletOptions;
  constructor(privateKey: string, o: HotWalletOptions) {
    this.#inner = new EnvHexSigner(privateKey);
    this.address = this.#inner.address;
    this.#o = o;
  }
  /** USDG moved out in the last 24 hours (raw). */
  outflow24h(): bigint {
    const since = this.#o.clock.now() - DAY_MS;
    return this.#o.store().list<OutflowRow>(COLL, (r) => r.at > since).reduce((a, r) => a + BigInt(r.amountRaw), 0n);
  }

  async signTransaction(tx: TxRequest): Promise<string> {
    const purpose = tx.meta?.purpose ?? 'unspecified';
    const jobId = tx.meta?.jobId ?? null;
    if (tx.value !== 0n) throw new Error('hot wallet: refusing to sign a transaction that carries ETH');
    const out = usdgOutflow(tx, this.address, this.#o.pins);
    const cap = toRaw(this.#o.maxUsdg);
    const used = this.outflow24h();
    if (used + out > cap) {
      const msg = `hot wallet: refusing ${purpose} (job ${jobId ?? '-'}): ${fromRaw(out)} USDG would bring the 24 h outflow to ${fromRaw(used + out)} USDG, above HOT_WALLET_MAX_USDG=${this.#o.maxUsdg}`;
      this.#o.store().audit('hot-wallet', 'hot_wallet.refused', jobId, { purpose, to: tx.to, nonce: tx.nonce, outflowUsdg: fromRaw(out), used24hUsdg: fromRaw(used), capUsdg: this.#o.maxUsdg });
      this.#o.log(`[hot-wallet] ${msg}`);
      throw new Error(msg);
    }
    const raw = await this.#inner.signTransaction(tx);
    const now = this.#o.clock.now();
    if (out > 0n) this.#o.store().put<OutflowRow>(COLL, { id: `${this.address.toLowerCase()}:${tx.nonce}:${now}`, at: now, amountRaw: out.toString(), purpose, jobId, to: tx.to, nonce: tx.nonce });
    this.#o.store().audit('hot-wallet', 'hot_wallet.signed', jobId, { purpose, to: tx.to, nonce: tx.nonce, outflowUsdg: fromRaw(out) });
    this.#o.log(`[hot-wallet] signed ${purpose} job=${jobId ?? '-'} to=${tx.to} nonce=${tx.nonce} outflow=${fromRaw(out)} USDG (24 h: ${fromRaw(used + out)} of ${this.#o.maxUsdg})`);
    return raw;
  }
  toJSON() {
    return { kind: this.kind, address: this.address };
  }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `HotWalletSigner(${this.address})`;
  }
}
