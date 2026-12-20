# Attesta

USDG in, attested GPU-hours out, receipts anyone can check.

An onchain-first marketplace for H100/H200 time on Robinhood Chain (4663). Buyers — agents or humans — pay in USDG through [Timotheia](https://timotheia.com) (formerly Bull) streams; Attesta never holds funds.

**Status: MVP.** Direct bonded providers, REST + MCP + TypeScript SDK, 2-of-3 verifier panel, 15-minute streamed intervals, pause/failover/refund, public receipts.

## Run

Requires Node 24+ (runs TypeScript directly, uses built-in SQLite).

```sh
npm install
npm test          # acceptance + regression tests (simulated Timotheia + clock)
npm run demo      # full rental walkthrough over the API
npm run e2e       # real processes, real time: API server + provider agent + buyer (~3 min)
npm start         # API on :8787, MCP at POST /mcp
```

`BULL_MODE=fake` (default) simulates Timotheia in memory and exposes `/dev/wallet/*` endpoints that stand in for a wallet sending Timotheia transactions (never present in `http` mode). `BULL_MODE=http` talks to live Timotheia on Robinhood Chain and needs `EXECUTOR_PRIVATE_KEY` (the arbiter wallet, funded with a little ETH for pause/resume gas) and `TREASURY_ADDRESS`. See `.env.example`.

## Going live (testnet first)

1. **Testnet** (`CHAIN_NETWORK=robinhood-testnet`, chain 46630): get test ETH at faucet.testnet.chain.robinhood.com, `npm run testnet:deploy-usdg` (no USDG on testnet), `npm run testnet:fund-wallet`, then run with `X402_MODE=http` to exercise real on-chain x402 settlement. Timotheia and Akash have no testnet: keep `BULL_MODE=fake`, `AKASH_MODE=fake`.
2. **Mainnet, tiny amounts**: `BULL_MODE=http` / `AKASH_MODE=http` with the $1,000 cap and a single 1-GPU, 15-minute job.
3. Before every live start: `npm run preflight` (network, clock vs chain, contracts, Timotheia pins, wallet roles, gas, keys) must report no blockers.

All times are UTC: records are Unix epochs, every API time field is ISO-8601 with `Z`.

## How a rental works

1. `POST /v1/quotes` → 60 s quote. `POST /v1/spend/preview` → policy check, exact cost, max exposure.
2. `POST /v1/jobs` → unsigned Timotheia transactions: an Attesta fee stream (3% or 5%) and the first 15-minute provider stream. The buyer signs and sends them, then reports stream ids to `POST /v1/jobs/{id}/funded`; Attesta confirms each stream on chain via Timotheia.
3. The provider agent attests the job (nonce-bound, measurement-checked); the 2-of-3 panel votes; streaming starts.
4. Each interval ends with a signed meter; the panel votes; the next interval's stream is offered. Failed attestation, missed heartbeat or a bad meter → the executor pauses all streams within seconds and the job fails over or closes.
5. Close: streams pause, the buyer cancels them and gets every unvested USDG (including unused fee) back. `GET /v1/receipts/{job_id}` is public.

## Paying from Base

Attesta settles only on Robinhood Chain (4663) in USDG. An agent holding funds on Base (8453) bridges them first, to its own address on Robinhood Chain, with Timotheia's bridge (powered by Relay). Attesta never bridges or holds funds: the bridge runs directly between your wallet and Relay through Timotheia's quote API.

1. Get a quote: `POST https://api.timotheia.com/api/v1/bridge/quote` with `{"fromChain":"base","toChain":"robinhood","amount":"<USDC>","asset":"stable","user":"<your address>","gasTopupUsd":"0.5"}` bridges Base USDC to USDG on Robinhood Chain. `gasTopupUsd` (up to 1) delivers a little ETH on Robinhood Chain for gas, out of the bridged amount. Or bridge Base ETH to Robinhood ETH with `asset=eth` (`GET https://api.timotheia.com/api/v1/bridge/quote?fromChain=base&toChain=robinhood&amount=<ETH>&asset=eth&user=<your address>`). Bridge a little more than the job total plus Attesta's fee to cover bridge costs (check `expectedOut` and `feesUsd`).
2. Sign and send the returned `steps` on Base (8453) from the same wallet, in order.
3. Poll `GET https://api.timotheia.com/api/v1/bridge/status?id=<quote id>` no more than once every 10 seconds until `status` is `confirmed` (`failed` or `refunded` means stop), then check your USDG and ETH balances on Robinhood Chain.
4. Continue with the normal flow on Robinhood Chain: sign in, quote, spend preview, launch (`launch_job`), sign the Timotheia stream transactions, report the stream ids (`submit_payment`).

Limits: 30 quotes and 600 status checks per hour (on a 429, wait for `Retry-After`), and 10,000 per transfer. Refunds and unused stream balances come back in USDG on Robinhood Chain (4663); to move them back to Base, use the same quote endpoint with `"fromChain":"robinhood","toChain":"base"`.

## Akash supply

`AKASH_MODE=http` lists audited Akash H100/H200 capacity as one Attesta-operated provider (`aggregated` class, 5% take). Per job Attesta creates the deployment through the Akash Console API (audited-only SDL with a price cap), takes the cheapest audited bid, and keeps the buyer's streams paused until every panel seat has re-read the lease and confirmed the GPUs Akash detected. Lease liveness is the heartbeat; a lost lease fails over to a new deployment on another audited provider; the deployment closes when the job ends. Attesta pays Akash from its Console credits — buyers only ever pay USDG.

```sh
npm run akash:check   # read-only: what Attesta would list from live Akash right now
```

Live mode needs `AKASH_API_KEY`, `AKASH_PAYOUT_ADDRESS`, `AKASH_BOND_AGREEMENT_ID` and `AKASH_ACT_USD` (see `.env.example`). `AKASH_MODE=fake` runs the whole flow against an in-memory Akash.

## x402 (pay-per-call, no account)

`X402_MODE=http` serves x402 v2 "exact" payments in USDG on Robinhood Chain (`eip155:4663`). USDG has no EIP-3009, so payments use the spec's **Permit2** method through the canonical Permit2 and x402ExactPermit2Proxy contracts (both deployed on 4663). Attesta verifies and settles itself (no public facilitator serves this chain), settling on chain before it serves the response.

| Route | Price | What |
| --- | --- | --- |
| `POST /x402/v1/quotes` | `X402_QUOTE_PRICE_USDG` | quote, unlimited (free `/v1/quotes` is rate-limited) |
| `POST /x402/v1/holds` | `X402_HOLD_PRICE_USDG` | 5-minute GPU hold bound to the payer's wallet |
| `GET /x402/discovery/resources` | free | x402 discovery listing (for Bazaar / agentic.market) |

Buyers approve Permit2 for USDG once (a `412 PERMIT2_ALLOWANCE_REQUIRED` says so). Payment windows are judged on chain time; the 402 response's `Date` header carries it and both SDKs sign against it. Job escrow, streams and bonds never use x402. `npm run x402:check` exercises the live contracts read-only.

## SDKs

The public endpoints (`/v1/health`, `/v1/config`, `/v1/skus`, `/v1/offers`) are described in [docs/api.md](docs/api.md).

- TypeScript: `@attesta/sdk` ([`sdk/typescript`](sdk/typescript), source `src/sdk/`): `createClient`, incl. `client.x402.quote/hold`. No dependencies; Node 20+, browsers and edge runtimes.
- Python: `attestagpu` on PyPI, imported as `attesta` ([`sdk/python`](sdk/python); the name `attesta` on PyPI belongs to someone else: never install it). Sync `Client` + `AsyncClient`, pydantic models, wallet sign-in and x402 payments. Its tests run against the real server.
- Releases: a tag `sdk-v<version>` publishes both (`.github/workflows/sdk-release.yml`); run it by hand for a dry run. Until the first release, install from this repository as each README shows.

## Onchain verifier

Attesta is the first marketplace on the onchain Attesta verifier ([zyan90/attesta-verifier](https://github.com/zyan90/attesta-verifier), MIT, Robinhood Chain 4663). The link is log-only and off by default: see [docs/verifier-link.md](docs/verifier-link.md). With it on, providers (`VERIFIER_REPORTS=1` on the agent, `daemons/verifier-node.ts` once per node) and buyers (`daemons/buyer-observer.ts` in the rental, then a signature on the job page or `daemons/buyer-sign.ts`) send usage reports without gas, and the verifier compares them. The frontend is [zyan90/attesta8](https://github.com/zyan90/attesta8).

## Provider agent

```sh
ATTESTA_URL=... PROVIDER_API_KEY=atk_... AGENT_PRIVATE_KEY=0x... NODE_ID=node-1 \
GPU_UUIDS=GPU-... MEASUREMENT=sha256:... SKU=H100 npm run provider-agent
```

## Layout

```
src/domain      types, pricing, spend policy, job state machine
src/settlement  Timotheia client + safe-send checks, fake Timotheia, executor (arbiter)
src/trust       signatures, attestation, metering, 2-of-3 panel, sanctions/geo
src/engine      marketplace orchestration
src/adapters    supply adapters (akash: Console API client, SDL builder, fake, adapter)
src/api         REST /v1        src/mcp  MCP server        src/sdk  TS client
src/verifierLink  log-only link to the onchain verifier (vendor/attesta-verifier: its SDK)
daemons         provider agent
test            acceptance + unit tests
```

## Not in this MVP

Confidential-class evidence verification (TDX/SEV-SNP/NVIDIA CC verifier plugin) and independent verifier operators. License: proprietary (see `LICENSE`).

## Integrations

| Where | What | Source |
|---|---|---|
| Official MCP Registry | `io.github.zyan90/attesta`, the remote server at `https://api.attestagpu.xyz/mcp` | [`server.json`](server.json), published by the `mcp-registry` workflow (run by hand) |
| ClawHub | the `attesta` skill: connect to the MCP server, verify a GPU, read verdicts, rent, pay with x402 | [`integrations/clawhub/attesta/SKILL.md`](integrations/clawhub/attesta/SKILL.md); `clawhub skill publish integrations/clawhub/attesta` |
| elizaOS | `@attesta/plugin-elizaos`: get and list verdicts, quote, rent | [`integrations/elizaos-plugin`](integrations/elizaos-plugin) |
| Oak | `@attesta/oak-recipe`: read-only `oak-recipe/v1` calls on AttestaRegistry; install with `oak recipes add @attesta/oak-recipe` | [`integrations/oak-recipe`](integrations/oak-recipe), generated by `npm run oak:recipes` |
| ERC-8004 | Attesta's agent identity on Robinhood Chain; agent card at `https://www.attestagpu.xyz/.well-known/agent-card.json` | `npm run erc8004:register` (dry run), `-- --send` with `ERC8004_PRIVATE_KEY` |
