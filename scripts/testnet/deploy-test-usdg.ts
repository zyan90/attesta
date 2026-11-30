// Deploy the testnet-only TestUSDG token to Robinhood Chain testnet (46630).
//   TESTNET_DEPLOYER_KEY=0x... node scripts/testnet/deploy-test-usdg.ts           (deploys)
//   node scripts/testnet/deploy-test-usdg.ts --dry-run                              (compile + gas estimate only)
// Then set CHAIN_NETWORK=robinhood-testnet and USDG_ADDRESS=<printed address>.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = process.env.ROBINHOOD_RPC_URL || 'https://rpc.testnet.chain.robinhood.com';
const chain = defineChain({ id: 46630, name: 'Robinhood Chain Testnet', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });

export function compileTestUsdg(): { abi: any[]; bytecode: Hex } {
  const solc = createRequire(import.meta.url)('solc');
  const source = readFileSync(new URL('./TestUSDG.sol', import.meta.url), 'utf8');
  const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { 'TestUSDG.sol': { content: source } }, settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } } })));
  const errors = (out.errors ?? []).filter((e: any) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e: any) => e.formattedMessage).join('\n'));
  const c = out.contracts['TestUSDG.sol'].TestUSDG;
  return { abi: c.abi, bytecode: ('0x' + c.evm.bytecode.object) as Hex };
}

if (import.meta.url === `file:///${process.argv[1]!.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('deploy-test-usdg.ts')) {
  const reader = createPublicClient({ chain, transport: http(RPC) });
  const id = await reader.getChainId();
  if (id !== 46630) throw new Error(`RPC serves chain ${id}; this script only deploys to Robinhood testnet (46630)`);
  const { abi, bytecode } = compileTestUsdg();
  console.log(`compiled TestUSDG (${(bytecode.length - 2) / 2} bytes)`);
  if (process.argv.includes('--dry-run')) {
    const gas = await reader.estimateGas({ data: bytecode, account: '0x0000000000000000000000000000000000000001' });
    console.log(`dry run OK on chain ${id}: deployment would use ~${gas} gas. Nothing sent.`);
    process.exit(0);
  }
  const key = process.env.TESTNET_DEPLOYER_KEY;
  if (!key) throw new Error('set TESTNET_DEPLOYER_KEY (a testnet-only key funded from https://faucet.testnet.chain.robinhood.com)');
  const account = privateKeyToAccount(key as Hex);
  const wallet = createWalletClient({ account, chain, transport: http(RPC) });
  const hash = await wallet.deployContract({ abi, bytecode, account, chain });
  const r = await reader.waitForTransactionReceipt({ hash });
  if (r.status !== 'success' || !r.contractAddress) throw new Error(`deployment failed: ${hash}`);
  console.log(`TestUSDG deployed at ${r.contractAddress} (tx ${hash})`);
  console.log(`\nCHAIN_NETWORK=robinhood-testnet\nUSDG_ADDRESS=${r.contractAddress}`);
}
