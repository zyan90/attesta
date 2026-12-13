// The real VerifierPort: @attesta/market (vendored from zyan90/attesta-verifier) signing through the same
// signer port as the executor (Turnkey, AWS KMS, or env on testnet). The signer is restricted to the
// verifier registry and never carries ETH, so this key can do nothing but register and close jobs.
import { createPublicClient, createWalletClient, defineChain, http, type Hex, type TransactionSerializable } from 'viem';
import { toAccount } from 'viem/accounts';
import { createMarket } from '@attesta/market';
import { addressesFor, type Addresses } from '@attesta/contracts';
import { restrictSigner, type RemoteSigner } from '../settlement/signerPort.ts';
import type { VerifierPort } from './link.ts';

/** `addresses` overrides the shipped deployment record (local test chains only). */
export function verifierPort(o: { signer: RemoteSigner; marketId: number; chainId: number; rpcUrl: string; addresses?: Pick<Addresses, 'registry' | 'fees' | 'validators' | 'token'>; fromBlock?: bigint }): VerifierPort {
  const addresses = o.addresses ?? addressesFor(o.chainId); // the deployment record shipped with @attesta/contracts
  const signer = restrictSigner(o.signer, { to: [addresses.registry], label: 'verifier link' });
  const chain = defineChain({ id: o.chainId, name: `chain ${o.chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [o.rpcUrl] } } });
  const account = toAccount({
    address: signer.address as Hex,
    async signTransaction(tx: TransactionSerializable) {
      if (tx.type !== 'eip1559' && tx.type !== undefined) throw new Error(`verifier link signs EIP-1559 transactions only, got ${tx.type}`);
      const t = tx as Extract<TransactionSerializable, { maxFeePerGas?: bigint }>;
      return (await signer.signTransaction({
        to: t.to!,
        data: t.data ?? '0x',
        value: t.value ?? 0n,
        nonce: t.nonce!,
        gas: t.gas!,
        fees: { maxFeePerGas: t.maxFeePerGas!, maxPriorityFeePerGas: t.maxPriorityFeePerGas! },
        chainId: t.chainId ?? o.chainId,
      })) as Hex;
    },
    async signMessage() {
      throw new Error('verifier link: message signing is not used');
    },
    async signTypedData() {
      throw new Error('verifier link: typed-data signing is not used');
    },
  });
  const transport = http(o.rpcUrl);
  const wallet = createWalletClient({ account, chain, transport });
  const publicClient = createPublicClient({ chain, transport });
  const market = createMarket({ marketId: o.marketId, signer: { wallet, publicClient } as never, addresses, ...(o.fromBlock !== undefined ? { fromBlock: o.fromBlock } : {}) });
  return {
    registerJob: (j) => market.registerJob(j, { requireSubsidy: true }),
    closeJob: (k) => market.closeJob(k),
    async verdictOf(k) {
      const read = async () => {
        try {
          const v = await market.verdictOf(k);
          return v ? { state: Number(v.state), flags: Number(v.flags) } : null;
        } catch (e) {
          if (/NotFinalized/.test(String((e as Error)?.message))) return null; // not judged yet
          throw e;
        }
      };
      const v = await read();
      if (v) return v;
      // anyone may judge a job once its reveal window is over: try, and read again (a revert means not due yet)
      try {
        await market.finalize(k);
      } catch {
        return null;
      }
      return read();
    },
  };
}
