// Operator tool for credit payouts. It never signs or sends anything: you send USDG from the treasury
// yourself (the Safe), then record that transfer here once it is mined.
//
//   npm run credits -- list                                  open credits, grouped by wallet
//   npm run credits -- mark-paid --wallet 0x… --tx 0x… [--credit cr_…,cr_…]
//
// mark-paid reads the transaction from ROBINHOOD_RPC_URL and records it only if it moved at least the
// open credits' total in USDG from TREASURY_ADDRESS to that wallet, and was never recorded before.
// Run it with the API's environment (e.g. `railway run npm run credits -- list`) so it opens the same database.
import { fileURLToPath } from 'node:url';
import { LOCKED, loadConfig } from '../src/config.ts';
import { openStore } from '../src/lib/store.ts';
import { fromRaw, sum, toRaw } from '../src/lib/money.ts';
import { isAddress } from '../src/lib/util.ts';
import { markCreditsPaid, openCredits, viemPayoutReader, type PayoutReader } from '../src/settlement/creditPayout.ts';
import type { Store } from '../src/lib/store.ts';

const USAGE = `usage:
  npm run credits -- list
  npm run credits -- mark-paid --wallet 0x… --tx 0x… [--credit cr_…,cr_…]`;

export function listText(store: Store): string {
  const open = openCredits(store);
  if (!open.length) return 'no open credits';
  const byWallet = new Map<string, typeof open>();
  for (const c of open) byWallet.set(c.wallet.toLowerCase(), [...(byWallet.get(c.wallet.toLowerCase()) ?? []), c]);
  const lines: string[] = [];
  for (const [wallet, cs] of byWallet) {
    lines.push(`${wallet}  owed ${fromRaw(sum(...cs.map((c) => toRaw(c.amountUsdg))))} USDG`);
    for (const c of cs) lines.push(`  ${c.id}  ${c.amountUsdg} USDG  job ${c.jobId}  ${new Date(c.createdAt).toISOString()}  ${c.reason}`);
  }
  lines.push(`total owed ${fromRaw(sum(...open.map((c) => toRaw(c.amountUsdg))))} USDG to ${byWallet.size} wallet(s)`);
  return lines.join('\n');
}

export async function main(argv: string[], deps: { store?: Store; reader?: PayoutReader; treasury?: string; now?: () => number } = {}): Promise<{ code: number; out: string }> {
  const [cmd, ...rest] = argv;
  const args: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) return { code: 2, out: USAGE };
    args[rest[i]!.slice(2)] = rest[i + 1]!;
  }
  const cfg = deps.store && deps.treasury ? null : loadConfig();
  const store = deps.store ?? openStore({ ...(cfg!.databaseUrl ? { databaseUrl: cfg!.databaseUrl } : {}), sqlitePath: cfg!.dbPath });
  try {
    if (cmd === 'list') return { code: 0, out: listText(store) };
    if (cmd === 'mark-paid') {
      if (!isAddress(args.wallet) || !args.tx) return { code: 2, out: USAGE };
      const r = await markCreditsPaid(store, deps.reader ?? viemPayoutReader(cfg!.rpcUrl), {
        usdg: LOCKED.usdg,
        treasury: deps.treasury ?? cfg!.treasuryAddress,
        wallet: args.wallet!,
        tx: args.tx,
        ...(args.credit ? { creditIds: args.credit.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
        now: (deps.now ?? Date.now)(),
      });
      return { code: 0, out: `PAID  ${r.credits.length} credit(s), ${r.owed_usdg} USDG owed, ${r.transferred_usdg} USDG transferred to ${r.wallet} in ${r.tx}` };
    }
    return { code: 2, out: USAGE };
  } catch (e) {
    return { code: 1, out: `FAIL  ${(e as Error).message}` };
  } finally {
    if (!deps.store) store.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = await main(process.argv.slice(2));
  console.log(r.out);
  process.exit(r.code);
}
