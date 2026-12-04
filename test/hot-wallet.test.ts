// SIGNER_MODE=env: one hot wallet signs as the executor in live mode, with a 24 h USDG outflow cap and a
// log line plus audit row (with the job id) for every signature.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, parseAbi, type Hex } from 'viem';
import { createApp } from '../src/app.ts';
import { LOCKED } from '../src/config.ts';
import { SqliteStore } from '../src/lib/store.ts';
import { ManualClock } from '../src/lib/util.ts';
import { HotWalletSigner, usdgOutflow } from '../src/settlement/hotWallet.ts';
import { streamCalldata } from '../src/settlement/bull.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { VAULT_CFG, turnkey } from './vaultkeys.ts';

const KEY = `0x${'5a'.repeat(32)}`;
const pins = { usdg: LOCKED.usdg, stream: LOCKED.bull.stream, createStreamSelector: LOCKED.bull.createStreamSelector };
const erc20 = parseAbi(['function transfer(address,uint256)', 'function approve(address,uint256)', 'function transferFrom(address,address,uint256)']);
const OTHER = '0x1111111111111111111111111111111111111111';
const usdg = (n: number) => BigInt(Math.round(n * 1e6));
const tx = (to: string, data: string, nonce = 0, meta?: { purpose: string; jobId?: string }) => ({ to, data, value: 0n, nonce, gas: 100_000n, fees: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }, chainId: LOCKED.chainId, ...(meta ? { meta } : {}) });

function hot(maxUsdg = '500') {
  const store = new SqliteStore(':memory:');
  const clock = new ManualClock();
  const logs: string[] = [];
  const s = new HotWalletSigner(KEY, { maxUsdg, store: () => store, clock, log: (m) => logs.push(m), pins });
  return { s, store, clock, logs };
}

test('outflow: USDG transfer, approve, transferFrom from the wallet and Bull createStream count; pause/resume do not', () => {
  const me = signerFromKey(KEY).address;
  assert.equal(usdgOutflow({ to: LOCKED.usdg, data: encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [OTHER, usdg(12.5)] }) }, me, pins), usdg(12.5));
  assert.equal(usdgOutflow({ to: LOCKED.usdg, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [OTHER, usdg(3)] }) }, me, pins), usdg(3));
  assert.equal(usdgOutflow({ to: LOCKED.usdg, data: encodeFunctionData({ abi: erc20, functionName: 'transferFrom', args: [me as Hex, OTHER, usdg(7)] }) }, me, pins), usdg(7));
  assert.equal(usdgOutflow({ to: LOCKED.usdg, data: encodeFunctionData({ abi: erc20, functionName: 'transferFrom', args: [OTHER, me as Hex, usdg(7)] }) }, me, pins), 0n, 'money coming in is not outflow');
  const word = (v: string | bigint) => (typeof v === 'bigint' ? v.toString(16) : v.slice(2).toLowerCase()).padStart(64, '0');
  const create = pins.createStreamSelector + word(OTHER) + word(OTHER) + word(LOCKED.usdg) + word(usdg(40)) + word(0n);
  assert.equal(usdgOutflow({ to: LOCKED.bull.stream, data: create }, me, pins), usdg(40));
  assert.equal(usdgOutflow({ to: LOCKED.bull.stream, data: streamCalldata(LOCKED.bull.pauseSelector, '42') }, me, pins), 0n);
  assert.equal(usdgOutflow({ to: LOCKED.bull.stream, data: streamCalldata(LOCKED.bull.resumeSelector, '42') }, me, pins), 0n);
});

test('every signature is logged and audited with its job id', async () => {
  const { s, store, logs } = hot();
  const raw = await s.signTransaction(tx(LOCKED.bull.stream, streamCalldata(LOCKED.bull.pauseSelector, '42'), 3, { purpose: 'pause:42', jobId: 'job_abc' }));
  assert.match(raw, /^0x02/);
  assert.match(logs[0]!, /\[hot-wallet\] signed pause:42 job=job_abc .* nonce=3 outflow=0 USDG/);
  const a = store.auditLog({ action: 'hot_wallet.signed' });
  assert.equal(a.length, 1);
  assert.equal(a[0]!.subject, 'job_abc');
});

test('refuses a signature that would push 24 h outflow above HOT_WALLET_MAX_USDG; the window rolls', async () => {
  const { s, store, clock } = hot('500');
  const send = (n: number, nonce: number) => s.signTransaction(tx(LOCKED.usdg, encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [OTHER, usdg(n)] }), nonce, { purpose: 'payout', jobId: 'job_1' }));
  await send(400, 0);
  await send(100, 1); // exactly at the cap
  await assert.rejects(send(0.01, 2), /above HOT_WALLET_MAX_USDG=500/);
  assert.equal(store.auditLog({ action: 'hot_wallet.refused' }).length, 1);
  clock.advance(23 * 3600);
  await assert.rejects(send(1, 3), /HOT_WALLET_MAX_USDG/);
  clock.advance(3600 + 1);
  await send(300, 4);
  assert.equal(s.outflow24h(), usdg(300));
});

test('refuses ETH outright', async () => {
  const { s } = hot();
  await assert.rejects(s.signTransaction({ ...tx(OTHER, '0x'), value: 1n }), /carries ETH/);
});

const k = (b: string) => `0x${b.repeat(32)}`;
const liveCfg = (extra: Record<string, unknown>) => ({
  bullMode: 'http',
  ...VAULT_CFG,
  treasuryAddress: signerFromKey(k('41')).address,
  verifierKeys: [],
  verifierToken: 'test-verifier-token-0123456789',
  verifierUrls: ['http://seat0.internal:8081', 'http://seat1.internal:8081', 'http://seat2.internal:8081'],
  attestaSeatAddress: signerFromKey(k('21')).address,
  trustedEdge: 'cloudflare',
  blockedCountries: ['KP'],
  databaseUrl: '',
  indexerUrl: 'http://indexer.unused:42069',
  akash: { mode: 'off' },
  x402: { mode: 'off' },
  ...extra,
});

test('boot: SIGNER_MODE=env is accepted in live mode with a key, refused without one, and refused next to live x402', () => {
  assert.throws(() => createApp({ cfg: liveCfg({ signerMode: 'env', hotWalletPrivateKey: '' }) as any }), /SIGNER_MODE=env requires HOT_WALLET_PRIVATE_KEY/);
  assert.throws(() => createApp({ cfg: liveCfg({ signerMode: 'env', hotWalletPrivateKey: KEY, x402: { mode: 'http', facilitatorSigner: 'env', facilitatorKey: k('77') } }) as any }), /one key cannot run two nonce sequences/);
  // with a key the signer checks pass and boot goes on to the next requirement (Postgres)
  assert.throws(() => createApp({ cfg: liveCfg({ signerMode: 'env', hotWalletPrivateKey: KEY }) as any }), /requires DATABASE_URL/);
  // the vault path is unchanged
  assert.throws(() => createApp({ cfg: liveCfg({ executorSigner: turnkey(signerFromKey(k('11')).address) }) as any }), /requires DATABASE_URL/);
});
