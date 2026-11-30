# Attesta Build Brief

*Version 1.1 — 30 November 2026*

**Audience:** Claude (Claude Code) and any engineer implementing Attesta.  
**Version:** 1.1  
**Date:** 30 November 2026  
**Status:** Design after applying the competitive Page recommendations, then recording user decisions of 30 November 2026 (three trust classes confirmed; 5%/3% take confirmed; $1,000 job cap confirmed; 2-of-3 panel with one disclosed Attesta seat confirmed; token utility deferred and not to be implemented; bond floors, 15-minute interval, $10 minimum job, and a closed/proprietary license kept as defaults pending confirmation).  
**Companion:** `OPEN_SOURCE_EDGE.md` — open-source projects that give Attesta an edge.

Bull facts in this brief were read on 30 Nov 2026 from https://www.bull.family/llms.txt, https://www.bull.family/developers, https://www.bull.family/api/v1, https://www.bull.family/api/v1/trust, and recipe pages under https://www.bull.family/api/v1/recipes?id=. If a live page disagrees with this brief, the live page wins. Do not invent Bull, RunPod, or Akash API fields.

## Instructions for Claude

Copy everything in this section into the Claude Code session as the standing project instructions.

You are building **Attesta**, an onchain-first GPU marketplace on **Robinhood Chain (chain id 4663)** for autonomous agents and human developers equally. Payments are in **USDG**. You must follow this brief and the locked decisions below. You do not invent product policy, token utility, or third-party API shapes.

### Locked decisions (never violate)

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

### Defaults pending user confirmation (implement these, keep them configurable)

These are the working defaults. Do not treat them as locked. Keep them in config and `DECISIONS.md` until the user confirms or changes them.

- **Bond floors:** $500 USDG for a single H100/H200; $2,000 for a multi-GPU node; higher for `confidential` hosts. Aggregated providers may bond at the account level rather than per node.
- **Settlement interval:** **15 minutes**. Buyer exposure is never more than one interval. (Shorter intervals lower exposure but increase Bull fees and transaction count.)
- **Minimum job size:** **$10 USDG**, so Bull’s $0.05 minimum fee is not out of proportion.
- **Attesta’s own source license:** **closed / proprietary**. Do not add an open-source LICENSE file, and do not publish the repo as Apache-2.0 or MIT, unless the user later confirms a change.

### Design fixes already decided (implement these)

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

### Engineering rules

- Read live Bull docs before writing any settlement code: https://www.bull.family/llms.txt, https://www.bull.family/developers, https://www.bull.family/openapi.json, https://www.bull.family/api/v1/trust. Vendor the pinned SDK; do not load the SDK from a URL at runtime in a wallet-holding process. Current pin from `/api/v1/trust` on 30 Nov 2026: `/sdk/v/2026-11-28-6b43c5be/bull.mjs`, sha256 `6b43c5be3cce4a1f0ac3206f51488731744ba973ebf9d40d2ebcac19340638bf`. Re-read `/sdk/versions.json` and `/api/v1/trust` before merging.
- Every transaction Bull returns includes `function`, `selector`, and `abi`. Decode and check chainId, `to` (must be the pinned contract), payee, asset, amount, duration, and fee before sending (Bull’s safe-send checklist).
- Amounts in Bull REST bodies are strings in **whole units** (`"25"` = 25 USDG). Use `amountRaw` only when you need atomic units (USDG has **6 decimals**).
- Do not invent RunPod or Akash endpoints. Use their current official docs and the official SDKs listed in `OPEN_SOURCE_EDGE.md`.
- Do not implement token mint, buyback, staking, governance, or any other token utility. Token work is **deferred**.
- Do not list or broker RunPod capacity until written reseller consent is stored.
- Prefer the open-source libraries in `OPEN_SOURCE_EDGE.md` as dependencies. Attesta’s own code is **closed / proprietary** by default (pending user confirmation). Note copyleft (GPL-3.0) and do not combine GPL code into Attesta services without a legal decision.
- Write tests first for settlement, pause/cancel, refunds, spend caps, and attestation verification.
- Never log or persist user private keys, seed phrases, or raw card data. Attesta never holds Bull funds and never asks Bull for a private key.

## 1. Vision and positioning

Attesta is the trusted compute marketplace where an agent or a developer can discover, reserve, and pay for H100/H200 time in USDG, with delivery proven and settlement non-custodial.

**Positioning line:** USDG in, attested GPU-hours out, receipts anyone can check.

**Compared with onchain and agent-native rivals (as of 30 Nov 2026):**

| Rival | What they do well | How Attesta is different |
| --- | --- | --- |
| Prism | Already live on Robinhood Chain with MCP, USDG escrow, spend caps, x402, early-close refunds | Attesta launches on H100/H200, multi-source supply, k-of-n verification, Bull streaming plus bonds. Prism is often 1–3 workstation cards from one broker. |
| Akash | Mature permissionless catalog, MCP, optional TEE, ACT escrow per block | Attesta pays per *verified* hour, not per block of time, and settles in USDG via Bull. |
| io.net | Large DePIN, Agent Cloud MCP, x402 top-ups | Attesta does not keep a first unearned hour; TEE plus panel rather than hourly hash puzzles; USDG not $IO. |
| Aethir | Enterprise DePIN | No 20% protocol fee, no 45-day vest, no KYC to withdraw, no payment in a volatile token. |
| Spheron | Best assistant spend guards | Same class of caps, but onchain with Bull receipts and a trust protocol, not only an aggregator console. |
| Fluence | MCP and x402, then sunset its onchain rollup | Keep settlement onchain but make it as reliable as a balance debit: pinned contracts, receipts, automatic refunds, no custom unaudited ledger. |
| V-Pod / Gate402 | Agent-native x402 | Attesta is a real H100/H200 job market with escrow, not only per-call inference or an empty GPU catalog. |
| Gensyn / Ritual / Render / Bittensor / Golem / Nosana | Various verification or token models | Attesta is a general H100/H200 rental market paid in USDG, with optional later result-verification, not a training coprocessor or emission game. |

**Non-goals for MVP:** owning GPUs or data centres; becoming a general cloud account; paying in the Attesta token; consumer 4090/5090 catalog (post-MVP); result-correctness proofs (optional later tier).

## 2. Locked product rules (detail)

- **Chain:** Robinhood Chain, id `4663`. Explorer used by Bull: https://robinhoodchain.blockscout.com. USDG token (official Robinhood docs, https://docs.robinhood.com/chain/contracts/): `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, 6 decimals (Paxos Global Dollar). Gas is ETH.
- **Bull contracts on Robinhood Chain** (https://www.bull.family/api/v1/trust, 30 Nov 2026): escrow `0xd961cA37e339E14e0D3478383a252E218fe7aa4a`, agreement `0x7AB58fAAe65eFCF0037635382cAA546EaC233DA6`, stream `0xF02aD48D7Ae63F17941E78AAF228C1450Db13891`. Audit status: **none**. Robinhood contracts were **not** recorded as explorer-verified. Pin these addresses and re-check `/api/v1/trust` before every release.
- **Who holds money:** the Bull contracts, never Attesta, never Bull the company.
- **Who the buyer and seller are:** the buyer’s wallet (human or agent) and the provider’s wallet (or a per-job provider hot wallet). Attesta may be a payee share and the operator of verifier wallets, not a custodian.
- **Launch SKUs:** 1–8x NVIDIA H100 (80 GB, prefer SXM when available) and H200 (141 GB). No other GPU types in the public catalog until a later milestone.
- **Trust classes (confirmed):** `aggregated`, `bonded_attested`, and `confidential`, as defined in the locked decisions. TEE is required only for `confidential`.
- **Take rate (confirmed):** 5% of settled job value; 3% for bonded and attested direct providers. No card-top-up tax. Bull’s protocol fee is separate and must be disclosed.
- **Job cap (confirmed):** $1,000 USDG per job until Bull is audited.
- **Verifier panel (confirmed):** 2-of-3, with one seat openly held by Attesta and disclosed. Independent operators hold the other two seats. A separate executor wallet relays the panel to Bull.
- **Token (deferred):** an Attesta token exists in the design alongside USDG but utility is deferred and must not be implemented. It is never the payment coin.
- **Defaults pending confirmation:** bond floors ($500 single / $2,000 multi-GPU / higher for confidential); 15-minute settlement interval; $10 USDG minimum job; Attesta source license closed / proprietary.

## 3. Applied competitive fixes and conflicts

### 3.1 Fixes now in the design

1. **Published take rate (confirmed):** 5% of settled job value (USDG). Direct, bonded, and attested hosts: **3%**. No fiat card-top-up surcharge.
1. **Fee honesty:** quotes show Attesta fee, estimated Bull protocol fee in ETH, and estimated gas. Total cost is not a surprise.
1. **Token is not money:** see §7. Utility is **deferred, do not implement**.
1. **x402 discovery:** `search` and `quote` can be paid or unpaid; short reservations and inference (if any) may use x402 `exact`. Jobs use Bull.
1. **Spend policy engine:** hourly cap, session/lifetime budget, max run time, preview-before-spend, max 10 state-changing confirmed actions per hour per connection, policy hash in Bull `terms`.
1. **Public receipts** for every settled or refunded job.
1. **Early close** refunds unvested/unreleased USDG.
1. **Failed provision → wallet credit**, never a silent take.
1. **Trust classes (confirmed)** on every offer, quote, job, and receipt: `aggregated`, `bonded_attested`, `confidential`.
1. **Failover** and automatic stop-the-clock on failed attestation or missed heartbeat.
1. **Dispute log** public, time-boxed; panel votes published.
1. **Job size cap (confirmed):** $1,000 USDG per job until Bull is audited.
1. **Multi-source supply** from day one, once RunPod consent exists; Akash audited only; direct hosts unblocked.
1. **Optional later tier:** result verification (Gensyn-style refereed re-execution) after MVP. Not required to launch.
1. **Random spot-checks** on bonded hosts, including aggregated inventory.
1. **Session keys** for agents (scoped, expiries, spending limits).
1. **Verifier economics:** USDG bonds, rotation, published votes, and slashing for false attestations. Token-denominated stake is deferred with the rest of §7.

### 3.2 Conflicts with locked decisions (keep the lock, flag the tension)

**Conflict A — Bull streams vest by wall-clock, not by verification events.**  
Locked: “Payment streams per verified GPU-hour.”  
Live Bull stream recipe (https://www.bull.family/api/v1/recipes?id=stream-pay): the payee’s share unlocks **linearly over time**; the payer can **cancel** and recover the unvested part; an optional **single** arbiter can **pause and resume** (clock stops) but **can never move funds**. This is not “release only when a verifier signs a GPU-hour.”

**Resolution (implement this, do not invent a new Bull primitive):**

- Open a stream only for the **next interval** (default **15 minutes**, pending user confirmation; this is the maximum buyer exposure), and only after the current interval’s attestation is fresh.
- The stream arbiter is an Attesta-controlled wallet that pauses immediately on failed attestation, missed heartbeat, or policy trip. Pause must happen within seconds, not minutes.
- On early close or failure: the **payer cancels**. Vested USDG stays with the provider; unvested USDG returns to the buyer. That is the early-close refund.
- After a verified interval, open the next 15-minute stream (or stop).
- For reserved jobs of 2–8 hours, you **may** use Bull `milestones` (2–8 steps, arbiter confirms each step) as an alternative to rolling streams. Do not assume milestones support more than 8 steps (Bull limit).
- Disputes and final release of a held amount use the `panel` template (k of n, 1–10 voters) or `confirmed_with_cooling` where a cooling window is wanted.
**Conflict B —** `performance_bond` **and stream** `arbiter` **are a single wallet;** `panel` **is a separate template.**  
Locked: “a k-of-n verifier panel is the arbiter.”  
Live: `panel` releases a payment when k of n vote; `performance_bond` takes one `arbiter`; streams take one optional `arbiter`. There is no documented “k-of-n performance bond” template.

**Resolution:** Run the k-of-n panel **offchain with an onchain-public vote log**. A threshold or designated **executor wallet** (the “onchain arbiter”) only calls Bull `attest` / pause / resume after k votes are recorded. The executor wallet must not be the payer or payee. Document this trust assumption: users trust the executor to faithfully relay the panel. Longer term, a user-confirmed custom contract or a multisig of panel members can replace the executor if Bull still has no native k-of-n bond.

**Conflict C — TEE required vs empty catalog.**  
Locked: verification is TEE attestation plus signed metering.  
The competitive plan said a bonded-but-not-confidential tier must exist, because full TDX/SEV+NVIDIA CC inventory will be thin, especially on aggregated RunPod/Akash supply.

**Resolution (confirmed):** ship **three trust classes**. Class `confidential` requires full CPU TEE + NVIDIA CC. Class `bonded_attested` requires a Bull bond plus hardware attestation (GPU attestation / platform quote) and signed metering, even if the workload is not in a confidential VM. Class `aggregated` is RunPod Secure or audited Akash, with tighter caps, more frequent checks, and no claim of confidentiality. TEE is not required on every job.

**Conflict D — budget SKUs (4090/5090/L40S).**  
The Page recommended adding them after the trust loop is proven. The lock is H100/H200 only at launch. **Keep the lock.** Put budget SKUs in a post-MVP milestone only.

## 4. System architecture

### 4.1 High-level

![System architecture](docs/diagrams/system-architecture.png)

*System architecture*

### 4.2 Process layout (suggested)

- `apps/api` — public REST, auth, policy, webhooks.
- `apps/mcp` — MCP (Streamable HTTP) in front of the same domain services.
- `apps/x402` — paid routes, or the same API with 402 handling.
- `apps/worker` — queues: provision, attest, meter, settle, failover, sanctions refresh.
- `apps/indexer` — Ponder indexer for Bull contract events on 4663.
- `apps/console` — human web app (can lag the API in MVP).
- `services/policy`, `services/catalog`, `services/jobs`, `services/settlement`, `services/attestation`, `services/providers`, `services/receipts`.
- `adapters/runpod`, `adapters/akash`, `adapters/direct`.
- `daemons/provider-agent` — installed on direct hosts.
- `daemons/verifier` — panel member software.
All apps share the same Postgres, Redis, and queue. No app holds custody of user USDG.

## 5. Components

### 5.1 Contracts and Bull integration

Attesta does **not** ship its own escrow, stream, or bond contracts in MVP. All settlement is Bull on Robinhood Chain. Custom Attesta contracts (receipt registry, reputation, optional token) are post-MVP or gated on user confirmation and audit.

#### 5.1.1 Official surfaces (verified 30 Nov 2026)

| Surface | URL / note |
| --- | --- |
| Machine-readable product | https://www.bull.family/llms.txt |
| Human developer docs | https://www.bull.family/developers |
| REST catalog | https://www.bull.family/api/v1 (no API key) |
| OpenAPI | https://www.bull.family/openapi.json |
| Trust / audit / pins | https://www.bull.family/api/v1/trust |
| Recipes | https://www.bull.family/api/v1/recipes and `?id=` |
| MCP | https://www.bull.family/api/mcp |
| SDK index | https://www.bull.family/sdk/versions.json |
| Partner program | https://www.bull.family/partners |

#### 5.1.2 Templates we will use (from live recipes)

| Template | Recipe id | Role in Attesta | Documented limits |
| --- | --- | --- | --- |
| `panel` | `k-of-n-panel` | Held amounts, final release, disputes | 1–10 voters, threshold k, default 72h expiry, then refund |
| `performance_bond` | `performance-bond` | Provider collateral, slashed on failure | Single arbiter; `revokeBy` after expiry; `attest` for slashing |
| `stream` | `stream-pay` | Rolling verified GPU-hour payouts | Linear vest; payer cancel recovers unvested; optional single arbiter may pause/resume only |
| `split_payment` | `split-revenue` | Split fee vs provider share if used for a lump sum | 2–10 payees, fixed percentages |
| `milestones` | (listed in llms.txt) | Optional for reserved 2–8 hour jobs | 2–8 milestones |
| `confirmed_with_cooling` | (listed in llms.txt) | Optional cooling before release | Confirm, then wait |

Prefer **streams for the provider net amount** and a **separate small agreement or split** for Attesta’s 5% (or 3%) fee, so unused fee is refundable when a job ends early. Do not silently keep the unused take.

If a single stream cannot cleanly express a fee split, open:

- Stream A: buyer → provider, amount = `provider_net` for the next interval.
- Agreement B (or a second stream / `split_payment`): buyer → Attesta treasury, amount = Attesta fee for that interval.
Refund unused B on cancel. **Mark as design, not a documented Bull** **“fee-share stream”** **primitive.** Re-check recipes before coding; if a documented pattern appears, prefer it.

#### 5.1.3 REST and SDK (do not invent fields)

From `/llms.txt` and `/api/v1` (30 Nov 2026). Re-fetch before implementation.

Common POST rules:

- `chain`: `"robinhood"` for this product.
- `asset`: `"usdg"` (or `"eth"`, `"weth"` — Attesta quotes and jobs use `"usdg"` only).
- `payer`, `payee`, `arbiter`, `voters[]`: Ethereum addresses.
- Amounts: strings in whole units (`"25"`). `amountRaw` is atomic (USDG 6 decimals).
- `expiryHours`: default 72 when omitted.
Known routes (names as published; confirm request/response schemas against OpenAPI, do not invent extra properties):

- `POST /api/v1/agreements` — template-backed agreement. Documented template names include `simple`, `confirmed`, `confirmed_with_cooling`, `milestones`, `panel`.
- `POST /api/v1/agreements/{id}/sign` — add a signature.
- `POST /api/v1/templates/{id}` — start from a template (`performance_bond` is documented here).
- `POST /api/v1/agreements/watch` — webhook when an agreement settles.
- `GET /api/v1/agreements/{id}` — load an agreement.
- `POST /api/v1/streams` — create a stream. Fields documented in the stream recipe: `payer`, `payee`, `amount`, `asset`, `durationHours`, `chain`, optional `arbiter`. Returns unsigned `transactions[]`, plus `streamId` and `depositId` once sent. Duration cap: **unverified against OpenAPI at brief time — do not assume a maximum**.
- `POST /api/v1/swaps` — RFQ instant swap. **Not used for job settlement.** Keep out of the job path.
- `GET /api/v1/receipts/{dealId}?chain=` — receipt. 404 until the deal exists.
- `GET /api/v1/agents/{wallet}` — public on-chain reputation.
- `GET /api/v1/status/{wallet}` — recent confirmed activity.
- `GET /api/v1/activity?chain=&limit=`
- `GET /api/v1/chains`, `GET /api/v1/assets`, `GET /api/v1/tokens?chain=`
- `GET /api/v1/trust` — audit and bytecode pins.
- x402: `GET /api/x402/discovery`, `POST /api/x402/{network}/{asset}/{payee}/{amountRaw}` (atomic units).
SDK (from llms.txt): `createAgreement`, `signAgreement`, `createFromTemplate`, `createStream`, `createSwap`, `watchAgreement`, `getAgreement`, `getReceipt`, `getReputation`, `getStatus`, `x402Paid`, `x402Discovery`, `chains`, `assets`.

**Safe-send checklist (mandatory, from Bull):** every tx includes `function`, `selector`, `abi`. Check `chainId`, `to` (pinned contract), payee, asset, amount, duration, and fee before the user or session key signs. Use `call` or the SDK’s `prepare`.

**Fees (from** `/api/v1` **and llms.txt):** agreements, templates, streams, and vesting: **0.5% of value**, **min $0.05**, **max $250**, paid by the **payer in the chain’s native coin (ETH on Robinhood) on top of the agreement amount**. Instant swap is a different schedule (2.5% / 2% / 1.5%) — do not use it for jobs. Tiny pay-per-call should use **x402 exact**, not Bull.

**Partner referral:** `?ref=<0xWallet>` on API or SDK calls. On Robinhood Chain only, the partner earns **half of Bull’s fee**, paid in **BULL** (`0x30768B5482e5dd8a2487cE0BE61E01fA03Af37ff`). Confirm the operator wallet and current terms before enabling.

**Current product status:** Bull is **beta**. Trust API reported **audit: none**. Pin SDK and contracts. Cap job size until an audit is published.

**Webhook and receipt identity:** persist `dealId`, `streamId`, `depositId`, `agreement id`, and `txHash` on the job. Treat Bull receipts as the canonical settlement proof and mirror them in Attesta receipts.

#### 5.1.4 Mapping locked words to Bull objects

| Attesta concept | Bull object |
| --- | --- |
| Escrow for the next interval | Stream deposit (`createStream`) or a `panel` / `milestones` agreement |
| Payment per verified slice | Default **15-minute** stream (pending user confirmation) opened after a fresh attestation; arbiter pause; payer cancel on fail or early close |
| Provider collateral | `POST /api/v1/templates/performance_bond` (or `createFromTemplate(&#39;performance_bond&#39;)`) |
| Verifier panel | Offchain k-of-n + executor wallet as the documented single `arbiter` |
| Attesta fee | Separate agreement or split; unused fee refunded |
| Public receipt | `GET /api/v1/receipts/{dealId}` plus Attesta attestation artifacts |
| Reputation seed | `GET /api/v1/agents/{wallet}` plus Attesta’s own counters |

### 5.2 Verifier panel

- Panel size at launch (confirmed): **3 verifiers, threshold 2** (2-of-3). Configurable per trust class later. Bull’s `panel` template allows at most 10 voters; stay inside that if a held amount is released by the template itself.
- Members: two independent operators running `daemons/verifier`, plus **one seat openly held by Attesta**. That Attesta seat must be disclosed on every receipt and in the terms. The panel executor wallet is a fourth key, used only to relay, and is not a voting seat.
- Each job (or each streaming interval) is assigned a panel. Votes and comments are written to the receipt log immediately, including minority votes.
- Vote types: `attest_ok`, `attest_fail`, `meter_ok`, `meter_fail`, `slash_bond`, `pause_stream`, `resume_stream`, `credit_buyer`.
- Quorum timeout: 60 seconds for heartbeat/attestation checks; 30 minutes for disputes. If quorum is missed on a live interval, the executor **pauses the stream** and the job enters `degraded` / failover.
- Verifier identity: a registered wallet plus a TLS-authenticated daemon. Stake: a USDG `performance_bond` that can be slashed for signing a false attestation. Token-denominated stake is deferred with §7.
- The executor wallet is a 2-of-3 (or 2-of-2) Attesta operations multisig if possible; if not, a hardware-backed hot wallet with strict policy and alerting. It must never be the same as the treasury payee.

### 5.3 Attestation and metering agent

Two artifacts are required for a billable interval:

1. **Hardware attestation** appropriate to the trust class.
1. **Signed usage metering** covering that interval.

#### 5.3.1 Attestation by trust class

`confidential`

- CPU: Intel TDX or AMD SEV-SNP quote for the VM that is running the job.
- GPU: NVIDIA Confidential Computing attestation for H100/H200 (and NVSwitch if a multi-GPU node uses it).
- Preferred stack: NVIDIA nvtrust (C++ SDK/CLI; the Python package is deprecated), plus Dstack-TEE/dstack or Phala dstack for confidential VM lifecycle, plus Automata (or equivalent) if/when onchain quote verification is added. See `OPEN_SOURCE_EDGE.md`.
- Attesta verifies quotes against vendor roots and a provider-registered measurement (MRTD / firmware / GPU RIM). A quote that does not match the registered measurement is a fail.
`bonded_attested`

- GPU attestation and/or platform quote plus signed metering.
- Full confidential VM is **not** required (confirmed; see Conflict C).
- Provider posts a `performance_bond` before the first job.
`aggregated`

- No claim of confidentiality.
- Provider is RunPod Secure or an Akash provider on the audited list.
- Attesta still collects signed meters from the adapter (RunPod utilization when the API exposes it; Akash lease events plus node metrics when a daemon can be installed). If a meter cannot be obtained, bill only after a confirmed successful provision and a living heartbeat, and tighten the interval (e.g. 15 minutes).
- Random Attesta-operated spot-check jobs must be scheduled.

#### 5.3.2 Metering

- On direct and (where installed) Akash hosts: NVIDIA DCGM / dcgm-exporter for utilization, memory, ECC, clocks, and health.
- The provider agent signs a meter record each interval:

```
meter_v1 = {
  job_id, interval_start, interval_end,
  gpu_uuid, gpu_model, utilization_sm_avg, hbm_used_avg,
  power_avg_w, ecc_uncorrected, health,
  attestation_quote_hash,
  nonce
}
```

- Signature: provider agent’s registered key. The verifier re-reads DCGM or an attestation-backed counter when it can; otherwise it checks signature, monotonic timestamps, and health flags.
- A meter with `ecc_uncorrected > 0` or failed health is not billable; trigger failover.
- Store the raw meter, signature, and verifier votes in the receipt.

### 5.4 Provider registry and reputation

Each provider (direct host or aggregated account) has an on-disk and (later) onchain record:

- wallet, payout wallet, contact (optional, not public)
- trust class, GPU SKUs, region, IP ranges
- bond deal ids and amounts
- attestation measurements and last quote time
- score: completed verified hours, slash count, failover count, mean time to attest, dispute rate
- sanctions and geo status of the payout wallet and advertised IPs
- source: `runpod` | `akash` | `direct`
Seed public history with Bull `GET /api/v1/agents/{wallet}` when present, but do not treat it as Attesta’s score.

**Listing rules**

- Direct: bond posted, at least one fresh attestation, wallet passes sanctions, IPs pass geo policy, GPU is H100 or H200.
- Akash: provider is on Attesta’s audited allowlist (manual review + automation). Not every Akash provider is eligible.
- RunPod: only after written reseller consent; only Secure Cloud SKUs.
Delist immediately on sanctions hit, geo-policy fail, liveness fail beyond threshold, or bond drop below minimum.

**Bond floors (default, pending user confirmation):** $500 USDG for a single H100/H200; $2,000 for a multi-GPU node; higher for `confidential` hosts. Aggregated providers: Attesta may bond at the account level rather than per node.

### 5.5 Provider agent / daemon (`daemons/provider-agent`)

Installed on direct hosts (and optionally on Akash-deployed workers):

- Registers GPUs (UUID, model, VRAM, PCIe / SXM, CC capable).
- Runs or wraps the confidential VM / container.
- Serves a narrow attested API: start job, stop job, heartbeat, meter, quote.
- Never holds buyer funds.
- Signs meters and forwards attestations.
- Enforces that the job image/hash matches the offer.
- Reports health and supports graceful drain.
Configuration is file + env, no secrets in the repo. The agent authenticates to Attesta with a provider API token bound to the wallet (token is not a private key).

### 5.6 RunPod adapter

- SDK: official `runpod/runpod-python` (MIT). Prefer it over `runpodctl` (GPL-3.0) in Attesta core.
- **Prerequisite:** written reseller consent stored as a legal artifact. Without it, the adapter stays behind a feature flag and must not accept live orders.
- Scope: **Secure Cloud only**. Community Cloud is out of launch scope.
- Map official SKUs for H100 and H200 into Attesta offers with trust class `aggregated` unless a given pod is proven confidential.
- Map: create pod / stop / terminate / status / logs / network volume as needed. **Do not invent endpoint names** — implement against current RunPod API docs at coding time.
- Pass-through cost + Attesta 5%. Never sell below Attesta’s invoice from RunPod.
- If RunPod fails to provision, do not open a Bull stream. If a stream was already opened and provision fails, cancel and credit.

### 5.7 Akash adapter

- Use `akash-network/chain-sdk` and/or official provider APIs (`akash-network/provider`, `akash-network/node`, `akash-network/akash-api`) — all Apache-2.0. Console (`akash-network/console`) is a reference UI, not a dependency.
- Only providers on the Attesta audited allowlist.
- SDL / lease creation must be implemented from current Akash docs. **Do not invent SDL fields in this brief.**
- Trust class `aggregated` unless the deployment is a confidential workload with a verified quote, in which case it may be `confidential`.
- Price in USDG to the buyer; Attesta handles conversion from the Akash lease denom off the buyer path. The buyer should never be asked to hold AKT to rent a GPU.
- Fail-to-provision follows the same credit/cancel path.

### 5.8 Matching and pricing

- Inputs: SKU (H100 or H200), GPU count, hours or “open-ended until cap”, region preference, trust class, max USDG/hour, buyer policy.
- Rank: (1) satisfies SKU, class, region, sanctions/geo; (2) price including fees; (3) reputation and recent attest success; (4) expected provision latency.
- Never match a host whose bond is below floor or whose attestation is stale (SLA: quote not older than 24h at match, and a fresh quote before the first stream).
- Quote TTL: 60 seconds. A reserved inventory hold: 5 minutes or until funded, whichever first.
- Published price = provider net + Attesta take. Show both, plus estimated Bull ETH fee and gas.
- Prefer direct `bonded_attested` / `confidential` hosts when price is within a configurable band of aggregated offers, so the trust path stays used.

### 5.9 Order / job state machine

![Order and job state machine](docs/diagrams/job-state-machine.png)

*Order and job state machine*

Terminal states: `Settled`, `Refunded`, `CreditIssued`, `Expired`, `Blocked`.  
`Degraded` and `Paused` are not terminal.  
Every transition is logged with actor, reason, and artifact hashes.

### 5.10 REST API specification

Base path: `/v1`. JSON. HTTPS only. Auth: EIP-191 / SIWE session, or an API key bound to a wallet and a spend policy. Agents may use a session key with the same policy.

Idempotency: `Idempotency-Key` required on all POSTs that move money or inventory.

Error shape: `{ "error": { "code", "message", "details?" } }`. Money-moving errors include the policy preview id when relevant.

**Public / discovery**

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/health` | Liveness |
| GET | `/v1/skus` | H100 and H200 product defs |
| GET | `/v1/offers` | Filterable inventory: sku, gpus, region, trust_class, max_usd_per_hour |
| POST | `/v1/quotes` | Bind a 60s quote. Body: sku, gpus, hours or cap, trust_class, region. Returns line items, fees, policy requirements |
| GET | `/v1/providers/{id}` | Public profile, score, trust class |
| GET | `/v1/receipts/{job_id}` | Public receipt (see §5.15) |
| GET | `/v1/receipts/{job_id}/artifacts/{name}` | Attestation, meter, votes |
| GET | `/v1/credits/{wallet}` | Public credit balance for that wallet (or 401 if you later restrict it) |

**Authenticated spend path (preview is mandatory)**

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/v1/spend/preview` | Required before reserve or launch. Returns human-readable + machine policy check, estimated totals, Bull fee estimate, max exposure (one interval), preview_id with TTL |
| POST | `/v1/jobs/reserve` | Body includes `preview_id`. Holds inventory |
| POST | `/v1/jobs` | Launch: `preview_id` + `quote_id` or `reserve_id`. Returns unsigned Bull txs and Attesta job_id |
| POST | `/v1/jobs/{id}/funded` | Buyer confirms tx hashes (or Attesta observes them via indexer) |
| GET | `/v1/jobs/{id}` | Status, current interval, meter, stream ids |
| POST | `/v1/jobs/{id}/close` | Early close: pause, cancel unvested, receipt, unused fee refund |
| POST | `/v1/jobs/{id}/extend` | New preview required; opens the next interval under the same cap |
| POST | `/v1/jobs/{id}/dispute` | Open a dispute with evidence |
| GET | `/v1/jobs` | List jobs for the caller |
| GET | `/v1/policy` | Current spend policy |
| PUT | `/v1/policy` | Update caps (does not raise caps mid-job above remaining preview) |
| POST | `/v1/session-keys` | Issue a scoped session key |
| DELETE | `/v1/session-keys/{id}` | Revoke |

**Provider (authenticated)**

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/v1/providers/register` | Begin listing |
| POST | `/v1/providers/me/attestation` | Upload / refresh quote |
| POST | `/v1/providers/me/inventory` | Heartbeat and SKU availability |
| POST | `/v1/jobs/{id}/meters` | Push signed meter (also accepted from the daemon) |

**Webhooks out (Attesta → buyer)**

`job.reserved`, `job.funded`, `job.running`, `job.interval_verified`, `job.paused`, `job.failed_over`, `job.settled`, `job.refunded`, `job.credit_issued`, `job.disputed`.

**Inbound:** Bull `watchAgreement` plus indexer confirmations. Verify signatures / source. Never trust an unauthenticated “we paid” callback.

Rate limits: 10 confirmed mutations per hour per connection (Spheron-class guard), plus a higher read limit. Burst for heartbeats from daemons uses a separate provider quota.

### 5.11 MCP tool list and schemas

Transport: official MCP Streamable HTTP (current spec, not a legacy-only SSE server). Auth: bearer API key or SIWE-backed token, always attached to a spend policy. List the server in the official MCP registry at launch.

Every tool that can spend must: (1) call or require a prior `preview_spend`, (2) refuse if the preview is expired or the policy would be exceeded, (3) return the preview to the client and require an explicit confirm tool or a confirm flag that is **not** default-true.

**Tools**

1. `list_skus` — no args. Returns H100/H200 definitions.
1. `search_offers` — `{ sku, gpus?, region?, trust_class?, max_usd_per_hour?, limit? }`.
1. `create_quote` — same as REST quote. Returns quote_id, line items, TTL.
1. `preview_spend` — `{ quote_id?, job_id?, action: "reserve"|"launch"|"extend" }`. Returns `preview_id`, totals, caps remaining, max exposure, warnings.
1. `reserve_job` — `{ preview_id, quote_id }`.
1. `launch_job` — `{ preview_id, reserve_id? | quote_id, payment: "wallet" }`. Returns unsigned Bull transactions and instructions. Does not auto-broadcast unless a session key with spend permission is attached **and** the preview was confirmed in a previous tool call.
1. `submit_payment` — `{ job_id, tx_hashes[] }` when the agent broadcasts itself.
1. `get_job` — `{ job_id }`.
1. `close_job` — `{ preview_id, job_id, reason? }` (preview of residual and refund).
1. `extend_job` — `{ preview_id, job_id, extra_hours }`.
1. `get_receipt` — `{ job_id }`.
1. `get_policy` — no args.
1. `set_policy` — `{ hourly_cap_usdg?, session_cap_usdg?, max_hours?, allow_trust_classes? }` (tightening only unless a human re-auth is presented).
1. `list_credits` — no args.
JSON Schema for `preview_spend` (normative; keep other tools in the same style in code):

```
{
  "name": "preview_spend",
  "description": "Show exact USDG cost, fees, and remaining caps before any reservation or payment. Must be called and confirmed before reserve_job, launch_job, extend_job, or close_job.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "quote_id": { "type": "string" },
      "job_id": { "type": "string" },
      "action": {
        "type": "string",
        "enum": ["reserve", "launch", "extend", "close"]
      },
      "extra_hours": { "type": "number", "minimum": 0 }
    },
    "required": ["action"]
  }
}
```

Do not expose a tool that transfers USDG to an arbitrary address.

### 5.12 x402 flow

Follow Coinbase x402 (https://github.com/coinbase/x402, Apache-2.0) and the current spec. Do not invent payment header names.

**Which routes are x402-priced**

- Free (no 402): `search` (rate-limited), SKU list, public receipts, policy read.
- x402 `exact` (small atomic USDG amounts): heavy quotes, short holds, optional tiny inference later. This is the micropayment path Bull forbids for itself.
- **Not x402:** job escrow, streams, bonds, disputes. Those stay on Bull.
**Flow**

1. Client calls a paid route without payment.
1. Server responds **402** with `accepts[]` describing Robinhood Chain, USDG, payee, and exact `amountRaw` (6 decimals).
1. Client retries with the payment proof per current x402 headers/payload.
1. Server verifies, serves the body, and stores a receipt.
**Discovery:** implement `GET` discovery in the x402 published shape and register endpoints in Coinbase x402 Bazaar and agentic.market at launch. Use official x402 MCP transport if shipping a paid MCP path.

**Unverified at brief time (do not invent):** the exact 402 payload schema may change; implement against the installed `coinbase/x402` version and its README/spec. Facilitator choice (self-verify vs a facilitator) is an open question; default to self-verification on Robinhood Chain if the scheme supports it, otherwise document the facilitator and why.

### 5.13 SDK surface (TypeScript and Python)

Package names (proposed): `@attesta/sdk` and `attesta`.

Both SDKs must expose the same objects:

- `createClient({ baseUrl, apiKey? | siwe? | sessionKey? })`
- `client.skus.list()`, `client.offers.search(q)`
- `client.quotes.create(req)`
- `client.spend.preview(req)` — **always called by the helper methods below**
- `client.jobs.reserve`, `launch`, `get`, `list`, `close`, `extend`, `dispute`
- `client.jobs.onEvent` (webhook helper or SSE if you add it)
- `client.receipts.get(jobId)`
- `client.policy.get()`, `client.policy.set()`
- `client.credits.list()`
- Helpers that prepare Bull transactions using the **vendored** Bull SDK, then return them to the caller to sign. The Attesta SDK must not silently send a transaction.
Language ergonomics: TS is ESM-first, typed. Python is typed (`pydantic`), async optional. Pin a user-agent `attesta-sdk/{lang}/{version}`.

### 5.14 Spend policy engine

A policy is attached to an API key, a session, or a session key:

```
policy_v1 = {
  hourly_cap_usdg,
  session_cap_usdg,
  daily_cap_usdg?,
  max_hours_per_job,
  max_usdg_per_job,          # also clamped by the unaudited-Bull cap
  allow_trust_classes,
  allow_skus,
  allow_regions?,
  max_confirmed_mutations_per_hour,  # default 10
  require_preview: true      # cannot be turned off
}
```

Rules:

- Compute `max_exposure` = price of the next interval including Attesta fee (not the full open-ended job).
- Refuse if any cap would be exceeded, including the remaining session cap.
- Hash the policy + quote + preview (`policy_hash`) and write it into the Bull agreement `terms` (or equivalent documented field) so a receipt can prove what was authorized.
- Preview TTL: 10 minutes or the quote TTL, whichever is shorter.
- A launch or extend without a valid `preview_id` is a 400.
- Lowering caps is immediate for *future* intervals; it does not claw back already vested stream amounts.

### 5.15 Receipts

Every job that funds, settles, refunds, or credits produces a public receipt:

- job_id, timestamps, sku, region, trust class
- buyer and provider addresses (no PII)
- provider net, Attesta fee, Bull fee estimate vs actual if known, refunded amounts, credits issued
- Bull `dealId`s, stream ids, bond id, tx hashes, link to `GET https://www.bull.family/api/v1/receipts/{dealId}?chain=robinhood`
- attestation quote hashes and verification outcome
- meter records and signatures
- panel votes (including minority)
- policy hash and preview id
- failover history
Receipts are content-addressed (hash in the URL or a `receipt_hash` field). They remain public after settlement. No API key required to read a receipt if you know the job id (job ids must be unguessable, e.g. 128-bit random). Optionally also index by dealId.

### 5.16 Indexer

Use **ponder-sh/ponder** (MIT) against Robinhood Chain RPC for Bull escrow, agreement, and stream contracts (pinned addresses). Index:

- deposits, stream creates, cancels, pauses, resumes, completions
- agreement created/signed/released/refunded/expired
- performance bond posted, revoked, attested/slashed
Indexer output is the source of truth for “is it funded?” Do not mark `Funded` from a buyer-submitted hash alone until the indexer confirms the `to` address and amount.

Confirm RPC, archive, and any rate limits against official Robinhood Chain docs at implementation time. RPC URL in circulation: `https://rpc.mainnet.chain.robinhood.com` — **re-verify** at https://docs.robinhood.com/chain/ before hard-coding.

### 5.17 Data model / DB schema

Postgres. UUID primary keys. Amounts stored as `numeric(20,6)` for USDG and `numeric(36,0)` for `amount_raw`. Addresses `citext` or `bytea`.

Core tables (logical; add indexes on wallet, state, deal_id, created_at):

- `users` — wallet, created_at, flags
- `api_keys` — hash, wallet, policy_id, last_used
- `session_keys` — public key, permissions, expiry, policy_id, revoked
- `policies` — json + canonical hash
- `spend_previews` — preview_id, policy_hash, quote_id, totals, expires_at, used_at
- `providers` — source, trust_class, wallets, score, bond floors, allowlisted
- `provider_nodes` — gpu_uuids, sku, measurements, last_attest, region, ip
- `bonds` — provider_id, bull_deal_id, amount, state, expires
- `offers` — node or aggregated pool, price_net, sku, class, availability
- `quotes` — snapshot of offer + fees, expires
- `reservations` — offer, expires, job_id
- `jobs` — state, sku, class, buyer, provider, policy_hash, current_interval
- `job_intervals` — start, end, stream_id, meter_id, attest_id, votes, state
- `bull_deals` — job_id, kind (stream|bond|panel|fee), deal_id, ids, raw tx refs
- `meters` — raw json, signature, hashes
- `attestations` — quote, platform, result, verified_at
- `panel_votes` — job_or_interval, voter, vote, comment, sig
- `receipts` — job_id, receipt_hash, body, public
- `credits` — wallet, amount, reason, job_id, consumed_by
- `disputes` — job_id, opener, evidence, state, outcome
- `sanctions_hits` — wallet or ip, list, at, action
- `audit_log` — actor, action, payload hash
Redis: quote and preview TTL, rate limits, live heartbeats, short-lived locks for matching.

### 5.18 Queues

Suggested queues (Redis/BullMQ or NATS — see stack):

- `provision` — call RunPod / Akash / direct start
- `attest-verify` — verify quotes
- `meter-ingest`
- `settlement` — create/cancel/pause streams, watch agreements
- `failover`
- `sanctions-refresh`
- `webhook-egress` (with retries and signing)
- `spot-check` — random jobs on aggregated hosts
- `indexer-backfill`
Workers are idempotent. Settlement workers use a single-writer per job (lock).

### 5.19 Key management

- **Never** store user private keys. Users and agents sign with their wallet or a session key they control.
- Attesta holds: API signing keys, webhook HMAC, provider-token HMAC, panel executor keys, treasury cold/hot, indexer RPC keys, RunPod/Akash adapter credentials, sanctions API keys.
- Use a KMS or hardware-backed store (cloud KMS or a dedicated HSM/Vault). Executor and treasury keys are separate.
- Session keys: EIP-4337 / session-key libraries (permissionless.js, MIT) or SIWE + delegated session tokens signed by the user’s wallet with explicit caps. Prefer wallet-side session keys when the buyer’s wallet supports them.
- Rotation and emergency revoke runbooks are required before mainnet.

### 5.20 Observability

- Structured logs (no secrets, no raw quotes if they include unique device identifiers you have promised to minimize — hash device IDs in default logs).
- Metrics: provision latency, attest fail rate, stream pause rate, failover rate, quote-to-fund conversion, interval verification lag, queue depth, RPC errors, sanctions latency, spend-policy denials.
- Traces across API → worker → Bull → adapter.
- Alerts: executor wallet low gas, missed pause (stream still vesting after a failed attest — this is a Sev-0), Bull API or RPC outage, bond below floor, indexer lag, sanctions provider outage (fail closed for new jobs).
- Public status page before beta.

### 5.21 Security

- Sanctions screening of buyer and provider wallets before first funding and on a refresh schedule (OpenSanctions / yente or a commercial provider). Fail closed if the screener is down.
- IP geo-blocking per a published policy (countries and regions counsel signs off on). Apply to API, provider heartbeats, and advertised node IPs.
- No KYB, but **do** keep audit logs sufficient for counsel.
- Standard API security: TLS, signed webhooks, idempotency, rate limits, SSRF protections on provider callbacks, allowlisted adapter egress.
- Treat provider daemons as untrusted: verify attestations and meters, do not trust a “job done” bit.
- Cap job size until Bull is audited. Assume Bull contracts can fail; the refund/credit path must still be operable off the happy path (operator-executed cancel + credit).
- Dependency and license review (especially GPL).
- Threat model doc in the repo before mainnet: stolen session key, malicious provider, captured executor, rogue verifier, Robinhood chain halt, Bull contract bug, RunPod ToS shutdown.

## 6. Job lifecycle (sequence)

### 6.1 Quote → preview → reserve → fund

![Quote, preview, reserve, and fund](docs/diagrams/seq-quote-preview-reserve-fund.png)

*Quote, preview, reserve, and fund*

### 6.2 Provision → attest → stream → verify interval

![Provision, attest, stream, and verify interval](docs/diagrams/seq-provision-attest-stream.png)

*Provision, attest, stream, and verify interval*

### 6.3 Early close, settle, refund

![Early close, settle, and refund](docs/diagrams/seq-early-close-settle-refund.png)

*Early close, settle, and refund*

If the buyer never signed cancel, Attesta may use a pre-authorized session key or an operator process **only if** the original terms said Attesta can cancel on the buyer’s behalf at close. Otherwise return unsigned cancel txs and keep the job in `Closing` until they are sent. Do not invent a Bull admin-cancel for the payer.

### 6.4 Dispute and slash

![Dispute and slash](docs/diagrams/seq-dispute-slash.png)

*Dispute and slash*

`performance_bond` slash path is whatever the live template’s `attest` transaction does. Implement against the recipe and returned ABI, not against a guessed slash percentage. Proposed policy (user-confirm, not a Bull default): slash up to one interval of provider net plus a published penalty, with a cap at the bond.

### 6.5 Failover

On pause or provision loss: stop the clock (arbiter pause + payer cancel of the open interval if needed). Match the next qualifying offer in the same trust class (or a higher one). Issue a new preview only if the replacement costs more than the remaining authorized exposure; otherwise reuse the unused cap. Never silently upgrade spend. If no replacement exists, refund/credit and close.

## 7. Token design (deferred — do not implement)

**Locked:** the Attesta token is never the payment coin. Jobs, bonds, fees, credits, and refunds are USDG.

**Status:** utility is **deferred**. Keep the token in the design, but **do not implement** mint, distribution, staking, buyback, burns, rebates, token-gated discounts, or governance. Ship USDG-only. Revisit this section only if the user later un-defers it in writing.

The notes below are a parked proposal, not a backlog item for MVP, beta, or mainnet.

### 7.1 Parked utility ideas (not a build list)

1. **Verifier and provider stake (on top of, not instead of, USDG performance bonds).** Extra slashable stake that raises score or raises max concurrent jobs. USDG bonds stay mandatory so a token price crash does not zero collateral.
1. **Fee sink:** a published share of Attesta take is used to buy-and-burn the token, or to rebate stakers in USDG. Pick one before any future token launch; do not do both opaquely.
1. **Lower take and/or priority matching** for buyers or providers who stake above a threshold. The locked 3% take for bonded and attested direct hosts already exists in USDG and does not depend on a token. If a token discount is ever added, the user must say how it stacks with that 3% rate.
1. **Governance** over protocol parameters: take rate ceiling (never above the published 5% without a vote and a notice period), bond floors, trust-class rules, verifier set admission.

### 7.2 Explicitly out of scope

- Paying for GPU time in the Attesta token.
- Forcing providers to accept the token.
- Hidden mint to insiders without a published allocation.
- Using the token as a workaround for sanctions or geo policy.

### 7.3 If un-deferred later

Document allocation, unlocks, chain (likely Robinhood Chain), audit, and a mint/pause admin key policy. Use a standard, audited token implementation (e.g. OpenZeppelin, MIT) and Foundry tests. Index balances with Ponder. None of this is in the current plan.

## 8. Recommended tech stack

| Layer | Choice | Why |
| --- | --- | --- |
| API | TypeScript, Node 22+, Hono or Fastify | Same language as MCP SDK and x402 examples |
| MCP | `@modelcontextprotocol/sdk` (TS) | Official. License is in transition MIT → Apache-2.0; read LICENSE |
| Python SDK | Python 3.12, httpx, pydantic; official MCP Python SDK is MIT | Client library plus optional MCP in Python if needed |
| Chain I/O | viem (confirm LICENSE; GitHub SPDX currently NOASSERTION, widely used MIT-style) + vendored Bull SDK | EVM on 4663 |
| Account abstraction / session keys | permissionless.js (MIT) | Avoid GPL account-abstraction reference if possible |
| Indexer | ponder-sh/ponder (MIT) | App-specific EVM indexer |
| DB | PostgreSQL 16 | Job and receipt source of record |
| Cache / queues | Redis + BullMQ | Simple, durable enough for MVP |
| Attestation | nvtrust C++/CLI, go-tdx-guest, virtee/sev or AMD tools, dstack | See OPEN_SOURCE_EDGE.md |
| Metering | DCGM + dcgm-exporter | Signed usage |
| Akash | Official chain-sdk / provider / node (Apache-2.0) |  |
| RunPod | runpod-python (MIT) | Avoid GPL runpodctl in core |
| Sanctions | OpenSanctions yente (MIT) or a commercial API | Fail closed |
| Observability | OpenTelemetry, Prometheus, Grafana, Loki |  |
| Contracts tests (if any later) | Foundry (Apache-2.0 / also MIT dual in upstream) |  |
| Auth | SIWE (spruceid/siwe, Apache-2.0) | Wallet-native for humans and agents |
| Frontend (console) | TypeScript, a boring React/Vite or Next app | After the API is real |
| Infra | Containerized, one primary region at first, backups of Postgres |  |

Do not add a new chain client, a custom AMQP, or a writing-your-own TEE verifier when the libraries above exist.

## 9. Repository / monorepo structure

```
attesta/
  README.md
  BUILD_BRIEF.md          # this file, or a snapshot
  OPEN_SOURCE_EDGE.md
  DECISIONS.md            # locked decisions vs defaults still pending confirmation
  LICENSE                 # closed / proprietary by default; pending user confirmation. Do not add an Apache-2.0 or MIT license as if decided.
  package.json            # pnpm workspace
  pnpm-workspace.yaml
  turbo.json              # or moon/nx; pick one
  docs/
    legal-checklist.md
    threat-model.md
    bull-pins.md          # dumped /api/v1/trust at each release
  apps/
    api/
    mcp/
    worker/
    indexer/              # Ponder app
    console/
  packages/
    sdk-ts/
    sdk-py/               # or a sibling python/ at repo root if you prefer
    domain/               # job/policy types
    settlement-bull/      # vendored SDK + pinned addresses
    attestation/
    policy/
    receipts/
    eslint-config/
  adapters/
    runpod/
    akash/
    direct/
  daemons/
    provider-agent/
    verifier/
  proto/ or openapi/      # OpenAPI source of truth for REST
  contracts/              # empty in MVP except maybe a receipt registry later
  tests/
    e2e/
    fixtures/
```

CI: lint, unit, settlement simulations, license check, pinned-Bull-address check (fail the build if `/api/v1/trust` hashes drift without a review).

## 10. Milestone plan

### 10.1 MVP (private)

**Goal:** a wallet can buy one verified H100 or H200 hour in USDG through Bull, with preview, receipt, and refund.

**In scope**

- REST + TS SDK + MCP (preview-mandatory).
- Spend policy and sanctions/geo on the happy path.
- Direct provider path **or** one aggregated path — both are coded, but RunPod stays flag-off until consent is filed.
- Confirmed 2-of-3 panel (one disclosed Attesta seat), 15-minute streams (default, pending confirmation), pause, payer cancel, public receipts.
- All three trust classes in the catalog and API. Provider daemon + attestation for at least one real hardware class you can test (if no confidential H100 is available, test `bonded_attested` in staging and keep `confidential` behind a flag).
- Ponder indexer on 4663.
- Locked job size cap of $1,000 USDG. Default $10 minimum job (pending confirmation).
- Credits on provision failure.
**Out of scope:** token utility (deferred, do not implement), console polish, x402 Bazaar listing can start here but Bazaar is required by beta, budget GPUs, result-verification proofs.

**Acceptance criteria**

1. A test buyer completes quote → preview → fund → attest → 1–2 intervals → early close, and unvested USDG plus unused fee return. Receipt is public and matches Bull’s receipt.
1. A forced attest failure pauses the stream within the alerting SLA (target: 15 seconds) and billing stops at the last good slice.
1. Provision failure after deposit issues a credit equal to the recovered funds plus a documented make-good if recovery is short.
1. A spend over the session cap is rejected at preview; a launch without `preview_id` is 400.
1. Sanctions hit blocks funding.
1. No Attesta process has ever been given a user private key.
1. Bull addresses and SDK hash match a freshly fetched `/api/v1/trust`.
1. RunPod adapter tests pass in sandbox, but production listing is off without the consent artifact.

### 10.2 Beta (limited public)

**Goal:** agents can use Attesta with the same guarantees humans get.

**In scope**

- Python SDK, x402 discovery + exact on quote/hold routes, MCP registry listing, Bazaar and agentic.market listings.
- Akash audited allowlist live. Direct hosts live. RunPod Secure only if consent exists.
- Session keys, 10 mutations/hour, failover, spot-checks.
- Public status page, threat model, published 5% take, dispute log.
- Partner `?ref=` if terms still apply.
**Acceptance criteria**

1. An MCP agent can search, preview, launch, and close without a human typo in a raw HTTP call.
1. An x402 unpaid call returns a valid 402 and a paid retry succeeds.
1. Failover from a killed daemon completes without billing the down interval.
1. At least two independent verifiers plus one disclosed Attesta verifier sign real jobs.
1. Load: 50 concurrent jobs in staging without lost pauses.

### 10.3 Mainnet (general availability)

**Goal:** production marketplace with counsel sign-off.

**In scope**

- Counsel review of no-KYB + sanctions + geo + reseller terms.
- Job cap lifted or raised only after a Bull audit, or kept with a published reason.
- Attesta token remains deferred unless the user later un-defers it in writing.
- Optional result-verification tier.
- Budget SKUs only if and when the lock is relaxed.
- Onchain reputation contract (optional) and public dashboards.
**Acceptance criteria**

1. Legal checklist in §12 is complete or explicitly waived by the user after counsel.
1. External audit of Attesta services (and any new contracts). Bull audit status is linked, not implied to be Attesta’s.
1. Incident runbooks exercised: executor key compromise, chain halt, Bull outage, sanctions outage.
1. SLA: pause-on-fail under 15 seconds at p95; receipt published within 2 minutes of settlement.

## 11. Testing plan

- **Unit:** policy arithmetic, fee split and unused-fee refund, state machine transitions, meter signature checks, quote TTL, idempotency keys.
- **Bull simulation:** fork or a recorded ABI fixture of createStream, pause, cancel, performance_bond attest, panel release. Assert unvested returns on cancel and that the executor cannot move funds on a stream (Bull rule).
- **Attestation fixtures:** stored TDX, SEV-SNP, and NVIDIA quotes (pass and fail), measurement mismatch cases.
- **Adapter contract tests:** recorded RunPod and Akash responses; never hit production in CI.
- **MCP:** official SDK test client; cannot launch without preview; policy deny.
- **x402:** unpaid 402, paid retry, bad payment rejected.
- **Sanctions:** allow, deny, provider-down (fail closed).
- **Load:** interval storms, webhook retries, indexer lag.
- **Chaos:** kill provider mid-interval, stall executor, stall RPC, double-send of cancel.
- **License CI:** fail on unexpected GPL in core services.
- **Pin CI:** drift of Bull contract bytecode or SDK hash.

## 12. Prerequisites and legal checklist

These are blockers, not nice-to-haves. Engineering can build in staging without them; production listing and mainnet cannot.

- ☐ Written **RunPod reseller consent** (Secure Cloud, H100/H200, right to reprice with a disclosed fee). Store the artifact. Adapter stays flag-off until this is checked.
- ☐ Akash **audited provider list** and a written rule for how a provider gets on and off it. Confirm whether any Akash or provider ToS blocks resale of a lease.
- ☐ Independent provider agreement (bond, slash, geo, data, no malware, measurement registration).
- ☐ Counsel review of **no-KYB** plus wallet sanctions screening plus IP geo-blocking. This brief is not legal advice. Do not claim “compliant” in marketing until counsel says so.
- ☐ Published geo policy and sanctions lists used.
- ☐ Counsel review of Bull usage (unaudited, beta) and of the job-size cap.
- ☐ Privacy policy, terms, receipt policy, dispute policy, published 5% take, disclosure that Attesta may operate one verifier and the executor.
- ☐ Official USDG and Robinhood Chain terms; confirm USDG address at every release against https://docs.robinhood.com/chain/contracts/.
- ☐ Bull partner enrollment if using `?ref=`.
- ☐ x402 Bazaar / agentic.market / MCP registry listing materials.
- ☐ Insurance or reserve for make-good credits if a Bull bug strands funds (user decision).
- ☐ Trademark / name search for “Attesta”.
- ☐ Export and compute-use restrictions for GPU rental (counsel).
- ☐ No token launch marketing. Token utility is deferred; do not implement and do not market it.

## 13. Open questions (user to decide)

The following are no longer open; they are locked in §2 and in the Instructions for Claude: three trust classes (`aggregated` / `bonded_attested` / `confidential`); published 5% take and 3% for bonded and attested direct providers; $1,000 USDG job cap until Bull is audited; 2-of-3 panel with one seat openly held by Attesta. Token utility is **deferred, do not implement**.

Still open. Items marked as defaults should be implemented now and kept configurable until the user confirms or changes them.

1. **Bond floors (default, pending user confirmation):** $500 USDG for a single H100/H200; $2,000 for a multi-GPU node; higher for `confidential` hosts. Change the numbers, or confirm them?
1. **Slash schedule** for `performance_bond` attestations?
1. **May Attesta sign stream cancel on the buyer’s behalf** at close, if terms and a session key allow it?
1. **x402 facilitator** vs self-verification on Robinhood Chain?
1. **Sanctions provider:** OpenSanctions yente self-hosted, a commercial API, or both?
1. **Geo policy:** which countries and regions are blocked, for buyers and for providers?
1. **Operator wallets:** which addresses are treasury, executor, partner `ref`, and the Attesta verifier seat? Who holds the keys?
1. **Minimum job size (default, pending user confirmation):** $10 USDG.
1. **Default settlement interval (default, pending user confirmation):** 15 minutes (lowers exposure; increases Bull fees and transaction count versus a one-hour slice).
1. **Make-good reserve** if funds are stuck in unaudited contracts?
1. **License for Attesta itself (default, pending user confirmation):** closed / proprietary. Confirm, or choose a different license. Do not publish the source as Apache-2.0 or MIT unless that is later confirmed.
1. **Brand / entity** that signs RunPod consent and terms.
Until these remaining items are answered, implement the defaults written in this brief and keep the decision points behind config and `DECISIONS.md`.

## 14. Risks

| Risk | Severity | Mitigation |
| --- | --- | --- |
| Bull is beta and unaudited; Robinhood contracts not explorer-verified as of 30 Nov 2026 | High | Pin bytecode, cap jobs, pause/cancel tested, credits, counsel, lift cap only after audit |
| Streams vest by time, so a delayed pause leaks money | High | Short intervals, executor alerting, Sev-0 on missed pause, 15s SLA |
| Executor wallet is a trust assumption (not native k-of-n on the bond) | High | Multisig, public votes, later replace with a documented Bull or custom mechanism |
| RunPod or other ToS forbids resale | High | Written consent prerequisite; do not list without it |
| Thin confidential H100/H200 supply | High | Three confirmed trust classes; do not advertise confidentiality you do not have |
| Sanctions/geo miss or overblock | High | Fail closed, counsel, refresh, audit logs |
| Single-source outage (Prism’s failure mode) | Medium | Multi-source, failover, never market RunPod as the product |
| Fluence lesson: custom settlement that is worse than a debit | High | Use Bull, receipts, automatic refunds; no private ledger as source of truth |
| Panel collusion or Attesta as one verifier | Medium | Disclosure, rotation, slashing, published votes |
| License contamination (GPL runpodctl, GPL account-abstraction) | Medium | Keep GPL out of core; use MIT/Apache alternatives |
| USDG or chain incident | High | Status page, halt new jobs, document recovery |
| Token confusion (users think they must buy a token to pay) | Medium | Token utility is deferred and must not be implemented; copy always says USDG |
| Meter spoofing on aggregated hosts | Medium | Tight intervals, spot-checks, no confidentiality claim |
| MCP/x402 spec drift | Low | Pin versions, integration tests |
| Key compromise (executor, treasury, adapters) | High | KMS, separation, revoke runbooks |

## 15. Open-source edge (summary)

The full list — repo URL, license, what it gives Attesta, and how to use it — is in `OPEN_SOURCE_EDGE.md`. Implementers should default to those libraries rather than writing their own.

**Start with these:**

1. NVIDIA/nvtrust — GPU / NVSwitch attestation.
1. Dstack-TEE/dstack (and Phala’s tooling) — confidential VM lifecycle on TDX/SEV-SNP with NVIDIA CC.
1. NVIDIA/dcgm-exporter + NVIDIA/DCGM — signed usage metering.
1. coinbase/x402 — 402 payments, discovery, MCP transport.
1. ponder-sh/ponder — indexer for Bull events on chain 4663.
1. modelcontextprotocol SDKs — official MCP server and clients.
1. akash-network/chain-sdk + provider/node — audited Akash supply.
1. opensanctions/yente — wallet screening without inventing a list stack.
Copyleft to avoid in core: `runpod/runpodctl` (GPL-3.0), `eth-infinitism/account-abstraction` (GPL-3.0). Use `runpod/runpod-python` (MIT) and `pimlicolabs/permissionless.js` (MIT) instead.

## 16. Implementation order for Claude Code

1. Repo skeleton, OpenAPI, `DECISIONS.md` recording locked decisions versus defaults still pending confirmation. Do not add an open-source LICENSE file.
1. Domain model, job state machine, policy engine, in-memory fixtures.
1. Vendored Bull SDK, pin check, settlement service with fork/fixture tests (stream, pause, cancel, bond).
1. Receipts and credits.
1. Provider daemon + attestation/metering (fixtures first, then hardware).
1. Verifier + executor relay.
1. REST API and TS SDK.
1. MCP server with preview-mandatory tools.
1. Ponder indexer on 4663.
1. Direct provider happy path on staging.
1. Akash adapter (allowlist).
1. RunPod adapter behind the consent flag.
1. x402 routes and discovery.
1. Python SDK.
1. Sanctions, geo, observability, status page.
1. E2E against the acceptance criteria in §10.1.
Do not start the token (deferred, do not implement), the marketing site, or a second chain.

*End of build brief. If anything in live third-party docs disagrees with a concrete field name or limit in this file, prefer the live docs and record the discrepancy in* `docs/bull-pins.md` *or the adapter README.*
