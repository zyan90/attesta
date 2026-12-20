// Bull integration (https://www.bull.family). Attesta never holds funds: Bull returns
// unsigned transactions, the buyer (or provider) signs and sends them, and the Bull
// contracts hold the money. Request fields below follow the live OpenAPI and recipes
// fetched 2026-11-30 (POST /api/v1/streams uses `token` + `durationSeconds`;
// POST /api/v1/templates takes `template` in the body).
import { LOCKED } from '../config.ts';
import { toRaw } from '../lib/money.ts';
import { AppError, sameAddr } from '../lib/util.ts';
import type { BullStep } from '../domain/types.ts';

export interface CreateStreamReq {
  payer: string;
  payee: string;
  arbiter: string;
  amountUsdg: string;
  durationSeconds: number;
}
export interface CreateStreamRes {
  steps: BullStep[];
  amountRaw: string;
  feeUsd: string;
  feeWei: string;
  quoteExpiresAt: number; // unix seconds
}
export interface BullTx {
  chainId?: number;
  to: string;
  data: string;
  value?: string | number;
  [k: string]: unknown;
}
/** Shape of GET /api/v1/streams/{id} as served on 2026-11-30. */
export interface BullStream {
  id: string;
  status: string; // observed: "cancelled"; treat unknown values as live
  paused: boolean;
  payer: string;
  payee: string;
  arbiter: string | null;
  asset: string;
  deposit: string;
  vested: string;
  withdrawn: string;
  withdrawable: string;
  unvested: string;
  start: number;
  end: number;
  pausedAt: number | null;
  cancelTransaction: BullTx | null;
  pauseTransaction: BullTx | null;
  resumeTransaction: BullTx | null;
}
export interface CreateBondReq {
  payer: string; // provider
  payee: string; // Attesta make-good treasury (receives the bond only on a confirmed default)
  arbiter: string; // executor
  amountUsdg: string;
  terms: string;
  expiryHours: number;
}
/** Shape of GET /api/v1/agreements/{id} as served on 2026-11-30. */
export interface BullAgreement {
  id: string;
  status: string;
  payer: string;
  payee: string;
  asset: string;
  amount: string;
  expiresAt: number;
  conditions: { type: string; target?: string | null; met?: boolean }[];
}

export interface BullClient {
  createStream(req: CreateStreamReq): Promise<CreateStreamRes>;
  getStream(id: string): Promise<BullStream>;
  createBond(req: CreateBondReq): Promise<{ steps: unknown[]; raw: unknown }>;
  getAgreement(id: string): Promise<BullAgreement>;
}

// ---------------------------------------------------------------------------------------------
// Safe-send checklist (Bull's own list) for the createStream response. POST /streams on
// Robinhood returns no ABI fragment, so we check the calldata words directly. Word layout of
// createStream (selector 0x7257808e), observed on a live response 2026-11-30:
//   w0 payee · w1 arbiter · w2 token · w3 amountRaw · w4 start (0 = now) · w5 durationSeconds
//   w6 offset of fee quote · w7 feeWei · w8 fee quote expiry · w9.. signature
// If Bull changes this layout the check fails closed (no transactions are handed out).
// ---------------------------------------------------------------------------------------------
const word = (data: string, i: number) => data.slice(10 + i * 64, 10 + (i + 1) * 64);
const wordAddr = (data: string, i: number) => '0x' + word(data, i).slice(24);
const wordInt = (data: string, i: number) => BigInt('0x' + (word(data, i) || '0'));

export function verifyCreateStream(res: CreateStreamRes, req: CreateStreamReq): void {
  const fail = (m: string) => {
    throw new AppError(502, 'bull_safe_send_failed', `Timotheia createStream response failed safe-send check: ${m}`);
  };
  const amountRaw = toRaw(req.amountUsdg);
  if (BigInt(res.amountRaw) !== amountRaw) fail('amountRaw mismatch');
  const create = res.steps.find((s) => s.name === 'createStream');
  if (!create) fail('no createStream step');
  for (const s of res.steps) {
    if (Number(s.transaction.chainId) !== LOCKED.chainId) fail(`${s.name}: wrong chainId`);
    if (!sameAddr(s.transaction.from, req.payer)) fail(`${s.name}: from is not the payer`);
    if (s.name !== 'approve' && s.name !== 'createStream') fail(`unexpected step ${s.name}`);
  }
  const approve = res.steps.find((s) => s.name === 'approve');
  if (approve) {
    const t = approve.transaction;
    if (!sameAddr(t.to, LOCKED.usdg)) fail('approve not on USDG');
    if (!t.data.startsWith(LOCKED.bull.approveSelector)) fail('approve selector');
    if (!sameAddr(wordAddr(t.data, 0), LOCKED.bull.stream)) fail('approve spender is not the pinned Streams contract');
    if (wordInt(t.data, 1) > amountRaw) fail('approve exceeds the amount');
    if (BigInt(t.value || 0) !== 0n) fail('approve carries ETH');
  }
  const t = create!.transaction;
  if (!sameAddr(t.to, LOCKED.bull.stream)) fail('createStream target is not the pinned Streams contract');
  if (!t.data.startsWith(LOCKED.bull.createStreamSelector)) fail('createStream selector changed');
  if (!sameAddr(wordAddr(t.data, 0), req.payee)) fail('payee mismatch');
  if (!sameAddr(wordAddr(t.data, 1), req.arbiter)) fail('arbiter mismatch');
  if (!sameAddr(wordAddr(t.data, 2), LOCKED.usdg)) fail('asset is not USDG');
  if (wordInt(t.data, 3) !== amountRaw) fail('amount mismatch');
  if (wordInt(t.data, 4) !== 0n) fail('unexpected start time');
  if (wordInt(t.data, 5) !== BigInt(req.durationSeconds)) fail('duration mismatch');
  if (BigInt(t.value) !== BigInt(res.feeWei) || wordInt(t.data, 7) !== BigInt(res.feeWei)) fail('ETH value is not exactly the quoted fee');
}

/** Check that an onchain stream (as Bull reports it) is the one Attesta asked the buyer to fund. */
/**
 * Compare LOCKED.bull with Bull's published trust document (GET /api/v1/trust). Returns every
 * contract whose current address differs from the pin, and whether Bull now lists the pinned
 * address as a *previous* deployment (i.e. Bull redeployed). Pins never change silently: a drift is
 * a product decision, and preflight fails until it is made.
 */
export function trustPinDrift(trust: any): { drift: { contract: 'escrow' | 'agreement' | 'stream'; pinned: string; current: string | null; pinnedIsPrevious: boolean }[]; sdkMatches: boolean; chainListed: boolean } {
  const rh = Array.isArray(trust?.chains) ? trust.chains.find((c: any) => c?.chainId === LOCKED.chainId) : undefined;
  const prevKey = { escrow: 'previousEscrows', agreement: 'previousAgreements', stream: 'previousStreams' } as const;
  const drift = (['escrow', 'agreement', 'stream'] as const)
    .filter((k) => !sameAddr(rh?.contracts?.[k], LOCKED.bull[k]))
    .map((k) => ({ contract: k, pinned: LOCKED.bull[k], current: (rh?.contracts?.[k] as string | undefined) ?? null, pinnedIsPrevious: Array.isArray(rh?.[prevKey[k]]) && rh[prevKey[k]].some((a: string) => sameAddr(a, LOCKED.bull[k])) }));
  return { drift, sdkMatches: trust?.sdk?.sha256 === LOCKED.bull.sdkSha256, chainListed: !!rh };
}

/** Exact calldata of an arbiter call on the Streams contract: selector + the stream id as one uint256 word. */
export function streamCalldata(selector: string, streamId: string): string {
  if (!/^\d{1,77}$/.test(streamId)) throw new Error(`stream id ${String(streamId).slice(0, 40)} is not a uint256`);
  return (selector + BigInt(streamId).toString(16).padStart(64, '0')).toLowerCase();
}

export function verifyFundedStream(s: BullStream, expect: { payer: string; payee: string; arbiter: string; amountUsdg: string; durationSeconds: number }): string | null {
  if (s.status === 'cancelled') return 'stream is cancelled';
  if (!sameAddr(s.payer, expect.payer)) return 'payer mismatch';
  if (!sameAddr(s.payee, expect.payee)) return 'payee mismatch';
  if (!sameAddr(s.arbiter, expect.arbiter)) return 'arbiter is not the Attesta executor';
  if (!sameAddr(s.asset, LOCKED.usdg) && s.asset.toLowerCase() !== 'usdg') return 'asset is not USDG';
  if (toRaw(s.deposit) !== toRaw(expect.amountUsdg)) return 'deposit mismatch';
  if (s.end - s.start !== expect.durationSeconds) return 'duration mismatch';
  return null;
}

export class HttpBull implements BullClient {
  base: string;
  ref: string;
  constructor(base: string, ref = '') {
    this.base = base.replace(/\/$/, '');
    this.ref = ref;
  }
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = new URL(this.base + path);
    if (this.ref) url.searchParams.set('ref', this.ref);
    const res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', 'user-agent': 'attesta/0.1' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!res.ok) throw new AppError(502, 'bull_error', `Timotheia ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
  }
  async createStream(req: CreateStreamReq): Promise<CreateStreamRes> {
    const r = await this.call<CreateStreamRes>('POST', '/api/v1/streams', {
      chain: LOCKED.chain,
      payer: req.payer,
      payee: req.payee,
      arbiter: req.arbiter,
      amount: req.amountUsdg,
      token: 'usdg',
      durationSeconds: req.durationSeconds,
    });
    verifyCreateStream(r, req);
    return r;
  }
  getStream(id: string) {
    return this.call<BullStream>('GET', `/api/v1/streams/${encodeURIComponent(id)}?chain=${LOCKED.chain}`);
  }
  async createBond(req: CreateBondReq) {
    const raw = await this.call<{ steps?: unknown[] }>('POST', '/api/v1/templates', {
      template: 'performance_bond',
      chain: LOCKED.chain,
      payer: req.payer,
      payee: req.payee,
      arbiter: req.arbiter,
      asset: 'usdg',
      amount: req.amountUsdg,
      terms: req.terms,
      expiryHours: req.expiryHours,
    });
    return { steps: raw.steps ?? [], raw };
  }
  getAgreement(id: string) {
    return this.call<BullAgreement>('GET', `/api/v1/agreements/${encodeURIComponent(id)}?chain=${LOCKED.chain}`);
  }
}
