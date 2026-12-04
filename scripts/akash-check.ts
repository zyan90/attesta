// Read-only check against the live Akash Console API (public endpoints, no API key):
// which audited H100/H200 capacity Attesta would list, at what price, and the bid cap it would set.
// With ENABLE_TEST_SKU=1 the RTX4090 test GPU is checked too.
//   npm run akash:check            (optionally AKASH_ACT_USD=... to see the uact cap)
import { LOCKED, loadConfig } from '../src/config.ts';
import { HttpAkash } from '../src/adapters/akash/client.ts';
import { AKASH_GPU } from '../src/adapters/akash/sdl.ts';

const cfg = loadConfig().akash;
const client = new HttpAkash(cfg.apiBase, cfg.apiKey);
const [provs, prices, bph] = await Promise.all([client.providers(), client.gpuPrices(), client.blocksPerHour()]);
const eligible = provs.filter(
  (p) => p.isOnline && p.isAudited && p.uptime7d >= cfg.minUptime7d && (!cfg.allowlist.length || cfg.allowlist.includes(p.owner)) && (!cfg.auditors.length || (p.attributes ?? []).some((a) => a.auditedBy.some((x) => cfg.auditors.includes(x)))),
);
console.log(`providers: ${provs.length} total, ${eligible.length} pass Attesta's audit/uptime rules`);
console.log(`blocks per hour (measured): ${bph.toFixed(1)}`);
for (const sku of LOCKED.skus) {
  const g = AKASH_GPU[sku]!;
  const price = prices.find((x) => x.vendor === 'nvidia' && x.model === g.model);
  const hosts = eligible.filter((p) => p.gpuModels.some((m) => m.model === g.model));
  const avail = hosts.map((p) => p.stats.gpu.available);
  console.log(`\n${sku}: ${hosts.length} eligible hosts, ${avail.reduce((a, b) => a + b, 0)} GPUs free (largest block ${avail.length ? Math.max(...avail) : 0})`);
  for (const h of hosts) console.log(`  ${h.owner}  free ${h.stats.gpu.available}/${h.stats.gpu.total}  uptime7d ${h.uptime7d.toFixed(3)}  ${h.ipRegion ?? ''}`);
  if (!price) {
    console.log('  no market price published -> not listed');
    continue;
  }
  const net = (price.price.max * (10_000 + cfg.priceBufferBps)) / 10_000;
  console.log(`  Akash market USD/GPU-h: min ${price.price.min} med ${price.price.med} max ${price.price.max}`);
  console.log(`  Attesta net price: ${net.toFixed(4)} USDG/GPU-h, buyer pays ${(net * 1.05).toFixed(4)} with the 5% take`);
  if (cfg.actUsd) console.log(`  bid cap for 1 GPU: ${Math.floor(((net / cfg.actUsd) * 1e6) / bph)} uact/block (at ${cfg.actUsd} USD/ACT)`);
}
