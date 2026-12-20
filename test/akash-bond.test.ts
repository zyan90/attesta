// scripts/akash-bond.ts with a stubbed fetch: create mode fails closed on any unexpected Bull response
// and prints a browser snippet only for a verified one; check mode applies Market.attachBond's checks.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeFunctionData, type Abi } from 'viem';
import { LOCKED } from '../src/config.ts';
import { AGREEMENT_CREATED_TOPIC, DEFAULT_EXECUTOR, browserSnippet, main, verifyCreateBond } from '../scripts/akash-bond.ts';

const PAYOUT = '0x1111111111111111111111111111111111111111';
const TREASURY = '0x2222222222222222222222222222222222222222';
const EXECUTOR = DEFAULT_EXECUTOR;
const NOW = 1_800_000_000;
const FEE = 32_336_245_212_215n;

const CREATE_ABI = [
  {
    name: 'createAgreement',
    type: 'function',
    stateMutability: 'payable',
    inputs: [
      { type: 'tuple', name: 'p', components: [{ type: 'address', name: 'payee' }, { type: 'address', name: 'asset' }, { type: 'uint256', name: 'amount' }, { type: 'uint64', name: 'expiry' }, { type: 'bytes32', name: 'termsHash' }, { type: 'tuple[]', name: 'conditions', components: [{ type: 'uint8', name: 'kind' }, { type: 'address', name: 'target' }, { type: 'bytes', name: 'data' }, { type: 'uint256', name: 'value' }] }] },
      { type: 'tuple', name: 'q', components: [{ type: 'uint256', name: 'feeWei' }, { type: 'uint64', name: 'expiry' }, { type: 'bytes', name: 'sig' }] },
    ],
    outputs: [{ type: 'uint256', name: 'id' }],
  },
] as const satisfies Abi;

interface Opts {
  chainId?: number;
  from?: string;
  spender?: string;
  approveAmount?: bigint;
  createTo?: string;
  payee?: string;
  asset?: string;
  amount?: bigint;
  expiry?: bigint;
  conditions?: { kind: number; target: string; data: `0x${string}`; value: bigint }[];
  value?: bigint;
  feeWei?: bigint;
  quoteExpiry?: bigint;
  abi?: unknown;
  steps?: (s: any[]) => any[];
}

/** A performance_bond response shaped like Bull's live one (2026-12-04). */
function bullBond(o: Opts = {}) {
  const amount = o.amount ?? 10_000_000n;
  const approveData = '0x095ea7b3' + (o.spender ?? LOCKED.bull.agreement).slice(2).toLowerCase().padStart(64, '0') + (o.approveAmount ?? 10_000_000n).toString(16).padStart(64, '0');
  const feeWei = o.feeWei ?? FEE;
  const data = encodeFunctionData({
    abi: CREATE_ABI,
    functionName: 'createAgreement',
    args: [
      { payee: (o.payee ?? TREASURY) as `0x${string}`, asset: (o.asset ?? LOCKED.usdg) as `0x${string}`, amount, expiry: o.expiry ?? BigInt(NOW + 200 * 3600), termsHash: `0x${'ab'.repeat(32)}`, conditions: (o.conditions ?? [{ kind: 1, target: EXECUTOR, data: '0x', value: 0n }]) as any },
      { feeWei, expiry: o.quoteExpiry ?? BigInt(NOW + 3600), sig: `0x${'cd'.repeat(65)}` },
    ],
  });
  const from = o.from ?? PAYOUT;
  const chainId = o.chainId ?? 4663;
  const steps = [
    { name: 'approve', transaction: { from, to: LOCKED.usdg, value: '0', data: approveData, selector: '0x095ea7b3', chainId } },
    { name: 'createAgreement', transaction: { from, to: o.createTo ?? LOCKED.bull.agreement, value: String(o.value ?? feeWei), data, selector: '0x8952f925', abi: o.abi ?? CREATE_ABI, chainId } },
  ];
  return { chainId: 4663, agreement: LOCKED.bull.agreement, steps: o.steps ? o.steps(steps) : steps };
}

const realFetch = globalThis.fetch;
let calls: { url: string; method: string; body: any }[] = [];
function stubFetch(answer: (url: string) => unknown, status = 200) {
  calls = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer(url)), { status });
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function run(argv: string[]) {
  const out: string[] = [];
  const code = await main(argv, (s) => out.push(s), () => NOW);
  return { code, out: out.join('\n') };
}
const CREATE = ['--treasury', TREASURY, '--payout', PAYOUT, '--amount', '10', '--expiry-hours', '200'];

test('create: asks Bull for payer = payout, payee = treasury, arbiter = executor and prints a snippet for a verified response', async () => {
  stubFetch(() => bullBond());
  const { code, out } = await run(CREATE);
  assert.equal(code, 0, out);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /\/api\/v1\/templates$/);
  assert.equal(calls[0]!.method, 'POST');
  assert.deepEqual(calls[0]!.body, { template: 'performance_bond', chain: 'robinhood', payer: PAYOUT, payee: TREASURY, arbiter: EXECUTOR, asset: 'usdg', amount: '10', terms: 'Attesta account-level bond for resold Akash capacity', expiryHours: 200 });
  assert.match(out, /Verified Timotheia's two unsigned transactions/);
  assert.match(out, /eth_requestAccounts/);
  assert.match(out, /eth_sendTransaction/);
  assert.match(out, new RegExp(AGREEMENT_CREATED_TOPIC));
  assert.match(out, /https:\/\/timotheia\.com\/agreement\//);
});

test('create: fails closed on every unexpected field', async () => {
  const other = '0x3333333333333333333333333333333333333333';
  const cases: [string, Opts][] = [
    ['wrong chainId', { chainId: 1 }],
    ['from is not the payout address', { from: other }],
    ['approve spender is not the pinned Agreements contract', { spender: other }],
    ['approve exceeds the bond amount', { approveAmount: 10_000_001n }],
    ['createAgreement target is not the pinned Agreements contract', { createTo: other }],
    ['payee is not the treasury', { payee: other }],
    ['asset is not USDG', { asset: other }],
    ['amount mismatch', { amount: 9_000_000n }],
    ['is not about now \\+ 200 h', { expiry: BigInt(NOW + 100 * 3600) }],
    ['the condition is not "attest by the executor"', { conditions: [{ kind: 1, target: other, data: '0x', value: 0n }] }],
    ['the condition is not "attest by the executor"', { conditions: [{ kind: 2, target: EXECUTOR, data: '0x', value: 0n }] }],
    ['expected exactly one condition', { conditions: [{ kind: 1, target: EXECUTOR, data: '0x', value: 0n }, { kind: 1, target: other, data: '0x', value: 0n }] }],
    ['ETH value is not exactly the quoted fee', { value: FEE + 1n }],
    ['above 0.02 ETH', { feeWei: 20_000_000_000_000_001n }],
    ['the fee quote has already expired', { quoteExpiry: BigInt(NOW - 1) }],
    ['createAgreement abi changed', { abi: [{ ...CREATE_ABI[0], inputs: [CREATE_ABI[0].inputs[0]] }] }],
    ['no createAgreement abi', { abi: [] }],
    ['expected exactly two steps', { steps: (s) => [...s, s[0]] }],
    ['unexpected steps', { steps: (s) => [s[1], s[0]] }],
  ];
  for (const [why, o] of cases) {
    stubFetch(() => bullBond(o));
    const { code, out } = await run(CREATE);
    assert.equal(code, 1, why);
    assert.match(out, /^REFUSED/, why);
    assert.match(out, new RegExp(why), why);
    assert.doesNotMatch(out, /eth_sendTransaction/, `${why}: no snippet`);
  }
});

test('create: arguments are checked before Bull is called', async () => {
  stubFetch(() => bullBond());
  for (const [argv, why] of [
    [['--treasury', TREASURY, '--payout', TREASURY, '--amount', '10', '--expiry-hours', '200'], /payout and treasury must be different/],
    [['--treasury', TREASURY, '--payout', PAYOUT, '--amount', '10', '--expiry-hours', '200', '--executor', PAYOUT], /payout and executor must be different/],
    [['--treasury', EXECUTOR, '--payout', PAYOUT, '--amount', '10', '--expiry-hours', '200'], /treasury and executor must be different/],
    [['--treasury', '0x12', '--payout', PAYOUT, '--amount', '10', '--expiry-hours', '200'], /--treasury must be a 0x address/],
    [['--treasury', TREASURY, '--payout', PAYOUT, '--amount', '10', '--expiry-hours', '199'], /at least 200/],
    [['--treasury', TREASURY, '--payout', PAYOUT, '--amount', '0', '--expiry-hours', '200'], /positive USDG amount/],
  ] as [string[], RegExp][]) {
    const { code, out } = await run(argv);
    assert.equal(code, 2, out);
    assert.match(out, why);
  }
  assert.equal(calls.length, 0);
});

test('the browser snippet stops for another account, else sends approve then createAgreement and prints the agreement id', async () => {
  const snippet = browserSnippet(verifyCreateBond(bullBond(), { payer: PAYOUT, payee: TREASURY, arbiter: EXECUTOR, amountUsdg: '10', terms: 't', expiryHours: 200 }, NOW), PAYOUT);
  const runIn = async (account: string) => {
    const sent: any[] = [];
    const logs: string[] = [];
    const ethereum = {
      request: async ({ method, params }: { method: string; params?: any[] }) => {
        if (method === 'eth_requestAccounts') return [account];
        if (method === 'wallet_switchEthereumChain') return null;
        if (method === 'eth_chainId') return '0x1237';
        if (method === 'eth_sendTransaction') return (sent.push(params![0]), `0xhash${sent.length}`);
        if (method === 'eth_getTransactionReceipt') {
          const logs = params![0] === '0xhash2' ? [{ address: LOCKED.bull.agreement.toLowerCase(), topics: [AGREEMENT_CREATED_TOPIC, '0x' + (42).toString(16).padStart(64, '0')] }] : [];
          return { status: '0x1', logs };
        }
        throw new Error(`unexpected ${method}`);
      },
    };
    const con = { log: (s: string) => logs.push(s), error: (s: string) => logs.push(`ERR ${s}`) };
    await new Function('window', 'console', `return ${snippet}`)({ ethereum }, con);
    return { sent, logs: logs.join('\n') };
  };
  const wrong = await runIn('0x9999999999999999999999999999999999999999');
  assert.equal(wrong.sent.length, 0);
  assert.match(wrong.logs, /is not the payout address/);

  const ok = await runIn(PAYOUT.toUpperCase().replace('0X', '0x'));
  assert.equal(ok.sent.length, 2);
  assert.equal(ok.sent[0].to, LOCKED.usdg);
  assert.equal(ok.sent[1].to, LOCKED.bull.agreement);
  assert.equal(ok.sent[1].value, '0x' + FEE.toString(16));
  assert.match(ok.logs, /agreement id:\s+42/);
  assert.match(ok.logs, /https:\/\/timotheia\.com\/agreement\/42/);
  assert.match(ok.logs, /0xhash1[\s\S]*0xhash2/);
});

const agreement = (o: Record<string, unknown> = {}) => ({ id: '7', status: 'active', payer: PAYOUT, payee: TREASURY, asset: LOCKED.usdg, amount: '2000', expiresAt: NOW + 30 * 86400, conditions: [{ type: 'attest', target: EXECUTOR, met: false }], ...o });
const CHECK = ['--check', '7', '--treasury', TREASURY, '--payout', PAYOUT];

test('check: PASS for a bond that attachBond would accept', async () => {
  stubFetch(() => agreement());
  const { code, out } = await run([...CHECK, '--min-amount', '2000']);
  assert.equal(code, 0, out);
  assert.match(out, /^PASS\s+agreement 7/);
  assert.match(out, /AKASH_BOND_AGREEMENT_ID=7/);
  assert.match(calls[0]!.url, /\/api\/v1\/agreements\/7\?chain=robinhood$/);
});

test('check: FAIL with every reason', async () => {
  const other = '0x3333333333333333333333333333333333333333';
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ payer: other }, /payer is not the payout address/],
    [{ payee: other }, /payee is not the Attesta make-good treasury/],
    [{ asset: other }, /asset is not USDG/],
    [{ amount: '1999.999999' }, /below 2000 USDG/],
    [{ status: 'released' }, /bond is released/],
    [{ status: 'refunded' }, /bond is refunded/],
    [{ status: 'expired' }, /bond is expired/],
    [{ expiresAt: NOW + 7 * 86400 - 1 }, /expires within 7 days/],
    [{ conditions: [{ type: 'attest', target: other }] }, /arbiter is not the Attesta executor/],
    [{ conditions: [{ type: 'time', target: EXECUTOR }] }, /arbiter is not the Attesta executor/],
  ];
  for (const [o, why] of cases) {
    stubFetch(() => agreement(o));
    const { code, out } = await run([...CHECK, '--min-amount', '2000']);
    assert.equal(code, 1, out);
    assert.match(out, /^FAIL/);
    assert.match(out, why);
  }
  stubFetch(() => ({ error: 'not found' }), 404);
  const nf = await run(CHECK);
  assert.equal(nf.code, 1);
  assert.match(nf.out, /^FAIL\s+agreement 7: Timotheia GET/);
});

test('the script never touches keys, signing or sending', () => {
  const src = readFileSync(new URL('../scripts/akash-bond.ts', import.meta.url), 'utf8');
  for (const bad of [/privateKey/i, /PRIVATE_KEY/, /signTransaction/, /sendRawTransaction/, /eth_sendRawTransaction/, /viem\/accounts/, /createWalletClient/]) assert.doesNotMatch(src, bad, String(bad));
});
