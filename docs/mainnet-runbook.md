# Mainnet runbook: first capped job

How to take Attesta from a testnet rehearsal to its first real-money job on Robinhood Chain mainnet
(chain 4663), settling in USDG through Bull, with the $1,000 job cap (`LOCKED.maxJobUsdg`, fixed in code
until Bull is audited). The first mainnet job is **one job, 1 GPU, 15 minutes** (one interval), and it
needs the owner's explicit approval before it is funded.

Service variables are listed per service in [railway.md](railway.md#variables-per-service); signing keys in
[keys.md](keys.md). This runbook does not repeat them; it says which ones change at each stage.

## 0. What exists where

| | Robinhood testnet (46630) | Robinhood mainnet (4663) |
|---|---|---|
| USDG | none: deploy `TestUSDG` (`npm run testnet:deploy-usdg`) | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` |
| Bull (streams, agreements) | **not deployed** | stream `0x80ad26c36aAcfC4b846B8B81AA2C7Acc762f9e39` (pinned, SDK sha256 `ece26823…488a`) |
| x402 settlement | real (Permit2 + test USDG) | real |
| Akash, RunPod | no testnet: fake only | real (`AKASH_MODE=http`; RunPod off until consent) |

Because Bull has no testnet, the Bull path (escrow, pause/resume, panel votes acting on streams,
settlement, refunds) can only run for real on mainnet. The testnet stage proves everything else: keys,
signing, RPC, x402, the indexer, the panel and the deploy itself. The mainnet stage then uses the
smallest possible job.

## 1. Testnet rehearsal

Variables that differ from production on every service that has them:

| Variable | Testnet value |
|---|---|
| `CHAIN_NETWORK` | `robinhood-testnet` |
| `USDG_ADDRESS` | the TestUSDG address from `npm run testnet:deploy-usdg` |
| `ROBINHOOD_RPC_URL` 🔒 | a testnet RPC |
| `BULL_MODE` | `fake` (no Bull on testnet) |
| `AKASH_MODE` | `fake` |
| `X402_MODE` | `http` |
| `ALLOW_ENV_SIGNER` | `true` only if Turnkey/KMS is not set up yet (preflight warns) |

Steps:

1. `npm run testnet:fund-wallet` for the buyer wallet; test ETH from faucet.testnet.chain.robinhood.com.
2. Deploy. On first boot the API and the worker apply `migrations/` (logs show the store opening; check
   `railway run npm run migrate -- --status` reports `0001_initial.sql applied`).
3. `railway run npm run preflight`: no FAIL rows except those that only exist on mainnet.
4. `npm run e2e` locally, then one x402 call against the testnet deployment (`npm run x402:check`).
5. `GET /v1/config` returns `"testnet": true`, `chain_id` 46630 and the TestUSDG address.

Exit criteria: preflight clean for testnet, x402 settled on chain, verifier seats reachable, indexer at head.

## 2. Mainnet configuration

### `attesta` (API) and `attesta-worker`

| Variable | Mainnet value | Notes |
|---|---|---|
| `CHAIN_NETWORK` | unset or `robinhood` | |
| `USDG_ADDRESS` | unset | pinned in code on mainnet |
| `BULL_MODE` | `http` | |
| `AKASH_MODE` | `http` or `off` | `fake` refuses to boot with `BULL_MODE=http` |
| `AKASH_PAYOUT_ADDRESS` | Attesta's Akash settlement wallet | the placeholder `0x…A4A5` refuses to boot |
| `RUNPOD_ENABLED` | unset (`false`) | until RunPod's written reseller consent exists |
| `GPU_ATTESTATION` | `nras` | otherwise direct providers stay `bonded` at 5% |
| `CORS_ORIGINS` | the app's origins | `*` fails preflight |
| `BLOCKED_COUNTRIES` | list from counsel | empty fails preflight |
| `EXECUTOR_SIGNER` | `turnkey:…` or `aws-kms:…` | env keys (`ALLOW_ENV_SIGNER`) are refused on mainnet |
| `ALLOW_ENV_SIGNER`, `TESTNET_LOCAL_UNTRUSTED_EDGE` | unset | both refuse to boot on mainnet |
| everything else | as in [railway.md](railway.md#variables-per-service) | |

### `attesta-indexer`

`PONDER_RPC_URL_4663` = a dedicated mainnet RPC with `eth_getLogs`; `DATABASE_SCHEMA=attesta_indexer`.

### `verifier-0` (and the other two seats)

`VERIFIER_SEAT`, `VERIFIER_PRIVATE_KEY` 🔒, `VERIFIER_TOKEN` 🔒, plus `GPU_ATTESTATION=nras` (and
`AKASH_*` read access if Akash is on). A seat without the access a check needs votes that evidence down.

### Vercel (web)

`NEXT_PUBLIC_CHAIN=robinhood`, `NEXT_PUBLIC_API_BASE` = the API URL. Contract addresses come from
`GET /v1/config` at runtime, with the build-time values as fallback.

### Gate

`railway run npm run preflight` on the API service must exit 0 with **no FAIL rows**. Production-shaped
checks that fail loudly: placeholder Akash payout, empty `BLOCKED_COUNTRIES`, `CORS_ORIGINS=*`, an env
signing key, a missing treasury, Bull pins drifted from Bull's `/api/v1/trust`, a verifier seat down,
the indexer lagging. Then confirm `GET /v1/config`:

```
chain_id 4663, testnet false, usdg.address 0x5fc5…d168, bull.mode "http",
bull.stream 0x80ad…9e39, job.max_usdg "1000"
```

## 3. First capped mainnet job (needs owner approval)

**Do not fund until the owner has said yes in writing for this specific job.** Shape: 1 × H100 (or H200),
`hours: 0.25` (one 15-minute interval), trust class of the cheapest listed offer. The quote's
`max_exposure_usdg` is a few USDG; the $1,000 cap is the hard ceiling either way.

1. Buyer: a dedicated wallet holding ~10 USDG and a little ETH for the Bull fee and gas.
2. In the web app: Marketplace → 1 GPU → Book with hours 0.25 → review the spend preview → approve the
   two transactions (USDG `approve`, Bull `createStream`) for the fee stream and interval 0.
   Or headless: `ATTESTA_LIVE_E2E=1 ATTESTA_LIVE_HOURS=0.25 ATTESTA_LIVE_MAX_USDG=10 npm run e2e:live`
   (see `test/live-bull.e2e.test.ts` for every variable; the buyer key comes from your shell only).
3. Watch the job: `GET /v1/jobs/{id}` until `streaming`, then until `verified_intervals: 1`.
4. Close, cancel the streams from the buyer wallet (the app shows a Cancel action per stream), and fetch
   the public receipt `GET /v1/receipts/{id}`.

### Expected job states and logs

| When | Job history (`GET /v1/jobs/{id}`) | Worker / API log |
|---|---|---|
| streams reported | `funded` "fee stream and first interval confirmed onchain", then `provisioning` | |
| provider attests | `attesting` | Akash: `[akash] job … lease …` |
| panel agrees | `running` "2-of-3 attest_ok", `streaming` "interval stream live" | |
| interval ends | `slice_verified` "2-of-3 meter_ok on interval 0" | |
| close | `closing`, then settled with a receipt | |
| anything wrong | `paused` "2-of-3 pause_stream: …" or `degraded` | `SEV0 …` if a pause did not land in time |

### Expected onchain events (Bull stream contract `0x80ad…9e39`, explorer robinhoodchain.blockscout.com)

| Step | Event |
|---|---|
| buyer funds | USDG `Approval`, then `StreamCreated(id, payer=buyer, payee=…)` for the fee stream and interval 0 |
| provisioning | `Paused(id)` from the executor right after funding (streams vest only once verified) |
| panel `attest_ok` | `Resumed(id)` |
| close | `Paused(id)` from the executor, then `Cancelled(id)` from the buyer wallet |
| payouts | `Withdrawn(id, to)` by the provider and treasury when they withdraw vested USDG |

The receipt must show: `attestation.verified: true` with at least 2 `attest_ok` votes, interval 0 with a
signed meter and 2 `meter_ok` votes, `amounts.provider_net_usdg` and `attesta_fee_usdg` greater than zero,
`refunded_usdg` equal to the unvested remainder, and every stream id matching the explorer.

## 4. Rollback

Attesta never holds buyer funds: every stream is cancellable by the buyer, who gets the unvested USDG
back. Rollback is about stopping new exposure and leaving every open stream paused or cancelled.

1. **Stop new jobs.** Unlist supply: set `AKASH_MODE=off` (and leave `RUNPOD_ENABLED` unset); direct
   providers can be delisted from the operator side. Quotes then return no offers.
2. **Pause what is running.** The worker pauses every stream of a job that fails a check within seconds.
   If the worker is unhealthy, redeploy the previous Railway deployment of `attesta-worker` first (Railway
   → Deployments → Redeploy); pauses resume from the persisted nonce ledger.
3. **Roll back the code.** Redeploy the previous deployment of `attesta` and `attesta-worker`. If the new
   build added a migration, the old build refuses to start ("database is at migration N, this build only
   knows M"): roll forward with a fix instead, or restore the Postgres backup taken before the deploy.
4. **Tell buyers to cancel.** Each open job's `next_actions` lists a `cancel` transaction per stream; the
   web app shows it on the job page. Unused fee is refunded the same way.
5. **Record it.** Keep the job ids, stream ids and receipts; the audit log is in the `audit` table.

Before each mainnet deploy: take a Railway Postgres backup, run preflight, and keep the previous
deployment one click away.
