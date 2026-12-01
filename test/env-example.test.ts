// .env.example is a list of setting NAMES: no values (so no secret can ever land there), and it
// must name every environment variable the server reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const example = readFileSync(join(root, '.env.example'), 'utf8');
const entries = example
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'))
  .map((l) => {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(l);
    assert.ok(m, `not a NAME= line: ${l}`);
    return { name: m[1]!, value: m[2]!.replace(/\s+#.*$/, '').trim() };
  });

test('.env.example has names only, no values', () => {
  const withValues = entries.filter((e) => e.value !== '');
  assert.deepEqual(withValues.map((e) => e.name), [], 'values must live in .env or Railway variables');
  assert.equal(new Set(entries.map((e) => e.name)).size, entries.length, 'no duplicate names');
});

test('.env.example lists every environment variable the server reads', () => {
  const read = new Set<string>();
  const scan = (dir: string) => {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, f.name);
      if (f.isDirectory()) scan(p);
      else if (f.name.endsWith('.ts')) for (const m of readFileSync(p, 'utf8').matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)) read.add(m[1]!);
    }
  };
  scan(join(root, 'src'));
  read.delete('TZ'); // set by the process itself, not configuration
  read.delete('RAILWAY_ENVIRONMENT_NAME'); // set by Railway itself, not configuration
  const listed = new Set(entries.map((e) => e.name));
  assert.deepEqual([...read].filter((n) => !listed.has(n)).sort(), [], 'add these names to .env.example');
});

test('an empty value in a copied .env falls back to the default', () => {
  const cfg = loadConfig(Object.fromEntries(entries.map((e) => [e.name, ''])) as any);
  assert.equal(cfg.port, 8787);
  assert.equal(cfg.intervalSeconds, 900);
  assert.equal(cfg.bullMode, 'fake');
  assert.equal(cfg.akash.priceBufferBps, 400);
});
