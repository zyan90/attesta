// Go-live preflight: run with the exact env you will deploy with. Read-only; sends nothing.
//   npm run preflight                       exit code 1 if anything blocks a live start
//   node scripts/preflight.ts --pins        only the Bull pin check (CI): LOCKED.bull addresses and
//                                           sdkSha256 against https://www.bull.family/api/v1/trust
//   ... --pins --trust-file <path>          the same check against a saved trust document (tests)
//   npm run preflight -- --railway [--service attesta|attesta-worker|attesta-indexer|verifier-0]
//                                           required Railway variables per service (names only)
// Prints addresses and hashes only; never a key, token or connection string.
process.env.TZ = 'UTC';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createPublicClient, formatEther, http, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { LOCKED, NETWORK, loadConfig } from '../src/config.ts';
import { fetchOfacList } from '../src/trust/ofac.ts';
import { checkUsdgImplementation, viemUsdgReader } from '../src/settlement/usdg.ts';
import { HttpBull, trustPinDrift } from '../src/settlement/bull.ts';
import { HttpIndexer } from '../src/settlement/indexer.ts';
import { HttpAkash } from '../src/adapters/akash/client.ts';
import { isAddress, sameAddr } from '../src/lib/util.ts';
import { X402 } from '../src/x402/protocol.ts';
import { RemotePanel } from '../src/trust/panel.ts';
import { isVaultSpec, parseSignerSpec } from '../src/settlement/signerPort.ts';
import { checkAwsCredentials, checkTurnkeyCredentials } from '../src/settlement/vault.ts';
import { YenteSource } from '../src/trust/yente.ts';
import { RAILWAY_SERVICES, missingVars, serviceFromName, type RailwayService } from './railway-services.ts';
import { CLOUDFLARE_IPV4, CLOUDFLARE_IPV6, CLOUDFLARE_SNAPSHOT_UTC } from '../src/trust/cloudflare-ips.ts';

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
const argv = process.argv.slice(2);
const trustFile = argv.includes('--trust-file') ? argv[argv.indexOf('--trust-file') + 1] : undefined;

async function readTrust(): Promise<any> {
  if (trustFile) return JSON.parse(readFileSync(trustFile, 'utf8'));
  const res = await fetch(`${cfg.bullApiBase}/api/v1/trust`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Bull pins: every mode, CI included. Any drift of an address or of the SDK hash is a blocker. */
async function pinChecks() {
  const src = trustFile ? `trust file ${trustFile}` : `${cfg.bullApiBase}/api/v1/trust`;
  try {
    const t: any = await readTrust();
    const p = trustPinDrift(t);
    if (!p.chainListed) add('FAIL', 'Bull contract pins', `chain ${LOCKED.chainId} is not listed in ${src}`);
    else if (p.drift.length) {
      for (const d of p.drift) add('FAIL', 'Bull contract pins', `${d.contract}: pinned ${d.pinned}, Bull now lists ${d.current ?? 'nothing'}${d.pinnedIsPrevious ? ' (pinned address is listed as a PREVIOUS deployment: Bull redeployed)' : ''} — a product decision, pins are never changed silently`);
    } else add('PASS', 'Bull contract pins', `escrow, agreement, stream match ${src}`);
    // Attesta never runs Bull's SDK (it uses the REST API and checks every transaction against the pinned
    // contracts itself), so an SDK change is a warning to review, not a blocker; a contract change still is
    add(p.sdkMatches ? 'PASS' : 'WARN', 'Bull SDK hash', p.sdkMatches ? `${LOCKED.bull.sdkSha256.slice(0, 12)}… matches` : `Bull serves ${String(t.sdk?.sha256 ?? 'no hash').slice(0, 64)}, pinned ${LOCKED.bull.sdkSha256}: Attesta does not run the SDK; review the change and repin when convenient`);
  } catch (e) {
    add('FAIL', 'Bull contract pins', `could not read ${src}: ${(e as Error).message.split(String.fromCharCode(10))[0]}`);
  }
}

function report(): never {
  const icon: Record<Level, string> = { PASS: 'PASS', WARN: 'WARN', FAIL: 'FAIL', SKIP: 'SKIP' };
  for (const [l, w, d] of rows) console.log(`${icon[l].padEnd(5)} ${w.padEnd(38)} ${d}`);
  const fails = rows.filter((r) => r[0] === 'FAIL').length;
  console.log(`
${fails ? `${fails} blocker(s): not ready for a live start.` : 'No blockers for the configured modes.'} sha256(config)=${createHash('sha256').update(JSON.stringify({ n: NETWORK.name, b: cfg.bullMode, x: cfg.x402.mode, a: cfg.akash.mode })).digest('hex').slice(0, 12)}`);
  process.exit(fails ? 1 : 0);
}

if (argv.includes('--pins')) {
  await pinChecks();
  report();
}
// --railway [--service <name>]: which required variables (names only) each Railway service is missing.
// Inside a service RAILWAY_SERVICE_NAME picks it; locally, with no service, every service is checked
// against the current environment.
if (argv.includes('--railway')) {
  const i = argv.indexOf('--service');
  const named = i >= 0 ? argv[i + 1] : process.env.RAILWAY_SERVICE_NAME;
  const svc = serviceFromName(named);
  if (named && !svc) add('FAIL', 'railway service', `"${named}" is not one of ${Object.keys(RAILWAY_SERVICES).join(', ')}`);
  for (const s of svc ? [svc] : (Object.keys(RAILWAY_SERVICES) as RailwayService[])) {
    const miss = missingVars(s, process.env);
    add(miss.length ? 'FAIL' : 'PASS', `railway ${s}`, miss.length ? `missing: ${miss.join(', ')}` : `required variables set (${RAILWAY_SERVICES[s].publicDomain ? 'public, behind Cloudflare' : 'private network only'})`);
  }
  report();
}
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
  // mainnet USDG is an upgradeable proxy: an upgrade (new implementation or changed code) is a blocker until reviewed
  if (!NETWORK.testnet) {
    try {
      const u = await checkUsdgImplementation(viemUsdgReader(cfg.rpcUrl));
      add(u.ok ? 'PASS' : 'FAIL', 'USDG implementation pinned', u.ok ? `${u.implementation} (proxy and implementation code hashes match)` : `${u.problems.join('; ')}; review before repinning (src/settlement/usdg.ts)`);
    } catch (e) {
      add('FAIL', 'USDG implementation pinned', `could not read: ${(e as Error).message.split(String.fromCharCode(10))[0]}`);
    }
  }
  if (live.x402) {
    add((await code(X402.permit2)) ? 'PASS' : 'FAIL', 'Permit2 deployed', X402.permit2);
    add((await code(X402.proxy)) ? 'PASS' : 'FAIL', 'x402 Permit2 proxy deployed', X402.proxy);
  }
} catch (e) {
  add('FAIL', 'contract checks', (e as Error).message.split('\n')[0]!);
}

// ---------------------------------------------------------------- storage
if (cfg.databaseUrl) {
  try {
    const { default: pgmod } = await import('pg');
    const c = new pgmod.Client({ connectionString: cfg.databaseUrl, application_name: 'attesta-preflight' });
    await c.connect();
    const v = await c.query('SHOW server_version');
    const marker = await c.query("SELECT to_regclass('docs') IS NOT NULL AS has_docs");
    await c.end();
    add('PASS', 'Postgres (DATABASE_URL)', `reachable, server ${v.rows[0].server_version}${marker.rows[0].has_docs ? ', tables present' : ', tables are created on first boot'}`);
  } catch (e) {
    add('FAIL', 'Postgres (DATABASE_URL)', `unreachable: ${(e as Error).message.replace(/postgres(ql)?:\/\/\S+/g, 'postgres://***')}`);
  }
} else {
  add(live.bull || live.x402 ? 'FAIL' : 'WARN', 'Postgres (DATABASE_URL)', `not set: using SQLite at ${cfg.dbPath} (local only; live modes require Postgres)`);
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
/** Address of a configured signer, or why there is none. Never prints key material. */
function signerAddr(name: string, spec: string, key: string, keyName: string): { addr: string | null; kind: string; problem: string } {
  try {
    const p = parseSignerSpec(name, spec);
    if (!p) return { addr: null, kind: '', problem: `${name} missing: turnkey:<organizationId>:<0xwalletAccount> or aws-kms:<keyId>:<0xaddress>` };
    if (isVaultSpec(p)) {
      const bad = p.kind === 'turnkey' ? checkTurnkeyCredentials({ apiPublicKey: cfg.turnkeyApiPublicKey, apiPrivateKey: cfg.turnkeyApiPrivateKey, baseUrl: cfg.turnkeyApiBase }) : checkAwsCredentials({ region: cfg.awsRegion, accessKeyId: cfg.awsAccessKeyId, secretAccessKey: cfg.awsSecretAccessKey, ...(cfg.kmsEndpoint ? { endpoint: cfg.kmsEndpoint } : {}) });
      return bad ? { addr: null, kind: p.kind, problem: `${name}=${p.kind}: ${bad}` } : { addr: p.address, kind: p.kind, problem: '' };
    }
    if (!(cfg.allowEnvSigner && NETWORK.testnet)) return { addr: null, kind: 'env', problem: `${name}=env is refused in http modes (use Turnkey or AWS KMS; ALLOW_ENV_SIGNER=true on testnet only)` };
    const a = key ? keyAddr(key) : null;
    return a ? { addr: a, kind: 'env', problem: '' } : { addr: null, kind: 'env', problem: `${name}=env but ${keyName} is missing or invalid` };
  } catch (e) {
    return { addr: null, kind: '', problem: (e as Error).message };
  }
}
if (live.bull) {
  const ex = signerAddr('EXECUTOR_SIGNER', cfg.executorSigner, cfg.executorPrivateKey, 'EXECUTOR_PRIVATE_KEY');
  add(ex.addr ? 'PASS' : 'FAIL', 'executor signer (stream arbiter)', ex.addr ? `${ex.addr} (${ex.kind})` : ex.problem);
  if (ex.kind === 'env' && ex.addr) add('WARN', 'executor signer', 'EXECUTOR_SIGNER=env with ALLOW_ENV_SIGNER=true: the key is in process memory (testnet only)');
  if (cfg.executorSignerPrev) {
    const pv = signerAddr('EXECUTOR_SIGNER_PREV', cfg.executorSignerPrev, cfg.executorPrevPrivateKey, 'EXECUTOR_PREV_PRIVATE_KEY');
    add(pv.addr ? 'PASS' : 'FAIL', 'previous executor signer (rotation)', pv.addr ? `${pv.addr} (${pv.kind}): still pauses streams that name it as arbiter` : pv.problem);
    if (pv.addr) roles.previousExecutor = pv.addr;
  }
  const exAddr = ex.addr;
  if (exAddr) roles.executor = exAddr;
}
if (live.bull || live.x402) {
  const ok = isAddress(cfg.treasuryAddress) && !placeholder(cfg.treasuryAddress);
  add(ok ? 'PASS' : 'FAIL', 'treasury address', ok ? cfg.treasuryAddress : 'TREASURY_ADDRESS missing (receives fees and x402 payments)');
  if (ok) roles.treasury = cfg.treasuryAddress;
}
if (live.x402) {
  const fa = signerAddr('X402_FACILITATOR_SIGNER', cfg.x402.facilitatorSigner, cfg.x402.facilitatorKey, 'X402_FACILITATOR_PRIVATE_KEY');
  add(fa.addr ? 'PASS' : 'FAIL', 'x402 facilitator signer (settlement gas)', fa.addr ? `${fa.addr} (${fa.kind})` : fa.problem);
  if (fa.kind === 'env' && fa.addr) add('WARN', 'x402 facilitator signer', 'X402_FACILITATOR_SIGNER=env with ALLOW_ENV_SIGNER=true: the key is in process memory (testnet only)');
  if (fa.addr) roles.facilitator = fa.addr;
}
if (live.akash) {
  const ok = isAddress(cfg.akash.payoutAddress) && !placeholder(cfg.akash.payoutAddress);
  add(ok ? 'PASS' : 'FAIL', 'Akash settlement wallet', ok ? cfg.akash.payoutAddress : 'AKASH_PAYOUT_ADDRESS missing');
  if (ok) roles.akashPayout = cfg.akash.payoutAddress;
}
// verifier panel: three separate services in live mode, checked exactly as the API checks them at boot
if (cfg.verifierUrls.length) {
  try {
    const panel = new RemotePanel({ urls: cfg.verifierUrls, attestaSeat: cfg.attestaSeatAddress, token: cfg.verifierToken });
    await panel.connect();
    add('PASS', 'verifier seats (2-of-3)', panel.seats.map((x, i) => `${i}:${x.address}${i === 0 ? ' (Attesta)' : ''}`).join(', '));
    roles.attestaSeat = panel.seats[0]!.address; // the disclosed Attesta seat votes; it must not also relay, receive fees or pay gas
  } catch (e) {
    add('FAIL', 'verifier seats (2-of-3)', (e as Error).message);
  }
} else if (live.bull) {
  add('FAIL', 'verifier seats (2-of-3)', `VERIFIER_URLS (${LOCKED.panel.size} verifier services) and ATTESTA_SEAT_ADDRESS are required for BULL_MODE=http`);
} else {
  add('SKIP', 'verifier seats (2-of-3)', 'in-process seats (local/fake mode only)');
}
const entries = Object.entries(roles);
const clash = entries.flatMap(([a, x], i) => entries.slice(i + 1).filter(([, y]) => sameAddr(x, y)).map(([b]) => `${a}=${b}`));
if (entries.length > 1) add(clash.length ? 'FAIL' : 'PASS', 'wallet roles are distinct', clash.length ? `same wallet used for ${clash.join(', ')}` : entries.map(([k]) => k).join(', '));
for (const [role, addr] of entries.filter(([r]) => r === 'executor' || r === 'previousExecutor' || r === 'facilitator')) {
  try {
    const bal = Number(formatEther(await reader.getBalance({ address: addr as Hex })));
    add(bal >= MIN_GAS_ETH ? 'PASS' : 'FAIL', `${role} gas balance`, `${bal} ETH on ${NETWORK.name} (need >= ${MIN_GAS_ETH}; it pays ${role === 'executor' ? 'pause/resume' : 'settlement'} gas)`);
  } catch (e) {
    add('FAIL', `${role} gas balance`, (e as Error).message.split('\n')[0]!);
  }
}

// ---------------------------------------------------------------- Bull
// Bull has no testnet deployment: a testnet run uses BULL_MODE=fake, and the (mainnet) pins are checked
// daily by CI (preflight --pins), so there is nothing on this network to compare them with.
if (NETWORK.testnet && cfg.bullMode !== 'http') add('SKIP', 'Bull contract pins', `Bull has no ${NETWORK.name} deployment (BULL_MODE=fake); the mainnet pins are checked daily by CI`);
else await pinChecks();

// stream index (Ponder): must follow exactly the pinned chain and contracts, and keep up with the chain
if (cfg.indexerUrl) {
  try {
    const ix = new HttpIndexer(cfg.indexerUrl, cfg.rpcUrl);
    const pins = await ix.pins();
    const same = pins.chainId === LOCKED.chainId && sameAddr(pins.stream, LOCKED.bull.stream) && sameAddr(pins.agreement, LOCKED.bull.agreement);
    add(same ? 'PASS' : 'FAIL', 'indexer pins', same ? `chain ${pins.chainId}, stream ${pins.stream}` : `indexer follows chain ${pins.chainId} stream ${pins.stream}, agreement ${pins.agreement}: not LOCKED`);
    const lag = await ix.lagSeconds();
    add(lag <= cfg.indexerMaxLagSeconds ? 'PASS' : 'FAIL', 'indexer lag', `${Number.isFinite(lag) ? Math.round(lag) + ' s' : 'no status for chain ' + LOCKED.chainId} behind the chain (max ${cfg.indexerMaxLagSeconds} s; above it funding returns 503)`);
  } catch (e) {
    add('FAIL', 'indexer', `unreachable at INDEXER_URL: ${(e as Error).message.split('\n')[0]}`);
  }
} else add(live.bull ? 'FAIL' : 'SKIP', 'indexer', 'INDEXER_URL not set (required for BULL_MODE=http: funding is confirmed from the index)');

if (live.bull) {
  if (!NETWORK.bull) add('FAIL', 'Bull on this network', `Bull has no ${NETWORK.name} deployment`);
  try {
    const res = await fetch(`${cfg.bullApiBase}/api/v1/trust`, { signal: AbortSignal.timeout(20_000) });
    const t: any = await res.json();
    add(t.audit?.status === 'none' ? 'WARN' : 'PASS', 'Bull audit status', `${t.audit?.status ?? 'unknown'} — keep the $${LOCKED.maxJobUsdg} job cap until audited`);
    // a dry stream quote proves the API works for this deployment (nothing is sent)
    if (roles.executor && roles.treasury) {
      const bull = new HttpBull(cfg.bullApiBase, cfg.bullPartnerRef);
      // Bull refuses the burn address as payee; a throwaway address is fine (nothing is signed or sent)
      await bull.createStream({ payer: roles.treasury, payee: privateKeyToAccount(generatePrivateKey()).address, arbiter: roles.executor, amountUsdg: '1', durationSeconds: cfg.intervalSeconds });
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
const liveMoney = live.bull || live.x402;
const gate = liveMoney ? 'FAIL' : 'WARN';
// production values: no wildcard origin, no simulated supply paid with real money
if (liveMoney) {
  const wild = cfg.corsOrigins.includes('*');
  add(wild ? 'FAIL' : cfg.corsOrigins.length ? 'PASS' : 'WARN', 'CORS_ORIGINS', wild ? 'CORS_ORIGINS=* is refused with real payments: list the exact browser origins' : cfg.corsOrigins.length ? cfg.corsOrigins.join(', ') : 'empty: no browser origin may call the API (agents and servers are unaffected)');
}
// NVIDIA GPU attestation: without it direct providers stay bonded (5%) and none is hardware attested
if (cfg.gpuAttestation === 'nras') {
  try {
    const r = await fetch(`${new URL(cfg.nrasGpuUrl).origin}/.well-known/jwks.json`, { signal: AbortSignal.timeout(20_000) });
    const n = r.ok ? ((await r.json()) as any)?.keys?.length ?? 0 : 0;
    add(n ? 'PASS' : 'FAIL', 'GPU attestation (NVIDIA NRAS)', n ? `${new URL(cfg.nrasGpuUrl).host}: ${n} signing keys` : `no signing keys at ${new URL(cfg.nrasGpuUrl).origin}/.well-known/jwks.json (HTTP ${r.status})`);
  } catch (e) {
    add('FAIL', 'GPU attestation (NVIDIA NRAS)', (e as Error).message.split('\n')[0]!);
  }
} else if (live.bull) add('WARN', 'GPU attestation (NVIDIA NRAS)', 'GPU_ATTESTATION=off: direct providers stay bonded (5% take); none is hardware attested');
// RunPod resale (RUNPOD_ENABLED): keys, a real settlement wallet, and RunPod's written consent
if (cfg.runpod.mode === 'http') {
  const okWallet = isAddress(cfg.runpod.payoutAddress) && !placeholder(cfg.runpod.payoutAddress);
  add(okWallet ? 'PASS' : 'FAIL', 'RunPod settlement wallet', okWallet ? cfg.runpod.payoutAddress : 'RUNPOD_PAYOUT_ADDRESS missing');
  if (okWallet) roles.runpodPayout = cfg.runpod.payoutAddress;
  add(cfg.runpod.bondAgreementId ? 'PASS' : 'FAIL', 'RunPod account-level bond', cfg.runpod.bondAgreementId || 'RUNPOD_BOND_AGREEMENT_ID missing (Bull performance_bond from RUNPOD_PAYOUT_ADDRESS)');
  try {
    const { HttpRunpod } = await import('../src/adapters/runpod/client.ts');
    const types = await new HttpRunpod(cfg.runpod.apiBase, cfg.runpod.apiKey).gpuTypes();
    const ours = types.filter((g) => g.id === 'NVIDIA H100 80GB HBM3' || g.id === 'NVIDIA H200');
    add(ours.length ? 'PASS' : 'WARN', 'RunPod API (Secure Cloud catalog)', ours.length ? ours.map((g) => `${g.id}: ${g.price?.secure ?? '?'} USD/GPU-h, ${g.availability ?? 'availability unknown'}`).join('; ') : 'no H100 SXM / H200 in the Secure Cloud catalog');
  } catch (e) {
    add('FAIL', 'RunPod API (Secure Cloud catalog)', (e as Error).message.split('\n')[0]!);
  }
  add('WARN', 'RunPod reseller consent', "production use needs RunPod's written reseller consent: not checkable by code");
}
if (live.bull && cfg.akash.mode === 'fake') add('FAIL', 'Akash supply', 'AKASH_MODE=fake with BULL_MODE=http: simulated Akash offers would be paid real USDG (set AKASH_MODE=http with its keys, or off)');
// the OFAC SDN wallet list (src/trust/ofac.ts) is the required screen; yente is an optional extra on top
try {
  const l = await fetchOfacList({ url: cfg.sanctionsListUrl });
  const listed = isAddress(cfg.treasuryAddress) && l.addresses.includes(cfg.treasuryAddress.toLowerCase());
  add(listed ? 'FAIL' : 'PASS', 'sanctions list (OFAC SDN)', listed ? 'the treasury address is on the OFAC SDN list' : `${l.addresses.length} EVM addresses from ${new URL(l.source).host} (sha256 ${l.sha256.slice(0, 12)}…); refreshed daily by the worker, screening fails closed if older than ${cfg.sanctionsListMaxAgeHours} h`);
} catch (e) {
  add(gate, 'sanctions list (OFAC SDN)', `download failed (${(e as Error).message.split(String.fromCharCode(10))[0]}): live boot refuses to start without a fresh list`);
}
if (!cfg.sanctionsYenteUrl) add('SKIP', 'sanctions screening (yente)', 'not configured (optional: the OFAC list above is the required screen)');
else {
  // one real screening call (the treasury address) proves the URL, key and response shape work
  try {
    const hit = await new YenteSource({ url: cfg.sanctionsYenteUrl, apiKey: cfg.sanctionsYenteApiKey, dataset: cfg.sanctionsYenteDataset, timeoutMs: cfg.sanctionsYenteTimeoutMs }).isSanctioned(isAddress(cfg.treasuryAddress) ? cfg.treasuryAddress : '0x000000000000000000000000000000000000dEaD');
    add(hit ? 'FAIL' : 'PASS', 'sanctions screening (yente)', hit ? 'the treasury address is a sanctions match' : `${new URL(cfg.sanctionsYenteUrl).host} /match/${cfg.sanctionsYenteDataset} answered within ${cfg.sanctionsYenteTimeoutMs} ms`);
  } catch (e) {
    add(gate, 'sanctions screening (yente)', `unreachable or unexpected answer (${(e as Error).message.split('\n')[0]}): every buyer would be blocked`);
  }
}
add(cfg.sanctionsDenylist.length ? 'PASS' : 'SKIP', 'sanctions denylist (extra hard block)', `${cfg.sanctionsDenylist.length} address(es)`);
add(cfg.blockedCountries.length ? 'PASS' : gate, 'geo policy', cfg.blockedCountries.length ? `blocked: ${cfg.blockedCountries.join(', ')} (unknown country is also blocked live)` : 'BLOCKED_COUNTRIES is empty: the operator must set it (counsel sign-off)');
if (cfg.testnetUntrustedEdge) add('WARN', 'trusted edge', 'TESTNET_LOCAL_UNTRUSTED_EDGE: local testnet run without Cloudflare; no country is trusted and none is required (refused on mainnet)');
else if (cfg.trustedEdge !== 'cloudflare') add(gate, 'trusted edge', 'TRUSTED_EDGE=none: no request has a trusted country, so live modes block everyone; put Cloudflare in front and set TRUSTED_EDGE=cloudflare');
else {
  // behind Railway the TCP peer is Railway's proxy, never Cloudflare: the platform's client-IP header is needed
  const onRailway = !!(process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_ENVIRONMENT_NAME);
  if (onRailway && !cfg.edgeClientIpHeader) add(gate, 'trusted edge', "on Railway the TCP peer is Railway's proxy: set EDGE_CLIENT_IP_HEADER=x-real-ip, or no request will look like Cloudflare");
  else add('PASS', 'trusted edge', `cloudflare; connecting IP from ${cfg.edgeClientIpHeader || 'the TCP peer'}`);
  if (cfg.edgeClientIpHeader) add('WARN', 'client IP header', `${cfg.edgeClientIpHeader} is trusted as the connecting IP: confirm the platform proxy overwrites a client-sent value (Railway docs do not say)`);
  try {
    const live4 = (await (await fetch('https://www.cloudflare.com/ips-v4', { signal: AbortSignal.timeout(10_000) })).text()).split(/\s+/).filter(Boolean);
    const live6 = (await (await fetch('https://www.cloudflare.com/ips-v6', { signal: AbortSignal.timeout(10_000) })).text()).split(/\s+/).filter(Boolean);
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
    const ok = same(live4, CLOUDFLARE_IPV4) && same(live6, CLOUDFLARE_IPV6);
    add(ok ? 'PASS' : 'WARN', 'Cloudflare IP snapshot', ok ? `matches cloudflare.com/ips-v4 and ips-v6 (snapshot ${CLOUDFLARE_SNAPSHOT_UTC})` : `differs from cloudflare.com/ips-v4/ips-v6: refresh src/trust/cloudflare-ips.ts (snapshot ${CLOUDFLARE_SNAPSHOT_UTC})`);
  } catch (e) {
    add('WARN', 'Cloudflare IP snapshot', `could not fetch the live lists: ${(e as Error).message}`);
  }
}
add('WARN', 'legal prerequisites', 'counsel review of no-KYB + sanctions + geo, terms/privacy, trademark — not checkable by code');

report();
