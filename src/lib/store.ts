// Document store: JSON documents keyed by (collection, id), plus an append-only audit log.
// Two implementations behind one synchronous interface:
//   PostgresStore (store.postgres.ts)  production: DATABASE_URL, required in http modes
//   SqliteStore (below)                local runs and tests only (node:sqlite)
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { PostgresStore } from './store.postgres.ts';

export interface AuditRow {
  seq: number;
  at: number;
  actor: string;
  action: string;
  subject: string | null;
  payload: unknown;
}

export interface Store {
  readonly kind: 'sqlite' | 'postgres';
  get<T>(coll: string, id: string): T | undefined;
  put<T extends { id: string }>(coll: string, doc: T): T;
  /** Newest first. */
  list<T>(coll: string, filter?: (d: T) => boolean): T[];
  delete(coll: string, id: string): void;
  /**
   * Atomic read-modify-write of one document, safe across instances (Postgres: the row is locked
   * with SELECT ... FOR UPDATE for the duration). `fn` mutates the document in place and may throw
   * to abort without writing. Returns the stored document, or undefined if there is none.
   */
  update<T extends { id: string }>(coll: string, id: string, fn: (d: T) => void): T | undefined;
  /** Insert only if (coll, id) is free; true if this call created it. Atomic across instances. */
  create<T extends { id: string }>(coll: string, doc: T): boolean;
  audit(actor: string, action: string, subject: string | null, payload: unknown): void;
  /** Read the audit log, oldest first. */
  auditLog(filter?: { action?: string | string[]; subject?: string }): AuditRow[];
  tx<T>(fn: () => T): T;
  /** Count one hit for `key` in time window `win` and return the window's total (atomic, all instances). */
  hit(key: string, win: number): number;
  /** Drop counters of windows older than `beforeWin`. */
  pruneHits(beforeWin: number): void;
  /** Cross-instance lock (Postgres advisory lock). Non-blocking: false while another instance holds it. */
  tryLock(key: string): boolean;
  unlock(key: string): void;
  close(): void;
}

export class SqliteStore implements Store {
  readonly kind = 'sqlite' as const;
  db: DatabaseSync;
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS docs (
        coll TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, updated INTEGER NOT NULL,
        PRIMARY KEY (coll, id));
      CREATE INDEX IF NOT EXISTS docs_updated_idx ON docs (updated);
      CREATE TABLE IF NOT EXISTS rate_hits (key TEXT NOT NULL, win INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (key, win));
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
        action TEXT NOT NULL, subject TEXT, payload TEXT);
    `);
  }

  get<T>(coll: string, id: string): T | undefined {
    const row = this.db.prepare('SELECT body FROM docs WHERE coll = ? AND id = ?').get(coll, id) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as T) : undefined;
  }

  put<T extends { id: string }>(coll: string, doc: T): T {
    this.db
      .prepare('INSERT INTO docs (coll, id, body, updated) VALUES (?, ?, ?, ?) ON CONFLICT(coll, id) DO UPDATE SET body = excluded.body, updated = excluded.updated')
      .run(coll, doc.id, JSON.stringify(doc), Date.now());
    return doc;
  }

  list<T>(coll: string, filter?: (d: T) => boolean): T[] {
    const rows = this.db.prepare('SELECT body FROM docs WHERE coll = ? ORDER BY updated DESC, id DESC').all(coll) as { body: string }[];
    const docs = rows.map((r) => JSON.parse(r.body) as T);
    return filter ? docs.filter(filter) : docs;
  }

  delete(coll: string, id: string): void {
    this.db.prepare('DELETE FROM docs WHERE coll = ? AND id = ?').run(coll, id);
  }

  create<T extends { id: string }>(coll: string, doc: T): boolean {
    const r = this.db.prepare('INSERT INTO docs (coll, id, body, updated) VALUES (?, ?, ?, ?) ON CONFLICT(coll, id) DO NOTHING').run(coll, doc.id, JSON.stringify(doc), Date.now());
    return Number(r.changes) === 1;
  }

  update<T extends { id: string }>(coll: string, id: string, fn: (d: T) => void): T | undefined {
    // one process owns a SQLite file and this runs synchronously: nothing can interleave
    const d = this.get<T>(coll, id);
    if (!d) return undefined;
    fn(d);
    return this.put(coll, d);
  }

  audit(actor: string, action: string, subject: string | null, payload: unknown): void {
    this.db.prepare('INSERT INTO audit (at, actor, action, subject, payload) VALUES (?, ?, ?, ?, ?)').run(Date.now(), actor, action, subject, JSON.stringify(payload ?? null));
  }

  auditLog(filter: { action?: string | string[]; subject?: string } = {}): AuditRow[] {
    const actions = filter.action === undefined ? null : Array.isArray(filter.action) ? filter.action : [filter.action];
    const where: string[] = [];
    const vals: string[] = [];
    if (actions) {
      where.push(`action IN (${actions.map(() => '?').join(', ')})`);
      vals.push(...actions);
    }
    if (filter.subject !== undefined) {
      where.push('subject = ?');
      vals.push(filter.subject);
    }
    const rows = this.db.prepare(`SELECT seq, at, actor, action, subject, payload FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY seq`).all(...vals) as { seq: number; at: number; actor: string; action: string; subject: string | null; payload: string | null }[];
    return rows.map((r) => ({ ...r, payload: r.payload === null ? null : JSON.parse(r.payload) }));
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  hit(key: string, win: number): number {
    const r = this.db.prepare('INSERT INTO rate_hits (key, win, n) VALUES (?, ?, 1) ON CONFLICT(key, win) DO UPDATE SET n = n + 1 RETURNING n').get(key, win) as { n: number };
    return Number(r.n);
  }
  pruneHits(beforeWin: number): void {
    this.db.prepare('DELETE FROM rate_hits WHERE win < ?').run(beforeWin);
  }

  // a SQLite file belongs to one process: the in-process lock in Market is the whole story
  tryLock(_key: string): boolean {
    return true;
  }
  unlock(_key: string): void {}

  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}

/**
 * Open the configured store:
 *   databaseUrl          -> Postgres (production)
 *   sqlitePath ':memory:' -> a throwaway store; on Postgres (a fresh schema, dropped on close) when
 *                           TEST_DATABASE_URL is set, so the whole test suite can run on Postgres
 *   sqlitePath           -> SQLite file (local only; the Railway volume is deprecated)
 */
export function openStore(o: { databaseUrl?: string; sqlitePath?: string }): Store {
  if (o.databaseUrl) return new PostgresStore(o.databaseUrl);
  const path = o.sqlitePath ?? ':memory:';
  const testUrl = process.env.TEST_DATABASE_URL;
  if (path === ':memory:' && testUrl) return new PostgresStore(testUrl, { schema: `t_${randomBytes(6).toString('hex')}`, dropSchemaOnClose: true });
  return new SqliteStore(path);
}

/** A throwaway store for tests and scripts (Postgres when TEST_DATABASE_URL is set). */
export const memoryStore = () => openStore({ sqlitePath: ':memory:' });
