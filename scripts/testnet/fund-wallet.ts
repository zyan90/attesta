// Give a testnet buyer wallet tUSDG and its one-time Permit2 approval (so it can pay x402 calls).
//   WALLET_KEY=0x... USDG_ADDRESS=0x... [AMOUNT_USDG=100] node scripts/testnet/fund-wallet.ts
// The wallet needs a little testnet ETH for gas: https://faucet.testnet.chain.robinhood.com
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = process.env.ROBINHOOD_RPC_URL || 'https://rpc.testnet.chain.robinhood.com';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const chain = defineChain({ id: 46630, name: 'Robinhood Chain Testnet', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const abi = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)']);

const key = process.env.WALLET_KEY as Hex | undefined;
const token = process.env.USDG_ADDRESS as Hex | undefined;
if (!key || !token) throw new Error('set WALLET_KEY and USDG_ADDRESS');
const amount = BigInt(Math.round(Number(process.env.AMOUNT_USDG ?? '100') * 1e6));
const reader = createPublicClient({ chain, transport: http(RPC) });
if ((await reader.getChainId()) !== 46630) throw new Error('testnet only (46630)');
const account = privateKeyToAccount(key);
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
for (const [fn, args] of [['mint', [account.address, amount]], ['approve', [PERMIT2, 2n ** 256n - 1n]]] as const) {
  const hash = await wallet.writeContract({ address: token, abi, functionName: fn, args: args as any, account, chain });
  const r = await reader.waitForTransactionReceipt({ hash });
  console.log(`${fn}: ${r.status} (${hash})`);
}
console.log(`balance ${(await reader.readContract({ address: token, abi, functionName: 'balanceOf', args: [account.address] })) } atomic tUSDG; Permit2 approved.`);
