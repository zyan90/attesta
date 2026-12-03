// Apply pending Postgres migrations (migrations/NNNN_name.sql) to DATABASE_URL.
//   npm run migrate              apply pending migrations
//   npm run migrate -- --status  list applied and pending migrations, change nothing
// The API and the worker also apply them on boot, so this is for checking or for running ahead of a deploy.
import pg from 'pg';
import { loadMigrations, migrate } from '../src/lib/migrations.ts';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}
const client = new pg.Client({ connectionString: url, application_name: 'attesta-migrate' });
await client.connect();
try {
  const all = loadMigrations();
  if (process.argv.includes('--status')) {
    const has = (await client.query("SELECT to_regclass('schema_migrations') AS t")).rows[0]?.t;
    const rows = has ? (await client.query('SELECT version, name, applied_at FROM schema_migrations ORDER BY version')).rows : [];
    for (const m of all) {
      const r = rows.find((x) => x.version === m.version);
      console.log(`${m.file}  ${r ? `applied ${new Date(r.applied_at).toISOString()}` : 'PENDING'}`);
    }
  } else {
    const r = await migrate((t, v) => client.query(t, v as unknown[]), all);
    console.log(r.applied.length ? `applied: ${r.applied.join(', ')}` : 'nothing to apply');
    console.log(`database at migration ${String(r.current).padStart(4, '0')}`);
  }
} finally {
  await client.end();
}
