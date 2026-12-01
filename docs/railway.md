# Running Attesta on Railway

All times in this document and in the services are UTC.

## Services

| Service | Start command | Public domain | Notes |
|---|---|---|---|
| `attesta` (API) | `node src/main.ts` | yes, behind Cloudflare | serves HTTP, never ticks in live mode; refuses to start unless all three verifier seats are healthy |
| `attesta-worker` | `node src/worker-main.ts` | **no** (opens no port) | config file `railway.worker.toml` (no HTTP healthcheck); BULL_MODE=http only; same variables as the API. Run 1-2 replicas: only the holder of the leader lease ticks, a standby takes over within 30 s |
| `verifier-0` (Attesta seat) | `node daemons/verifier.ts` | **no** | `VERIFIER_SEAT=0`, the disclosed Attesta seat |
| `verifier-1` | `node daemons/verifier.ts` | **no** | `VERIFIER_SEAT=1`, independent seat |
| `verifier-2` | `node daemons/verifier.ts` | **no** | `VERIFIER_SEAT=2`, independent seat |
| `attesta-indexer` | `Dockerfile.indexer` (config file `railway.indexer.toml`) | **no** | Ponder (`indexer/`); variables in `indexer/.env.example` (`PONDER_RPC_URL_4663` = a dedicated RPC, `DATABASE_URL`, `DATABASE_SCHEMA`). Set `INDEXER_URL=http://attesta-indexer.railway.internal:42069` on the API and the worker. `/ready` is 503 until the backfill is done; funding answers 503 `indexer_lagging` until then |
| Postgres | Railway plugin | no | `DATABASE_URL` for the API and the indexer |

The API, the worker and the three verifier seats build from the same repository and Dockerfile; only the start command and variables differ.
Give the verifier and indexer services **no public domain**: they are reached over Railway's private network
(`http://<service>.railway.internal:<port>`).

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

- `VERIFIER_URLS` = `http://verifier-0.railway.internal:8081,http://verifier-1.railway.internal:8081,http://verifier-2.railway.internal:8081`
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
  `attesta_tick_duration_ms`, `attesta_rate_limited_total`. `/metrics` is off without the token.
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

## Before going live

Run `npm run preflight` with the production variables (for example `railway run npm run preflight`, or
`railway ssh -- npm run preflight`). It exits non-zero on any blocker: pins drifted from Bull's
`/api/v1/trust`, a verifier seat down, the indexer lagging, missing screening, geo or storage settings.
