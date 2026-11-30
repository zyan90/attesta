import { createHash, randomBytes } from 'node:crypto';

/** Deterministic JSON (sorted keys) so hashes are reproducible by anyone. */
export function canonical(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}
function sortDeep(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
        .map((k) => [k, sortDeep((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

export const sha256 = (s: string | Uint8Array): string => createHash('sha256').update(s).digest('hex');
export const hashOf = (v: unknown): string => sha256(canonical(v));

/** 128-bit random, URL-safe ids (job ids must be unguessable: receipts are public by id). */
export const newId = (prefix: string): string => `${prefix}_${randomBytes(16).toString('base64url')}`;

export const lower = (a: string): string => a.toLowerCase();
export const sameAddr = (a?: string | null, b?: string | null): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();
export const isAddress = (a: unknown): a is string => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);

export class AppError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}
export const bad = (code: string, msg: string, details?: Record<string, unknown>) => new AppError(400, code, msg, details);
export const forbidden = (code: string, msg: string, details?: Record<string, unknown>) => new AppError(403, code, msg, details);
export const notFound = (what: string) => new AppError(404, 'not_found', `${what} not found`);
export const conflict = (code: string, msg: string) => new AppError(409, code, msg);

/** Injectable clock so tests can drive 15-minute intervals instantly. */
export interface Clock {
  now(): number; // unix ms
}
export const systemClock: Clock = { now: () => Date.now() };
export class ManualClock implements Clock {
  t: number;
  constructor(start = Date.UTC(2026, 10, 30, 12)) {
    this.t = start;
  }
  now() {
    return this.t;
  }
  advance(seconds: number) {
    this.t += seconds * 1000;
  }
}
export const iso = (ms: number) => new Date(ms).toISOString();

// Time convention (whole codebase): internally every instant is a Unix epoch (UTC by definition) —
// milliseconds in records, seconds where a protocol signs it (meters, attestations, x402, Bull).
// Every time field the API returns is ISO-8601 UTC with a trailing "Z". Never format local time.
/** Epoch milliseconds -> "YYYY-MM-DDTHH:mm:ss.sssZ" (UTC), null-safe. */
export const utcMs = (ms: number | null | undefined): string | null => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
/** Epoch seconds -> ISO-8601 UTC, null-safe. */
export const utcS = (s: number | null | undefined): string | null => (typeof s === 'number' && Number.isFinite(s) ? new Date(s * 1000).toISOString() : null);
