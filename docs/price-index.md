# Price index: the FLOPX price check

Attesta checks every price it charges against the [FLOPX](https://flopx.xyz) GPU price index: once when a quote is made and again right before the buyer's payment streams are prepared. The result is stored with the quote and the job and shown to the buyer. It is a check on the price only. It never changes a verifier verdict.

## What is checked

- The price: what the buyer pays per GPU-hour, Attesta fee included: `(netPerHourUsdg + feePerHourUsdg) / gpus`. 1 USDG is taken as 1 USD.
- The index: `GET https://flopx.xyz/v1/check?gpu=<id>&price=<usd per GPU-hour>`, free and keyless (60 requests a minute per IP; `FLOPX_API_KEY` is sent as `x-api-key` if set). Attesta SKUs map to FLOPX ids `H100` → `H100_SXM`, `H200` → `H200`, `RTX4090` → `RTX4090` (checked against `/v1/gpus`). The form factor changes the price, so a node's `gpu_interface` picks the FLOPX id: an H100 PCIe is checked as `H100_PCIE`, an H100 NVL as `H100_NVL`, an H200 NVL as `H200_NVL`. Direct providers declare it per node at registration; Akash offers use the interface of the Akash price they are priced from. Without one, the SKU's default (SXM) is used.
- The rule: `above_index` when FLOPX's `vsIndexPct` is more than the buyer's tolerance (default 10%), otherwise `fair`. FLOPX's own `verdict` ranks the price among listed offers, not against the index (a price 9% below the index can come back `dearer-than-most`), so it is kept as `flopx_verdict` for information and never decides anything.
- The record: index price, quoted price, percentage, tolerance and mode used, FLOPX's `updatedAt`, the time of the check, and the SHA-256 of the raw FLOPX response, so anyone can tie the result to what FLOPX said.
- Cross-check: FlopxOracle (`0xc2d1cacea37a0bc7f25e3396f69608f52cab50d5`, Robinhood Chain) `getPrice(bytes32 gpu)` is read over the same RPC and stored as `onchain_index`. Read-only.

Failures never reach the rental path. A timeout (1.5 s, `FLOPX_TIMEOUT_MS`), an HTTP error, a response that is not the expected shape, an unknown GPU, or an index older than 30 minutes all give `status: "unavailable"` with the reason, and are logged without secrets. Good answers are cached for 60 seconds per GPU and price.

## The buyer's setting

Stored per wallet with the spend policy (`PUT /v1/policy`, MCP `set_policy`):

| `price_check` | Effect |
|---|---|
| `off` | No call; the result is `skipped`. |
| `flag` (default) | Checked and recorded; nothing is blocked. |
| `block` | A reserve or launch preview above the index is denied, and so is the launch at the pre-funding check (`403 price_above_index`). With no reading at all it is also refused (`price_check_unavailable`): block is strict. |

`price_tolerance_pct` (0 to 100) is how far above the index still counts as fair. Moving towards `block` or lowering the tolerance applies at once; the reverse needs a fresh wallet signature (`isTightening` in `src/domain/policy.ts`).

Quotes are unauthenticated, so a quote only carries the result; `block` applies from the preview on, where the wallet is known. The pre-funding check runs in `launchLocked` before the node is taken or any Timotheia stream is prepared, so a block leaves nothing half done.

`FLOPX_MODE=off` turns the check off for everyone (`skipped`); quotes and launches work as before.

## Why it is not part of the verdict

The onchain verifier (AttestaRegistry `0xB2c9002fC057d5A7499b7402dB18DB44440b73C0`) has a hook for outside data: two oracle slots, each holding an `IGpuOracle` adapter with `oracleId()` and `read(jobKey, agent, uuidSetHash, windowStart, windowEnd) -> (OracleReading, present)`. Both are empty on mainnet.

An `OracleReading` carries hardware and uptime fields (`uuidSetHash`, `modelHash`, `gpuCount`, `vramMib`, `tflopsMilli`, `upBps`, `observedUpS`, `firstUpAt`, `coverageBps`). It has no price field, and an outside voice only counts on fields 0-4 and 8-9 (`VOICE_FIELD_MASK = 0b11_0001_1111` in `@attesta/core`; `voiceFromOracle` in `@attesta/verify` applies it). The verifier's own test vectors say so too: "an oracle mask on output, billed or price is never a voice" (`@attesta/core`, `vectors/compare-v1.json`). A price-against-index reading cannot change a verdict, and Attesta does not try to make it.

So the stored checks are shown next to the verdict, not inside it: `GET /v1/jobs/:id/verifier` and `GET /v1/providers/me/jobs/:id/verifier` return them as `external_evidence.price_index`, marked "informational, not part of the verdict". The verifier link stays log-only. The price check is not registered through `registerEvidenceVerifier` (`src/trust/attestation.ts`): that hook checks attestation reports and fails closed, so it could vote jobs down. AttestaRegistry, the comparison rules, billing, pauses and refunds are unchanged.

## Onchain route, for later

If FLOPX is to feed the verifier itself, the route is an `IGpuOracle` adapter fed by FLOPX hardware and uptime data only (never price):

1. Write the adapter so `read` returns an `OracleReading` for the job's GPUs and window, with `fieldMask` limited to the fields it really observes.
2. Pass `conformanceSuite` from `@attesta/contracts` (`dist/conformance.js`) against the deployed adapter.
3. Propose it with `setOracle` through the registry's 7-day timelock.

Nothing of this is deployed. Making price part of a verdict would need a change to the verifier contracts, which only the owner can approve.
