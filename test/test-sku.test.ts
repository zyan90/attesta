// ENABLE_TEST_SKU is read once at start-up, so test/test-sku.cases.ts runs in its own process per mode:
// unset (H100 and H200 only, exactly as before) and "1" (RTX4090 added). Preflight prints its WARN only when on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function runCases(value: string | undefined) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // run the child as its own test run, not as part of this one
  if (value === undefined) delete env.ENABLE_TEST_SKU;
  else env.ENABLE_TEST_SKU = value;
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'test/test-sku.cases.ts'], { cwd: root, env, encoding: 'utf8', timeout: 300_000 });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, out.split('\n').filter((l) => /not ok|error|expected|actual|Error/.test(l)).slice(0, 40).join('\n') || out.slice(-4000));
  return out;
}

test('ENABLE_TEST_SKU unset: H100 and H200 only, everywhere', () => {
  const out = runCases(undefined);
  assert.match(out, /mode: ENABLE_TEST_SKU=\(unset\) -> off/);
});

test('ENABLE_TEST_SKU=0: still off (only "1" turns it on)', () => {
  assert.match(runCases('0'), /-> off/);
});

test('ENABLE_TEST_SKU=1: RTX4090 is listed, quoted, rented on Akash and named on the receipt', () => {
  const out = runCases('1');
  assert.match(out, /-> on/);
  assert.match(out, /ok \d+ - Akash rental on RTX4090/);
  assert.doesNotMatch(out, /# SKIP/);
});

test('preflight warns "test GPU RTX4090 enabled" only when ENABLE_TEST_SKU=1', () => {
  const run = (v: string | undefined) => {
    const env: Record<string, string | undefined> = { ...process.env, BULL_MODE: 'fake', X402_MODE: 'off', ROBINHOOD_RPC_URL: 'http://127.0.0.1:9', BULL_API_BASE: 'http://127.0.0.1:9', SANCTIONS_LIST_URL: 'http://127.0.0.1:9/SDN.CSV', DATABASE_URL: '', INDEXER_URL: '' };
    if (v === undefined) delete env.ENABLE_TEST_SKU;
    else env.ENABLE_TEST_SKU = v;
    const r = spawnSync(process.execPath, ['scripts/preflight.ts'], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
    return `${r.stdout}${r.stderr}`;
  };
  assert.match(run('1'), /WARN\s+test GPU\s+test GPU RTX4090 enabled/);
  assert.doesNotMatch(run(undefined), /RTX4090/);
});
