// x402 v2 (https://github.com/coinbase/x402, specs/x402-specification-v2.md, transports-v2/http.md,
// schemes/exact/scheme_exact_evm.md), "exact" scheme on EVM via the Permit2 asset-transfer method.
//
// Why Permit2: USDG on Robinhood Chain (0x5fc5...d168, impl 0x6818...6f8f) has no EIP-3009
// transferWithAuthorization and no EIP-2612 permit (checked on chain 2026-11-30). The canonical
// Permit2 (0x0000...8BA3) and the canonical x402ExactPermit2Proxy (0x4020...0001) ARE deployed on
// chain 4663; the proxy's WITNESS_TYPE_STRING was read on chain and matches the post-audit spec.
import { randomBytes } from 'node:crypto';
import { LOCKED, NETWORK } from '../config.ts';

export const X402_VERSION = 2;
export const X402 = {
  network: `eip155:${LOCKED.chainId}`,
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  proxy: '0x402085c248EeA27D92E8b30b2C58ed07f9E20001',
  asset: LOCKED.usdg,
  // USDG EIP-712 domain, reproduced from its on-chain DOMAIN_SEPARATOR (testnet: the test token's)
  assetName: NETWORK.testnet ? 'Test Global Dollar' : 'Global Dollar',
  assetVersion: '1',
} as const;

/** HTTP transport header names (transports-v2/http.md). */
export const H = { required: 'payment-required', signature: 'payment-signature', response: 'payment-response' } as const;

export interface PaymentRequirements {
  scheme: 'exact';
  network: string;
  amount: string; // atomic units
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}
export interface ResourceInfo {
  url: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
}
export interface PaymentRequired {
  x402Version: 2;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirements[];
  extensions?: Record<string, { info: unknown; schema?: unknown }>;
}
export interface Permit2Authorization {
  permitted: { token: string; amount: string };
  from: string;
  spender: string;
  nonce: string;
  deadline: string;
  witness: { to: string; validAfter: string };
}
export interface PaymentPayload {
  x402Version: 2;
  resource?: ResourceInfo;
  accepted: PaymentRequirements;
  payload: { signature: string; permit2Authorization: Permit2Authorization };
  extensions?: Record<string, unknown>;
}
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

/** EIP-712 typed data that Permit2.permitWitnessTransferFrom checks (witness = proxy's Witness). */
export function permit2TypedData(a: Permit2Authorization, chainId: number = LOCKED.chainId) {
  // lowercase hex is always a valid address (no checksum to get wrong); the signed bytes are identical
  const addr = (s: string) => s.toLowerCase() as `0x${string}`;
  return {
    domain: { name: 'Permit2', chainId, verifyingContract: addr(X402.permit2) },
    types: {
      PermitWitnessTransferFrom: [
        { name: 'permitted', type: 'TokenPermissions' },
        { name: 'spender', type: 'address' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
        { name: 'witness', type: 'Witness' },
      ],
      TokenPermissions: [
        { name: 'token', type: 'address' },
        { name: 'amount', type: 'uint256' },
      ],
      Witness: [
        { name: 'to', type: 'address' },
        { name: 'validAfter', type: 'uint256' },
      ],
    },
    primaryType: 'PermitWitnessTransferFrom' as const,
    message: {
      permitted: { token: addr(a.permitted.token), amount: BigInt(a.permitted.amount) },
      spender: addr(a.spender),
      nonce: BigInt(a.nonce),
      deadline: BigInt(a.deadline),
      witness: { to: addr(a.witness.to), validAfter: BigInt(a.witness.validAfter) },
    },
  };
}

/**
 * The server's clock from a 402 response's `Date` header (Attesta sets it to chain time). Clients
 * sign relative to it so a wrong local clock cannot produce a payment the chain rejects.
 */
export function serverNowS(dateHeader: string | null | undefined): number {
  const t = dateHeader ? Date.parse(dateHeader) : NaN;
  return Number.isFinite(t) ? Math.floor(t / 1000) : Math.floor(Date.now() / 1000);
}

/** Client side: build and sign the PAYMENT-SIGNATURE payload for one PaymentRequirements entry. */
export async function createPaymentPayload(
  signer: { address: string; signTypedData: (td: ReturnType<typeof permit2TypedData>) => Promise<string> },
  required: PaymentRequired,
  accepted: PaymentRequirements,
  nowS = Math.floor(Date.now() / 1000),
): Promise<PaymentPayload> {
  const auth: Permit2Authorization = {
    permitted: { token: accepted.asset, amount: accepted.amount },
    from: signer.address,
    spender: X402.proxy,
    nonce: BigInt('0x' + randomBytes(31).toString('hex')).toString(), // Permit2 unordered nonce
    deadline: String(nowS + accepted.maxTimeoutSeconds),
    // a little slack below "now" so a few seconds of clock difference with the chain do not matter
    witness: { to: accepted.payTo, validAfter: String(nowS - 60) },
  };
  // the chain comes from the server's requirements (eip155:<id>), never from this build's config
  const chainId = Number(/^eip155:(\d+)$/.exec(accepted.network)?.[1]);
  if (!Number.isInteger(chainId) || chainId <= 0) throw new Error(`unsupported x402 network ${accepted.network}`);
  const signature = await signer.signTypedData(permit2TypedData(auth, chainId));
  return { x402Version: X402_VERSION, resource: required.resource, accepted: { ...accepted, extra: { ...accepted.extra, assetTransferMethod: 'permit2' } }, payload: { signature, permit2Authorization: auth } };
}
