// The worker: one non-overlapping pass every TICK_MS (interval verification, heartbeats, deadlines,
// settlement, supply adapters) plus the pause confirmer on its own 1 s loop.
//
// It only starts on an app whose init() has succeeded, and init() refuses unless all three verifier
// seats are healthy, distinct and in order (RemotePanel.connect): no seat down, no worker.
import type { App } from './app.ts';
import { RemotePanel } from './trust/panel.ts';

export const TICK_MS = 5_000;

export interface Worker {
  /** Stop scheduling passes; resolves when an in-flight pass has finished or `capMs` passed (false). */
  stop(capMs: number): Promise<boolean>;
  inFlight(): boolean;
}

export function startWorker(app: App, opts: { tickMs?: number; log: (m: string) => void }): Worker {
  if (app.panel instanceof RemotePanel && app.panel.seats.length !== 3) throw new Error('worker refused: the verifier panel is not connected (call app.init() first)');
  let current: Promise<void> | null = null;
  let stopping = false;
  app.confirmer?.start();
  const timer = setInterval(() => {
    if (current || stopping) return; // never overlap passes, never start one while stopping
    current = app
      .tick()
      .catch((e) => opts.log(`tick failed: ${(e as Error).message}`))
      .finally(() => {
        current = null;
      });
  }, opts.tickMs ?? TICK_MS);
  return {
    inFlight: () => current !== null,
    async stop(capMs: number) {
      stopping = true;
      clearInterval(timer);
      app.confirmer?.stop();
      if (!current) return true;
      return Promise.race([current.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), capMs).unref())]);
    },
  };
}
