// Numbered Postgres migrations: file naming and order, run-once with checksums, refusing edited or
// newer-than-build databases. The Postgres cases need TEST_DATABASE_URL (CI runs a Postgres service).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { loadMigrations, migrate, type Migration, type Query } from '../src/lib/migrations.ts';
import { PostgresStore } from '../src/lib/store.postgres.ts';

const URL_ = process.env.TEST_DATABASE_URL;
const skip = URL_ ? false : 'set TEST_DATABASE_URL to run the Postgres migration tests';

function dirWith(files: Record<string, string>) {
  const d = mkdtempSync(join(tmpdir(), 'attesta-mig-'));
  for (const [f, s] of Object.entries(files)) writeFileSync(join(d, f), s);
  return d;
}

test('the repo migrations load in order and 0001 creates the store tables', () => {
  const all = loadMigrations();
  assert.ok(all.length >= 1);
  assert.equal(all[0]!.file, '0001_initial.sql');
  all.forEach((m, i) => assert.equal(m.version, i + 1));
  for (const t of ['docs', 'audit', 'rate_hits']) assert.match(all[0]!.sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} `));
  assert.match(all[0]!.checksum, /^[0-9a-f]{64}$/);
});

test('migration files must be NNNN_name.sql, numbered without gaps', () => {
  const bad = dirWith({ '0001_a.sql': 'select 1;', 'two.sql': 'select 2;' });
  const gap = dirWith({ '0001_a.sql': 'select 1;', '0003_c.sql': 'select 3;' });
  try {
    assert.throws(() => loadMigrations(bad), /must be named NNNN_name\.sql/);
    assert.throws(() => loadMigrations(gap), /without gaps/);
    assert.deepEqual(loadMigrations(dirWith({ '0002_b.sql': 'b', '0001_a.sql': 'a', 'README.md': 'x' })).map((m) => m.file), ['0001_a.sql', '0002_b.sql']);
  } finally {
    rmSync(bad, { recursive: true, force: true });
    rmSync(gap, { recursive: true, force: true });
  }
});

test('CRLF and LF copies of a migration have the same checksum', () => {
  const a = dirWith({ '0001_a.sql': 'create table x (a int);\nselect 1;\n' });
  const b = dirWith({ '0001_a.sql': 'create table x (a int);\r\nselect 1;\r\n' });
  assert.equal(loadMigrations(a)[0]!.checksum, loadMigrations(b)[0]!.checksum);
});

/** An in-memory stand-in for the few statements the runner issues. */
function fakeDb(start: { version: number; checksum: string }[] = []) {
  const rows = [...start];
  const ran: string[] = [];
  const q: Query = async (text, values) => {
    const t = text.trim();
    if (t.startsWith('SELECT checksum')) return { rows: rows.filter((r) => r.version === values![0]) };
    if (t.startsWith('INSERT INTO schema_migrations')) rows.push({ version: values![0] as number, checksum: values![2] as string });
    else if (t.startsWith('SELECT max(version)')) return { rows: [{ v: rows.length ? Math.max(...rows.map((r) => r.version)) : null }] };
    else if (!/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory_xact_lock|CREATE TABLE IF NOT EXISTS schema_migrations)/.test(t)) ran.push(t);
    return { rows: [] };
  };
  return { q, rows, ran };
}
const mig = (version: number, sql: string): Migration => ({ version, name: `m${version}`, file: `000${version}_m${version}.sql`, sql, checksum: `c-${sql}` });

test('runner: applies pending files once, in order, and records them', async () => {
  const db = fakeDb();
  const list = [mig(1, 'one'), mig(2, 'two')];
  assert.deepEqual(await migrate(db.q, list), { applied: ['0001_m1.sql', '0002_m2.sql'], current: 2 });
  assert.deepEqual(db.ran, ['one', 'two']);
  assert.deepEqual(await migrate(db.q, list), { applied: [], current: 2 });
  assert.deepEqual(db.ran, ['one', 'two'], 'nothing re-ran');
  assert.deepEqual((await migrate(db.q, [...list, mig(3, 'three')])).applied, ['0003_m3.sql']);
});

test('runner: refuses an applied migration whose text changed, and a database newer than the build', async () => {
  await assert.rejects(migrate(fakeDb([{ version: 1, checksum: 'c-old' }]).q, [mig(1, 'new')]), /changed after it was applied/);
  await assert.rejects(migrate(fakeDb([{ version: 1, checksum: 'c-one' }, { version: 2, checksum: 'c-x' }]).q, [mig(1, 'one')]), /this build only knows 1/);
});

async function withSchema(fn: (q: Query, schema: string, c: pg.Client) => Promise<void>) {
  const schema = `t_${randomBytes(6).toString('hex')}`;
  const c = new pg.Client({ connectionString: URL_ });
  await c.connect();
  try {
    await c.query(`CREATE SCHEMA "${schema}"`);
    await c.query(`SET search_path TO "${schema}"`);
    await fn((t, v) => c.query(t, v as unknown[]), schema, c);
  } finally {
    await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await c.end();
  }
}

test('Postgres: a fresh schema gets every table and schema_migrations; a second run is a no-op', { skip }, async () => {
  await withSchema(async (q) => {
    const r = await migrate(q);
    assert.deepEqual(r.applied[0], '0001_initial.sql');
    const tables = (await q("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY 1")).rows.map((x) => x.table_name);
    assert.deepEqual(tables, ['audit', 'docs', 'rate_hits', 'schema_migrations']);
    assert.deepEqual((await migrate(q)).applied, []);
  });
});

test('Postgres: adopts a database created before migrations existed (tables already there, data kept)', { skip }, async () => {
  await withSchema(async (q) => {
    await q('CREATE TABLE docs (coll TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, updated BIGINT NOT NULL, PRIMARY KEY (coll, id))');
    await q("INSERT INTO docs VALUES ('jobs', 'a', '{}', 1)");
    assert.deepEqual((await migrate(q)).applied, ['0001_initial.sql']);
    assert.equal((await q('SELECT count(*)::int AS n FROM docs')).rows[0]!.n, 1);
  });
});

test('Postgres: the store applies migrations when it opens', { skip }, async () => {
  const schema = `t_${randomBytes(6).toString('hex')}`;
  const s = new PostgresStore(URL_!, { schema, dropSchemaOnClose: true });
  try {
    s.put('jobs', { id: 'x', n: 1 });
    const c = new pg.Client({ connectionString: URL_ });
    await c.connect();
    try {
      const r = await c.query(`SELECT version, name FROM "${schema}".schema_migrations ORDER BY version`);
      assert.deepEqual(r.rows[0], { version: 1, name: 'initial' });
    } finally {
      await c.end();
    }
  } finally {
    s.close();
  }
});
