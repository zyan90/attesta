// Observability: structured JSON logs, a small metrics registry (Prometheus text on GET /metrics),
// and an optional Sentry sink. No dependency: Sentry is reached with one HTTPS POST per event
// (envelope endpoint), and is a no-op when SENTRY_DSN is unset.
//
// Metrics that matter for money safety:
//   attesta_pause_lag_seconds      broadcast -> mined, per confirmed pause (the 15 s promise)
//   attesta_indexer_lag_seconds    chain head - last indexed block (funding is refused above the max)
//   attesta_screener_latency_ms    sanctions screener (yente) call time; errors counted separately
//   attesta_tick_duration_ms       one worker pass
//   attesta_sev0_total             Sev-0 alerts (pause failed / not broadcast)
// Every time is UTC. Nothing here ever logs or sends key material: messages pass through scrub().

type Labels = Record<string, string>;

/** Remove anything secret-shaped before it leaves the process (logs, Sentry). */
export function scrub(s: string): string {
  return s
    .replace(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, '0x[64-hex redacted]')
    .replace(/(postgres(?:ql)?|https?):\/\/([^:@\s/]+):([^@\s/]+)@/g, '$1://$2:***@')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer ***')
    .replace(/atk_[A-Za-z0-9_-]{16,}/g, 'atk_***')
    .replace(/(api[_-]?key|token|secret|password)(["'=:\s]+)([^\s"',}]{6,})/gi, '$1$2***');
}

interface Summary {
  count: number;
  sum: number;
  max: number;
  last: number;
}

export interface SentryEvent {
  level: 'error' | 'warning' | 'info';
  message: string;
  extra?: Record<string, unknown>;
}

export class Observability {
  private gauges = new Map<string, number>();
  private counters = new Map<string, number>();
  private summaries = new Map<string, Summary>();
  private help = new Map<string, string>();
  private sentryUrl: string | null = null;
  private sentryAuth = '';
  private sentryWarned = false;
  private f: typeof fetch;
  private write: (line: string) => void;
  service: string;

  constructor(o: { sentryDsn?: string; fetch?: typeof fetch; write?: (line: string) => void; service?: string } = {}) {
    this.f = o.fetch ?? fetch;
    this.write = o.write ?? ((l) => process.stdout.write(l + '\n'));
    this.service = o.service ?? 'attesta-api';
    if (o.sentryDsn) {
      // https://<publicKey>@<host>/<projectId>
      const m = /^https:\/\/([^@\s]+)@([^/\s]+)\/(\d+)$/.exec(o.sentryDsn.trim());
      if (!m) throw new Error('SENTRY_DSN must look like https://<key>@<host>/<projectId>');
      this.sentryUrl = `https://${m[2]}/api/${m[3]}/envelope/`;
      this.sentryAuth = `Sentry sentry_version=7, sentry_client=attesta/0.1, sentry_key=${m[1]}`;
    }
    this.describe('attesta_pause_lag_seconds', 'Seconds from pause broadcast to mined', 'summary');
    this.describe('attesta_indexer_lag_seconds', 'Seconds the stream index is behind the chain head (-1 = unknown)', 'gauge');
    this.describe('attesta_executor_gas_eth', 'ETH balance of each executor wallet (role=current|previous); pauses fail when it runs dry (-1 = unreadable)', 'gauge');
    this.describe('attesta_screener_latency_ms', 'Sanctions screener call latency', 'summary');
    this.describe('attesta_screener_errors_total', 'Sanctions screener calls that failed (treated as a hit)', 'counter');
    this.describe('attesta_tick_duration_ms', 'Duration of one worker pass', 'summary');
    this.describe('attesta_sev0_total', 'Sev-0 alerts raised', 'counter');
    this.describe('attesta_rate_limited_total', 'Requests refused by the free-tier rate limit', 'counter');
    // counters exist from the start (at 0), so alert rules and scrapers see them before the first event
    for (const [n, t] of this.types) if (t === 'counter') this.counters.set(n, 0);
  }

  get sentryEnabled() {
    return this.sentryUrl !== null;
  }

  private types = new Map<string, 'gauge' | 'counter' | 'summary'>();
  describe(name: string, help: string, type: 'gauge' | 'counter' | 'summary') {
    this.help.set(name, help);
    this.types.set(name, type);
  }
  private key(name: string, labels?: Labels) {
    return labels && Object.keys(labels).length ? `${name}{${Object.entries(labels).map(([k, v]) => `${k}="${String(v).replace(/["\\\n]/g, '_')}"`).join(',')}}` : name;
  }
  gauge(name: string, value: number, labels?: Labels) {
    if (Number.isFinite(value)) this.gauges.set(this.key(name, labels), value);
  }
  inc(name: string, by = 1, labels?: Labels) {
    const k = this.key(name, labels);
    this.counters.set(k, (this.counters.get(k) ?? 0) + by);
  }
  observe(name: string, value: number, labels?: Labels) {
    if (!Number.isFinite(value)) return;
    const k = this.key(name, labels);
    const s = this.summaries.get(k) ?? { count: 0, sum: 0, max: 0, last: 0 };
    s.count++;
    s.sum += value;
    s.max = Math.max(s.max, value);
    s.last = value;
    this.summaries.set(k, s);
  }
  /** Current value (tests and health). */
  read(name: string): { gauge?: number; counter?: number; summary?: Summary } {
    return { ...(this.gauges.has(name) ? { gauge: this.gauges.get(name)! } : {}), ...(this.counters.has(name) ? { counter: this.counters.get(name)! } : {}), ...(this.summaries.has(name) ? { summary: this.summaries.get(name)! } : {}) };
  }

  /** Prometheus text exposition. */
  metricsText(): string {
    const lines: string[] = [];
    const base = (k: string) => k.split('{')[0]!;
    const head = new Set<string>();
    const header = (k: string, type: string) => {
      const b = base(k);
      if (head.has(b)) return;
      head.add(b);
      if (this.help.has(b)) lines.push(`# HELP ${b} ${this.help.get(b)}`);
      lines.push(`# TYPE ${b} ${type}`);
    };
    for (const [k, v] of this.gauges) (header(k, 'gauge'), lines.push(`${k} ${v}`));
    for (const [k, v] of this.counters) (header(k, 'counter'), lines.push(`${k} ${v}`));
    for (const [k, s] of this.summaries) {
      header(k, 'summary');
      const [b, l] = [base(k), k.includes('{') ? k.slice(k.indexOf('{')) : ''];
      lines.push(`${b}_count${l} ${s.count}`, `${b}_sum${l} ${s.sum}`, `${b}_max${l} ${s.max}`, `${b}_last${l} ${s.last}`);
    }
    // declared metrics with no sample yet still announce themselves
    for (const [b, t] of this.types) if (!head.has(b)) lines.push(`# HELP ${b} ${this.help.get(b)}`, `# TYPE ${b} ${t}`);
    return lines.join('\n') + '\n';
  }

  /** One JSON line per event: {at_utc, level, service, msg, ...fields}, scrubbed. */
  log(level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}) {
    let line: string;
    try {
      line = JSON.stringify({ at_utc: new Date().toISOString(), level, service: this.service, msg, ...fields }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    } catch {
      line = JSON.stringify({ at_utc: new Date().toISOString(), level, service: this.service, msg });
    }
    this.write(scrub(line));
  }

  /** Send to Sentry when configured; never throws, never blocks the caller. */
  capture(e: SentryEvent): Promise<void> {
    if (!this.sentryUrl) return Promise.resolve();
    const event = {
      event_id: crypto.randomUUID().replace(/-/g, ''),
      timestamp: new Date().toISOString(),
      platform: 'node',
      level: e.level,
      logger: this.service,
      message: { formatted: scrub(e.message) },
      ...(e.extra ? { extra: JSON.parse(scrub(JSON.stringify(e.extra))) } : {}),
    };
    const body = `${JSON.stringify({ event_id: event.event_id, sent_at: event.timestamp })}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(event)}\n`;
    return this.f(this.sentryUrl, { method: 'POST', headers: { 'content-type': 'application/x-sentry-envelope', 'x-sentry-auth': this.sentryAuth }, body, signal: AbortSignal.timeout(5_000) })
      .then((r) => {
        if (!r.ok && !this.sentryWarned) (this.sentryWarned = true), this.log('warn', `sentry rejected an event (HTTP ${r.status})`);
      })
      .catch((err: Error) => {
        if (!this.sentryWarned) (this.sentryWarned = true), this.log('warn', `sentry unreachable: ${err.message}`);
      });
  }

  /** Sev-0: counter, error log line, and Sentry (when configured). */
  sev0(kind: string, message: string, extra: Record<string, unknown> = {}) {
    this.inc('attesta_sev0_total', 1, { kind });
    this.log('error', `SEV0 ${kind}: ${message}`, { sev0: true, kind, ...extra });
    void this.capture({ level: 'error', message: `SEV0 ${kind}: ${message}`, extra: { kind, ...extra } });
  }
}

/** For callers that do not wire observability (tests, scripts): records, never prints. */
export const silentObservability = () => new Observability({ write: () => {} });
