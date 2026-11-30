// Wallet-style signatures (EIP-191 personal_sign) over a canonical hash. Used for meters,
// attestation reports, panel votes and sign-in. Anyone can re-verify them from a receipt.
import { verifyMessage, type Hex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { hashOf } from '../lib/util.ts';

export const digestMessage = (domain: string, body: unknown) => `attesta:${domain}:${hashOf(body)}`;

export async function verifySigned(domain: string, body: unknown, signature: string, signer: string): Promise<boolean> {
  try {
    return await verifyMessage({ address: signer as Hex, message: digestMessage(domain, body), signature: signature as Hex });
  } catch {
    return false;
  }
}

export interface Signer {
  address: string;
  sign(domain: string, body: unknown): Promise<string>;
  signText(text: string): Promise<string>;
  /** EIP-712 typed data (used for x402 Permit2 payments). */
  signTypedData(td: any): Promise<string>;
}

export const isPrivateKey = (k: unknown): k is string => typeof k === 'string' && /^0x[0-9a-fA-F]{64}$/.test(k);

/**
 * A signer for a configured key. Without a key it throws, unless the caller explicitly allows a
 * throwaway key (fake modes and tests): production identities must survive restarts.
 * Error messages never contain key material.
 */
export function signerFromKey(pk?: string, opts: { allowEphemeral?: boolean } = {}): Signer {
  if (!pk) {
    if (!opts.allowEphemeral) throw new Error('missing private key (a generated key is only allowed in fake modes and tests)');
    pk = generatePrivateKey();
  }
  if (!isPrivateKey(pk)) throw new Error('invalid private key: expected 0x followed by 64 hex characters');
  const account = privateKeyToAccount(pk as Hex);
  return {
    address: account.address,
    sign: (domain, body) => account.signMessage({ message: digestMessage(domain, body) }),
    signText: (text) => account.signMessage({ message: text }),
    signTypedData: (td) => account.signTypedData(td),
  };
}

export async function verifyText(text: string, signature: string, signer: string): Promise<boolean> {
  try {
    return await verifyMessage({ address: signer as Hex, message: text, signature: signature as Hex });
  } catch {
    return false;
  }
}
