// Read-only API for the Attesta server (private network only; no GraphQL, no SQL-over-HTTP).
//   GET /attesta/pins          chain id + contract addresses this indexer follows
//   GET /attesta/streams/:id   one stream on the pinned Streams contract (amounts as decimal strings)
// Ponder itself serves GET /status (last indexed block per chain) and GET /ready.
import { Hono } from 'hono';
import { eq } from 'ponder';
import { db } from 'ponder:api';
import schema from 'ponder:schema';
import { LOCKED } from '../../../src/config.ts';

const app = new Hono();

app.get('/attesta/pins', (c) => c.json({ chainId: LOCKED.chainId, stream: LOCKED.bull.stream.toLowerCase(), agreement: LOCKED.bull.agreement.toLowerCase() }));

app.get('/attesta/streams/:id', async (c) => {
  const id = c.req.param('id');
  if (!/^\d{1,78}$/.test(id)) return c.json({ error: 'bad_stream_id' }, 400);
  const rows = await db.select().from(schema.stream).where(eq(schema.stream.id, `${LOCKED.bull.stream.toLowerCase()}:${BigInt(id)}`)).limit(1);
  const s = rows[0];
  if (!s) return c.json({ error: 'not_indexed' }, 404);
  return c.json({
    contract: s.contract,
    id: s.streamId.toString(),
    payer: s.payer,
    payee: s.payee,
    arbiter: s.arbiter,
    asset: s.asset,
    amount: s.amount.toString(),
    start: Number(s.start),
    end: Number(s.end),
    paused: s.paused,
    cancelled: s.cancelled,
    withdrawn: s.withdrawn.toString(),
    createdBlock: Number(s.createdBlock),
    createdTx: s.createdTx,
  });
});

export default app;
