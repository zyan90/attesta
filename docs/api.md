# Public API

Base URL: `https://api.attestagpu.xyz`. JSON in and out; errors are `{ "error": { "code", "message", "details?" } }`. All times are UTC. The endpoints below need no key; everything else (quotes, jobs, providers, policy) is in the SDKs (`src/sdk/client.ts`, [`sdk/python`](../sdk/python)).

## GET /v1/health

Liveness: `status`, `time_utc`, `bullMode`, `chainId` and how this request was classified at the edge. Never includes keys or wallet addresses.

## GET /v1/config

The public chain, contract and product parameters, read from the pins and config the API runs on (`LOCKED` and the env in `src/config.ts`, the verifier deployment record in `@attesta/contracts`). Clients should read these here instead of copying them.

```json
{
  "network": "robinhood",
  "chain_id": 4663,
  "testnet": false,
  "explorer": "https://robinhoodchain.blockscout.com",
  "public_rpc_url": "https://rpc.mainnet.chain.robinhood.com",
  "usdg": { "address": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", "decimals": 6 },
  "bull": {
    "mode": "http",
    "stream": "0x80ad26c36aAcfC4b846B8B81AA2C7Acc762f9e39",
    "selectors": { "approve": "0x095ea7b3", "create_stream": "0x7257808e" }
  },
  "verifier": {
    "registry": "0xB2c9002fC057d5A7499b7402dB18DB44440b73C0",
    "fees": "0x3F46c7Ab4bf94312e0b6223a1764c36078AcDE6A",
    "subsidy": "0x52DB7bC46a2963FcD9D175EE4d285AcaF21cE766"
  },
  "tiers": [
    { "id": "aggregated", "fee_bps": 500 },
    { "id": "bonded_attested", "fee_bps": 300 }
  ],
  "caps": { "max_job_usdg": "1000", "min_job_usdg": "2", "interval_seconds": 900, "max_gpus": 8 },
  "panel": { "size": 3, "threshold": 2 }
}
```

| Field | Source |
|---|---|
| `chain_id`, `usdg`, `bull.*` | `LOCKED` pins (`CHAIN_NETWORK` picks the network) |
| `verifier` | `addressesFor(chain_id)` from `@attesta/contracts`; `null` on a chain with no verifier deployment |
| `tiers` | trust classes a buyer can book now (`confidential` only with `CONFIDENTIAL_CLASS_ENABLED`), each with Attesta's fee |
| `caps.interval_seconds` | `INTERVAL_SECONDS` (default 900) |
| `caps.min_job_usdg` | `MIN_JOB_USDG` (2 on the live API; 10 if unset) |
| `caps.max_job_usdg` | `LOCKED.maxJobUsdg` (until Timotheia is audited) |
| `panel` | the verifier quorum: `threshold` of `size` signed votes release an interval |

Values are public; the RPC is the network's public endpoint, never the operator's own.

## GET /v1/skus

Every enabled GPU product. `available` is how many offers `GET /v1/offers?sku=<id>` would list right now, across all GPU counts, so a client can hide or disable SKUs with nothing on offer without a request per SKU.

```json
{ "skus": [
  { "id": "H100", "vram_gb": 80, "gpus_min": 1, "gpus_max": 8, "available": 7 },
  { "id": "H200", "vram_gb": 141, "gpus_min": 1, "gpus_max": 8, "available": 4 }
] }
```

`available` was added on 2026-12-14; the other fields are unchanged.

## GET /v1/offers

Live offers, cheapest first. Query: `sku`, `gpus` (exact count; omit for any), `region`, `trust_class`, `max_usd_per_hour`, `limit` (1-100, default 20; anything else is `400 bad_limit`). Rate-limited.

## GET /v1/credits

Signed in. A credit is what you paid for compute that was not delivered: USDG that vested during a failed provision, or the provider's share of an interval that failed verification. Attesta pays credits back in USDG from its treasury to your wallet after review; they are not applied to later jobs.

```json
{
  "wallet": "0x…",
  "balance_usdg": "2",
  "credits": [
    { "id": "cr_…", "amount_usdg": "1.5", "reason": "interval 0 failed verification (…)", "job_id": "job_…", "at": "2026-12-15T02:00:00.000Z", "status": "paid", "paid_tx": "0x…", "paid_at": "2026-12-16T10:00:00.000Z", "consumed_by": null }
  ]
}
```

`balance_usdg` is what is still owed (open credits). A paid credit names the treasury transfer (`paid_tx`), which Attesta checks on chain before recording it. Operators record payouts with `npm run credits -- mark-paid --wallet 0x… --tx 0x…` (scripts/credits.ts).

## Verification (onchain, read-only)

Public, no key. Read straight from AttestaRegistry on Robinhood Chain (`0xB2c9002fC057d5A7499b7402dB18DB44440b73C0`) and cached for 15 seconds. The MCP tools `get_verdict`, `list_verdicts` and `get_verifier_config` return the same data.

| Route | What |
|---|---|
| `GET /v1/verdicts/:id` | One rental: `:id` is an Attesta job id (`job_…`, once the job is registered on the verifier) or the registry job key (`0x…`). Returns its status, GPU, the provider's and buyer's commit and reveal status with transaction hashes, and `result`: `verdict` (`Match`, `Mismatch` or `Insufficient Evidence`), the result per field, flags and `tx_hash` of the finalizing transaction (`null` until finalized). |
| `GET /v1/verdicts?limit=&provider=&gpu=` | Finalized verdicts, newest first. `provider` is the node agent address, `gpu` a product such as `H100`; `limit` 1 to 100 (default 20). |
| `GET /v1/verifier/config` | Validator seats, fees in ATTESTA, the subsidy rate and how it splits the base fee, the subsidy vault balance, marketplaces registered and the commit/reveal windows. |

## Price check (FLOPX GPU price index)

Every quote, offer, spend preview and job carries `price_check`: the buyer's price per GPU-hour, Attesta fee included, compared with the [FLOPX](https://flopx.xyz) GPU price index. 1 USDG is taken as 1 USD. Attesta SKUs map to FLOPX ids `H100` → `H100_SXM`, `H200` → `H200`, `RTX4090` → `RTX4090`, unless the offer's `gpu_interface` says otherwise: an H100 `pcie` is checked as `H100_PCIE`, an H100 `nvl` as `H100_NVL`, an H200 `nvl` as `H200_NVL`. Providers declare `gpu_interface` (`sxm`, `pcie` or `nvl`) per node when they register; Akash offers take it from the Akash price they are priced from; `null` means SXM. How it works and why it never affects a verdict: [price-index.md](price-index.md).

```json
{
  "source": "flopx",
  "status": "fair",
  "gpu": "RTX4090",
  "quoted_price": "0.357",
  "index_price": 0.3788,
  "vs_index_pct": -5.75,
  "tolerance_pct": 10,
  "flopx_verdict": "cheaper-than-most",
  "thin": false,
  "flopx_updated_at": "2026-12-16T06:20:12.850Z",
  "checked_at": "2026-12-16T06:21:00.000Z",
  "response_hash": "sha256 of the raw FLOPX response body",
  "onchain_index": { "price": 0.3788, "updated_at": "2026-12-16T06:20:12.000Z" },
  "mode": "flag",
  "usd_per_usdg": 1
}
```

- `status`: `fair`, or `above_index` when `vs_index_pct` is more than `tolerance_pct`. `unavailable` when FLOPX did not answer in time (1.5 s), answered with an error or an unexpected shape, does not index the GPU, or its index is older than 30 minutes (`reason` says which). `skipped` when the check is off in the policy or on the server.
- `flopx_verdict` is FLOPX's ranking of the price among listed offers (`below-all`, `cheaper-than-most`, `dearer-than-most`, `above-all`). It is information only: a price below the index can still be `dearer-than-most`, so the fair/above decision uses `vs_index_pct` alone. In offer lists the index is read once per GPU, so `flopx_verdict` is `null` for offers other than the cheapest of each GPU.
- `onchain_index`: FlopxOracle `0xc2d1cacea37a0bc7f25e3396f69608f52cab50d5` on Robinhood Chain, read for comparison (`null` if the read failed).

Where it appears:

| Where | What |
|---|---|
| `POST /v1/quotes`, `POST /x402/v1/quotes`, MCP `create_quote` | the check at quote time, stored with the quote (always information: a quote has no wallet) |
| `GET /v1/offers`, MCP `search_offers` | one per offer; the list waits at most the FLOPX timeout |
| `POST /v1/spend/preview` (reserve, launch) | the check with your policy's settings |
| `GET /v1/jobs/:id`, MCP `get_job`, the receipt | `price_check: { quote, pre_funding }`, both stored |
| `GET /v1/jobs/:id/verifier`, `GET /v1/providers/me/jobs/:id/verifier` | `external_evidence.price_index`: the stored checks next to the onchain record, marked "informational, not part of the verdict" |
| MCP `price_check { sku, price_per_gpu_hour?, offer_id?, gpu_interface? }` | a check on demand (read-only) |

Your policy (`GET`/`PUT /v1/policy`, MCP `get_policy`/`set_policy`) has two settings: `priceCheck` (`price_check`): `off`, `flag` (default) or `block`; and `priceTolerancePct` (`price_tolerance_pct`): 0 to 100, default 10. In `block`, a launch or reserve preview is denied (`price_above_index: …`, or `price_check_unavailable: …` when there is no reading), and the launch itself checks again right before the payment streams are prepared and answers `403 price_above_index` (or `403 price_check_unavailable`) with the result in `error.details.price_check`; nothing is reserved or prepared. In `flag` and `off` nothing is ever blocked. Moving from `off` to `flag` to `block`, or lowering the tolerance, applies at once; the reverse is a loosening and needs a fresh wallet signature like any other.
