# Decisions

Status of every product decision in `BUILD_BRIEF.md` v1.1. **Locked** items are never changed in code without a new entry here signed off by the product owner. **Default** items are implemented now but must stay configurable (see `config/defaults.json`) until confirmed. **Open** items have no default yet; code must leave a clear seam.

Format for changes: add a dated row under "Change log" and update the table. Never silently edit a locked row.

## Locked (confirmed 30 Nov 2026)

| ID | Decision | Brief ref |
| --- | --- | --- |
| L-01 | Onchain-first on Robinhood Chain, chain id `4663`. Pay asset is USDG (`0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, 6 decimals). | §2 |
| L-02 | No KYB. Trust = provider bonds, hardware attestation, onchain reputation, wallet sanctions screening, IP geo-blocking. | Instructions |
| L-03 | Escrow, streams, bonds and disputes go through Bull. Attesta never custodies funds. Provider collateral is a Bull `performance_bond`. | §5.1 |
| L-04 | Every billable interval needs signed usage metering. Full TEE attestation only for the `confidential` class. | §5.3 |
| L-05 | Take rate: 5% of settled job value; 3% for bonded and attested direct providers. No card-top-up surcharge. Bull protocol fee (0.5%, min $0.05, max $250, paid in ETH) disclosed on every quote. | §2, §3.1 |
| L-06 | Attesta token exists in the design but utility is **deferred — do not implement**. Never the payment coin. | §7 |
| L-07 | Launch SKUs: H100 and H200 only (1–8 GPUs). | §2 |
| L-08 | Agents and human developers targeted equally. | Instructions |
| L-09 | Launch supply: RunPod Secure Cloud (only after written reseller consent), Akash audited providers only, direct providers. | §5.6–5.7 |
| L-10 | Access surfaces: REST, TypeScript SDK, Python SDK, MCP server, x402. | Instructions |
| L-11 | Three trust classes on every offer, quote, job and receipt: `aggregated`, `bonded_attested`, `confidential`. | §3.2 Conflict C |
| L-12 | Job cap: $1,000 USDG per job until Bull is audited. | §2 |
| L-13 | Verifier panel 2-of-3, one seat openly held by Attesta and disclosed. Executor wallet relays the panel to Bull and is not a voting seat. | §5.2 |

## Defaults pending confirmation

| ID | Default | Config key | Brief ref |
| --- | --- | --- | --- |
| D-01 | Bond floors: $500 USDG single H100/H200; $2,000 multi-GPU node; higher for `confidential` (placeholder $5,000). Aggregated providers may bond at account level. | `bond_floor_usdg.*` | §5.4 |
| D-02 | Settlement interval 15 minutes (max buyer exposure = one interval). | `settlement_interval_minutes` | §3.2 Conflict A |
| D-03 | Minimum job size $10 USDG. | `min_job_usdg` | §13 |
| D-04 | Attesta source license: closed / proprietary. | — (`LICENSE`) | §13 |

The `confidential` bond floor amount is not in the brief ("higher for confidential hosts"); `5000` is a placeholder chosen here and needs a decision.

## Open (no default yet)

| ID | Question | Brief ref |
| --- | --- | --- |
| O-01 | Slash schedule for `performance_bond` attestations. Proposed: up to one interval of provider net plus a published penalty, capped at the bond. | §6.4, §13 |
| O-02 | May Attesta sign stream cancel on the buyer's behalf at close (terms + session key)? | §6.3, §13 |
| O-03 | x402 facilitator vs self-verification on Robinhood Chain. Working assumption: self-verify if the scheme supports it. | §5.12 |
| O-04 | Sanctions provider: OpenSanctions yente self-hosted, commercial API, or both. | §5.21 |
| O-05 | Geo policy: blocked countries/regions for buyers and providers. | §5.21 |
| O-06 | Operator wallets: treasury, executor, partner `?ref=`, Attesta verifier seat — addresses and key holders. | §5.19 |
| O-07 | Make-good reserve if funds are stuck in unaudited contracts. | §12 |
| O-08 | Brand / legal entity that signs RunPod consent and terms. | §12 |

## Prerequisites (blockers for production, not for staging)

Tracked in [`docs/legal-checklist.md`](docs/legal-checklist.md). The RunPod adapter stays behind `RUNPOD_LISTING_ENABLED=false` until the consent artifact is stored.

## Change log

| Date | Change | By |
| --- | --- | --- |
| 2026-11-30 | Initial record from Build Brief v1.1. | repo setup |
