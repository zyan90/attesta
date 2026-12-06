// The worker keeps reading the executor's ETH balance: a dry wallet cannot pay for a pause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEther } from 'viem';
import { Observability } from '../src/lib/observability.ts';
import { GasMonitor, MIN_GAS_ETH } from '../src/settlement/gasMonitor.ts';
import { ChainExecutor } from '../src/settlement/executor.ts';
import { EnvHexSigner } from '../src/settlement/signerPort.ts';
import { memoryStore } from '../src/lib/store.ts';
import { FakeRpc } from './fakeRpc.ts';

const recorder = () => {
  const lines: any[] = [];
  return { lines, obs: new Observability({ write: (l) => lines.push(JSON.parse(l)) }) };
};

test('the gauge shows each executor wallet balance; a low balance logs a warning', async () => {
  const { lines, obs } = recorder();
  const bal: Record<string, bigint> = { '0xcur': parseEther('0.5'), '0xprev': parseEther('0.001') };
  const m = new GasMonitor({ wallets: [{ role: 'current', address: '0xcur' }, { role: 'previous', address: '0xprev' }], balanceWei: async (a) => bal[a]!, obs, now: () => 0 });
  await m.check();
  assert.equal(obs.read('attesta_executor_gas_eth{role="current"}').gauge, 0.5);
  assert.equal(obs.read('attesta_executor_gas_eth{role="previous"}').gauge, 0.001);
  assert.match(obs.metricsText(), /attesta_executor_gas_eth\{role="current"\} 0\.5/);
  const warns = lines.filter((l) => l.level === 'warn');
  assert.equal(warns.length, 1, 'only the low wallet warns');
  assert.match(warns[0].msg, /^executor gas low: the previous executor holds 0\.001 ETH/);
  assert.equal(warns[0].min_eth, MIN_GAS_ETH);
});

test('an unreadable balance sets -1 and warns, without throwing', async () => {
  const { lines, obs } = recorder();
  const m = new GasMonitor({ wallets: [{ role: 'current', address: '0xcur' }], balanceWei: async () => { throw new Error('RPC 503\nstack'); }, obs, now: () => 0 });
  await m.check();
  assert.equal(obs.read('attesta_executor_gas_eth{role="current"}').gauge, -1);
  assert.equal(lines.filter((l) => l.level === 'warn').length, 1);
  assert.equal(lines[0].error, 'RPC 503');
});

test('balances are read at most every 5 minutes', async () => {
  const { obs } = recorder();
  let now = 0;
  let reads = 0;
  const m = new GasMonitor({ wallets: [{ role: 'current', address: '0xcur' }], balanceWei: async () => (reads++, parseEther('1')), obs, now: () => now });
  await m.maybeCheck();
  now += 299_000;
  await m.maybeCheck();
  assert.equal(reads, 1, 'not again within 5 min');
  now += 1_000;
  await m.maybeCheck();
  assert.equal(reads, 2);
});

test('the chain executor names its current and previous wallets for the monitor', () => {
  const cur = new EnvHexSigner('0x' + '5b'.repeat(32));
  const prev = new EnvHexSigner('0x' + '6c'.repeat(32));
  const ex = new ChainExecutor({ current: cur, previous: prev }, {} as any, memoryStore(), { rpc: new FakeRpc(() => 0, () => null) });
  assert.deepEqual(ex.gasWallets(), [{ role: 'current', address: cur.address }, { role: 'previous', address: prev.address }]);
});
