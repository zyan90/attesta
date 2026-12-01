// One row per Bull stream / agreement on the pinned contracts, plus an append-only event log.
// Amounts are raw token units (USDG: 6 decimals) as decimal strings via bigint columns.
import { index, onchainTable } from 'ponder';

export const stream = onchainTable(
  'stream',
  (t) => ({
    id: t.text().primaryKey(), // `${contract}:${streamId}` (contract lower-case)
    contract: t.hex().notNull(),
    streamId: t.bigint().notNull(),
    payer: t.hex().notNull(),
    payee: t.hex().notNull(),
    arbiter: t.hex().notNull(),
    asset: t.hex().notNull(),
    amount: t.bigint().notNull(),
    start: t.bigint().notNull(),
    end: t.bigint().notNull(),
    paused: t.boolean().notNull(),
    cancelled: t.boolean().notNull(),
    withdrawn: t.bigint().notNull(),
    createdBlock: t.bigint().notNull(),
    createdTx: t.hex().notNull(),
    updatedBlock: t.bigint().notNull(),
  }),
  (t) => ({ payeeIdx: index().on(t.payee), payerIdx: index().on(t.payer) }),
);

export const agreement = onchainTable('agreement', (t) => ({
  id: t.text().primaryKey(), // `${contract}:${agreementId}`
  contract: t.hex().notNull(),
  agreementId: t.bigint().notNull(),
  payer: t.hex().notNull(),
  payee: t.hex().notNull(),
  asset: t.hex().notNull(),
  amount: t.bigint().notNull(),
  expiry: t.bigint().notNull(),
  termsHash: t.hex().notNull(),
  released: t.bigint().notNull(),
  refunded: t.bigint().notNull(),
  createdBlock: t.bigint().notNull(),
  createdTx: t.hex().notNull(),
}));

export const streamEvent = onchainTable(
  'stream_event',
  (t) => ({
    id: t.text().primaryKey(), // event id from Ponder (block + log index)
    streamKey: t.text().notNull(),
    kind: t.text().notNull(), // created | paused | resumed | cancelled | withdrawn
    block: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    tx: t.hex().notNull(),
    data: t.json(),
  }),
  (t) => ({ streamIdx: index().on(t.streamKey) }),
);
