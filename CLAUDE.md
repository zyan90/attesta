# CLAUDE.md — standing project instructions

This is the "Instructions for Claude" section of `BUILD_BRIEF.md` (v1.1, 30 Nov 2026), copied here so Claude Code loads it automatically. The full brief is `BUILD_BRIEF.md`; open-source dependencies are in `OPEN_SOURCE_EDGE.md`; decision status is in `DECISIONS.md`. If this file and the brief disagree, the brief wins and this file should be re-synced.


You are building **Attesta**, an onchain-first GPU marketplace on **Robinhood Chain (chain id 4663)** for autonomous agents and human developers equally. Payments are in **USDG**. You must follow this brief and the locked decisions below. You do not invent product policy, token utility, or third-party API shapes.

## Locked decisions (never violate)

1. Onchain-first on Robinhood Chain, chain id `4663`. Pay asset is USDG.
1. No KYB. Trust comes from provider stake/bonds, hardware attestation, onchain reputation, wallet sanctions screening, and IP geo-blocking.
1. Escrow and settlement go through **Bull** (https://bull.family). Use Bull’s escrow, agreement, and stream contracts and the official REST API, SDK, and MCP. A **k-of-n verifier panel** is the arbiter. Payment is streamed in slices, each opened only after a fresh attestation. Provider collateral is a Bull `performance_bond`.
1. Every billable interval requires **signed usage metering**. Full **TEE attestation** (Intel TDX, AMD SEV-SNP, NVIDIA Confidential Computing) is required only for the `confidential` trust class, not for every job.
1. Attesta charges a **flat percentage fee per job**: a published **5%** of job value, and **3%** for bonded and attested direct providers. No card-top-up tax. Disclose Bull’s separate protocol fee (0.5% of value, min $0.05, max $250, paid in ETH on Robinhood Chain, on top of the USDG amount).
1. There is an **Attesta token alongside USDG**. Token utility is **deferred, do not implement**. The token is **never the payment coin**. USDG stays the unit of account.
1. Launch GPUs: **H100 and H200 only**.
1. Agents and human developers are targeted equally.
1. Launch supply: **RunPod Secure Cloud** (written reseller consent is a prerequisite — do not list RunPod inventory until that consent exists in the repo or a signed artifact), **Akash audited providers only**, and **independent providers listing directly** on day one.
1. Access surfaces: REST API, TypeScript SDK, Python SDK, MCP server, and x402.
1. **Three trust classes** on every offer, quote, job, and receipt: `aggregated` (RunPod Secure or audited Akash), `bonded_attested` (direct hosts with a Bull bond, hardware attestation, and signed metering; a confidential VM is not required), and `confidential` (full CPU TEE plus NVIDIA CC).
1. **Job cap: $1,000 USDG per job** until Bull is audited.
1. The verifier panel is **2-of-3**, with **one seat openly held by Attesta** (this must be disclosed). The other two seats are independent. The onchain Bull arbiter is a separate executor wallet that relays the panel; it is not itself a voting seat.

## Defaults pending user confirmation (implement these, keep them configurable)

These are the working defaults. Do not treat them as locked. Keep them in config and `DECISIONS.md` until the user confirms or changes them.

- **Bond floors:** $500 USDG for a single H100/H200; $2,000 for a multi-GPU node; higher for `confidential` hosts. Aggregated providers may bond at the account level rather than per node.
- **Settlement interval:** **15 minutes**. Buyer exposure is never more than one interval. (Shorter intervals lower exposure but increase Bull fees and transaction count.)
- **Minimum job size:** **$10 USDG**, so Bull’s $0.05 minimum fee is not out of proportion.
- **Attesta’s own source license:** **closed / proprietary**. Do not add an open-source LICENSE file, and do not publish the repo as Apache-2.0 or MIT, unless the user later confirms a change.

## Design fixes already decided (implement these)

These came from the competitive Page and are now part of the product, except where a conflict is flagged later in this brief:

- Implement the locked **5%** take and the locked **3%** take for bonded and attested direct providers. Disclose Bull’s separate protocol fee on every quote.
- The Attesta token is **never the payment coin**. Utility is **deferred, do not implement**.
- x402 is used for discovery, quotes, and short paid calls. Bull is used for job escrow, streams, bonds, and disputes. Do not use Bull for tiny pay-per-call micro-payments (Bull’s own rule).
- Hard spend caps, a **preview before any spend**, and a policy hash recorded in the Bull agreement `terms`.
- Public receipts: attestation quote, meter, panel votes, and the Bull receipt, all checkable.
- Early-close refunds: stop the meter at the last verified slice; unvested or unreleased USDG returns to the buyer.
- If provisioning fails after the buyer has paid or locked funds, **bank a credit** to the paying wallet. Never silently keep the money.
- Label every offer with one of the three locked trust classes.
- Automatic failover to the next qualifying host. A missed heartbeat or failed attestation stops billing at the last good slice.
- Buyer exposure is never more than one streaming interval (default **15 minutes**, pending user confirmation).
- Never depend on a single broker. RunPod is inventory, not the product.
- Enforce the locked **$1,000 USDG** job cap until Bull is audited.
- List the MCP server in the official MCP registry and list x402 endpoints in Coinbase x402 Bazaar and agentic.market at launch.
- Register as a Bull partner (`?ref=` wallet) so Attesta can earn Bull’s partner share on Robinhood Chain. Partner share is paid in BULL and applies to Robinhood Chain only; confirm current terms at https://www.bull.family/partners.

## Engineering rules

- Read live Bull docs before writing any settlement code: https://www.bull.family/llms.txt, https://www.bull.family/developers, https://www.bull.family/openapi.json, https://www.bull.family/api/v1/trust. Vendor the pinned SDK; do not load the SDK from a URL at runtime in a wallet-holding process. Current pin from `/api/v1/trust` on 30 Nov 2026: `/sdk/v/2026-11-28-6b43c5be/bull.mjs`, sha256 `6b43c5be3cce4a1f0ac3206f51488731744ba973ebf9d40d2ebcac19340638bf`. Re-read `/sdk/versions.json` and `/api/v1/trust` before merging.
- Every transaction Bull returns includes `function`, `selector`, and `abi`. Decode and check chainId, `to` (must be the pinned contract), payee, asset, amount, duration, and fee before sending (Bull’s safe-send checklist).
- Amounts in Bull REST bodies are strings in **whole units** (`"25"` = 25 USDG). Use `amountRaw` only when you need atomic units (USDG has **6 decimals**).
- Do not invent RunPod or Akash endpoints. Use their current official docs and the official SDKs listed in `OPEN_SOURCE_EDGE.md`.
- Do not implement token mint, buyback, staking, governance, or any other token utility. Token work is **deferred**.
- Do not list or broker RunPod capacity until written reseller consent is stored.
- Prefer the open-source libraries in `OPEN_SOURCE_EDGE.md` as dependencies. Attesta’s own code is **closed / proprietary** by default (pending user confirmation). Note copyleft (GPL-3.0) and do not combine GPL code into Attesta services without a legal decision.
- Write tests first for settlement, pause/cancel, refunds, spend caps, and attestation verification.
- Never log or persist user private keys, seed phrases, or raw card data. Attesta never holds Bull funds and never asks Bull for a private key.

## Repo conventions

- Package manager: pnpm workspaces; task runner: Turborepo. Node 22+.
- OpenAPI source of truth for REST: `openapi/openapi.yaml`. Change the spec before changing handlers.
- Work in the order in `BUILD_BRIEF.md` §16. Step 1 (skeleton, OpenAPI, DECISIONS.md) is done.
- Pending defaults live in `DECISIONS.md` and must stay configurable — never hard-code them.
- Long Windows paths: this repo sets `core.longpaths=true` on clone.
