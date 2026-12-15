// Credit payouts. A credit is what a buyer paid for compute that was not delivered (a failed
// provision or interval). Attesta pays it back by hand: the operator sends USDG from the treasury to
// the buyer's wallet, then records that transfer here (scripts/credits.ts). Nothing is marked paid
// on someone's word: the transfer is read from the chain, it must move at least the amount owed in
// USDG from the treasury to that wallet, and one transaction can settle credits only once.
import { createPublicClient, http, type Hex } from 'viem';
import type { Credit } from '../domain/types.ts';
import type { Store } from '../lib/store.ts';
import { fromRaw, sum, toRaw } from '../lib/money.ts';
import { sameAddr } from '../lib/util.ts';

export const CREDITS = 'credits';
/** Insert-only claims on payout transactions: a transfer settles credits once. */
export const CREDIT_PAYOUTS = 'credit_payouts';
/** ERC-20 Transfer(address indexed from, address indexed to, uint256 value). */
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export interface TxLog {
  address: string;
  topics: readonly string[];
  data: string;
}
export interface PayoutReader {
  /** The mined receipt of a transaction, or null if it is unknown or not mined yet. */
  receipt(tx: string): Promise<{ status: 'success' | 'reverted'; logs: readonly TxLog[] } | null>;
}

export function viemPayoutReader(rpcUrl: string): PayoutReader {
  const c = createPublicClient({ transport: http(rpcUrl) });
  return {
    async receipt(tx) {
      try {
        const r = await c.getTransactionReceipt({ hash: tx as Hex });
        return { status: r.status, logs: r.logs };
      } catch (e) {
        if ((e as Error).name === 'TransactionReceiptNotFoundError') return null;
        throw e;
      }
    },
  };
}

export const isOpen = (c: Credit) => !c.paid && !c.consumedBy;

/** Unpaid credits, oldest first, optionally for one wallet. */
export function openCredits(store: Store, wallet?: string): Credit[] {
  return store.list<Credit>(CREDITS, (c) => isOpen(c) && (!wallet || sameAddr(c.wallet, wallet))).reverse();
}

const topicAddr = (t: string | undefined) => (t && t.length === 66 ? `0x${t.slice(26)}` : '');

/** USDG moved from `from` to `to` in this transaction (sum of its matching Transfer logs). */
export async function transferredUsdg(r: PayoutReader, tx: string, o: { usdg: string; from: string; to: string }): Promise<{ raw: bigint } | { problem: string }> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) return { problem: 'tx must be a 0x transaction hash' };
  const rc = await r.receipt(tx);
  if (!rc) return { problem: 'transaction not found or not mined yet' };
  if (rc.status !== 'success') return { problem: 'transaction reverted' };
  let raw = 0n;
  for (const l of rc.logs) {
    if (!sameAddr(l.address, o.usdg) || l.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) continue;
    if (!sameAddr(topicAddr(l.topics[1]), o.from) || !sameAddr(topicAddr(l.topics[2]), o.to)) continue;
    raw += BigInt(l.data === '0x' ? 0 : l.data);
  }
  if (raw === 0n) return { problem: `no USDG transfer from the treasury ${o.from} to ${o.to} in this transaction` };
  return { raw };
}

/**
 * Mark a wallet's open credits paid by one onchain transfer. `creditIds` picks some of them (default:
 * all open). Refuses unless the transfer covers their total, and claims the transaction first so it
 * can never be counted twice.
 */
export async function markCreditsPaid(store: Store, r: PayoutReader, o: { usdg: string; treasury: string; wallet: string; tx: string; creditIds?: string[]; now: number }) {
  const open = openCredits(store, o.wallet);
  const pick = o.creditIds?.length ? open.filter((c) => o.creditIds!.includes(c.id)) : open;
  if (o.creditIds?.length && pick.length !== o.creditIds.length) throw new Error(`not open credits of ${o.wallet}: ${o.creditIds.filter((id) => !pick.some((c) => c.id === id)).join(', ')}`);
  if (!pick.length) throw new Error(`${o.wallet} has no open credits`);
  const owed = sum(...pick.map((c) => toRaw(c.amountUsdg)));
  const t = await transferredUsdg(r, o.tx, { usdg: o.usdg, from: o.treasury, to: o.wallet });
  if ('problem' in t) throw new Error(t.problem);
  if (t.raw < owed) throw new Error(`the transfer moved ${fromRaw(t.raw)} USDG but these credits total ${fromRaw(owed)} USDG`);
  const tx = o.tx.toLowerCase();
  if (!store.create(CREDIT_PAYOUTS, { id: tx, wallet: o.wallet.toLowerCase(), transferredUsdg: fromRaw(t.raw), credits: pick.map((c) => c.id), at: o.now })) throw new Error(`transaction ${tx} already settled credits`);
  for (const c of pick) store.update<Credit>(CREDITS, c.id, (d) => void (d.paid = { tx, at: o.now }));
  store.audit('operator', 'credit.paid', o.wallet.toLowerCase(), { tx, credits: pick.map((c) => c.id), owedUsdg: fromRaw(owed), transferredUsdg: fromRaw(t.raw) });
  return { wallet: o.wallet.toLowerCase(), tx, credits: pick.map((c) => c.id), owed_usdg: fromRaw(owed), transferred_usdg: fromRaw(t.raw) };
}
