// The OFAC SDN wallet list (src/trust/ofac.ts), by hand.
//   node scripts/sanctions/update-list.ts            download + parse only: prints count and sha256 (CI runs this daily)
//   node scripts/sanctions/update-list.ts --save     also store it in the configured database (DATABASE_URL)
// The worker refreshes the stored list daily on its own; --save is for a first boot or an emergency refresh.
process.env.TZ = 'UTC';
import { loadConfig } from '../../src/config.ts';
import { openStore } from '../../src/lib/store.ts';
import { fetchOfacList, refreshOfacList } from '../../src/trust/ofac.ts';

const cfg = loadConfig();
try {
  if (process.argv.includes('--save')) {
    const store = openStore({ ...(cfg.databaseUrl ? { databaseUrl: cfg.databaseUrl } : {}), sqlitePath: cfg.dbPath });
    try {
      const l = await refreshOfacList(store, { url: cfg.sanctionsListUrl });
      console.log(`stored ${l.addresses.length} EVM addresses from ${new URL(l.source).host} in ${store.kind} (sha256 ${l.sha256}, fetched ${new Date(l.fetchedAt).toISOString()})`);
    } finally {
      store.close();
    }
  } else {
    const l = await fetchOfacList({ url: cfg.sanctionsListUrl });
    console.log(`OK ${l.addresses.length} EVM addresses from ${new URL(l.source).host} (sha256 ${l.sha256}, fetched ${new Date(l.fetchedAt).toISOString()})`);
  }
} catch (e) {
  console.error(`FAIL ${(e as Error).message}`);
  process.exit(1);
}
