// GET /v1/config: the public chain and product parameters a client needs, served from the same pins and
// launch flags the API runs on, so no frontend or agent copies contract addresses by hand. Public values
// only: the RPC here is the network's public endpoint, never the operator's ROBINHOOD_RPC_URL.
import { LOCKED, NETWORK, enabledTrustClasses, type Config } from '../config.ts';
import { USDG_DECIMALS } from '../lib/money.ts';

export function publicConfig(cfg: Config) {
  const tiers = enabledTrustClasses(cfg);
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
    /** the trust classes a buyer can book now, with Attesta's fee on each */
    tiers: tiers.map((id) => ({ id, fee_bps: id === 'aggregated' ? LOCKED.takeBps.default : LOCKED.takeBps.bondedDirect })),
    direct_providers_enabled: cfg.directProvidersEnabled,
    caps: {
      max_job_usdg: LOCKED.maxJobUsdg,
      min_job_usdg: cfg.minJobUsdg,
      interval_seconds: cfg.intervalSeconds,
      max_gpus: LOCKED.maxGpus,
    },
    skus: LOCKED.skus.map((id) => ({ id, vram_gb: LOCKED.vramGb[id] })),
    panel: LOCKED.panel,
  };
}
