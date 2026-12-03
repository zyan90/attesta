// Numbered SQL migrations for the Postgres store (migrations/NNNN_name.sql).
//
// Each file runs once, in order, inside its own transaction, and is recorded in schema_migrations with
// a sha256 of its text. A recorded file whose text changed is refused (write a new migration instead).
// A transaction-level advisory lock serialises runners, so the API, the worker and `npm run migrate`
// can start at the same time. The store runs this on boot; `npm run migrate` runs it by hand.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));
const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
/** pg_advisory_xact_lock key for migration runs ("attesta-migrations") */
const LOCK_KEY = 7_416_552_337;

export interface Migration {
  version: number;
  name: string;
  file: string;
  sql: string;
  checksum: string;
}

export type Query = (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  const out: Migration[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.sql')) continue;
    const m = FILE_RE.exec(file);
    if (!m) throw new Error(`migration file ${file} must be named NNNN_name.sql`);
    const sql = readFileSync(`${dir}/${file}`, 'utf8').replace(/\r\n/g, '\n');
    out.push({ version: Number(m[1]), name: m[2]!, file, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  out.forEach((x, i) => {
    if (x.version !== i + 1) throw new Error(`migrations must be numbered 0001, 0002, ... without gaps; found ${x.file} at position ${i + 1}`);
  });
  return out;
}

export interface MigrationResult {
  applied: string[];
  current: number;
}

/** Apply every pending migration. `q` runs on one connection with search_path already set. */
export async function migrate(q: Query, migrations = loadMigrations()): Promise<MigrationResult> {
  await q(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const applied: string[] = [];
  for (const m of migrations) {
    await q('BEGIN');
    try {
      await q('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
      const done = (await q('SELECT checksum FROM schema_migrations WHERE version = $1', [m.version])).rows[0];
      if (done) {
        if (done.checksum !== m.checksum) throw new Error(`migration ${m.file} was changed after it was applied (checksum mismatch): add a new migration instead`);
      } else {
        await q(m.sql);
        await q('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [m.version, m.name, m.checksum]);
        applied.push(m.file);
      }
      await q('COMMIT');
    } catch (e) {
      await q('ROLLBACK').catch(() => {});
      throw e;
    }
  }
  const newest = (await q('SELECT max(version) AS v FROM schema_migrations')).rows[0]?.v;
  const known = migrations.at(-1)?.version ?? 0;
  if (Number(newest ?? 0) > known) throw new Error(`database is at migration ${newest}, this build only knows ${known}: deploy the newer build`);
  return { applied, current: Number(newest ?? 0) };
}
