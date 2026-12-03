// GET /v1/config: the public chain and product parameters a client needs, served from the same pins
// the API runs on, so no frontend or agent copies contract addresses by hand. Public values only:
// the RPC here is the network's public endpoint, never the operator's ROBINHOOD_RPC_URL.
import { LOCKED, NETWORK, type Config } from '../config.ts';
import { USDG_DECIMALS } from '../lib/money.ts';

export function publicConfig(cfg: Config) {
  return {
    network: NETWORK.name,
    chain_id: LOCKED.chainId,
    testnet: NETWORK.testnet,
    explorer: NETWORK.explorer,
    public_rpc_url: NETWORK.rpc,
    usdg: { address: LOCKED.usdg, decimals: USDG_DECIMALS },
    bull: {
      mode: cfg.bullMode,
      escrow: LOCKED.bull.escrow,
      agreement: LOCKED.bull.agreement,
      stream: LOCKED.bull.stream,
      selectors: { approve: LOCKED.bull.approveSelector, create_stream: LOCKED.bull.createStreamSelector },
      sdk_sha256: LOCKED.bull.sdkSha256,
    },
    job: {
      max_usdg: LOCKED.maxJobUsdg,
      min_usdg: cfg.minJobUsdg,
      interval_seconds: cfg.intervalSeconds,
      max_gpus: LOCKED.maxGpus,
      skus: LOCKED.skus,
      vram_gb: LOCKED.vramGb,
    },
    trust_classes: LOCKED.trustClasses,
    take_bps: { default: LOCKED.takeBps.default, hardware_attested_direct: LOCKED.takeBps.bondedDirect },
    bond_floor_usdg: cfg.bondFloorUsdg,
    panel: LOCKED.panel,
  };
}
