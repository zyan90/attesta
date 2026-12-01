// USDG on Robinhood Chain is an upgradeable proxy (ERC-1967 implementation slot, no admin or beacon
// slot: UUPS-style). An upgrade can change how the token behaves (transfers, allowances, pausing,
// blocklists), so the implementation behind the pinned USDG address is pinned too, by address and by
// the keccak256 of its code, read 2026-12-01 UTC. A change is a product decision: review the new
// implementation, then repin. Preflight and CI (daily) refuse a drift; nothing here moves funds.
import { createPublicClient, http, keccak256, type Hex } from 'viem';

export const ERC1967_IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

/** Pinned on mainnet (chain 4663). The testnet USDG is Attesta's own test token, not a proxy. */
export const USDG_PINS = {
  proxy: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
  proxyCodeHash: '0x864cc9ad53b338b82da1f7cab85ab0b3d5c8861acb422b6fec63cf36234f36a6',
  implementation: '0x68184c449e1a8f34fa18d289737129fd27b66f8f',
  implementationCodeHash: '0x3a551ac5c744af57e68a1d1431ac403c0f516ffd7d224a75746aee11fc4f3baf',
} as const;

export interface UsdgReader {
  storageAt(address: string, slot: string): Promise<string | undefined>;
  code(address: string): Promise<string | undefined>;
}

export function viemUsdgReader(rpcUrl: string): UsdgReader {
  const c = createPublicClient({ transport: http(rpcUrl) });
  return {
    storageAt: (address, slot) => c.getStorageAt({ address: address as Hex, slot: slot as Hex }),
    code: (address) => c.getCode({ address: address as Hex }),
  };
}

export interface UsdgCheck {
  ok: boolean;
  implementation: string | null;
  problems: string[];
}

/** Compare the live USDG proxy and implementation with the pins. */
export async function checkUsdgImplementation(r: UsdgReader, pins: typeof USDG_PINS = USDG_PINS): Promise<UsdgCheck> {
  const problems: string[] = [];
  const word = (await r.storageAt(pins.proxy, ERC1967_IMPLEMENTATION_SLOT)) ?? '0x';
  const implementation = /^0x[0-9a-fA-F]{64}$/.test(word) ? `0x${word.slice(26).toLowerCase()}` : null;
  const proxyCode = await r.code(pins.proxy);
  if (!proxyCode || proxyCode === '0x') problems.push('the USDG proxy has no code');
  else if (keccak256(proxyCode as Hex) !== pins.proxyCodeHash) problems.push('the USDG proxy code changed');
  if (!implementation || /^0x0{40}$/.test(implementation)) problems.push('the USDG implementation slot is empty or unreadable');
  else if (implementation !== pins.implementation.toLowerCase()) problems.push(`USDG was upgraded: implementation is ${implementation}, pinned ${pins.implementation}`);
  else {
    const code = await r.code(implementation);
    if (!code || code === '0x') problems.push('the pinned USDG implementation has no code');
    else if (keccak256(code as Hex) !== pins.implementationCodeHash) problems.push('the pinned USDG implementation code changed');
  }
  return { ok: problems.length === 0, implementation, problems };
}
