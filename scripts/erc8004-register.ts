// Registers Attesta as an agent in the ERC-8004 Identity Registry on Robinhood Chain (4663):
// register(agentURI) on 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432, the agent card being
// https://www.attestagpu.xyz/.well-known/agent-card.json (it names the MCP server, the x402 discovery URL and the site).
//
//   node scripts/erc8004-register.ts                 dry run: checks the card and the registry, prints the call, sends nothing
//   node scripts/erc8004-register.ts --send          sends register(agentURI), prints the agentId and the tx hash
//   options: --uri <https://…>   --rpc <url>   --force (register even if this wallet already owns an agent)
//
// The key comes from ERC8004_PRIVATE_KEY only, for --send. It is never printed, logged or written anywhere; only the
// wallet address is shown. The wallet needs a little ETH on Robinhood Chain for gas; the call sends no value.
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, decodeEventLog, http, isAddressEqual, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const IDENTITY_REGISTRY = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' as const;
export const CHAIN_ID = 4663;
export const DEFAULT_URI = 'https://www.attestagpu.xyz/.well-known/agent-card.json';
const DEFAULT_RPC = 'https://rpc.mainnet.chain.robinhood.com';
export const ABI = parseAbi([
  'function register(string agentURI) returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function getVersion() view returns (string)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
]);

/** What the card must say before it is put on chain. Returns the problems; empty means fine. */
export function cardProblems(card: any, uri: string): string[] {
  const p: string[] = [];
  if (!card || typeof card !== 'object') return ['the agent card is not a JSON object'];
  if (card.type !== 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1') p.push('type must be https://eips.ethereum.org/EIPS/eip-8004#registration-v1');
  if (card.name !== 'Attesta') p.push('name must be Attesta');
  if (typeof card.description !== 'string' || card.description.length < 40) p.push('description is missing or too short');
  const svc = Array.isArray(card.services) ? card.services : [];
  const by = (n: string) => svc.find((s: any) => s?.name === n);
  if (by('MCP')?.endpoint !== 'https://api.attestagpu.xyz/mcp') p.push('services must list MCP at https://api.attestagpu.xyz/mcp');
  if (!/^https:\/\/(www\.)?attestagpu\.xyz\/?$/.test(by('web')?.endpoint ?? '')) p.push('services must list web at https://www.attestagpu.xyz');
  if (by('x402')?.endpoint !== 'https://api.attestagpu.xyz/x402/discovery/resources') p.push('services must list x402 at https://api.attestagpu.xyz/x402/discovery/resources');
  if (typeof card.x402Support !== 'boolean') p.push('x402Support must be true or false');
  if (card.active !== true) p.push('active must be true');
  if (!uri.startsWith('https://')) p.push('the agent URI must be https');
  return p;
}

export async function main(argv: string[], env: Record<string, string | undefined> = process.env, out: (s: string) => void = console.log): Promise<number> {
  const opt = (k: string) => {
    const i = argv.indexOf(`--${k}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const send = argv.includes('--send');
  const uri = opt('uri') ?? DEFAULT_URI;
  const rpc = opt('rpc') ?? env.ROBINHOOD_RPC_URL ?? DEFAULT_RPC;
  const pc = createPublicClient({ transport: http(rpc) });

  if ((await pc.getChainId()) !== CHAIN_ID) return out(`FAIL  ${rpc} is not Robinhood Chain (${CHAIN_ID})`), 1;
  const code = await pc.getCode({ address: IDENTITY_REGISTRY });
  if (!code || code === '0x') return out(`FAIL  no contract at ${IDENTITY_REGISTRY}`), 1;
  const version = await pc.readContract({ address: IDENTITY_REGISTRY, abi: ABI, functionName: 'getVersion' });
  out(`registry  ${IDENTITY_REGISTRY} on ${CHAIN_ID}, version ${version}`);

  let card: unknown;
  try {
    const r = await fetch(uri, { headers: { accept: 'application/json' } });
    if (!r.ok) return out(`FAIL  ${uri} answered ${r.status}`), 1;
    card = await r.json();
  } catch (e) {
    return out(`FAIL  could not read the agent card at ${uri}: ${(e as Error).message}`), 1;
  }
  const problems = cardProblems(card, uri);
  if (problems.length) return out(problems.map((x) => `FAIL  ${x}`).join('\n')), 1;
  out(`card      ${uri} (ok)`);

  if (!send) {
    out(`DRY RUN   would call register("${uri}") on ${IDENTITY_REGISTRY}, value 0. Add --send with ERC8004_PRIVATE_KEY set to register.`);
    return 0;
  }
  const key = env.ERC8004_PRIVATE_KEY?.trim();
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) return out('FAIL  set ERC8004_PRIVATE_KEY (0x + 64 hex) to send'), 1;
  const account = privateKeyToAccount(key as Hex);
  out(`wallet    ${account.address}`);
  const owned = await pc.readContract({ address: IDENTITY_REGISTRY, abi: ABI, functionName: 'balanceOf', args: [account.address] });
  if (owned > 0n && !argv.includes('--force')) return out(`FAIL  ${account.address} already owns ${owned} agent(s) on this registry; use --force to register another`), 1;
  if ((await pc.getBalance({ address: account.address })) === 0n) return out(`FAIL  ${account.address} has no ETH for gas on Robinhood Chain`), 1;

  const chain = { id: CHAIN_ID, name: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
  const wc = createWalletClient({ account, chain, transport: http(rpc) });
  const { request } = await pc.simulateContract({ account, address: IDENTITY_REGISTRY, abi: ABI, functionName: 'register', args: [uri] });
  const hash = await wc.writeContract(request);
  out(`sent      ${hash}`);
  const rc = await pc.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') return out(`FAIL  ${hash} reverted`), 1;
  for (const l of rc.logs) {
    if (!isAddressEqual(l.address, IDENTITY_REGISTRY)) continue;
    try {
      const ev = decodeEventLog({ abi: ABI, data: l.data, topics: l.topics });
      if (ev.eventName !== 'Registered') continue;
      const id = String(ev.args.agentId);
      out(`REGISTERED agentId ${id}, tx ${hash}`);
      out(`card      add to "registrations": {"agentId": ${id}, "agentRegistry": "eip155:${CHAIN_ID}:${IDENTITY_REGISTRY}"}`);
      return 0;
    } catch {
      // not a registry event this ABI knows
    }
  }
  return out(`FAIL  ${hash} mined but no Registered event was found`), 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
