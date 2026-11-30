// Minimal document store on Node's built-in SQLite. One table, JSON documents keyed by
// (collection, id). Good enough for the MVP; swap for Postgres behind the same interface.
import { DatabaseSync } from 'node:sqlite';

export class Store {
  db: DatabaseSync;
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS docs (
        coll TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, updated INTEGER NOT NULL,
        PRIMARY KEY (coll, id));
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
    const rows = this.db.prepare('SELECT body FROM docs WHERE coll = ? ORDER BY updated DESC').all(coll) as { body: string }[];
    const docs = rows.map((r) => JSON.parse(r.body) as T);
    return filter ? docs.filter(filter) : docs;
  }

  delete(coll: string, id: string): void {
    this.db.prepare('DELETE FROM docs WHERE coll = ? AND id = ?').run(coll, id);
  }

  audit(actor: string, action: string, subject: string | null, payload: unknown): void {
    this.db.prepare('INSERT INTO audit (at, actor, action, subject, payload) VALUES (?, ?, ?, ?, ?)').run(Date.now(), actor, action, subject, JSON.stringify(payload ?? null));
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
}
