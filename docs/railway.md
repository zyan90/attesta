# Running Attesta on Railway

All times in this document and in the services are UTC.

## Services

| Service | Start command | Public domain | Notes |
|---|---|---|---|
| `attesta` (API) | `node src/main.ts` | yes, behind Cloudflare | serves HTTP, never ticks in live mode; refuses to start unless all three verifier seats are healthy |
| `attesta-worker` | `node src/worker-main.ts` | **no** (opens no port) | config file `railway.worker.toml` (no HTTP healthcheck); BULL_MODE=http only; same variables as the API. Run 1-2 replicas: only the holder of the leader lease ticks, a standby takes over within 30 s |
| `verifier-0` (Attesta seat) | `node daemons/verifier.ts` | **no** | `VERIFIER_SEAT=0`, the disclosed Attesta seat |
| `verifier-1`, `verifier-2` | run by independent operators (not in this project) | **no** | their URLs and addresses go in `VERIFIER_URLS` |
| `attesta-indexer` | `Dockerfile.indexer` (config file `railway.indexer.toml`) | **no** | Ponder (`indexer/`); variables in `indexer/.env.example` (`PONDER_RPC_URL_4663` = a dedicated RPC, `DATABASE_URL`, `DATABASE_SCHEMA`). Set `INDEXER_URL=http://attesta-indexer.railway.internal:42069` on the API and the worker. `/ready` is 503 until the backfill is done; funding answers 503 `indexer_lagging` until then |
| Postgres | Railway plugin | no | `DATABASE_URL` for the API and the indexer |

The API, the worker and the three verifier seats build from the same repository and Dockerfile; only the start command and variables differ.
Give the verifier and indexer services **no public domain**: they are reached over Railway's private network
(`http://<service>.railway.internal:<port>`).

<!-- railway-vars:start -->
## Variables per service

Names only: set the values in Railway, and seal secrets (🔒). Generated from `scripts/railway-services.ts`, which is also what `npm run preflight -- --railway` checks. Inside a service it checks that service (`RAILWAY_SERVICE_NAME`); locally it checks all of them, or one with `--service <name>`. Values are never printed.

### `attesta`: API (REST, MCP, x402)

Start: node src/main.ts (Dockerfile, railway.api.toml). Public domain: **yes, only through Cloudflare** (below).

| Variable | Value |
|---|---|
| `BULL_MODE` | http |
| `DATABASE_URL` | ${{Postgres.DATABASE_URL}} |
| `ROBINHOOD_RPC_URL` 🔒 | a dedicated mainnet RPC (Alchemy) |
| `EXECUTOR_SIGNER` | turnkey:<organizationId>:<0xwalletAccount> (docs/keys.md) |
| `TREASURY_ADDRESS` | 0x... (receives fees; a wallet Attesta controls) |
| `VERIFIER_URLS` | seat 0,1,2 URLs, e.g. http://${{verifier-0.RAILWAY_PRIVATE_DOMAIN}}:8081,<seat 1 URL>,<seat 2 URL> |
| `ATTESTA_SEAT_ADDRESS` | the address verifier-0 prints at start-up |
| `VERIFIER_TOKEN` 🔒 | ${{shared.VERIFIER_TOKEN}} (24+ random characters) |
| `INDEXER_URL` | http://${{attesta-indexer.RAILWAY_PRIVATE_DOMAIN}}:42069 |
| `TRUSTED_EDGE` | cloudflare |
| `BLOCKED_COUNTRIES` | ISO codes from counsel, e.g. KP,IR,SY,CU |
| `EDGE_CLIENT_IP_HEADER` | x-real-ip |
| `CORS_ORIGINS` | https://<app domain>,https://<vercel project>-*-<vercel team>.vercel.app |
| `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY` 🔒 | for `turnkey:` signers (or `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` 🔒 for `aws-kms:`), docs/keys.md |

### `attesta-worker`: worker (ticks, pauses, settlement); leader lease, 1-2 replicas

Start: node src/worker-main.ts (railway.worker.toml). Public domain: **no** (private network only).

| Variable | Value |
|---|---|
| `BULL_MODE` | http |
| `DATABASE_URL` | ${{Postgres.DATABASE_URL}} |
| `ROBINHOOD_RPC_URL` 🔒 | a dedicated mainnet RPC (Alchemy) |
| `EXECUTOR_SIGNER` | turnkey:<organizationId>:<0xwalletAccount> (docs/keys.md) |
| `TREASURY_ADDRESS` | 0x... (receives fees; a wallet Attesta controls) |
| `VERIFIER_URLS` | seat 0,1,2 URLs, e.g. http://${{verifier-0.RAILWAY_PRIVATE_DOMAIN}}:8081,<seat 1 URL>,<seat 2 URL> |
| `ATTESTA_SEAT_ADDRESS` | the address verifier-0 prints at start-up |
| `VERIFIER_TOKEN` 🔒 | ${{shared.VERIFIER_TOKEN}} (24+ random characters) |
| `INDEXER_URL` | http://${{attesta-indexer.RAILWAY_PRIVATE_DOMAIN}}:42069 |
| `TRUSTED_EDGE` | cloudflare |
| `BLOCKED_COUNTRIES` | ISO codes from counsel, e.g. KP,IR,SY,CU |
| `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY` 🔒 | for `turnkey:` signers (or `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` 🔒 for `aws-kms:`), docs/keys.md |

### `attesta-indexer`: Ponder index of the pinned Timotheia contracts

Start: Dockerfile.indexer (railway.indexer.toml). Public domain: **no** (private network only).

| Variable | Value |
|---|---|
| `PONDER_RPC_URL_4663` 🔒 | a dedicated mainnet RPC with eth_getLogs (Alchemy) |
| `DATABASE_URL` | ${{Postgres.DATABASE_URL}} |
| `DATABASE_SCHEMA` | attesta_indexer |

### `verifier-0`: Attesta's disclosed verifier seat

Start: node daemons/verifier.ts (same Dockerfile as the API). Public domain: **no** (private network only).

| Variable | Value |
|---|---|
| `VERIFIER_SEAT` | 0 |
| `VERIFIER_PRIVATE_KEY` 🔒 | this seat's own persistent key |
| `VERIFIER_TOKEN` 🔒 | ${{shared.VERIFIER_TOKEN}} |

Postgres: add the Railway **Postgres** plugin. The API, the worker and the indexer reference it with `${{Postgres.DATABASE_URL}}`. Put `VERIFIER_TOKEN` in Railway's shared variables and reference it as `${{shared.VERIFIER_TOKEN}}` on the API, the worker and `verifier-0`.

## Cloudflare (required in live mode)

The API reads a buyer's country only from Cloudflare (`CF-IPCountry` on a connection from a Cloudflare IP). In live mode it **refuses every request that did not come through Cloudflare** with 403 `direct_access_refused`. That covers the `*.up.railway.app` address too, so nobody can bypass the country check. `GET /v1/health` (Railway's own check) and the token-protected `/metrics` stay reachable.

1. In Railway, open the `attesta` service, then Settings, then Networking, and add the custom domain `api.<your domain>`. Railway shows a CNAME target.
2. In Cloudflare DNS, add `CNAME api -> <that target>` with the proxy **on** (orange cloud).
3. Under SSL/TLS, set the encryption mode to **Full (strict)**. Railway serves a valid certificate for the custom domain. Check that the domain shows as active in Railway before switching to strict; if it does not issue while proxied, set the record to DNS only until it does, then turn the proxy back on.
4. On `attesta`, set `TRUSTED_EDGE=cloudflare` and `EDGE_CLIENT_IP_HEADER=x-real-ip`. Railway's proxy overwrites `X-Real-IP` with the connecting address, which is then a Cloudflare IP.
5. Check: `curl https://api.<your domain>/v1/health` shows `"via_cloudflare": true` and your country. `curl https://<service>.up.railway.app/v1/skus` gets 403 `direct_access_refused` once `BULL_MODE=http`.

## Browser app (Vercel)

`CORS_ORIGINS` on `attesta` lists the production origin and, for preview deployments, one pattern with a single `*`, for example:

```
CORS_ORIGINS=https://app.<your domain>,https://<vercel project>-*-<vercel team>.vercel.app
```

The `*` matches letters, digits and dashes only, never a dot. A pattern needs a fixed prefix of at least 3 characters, so `https://*.vercel.app` is refused. A bare `*` is refused in live mode.
<!-- railway-vars:end -->

## Verifier seats

Each seat is its own service with its own **persistent** key, so its address (its identity on every
receipt) survives restarts and redeploys.

Per seat, set:

- `VERIFIER_SEAT` = `0`, `1` or `2`
- `VERIFIER_PRIVATE_KEY` = a key used by this seat only (never shared between seats, never the executor,
  treasury or facilitator key)
- `VERIFIER_TOKEN` = the same random value (24+ characters) on all three seats and on the API; **required**: the API and every seat refuse to start without it
- `PORT` = e.g. `8081`
- optional, to re-read Akash leases itself: `AKASH_API_KEY` (plus `AKASH_API_BASE`, `AKASH_AUDITORS`,
  `AKASH_PROVIDER_ALLOWLIST`, `AKASH_MIN_UPTIME_7D`). Without it, the seat votes Akash lease evidence down.

On the API, set:

- `VERIFIER_URLS` = `http://${{verifier-0.RAILWAY_PRIVATE_DOMAIN}}:8081,<seat 1 operator URL>,<seat 2 operator URL>` (seats 1 and 2 are run by independent operators)
  (seat 0 first)
- `ATTESTA_SEAT_ADDRESS` = the address seat 0 prints at start-up
- `VERIFIER_TOKEN` = the same value as on the seats
- do **not** set `VERIFIER_KEYS` (local runs and tests only; refused in live mode)

What the API checks at boot (and `npm run preflight` checks the same way):

1. all three seats answer `GET /health`;
2. seat *i* is the service at URL *i*;
3. the three addresses differ;
4. seat 0's address equals `ATTESTA_SEAT_ADDRESS`;
5. the Attesta seat is a different wallet from the executor, treasury and facilitator.

If any seat is down, the API and worker do not start. While running, a seat that is down or answers with a
vote that fails its signature check simply has no vote; two good seats still decide (2-of-3). Every vote,
minority votes included, is stored on the job and shown on the public receipt.

How a seat votes: the API sends the raw evidence (the provider's signed attestation report, the signed
meter, or the liveness timestamps). The seat re-runs the checks itself with its own clock and signs its
own verdict. It never just countersigns the API's conclusion. For liveness, the timestamps come from the
API's records (a seat cannot observe heartbeats itself).

## Monitoring

- **Logs** are JSON lines (`at_utc`, `level`, `service`, `msg`, fields), scrubbed of keys, tokens and
  database passwords. A Railway log alert on `"sev0":true` pages on every Sev-0.
- **Sev-0** (a pause not mined within 15 s, or not broadcast at all): error log line, the
  `attesta_sev0_total{kind}` counter, the `onAlert` hook, and Sentry when `SENTRY_DSN` is set.
- **Metrics**: set `METRICS_TOKEN` and scrape `GET /metrics` with `Authorization: Bearer <token>`:
  `attesta_pause_lag_seconds` (broadcast to mined), `attesta_indexer_lag_seconds` (sampled every 30 s and on
  every funding check), `attesta_screener_latency_ms` and `attesta_screener_errors_total` (yente, when configured), `attesta_sanctions_list_age_hours` (OFAC list, -1 = missing),
  `attesta_tick_duration_ms`, `attesta_rate_limited_total`, `attesta_executor_gas_eth{role}` (ETH held by the
  executor wallet, and the previous one while it still signs; read every 5 min, -1 = unreadable). `/metrics` is off without the token.
- **Executor gas**: every pause costs gas. While the worker runs it reads the executor balance every 5 min and
  logs a `warn` line `executor gas low` below 0.002 ETH (the preflight threshold). Add a Railway log alert on
  `executor gas low` and top the wallet up before it runs dry.
- **Rate limits** for the free endpoints (offers, quotes, MCP catalogue) are counted per client in
  Postgres, so all API instances share one budget per client.
- **CORS**: `CORS_ORIGINS` lists the exact browser origins (e.g. `https://app.attesta.example`). A wildcard
  is refused in live mode; a request from an origin not on the list gets 403. Servers and agents send no
  `Origin` and are unaffected.

## Sanctions screening

The required screen is Attesta's own copy of every EVM wallet on the US Treasury OFAC SDN list
(`src/trust/ofac.ts`), stored in Postgres and shared by every process:

- live boot downloads it if the stored copy is missing or a day old, and refuses to start without a fresh one;
- the worker downloads a new copy every 24 h (a failed download keeps the old copy);
- a copy older than `SANCTIONS_LIST_MAX_AGE_HOURS` (168) fails every screening closed: no one can pay;
- `npm run sanctions:update` stores a fresh copy by hand; CI checks daily that the download still parses.

`SANCTIONS_DENYLIST` adds operator addresses on top. yente (`SANCTIONS_YENTE_URL`) is optional; when set it is
checked as well and fails closed. The list only catches addresses OFAC has published: counsel sign-off is
still required before mainnet.

## Storage

`DATABASE_URL` = `${{Postgres.DATABASE_URL}}`. The `/app/data` volume (SQLite) is deprecated. Copy it once:

```
railway ssh -- node scripts/migrate-sqlite.ts --from /app/data/attesta.db
```

then detach the volume.

## Test GPU (`ENABLE_TEST_SKU`)

`ENABLE_TEST_SKU=1` adds a cheap test GPU, **RTX4090** (24 GB), next to H100 and H200. Leave it unset in
production: with any other value Attesta sells H100 and H200 only, exactly as before.

- Set it on **every** service that handles jobs: `attesta`, `attesta-worker` and each verifier seat. A
  seat without it cannot read RTX4090 lease evidence and votes it down.
- On Akash, RTX4090 is ordered as model `rtx4090` with 24Gi of GPU memory. Each GPU gets 4 CPU, 16 Gi of
  memory and 50 Gi of storage, with at most 1 GPU per node. `AKASH_CPU_PER_GPU`, `AKASH_MEM_GI_PER_GPU`
  and `AKASH_STORAGE_GI` still apply to H100/H200 only.
- Receipts name it "NVIDIA RTX 4090".
- `ENABLE_TEST_SKU=1 npm run akash:check` shows whether Akash has audited RTX 4090 capacity, and at what
  price.
- Preflight prints `WARN test GPU RTX4090 enabled` while it is on.

## Akash bond (`AKASH_BOND_AGREEMENT_ID`)

Akash capacity is resold under one account-level Timotheia performance bond, paid from `AKASH_PAYOUT_ADDRESS`.
`npm run akash:bond` prepares and checks it. It runs on any computer with the repo checked out, needs no
Railway variables, and never holds, reads or prints a private key, signs or sends anything.

1. Build the two transactions:

   ```
   npm run akash:bond -- --treasury <TREASURY_ADDRESS> --payout <AKASH_PAYOUT_ADDRESS> --amount <USDG> --expiry-hours 200
   ```

   `--executor` defaults to 0x6498389AE5307bFd386c81B981893389D53c37f2. The three addresses must be
   different, and `--expiry-hours` must be at least 200. The script asks Timotheia for an unsigned
   `performance_bond` (payer = payout, payee = treasury, arbiter = executor) and refuses to print anything
   unless:
   - both steps are on chain 4663 and sent from the payout address
   - the approve is on USDG, to the pinned Agreements contract, for no more than the bond
   - `createAgreement` (0x8952f925) goes to the pinned Agreements contract and decodes to the treasury,
     USDG, the exact amount, an expiry about `--expiry-hours` from now, and one attest condition by the
     executor
   - the ETH value is exactly Timotheia's fee, at most 0.02 ETH
2. In a browser where the payout wallet is installed, open the console on any page, paste the printed
   snippet and press Enter, within the hour Timotheia's fee quote is valid. The snippet:
   - stops unless the connected account is the payout address
   - switches to chain 4663
   - sends the approve, then `createAgreement`, waiting for each receipt
   - prints the agreement id from the `AgreementCreated` log, the two transaction hashes, and the
     https://timotheia.com/agreement/<id> link
3. Check it, then set `AKASH_BOND_AGREEMENT_ID` to the id:

   ```
   npm run akash:bond -- --check <agreementId> --treasury <TREASURY_ADDRESS> --payout <AKASH_PAYOUT_ADDRESS> [--min-amount <USDG>]
   ```

   This runs the API's bond checks against Timotheia's `GET /api/v1/agreements/{id}` and prints PASS or FAIL
   with the reasons. It checks that:
   - the payer is the payout address and the payee is the treasury
   - the asset is USDG and the amount is at least `--min-amount` (default 0)
   - the bond is not released, refunded or expired
   - it expires more than 7 days from now
   - it has an attest condition by the executor

## Before going live

Run `npm run preflight` with the production variables (for example `railway run npm run preflight`, or
`railway ssh -- npm run preflight`). It exits non-zero on any blocker: pins drifted from Timotheia's
`/api/v1/trust`, a verifier seat down, the indexer lagging, missing screening, geo or storage settings.
