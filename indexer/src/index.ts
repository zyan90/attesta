// Event handlers. Stream state is rebuilt from the chain only: created -> (paused <-> resumed)* ->
// cancelled; withdrawals add up. Completion is by time and is derived by readers from `end`.
import { ponder } from 'ponder:registry';
import { agreement, stream, streamEvent } from 'ponder:schema';

const key = (contract: string, id: bigint) => `${contract.toLowerCase()}:${id}`;
const jsonSafe = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));

async function logEvent(context: any, event: any, streamKey: string, kind: string) {
  await context.db.insert(streamEvent).values({
    id: event.id,
    streamKey,
    kind,
    block: event.block.number,
    timestamp: event.block.timestamp,
    tx: event.transaction.hash,
    data: jsonSafe(event.args),
  });
}

ponder.on('BullStreams:StreamCreated', async ({ event, context }) => {
  const k = key(event.log.address, event.args.id);
  await context.db.insert(stream).values({
    id: k,
    contract: event.log.address.toLowerCase() as `0x${string}`,
    streamId: event.args.id,
    payer: event.args.payer,
    payee: event.args.payee,
    arbiter: event.args.arbiter,
    asset: event.args.asset,
    amount: event.args.amount,
    start: event.args.start,
    end: event.args.end,
    paused: false,
    cancelled: false,
    withdrawn: 0n,
    createdBlock: event.block.number,
    createdTx: event.transaction.hash,
    updatedBlock: event.block.number,
  });
  await logEvent(context, event, k, 'created');
});

ponder.on('BullStreams:Paused', async ({ event, context }) => {
  const k = key(event.log.address, event.args.id);
  if (!(await context.db.find(stream, { id: k }))) return; // created before INDEXER_START_BLOCK
  await context.db.update(stream, { id: k }).set({ paused: true, updatedBlock: event.block.number });
  await logEvent(context, event, k, 'paused');
});

ponder.on('BullStreams:Resumed', async ({ event, context }) => {
  const k = key(event.log.address, event.args.id);
  if (!(await context.db.find(stream, { id: k }))) return;
  await context.db.update(stream, { id: k }).set({ paused: false, updatedBlock: event.block.number });
  await logEvent(context, event, k, 'resumed');
});

ponder.on('BullStreams:Cancelled', async ({ event, context }) => {
  const k = key(event.log.address, event.args.id);
  if (!(await context.db.find(stream, { id: k }))) return;
  await context.db.update(stream, { id: k }).set({ cancelled: true, paused: false, updatedBlock: event.block.number });
  await logEvent(context, event, k, 'cancelled');
});

ponder.on('BullStreams:Withdrawn', async ({ event, context }) => {
  const k = key(event.log.address, event.args.id);
  if (!(await context.db.find(stream, { id: k }))) return;
  await context.db.update(stream, { id: k }).set((row) => ({ withdrawn: row.withdrawn + event.args.amount, updatedBlock: event.block.number }));
  await logEvent(context, event, k, 'withdrawn');
});

ponder.on('BullAgreements:AgreementCreated', async ({ event, context }) => {
  await context.db.insert(agreement).values({
    id: key(event.log.address, event.args.id),
    contract: event.log.address.toLowerCase() as `0x${string}`,
    agreementId: event.args.id,
    payer: event.args.payer,
    payee: event.args.payee,
    asset: event.args.asset,
    amount: event.args.amount,
    expiry: event.args.expiry,
    termsHash: event.args.termsHash,
    released: 0n,
    refunded: 0n,
    createdBlock: event.block.number,
    createdTx: event.transaction.hash,
  });
});

// agreements created before INDEXER_START_BLOCK are not tracked: ignore their releases/refunds
ponder.on('BullAgreements:Released', async ({ event, context }) => {
  const id = key(event.log.address, event.args.id);
  if (await context.db.find(agreement, { id })) await context.db.update(agreement, { id }).set((row) => ({ released: row.released + event.args.amount }));
});

ponder.on('BullAgreements:Refunded', async ({ event, context }) => {
  const id = key(event.log.address, event.args.id);
  if (await context.db.find(agreement, { id })) await context.db.update(agreement, { id }).set((row) => ({ refunded: row.refunded + event.args.amount }));
});
