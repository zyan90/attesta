// Self-hosted x402 facilitator for "exact" + Permit2 on Robinhood Chain (DECISIONS O-03:
// self-verify when the scheme allows it; no public facilitator serves eip155:4663 + USDG — Bull's
// x402 facilitator only offers its "bull-agreement" escrow scheme on Base).
//
// Verification order follows scheme_exact_evm.md (Permit2, Phase 3); settlement calls the canonical
// x402ExactPermit2Proxy.settle from a dedicated gas wallet (never the executor or treasury).
import { createPublicClient, defineChain, encodeFunctionData, http, parseAbi, verifyTypedData, type Hex } from 'viem';
import { restrictSigner, type RemoteSigner } from '../settlement/signerPort.ts';
import { LOCKED } from '../config.ts';
import { sameAddr, type Clock } from '../lib/util.ts';
import type { Store } from '../lib/store.ts';
import { X402, X402_VERSION, permit2TypedData, type PaymentPayload, type PaymentRequirements, type SettlementResponse } from './protocol.ts';

export interface VerifyResult {
  isValid: boolean;
  invalidReason?: string;
  payer?: string;
  /** 412 when the payer must first approve Permit2 (PERMIT2_ALLOWANCE_REQUIRED). */
  status?: number;
}

/** Chain access the facilitator needs. HttpChain talks to Robinhood Chain; FakeChain is in memory. */
export interface X402Chain {
  /** The chain's notion of "now" (unix s). Validity windows are judged on chain time, not the server clock. */
  chainNow(): Promise<number | null>;
  balanceOf(token: string, owner: string): Promise<bigint>;
  allowance(token: string, owner: string, spender: string): Promise<bigint>;
  nonceUsed(owner: string, nonce: bigint): Promise<boolean>;
  verifySignature(p: PaymentPayload): Promise<boolean>;
  /** Broadcast proxy.settle and wait for the receipt. Returns the tx hash; throws with `pending` set if unconfirmed. */
  settle(p: PaymentPayload): Promise<string>;
}

const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)']);
const permit2Abi = parseAbi(['function nonceBitmap(address,uint256) view returns (uint256)']);
const proxyAbi = parseAbi([
  'struct TokenPermissions { address token; uint256 amount; }',
  'struct PermitTransferFrom { TokenPermissions permitted; uint256 nonce; uint256 deadline; }',
  'struct Witness { address to; uint256 validAfter; }',
  'function settle(PermitTransferFrom permit, address owner, Witness witness, bytes signature)',
]);

function settleArgs(p: PaymentPayload) {
  const a = p.payload.permit2Authorization;
  const lo = (s: string) => s.toLowerCase() as Hex;
  return [
    { permitted: { token: lo(a.permitted.token), amount: BigInt(a.permitted.amount) }, nonce: BigInt(a.nonce), deadline: BigInt(a.deadline) },
    lo(a.from),
    { to: lo(a.witness.to), validAfter: BigInt(a.witness.validAfter) },
    p.payload.signature as Hex,
  ] as const;
}

export class HttpChain implements X402Chain {
  reader: ReturnType<typeof createPublicClient>;
  signer: RemoteSigner;
  constructor(rpcUrl: string, signer: RemoteSigner) {
    const chain = defineChain({ id: LOCKED.chainId, name: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
    this.reader = createPublicClient({ chain, transport: http(rpcUrl) });
    // the facilitator only ever calls the pinned x402 Permit2 proxy, never with ETH
    this.signer = restrictSigner(signer, { to: [X402.proxy], label: 'x402 facilitator' });
  }
  private timeCache: { at: number; chainS: number } | null = null;
  async chainNow() {
    // latest block timestamp, advanced by local elapsed time since we read it (re-read every 15 s)
    const nowMs = Date.now();
    if (!this.timeCache || nowMs - this.timeCache.at > 15_000) {
      const b = await this.reader.getBlock({ blockTag: 'latest' });
      this.timeCache = { at: nowMs, chainS: Number(b.timestamp) };
    }
    return this.timeCache.chainS + Math.floor((nowMs - this.timeCache.at) / 1000);
  }
  balanceOf(token: string, owner: string) {
    return this.reader.readContract({ address: token.toLowerCase() as Hex, abi: erc20, functionName: 'balanceOf', args: [owner.toLowerCase() as Hex] });
  }
  allowance(token: string, owner: string, spender: string) {
    return this.reader.readContract({ address: token.toLowerCase() as Hex, abi: erc20, functionName: 'allowance', args: [owner.toLowerCase() as Hex, spender.toLowerCase() as Hex] });
  }
  async nonceUsed(owner: string, nonce: bigint) {
    const word = await this.reader.readContract({ address: X402.permit2.toLowerCase() as Hex, abi: permit2Abi, functionName: 'nonceBitmap', args: [owner.toLowerCase() as Hex, nonce >> 8n] });
    return ((word >> (nonce & 0xffn)) & 1n) === 1n;
  }
  verifySignature(p: PaymentPayload) {
    // publicClient.verifyTypedData also handles smart-contract wallets (ERC-1271 / ERC-6492)
    const td = permit2TypedData(p.payload.permit2Authorization);
    return this.reader.verifyTypedData({ address: p.payload.permit2Authorization.from.toLowerCase() as Hex, signature: p.payload.signature as Hex, ...td });
  }
  async settle(p: PaymentPayload) {
    const args = settleArgs(p);
    // simulate first: never broadcast a transfer that would revert
    const from = this.signer.address as Hex;
    await this.reader.simulateContract({ address: X402.proxy as Hex, abi: proxyAbi, functionName: 'settle', args, account: from });
    const data = encodeFunctionData({ abi: proxyAbi, functionName: 'settle', args });
    const gas = ((await this.reader.estimateGas({ account: from, to: X402.proxy as Hex, data, value: 0n })) * 12n) / 10n;
    const f = await this.reader.estimateFeesPerGas();
    const nonce = await this.reader.getTransactionCount({ address: from, blockTag: 'pending' });
    const raw = await this.signer.signTransaction({ to: X402.proxy, data, value: 0n, nonce, gas, fees: { maxFeePerGas: f.maxFeePerGas!, maxPriorityFeePerGas: f.maxPriorityFeePerGas! }, chainId: LOCKED.chainId });
    const hash = await this.reader.sendRawTransaction({ serializedTransaction: raw as Hex });
    try {
      const r = await this.reader.waitForTransactionReceipt({ hash, timeout: 60_000 });
      if (r.status !== 'success') throw Object.assign(new Error('settlement reverted'), { hash });
    } catch (e) {
      if ((e as { hash?: string }).hash) throw e;
      throw Object.assign(new Error(`settlement unconfirmed: ${(e as Error).message}`), { hash, pending: true });
    }
    return hash;
  }
}

/** In-memory USDG + Permit2 for tests and local runs. Signatures are still verified for real. */
export class FakeChain implements X402Chain {
  balances = new Map<string, bigint>();
  allowances = new Map<string, bigint>();
  used = new Set<string>();
  settled: { from: string; to: string; amount: bigint; hash: string }[] = [];
  async chainNow() {
    return null; // use the injected clock
  }
  fund(owner: string, amount: bigint, approvePermit2 = true) {
    this.balances.set(owner.toLowerCase(), (this.balances.get(owner.toLowerCase()) ?? 0n) + amount);
    if (approvePermit2) this.allowances.set(owner.toLowerCase(), 2n ** 255n);
  }
  async balanceOf(_t: string, owner: string) {
    return this.balances.get(owner.toLowerCase()) ?? 0n;
  }
  async allowance(_t: string, owner: string) {
    return this.allowances.get(owner.toLowerCase()) ?? 0n;
  }
  async nonceUsed(owner: string, nonce: bigint) {
    return this.used.has(`${owner.toLowerCase()}:${nonce}`);
  }
  verifySignature(p: PaymentPayload) {
    const td = permit2TypedData(p.payload.permit2Authorization);
    return verifyTypedData({ address: p.payload.permit2Authorization.from.toLowerCase() as Hex, signature: p.payload.signature as Hex, ...td });
  }
  async settle(p: PaymentPayload) {
    const a = p.payload.permit2Authorization;
    const from = a.from.toLowerCase();
    const amt = BigInt(a.permitted.amount);
    if ((this.balances.get(from) ?? 0n) < amt) throw new Error('insufficient balance');
    const key = `${from}:${BigInt(a.nonce)}`;
    if (this.used.has(key)) throw new Error('nonce used');
    this.used.add(key);
    this.balances.set(from, this.balances.get(from)! - amt);
    this.balances.set(a.witness.to.toLowerCase(), (this.balances.get(a.witness.to.toLowerCase()) ?? 0n) + amt);
    const hash = '0x' + Buffer.from(`${key}`).toString('hex').padEnd(64, '0').slice(0, 64);
    this.settled.push({ from, to: a.witness.to, amount: amt, hash });
    return hash;
  }
}

const U256_MAX = 2n ** 256n - 1n;
const isUint = (s: unknown): s is string => typeof s === 'string' && /^\d{1,78}$/.test(s) && BigInt(s) <= U256_MAX;

export class Facilitator {
  chain: X402Chain;
  clock: Clock;
  store: Store;
  constructor(chain: X402Chain, clock: Clock, store: Store) {
    this.chain = chain;
    this.clock = clock;
    this.store = store;
  }
  get nowS() {
    return Math.floor(this.clock.now() / 1000);
  }
  /** Authoritative time for payment windows: chain time when live, the clock otherwise. */
  async time(): Promise<number> {
    try {
      return (await this.chain.chainNow()) ?? this.nowS;
    } catch {
      return this.nowS;
    }
  }

  async verify(p: PaymentPayload, req: PaymentRequirements): Promise<VerifyResult> {
    const no = (invalidReason: string, payer?: string, status?: number): VerifyResult => ({ isValid: false, invalidReason, ...(payer ? { payer } : {}), ...(status ? { status } : {}) });
    if (!p || typeof p !== 'object' || p.x402Version !== X402_VERSION) return no('invalid_x402_version');
    const acc = p.accepted;
    const a = p.payload?.permit2Authorization;
    if (!acc || !a || typeof p.payload.signature !== 'string' || !a.permitted || !a.witness) return no('invalid_payload');
    const payer = typeof a.from === 'string' ? a.from : undefined;
    if (acc.scheme !== 'exact') return no('invalid_scheme', payer);
    if (acc.network !== req.network) return no('invalid_network', payer);
    if (acc.extra?.assetTransferMethod !== 'permit2') return no('invalid_payload', payer); // only Permit2 is offered
    // the accepted requirements must be exactly what this server asked for
    if (acc.amount !== req.amount || !sameAddr(acc.asset, req.asset) || !sameAddr(acc.payTo, req.payTo)) return no('invalid_payment_requirements', payer);
    if (![a.permitted.amount, a.nonce, a.deadline, a.witness.validAfter].every(isUint)) return no('invalid_payload', payer);
    if (!sameAddr(a.permitted.token, req.asset)) return no('invalid_payment_requirements', payer);
    if (BigInt(a.permitted.amount) !== BigInt(req.amount)) return no('invalid_exact_evm_payload_authorization_value_mismatch', payer);
    if (!sameAddr(a.spender, X402.proxy)) return no('invalid_payload', payer);
    if (!sameAddr(a.witness.to, req.payTo)) return no('invalid_exact_evm_payload_recipient_mismatch', payer);
    const now = BigInt(await this.time());
    if (BigInt(a.witness.validAfter) > now) return no('invalid_exact_evm_payload_authorization_valid_after', payer);
    if (BigInt(a.deadline) <= now + 6n) return no('invalid_exact_evm_payload_authorization_valid_before', payer); // room to mine
    if (BigInt(a.deadline) > now + BigInt(req.maxTimeoutSeconds) + 60n) return no('invalid_exact_evm_payload_authorization_valid_before', payer);
    let sigOk = false;
    try {
      sigOk = await this.chain.verifySignature(p);
    } catch {
      sigOk = false;
    }
    if (!sigOk) return no('invalid_exact_evm_payload_signature', payer);
    const nonce = BigInt(a.nonce);
    if (this.store.get('x402_nonces', `${a.from.toLowerCase()}:${nonce}`) || (await this.chain.nonceUsed(a.from, nonce))) return no('invalid_payload', payer);
    if ((await this.chain.balanceOf(req.asset, a.from)) < BigInt(req.amount)) return no('insufficient_funds', payer);
    if ((await this.chain.allowance(req.asset, a.from, X402.permit2)) < BigInt(req.amount)) return no('PERMIT2_ALLOWANCE_REQUIRED', payer, 412);
    return { isValid: true, payer: a.from };
  }

  async settle(p: PaymentPayload): Promise<SettlementResponse> {
    const a = p.payload.permit2Authorization;
    const key = `${a.from.toLowerCase()}:${BigInt(a.nonce)}`;
    // claim the nonce locally first so two concurrent requests cannot both settle it
    if (this.store.get('x402_nonces', key)) return { success: false, errorReason: 'invalid_payload', transaction: '', network: X402.network, payer: a.from };
    this.store.put('x402_nonces', { id: key, at: this.clock.now() });
    try {
      const hash = await this.chain.settle(p);
      this.store.put('x402_payments', { id: hash, payer: a.from.toLowerCase(), amount: a.permitted.amount, to: a.witness.to, at: this.clock.now() });
      return { success: true, transaction: hash, network: X402.network, payer: a.from };
    } catch (e) {
      const err = e as Error & { hash?: string; pending?: boolean };
      if (err.pending && err.hash) return { success: false, errorReason: 'settlement_pending', transaction: err.hash, network: X402.network, payer: a.from };
      if (!err.hash) this.store.delete('x402_nonces', key); // nothing broadcast: the payer may retry with the same signature
      return { success: false, errorReason: 'invalid_transaction_state', transaction: err.hash ?? '', network: X402.network, payer: a.from };
    }
  }
}
