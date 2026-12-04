// Attesta indexer: the pinned Bull contracts on Robinhood Chain, as the source of truth for stream
// funding. Chain id and addresses come from LOCKED in the API's own config (never typed here), so the
// indexer and the API can never disagree about which contracts count.
//
// Env: PONDER_RPC_URL_4663 (an archive-capable RPC; the public one is rate-limited),
//      DATABASE_URL + DATABASE_SCHEMA (Postgres; Ponder defaults to PGlite locally),
//      PONDER_GETLOGS_BLOCK_RANGE (default 10, the Alchemy free-tier limit), INDEXER_START_BLOCK
//      (optional): see settings.ts.
import { createConfig } from 'ponder';
import { LOCKED } from '../src/config.ts';
import { BullAgreementsAbi, BullStreamsAbi } from './abis/bull.ts';
import { getLogsBlockRange, startBlocks } from './settings.ts';

// Each contract starts at its first event unless INDEXER_START_BLOCK says later (Attesta only reads
// streams it creates itself, so any block before its first stream works).
const start = startBlocks();
const rpc = process.env.PONDER_RPC_URL_4663 || 'https://rpc.mainnet.chain.robinhood.com';

export default createConfig({
  chains: {
    robinhood: { id: LOCKED.chainId, rpc, ethGetLogsBlockRange: getLogsBlockRange() },
  },
  contracts: {
    BullStreams: { chain: 'robinhood', abi: BullStreamsAbi, address: LOCKED.bull.stream as `0x${string}`, startBlock: start.streams },
    BullAgreements: { chain: 'robinhood', abi: BullAgreementsAbi, address: LOCKED.bull.agreement as `0x${string}`, startBlock: start.agreements },
  },
});
