// Postgres store: the same interface as SQLite, advisory locks across instances, and the one-shot
// SQLite migrator. Needs TEST_DATABASE_URL (CI runs a Postgres service); skipped without it.
// The rest of the suite also runs on Postgres when TEST_DATABASE_URL is set (throwaway schemas).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createApp } from '../src/app.ts';
import { SqliteStore } from '../src/lib/store.ts';
import { PostgresStore } from '../src/lib/store.postgres.ts';
import { signerFromKey } from '../src/trust/signing.ts';
import { VAULT_CFG, turnkey } from './vaultkeys.ts';
import { migrateSqliteToPostgres } from '../scripts/migrate-sqlite.ts';
import { world } from './helpers.ts';

const URL_ = process.env.TEST_DATABASE_URL;
const skip = URL_ ? false : 'set TEST_DATABASE_URL to run the Postgres tests';
const schemaName = () => `t_${randomBytes(6).toString('hex')}`;

test('http boot refuses to start without DATABASE_URL', () => {
  const k = (b: string) => `0x${b.repeat(32)}`;
  assert.throws(
    () =>
      createApp({
        cfg: { bullMode: 'http', executorSigner: turnkey(signerFromKey(k('11')).address), ...VAULT_CFG, treasuryAddress: signerFromKey(k('41')).address, verifierKeys: [], verifierToken: 'test-verifier-token-0123456789', verifierUrls: ['http://seat0.internal:8081', 'http://seat1.internal:8081', 'http://seat2.internal:8081'], attestaSeatAddress: signerFromKey(k('21')).address, sanctionsYenteUrl: 'https://yente.example', trustedEdge: 'cloudflare', blockedCountries: ['KP'], databaseUrl: '', indexerUrl: 'http://indexer.unused:42069', akash: { mode: 'off' }, x402: { mode: 'off' } } as any,
      }),
    /BULL_MODE=http requires DATABASE_URL \(Postgres\)/,
  );
});

test('Postgres store: same documents, ordering and audit log as SQLite', { skip }, () => {
  const s = new PostgresStore(URL_!, { schema: schemaName(), dropSchemaOnClose: true });
  try {
    assert.equal(s.kind, 'postgres');
    s.put('jobs', { id: 'a', n: 1, big: '123456789012345678901234567890' });
    s.put('jobs', { id: 'b', n: 2 });
    s.put('jobs', { id: 'a', n: 3, big: '123456789012345678901234567890' });
    assert.deepEqual(s.get('jobs', 'a'), { id: 'a', n: 3, big: '123456789012345678901234567890' });
    assert.equal(s.get('jobs', 'zzz'), undefined);
    assert.deepEqual(s.list<{ id: string }>('jobs').map((d) => d.id).sort(), ['a', 'b']);
    assert.deepEqual(s.list<{ id: string; n: number }>('jobs', (d) => d.n > 2).map((d) => d.id), ['a']);
    s.delete('jobs', 'b');
    assert.equal(s.get('jobs', 'b'), undefined);
    s.audit('executor', 'stream.pause', 'job1', { tx: '0xabc' });
    s.audit('panel', 'vote', 'job1', null);
    assert.deepEqual(s.auditLog({ action: 'stream.pause' }).map((r) => r.payload), [{ tx: '0xabc' }]);
    assert.equal(s.auditLog({ subject: 'job1' }).length, 2);
    assert.throws(() => s.tx(() => (s.put('jobs', { id: 'c' }), assert.fail('boom'))));
    assert.equal(s.get('jobs', 'c'), undefined, 'rolled back');
    s.tx(() => s.put('jobs', { id: 'd' }));
    assert.ok(s.get('jobs', 'd'));
  } finally {
    s.close();
  }
});

test('advisory locks are exclusive across instances and released on unlock or disconnect', { skip }, () => {
  const schema = schemaName();
  const a = new PostgresStore(URL_!, { schema });
  const b = new PostgresStore(URL_!, { schema, dropSchemaOnClose: true });
  try {
    assert.equal(a.tryLock('job:j1'), true);
    assert.equal(b.tryLock('job:j1'), false, 'the other instance must wait');
    assert.equal(b.tryLock('job:j2'), true, 'different keys do not block');
    a.unlock('job:j1');
    assert.equal(b.tryLock('job:j1'), true);
    b.unlock('job:j1');
    assert.equal(a.tryLock('node:p1:n1'), true);
    a.close(); // a crashed instance releases its locks with its session
    assert.equal(b.tryLock('node:p1:n1'), true);
  } finally {
    a.close();
    b.close();
  }
});

test('two instances on one database cannot double-book one GPU: a launch waits for the other instance and re-reads', { skip }, async () => {
  const schema = schemaName();
  const w = await world({}, { store: new PostgresStore(URL_!, { schema }) });
  // a second instance on the same database (its own Postgres session)
  const other = new PostgresStore(URL_!, { schema, dropSchemaOnClose: true });
  try {
    const prov = await w.addProvider();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    // the other instance is mid-launch on the same node: it holds the node lock
    const key = `node:${prov.id}:${prov.nodeId}`;
    assert.equal(other.tryLock(key), true);
    let settled = false;
    const launching = w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id }).finally(() => (settled = true));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(settled, false, 'the launch waits while another instance holds the node');
    // the other instance books the node, then releases the lock
    const doc = other.get<any>('providers', prov.id)!;
    doc.nodes.find((n: any) => n.nodeId === prov.nodeId).busyJobId = 'job_other_instance';
    other.put('providers', doc);
    other.unlock(key);
    await assert.rejects(launching, (e: any) => e.code === 'inventory_unavailable');
    assert.equal(w.app.market.d.store.get<any>('providers', prov.id)!.nodes[0].busyJobId, 'job_other_instance', 'not double-booked');
  } finally {
    await w.close();
    other.close();
  }
});

test('the migrator copies attesta.db into Postgres once', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'attesta-mig-'));
  const file = join(dir, 'attesta.db');
  const schema = schemaName();
  try {
    const src = new SqliteStore(file);
    src.put('jobs', { id: 'job_fixture', state: 'streaming', buyer: '0xabc', authorizedUsdg: '12.36' });
    src.put('providers', { id: 'prov_fixture', listed: true });
    src.audit('executor', 'stream.pause', 'job_fixture', { tx: '0xfeed' });
    src.close();
    const r = await migrateSqliteToPostgres(file, URL_!, { schema });
    assert.deepEqual(r, { docs: 2, audit: 1 });
    const dst = new PostgresStore(URL_!, { schema });
    try {
      assert.deepEqual(dst.get('jobs', 'job_fixture'), { id: 'job_fixture', state: 'streaming', buyer: '0xabc', authorizedUsdg: '12.36' });
      assert.deepEqual(dst.get('providers', 'prov_fixture'), { id: 'prov_fixture', listed: true });
      assert.deepEqual(dst.auditLog({ action: 'stream.pause' }).map((x) => [x.subject, x.payload]), [['job_fixture', { tx: '0xfeed' }]]);
      assert.match((dst.get<{ at_utc: string }>('_meta', 'sqlite_migration'))!.at_utc, /Z$/);
    } finally {
      dst.close();
    }
    await assert.rejects(migrateSqliteToPostgres(file, URL_!, { schema }), /already migrated/);
  } finally {
    const c = new pg.Client({ connectionString: URL_ });
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await c.end();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the migrator refuses a database that already has documents', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'attesta-mig-'));
  const file = join(dir, 'attesta.db');
  const schema = schemaName();
  const dst = new PostgresStore(URL_!, { schema, dropSchemaOnClose: true });
  try {
    const src = new SqliteStore(file);
    src.put('jobs', { id: 'x' });
    src.close();
    dst.put('jobs', { id: 'live_job' });
    await assert.rejects(migrateSqliteToPostgres(file, URL_!, { schema }), /already has 1 documents/);
    assert.equal(dst.get('jobs', 'x'), undefined, 'nothing copied');
  } finally {
    dst.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
