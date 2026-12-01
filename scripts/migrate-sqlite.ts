// One-shot copy of a SQLite store (attesta.db, the deprecated Railway volume) into Postgres.
//
//   DATABASE_URL=postgres://... node scripts/migrate-sqlite.ts [--from /app/data/attesta.db]
//
// Copies every document (keeping its `updated` time) and the whole audit log in order, in one
// transaction, then records a marker so it can never run twice. Refuses a target that already has
// documents. The SQLite file is opened read-only and left untouched. Prints counts, never the URL.
process.env.TZ = 'UTC';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PostgresStore } from '../src/lib/store.postgres.ts';

export const MIGRATION_MARKER = { coll: '_meta', id: 'sqlite_migration' };

export async function migrateSqliteToPostgres(sqlitePath: string, databaseUrl: string, opts: { schema?: string } = {}) {
  if (!existsSync(sqlitePath)) throw new Error(`SQLite file not found: ${sqlitePath}`);
  const schema = opts.schema ?? 'public';
  // create the tables exactly as the server does
  new PostgresStore(databaseUrl, { schema }).close();
  const src = new DatabaseSync(sqlitePath, { readOnly: true });
  const docs = src.prepare('SELECT coll, id, body, updated FROM docs ORDER BY updated').all() as { coll: string; id: string; body: string; updated: number }[];
  const audit = src.prepare('SELECT at, actor, action, subject, payload FROM audit ORDER BY seq').all() as { at: number; actor: string; action: string; subject: string | null; payload: string | null }[];
  src.close();

  const c = new pg.Client({ connectionString: databaseUrl, application_name: 'attesta-migrate' });
  await c.connect();
  try {
    await c.query(`SET search_path TO "${schema}"`);
    await c.query('BEGIN');
    // one-shot: never merge into a database the server already writes to
    const done = await c.query('SELECT body FROM docs WHERE coll = $1 AND id = $2', [MIGRATION_MARKER.coll, MIGRATION_MARKER.id]);
    if (done.rowCount) throw new Error(`already migrated (${JSON.parse(done.rows[0].body).at_utc}); refusing to copy twice`);
    const existing = await c.query('SELECT count(*)::int AS n FROM docs');
    if (existing.rows[0].n > 0) throw new Error(`target already has ${existing.rows[0].n} documents; migrate into an empty database`);
    for (const d of docs) await c.query('INSERT INTO docs (coll, id, body, updated) VALUES ($1, $2, $3, $4)', [d.coll, d.id, d.body, d.updated]);
    for (const a of audit) await c.query('INSERT INTO audit (at, actor, action, subject, payload) VALUES ($1, $2, $3, $4, $5)', [a.at, a.actor, a.action, a.subject, a.payload]);
    const marker = { id: MIGRATION_MARKER.id, from: basename(sqlitePath), docs: docs.length, audit: audit.length, at_utc: new Date().toISOString() };
    await c.query('INSERT INTO docs (coll, id, body, updated) VALUES ($1, $2, $3, $4)', [MIGRATION_MARKER.coll, MIGRATION_MARKER.id, JSON.stringify(marker), Date.now()]);
    await c.query('COMMIT');
    return { docs: docs.length, audit: audit.length };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--from');
  const from = i > 0 ? process.argv[i + 1]! : process.env.DB_PATH || './attesta.db';
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('set DATABASE_URL to the target Postgres');
    process.exit(1);
  }
  try {
    const r = await migrateSqliteToPostgres(resolve(from), url);
    console.log(`migrated ${r.docs} documents and ${r.audit} audit rows from ${basename(from)} at ${new Date().toISOString()}`);
    console.log('next: keep DATABASE_URL set on the service, redeploy, then detach the /app/data volume (deprecated)');
  } catch (e) {
    console.error(`migration failed: ${(e as Error).message.replace(/postgres(ql)?:\/\/\S+/g, 'postgres://***')}`);
    process.exit(1);
  }
}
