// The real VerifierPort: @attesta/market (vendored from zyan90/attesta-verifier) signing through the same
// signer port as the executor (Turnkey, AWS KMS, or env on testnet). The signer is restricted to the
// verifier registry, so this key can only call the registry: register and close jobs, relay the parties'
// signed commits and node records, and reveal reports. It holds only gas money.
import { createPublicClient, createWalletClient, defineChain, http, type Hex, type TransactionSerializable } from 'viem';
import { toAccount } from 'viem/accounts';
import { createMarket } from '@attesta/market';
import { addressesFor, attestaRegistryAbi, commitBySig, revealReport, sendTx, type Addresses } from '@attesta/contracts';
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
  // no block-number cache: a log read right after a transaction must see that transaction's block
  const publicClient = createPublicClient({ chain, transport, cacheTime: 0 });
  const market = createMarket({ marketId: o.marketId, signer: { wallet, publicClient } as never, addresses, ...(o.fromBlock !== undefined ? { fromBlock: o.fromBlock } : {}) });
  const s = { wallet, publicClient } as never;
  const from = o.fromBlock ?? 0n;
  return {
    info: async () => ({ chainId: o.chainId, registry: addresses.registry, marketId: o.marketId }),
    commitBySig: async (k, party, digest, sig) => {
      await commitBySig(s, addresses.registry, k, party, digest, sig);
    },
    reveal: async (k, party, report, other) => {
      if (other) await sendTx(s, { address: addresses.registry, abi: attestaRegistryAbi, functionName: 'reveal', args: [k, party, report, other, true] });
      else await revealReport(s, addresses.registry, k, party, report, from); // reads the other side's reveal from the logs, if any
    },
    nodeNonce: async (agent) => Number(await publicClient.readContract({ address: addresses.registry, abi: attestaRegistryAbi, functionName: 'nodeNonce', args: [agent] })),
    registerNodeBySig: async (record, sig) => Number((await sendTx<number>(s, { address: addresses.registry, abi: attestaRegistryAbi, functionName: 'registerNodeBySig', args: [record, sig] })).result),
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
