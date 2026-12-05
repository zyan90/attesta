// Signer port: every production transaction (executor pause/resume, x402 settlement) is signed
// through a RemoteSigner. Callers never see key material; a signer exposes only its address.
//
// Config shape (EXECUTOR_SIGNER, EXECUTOR_SIGNER_PREV, X402_FACILITATOR_SIGNER):
//   turnkey:<organizationId>:<0xwalletAccount>   Turnkey (primary), src/settlement/vault.ts
//   aws-kms:<keyId | ARN | alias>:<0xaddress>    AWS KMS secp256k1 key (alternate)
//   env                                          the *_PRIVATE_KEY variable, signed in this process:
//                                                local/fake modes; in http modes only on testnet with
//                                                ALLOW_ENV_SIGNER=true
// ("@" is still accepted in place of the last ":".) The address is declared so uniqueness checks run
// before any vault call; every vault signature is checked to recover to exactly that address.
import { privateKeyToAccount } from 'viem/accounts';
import { parseTransaction, recoverTransactionAddress, type Hex } from 'viem';
import { sameAddr } from '../lib/util.ts';
import { KmsSigner, TurnkeySigner, checkAwsCredentials, checkTurnkeyCredentials, type AwsCredentials, type TurnkeyCredentials } from './vault.ts';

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

export { TurnkeySigner, KmsSigner } from './vault.ts';

/** Vault credentials (from config; never logged). */
export interface VaultCredentials {
  turnkey?: TurnkeyCredentials;
  aws?: AwsCredentials;
}

export type SignerSpec = { kind: 'env' } | { kind: 'turnkey' | 'aws-kms'; ref: string; address: string };

/** Parse a signer setting; null when empty. Throws on an unknown shape (never echoes key material). */
export function parseSignerSpec(name: string, raw: string): SignerSpec | null {
  const v = raw.trim();
  if (!v) return null;
  if (v === 'env') return { kind: 'env' };
  const m = /^(turnkey|aws-kms):(.+)[:@](0x[0-9a-fA-F]{40})$/.exec(v);
  if (m && m[2]!.trim()) return { kind: m[1] as 'turnkey' | 'aws-kms', ref: m[2]!, address: m[3]! };
  throw new Error(`${name} must be turnkey:<organizationId>:<0xwalletAccount>, aws-kms:<keyId>:<0xaddress> or env`);
}

export function isVaultSpec(s: SignerSpec | null): s is Extract<SignerSpec, { ref: string }> {
  return !!s && s.kind !== 'env';
}

/** Build the signer for a spec; `envKey` is used only for `env`, `vault` only for vault signers. */
export function signerFromSpec(spec: SignerSpec, envKey: string, keyName: string, vault: VaultCredentials = {}): RemoteSigner {
  if (spec.kind === 'env') {
    if (!KEY.test(envKey)) throw new Error(`signer env requires ${keyName} (0x + 64 hex characters)`);
    return new EnvHexSigner(envKey);
  }
  if (!ADDR.test(spec.address)) throw new Error('vault signer address must be a 0x address');
  if (spec.kind === 'turnkey') {
    const bad = checkTurnkeyCredentials(vault.turnkey ?? {});
    if (bad) throw new Error(`turnkey signer: ${bad}`);
    return new TurnkeySigner(spec.ref, spec.address, vault.turnkey!);
  }
  const bad = checkAwsCredentials(vault.aws ?? {});
  if (bad) throw new Error(`aws-kms signer: ${bad}`);
  return new KmsSigner(spec.ref, spec.address, vault.aws!);
}

/**
 * Preflight: can this signer sign for its address? It signs a 0-value self-transfer (no data) at the
 * given chain id and nonce with normal gas, and the signature must recover to the signer's address.
 * The signed transaction is only inspected: this function cannot broadcast it.
 */
export async function signerCanSign(signer: RemoteSigner, chain: { chainId: number; nonce: number; fees: TxFees }): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const raw = (await signer.signTransaction({ to: signer.address, data: '0x', value: 0n, nonce: chain.nonce, gas: 21_000n, fees: chain.fees, chainId: chain.chainId })) as Hex;
    const tx = parseTransaction(raw);
    if (tx.chainId !== chain.chainId) return { ok: false, error: `signed for chain ${tx.chainId}, expected ${chain.chainId}` };
    const from = await recoverTransactionAddress({ serializedTransaction: raw as Parameters<typeof recoverTransactionAddress>[0]['serializedTransaction'] });
    if (!sameAddr(from, signer.address)) return { ok: false, error: `signature recovers to ${from}, not ${signer.address}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error)?.message || String(e) || 'signer failed without an error text' };
  }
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
