// Indexer settings: eth_getLogs block range (Alchemy free tier allows 10) and the start blocks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_GETLOGS_BLOCK_RANGE, FIRST_EVENT_BLOCK, getLogsBlockRange, startBlocks } from '../indexer/settings.ts';

test('getLogs block range defaults to 10 (Alchemy free tier) and can be raised', () => {
  assert.equal(DEFAULT_GETLOGS_BLOCK_RANGE, 10);
  assert.equal(getLogsBlockRange({}), 10);
  assert.equal(getLogsBlockRange({ PONDER_GETLOGS_BLOCK_RANGE: '' }), 10);
  assert.equal(getLogsBlockRange({ PONDER_GETLOGS_BLOCK_RANGE: '10000' }), 10000);
  for (const bad of ['0', '-5', '2.5', 'ten']) assert.throws(() => getLogsBlockRange({ PONDER_GETLOGS_BLOCK_RANGE: bad }), /PONDER_GETLOGS_BLOCK_RANGE must be a whole number/);
});

test('start blocks default to each contract first event; INDEXER_START_BLOCK overrides both', () => {
  assert.deepEqual(startBlocks({}), { agreements: 126_918_040, streams: 127_199_397 });
  assert.deepEqual(startBlocks({}), { ...FIRST_EVENT_BLOCK });
  assert.deepEqual(startBlocks({ INDEXER_START_BLOCK: '129800000' }), { streams: 129_800_000, agreements: 129_800_000 });
  assert.throws(() => startBlocks({ INDEXER_START_BLOCK: 'latest' }), /INDEXER_START_BLOCK must be a whole number/);
});
