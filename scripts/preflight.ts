// Go-live preflight: run with the exact env you will deploy with. Read-only; sends nothing.
//   npm run preflight            (exit code 1 if anything blocks a live start)
process.env.TZ = 'UTC';
import { createHash } from 'node:crypto';
import { createPublicClient, formatEther, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { LOCKED, NETWORK, loadConfig } from '../src/config.ts';
import { HttpBull } from '../src/settlement/bull.ts';
import { HttpAkash } from '../src/adapters/akash/client.ts';
import { isAddress, sameAddr } from '../src/lib/util.ts';
import { X402 } from '../src/x402/protocol.ts';

type Level = 'PASS' | 'WARN' | 'FAIL' | 'SKIP';
const rows: [Level, string, string][] = [];
const add = (l: Level, what: string, detail = '') => rows.push([l, what, detail]);
const placeholder = (a: string) => /^0x0{30,}/i.test(a);
const MIN_GAS_ETH = 0.002;

let cfg: ReturnType<typeof loadConfig>;
try {
  cfg = loadConfig();
} catch (e) {
  console.error(`config error: ${(e as Error).message}`);
  process.exit(1);
}
const live = { bull: cfg.bullMode === 'http', x402: cfg.x402.mode === 'http', akash: cfg.akash.mode === 'http' };
console.log(`Attesta preflight — network ${NETWORK.name} (chain ${LOCKED.chainId}), bull=${cfg.bullMode}, x402=${cfg.x402.mode}, akash=${cfg.akash.mode}, now ${new Date().toISOString()}\n`);
if (!live.bull && !live.x402 && !live.akash) add('WARN', 'modes', 'everything is simulated (fake/off): nothing touches real funds');

// ---------------------------------------------------------------- chain + clock
const reader = createPublicClient({ transport: http(cfg.rpcUrl) });
try {
  const id = await reader.getChainId();
  add(id === LOCKED.chainId ? 'PASS' : 'FAIL', 'RPC chain', `${cfg.rpcUrl} -> chain ${id} (expected ${LOCKED.chainId})`);
  const b = await reader.getBlock({ blockTag: 'latest' });
  const skew = Math.floor(Date.now() / 1000) - Number(b.timestamp);
  add(Math.abs(skew) <= 60 ? 'PASS' : live.bull || live.x402 ? 'FAIL' : 'WARN', 'clock vs chain (UTC)', `server ${new Date().toISOString()}, chain ${new Date(Number(b.timestamp) * 1000).toISOString()}, skew ${skew}s (max 60)`);
  if (/rpc\.(mainnet|testnet)\.chain\.robinhood\.com/.test(cfg.rpcUrl)) add('WARN', 'RPC provider', 'public endpoint is rate-limited and "not recommended for production" (Robinhood docs): use an Alchemy URL');
} catch (e) {
  add('FAIL', 'RPC reachable', (e as Error).message.split('\n')[0]!);
}

const code = async (a: string) => ((await reader.getCode({ address: a as Hex })) ?? '0x') !== '0x';
try {
  if (!isAddress(LOCKED.usdg)) add('FAIL', 'USDG token', NETWORK.testnet ? 'set USDG_ADDRESS (deploy with scripts/testnet/deploy-test-usdg.ts)' : 'missing');
  else add((await code(LOCKED.usdg)) ? 'PASS' : 'FAIL', 'USDG token deployed', `${LOCKED.usdg} on ${NETWORK.name}`);
  if (live.x402) {
    add((await code(X402.permit2)) ? 'PASS' : 'FAIL', 'Permit2 deployed', X402.permit2);
    add((await code(X402.proxy)) ? 'PASS' : 'FAIL', 'x402 Permit2 proxy deployed', X402.proxy);
  }
} catch (e) {
  add('FAIL', 'contract checks', (e as Error).message.split('\n')[0]!);
}

// ---------------------------------------------------------------- wallets and roles
const roles: Record<string, string> = {};
const keyAddr = (k: string) => {
  try {
    return privateKeyToAccount(k as Hex).address;
  } catch {
    return null;
  }
};
if (live.bull) {
  const ex = cfg.executorPrivateKey ? keyAddr(cfg.executorPrivateKey) : null;
  add(ex ? 'PASS' : 'FAIL', 'executor key (stream arbiter)', ex ?? 'EXECUTOR_PRIVATE_KEY missing or invalid');
  if (ex) roles.executor = ex;
}
if (live.bull || live.x402) {
  const ok = isAddress(cfg.treasuryAddress) && !placeholder(cfg.treasuryAddress);
  add(ok ? 'PASS' : 'FAIL', 'treasury address', ok ? cfg.treasuryAddress : 'TREASURY_ADDRESS missing (receives fees and x402 payments)');
  if (ok) roles.treasury = cfg.treasuryAddress;
}
if (live.x402) {
  const fa = cfg.x402.facilitatorKey ? keyAddr(cfg.x402.facilitatorKey) : null;
  add(fa ? 'PASS' : 'FAIL', 'x402 facilitator key (settlement gas)', fa ?? 'X402_FACILITATOR_PRIVATE_KEY missing or invalid');
  if (fa) roles.facilitator = fa;
}
if (live.akash) {
  const ok = isAddress(cfg.akash.payoutAddress) && !placeholder(cfg.akash.payoutAddress);
  add(ok ? 'PASS' : 'FAIL', 'Akash settlement wallet', ok ? cfg.akash.payoutAddress : 'AKASH_PAYOUT_ADDRESS missing');
  if (ok) roles.akashPayout = cfg.akash.payoutAddress;
}
const vk = cfg.verifierKeys;
const vAddrs = vk.map(keyAddr);
const vOk = vk.length === LOCKED.panel.size && vAddrs.every(Boolean) && new Set(vAddrs.map((a) => a!.toLowerCase())).size === LOCKED.panel.size;
add(vOk ? 'PASS' : live.bull ? 'FAIL' : 'WARN', 'verifier panel keys', vOk ? vAddrs.join(', ') : `VERIFIER_KEYS needs ${LOCKED.panel.size} distinct keys (required for BULL_MODE=http; otherwise seat identities change on every restart)`);
if (vOk) roles.attestaSeat = vAddrs[0]!; // the disclosed Attesta seat votes; it must not also relay, receive fees or pay gas
const entries = Object.entries(roles);
const clash = entries.flatMap(([a, x], i) => entries.slice(i + 1).filter(([, y]) => sameAddr(x, y)).map(([b]) => `${a}=${b}`));
if (entries.length > 1) add(clash.length ? 'FAIL' : 'PASS', 'wallet roles are distinct', clash.length ? `same wallet used for ${clash.join(', ')}` : entries.map(([k]) => k).join(', '));
for (const [role, addr] of entries.filter(([r]) => r === 'executor' || r === 'facilitator')) {
  try {
    const bal = Number(formatEther(await reader.getBalance({ address: addr as Hex })));
    add(bal >= MIN_GAS_ETH ? 'PASS' : 'FAIL', `${role} gas balance`, `${bal} ETH on ${NETWORK.name} (need >= ${MIN_GAS_ETH}; it pays ${role === 'executor' ? 'pause/resume' : 'settlement'} gas)`);
  } catch (e) {
    add('FAIL', `${role} gas balance`, (e as Error).message.split('\n')[0]!);
  }
}

// ---------------------------------------------------------------- Bull
if (live.bull) {
  if (!NETWORK.bull) add('FAIL', 'Bull on this network', `Bull has no ${NETWORK.name} deployment`);
  try {
    const res = await fetch(`${cfg.bullApiBase}/api/v1/trust`, { signal: AbortSignal.timeout(20_000) });
    const t: any = await res.json();
    const rh = t.chains?.find((c: any) => c.chainId === LOCKED.chainId);
    const pins = ['escrow', 'agreement', 'stream'] as const;
    const drift = pins.filter((k) => !sameAddr(rh?.contracts?.[k], LOCKED.bull[k]));
    add(drift.length ? 'FAIL' : 'PASS', 'Bull contract pins', drift.length ? `drifted: ${drift.join(', ')} — review before going live` : 'escrow, agreement, stream match /api/v1/trust');
    add(t.sdk?.sha256 === LOCKED.bull.sdkSha256 ? 'PASS' : 'WARN', 'Bull SDK hash', `${t.sdk?.sha256 ?? 'missing'} (pinned ${LOCKED.bull.sdkSha256.slice(0, 12)}…)`);
    add(t.audit?.status === 'none' ? 'WARN' : 'PASS', 'Bull audit status', `${t.audit?.status ?? 'unknown'} — keep the $${LOCKED.maxJobUsdg} job cap until audited`);
    // a dry stream quote proves the API works for this deployment (nothing is sent)
    if (roles.executor && roles.treasury) {
      const bull = new HttpBull(cfg.bullApiBase, cfg.bullPartnerRef);
      await bull.createStream({ payer: roles.treasury, payee: '0x000000000000000000000000000000000000dEaD', arbiter: roles.executor, amountUsdg: '1', durationSeconds: cfg.intervalSeconds });
      add('PASS', 'Bull stream quote + safe-send check', 'POST /api/v1/streams verified against pinned contracts');
    }
  } catch (e) {
    add('FAIL', 'Bull API', (e as Error).message.split('\n')[0]!);
  }
}

// ---------------------------------------------------------------- Akash
if (live.akash) {
  add(cfg.akash.actUsd ? 'PASS' : 'FAIL', 'AKASH_ACT_USD', cfg.akash.actUsd ? `${cfg.akash.actUsd} USD per ACT — confirm against Akash before going live` : 'missing');
  add(cfg.akash.bondAgreementId ? 'PASS' : 'FAIL', 'Akash account-level bond', cfg.akash.bondAgreementId || 'AKASH_BOND_AGREEMENT_ID missing (Bull performance_bond from AKASH_PAYOUT_ADDRESS)');
  try {
    const ak = new HttpAkash(cfg.akash.apiBase, cfg.akash.apiKey);
    await ak.call('GET', '/v1/deployments');
    add('PASS', 'Akash Console API key', 'authenticated');
    const provs = await ak.providers();
    add('PASS', 'Akash inventory', `${provs.length} providers listed`);
  } catch (e) {
    add('FAIL', 'Akash Console API', (e as Error).message.split('\n')[0]!);
  }
}

// ---------------------------------------------------------------- policy surface
if (!cfg.sanctionsDenylist.length) add('WARN', 'sanctions screening', 'only the empty denylist is configured: plug in OpenSanctions/yente or a provider before mainnet (counsel)');
if (!cfg.blockedCountries.length) add('WARN', 'geo policy', 'BLOCKED_COUNTRIES is empty (needs counsel sign-off)');
add('WARN', 'legal prerequisites', 'counsel review of no-KYB + sanctions + geo, terms/privacy, trademark — not checkable by code');

const icon: Record<Level, string> = { PASS: 'PASS', WARN: 'WARN', FAIL: 'FAIL', SKIP: 'SKIP' };
for (const [l, w, d] of rows) console.log(`${icon[l].padEnd(5)} ${w.padEnd(38)} ${d}`);
const fails = rows.filter((r) => r[0] === 'FAIL').length;
console.log(`\n${fails ? `${fails} blocker(s): not ready for a live start.` : 'No blockers for the configured modes.'} sha256(config)=${createHash('sha256').update(JSON.stringify({ n: NETWORK.name, b: cfg.bullMode, x: cfg.x402.mode, a: cfg.akash.mode })).digest('hex').slice(0, 12)}`);
process.exit(fails ? 1 : 0);
