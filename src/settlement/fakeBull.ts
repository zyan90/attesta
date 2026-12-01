// In-memory Bull for tests and the local demo. It produces the same response shapes and the
// same createStream calldata layout as live Bull, and enforces Bull's stream rules: linear
// vesting, nothing vests while paused, only the arbiter pauses/resumes, only the payer cancels
// (payee keeps vested, payer gets unvested back).
import { randomBytes } from 'node:crypto';
import { LOCKED } from '../config.ts';
import { bullFeeUsd, fromRaw, toRaw } from '../lib/money.ts';
import { AppError, sameAddr, type Clock } from '../lib/util.ts';
import type { BullStep } from '../domain/types.ts';
import type { BullAgreement, BullClient, BullStream, CreateBondReq, CreateStreamReq, CreateStreamRes } from './bull.ts';

const pad = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const num = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0');
const FEE_WEI_PER_USD = 600_000_000_000_000n; // fake ETH price, only used to fill feeWei

interface FakeStream {
  id: string;
  payer: string;
  payee: string;
  arbiter: string;
  depositRaw: bigint;
  start: number; // seconds
  duration: number;
  pausedTotal: number;
  pausedAt: number | null;
  cancelledAt: number | null;
  vestedAtCancel: bigint | null;
}

export class FakeBull implements BullClient {
  clock: Clock;
  streams = new Map<string, FakeStream>();
  agreements = new Map<string, BullAgreement>();
  pendingBonds = new Map<string, CreateBondReq>();
  seq = 0;
  constructor(clock: Clock) {
    this.clock = clock;
  }
  nowS() {
    return Math.floor(this.clock.now() / 1000);
  }

  async createStream(req: CreateStreamReq): Promise<CreateStreamRes> {
    const amountRaw = toRaw(req.amountUsdg);
    const feeUsd = bullFeeUsd(amountRaw);
    const feeWei = (feeUsd * FEE_WEI_PER_USD) / 1_000_000n;
    const expiry = this.nowS() + 3600;
    const data =
      LOCKED.bull.createStreamSelector +
      pad(req.payee) + pad(req.arbiter) + pad(LOCKED.usdg) + num(amountRaw) + num(0) + num(req.durationSeconds) +
      num(0xe0) + num(feeWei) + num(expiry) + num(0x60) + num(0x41) + randomBytes(65).toString('hex').padEnd(192, '0');
    const steps: BullStep[] = [
      { name: 'approve', transaction: { chainId: LOCKED.chainId, from: req.payer, to: LOCKED.usdg, value: 0, data: LOCKED.bull.approveSelector + pad(LOCKED.bull.stream) + num(amountRaw) } },
      { name: 'createStream', transaction: { chainId: LOCKED.chainId, from: req.payer, to: LOCKED.bull.stream, value: feeWei.toString(), data } },
    ];
    return { steps, amountRaw: amountRaw.toString(), feeUsd: fromRaw(feeUsd), feeWei: feeWei.toString(), quoteExpiresAt: expiry };
  }

  /** Test/demo helper: the buyer's wallet sends the steps. Returns the stream id from "StreamCreated". */
  sendStreamSteps(steps: BullStep[]): { streamId: string; txHashes: string[] } {
    const create = steps.find((s) => s.name === 'createStream')!.transaction;
    const d = create.data;
    const w = (i: number) => d.slice(10 + i * 64, 10 + (i + 1) * 64);
    const id = String(++this.seq);
    this.streams.set(id, {
      id,
      payer: create.from,
      payee: '0x' + w(0).slice(24),
      arbiter: '0x' + w(1).slice(24),
      depositRaw: BigInt('0x' + w(3)),
      start: this.nowS(),
      duration: Number(BigInt('0x' + w(5))),
      pausedTotal: 0,
      pausedAt: null,
      cancelledAt: null,
      vestedAtCancel: null,
    });
    return { streamId: id, txHashes: steps.map(() => '0x' + randomBytes(32).toString('hex')) };
  }

  vestedRaw(s: FakeStream): bigint {
    if (s.vestedAtCancel !== null) return s.vestedAtCancel;
    const now = s.pausedAt ?? this.nowS();
    const elapsed = Math.max(0, Math.min(s.duration, now - s.start - s.pausedTotal));
    return (s.depositRaw * BigInt(elapsed)) / BigInt(s.duration);
  }

  async getStream(id: string): Promise<BullStream> {
    const s = this.streams.get(id);
    if (!s) throw new AppError(502, 'bull_error', `stream ${id} not found`);
    const vested = this.vestedRaw(s);
    const cancelled = s.cancelledAt !== null;
    const unvested = cancelled ? 0n : s.depositRaw - vested;
    const tx = (fn: string) => (cancelled ? null : { chainId: LOCKED.chainId, to: LOCKED.bull.stream, data: fn + num(Number(id)), value: '0' });
    return {
      id,
      status: cancelled ? 'cancelled' : vested >= s.depositRaw ? 'completed' : 'active',
      paused: s.pausedAt !== null,
      payer: s.payer,
      payee: s.payee,
      arbiter: s.arbiter,
      asset: LOCKED.usdg,
      deposit: fromRaw(s.depositRaw),
      vested: fromRaw(vested),
      withdrawn: '0',
      withdrawable: fromRaw(vested),
      unvested: fromRaw(unvested),
      start: s.start,
      end: s.start + s.duration,
      pausedAt: s.pausedAt,
      cancelTransaction: tx('0x40e58ee5'), // cancel(uint256)
      pauseTransaction: s.pausedAt === null ? tx(LOCKED.bull.pauseSelector) : null,
      resumeTransaction: s.pausedAt !== null ? tx(LOCKED.bull.resumeSelector) : null,
    };
  }

  pause(id: string, by: string) {
    const s = this.must(id);
    if (!sameAddr(by, s.arbiter)) throw new Error('only the arbiter can pause');
    if (s.pausedAt === null && s.cancelledAt === null) s.pausedAt = this.nowS();
  }
  resume(id: string, by: string) {
    const s = this.must(id);
    if (!sameAddr(by, s.arbiter)) throw new Error('only the arbiter can resume');
    if (s.pausedAt !== null) {
      s.pausedTotal += this.nowS() - s.pausedAt;
      s.pausedAt = null;
    }
  }
  cancel(id: string, by: string) {
    const s = this.must(id);
    if (!sameAddr(by, s.payer)) throw new Error('only the payer can cancel');
    if (s.cancelledAt === null) {
      s.vestedAtCancel = this.vestedRaw(s);
      s.cancelledAt = this.nowS();
    }
  }
  must(id: string) {
    const s = this.streams.get(id);
    if (!s) throw new Error(`stream ${id} not found`);
    return s;
  }

  async createBond(req: CreateBondReq) {
    const ref = `bond-${++this.seq}`;
    this.pendingBonds.set(ref, req);
    return { steps: [{ name: 'createAgreement', ref }], raw: { template: 'performance_bond', ref } };
  }
  /** Test/demo helper: provider sends the bond transactions. */
  sendBond(ref: string): string {
    const req = this.pendingBonds.get(ref)!;
    const id = String(++this.seq);
    this.agreements.set(id, {
      id,
      status: 'open',
      payer: req.payer,
      payee: req.payee,
      asset: LOCKED.usdg,
      amount: req.amountUsdg,
      expiresAt: this.nowS() + req.expiryHours * 3600,
      conditions: [{ type: 'attest', target: req.arbiter, met: false }],
    });
    return id;
  }
  async getAgreement(id: string) {
    const a = this.agreements.get(id);
    if (!a) throw new AppError(502, 'bull_error', `agreement ${id} not found`);
    return a;
  }
}
