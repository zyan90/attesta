# Launch: minimal real-money setup

The smallest safe launch on Robinhood Chain (4663), paid in USDG through Bull:

- **Supply:** Akash only, the `aggregated` tier, 5% fee.
- **Off:** direct providers and the confidential tier.
- **Signing:** one capped hot wallet signs as the executor.
- **Limits:** $1,000 per job, $10 minimum.

More detail is in [railway.md](railway.md) and [keys.md](keys.md). 🔒 marks a sealed secret.

## Env vars per Railway service

**`attesta` (API, public through Cloudflare) and `attesta-worker` (private): set the same on both**

| Variable | Value |
|---|---|
| `BULL_MODE` | `http` |
| `SIGNER_MODE` | `env` |
| `HOT_WALLET_PRIVATE_KEY` 🔒 | the hot wallet's key (a fresh wallet used for nothing else) |
| `HOT_WALLET_MAX_USDG` | `500`: the most USDG it may move out in 24 h. The executor only signs Bull pause/resume, so this is a backstop |
| `DIRECT_PROVIDERS_ENABLED` | `false` |
| `CONFIDENTIAL_ENABLED` | `false` |
| `AKASH_MODE` | `http` |
| `AKASH_API_KEY` 🔒 | Akash Console API key |
| `AKASH_PAYOUT_ADDRESS` | Attesta's Akash settlement wallet: a real address with no default, not the treasury or hot wallet |
| `AKASH_BOND_AGREEMENT_ID` | Bull performance bond posted from `AKASH_PAYOUT_ADDRESS` |
| `AKASH_AGENT_KEY` 🔒 | signs Akash lease attestations and meters |
| `AKASH_ACT_USD` | USD per ACT (check before go-live) |
| `X402_MODE` | `off` (one hot key can't also run x402 settlement) |
| `TREASURY_ADDRESS` | Attesta's fee wallet |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `ROBINHOOD_RPC_URL` 🔒 | a dedicated mainnet RPC |
| `INDEXER_URL` | `http://${{attesta-indexer.RAILWAY_PRIVATE_DOMAIN}}:42069` |
| `VERIFIER_URLS` | the three seat URLs, seat 0 first |
| `ATTESTA_SEAT_ADDRESS` | the address `verifier-0` prints at start-up |
| `VERIFIER_TOKEN` 🔒 | `${{shared.VERIFIER_TOKEN}}` |
| `TRUSTED_EDGE` / `EDGE_CLIENT_IP_HEADER` | `cloudflare` / `x-real-ip` |
| `BLOCKED_COUNTRIES` | ISO codes from counsel; required |
| `CORS_ORIGINS` | the site's exact origins (API only; never `*`) |

Leave unset: `MIN_JOB_USDG` (defaults to 10), and `EXECUTOR_SIGNER` / Turnkey / AWS keys (kept for later).

**`attesta-indexer`:** `PONDER_RPC_URL_4663` 🔒, `DATABASE_URL`, `DATABASE_SCHEMA=attesta_indexer`.

**`verifier-0`, `verifier-1`, `verifier-2`:** `VERIFIER_SEAT`, `VERIFIER_PRIVATE_KEY` 🔒 (each seat its own), `VERIFIER_TOKEN` 🔒, and `AKASH_API_KEY` 🔒 so each seat can re-read the Akash lease.

**Vercel (web):**
- `NEXT_PUBLIC_CHAIN=robinhood`
- `NEXT_PUBLIC_API_BASE` = the API URL

Addresses and enabled tiers come from `GET /v1/config`.

## Fund and refill the hot wallet

The hot wallet is the stream arbiter. It pays **gas (ETH on Robinhood Chain)** for pause and resume, and never holds buyer USDG.

1. Create a fresh wallet and put its key only in `HOT_WALLET_PRIVATE_KEY` on `attesta` and `attesta-worker`.
2. Send it about 0.01 ETH on Robinhood Chain. Preflight fails below 0.002 ETH (`executor gas balance`).
3. Refill when it drops under 0.005 ETH: `railway run npm run preflight` prints the balance on every run.
   - Each pause or resume costs one small transaction.
   - A pause that can't be paid for is a Sev-0 alert.
4. Keep no USDG in it. Every signature is logged as `[hot-wallet] signed <purpose> job=<id> …` and audited as `hot_wallet.signed`.
   - Anything that would move more than `HOT_WALLET_MAX_USDG` in 24 h is refused and audited as `hot_wallet.refused`.
5. Rotating the wallet: wait until no job is live, then change `HOT_WALLET_PRIVATE_KEY` and redeploy. Streams name their arbiter, so in-flight streams need the old key.

## First-job checklist

**Testnet** (`CHAIN_NETWORK=robinhood-testnet`; Bull and Akash have no testnet, so `BULL_MODE=fake`, `AKASH_MODE=fake`)

- [ ] Deploy a testnet copy and run `npm run preflight`: no FAIL except mainnet-only rows.
- [ ] `GET /v1/config` shows `chain_id` 46630 and `tiers: [{ id: "aggregated", fee_bps: 500 }]`.
- [ ] Book one 1-GPU job of about 4 hours in the web app (the $10 minimum applies to the planned total), and close it after interval 0 is verified. It streams, close works, and the receipt shows the refund.

**Mainnet** (the env above)

- [ ] `railway run npm run preflight` shows no FAIL rows. `env signer in use` is a WARN, and that is expected.
- [ ] `GET /v1/config` shows `chain_id` 4663, the pinned USDG and Bull addresses, only the `aggregated` tier, and `caps.max_job_usdg` `"1000"`.
- [ ] The owner approves the job in writing.
- [ ] From a dedicated buyer wallet with at least 20 USDG and a little ETH, book **1 Akash GPU for about 4 hours** (`hours: 4`). A 15-minute job is below the $10 minimum, so book over it and **run only 15 minutes**: close after interval 0 is verified. Only one 15-minute interval (plus the fee stream) is funded at a time, so about 1 USDG is spent and the rest is refunded.
- [ ] Watch the job:
  - `funded`, then `provisioning`
  - streams paused (`Paused` on chain) until the lease is verified
  - `running` "2-of-3 attest_ok", then `streaming` (`Resumed`)
  - `slice_verified` after 15 minutes
- [ ] Close it and cancel the streams from the buyer wallet (`Cancelled`). `GET /v1/receipts/{id}` shows the attestation votes, interval 0's meter, the provider and fee amounts, and any refund.
- [ ] The worker log has a `[hot-wallet] signed pause:… job=<id>` line for every pause and resume.

**If anything goes wrong:**
1. Set `AKASH_MODE=off` and redeploy. Nothing can be booked after that.
2. Tell the buyer to cancel their streams; the unvested USDG goes back to them.
3. Redeploy the previous Railway deployment.
