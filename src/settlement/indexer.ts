// The stream index (indexer/, a Ponder app over the pinned Bull contracts) is the source of truth
// for "is this stream funded as agreed". Bull's HTTP API still builds transactions, but a stream is
// only accepted when the chain itself, as indexed from LOCKED.bull.stream, says it matches.
import { createPublicClient, http } from 'viem';
import { LOCKED } from '../config.ts';
import { fromRaw, toRaw } from '../lib/money.ts';
import type { BullStream } from './bull.ts';
import type { FakeBull } from './fakeBull.ts';

export interface IndexedStream {
  contract: string;
  id: string;
  payer: string;
  payee: string;
  arbiter: string;
  asset: string;
  amount: string; // raw token units (USDG: 6 decimals)
  start: number;
  end: number;
  paused: boolean;
  cancelled: boolean;
}

export interface StreamIndex {
  /** null when the index has no such stream on the pinned contract (yet). */
  stream(id: string): Promise<IndexedStream | null>;
  /** Seconds between the chain head and the last block the index has processed. */
  lagSeconds(): Promise<number>;
}

/** The indexed stream in the shape the funding check already understands. */
export function asBullStream(s: IndexedStream): BullStream {
  return {
    id: s.id,
    status: s.cancelled ? 'cancelled' : 'active',
    paused: s.paused,
    payer: s.payer,
    payee: s.payee,
    arbiter: s.arbiter,
    asset: s.asset,
    deposit: fromRaw(BigInt(s.amount)),
    vested: '0',
    withdrawn: '0',
    withdrawable: '0',
    unvested: '0',
    start: s.start,
    end: s.end,
    pausedAt: null,
    cancelTransaction: null,
    pauseTransaction: null,
    resumeTransaction: null,
  };
}

/** Client for the Ponder indexer (private network) plus the chain head from our own RPC. */
export class HttpIndexer implements StreamIndex {
  base: string;
  private head: () => Promise<number>;
  constructor(base: string, rpcUrl: string, head?: () => Promise<number>) {
    this.base = base.replace(/\/$/, '');
    const c = createPublicClient({ transport: http(rpcUrl) });
    this.head = head ?? (async () => Number((await c.getBlock({ blockTag: 'latest' })).timestamp));
  }
  private async get(path: string): Promise<{ status: number; body: any }> {
    const r = await fetch(this.base + path, { signal: AbortSignal.timeout(5_000) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }
  /** The indexer must follow exactly the pinned chain and contracts. */
  async pins() {
    const r = await this.get('/attesta/pins');
    if (r.status !== 200) throw new Error(`indexer /attesta/pins -> ${r.status}`);
    return r.body as { chainId: number; stream: string; agreement: string };
  }
  async stream(id: string) {
    const r = await this.get(`/attesta/streams/${encodeURIComponent(id)}`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw new Error(`indexer stream lookup -> ${r.status}`);
    const s = r.body as IndexedStream;
    if (s.contract.toLowerCase() !== LOCKED.bull.stream.toLowerCase()) throw new Error('indexer answered for a contract that is not the pinned Streams contract');
    return s;
  }
  async lagSeconds() {
    const r = await this.get('/status');
    const chain = r.body && (Object.values(r.body) as { id: number; block: { timestamp: number } }[]).find((x) => x.id === LOCKED.chainId);
    if (r.status !== 200 || !chain) return Number.POSITIVE_INFINITY; // no status for our chain: treat as not caught up
    return Math.max(0, (await this.head()) - chain.block.timestamp);
  }
}

/**
 * Local/fake mode: the "chain" is FakeBull, so the index mirrors it. Tests can override single
 * streams (to disagree with Bull) and the lag.
 */
export class FakeIndexer implements StreamIndex {
  bull: FakeBull | null;
  overrides = new Map<string, IndexedStream | null>();
  lag = 0;
  constructor(bull: FakeBull | null) {
    this.bull = bull;
  }
  async stream(id: string) {
    if (this.overrides.has(id)) return this.overrides.get(id)!;
    if (!this.bull) return null;
    try {
      const s = await this.bull.getStream(id);
      return { contract: LOCKED.bull.stream.toLowerCase(), id, payer: s.payer, payee: s.payee, arbiter: s.arbiter ?? '', asset: s.asset, amount: toRaw(s.deposit).toString(), start: s.start, end: s.end, paused: s.paused, cancelled: s.status === 'cancelled' };
    } catch {
      return null;
    }
  }
  async lagSeconds() {
    return this.lag;
  }
}
