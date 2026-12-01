// Is mainnet USDG still the token Attesta was built against? (proxy + implementation, src/settlement/usdg.ts)
//   node scripts/check-usdg.ts          read-only; exit 1 on any drift (CI runs this daily)
import { NETWORKS } from '../src/config.ts';
import { checkUsdgImplementation, USDG_PINS, viemUsdgReader } from '../src/settlement/usdg.ts';

const rpc = process.env.ROBINHOOD_MAINNET_RPC_URL || NETWORKS.robinhood.rpc;
try {
  const r = await checkUsdgImplementation(viemUsdgReader(rpc));
  if (r.ok) console.log(`PASS  USDG ${USDG_PINS.proxy} -> implementation ${r.implementation} (code hashes match the pins)`);
  else {
    for (const p of r.problems) console.log(`FAIL  ${p}`);
    console.log('A USDG upgrade is a product decision: review the new implementation before repinning (src/settlement/usdg.ts).');
    process.exit(1);
  }
} catch (e) {
  console.log(`FAIL  could not read USDG on chain 4663: ${(e as Error).message.split(String.fromCharCode(10))[0]}`);
  process.exit(1);
}
