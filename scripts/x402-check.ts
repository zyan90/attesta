// Read-only check of the live x402 path on Robinhood Chain (sends nothing):
// USDG balance / Permit2 allowance / Permit2 nonce bitmap reads, and an eth_call of
// x402ExactPermit2Proxy.settle with a throwaway signature, which must revert inside Permit2
// (proving the ABI and contracts line up) rather than fail to decode.     npm run x402:check
import { createPublicClient, http, parseAbi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { loadConfig } from '../src/config.ts';
import { X402, createPaymentPayload, type PaymentRequired } from '../src/x402/protocol.ts';
import { HttpChain } from '../src/x402/facilitator.ts';
import { EnvHexSigner } from '../src/settlement/signerPort.ts';

const cfg = loadConfig();
const payer = privateKeyToAccount(generatePrivateKey());
const chain = new HttpChain(cfg.rpcUrl, new EnvHexSigner(generatePrivateKey())); // throwaway gas key: never funded, never used to send
console.log('payer (throwaway)', payer.address);
console.log('USDG balance', await chain.balanceOf(X402.asset, payer.address));
console.log('Permit2 allowance', await chain.allowance(X402.asset, payer.address, X402.permit2));
const required: PaymentRequired = { x402Version: 2, resource: { url: 'https://example.invalid/x' }, accepts: [{ scheme: 'exact', network: X402.network, amount: '1000', asset: X402.asset, payTo: '0x000000000000000000000000000000000000dead', maxTimeoutSeconds: 60, extra: { assetTransferMethod: 'permit2' } }] };
const chainNow = (await chain.chainNow())!;
const skew = Math.floor(Date.now() / 1000) - chainNow;
console.log(`chain time ${new Date(chainNow * 1000).toISOString()}, local clock ${skew >= 0 ? '+' : ''}${skew}s vs chain${Math.abs(skew) > 60 ? '  <-- this machine\'s clock is off; Attesta signs against chain time' : ''}`);
const p = await createPaymentPayload({ address: payer.address, signTypedData: (td) => payer.signTypedData(td as any) }, required, required.accepts[0]!, chainNow);
console.log('nonce used?', await chain.nonceUsed(payer.address, BigInt(p.payload.permit2Authorization.nonce)));
console.log('signature verifies (EIP-712, Permit2 domain on 4663)?', await chain.verifySignature(p));
const reader = createPublicClient({ transport: http(cfg.rpcUrl) });
const proxyAbi = parseAbi([
  'struct TokenPermissions { address token; uint256 amount; }',
  'struct PermitTransferFrom { TokenPermissions permitted; uint256 nonce; uint256 deadline; }',
  'struct Witness { address to; uint256 validAfter; }',
  'function settle(PermitTransferFrom permit, address owner, Witness witness, bytes signature)',
]);
const a = p.payload.permit2Authorization;
try {
  await reader.simulateContract({
    address: X402.proxy as Hex,
    abi: proxyAbi,
    functionName: 'settle',
    args: [{ permitted: { token: a.permitted.token.toLowerCase() as Hex, amount: BigInt(a.permitted.amount) }, nonce: BigInt(a.nonce), deadline: BigInt(a.deadline) }, a.from.toLowerCase() as Hex, { to: a.witness.to.toLowerCase() as Hex, validAfter: BigInt(a.witness.validAfter) }, p.payload.signature as Hex],
    account: payer.address,
  });
  console.log('settle simulation: unexpectedly succeeded');
} catch (e) {
  const msg = (e as Error).message.split('\n').filter(Boolean).slice(0, 4).join(' | ');
  if (/0xa65539fa|PaymentTooEarly/.test(msg)) console.log('settle simulation: FAILED the time check (PaymentTooEarly) — clock problem:', msg);
  else console.log('settle simulation reached the token transfer and reverted there, as expected for an unfunded payer:', msg);
}
