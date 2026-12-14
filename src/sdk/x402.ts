// x402 v2 client side, "exact" scheme on EVM via Permit2: the payment types, the Permit2 typed data and
// the signed PAYMENT-SIGNATURE payload. No server config here, so the published SDK can ship it; the
// server (src/x402/protocol.ts) re-exports it. Spec: https://github.com/coinbase/x402 (v2).

export const X402_VERSION = 2;
/** canonical Permit2 */
export const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
/** canonical x402ExactPermit2Proxy */
export const X402_PROXY = '0x402085c248EeA27D92E8b30b2C58ed07f9E20001';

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

/** A random 248-bit Permit2 unordered nonce, as a decimal string. */
function randomNonce(): string {
  const b = crypto.getRandomValues(new Uint8Array(31));
  return BigInt('0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')).toString();
}

/** EIP-712 typed data that Permit2.permitWitnessTransferFrom checks (witness = proxy's Witness). */
export function permit2TypedData(a: Permit2Authorization, chainId: number) {
  // lowercase hex is always a valid address (no checksum to get wrong); the signed bytes are identical
  const addr = (s: string) => s.toLowerCase() as `0x${string}`;
  return {
    domain: { name: 'Permit2', chainId, verifyingContract: addr(PERMIT2) },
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
    spender: X402_PROXY,
    nonce: randomNonce(), // Permit2 unordered nonce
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
