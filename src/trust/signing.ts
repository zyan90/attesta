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

export function signerFromKey(pk?: string): Signer {
  const account = privateKeyToAccount((pk || generatePrivateKey()) as Hex);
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
