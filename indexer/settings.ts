// Indexer settings read from the environment, kept apart from ponder.config.ts so they can be tested
// without Ponder.
//
//   PONDER_GETLOGS_BLOCK_RANGE  blocks per eth_getLogs request while backfilling (default 10, the most
//                               Alchemy's free tier allows; raise it on a paid plan, e.g. 10000)
//   INDEXER_START_BLOCK         first block to index for both contracts (default: each contract's first
//                               event below). Must be at or before the block of Attesta's first stream.

/** First events of the pinned (2026-12-01) contracts: agreement id 1 and stream id 1. Nothing earlier exists. */
export const FIRST_EVENT_BLOCK = { agreements: 126_918_040, streams: 127_199_397 } as const;

export const DEFAULT_GETLOGS_BLOCK_RANGE = 10;

function positiveInt(name: string, raw: string | undefined): number | undefined {
  const v = (raw ?? '').trim();
  if (!v) return undefined;
  if (!/^\d+$/.test(v) || Number(v) < 1) throw new Error(`${name} must be a whole number of 1 or more, got "${v}"`);
  return Number(v);
}

export function getLogsBlockRange(env: Record<string, string | undefined> = process.env): number {
  return positiveInt('PONDER_GETLOGS_BLOCK_RANGE', env.PONDER_GETLOGS_BLOCK_RANGE) ?? DEFAULT_GETLOGS_BLOCK_RANGE;
}

export function startBlocks(env: Record<string, string | undefined> = process.env): { streams: number; agreements: number } {
  const start = positiveInt('INDEXER_START_BLOCK', env.INDEXER_START_BLOCK);
  return start === undefined ? { ...FIRST_EVENT_BLOCK } : { streams: start, agreements: start };
}
