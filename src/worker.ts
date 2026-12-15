// The worker: one non-overlapping pass every TICK_MS (interval verification, heartbeats, deadlines,
// settlement, supply adapters) plus the pause confirmer on its own 1 s loop.
//
// It only starts on an app whose init() has succeeded, and init() refuses unless all three verifier
// seats are healthy, distinct and in order (RemotePanel.connect): no seat down, no worker.
//
// Live deployments run it as its own process (src/worker-main.ts, `npm run start:worker`) with
// startLeaderWorker: any number of replicas, but only the holder of the leader lease ticks.
import type { App } from './app.ts';
import type { Store } from './lib/store.ts';
import { ChainExecutor } from './settlement/executor.ts';
import { RemotePanel } from './trust/panel.ts';

export const TICK_MS = 5_000;
/** A leader that has not renewed its lease for this long is presumed dead; a standby takes over. */
export const LEADER_TTL_MS = 30_000;
/** The leader re-sends / gap-fills executor transactions that have been stuck at least this long. */
export const RECOVER_STALE_MS = 60_000;

export interface Worker {
  /** Stop scheduling passes; resolves when an in-flight pass has finished or `capMs` passed (false). */
  stop(capMs: number): Promise<boolean>;
  inFlight(): boolean;
}

export function startWorker(app: App, opts: { tickMs?: number; log: (m: string) => void; pass?: () => Promise<void>; onStop?: () => void }): Worker {
  if (app.panel instanceof RemotePanel && app.panel.seats.length !== 3) throw new Error('worker refused: the verifier panel is not connected (call app.init() first)');
  let current: Promise<void> | null = null;
  let stopping = false;
  const pass = opts.pass ?? (() => app.tick());
  app.confirmer?.start();
  const timer = setInterval(() => {
    if (current || stopping) return; // never overlap passes, never start one while stopping
    current = pass()
      .catch((e) => opts.log(`tick failed: ${(e as Error).message}`))
      .finally(() => {
        current = null;
      });
  }, opts.tickMs ?? TICK_MS);
  let stopped: Promise<boolean> | null = null;
  return {
    inFlight: () => current !== null,
    stop(capMs: number) {
      return (stopped ??= (async () => {
        stopping = true;
        clearInterval(timer);
        app.confirmer?.stop();
        const finished = !current || (await Promise.race([current.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), capMs).unref())]));
        opts.onStop?.();
        return finished;
      })());
    },
  };
}

interface LeaseDoc {
  id: string;
  holder: string;
  until: number;
}

/**
 * Leader lease in the shared store (a row-locked read-modify-write on Postgres): the holder renews it
 * on every pass; anyone may take it once it has expired. Works the same on SQLite for local runs.
 */
export class LeaderLease {
  store: Store;
  holder: string;
  now: () => number;
  ttlMs: number;
  static readonly COLL = 'worker_leader';
  static readonly ID = 'leader';
  constructor(store: Store, holder: string, now: () => number = Date.now, ttlMs = LEADER_TTL_MS) {
    this.store = store;
    this.holder = holder;
    this.now = now;
    this.ttlMs = ttlMs;
  }
  /** Take or renew the lease; false while another live holder has it. */
  tryAcquire(): boolean {
    const now = this.now();
    if (this.store.create<LeaseDoc>(LeaderLease.COLL, { id: LeaderLease.ID, holder: this.holder, until: now + this.ttlMs })) return true;
    let mine = false;
    this.store.update<LeaseDoc>(LeaderLease.COLL, LeaderLease.ID, (d) => {
      if (d.holder !== this.holder && d.until > now) return;
      d.holder = this.holder;
      d.until = now + this.ttlMs;
      mine = true;
    });
    return mine;
  }
  /** Give the lease up (clean shutdown) so a standby takes over at once. */
  release() {
    this.store.update<LeaseDoc>(LeaderLease.COLL, LeaderLease.ID, (d) => {
      if (d.holder === this.holder) d.until = 0;
    });
  }
}

/**
 * A worker replica that ticks only while it holds the leader lease. On becoming leader, and every
 * RECOVER_STALE_MS after, it recovers executor transactions left stuck by any process (a crash
 * between reserve and sign, an unmined raw tx), but never one another live process touched recently.
 */
export function startLeaderWorker(app: App, opts: { tickMs?: number; log: (m: string) => void; holder: string; now?: () => number; ttlMs?: number }): Worker & { isLeader(): boolean } {
  const now = opts.now ?? Date.now;
  const lease = new LeaderLease(app.store, opts.holder, now, opts.ttlMs ?? LEADER_TTL_MS);
  let leading = false;
  let lastRecover = Number.NEGATIVE_INFINITY;
  const exec = app.market.d.executor;
  const pass = async () => {
    if (!lease.tryAcquire()) {
      if (leading) opts.log(`worker ${opts.holder} lost the leader lease; standing by`);
      leading = false;
      return;
    }
    if (!leading) {
      leading = true;
      opts.log(`worker ${opts.holder} is the leader`);
    }
    if (exec instanceof ChainExecutor && now() - lastRecover >= RECOVER_STALE_MS) {
      lastRecover = now();
      try {
        await exec.recover((m) => opts.log(m), { staleMs: RECOVER_STALE_MS });
      } catch (e) {
        opts.log(`recover failed: ${(e as Error)?.message || String(e)}`); // the tick still runs
      }
    }
    await app.tick();
  };
  // A pass can outlast the lease (many jobs, slow chain or Bull calls), so the leader also renews on its
  // own timer, every third of the TTL, instead of only at the start of each pass: a standby never takes
  // over while the leader is still working. A process whose event loop is stuck does not renew.
  const ttl = opts.ttlMs ?? LEADER_TTL_MS;
  const renew = setInterval(() => {
    if (!leading) return;
    try {
      if (!lease.tryAcquire()) {
        leading = false;
        opts.log(`worker ${opts.holder} lost the leader lease during a pass; standing by after it`);
      }
    } catch (e) {
      opts.log(`lease renewal failed: ${(e as Error)?.message || String(e)}`);
    }
  }, Math.max(25, Math.floor(ttl / 3)));
  renew.unref();
  const w = startWorker(app, {
    ...(opts.tickMs ? { tickMs: opts.tickMs } : {}),
    log: opts.log,
    pass,
    onStop: () => {
      clearInterval(renew);
      if (leading) lease.release();
      leading = false;
    },
  });
  return { ...w, isLeader: () => leading };
}
