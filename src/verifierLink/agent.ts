// The provider agent's side of the onchain verifier's usage reports (daemons/provider-agent.ts, VERIFIER_REPORTS=1).
// It remembers each job's metered intervals; once the job has stopped and is closed on the verifier, it builds its
// report from them, signs the commit with the agent key, and sends it to Attesta, which relays it (the agent needs no
// gas). Attesta reveals it after the commit window.
import type { Hex } from 'viem';
import { providerReport, reportToJson, commitTypedDataFor, digestOf, PARTY } from './reports.ts';

export interface ReporterClient {
  jobVerifier(jobId: string): Promise<any>;
  verifierCommit(jobId: string, report: unknown, signature: string): Promise<any>;
}

export interface ReporterOptions {
  uuids: string[];
  /** the nvidia-smi name of the node's GPUs, e.g. "NVIDIA H100 80GB HBM3" */
  gpuName: string;
  vramMib: number;
  /** fallback throughput (milli-TFLOPS) for a job with no benchmark of its own; below the SKU floor (H100/H200: 501,300) the field fails */
  tflopsMilli: number;
  signTypedData: (td: any) => Promise<string>;
  nowS: () => number;
  log: (m: string) => void;
}

/** A stopped job is given up after this long without the verifier closing it. */
const GIVE_UP_S = 3600;
const CHECK_EVERY_S = 20;

export class ProviderReporter {
  private readonly jobs = new Map<string, { intervals: { start: number; end: number; healthy: boolean }[]; stoppedAt?: number; checkedAt?: number; tflopsMilli?: number }>();
  private readonly o: ReporterOptions;
  constructor(o: ReporterOptions) {
    this.o = o;
  }

  meter(jobId: string, start: number, end: number, healthy: boolean) {
    const j = this.jobs.get(jobId) ?? { intervals: [] };
    j.intervals.push({ start, end, healthy });
    this.jobs.set(jobId, j);
  }

  /** The benchmark run before this job's handoff (bench/ in the verifier repository). */
  measured(jobId: string, tflopsMilli: number) {
    const j = this.jobs.get(jobId) ?? { intervals: [] };
    j.tflopsMilli = tflopsMilli;
    this.jobs.set(jobId, j);
  }

  stopped(jobId: string) {
    const j = this.jobs.get(jobId) ?? { intervals: [] };
    j.stoppedAt ??= this.o.nowS();
    this.jobs.set(jobId, j);
  }

  /** Jobs this agent metered that the heartbeat no longer lists have ended too. */
  seen(listed: ReadonlySet<string>) {
    for (const id of this.jobs.keys()) if (!listed.has(id)) this.stopped(id);
  }

  pending(): string[] {
    return [...this.jobs.entries()].filter(([, j]) => j.stoppedAt !== undefined).map(([id]) => id);
  }

  async tick(client: ReporterClient): Promise<void> {
    const now = this.o.nowS();
    for (const [id, j] of this.jobs) {
      if (j.stoppedAt === undefined || now - (j.checkedAt ?? 0) < CHECK_EVERY_S) continue;
      j.checkedAt = now;
      try {
        const v = (await client.jobVerifier(id)).verifier;
        const done = v.status === 'not_linked' || v.status === 'skipped' || v.status === 'judged' || (v.provider_report && v.provider_report.state !== 'none') || (v.status === 'closed' && !v.commit_open);
        if (done || now - j.stoppedAt > GIVE_UP_S) {
          this.jobs.delete(id);
          if (!done) this.o.log(`verifier report for job ${id} given up: the job was not closed on the verifier`);
          continue;
        }
        if (v.status !== 'closed' || v.started_at === undefined) continue; // not closed on the verifier yet
        const window = { startedAt: v.started_at, endedAt: v.ended_at, priceMicroPerHour: BigInt(v.price_micro_per_hour) };
        const report = providerReport({ window, intervals: j.intervals, uuids: this.o.uuids, gpuName: this.o.gpuName, vramMib: this.o.vramMib, tflopsMilli: j.tflopsMilli ?? this.o.tflopsMilli });
        const td = commitTypedDataFor(v.chain_id, v.registry as Hex, v.job_key as Hex, PARTY.provider, digestOf(report));
        const signature = await this.o.signTypedData(td);
        await client.verifierCommit(id, reportToJson(report), signature);
        this.jobs.delete(id);
        this.o.log(`job ${id} usage report signed and sent to Attesta for the verifier (billed ${report.billedS} s, uptime ${report.uptimeBps / 100}%)`);
      } catch (e) {
        this.o.log(`verifier report for job ${id}: ${(e as Error).message}`);
      }
    }
  }
}
