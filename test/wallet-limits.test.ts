// Rate limits: every public lookup shares the per-client free budget (health stays open for Railway),
// every signed-in request counts against a per-wallet budget, and job creation (reserve + launch) has a
// hard per-wallet hourly limit that REST and MCP share and a wallet's own policy cannot loosen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { world } from './helpers.ts';

const get = (url: string, key?: string) => fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {} });
const post = (url: string, key: string, idem: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'idempotency-key': idem }, body: JSON.stringify(body) });

test('public lookups share the free budget; health is never limited', async () => {
  const w = await world({ freeRequestsPerMinute: 2 });
  try {
    w.clock.advance(61);
    const codes = [];
    for (const p of ['/v1/skus', '/v1/receipts/job_none', '/v1/credits/0x1111111111111111111111111111111111111111']) codes.push((await get(`${w.url}${p}`)).status);
    assert.deepEqual(codes, [200, 404, 429], 'the third lookup this minute is refused');
    for (let i = 0; i < 5; i++) assert.equal((await get(`${w.url}/v1/health`)).status, 200);
  } finally {
    await w.close();
  }
});

test('signed-in requests are limited per wallet, and another wallet is unaffected', async () => {
  const w = await world({ walletRequestsPerMinute: 3 });
  try {
    w.clock.advance(61);
    const a = w.app.market.issueKeyUnsafe('0x2222222222222222222222222222222222222222').secret;
    const b = w.app.market.issueKeyUnsafe('0x3333333333333333333333333333333333333333').secret;
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await get(`${w.url}/v1/jobs`, a)).status);
    assert.deepEqual(codes, [200, 200, 200, 429]);
    assert.equal((await get(`${w.url}/v1/jobs`, b)).status, 200, 'the budget is per wallet');
    w.clock.advance(61);
    assert.equal((await get(`${w.url}/v1/jobs`, a)).status, 200, 'a new minute, a new budget');
  } finally {
    await w.close();
  }
});

test('job creation has a hard per-wallet hourly limit shared by REST and MCP', async () => {
  const w = await world({ jobCreatesPerWalletPerHour: 2 });
  try {
    const key = w.app.market.issueKeyUnsafe('0x4444444444444444444444444444444444444444').secret;
    const first = await post(`${w.url}/v1/jobs`, key, 'limit-test-1', {});
    const second = await post(`${w.url}/v1/jobs/reserve`, key, 'limit-test-2', {});
    assert.notEqual(first.status, 429);
    assert.notEqual(second.status, 429);
    const client = new Client({ name: 'limit-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${w.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
    const r: any = await client.callTool({ name: 'launch_job', arguments: { preview_id: 'pv_x', quote_id: 'qt_x', confirm: true } });
    assert.ok(r.isError);
    assert.equal(JSON.parse(r.content[0].text).error.code, 'rate_limited', 'the third creation this hour, over MCP, is refused');
    await client.close();
    const rest = await post(`${w.url}/v1/jobs`, key, 'limit-test-3', {});
    assert.equal(rest.status, 429);
    w.clock.advance(3601);
    assert.notEqual((await post(`${w.url}/v1/jobs`, key, 'limit-test-4', {})).status, 429, 'a new hour, a new budget');
  } finally {
    await w.close();
  }
});
