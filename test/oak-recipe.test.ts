// The Oak recipe package (integrations/oak-recipe): every recipe passes Oak's oak-recipe/v1 schema and
// package rules, is a read on the deployed AttestaRegistry, and matches what build.ts generates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import Ajv from 'ajv';
import { addressesFor } from '@attesta/contracts';
import { build } from '../scripts/oak-recipes.ts';

const dir = fileURLToPath(new URL('../integrations/oak-recipe/', import.meta.url));

test('oak recipes: valid oak-recipe/v1, read-only, generated from the deployed registry ABI', () => {
  const ajv = new (Ajv as any)({ allErrors: true, strict: false });
  ajv.addFormat('eip55', (s: string) => {
    try {
      return getAddress(s) === s;
    } catch {
      return false;
    }
  });
  const validate = ajv.compile(JSON.parse(readFileSync(dir + 'recipe.schema.json', 'utf8')));
  const files = readdirSync(dir + 'recipes');
  const built = build();
  assert.equal(files.length, built.length);
  const pkg = JSON.parse(readFileSync(dir + 'package.json', 'utf8'));
  assert.equal(pkg.oakProject, 'attesta');
  assert.ok(statSync(dir + 'package.json').size <= 64 * 1024);
  for (const r of built) {
    const file = `${r.name}.recipe.json`;
    assert.ok(files.includes(file), file);
    const onDisk = JSON.parse(readFileSync(dir + 'recipes/' + file, 'utf8'));
    assert.deepEqual(onDisk, JSON.parse(JSON.stringify(r)), `${file} is up to date (node scripts/oak-recipes.ts)`);
    assert.ok(validate(onDisk), `${file}: ${JSON.stringify(validate.errors)}`);
    assert.ok(statSync(dir + 'recipes/' + file).size <= 64 * 1024);
    assert.equal(onDisk.project, pkg.oakProject);
    assert.equal(onDisk.kind, 'read');
    assert.ok(['view', 'pure'].includes(onDisk.function.stateMutability));
    assert.equal(onDisk.approve, undefined);
    assert.equal(onDisk.value, undefined);
    assert.equal(onDisk.contract, getAddress(addressesFor(4663).registry));
    assert.deepEqual(onDisk.inputs.map((i: any) => [i.name, i.type]), onDisk.function.inputs.map((i: any) => [i.name, i.type]), `${file}: inputs match the function by position and type`);
  }
});
