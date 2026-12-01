// Attesta indexer: the pinned Bull contracts on Robinhood Chain, as the source of truth for stream
// funding. Chain id and addresses come from LOCKED in the API's own config (never typed here), so the
// indexer and the API can never disagree about which contracts count.
//
// Env: PONDER_RPC_URL_4663 (an archive-capable RPC; the public one is rate-limited),
//      DATABASE_URL + DATABASE_SCHEMA (Postgres; Ponder defaults to PGlite locally),
//      INDEXER_START_BLOCK (optional; default below).
import { createConfig } from 'ponder';
import { LOCKED } from '../src/config.ts';
import { BullAgreementsAbi, BullStreamsAbi } from './abis/bull.ts';

// On the pinned (2026-12-01) contracts, agreement id 1 is at block 126918040 and stream id 1 at block
// 127199397; Attesta only needs streams and bonds it creates itself, which are all later than this.
const START = Number(process.env.INDEXER_START_BLOCK || 126_900_000);
const rpc = process.env.PONDER_RPC_URL_4663 || 'https://rpc.mainnet.chain.robinhood.com';

export default createConfig({
  chains: {
    robinhood: { id: LOCKED.chainId, rpc, ethGetLogsBlockRange: 50_000 },
  },
  contracts: {
    BullStreams: { chain: 'robinhood', abi: BullStreamsAbi, address: LOCKED.bull.stream as `0x${string}`, startBlock: START },
    BullAgreements: { chain: 'robinhood', abi: BullAgreementsAbi, address: LOCKED.bull.agreement as `0x${string}`, startBlock: START },
  },
});
