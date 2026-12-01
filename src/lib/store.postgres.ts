// Postgres document store behind the same synchronous Store interface as SQLite.
//
// The engine calls get/put/list synchronously and relies on a write being durable before the next
// line runs (the executor nonce ledger, for one). `pg` is async, so the client runs in a worker
// thread and every call blocks the caller on an Atomics wait until the worker answers. One
// connection per store: statements run strictly in order, so tx() works exactly as with SQLite.
// Cross-instance job locks use session-level advisory locks (pg_try_advisory_lock).
//
// Tables: docs(coll, id, body, updated) and audit(seq, at, actor, action, subject, payload).
import { MessageChannel, Worker, isMainThread, receiveMessageOnPort, workerData, type MessagePort } from 'node:worker_threads';
import type { AuditRow, Store } from './store.ts';

const CALL_TIMEOUT_MS = 30_000;
const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

type Op =
  | { op: 'init' }
  | { op: 'get' | 'getForUpdate'; coll: string; id: string }
  | { op: 'put' | 'create'; coll: string; id: string; body: string; updated: number }
  | { op: 'list'; coll: string }
  | { op: 'delete'; coll: string; id: string }
  | { op: 'audit'; at: number; actor: string; action: string; subject: string | null; payload: string }
  | { op: 'auditLog'; actions: string[] | null; subject: string | null }
  | { op: 'begin' | 'commit' | 'rollback' }
  | { op: 'tryLock' | 'unlock'; key: string }
  | { op: 'hit'; key: string; win: number }
  | { op: 'pruneHits'; win: number }
  | { op: 'close'; dropSchema: boolean };

export interface PostgresStoreOptions {
  /** Postgres schema to use (created if missing). Default: public. */
  schema?: string;
  /** Drop the schema on close (throwaway test schemas). */
  dropSchemaOnClose?: boolean;
}

export class PostgresStore implements Store {
  readonly kind = 'postgres' as const;
  private worker: Worker;
  private port: MessagePort;
  private flag: Int32Array;
  private closed = false;
  private inTx = false;
  private dropSchema: boolean;
  constructor(url: string, opts: PostgresStoreOptions = {}) {
    if (!/^postgres(ql)?:\/\//.test(url)) throw new Error('DATABASE_URL must be a postgres:// URL');
    const schema = opts.schema ?? 'public';
    if (!SCHEMA_RE.test(schema)) throw new Error('invalid Postgres schema name');
    this.dropSchema = !!opts.dropSchemaOnClose && schema !== 'public';
    const sab = new SharedArrayBuffer(4);
    this.flag = new Int32Array(sab);
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(new URL(import.meta.url), { workerData: { attestaPgWorker: true, url, schema, sab, port: port2 }, transferList: [port2] });
    this.worker.unref();
    this.call({ op: 'init' });
  }

  /** Send one operation to the worker and block until it answers. Errors never include the URL. */
  private call<T = unknown>(msg: Op): T {
    if (this.closed) throw new Error('store is closed');
    Atomics.store(this.flag, 0, 0);
    this.port.postMessage(msg);
    const r = Atomics.wait(this.flag, 0, 0, CALL_TIMEOUT_MS);
    if (r === 'timed-out') throw new Error(`postgres ${msg.op} timed out after ${CALL_TIMEOUT_MS / 1000} s`);
    const got = receiveMessageOnPort(this.port);
    if (!got) throw new Error(`postgres ${msg.op}: no reply from the store worker`);
    const reply = got.message as { ok: true; result: T } | { ok: false; error: string };
    if (!reply.ok) throw new Error(`postgres ${msg.op} failed: ${reply.error}`);
    return reply.result;
  }

  get<T>(coll: string, id: string): T | undefined {
    const body = this.call<string | null>({ op: 'get', coll, id });
    return body === null ? undefined : (JSON.parse(body) as T);
  }

  put<T extends { id: string }>(coll: string, doc: T): T {
    this.call({ op: 'put', coll, id: doc.id, body: JSON.stringify(doc), updated: Date.now() });
    return doc;
  }

  list<T>(coll: string, filter?: (d: T) => boolean): T[] {
    const docs = this.call<string[]>({ op: 'list', coll }).map((b) => JSON.parse(b) as T);
    return filter ? docs.filter(filter) : docs;
  }

  delete(coll: string, id: string): void {
    this.call({ op: 'delete', coll, id });
  }

  create<T extends { id: string }>(coll: string, doc: T): boolean {
    return this.call<boolean>({ op: 'create', coll, id: doc.id, body: JSON.stringify(doc), updated: Date.now() });
  }

  update<T extends { id: string }>(coll: string, id: string, fn: (d: T) => void): T | undefined {
    // the row stays locked from the read to the commit: another instance's update waits, then reads
    // the new version (no lost writes). Nested in an outer tx(), it simply joins that transaction.
    const run = () => {
      const body = this.call<string | null>({ op: 'getForUpdate', coll, id });
      if (body === null) return undefined;
      const d = JSON.parse(body) as T;
      fn(d);
      return this.put(coll, d);
    };
    return this.inTx ? run() : this.tx(run);
  }

  audit(actor: string, action: string, subject: string | null, payload: unknown): void {
    this.call({ op: 'audit', at: Date.now(), actor, action, subject, payload: JSON.stringify(payload ?? null) });
  }

  auditLog(filter: { action?: string | string[]; subject?: string } = {}): AuditRow[] {
    const actions = filter.action === undefined ? null : Array.isArray(filter.action) ? filter.action : [filter.action];
    return this.call<AuditRow[]>({ op: 'auditLog', actions, subject: filter.subject ?? null });
  }

  tx<T>(fn: () => T): T {
    if (this.inTx) return fn(); // nested: part of the outer transaction
    this.call({ op: 'begin' });
    this.inTx = true;
    try {
      const out = fn();
      this.call({ op: 'commit' });
      return out;
    } catch (e) {
      this.call({ op: 'rollback' });
      throw e;
    } finally {
      this.inTx = false;
    }
  }

  hit(key: string, win: number): number {
    return this.call<number>({ op: 'hit', key, win });
  }
  pruneHits(beforeWin: number): void {
    this.call({ op: 'pruneHits', win: beforeWin });
  }

  tryLock(key: string): boolean {
    return this.call<boolean>({ op: 'tryLock', key });
  }

  unlock(key: string): void {
    this.call({ op: 'unlock', key });
  }

  close(): void {
    if (this.closed) return;
    try {
      this.call({ op: 'close', dropSchema: this.dropSchema });
    } finally {
      this.closed = true;
      void this.worker.terminate();
    }
  }
}

// ------------------------------------------------------------------ worker side
async function runWorker() {
  const { default: pg } = await import('pg');
  const { url, schema, sab, port } = workerData as { url: string; schema: string; sab: SharedArrayBuffer; port: MessagePort };
  const flag = new Int32Array(sab);
  const client = new pg.Client({ connectionString: url, application_name: 'attesta' });
  let connected = false;
  const q = (text: string, values?: unknown[]) => client.query(text, values as unknown[]);
  const reply = (m: unknown) => {
    port.postMessage(m);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
  };
  const handle = async (m: Op): Promise<unknown> => {
    switch (m.op) {
      case 'init':
        if (!connected) {
          await client.connect();
          connected = true;
        }
        await q(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
        await q(`SET search_path TO "${schema}"`);
        await q(`CREATE TABLE IF NOT EXISTS docs (
          coll TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, updated BIGINT NOT NULL,
          PRIMARY KEY (coll, id))`);
        await q('CREATE INDEX IF NOT EXISTS docs_updated_idx ON docs (updated)');
        await q('CREATE INDEX IF NOT EXISTS docs_coll_updated_idx ON docs (coll, updated DESC)');
        await q(`CREATE TABLE IF NOT EXISTS audit (
          seq BIGSERIAL PRIMARY KEY, at BIGINT NOT NULL, actor TEXT NOT NULL,
          action TEXT NOT NULL, subject TEXT, payload TEXT)`);
        await q('CREATE INDEX IF NOT EXISTS audit_action_idx ON audit (action)');
        await q('CREATE TABLE IF NOT EXISTS rate_hits (key TEXT NOT NULL, win BIGINT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (key, win))');
        return null;
      case 'get': {
        const r = await q('SELECT body FROM docs WHERE coll = $1 AND id = $2', [m.coll, m.id]);
        return r.rows[0]?.body ?? null;
      }
      case 'getForUpdate': {
        const r = await q('SELECT body FROM docs WHERE coll = $1 AND id = $2 FOR UPDATE', [m.coll, m.id]);
        return r.rows[0]?.body ?? null;
      }
      case 'put':
        await q('INSERT INTO docs (coll, id, body, updated) VALUES ($1, $2, $3, $4) ON CONFLICT (coll, id) DO UPDATE SET body = EXCLUDED.body, updated = EXCLUDED.updated', [m.coll, m.id, m.body, m.updated]);
        return null;
      case 'list': {
        // newest first, like SQLite; ties broken by insertion order of the row version (ctid is not stable, so use id)
        const r = await q('SELECT body FROM docs WHERE coll = $1 ORDER BY updated DESC, id DESC', [m.coll]);
        return r.rows.map((x: { body: string }) => x.body);
      }
      case 'create': {
        const r = await q('INSERT INTO docs (coll, id, body, updated) VALUES ($1, $2, $3, $4) ON CONFLICT (coll, id) DO NOTHING', [m.coll, m.id, m.body, m.updated]);
        return r.rowCount === 1;
      }
      case 'delete':
        await q('DELETE FROM docs WHERE coll = $1 AND id = $2', [m.coll, m.id]);
        return null;
      case 'audit':
        await q('INSERT INTO audit (at, actor, action, subject, payload) VALUES ($1, $2, $3, $4, $5)', [m.at, m.actor, m.action, m.subject, m.payload]);
        return null;
      case 'auditLog': {
        const where: string[] = [];
        const vals: unknown[] = [];
        if (m.actions) {
          vals.push(m.actions);
          where.push(`action = ANY($${vals.length})`);
        }
        if (m.subject !== null) {
          vals.push(m.subject);
          where.push(`subject = $${vals.length}`);
        }
        const r = await q(`SELECT seq, at, actor, action, subject, payload FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY seq`, vals);
        return r.rows.map((x: { seq: string; at: string; actor: string; action: string; subject: string | null; payload: string | null }) => ({ seq: Number(x.seq), at: Number(x.at), actor: x.actor, action: x.action, subject: x.subject, payload: x.payload === null ? null : JSON.parse(x.payload) }));
      }
      case 'begin':
        await q('BEGIN');
        return null;
      case 'commit':
        await q('COMMIT');
        return null;
      case 'rollback':
        await q('ROLLBACK');
        return null;
      case 'hit': {
        const r = await q('INSERT INTO rate_hits (key, win, n) VALUES ($1, $2, 1) ON CONFLICT (key, win) DO UPDATE SET n = rate_hits.n + 1 RETURNING n', [m.key, m.win]);
        return Number(r.rows[0].n);
      }
      case 'pruneHits':
        await q('DELETE FROM rate_hits WHERE win < $1', [m.win]);
        return null;
      case 'tryLock': {
        const r = await q('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', [m.key]);
        return r.rows[0].ok === true;
      }
      case 'unlock':
        await q('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [m.key]);
        return null;
      case 'close':
        if (m.dropSchema) await q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await client.end();
        return null;
    }
  };
  port.on('message', (m: Op) => {
    handle(m).then(
      (result) => reply({ ok: true, result }),
      // pg errors carry no credentials; never echo the connection string
      (e: Error & { code?: string }) => reply({ ok: false, error: `${e.code ? e.code + ': ' : ''}${e.message}`.replace(/postgres(ql)?:\/\/\S+/g, 'postgres://***') }),
    );
  });
}

if (!isMainThread && (workerData as { attestaPgWorker?: boolean } | null)?.attestaPgWorker) await runWorker();
