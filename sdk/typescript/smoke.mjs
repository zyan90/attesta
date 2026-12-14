// Checks the built package: it imports by name, exports the client, and its version matches the user agent.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient, AttestaError, SDK_VERSION } from '@attesta/sdk';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
assert.equal(typeof createClient, 'function');
assert.equal(typeof AttestaError, 'function');
let ua = '';
const c = createClient({ baseUrl: 'https://api.example', fetch: async (_u, init) => { ua = new Headers(init?.headers).get('user-agent') ?? ''; return new Response('{"skus":[]}', { status: 200 }); } });
assert.deepEqual(await c.skus.list(), { skus: [] });
assert.equal(typeof c.config.get, 'function');
assert.equal(SDK_VERSION, pkg.version, 'SDK_VERSION matches package.json');
assert.equal(ua, `attesta-sdk/ts/${pkg.version}`);
assert.ok(readFileSync(new URL('./dist/client.d.ts', import.meta.url), 'utf8').includes('createClient'), 'types shipped');
console.log(`@attesta/sdk ${pkg.version} ok${ua ? ` (user-agent ${ua})` : ''}`);
