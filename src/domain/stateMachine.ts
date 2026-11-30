// Job state machine (build brief §5.9). Every transition is checked and logged with actor
// and reason. Quote/preview live in their own records, so a job starts at `reserved`.
import type { Job, JobState } from './types.ts';
import { TERMINAL } from './types.ts';
import { AppError } from '../lib/util.ts';

const EDGES: Record<JobState, JobState[]> = {
  reserved: ['bond_ready', 'expired', 'blocked'],
  bond_ready: ['funded', 'expired', 'blocked'],
  funded: ['provisioning'],
  provisioning: ['attesting', 'credit_issued', 'failover'],
  attesting: ['running', 'degraded'],
  degraded: ['failover', 'closing', 'credit_issued'],
  running: ['streaming', 'closing'],
  streaming: ['paused', 'slice_verified', 'closing'],
  slice_verified: ['streaming', 'closing'],
  paused: ['failover', 'disputed', 'closing', 'streaming'],
  failover: ['provisioning', 'closing', 'credit_issued'],
  disputed: ['refunded', 'settled'],
  closing: ['settled', 'refunded'],
  settled: [],
  refunded: [],
  credit_issued: [],
  expired: [],
  blocked: [],
};

export function canTransition(from: JobState, to: JobState): boolean {
  return EDGES[from].includes(to);
}

export function transition(job: Job, to: JobState, actor: string, reason: string, now: number): Job {
  if (job.state === to) return job;
  if (!canTransition(job.state, to)) {
    throw new AppError(409, 'invalid_transition', `job ${job.id}: ${job.state} -> ${to} is not allowed`);
  }
  job.history.push({ at: now, from: job.state, to, actor, reason });
  job.state = to;
  job.updatedAt = now;
  return job;
}

export const isTerminal = (s: JobState) => TERMINAL.has(s);
export const isLive = (s: JobState) => ['funded', 'provisioning', 'attesting', 'running', 'streaming', 'slice_verified', 'paused', 'degraded', 'failover'].includes(s);
