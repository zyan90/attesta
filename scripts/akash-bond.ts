// Read-only helper for Akash's account-level Bull performance bond (AKASH_BOND_AGREEMENT_ID).
// It never holds, reads or prints a private key, never signs and never sends a transaction: it asks
// Bull for the two unsigned transactions, checks them, and prints a browser-console snippet that the
// payout wallet's own extension signs and sends.
//
//   npm run akash:bond -- --treasury 0x… --payout 0x… --amount 10 --expiry-hours 200 [--executor 0x…]
//   npm run akash:bond -- --check <agreementId> --treasury 0x… --payout 0x… [--executor 0x…] [--min-amount N]
//
// Create mode builds payer = payout, payee = treasury, arbiter = executor and fails closed unless the
// response passes the safe-send check below. Check mode runs the same checks as Market.attachBond
// against Bull's GET /api/v1/agreements/{id}. BULL_API_BASE overrides https://api.timotheia.com.
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, toFunctionSignature, type Abi, type AbiFunction } from 'viem';
import { LOCKED } from '../src/config.ts';
import { HttpBull, type BullAgreement, type CreateBondReq } from '../src/settlement/bull.ts';
import { toRaw } from '../src/lib/money.ts';
import { isAddress, sameAddr } from '../src/lib/util.ts';

export const DEFAULT_EXECUTOR = '0x6498389AE5307bFd386c81B981893389D53c37f2';
export const BOND_TERMS = 'Attesta account-level bond for resold Akash capacity';
export const MIN_EXPIRY_HOURS = 200;
export const MAX_FEE_WEI = 20_000_000_000_000_000n; // 0.02 ETH
/** Bull's createAgreement on the pinned Agreements contract. */
export const CREATE_AGREEMENT_SELECTOR = '0x8952f925';
export const CREATE_AGREEMENT_SIGNATURE = 'createAgreement((address,address,uint256,uint64,bytes32,(uint8,address,bytes,uint256)[]),(uint256,uint64,bytes))';
/** Condition kind 1 = attest (Bull SDK: `c.type === "attest"` -> `{ kind: 1, target }`). */
export const ATTEST_KIND = 1;
/** AgreementCreated(uint256 indexed id, address indexed payer, address indexed payee, ...): topic1 = id (indexer/abis/bull.ts). */
export const AGREEMENT_CREATED_TOPIC = '0x2fb6abb752f03c515bec9dcf9ac7f931bb63cdf1d23d2b1db65811034e38c7d0';
/** Bull's expiry is computed on its clock; allow this much skew either way. */
const EXPIRY_SKEW_S = 3600;

export interface SafeTx {
  from: string;
  to: string;
  data: string;
  value: string; // wei, decimal
  chainId: number;
}
export interface VerifiedBond {
  approve: SafeTx;
  create: SafeTx;
  feeWei: bigint;
  expiry: number;
  quoteExpiry: number;
}

type Args = Record<string, string | true>;

export function parseArgs(argv: string[]): Args {
  const out: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) throw new Error(`unexpected argument "${a}"`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true;
    else (out[a.slice(2)] = next), i++;
  }
  return out;
}

const str = (args: Args, k: string) => (typeof args[k] === 'string' ? (args[k] as string) : '');

/** Addresses must be valid and mutually distinct. Returns the problems (empty = fine). */
export function addressProblems(a: { payout: string; treasury: string; executor: string }): string[] {
  const p: string[] = [];
  for (const [k, v] of Object.entries(a)) if (!isAddress(v)) p.push(`--${k} must be a 0x address`);
  if (p.length) return p;
  if (sameAddr(a.payout, a.treasury)) p.push('payout and treasury must be different addresses');
  if (sameAddr(a.payout, a.executor)) p.push('payout and executor must be different addresses');
  if (sameAddr(a.treasury, a.executor)) p.push('treasury and executor must be different addresses');
  return p;
}

const word = (data: string, i: number) => data.slice(10 + i * 64, 10 + (i + 1) * 64);

/**
 * Safe-send check of Bull's POST /api/v1/templates (performance_bond) response, in the style of
 * verifyCreateStream. Throws on anything unexpected, so no snippet is ever printed for it.
 */
export function verifyCreateBond(raw: unknown, req: CreateBondReq, nowS: number): VerifiedBond {
  const fail = (m: string): never => {
    throw new Error(`Timotheia bond response failed safe-send check: ${m}`);
  };
  const steps = (raw as { steps?: unknown })?.steps;
  if (!Array.isArray(steps) || steps.length !== 2) fail('expected exactly two steps (approve, createAgreement)');
  const list = steps as { name?: string; transaction?: Record<string, any> }[];
  const [s1, s2] = list;
  if (s1?.name !== 'approve' || s2?.name !== 'createAgreement') fail(`unexpected steps ${list.map((s) => s?.name).join(', ')}`);
  const amountRaw = toRaw(req.amountUsdg);
  const txs: SafeTx[] = [];
  for (const s of [s1!, s2!]) {
    const t = s.transaction ?? fail(`${s.name}: no transaction`);
    if (Number(t.chainId) !== LOCKED.chainId) fail(`${s.name}: wrong chainId`);
    if (!sameAddr(t.from, req.payer)) fail(`${s.name}: from is not the payout address`);
    if (typeof t.to !== 'string' || !isAddress(t.to)) fail(`${s.name}: bad target`);
    if (typeof t.data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(t.data)) fail(`${s.name}: bad calldata`);
    if (!/^\d+$/.test(String(t.value ?? '0'))) fail(`${s.name}: bad value`);
    txs.push({ from: t.from, to: t.to, data: t.data.toLowerCase(), value: String(t.value ?? '0'), chainId: LOCKED.chainId });
  }
  const [approve, create] = txs as [SafeTx, SafeTx];

  // step 1: approve(Agreements, <= amount) on USDG, no ETH
  if (!sameAddr(approve.to, LOCKED.usdg)) fail('approve is not on USDG');
  if (!approve.data.startsWith(LOCKED.bull.approveSelector) || approve.data.length !== 10 + 2 * 64) fail('approve selector or length');
  if (!sameAddr('0x' + word(approve.data, 0).slice(24), LOCKED.bull.agreement)) fail('approve spender is not the pinned Agreements contract');
  if (BigInt('0x' + word(approve.data, 1)) > amountRaw) fail('approve exceeds the bond amount');
  if (BigInt(approve.value) !== 0n) fail('approve carries ETH');

  // step 2: createAgreement on the pinned Agreements contract, decoded with the abi Bull returned
  if (!sameAddr(create.to, LOCKED.bull.agreement)) fail('createAgreement target is not the pinned Agreements contract');
  if (!create.data.startsWith(CREATE_AGREEMENT_SELECTOR)) fail('createAgreement selector changed');
  const abi = (s2!.transaction as any).abi as Abi | undefined;
  const fn = Array.isArray(abi) ? (abi.find((x: any) => x?.type === 'function' && x?.name === 'createAgreement') as AbiFunction | undefined) : undefined;
  if (!fn) fail('no createAgreement abi');
  let sig = '';
  try {
    sig = toFunctionSignature(fn!).replace(/\s/g, '');
  } catch {
    fail('createAgreement abi is malformed');
  }
  if (sig !== CREATE_AGREEMENT_SIGNATURE) fail(`createAgreement abi changed: ${sig}`);
  let args: readonly unknown[] = [];
  try {
    args = decodeFunctionData({ abi: [fn!], data: create.data as `0x${string}` }).args ?? [];
  } catch (e) {
    fail(`createAgreement calldata does not decode (${(e as Error).message.split('\n')[0]})`);
  }
  const [p, q] = args as [any, any];
  if (!sameAddr(p?.payee, req.payee)) fail('payee is not the treasury');
  if (!sameAddr(p?.asset, LOCKED.usdg)) fail('asset is not USDG');
  if (p?.amount !== amountRaw) fail('amount mismatch');
  const expiry = Number(p?.expiry);
  const want = nowS + req.expiryHours * 3600;
  if (!Number.isFinite(expiry) || Math.abs(expiry - want) > EXPIRY_SKEW_S) fail(`expiry ${expiry} is not about now + ${req.expiryHours} h (${want})`);
  const conds = p?.conditions;
  if (!Array.isArray(conds) || conds.length !== 1) fail('expected exactly one condition');
  const c = conds[0];
  if (Number(c.kind) !== ATTEST_KIND || !sameAddr(c.target, req.arbiter)) fail('the condition is not "attest by the executor"');
  if (c.data !== '0x' || BigInt(c.value ?? 0) !== 0n) fail('the attest condition carries data or value');
  const feeWei = BigInt(q?.feeWei ?? -1);
  if (feeWei < 0n || BigInt(create.value) !== feeWei) fail('ETH value is not exactly the quoted fee');
  if (feeWei > MAX_FEE_WEI) fail(`fee ${feeWei} wei is above 0.02 ETH`);
  const quoteExpiry = Number(q?.expiry);
  if (!(quoteExpiry > nowS)) fail('the fee quote has already expired');
  return { approve, create, feeWei, expiry, quoteExpiry };
}

const hex = (wei: string) => '0x' + BigInt(wei).toString(16);
const ethTx = (t: SafeTx) => ({ from: t.from, to: t.to, data: t.data, value: hex(t.value), chainId: hex(String(t.chainId)) });

/** Plain JavaScript for the payout wallet's browser console: it sends the two verified transactions. */
export function browserSnippet(v: VerifiedBond, payout: string): string {
  const J = (x: unknown) => JSON.stringify(x);
  return `(async () => {
  const PAYOUT = ${J(payout)};
  const CHAIN_ID = ${J(hex(String(LOCKED.chainId)))}; // ${LOCKED.chainId}, Robinhood Chain
  const AGREEMENTS = ${J(LOCKED.bull.agreement)};
  const AGREEMENT_CREATED = ${J(AGREEMENT_CREATED_TOPIC)};
  const approveTx = ${J(ethTx(v.approve))};
  const createTx = ${J(ethTx(v.create))};
  const eth = window.ethereum;
  if (!eth) { console.error('No wallet found in this browser.'); return; }
  const [account] = await eth.request({ method: 'eth_requestAccounts' });
  if (!account || account.toLowerCase() !== PAYOUT.toLowerCase()) {
    console.error('Connected account ' + account + ' is not the payout address ' + PAYOUT + '. Switch accounts and run this again.');
    return;
  }
  await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_ID }] });
  if ((await eth.request({ method: 'eth_chainId' })).toLowerCase() !== CHAIN_ID) { console.error('The wallet is not on chain 4663.'); return; }
  const receipt = async (hash) => {
    for (let i = 0; i < 300; i++) {
      const r = await eth.request({ method: 'eth_getTransactionReceipt', params: [hash] });
      if (r) {
        if (r.status !== '0x1') throw new Error('Transaction failed: ' + hash);
        return r;
      }
      await new Promise((ok) => setTimeout(ok, 2000));
    }
    throw new Error('No receipt after 10 minutes: ' + hash);
  };
  const approveHash = await eth.request({ method: 'eth_sendTransaction', params: [approveTx] });
  console.log('approve sent: ' + approveHash);
  await receipt(approveHash);
  const createHash = await eth.request({ method: 'eth_sendTransaction', params: [createTx] });
  console.log('createAgreement sent: ' + createHash);
  const r = await receipt(createHash);
  const log = r.logs.find((l) => l.address.toLowerCase() === AGREEMENTS.toLowerCase() && l.topics[0] === AGREEMENT_CREATED);
  if (!log) { console.error('No AgreementCreated log in ' + createHash); return; }
  const id = BigInt(log.topics[1]).toString();
  console.log('approve tx:         ' + approveHash);
  console.log('createAgreement tx: ' + createHash);
  console.log('agreement id:       ' + id + '   (AKASH_BOND_AGREEMENT_ID)');
  console.log('https://timotheia.com/agreement/' + id);
})();`;
}

/** Market.attachBond's checks, for Akash's account-level bond (payer = AKASH_PAYOUT_ADDRESS). */
export function bondProblems(a: BullAgreement, expect: { payout: string; treasury: string; executor: string; minAmount: string }, nowS: number): string[] {
  const problems: string[] = [];
  if (!sameAddr(a.payer, expect.payout)) problems.push('bond payer is not the payout address');
  if (!sameAddr(a.payee, expect.treasury)) problems.push('bond payee is not the Attesta make-good treasury');
  if (!sameAddr(a.asset, LOCKED.usdg)) problems.push('bond asset is not USDG');
  if (toRaw(a.amount) < toRaw(expect.minAmount)) problems.push(`bond below ${expect.minAmount} USDG`);
  if (['released', 'refunded', 'expired'].includes(a.status)) problems.push(`bond is ${a.status}`);
  if (a.expiresAt < nowS + 7 * 86400) problems.push('bond expires within 7 days');
  if (!(a.conditions ?? []).some((c) => c.type === 'attest' && sameAddr(c.target, expect.executor))) problems.push('bond arbiter is not the Attesta executor');
  return problems;
}

const USAGE = `usage:
  npm run akash:bond -- --treasury 0x… --payout 0x… --amount 10 --expiry-hours 200 [--executor 0x…]
  npm run akash:bond -- --check <agreementId> --treasury 0x… --payout 0x… [--executor 0x…] [--min-amount N]`;

/** Returns the exit code: 0 ok / PASS, 1 FAIL or refused, 2 bad arguments. */
export async function main(argv: string[], log: (s: string) => void = console.log, nowS = () => Math.floor(Date.now() / 1000)): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    log(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const payout = str(args, 'payout');
  const treasury = str(args, 'treasury');
  const executor = str(args, 'executor') || DEFAULT_EXECUTOR;
  const bull = new HttpBull(process.env.BULL_API_BASE || 'https://api.timotheia.com');
  const bad = addressProblems({ payout, treasury, executor });

  if (args.check !== undefined) {
    const id = str(args, 'check');
    const minAmount = str(args, 'min-amount') || '0';
    if (!/^\d+$/.test(id)) bad.push('--check must be an agreement id (digits)');
    if (!/^\d+(\.\d{1,6})?$/.test(minAmount)) bad.push('--min-amount must be a USDG amount');
    if (bad.length) {
      log(`${bad.join('\n')}\n${USAGE}`);
      return 2;
    }
    let a: BullAgreement;
    try {
      a = await bull.getAgreement(id);
    } catch (e) {
      log(`FAIL  agreement ${id}: ${(e as Error).message.split('\n')[0]}`);
      return 1;
    }
    const problems = bondProblems(a, { payout, treasury, executor, minAmount }, nowS());
    if (problems.length) {
      log(`FAIL  agreement ${id}\n${problems.map((p) => `  - ${p}`).join('\n')}`);
      return 1;
    }
    log(`PASS  agreement ${id}: ${a.amount} USDG from ${a.payer} to ${a.payee}, status ${a.status}, expires ${new Date(a.expiresAt * 1000).toISOString()}, attest by ${executor}\nSet AKASH_BOND_AGREEMENT_ID=${id}`);
    return 0;
  }

  const amount = str(args, 'amount');
  const hoursRaw = str(args, 'expiry-hours');
  const expiryHours = Number(hoursRaw);
  if (!/^\d+(\.\d{1,6})?$/.test(amount) || toRaw(amount) <= 0n) bad.push('--amount must be a positive USDG amount');
  if (!/^\d+$/.test(hoursRaw) || expiryHours < MIN_EXPIRY_HOURS) bad.push(`--expiry-hours must be a whole number of at least ${MIN_EXPIRY_HOURS}`);
  if (bad.length) {
    log(`${bad.join('\n')}\n${USAGE}`);
    return 2;
  }
  const req: CreateBondReq = { payer: payout, payee: treasury, arbiter: executor, amountUsdg: amount, terms: BOND_TERMS, expiryHours };
  let v: VerifiedBond;
  try {
    const { raw } = await bull.createBond(req);
    v = verifyCreateBond(raw, req, nowS());
  } catch (e) {
    log(`REFUSED  ${(e as Error).message.split('\n')[0]}\nNothing to send.`);
    return 1;
  }
  const mins = Math.max(0, Math.floor((v.quoteExpiry - nowS()) / 60));
  log(`Verified Timotheia's two unsigned transactions (chain ${LOCKED.chainId}, from ${payout}):
  1. approve ${amount} USDG to the Agreements contract ${LOCKED.bull.agreement}
  2. createAgreement: ${amount} USDG bond, payee ${treasury}, attest by ${executor},
     expires ${new Date(v.expiry * 1000).toISOString()}, Timotheia fee ${v.feeWei} wei
Send them within ${mins} minutes (Timotheia's fee quote expires ${new Date(v.quoteExpiry * 1000).toISOString()}).
Open any page in the browser that has the payout wallet, open the console, paste the snippet below and press Enter.
Afterwards: npm run akash:bond -- --check <agreementId> --treasury ${treasury} --payout ${payout}

${browserSnippet(v, payout)}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
