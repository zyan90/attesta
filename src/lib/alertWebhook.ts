// Optional Sev-0 webhook (ALERT_WEBHOOK_URL): every Sev-0 alert is also posted to a chat webhook, so a
// stream that may still be vesting reaches a phone, not only the logs, metrics and Sentry.
//   Discord (discord.com / discordapp.com webhooks) -> { content }
//   Slack (hooks.slack.com)                         -> { text }
//   any other https URL                             -> { text, alert } (JSON)
// Fire-and-forget: a slow or failing webhook never delays or breaks a pause (10 s timeout, never throws).
// The URL itself carries a secret token, so it is never logged; only the HTTP status or "timed out".
// Market.alert() already raises the same alert at most once a minute, so the webhook is never flooded.
import type { Alert } from '../engine/market.ts';

/** One readable message for a chat channel. */
export function alertText(a: Alert, source?: string): string {
  return `SEV0 ${a.kind}${source ? ` (${source})` : ''}: job ${a.job_id}, stream ${a.stream_id}, ${a.at_utc}\n${a.message}`;
}

/** The request body for this webhook URL. */
export function alertPayload(url: string, a: Alert, source?: string): Record<string, unknown> {
  const host = new URL(url).hostname.toLowerCase();
  const text = alertText(a, source);
  // Discord caps content at 2,000 characters; no @mentions from alert text
  if (/(^|\.)discord(app)?\.com$/.test(host)) return { content: text.length > 1900 ? `${text.slice(0, 1900)}…` : text, allowed_mentions: { parse: [] } };
  if (host === 'hooks.slack.com') return { text };
  return { text, alert: a };
}

/** An onAlert hook that posts each Sev-0 alert to `url`. The returned promise never rejects. */
export function webhookAlerter(url: string, opts: { fetch?: typeof fetch; log?: (m: string) => void; timeoutMs?: number; source?: string } = {}): (a: Alert) => Promise<void> {
  const send = opts.fetch ?? fetch;
  const log = opts.log ?? (() => {});
  return async (a) => {
    try {
      const res = await send(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(alertPayload(url, a, opts.source)), signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000) });
      if (!res.ok) log(`alert webhook answered HTTP ${res.status} for ${a.kind} on ${a.job_id}`);
    } catch (e) {
      log(`alert webhook ${(e as Error)?.name === 'TimeoutError' ? 'timed out' : 'not reachable'} for ${a.kind} on ${a.job_id}`);
    }
  };
}
