// ALERT_WEBHOOK_URL: every Sev-0 alert is also posted to a chat webhook (Discord, Slack or any JSON
// endpoint). The post never delays or breaks a pause, the URL is never logged, and the same alert is
// posted at most once a minute.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers.ts';
import { loadConfig } from '../src/config.ts';
import { alertPayload, webhookAlerter } from '../src/lib/alertWebhook.ts';
import type { Alert } from '../src/engine/market.ts';

const ALERT: Alert = { severity: 'sev0', kind: 'pause_broadcast_failed', job_id: 'job_1', stream_id: '42', message: 'RPC timeout: The operation was aborted due to timeout', at_utc: '2026-12-06T12:00:00.000Z' };
const DISCORD = 'https://discord.com/api/webhooks/123/secret-token';
const SLACK = 'https://hooks.slack.com/services/T0/B0/secret-token';
const OTHER = 'https://alerts.example.com/hook?token=secret-token';

/** A fetch that records each post and answers with `status` (or throws / hangs). */
function fakeFetch(answer: number | 'throw' | 'hang' = 204) {
  const posts: { url: string; body: any; headers: any }[] = [];
  const f = (async (url: string, init: any) => {
    posts.push({ url, body: JSON.parse(init.body), headers: init.headers });
    if (answer === 'throw') throw new TypeError('fetch failed');
    if (answer === 'hang') return new Promise((_, no) => init.signal.addEventListener('abort', () => no(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))));
    return new Response(null, { status: answer });
  }) as unknown as typeof fetch;
  return { f, posts };
}

test('the message names the kind, job, stream, time and error, in each webhook shape', () => {
  const d = alertPayload(DISCORD, ALERT, 'attesta-worker') as any;
  assert.equal(d.content, 'SEV0 pause_broadcast_failed (attesta-worker): job job_1, stream 42, 2026-12-06T12:00:00.000Z\nRPC timeout: The operation was aborted due to timeout');
  assert.deepEqual(d.allowed_mentions, { parse: [] }, 'alert text never pings anyone');
  assert.ok((alertPayload('https://discordapp.com/api/webhooks/1/x', { ...ALERT, message: 'x'.repeat(5000) }) as any).content.length <= 1901, 'within Discord\'s limit');
  assert.deepEqual(alertPayload(SLACK, ALERT), { text: 'SEV0 pause_broadcast_failed: job job_1, stream 42, 2026-12-06T12:00:00.000Z\nRPC timeout: The operation was aborted due to timeout' });
  const o = alertPayload(OTHER, ALERT) as any;
  assert.match(o.text, /^SEV0 pause_broadcast_failed/);
  assert.deepEqual(o.alert, ALERT, 'any other endpoint gets the full alert as JSON');
});

test('a webhook that fails, errors or hangs never throws, and the URL never reaches the log', async () => {
  for (const answer of [500, 'throw', 'hang'] as const) {
    const logs: string[] = [];
    const { f, posts } = fakeFetch(answer);
    await webhookAlerter(DISCORD, { fetch: f, log: (m) => logs.push(m), timeoutMs: 50 })(ALERT); // resolves, never rejects
    assert.equal(posts.length, 1);
    assert.equal(logs.length, 1, String(answer));
    assert.match(logs[0]!, answer === 500 ? /HTTP 500/ : answer === 'hang' ? /timed out/ : /not reachable/);
    assert.doesNotMatch(logs[0]!, /secret-token|discord\.com/, 'the URL is a secret');
  }
});

test('Sev-0 alerts from a live job are posted to the webhook, once a minute at most, without holding up the job', async () => {
  const w = await world({ akash: { mode: 'fake' } });
  try {
    const { f, posts } = fakeFetch(204);
    w.app.market.d.onAlert = webhookAlerter(SLACK, { fetch: f, source: 'attesta-api' });
    w.app.market.d.executor.pause = async () => 'noop'; // every pause fails: Sev-0 for each stream
    await w.tick();
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'aggregated', hours: 6 });
    const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
    const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, workload: { image: 'pytorch/pytorch:latest' } });
    const v: any = await w.fund(job.id, job);
    assert.equal(v.state, 'provisioning', 'the job carried on');
    await new Promise((r) => setTimeout(r, 20)); // posts are fire-and-forget
    assert.equal(posts.length, 2, 'one post per stream');
    assert.ok(posts.every((p) => p.url === SLACK && p.headers['content-type'] === 'application/json'));
    const ids = v.streams.filter((s: any) => s.stream_id).map((s: any) => s.stream_id);
    for (const id of ids) assert.ok(posts.some((p) => p.body.text.includes(`job ${job.id}, stream ${id}`) && /\(attesta-api\)/.test(p.body.text) && /'noop'/.test(p.body.text)));
    w.clock.advance(20); // retried after 15 s: same alert, not posted again within the minute
    await w.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(posts.length, 2);
  } finally {
    await w.close();
  }
});

test('ALERT_WEBHOOK_URL must be https; the error never echoes the URL', () => {
  assert.equal(loadConfig({ ALERT_WEBHOOK_URL: DISCORD } as any).alertWebhookUrl, DISCORD);
  assert.equal(loadConfig({} as any).alertWebhookUrl, '');
  for (const bad of ['http://hooks.slack.com/services/T0/B0/secret-token', 'discord.com/api/webhooks/1/secret-token', 'https://x y/secret-token']) {
    assert.throws(
      () => loadConfig({ ALERT_WEBHOOK_URL: bad } as any),
      (e: Error) => /ALERT_WEBHOOK_URL must be an https URL/.test(e.message) && !e.message.includes('secret-token'),
    );
  }
});
