# Attesta

**USDG in, attested GPU-hours out, receipts anyone can check.**

Attesta is an onchain-first marketplace for NVIDIA H100 and H200 GPU time on Robinhood Chain (chain id 4663), built for autonomous agents and human developers equally. Buyers pay in USDG. Escrow, streaming payment, provider bonds and disputes run through [Bull](https://www.bull.family) — Attesta never holds funds.

> Status: **pre-MVP**. Build-order step 1 (repo skeleton, OpenAPI, decisions log) is in place. No services run yet.

## Read first

| File | What it is |
| --- | --- |
| [`BUILD_BRIEF.md`](BUILD_BRIEF.md) | The design spec (v1.1, 30 Nov 2026). Source of truth for product rules. |
| [`OPEN_SOURCE_EDGE.md`](OPEN_SOURCE_EDGE.md) | Open-source dependencies to build on, with licenses. |
| [`DECISIONS.md`](DECISIONS.md) | Locked decisions vs defaults still pending confirmation. |
| [`CLAUDE.md`](CLAUDE.md) | Standing instructions for Claude Code. |
| [`openapi/openapi.yaml`](openapi/openapi.yaml) | REST API contract (`/v1`). |
| [`config/defaults.json`](config/defaults.json) | Product parameters (locked and pending). |
| [`docs/`](docs) | Legal checklist, threat model, Bull pins, diagrams, original `.docx` sources. |

## How it works

A buyer gets a 60-second quote, previews the exact spend against their policy, and funds a Bull stream for the next interval only (default 15 minutes). The provider proves the GPU with hardware attestation and signed DCGM metering; a 2-of-3 verifier panel (one seat openly held by Attesta) checks each interval. A failed check pauses the stream within seconds, unvested USDG goes back to the buyer, and every job ends with a public receipt that links to Bull's own receipt.

![System architecture](docs/diagrams/system-architecture.png)

## Layout

```
apps/        api, mcp, worker, indexer (Ponder), console
packages/    domain, policy, receipts, attestation, settlement-bull, sdk-ts, sdk-py, eslint-config
adapters/    runpod (consent-gated), akash (allowlist), direct
daemons/     provider-agent, verifier
openapi/     REST source of truth
config/      product parameters
contracts/   empty in MVP
tests/       e2e, fixtures
docs/        legal, threat model, Bull pins, diagrams
```

## Development

Requires Node 22+ and pnpm 9+ (`corepack enable`).

```sh
pnpm install
pnpm lint:openapi
```

Workspace packages are added as each build-order step lands (see `BUILD_BRIEF.md` §16).

## License

Proprietary — all rights reserved. See [`LICENSE`](LICENSE). This is a default pending confirmation (see `DECISIONS.md` D-04); do not relicense without a recorded decision.
