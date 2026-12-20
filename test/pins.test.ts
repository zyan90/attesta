// CI's Bull pin check (node scripts/preflight.ts --pins), run here against the saved trust fixture:
// it passes on the snapshot of Bull's /api/v1/trust, fails on any contract address drift, and warns on
// an SDK hash drift (Attesta does not run the SDK),
// without printing anything secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCKED } from '../src/config.ts';
import { trustPinDrift } from '../src/settlement/bull.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = JSON.parse(readFileSync(join(root, 'test/fixtures/bull-trust.json'), 'utf8'));
const SECRET = '0x' + '7e'.repeat(32);

function pins(doc: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'attesta-pins-'));
  const file = join(dir, 'trust.json');
  writeFileSync(file, JSON.stringify(doc));
  try {
    // a secret in the environment must never reach the output
    const r = spawnSync(process.execPath, ['scripts/preflight.ts', '--pins', '--trust-file', file], { cwd: root, encoding: 'utf8', env: { ...process.env, EXECUTOR_PRIVATE_KEY: SECRET, DATABASE_URL: 'postgres://u:supersecretpw@h:5432/x', BULL_API_BASE: 'http://127.0.0.1:9' } });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const clone = () => JSON.parse(JSON.stringify(fixture));

test('the saved trust fixture matches LOCKED (the pin check passes)', () => {
  assert.deepEqual(trustPinDrift(fixture).drift, []);
  assert.equal(trustPinDrift(fixture).sdkMatches, true);
  const r = pins(fixture);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /PASS\s+Timotheia contract pins/);
  assert.match(r.out, /PASS\s+Timotheia SDK hash/);
});

test('the pin check fails on a wrong fixture address', () => {
  const doc = clone();
  doc.chains[0].contracts.stream = '0x1111111111111111111111111111111111111111';
  const r = pins(doc);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /FAIL\s+Timotheia contract pins\s+stream: pinned 0x80ad26c3/);
  const agr = clone();
  agr.chains[0].contracts.agreement = '0x2222222222222222222222222222222222222222';
  assert.equal(pins(agr).code, 1);
});

test('an SDK-only change is a warning; a missing chain or an unreadable document fails', () => {
  // Attesta never runs Bull's SDK: a new SDK hash is reported for review but does not block
  const sdk = clone();
  sdk.sdk.sha256 = 'f'.repeat(64);
  const r = pins(sdk);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /WARN\s+Timotheia SDK hash\s+Timotheia serves f{64}/);
  assert.match(r.out, /PASS\s+Timotheia contract pins/);
  // a contract change on top still blocks
  const both = clone();
  both.sdk.sha256 = 'f'.repeat(64);
  both.chains[0].contracts.stream = '0x1111111111111111111111111111111111111111';
  assert.equal(pins(both).code, 1);
  const nochain = clone();
  nochain.chains = [];
  assert.match(pins(nochain).out, /FAIL\s+Timotheia contract pins\s+chain 4663 is not listed/);
  const broken = pins('not json' as unknown);
  assert.equal(broken.code, 1);
});

test('pin check output carries no secrets', () => {
  const r = pins(fixture);
  for (const s of [SECRET.slice(2), 'supersecretpw']) assert.ok(!r.out.includes(s), s);
  const drift = clone();
  drift.chains[0].contracts.escrow = '0x3333333333333333333333333333333333333333';
  const d = pins(drift);
  assert.ok(d.out.includes(LOCKED.bull.escrow), 'a drift names the public addresses');
  for (const s of [SECRET.slice(2), 'supersecretpw']) assert.ok(!d.out.includes(s), s);
});
