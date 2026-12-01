// Signer port: every production transaction (executor pause/resume, x402 settlement) is signed
// through a RemoteSigner, so a key vault (Turnkey, AWS KMS) can replace the in-process key later
// without touching the callers. Callers never see key material; a signer exposes only its address.
//
// Config shape (EXECUTOR_SIGNER, EXECUTOR_SIGNER_PREV, X402_FACILITATOR_SIGNER):
//   env                          interim: the matching *_PRIVATE_KEY variable, signed in this process
//   turnkey:<organizationId>@<0xaddress>   not implemented yet (stub)
//   aws-kms:<keyId or ARN>@<0xaddress>     not implemented yet (stub)
// The address is declared for vault signers so uniqueness checks can run before any vault call;
// a real implementation must confirm the vault key derives to exactly that address.
import { privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { sameAddr } from '../lib/util.ts';

export interface TxFees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export interface TxRequest {
  to: string;
  data: string;
  value: bigint;
  nonce: number;
  gas: bigint;
  fees: TxFees;
  chainId: number;
}

export interface RemoteSigner {
  readonly kind: 'env' | 'turnkey' | 'aws-kms' | 'mock';
  readonly address: string;
  /** Returns the signed raw EIP-1559 transaction (0x...). */
  signTransaction(tx: TxRequest): Promise<string>;
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const KEY = /^0x[0-9a-fA-F]{64}$/;

/** In-process key (current behaviour). Fake modes and tests; in http only as the declared interim. */
export class EnvHexSigner implements RemoteSigner {
  readonly kind = 'env' as const;
  readonly address: string;
  #sign: (tx: TxRequest) => Promise<string>;
  constructor(privateKey: string) {
    if (!KEY.test(privateKey)) throw new Error('invalid private key: expected 0x followed by 64 hex characters');
    const account = privateKeyToAccount(privateKey as Hex);
    this.address = account.address;
    this.#sign = (tx) =>
      account.signTransaction({ chainId: tx.chainId, type: 'eip1559', to: tx.to as Hex, data: tx.data as Hex, value: tx.value, nonce: tx.nonce, gas: tx.gas, maxFeePerGas: tx.fees.maxFeePerGas, maxPriorityFeePerGas: tx.fees.maxPriorityFeePerGas });
  }
  signTransaction(tx: TxRequest) {
    return this.#sign(tx);
  }
  // never let the key reach logs or JSON, whatever gets printed
  toJSON() {
    return { kind: this.kind, address: this.address };
  }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `EnvHexSigner(${this.address})`;
  }
}

abstract class VaultStub implements RemoteSigner {
  abstract readonly kind: 'turnkey' | 'aws-kms';
  readonly address: string;
  readonly ref: string;
  constructor(ref: string, address: string) {
    this.ref = ref;
    this.address = address;
  }
  async signTransaction(_tx: TxRequest): Promise<string> {
    throw new Error(`${this.kind} signer is not implemented yet (use the env signer as the interim)`);
  }
}

export class TurnkeySigner extends VaultStub {
  readonly kind = 'turnkey' as const;
}

export class KmsSigner extends VaultStub {
  readonly kind = 'aws-kms' as const;
}

export type SignerSpec = { kind: 'env' } | { kind: 'turnkey' | 'aws-kms'; ref: string; address: string };

/** Parse a signer setting; null when empty. Throws on an unknown shape (never echoes key material). */
export function parseSignerSpec(name: string, raw: string): SignerSpec | null {
  const v = raw.trim();
  if (!v) return null;
  if (v === 'env') return { kind: 'env' };
  const m = /^(turnkey|aws-kms):(.+)@(0x[0-9a-fA-F]{40})$/.exec(v);
  if (m && m[2]!.trim()) return { kind: m[1] as 'turnkey' | 'aws-kms', ref: m[2]!, address: m[3]! };
  throw new Error(`${name} must be env, turnkey:<organizationId>@<0xaddress> or aws-kms:<keyId>@<0xaddress>`);
}

export function isVaultSpec(s: SignerSpec | null): s is Extract<SignerSpec, { ref: string }> {
  return !!s && s.kind !== 'env';
}

/** Build the signer for a spec; `envKey` is used only for `env`. */
export function signerFromSpec(spec: SignerSpec, envKey: string, keyName: string): RemoteSigner {
  if (spec.kind === 'env') {
    if (!KEY.test(envKey)) throw new Error(`signer env requires ${keyName} (0x + 64 hex characters)`);
    return new EnvHexSigner(envKey);
  }
  if (!ADDR.test(spec.address)) throw new Error('vault signer address must be a 0x address');
  return spec.kind === 'turnkey' ? new TurnkeySigner(spec.ref, spec.address) : new KmsSigner(spec.ref, spec.address);
}

/**
 * Policy in front of any signer: only these targets, never ETH. Checked BEFORE the signer is called,
 * so a vault never sees a request Attesta would refuse. `allowSelfEmpty` permits an empty 0-value
 * self-transfer (nonce gap filler), which can move nothing.
 */
export function restrictSigner(inner: RemoteSigner, policy: { to: string[]; allowSelfEmpty?: boolean; label: string }): RemoteSigner {
  return {
    kind: inner.kind,
    address: inner.address,
    async signTransaction(tx: TxRequest) {
      if (tx.value !== 0n) throw new Error(`${policy.label}: refusing to sign a transaction that carries ETH`);
      const self = policy.allowSelfEmpty && sameAddr(tx.to, inner.address) && (tx.data === '0x' || tx.data === '');
      if (!self && !policy.to.some((a) => sameAddr(a, tx.to))) throw new Error(`${policy.label}: refusing to sign: target is not an allowed contract`);
      return inner.signTransaction(tx);
    },
  };
}
