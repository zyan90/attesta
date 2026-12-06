// Executor gas monitor: pausing a stream costs gas, so a dry executor wallet means a failed pause.
// The preflight script checks the balance once before deploy; this keeps checking while the worker runs.
import { formatEther } from 'viem';
import type { Observability } from '../lib/observability.ts';

/** Below this an executor wallet may not afford a pause (also the preflight threshold). */
export const MIN_GAS_ETH = 0.002;

export interface GasWallet {
  role: 'current' | 'previous';
  address: string;
}

export interface GasMonitorOpts {
  wallets: GasWallet[];
  balanceWei(address: string): Promise<bigint>;
  obs: Observability;
  now: () => number;
  /** How often the balances are read (default 5 min). */
  everyMs?: number;
  minEth?: number;
}

export class GasMonitor {
  private last = Number.NEGATIVE_INFINITY;
  private o: GasMonitorOpts;
  constructor(o: GasMonitorOpts) {
    this.o = o;
  }

  /** Reads the balances when due: gauge attesta_executor_gas_eth{role} (-1 = unreadable), warns when low. */
  async maybeCheck(): Promise<void> {
    if (this.o.now() - this.last < (this.o.everyMs ?? 300_000)) return;
    this.last = this.o.now();
    await this.check();
  }

  async check(): Promise<void> {
    const min = this.o.minEth ?? MIN_GAS_ETH;
    for (const w of this.o.wallets) {
      let eth: number;
      try {
        eth = Number(formatEther(await this.o.balanceWei(w.address)));
      } catch (e) {
        this.o.obs.gauge('attesta_executor_gas_eth', -1, { role: w.role });
        this.o.obs.log('warn', `executor gas: could not read the ${w.role} executor balance`, { role: w.role, address: w.address, error: (e as Error).message.split('\n')[0] });
        continue;
      }
      this.o.obs.gauge('attesta_executor_gas_eth', eth, { role: w.role });
      if (eth < min) {
        this.o.obs.log('warn', `executor gas low: the ${w.role} executor holds ${eth} ETH (need >= ${min}); top it up or pauses will fail`, { role: w.role, address: w.address, eth, min_eth: min });
      }
    }
  }
}
