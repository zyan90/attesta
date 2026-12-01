// VERIFIER_TOKEN is required in live mode: a seat signs a verdict on whatever evidence it is sent, so only
// the API (holding the shared token) may ask it. The API refuses to boot without one, and so does a seat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { VAULT_CFG, turnkey } from './vaultkeys.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const k = (b: string) => `0x${b.repeat(32)}`;
const live = (verifierToken: string) =>
  createApp({
    dbPath: ':memory:',
    cfg: { bullMode: 'http', executorSigner: turnkey(signerFromKey(k('11')).address), ...VAULT_CFG, databaseUrl: 'postgres://unused@localhost/x', indexerUrl: 'http://indexer.unused:42069', treasuryAddress: signerFromKey(k('41')).address, verifierKeys: [], verifierToken, verifierUrls: ['http://s0:1', 'http://s1:1', 'http://s2:1'], attestaSeatAddress: signerFromKey(k('21')).address, trustedEdge: 'cloudflare', blockedCountries: ['KP'], akash: { mode: 'off' }, x402: { mode: 'off' } } as any,
  });

test('live boot refuses a missing or short VERIFIER_TOKEN', () => {
  assert.throws(() => live(''), /requires VERIFIER_TOKEN/);
  assert.throws(() => live('short-token'), /requires VERIFIER_TOKEN/);
  const app = live('a-long-random-verifier-token-0123');
  app.store.close();
  assert.throws(() => loadConfig({ VERIFIER_TOKEN: 'short' } as any), /VERIFIER_TOKEN must be at least 24 characters/);
});

test('a seat refuses to start without VERIFIER_TOKEN (unless explicitly local-only)', () => {
  const env = { ...process.env, VERIFIER_SEAT: '1', VERIFIER_PRIVATE_KEY: k('61'), PORT: '0', VERIFIER_TOKEN: '', VERIFIER_ALLOW_NO_TOKEN: '' };
  const r = spawnSync(process.execPath, ['daemons/verifier.ts'], { cwd: root, encoding: 'utf8', env, timeout: 30_000 });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /VERIFIER_TOKEN is required/);
  assert.doesNotMatch(`${r.stdout}${r.stderr}`, new RegExp('61'.repeat(32)), 'the key is never printed');
});
