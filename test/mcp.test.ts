// MCP: an agent can search, preview and launch through tools; spending tools refuse without confirm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { world } from './helpers.ts';

test('MCP agent: search -> quote -> preview -> launch; launch without confirm is refused', async () => {
  const w = await world();
  try {
    await w.addProvider();
    const { api_key } = await (async () => {
      // reuse the buyer's REST login by creating a fresh key for the MCP client
      const ch: any = await w.buyer.client.auth.challenge(w.buyer.signer.address);
      return w.buyer.client.auth.login(ch.nonce, await w.buyer.signer.signText(ch.message), 'mcp');
    })();
    const client = new Client({ name: 'test-agent', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${w.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${api_key}` } } }));
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    for (const n of ['search_offers', 'create_quote', 'preview_spend', 'launch_job', 'submit_payment', 'close_job', 'get_receipt']) assert.ok(names.includes(n), n);
    assert.ok(!names.some((n) => /transfer|send_usdg/.test(n)), 'no tool transfers USDG to an arbitrary address');

    const call = async (name: string, args: Record<string, unknown>) => {
      const r: any = await client.callTool({ name, arguments: args });
      return { error: r.isError, body: JSON.parse(r.content[0].text) };
    };
    const offers = await call('search_offers', { sku: 'H100' });
    assert.equal(offers.body.length, 1);
    const q = await call('create_quote', { sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 6 });
    const pv = await call('preview_spend', { action: 'launch', quote_id: q.body.quote_id });
    assert.equal(pv.body.allowed, true);
    let refused = false;
    try {
      const r: any = await client.callTool({ name: 'launch_job', arguments: { preview_id: pv.body.preview_id, quote_id: q.body.quote_id } });
      refused = !!r.isError;
    } catch {
      refused = true;
    }
    assert.ok(refused, 'confirm is required');
    const job = await call('launch_job', { preview_id: pv.body.preview_id, quote_id: q.body.quote_id, confirm: true });
    assert.equal(job.error, undefined);
    assert.equal(job.body.state, 'bond_ready');
    assert.ok(job.body.next_actions[0].steps.length >= 1, 'unsigned Bull transactions returned');
    await client.close();
  } finally {
    await w.close();
  }
});
