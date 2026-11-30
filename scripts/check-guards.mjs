// Fails CI if the repo drifts from locked decisions that are cheap to check mechanically.
// See DECISIONS.md. Extend as code lands (pin drift, GPL scan, etc.).
import fs from 'node:fs';

const errors = [];
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// D-04: source stays proprietary until a decision changes it.
const license = read('LICENSE');
if (/Apache License|MIT License|Permission is hereby granted|GNU GENERAL PUBLIC LICENSE/i.test(license)) {
  errors.push('LICENSE looks like an open-source license; DECISIONS.md D-04 says closed/proprietary.');
}
if (JSON.parse(read('package.json')).license !== 'UNLICENSED') errors.push('package.json license must be UNLICENSED.');

// Locked parameters in config.
const cfg = JSON.parse(read('config/defaults.json')).locked;
const expect = (cond, msg) => { if (!cond) errors.push(msg); };
expect(cfg.chain_id === 4663, 'chain_id must be 4663 (L-01).');
expect(cfg.pay_asset === 'usdg', 'pay_asset must be usdg (L-01, L-06).');
expect(JSON.stringify(cfg.skus) === '["H100","H200"]', 'skus must be H100 and H200 only (L-07).');
expect(JSON.stringify(cfg.trust_classes) === '["aggregated","bonded_attested","confidential"]', 'trust classes changed (L-11).');
expect(cfg.take_rate_bps.default === 500 && cfg.take_rate_bps.bonded_attested_direct === 300, 'take rate changed (L-05).');
expect(cfg.max_job_usdg === '1000', 'job cap must be 1000 USDG (L-12).');
expect(cfg.verifier_panel.size === 3 && cfg.verifier_panel.threshold === 2, 'panel must be 2-of-3 (L-13).');

// RunPod must stay off by default until consent exists.
expect(/RUNPOD_LISTING_ENABLED=false/.test(read('.env.example')), 'RUNPOD_LISTING_ENABLED must default to false (L-09).');

if (errors.length) {
  console.error('Guard check failed:\n- ' + errors.join('\n- '));
  process.exit(1);
}
console.log('Guard check passed.');
