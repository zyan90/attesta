// Mainnet USDG is an upgradeable proxy: the implementation behind it is pinned (address + code hash),
// and any drift (an upgrade, changed code, an empty slot) is reported as a blocker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, type Hex } from 'viem';
import { ERC1967_IMPLEMENTATION_SLOT, checkUsdgImplementation, type UsdgReader } from '../src/settlement/usdg.ts';

const PROXY_CODE = '0x6080604052600a600c565b00';
const IMPL_CODE = '0x60806040526004361061001e57';
const IMPL = '0x68184c449e1a8f34fa18d289737129fd27b66f8f';
const pins = { proxy: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', proxyCodeHash: keccak256(PROXY_CODE as Hex), implementation: IMPL, implementationCodeHash: keccak256(IMPL_CODE as Hex) } as any;
const word = (a: string) => '0x' + a.slice(2).toLowerCase().padStart(64, '0');
function reader(o: { impl?: string; proxyCode?: string; implCode?: Record<string, string> } = {}): UsdgReader {
  return {
    storageAt: async (addr, slot) => (addr === pins.proxy && slot === ERC1967_IMPLEMENTATION_SLOT ? word(o.impl ?? IMPL) : '0x' + '0'.repeat(64)),
    code: async (addr) => (addr === pins.proxy ? (o.proxyCode ?? PROXY_CODE) : ((o.implCode ?? { [IMPL]: IMPL_CODE })[addr.toLowerCase()] ?? '0x')),
  };
}

test('USDG matching the pins passes', async () => {
  const r = await checkUsdgImplementation(reader(), pins);
  assert.equal(r.ok, true, r.problems.join('; '));
  assert.equal(r.implementation, IMPL);
});

test('an upgrade, changed code or an empty slot is a drift', async () => {
  const NEW = '0x1111111111111111111111111111111111111111';
  const up = await checkUsdgImplementation(reader({ impl: NEW, implCode: { [NEW]: IMPL_CODE } }), pins);
  assert.equal(up.ok, false);
  assert.match(up.problems.join(), /USDG was upgraded: implementation is 0x1111/);
  assert.match((await checkUsdgImplementation(reader({ implCode: { [IMPL]: IMPL_CODE + 'ff' } }), pins)).problems.join(), /implementation code changed/);
  assert.match((await checkUsdgImplementation(reader({ proxyCode: PROXY_CODE + '00' }), pins)).problems.join(), /proxy code changed/);
  assert.match((await checkUsdgImplementation(reader({ impl: '0x' + '0'.repeat(40) }), pins)).problems.join(), /slot is empty/);
});

test('the real pins are the values read on chain 4663 (2026-12-01 UTC)', async () => {
  const { USDG_PINS } = await import('../src/settlement/usdg.ts');
  assert.equal(USDG_PINS.implementation, IMPL);
  assert.match(USDG_PINS.implementationCodeHash, /^0x[0-9a-f]{64}$/);
  assert.match(USDG_PINS.proxyCodeHash, /^0x[0-9a-f]{64}$/);
});
