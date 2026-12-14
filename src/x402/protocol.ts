// x402 v2 (https://github.com/coinbase/x402, specs/x402-specification-v2.md, transports-v2/http.md,
// schemes/exact/scheme_exact_evm.md), "exact" scheme on EVM via the Permit2 asset-transfer method.
//
// Why Permit2: USDG on Robinhood Chain (0x5fc5...d168, impl 0x6818...6f8f) has no EIP-3009
// transferWithAuthorization and no EIP-2612 permit (checked on chain 2026-11-30). The canonical
// Permit2 (0x0000...8BA3) and the canonical x402ExactPermit2Proxy (0x4020...0001) ARE deployed on
// chain 4663; the proxy's WITNESS_TYPE_STRING was read on chain and matches the post-audit spec.
import { LOCKED, NETWORK } from '../config.ts';
import { PERMIT2, X402_PROXY, permit2TypedData as permit2TypedDataFor, type Permit2Authorization } from '../sdk/x402.ts';

// the client side (types, typed data, payload signing) lives in src/sdk/x402.ts so the SDK can ship it
export { X402_VERSION, createPaymentPayload, serverNowS } from '../sdk/x402.ts';
export type { PaymentRequirements, ResourceInfo, PaymentRequired, Permit2Authorization, PaymentPayload } from '../sdk/x402.ts';

export const X402 = {
  network: `eip155:${LOCKED.chainId}`,
  permit2: PERMIT2,
  proxy: X402_PROXY,
  asset: LOCKED.usdg,
  // USDG EIP-712 domain, reproduced from its on-chain DOMAIN_SEPARATOR (testnet: the test token's)
  assetName: NETWORK.testnet ? 'Test Global Dollar' : 'Global Dollar',
  assetVersion: '1',
} as const;

/** HTTP transport header names (transports-v2/http.md). */
export const H = { required: 'payment-required', signature: 'payment-signature', response: 'payment-response' } as const;

export interface SettlementResponse {
  success: boolean;
  errorReason?: string;
  transaction: string;
  network: string;
  payer?: string;
}

export const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
export function unb64<T>(s: string): T {
  return JSON.parse(Buffer.from(s, 'base64').toString('utf8')) as T;
}

/** EIP-712 typed data that Permit2.permitWitnessTransferFrom checks; the chain defaults to this deployment's. */
export const permit2TypedData = (a: Permit2Authorization, chainId: number = LOCKED.chainId) => permit2TypedDataFor(a, chainId);
