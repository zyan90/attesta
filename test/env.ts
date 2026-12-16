// Loaded by `npm test` (--import): tests never call the real FLOPX price index or the FlopxOracle RPC.
// Tests of the price check turn it on against a fake FLOPX server (test/price-index.test.ts).
process.env.FLOPX_MODE ??= 'off';
process.env.FLOPX_ORACLE_CHECK ??= 'false';
