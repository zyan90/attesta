// GET /v1/config: the public chain and product parameters a client needs, read from the same pins and
// config the API runs on, so no frontend or agent copies contract addresses or limits by hand. Public
// values only: the RPC is the network's public endpoint, never the operator's ROBINHOOD_RPC_URL.
import { addressesFor } from '@attesta/contracts';
import { LOCKED, NETWORK, type Config } from '../config.ts';
import { USDG_DECIMALS } from '../lib/money.ts';
import type { TrustClass } from '../domain/types.ts';
import { takeBps } from '../domain/pricing.ts';

/** The onchain verifier contracts for this chain, from the deployment record shipped with @attesta/contracts. */
function verifierContracts(chainId: number) {
  try {
    const a = addressesFor(chainId);
    return { registry: a.registry, fees: a.fees, subsidy: a.subsidy };
  } catch {
    return null; // no verifier deployment on this chain
  }
}

/** The trust classes a buyer can book now: aggregated and bonded_attested always, confidential once enabled. */
function openTiers(cfg: Config): TrustClass[] {
  return LOCKED.trustClasses.filter((t) => t !== 'confidential' || cfg.confidentialEnabled);
}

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
      stream: LOCKED.bull.stream,
      selectors: { approve: LOCKED.bull.approveSelector, create_stream: LOCKED.bull.createStreamSelector },
    },
    verifier: verifierContracts(LOCKED.chainId),
    /** the trust classes a buyer can book now, with Attesta's fee on each */
    tiers: openTiers(cfg).map((id) => ({ id, fee_bps: takeBps(id === 'aggregated' ? 'akash' : 'direct', id) })),
    caps: {
      max_job_usdg: LOCKED.maxJobUsdg,
      min_job_usdg: cfg.minJobUsdg,
      interval_seconds: cfg.intervalSeconds,
      max_gpus: LOCKED.maxGpus,
    },
    /** the verifier panel: an interval is released with `threshold` of `size` signed votes */
    panel: { size: LOCKED.panel.size, threshold: LOCKED.panel.threshold },
  };
}
