# Attesta Open-Source Edge

*30 November 2026*

# Open-source projects that give Attesta an edge

**Date checked:** 30 November 2026 (Africa/Lagos).  
**Method:** GitHub API (`html_url` exists, `license.spdx_id` recorded). A 404 was not listed.  
**Companion:** this list is also summarized in `BUILD_BRIEF.md` §15.

Licenses move. Re-read each repo’s LICENSE before vendoring. Where GitHub reports `NOASSERTION`, this file says so and quotes what was on the LICENSE file that day.

**Default policy:** prefer MIT, Apache-2.0, or BSD-3-Clause in Attesta core. Do not ship GPL-3.0 code inside Attesta services without a counsel decision. Those GPL repos are listed only so they are not used by accident.

## Tier 1 — use these first

### 1. NVIDIA/nvtrust

- **URL:** https://github.com/NVIDIA/nvtrust
- **License:** Apache-2.0
- **Gives Attesta:** Official NVIDIA tools to attest GPUs and NVSwitch in confidential computing. This is how a `confidential` (and, where applicable, `bonded_attested`) H100/H200 proves it is the device it claims to be.
- **How to use:** Prefer the **C++ SDK and CLI**. NVIDIA has deprecated the Python package; do not build the attestation path on the deprecated Python API. Verify quotes against vendor roots and the provider’s registered measurement (RIM / GPU identity). Run the verifier on Attesta verifier daemons, not only on the provider box. Pin a release and test with stored pass/fail quotes.

### 2. Dstack-TEE/dstack

- **URL:** https://github.com/Dstack-TEE/dstack
- **License:** Apache-2.0
- **Gives Attesta:** A practical confidential VM stack (Docker Compose–style) on Intel TDX and AMD SEV-SNP, with native NVIDIA CC support on H100 / Blackwell-class GPUs. This is the shortest path to a real `confidential` tenant rather than writing a TDX lifecycle from scratch.
- **How to use:** Evaluate as the default runtime for direct `confidential` hosts and for Attesta-controlled spot-check VMs. Integrate quote retrieval into `daemons/provider-agent`. Confirm hardware support for the exact H100/H200 boards you onboard. Also review the Phala-maintained mirrors below for deploy/CLI workflow.

### 3. Phala-Network/dstack and Phala-Network/phala-cloud

- **URLs:** https://github.com/Phala-Network/dstack and https://github.com/Phala-Network/phala-cloud
- **License:** Apache-2.0 (both)
- **Gives Attesta:** Deployment and attestation tooling around dstack, including a CLI that can request and display attestations. Useful operational layer on top of the core dstack runtime.
- **How to use:** Use the CLI and cloud tooling in staging to stand up CVMs and pull attestations. Do not take a hard dependency on Phala Cloud as a custodial host unless a later decision says so; the value is the open toolchain.

### 4. NVIDIA/DCGM and NVIDIA/dcgm-exporter

- **URLs:** https://github.com/NVIDIA/DCGM and https://github.com/NVIDIA/dcgm-exporter
- **License:** Apache-2.0 (both). The NGC container distribution, if you use it, is also under NVIDIA’s container SLA — read that separately from the GitHub Apache-2.0 source.
- **Gives Attesta:** Production GPU telemetry (utilization, memory, ECC, power, health) and a Prometheus exporter. This is the raw signal for **signed usage metering**.
- **How to use:** Run DCGM / dcgm-exporter on direct (and, where possible, Akash) hosts. The provider agent reads the same metrics, adds job_id and interval bounds, and signs the meter. Verifiers can scrape or re-read to cross-check. Treat ECC uncorrected and health fails as non-billable and trigger failover. Do not bill from a single unsigned Prometheus scrape.

### 5. coinbase/x402

- **URL:** https://github.com/coinbase/x402
- **License:** Apache-2.0
- **Gives Attesta:** The HTTP 402 payment standard, official SDKs, discovery, and MCP transport. This is how Attesta catches Prism / Spheron / V-Pod on agent discovery without inventing a private pay-per-call scheme. Bull itself says not to use Bull for tiny micropayments — x402 is the documented alternative.
- **How to use:** Implement paid quote/hold routes against the installed version’s spec (do not invent header names). Return 402 with `accepts[]` for Robinhood Chain + USDG (`amountRaw`, 6 decimals). Register discovery in x402 Bazaar and agentic.market at beta. Use official MCP transport if MCP calls are paid. Re-read the repo at implementation time; the wire format can change.

### 6. ponder-sh/ponder

- **URL:** https://github.com/ponder-sh/ponder
- **License:** MIT
- **Gives Attesta:** An EVM indexer Attesta controls. Settlement state (“is the stream deposited?”, “was it cancelled?”) must come from chain, not from a buyer-supplied hash. The Graph’s older `graph-ts` stack is not the recommendation (archived / older path).
- **How to use:** A Ponder app in `apps/indexer` watches Bull escrow, agreement, and stream contracts at the pinned Robinhood addresses from https://www.bull.family/api/v1/trust. Confirm RPC at https://docs.robinhood.com/chain/. Indexer confirmation is required before a job is marked Funded.

### 7. modelcontextprotocol/typescript-sdk and modelcontextprotocol/python-sdk

- **URLs:** https://github.com/modelcontextprotocol/typescript-sdk and https://github.com/modelcontextprotocol/python-sdk
- **Licenses:** Python SDK is **MIT**. TypeScript SDK is recorded by GitHub as **NOASSERTION**. On 30 Nov 2026 the TS LICENSE file stated the project is **transitioning from MIT to Apache-2.0**; new code and specs are Apache-2.0; some remaining contributions may still be MIT until relicensing consent is complete. Documentation (excluding specs) may be CC-BY-4.0. Read LICENSE before vendoring.
- **Gives Attesta:** Official MCP server and client libraries, including Streamable HTTP. Required to treat agents as first-class and to list in the MCP registry.
- **How to use:** Build `apps/mcp` on the TS SDK. Build the Python client with the Python SDK and/or a thin HTTP wrapper. Enforce preview-before-spend in every spending tool. Pin SDK versions.

### 8. opensanctions/opensanctions and opensanctions/yente

- **URLs:** https://github.com/opensanctions/opensanctions and https://github.com/opensanctions/yente
- **License:** MIT (both)
- **Gives Attesta:** An open sanctions-screening stack so “no KYB” is not “no screening.” yente is an API over OpenSanctions data for entity matching.
- **How to use:** Screen buyer and provider wallets (and, where you have names, provider entities) before first funding and on a refresh schedule. Fail closed if yente or the chosen commercial provider is down. Counsel must approve the lists and the match policy. This is not a substitute for legal review.

### 9. akash-network/chain-sdk, provider, node, akash-api, console

- **URLs:**
  - https://github.com/akash-network/chain-sdk (Apache-2.0)
  - https://github.com/akash-network/provider (Apache-2.0)
  - https://github.com/akash-network/node (Apache-2.0)
  - https://github.com/akash-network/akash-api (Apache-2.0)
  - https://github.com/akash-network/console (Apache-2.0) — reference UI, not a runtime dependency
- **Note:** `akash-network/akash` 404s. Do not use that path.
- **Gives Attesta:** Official tooling to talk to the Akash network, deploy, and reason about providers — the only sane way to onboard **audited Akash providers** without scraping a UI.
- **How to use:** Implement `adapters/akash` with chain-sdk and current official docs. Only the Attesta allowlist. Buyer always pays USDG; do not require the buyer to hold AKT. Confirm SDL and lease APIs at coding time; do not invent fields.

### 10. runpod/runpod-python

- **URL:** https://github.com/runpod/runpod-python
- **License:** MIT
- **Gives Attesta:** Official Python SDK for RunPod. This is the consent-gated Secure Cloud adapter.
- **How to use:** Implement `adapters/runpod` behind a feature flag until written reseller consent is stored. Secure Cloud H100/H200 only. Prefer this SDK over `runpodctl`.

## Tier 2 — attestation, chain, and agent wallets

### 11. intel/trustauthority-client-for-go

- **URL:** https://github.com/intel/trustauthority-client-for-go
- **License:** BSD-3-Clause
- **Gives Attesta:** Intel Trust Authority client, including TDX and preview NVIDIA CC hooks.
- **How to use:** Optional verifier-side client if you integrate Intel’s attestation service. Compare with self-verification via go-tdx-guest so you do not add a mandatory Intel cloud dependency without a decision.

### 12. google/go-tdx-guest

- **URL:** https://github.com/google/go-tdx-guest
- **License:** Apache-2.0
- **Gives Attesta:** Libraries to parse and verify Intel TDX guest quotes, used widely in confidential computing stacks.
- **How to use:** Use in the attestation service / verifier daemon for TDX quote verification, alongside vendor root stores and registered measurements.

### 13. virtee/sev

- **URL:** https://github.com/virtee/sev
- **License:** Apache-2.0
- **Gives Attesta:** Rust tools and libraries around AMD SEV / SEV-SNP.
- **How to use:** SEV-SNP quote handling for AMD confidential hosts. Pair with platform documentation and, if needed, AMDESE/AMDSEV.

### 14. AMDESE/AMDSEV

- **URL:** https://github.com/AMDESE/AMDSEV
- **License:** MIT
- **Gives Attesta:** AMD’s SEV tooling and examples.
- **How to use:** Reference and host setup for SEV-SNP providers, not necessarily a library linked into the API.

### 15. automata-network/automata-dcap-attestation

- **URL:** https://github.com/automata-network/automata-dcap-attestation
- **License:** MIT
- **Gives Attesta:** Onchain DCAP quote verification — a path to make “the quote was valid” checkable onchain, not only in Attesta’s workers.
- **How to use:** Post-MVP or optional `confidential` receipt enhancement. Confirm whether a deployment exists or can be deployed on Robinhood Chain (4663). Do not assume it is already on 4663. Until then, verify offchain and publish the quote hash on the receipt.

### 16. confidential-containers/confidential-containers

- **URL:** https://github.com/confidential-containers/confidential-containers
- **License:** Apache-2.0
- **Gives Attesta:** CNCF community and pointers for running containers in TEEs. Useful architecture reference if a provider wants Kata/CoCo instead of a raw CVM.
- **How to use:** Reference and possible later runtime option. dstack is the more opinionated default for MVP. (Other guessed paths such as `containerd/nydus` or `cncf/confidential-containers` were not used; this is the org/repo that exists.)

### 17. pimlicolabs/permissionless.js

- **URL:** https://github.com/pimlicolabs/permissionless.js
- **License:** MIT
- **Gives Attesta:** ERC-4337 and session-key helpers so agents can spend under caps without holding a long-lived master key in the agent runtime.
- **How to use:** Session keys bound to Attesta spend policy (hourly cap, expiry, spend preview still required). Confirm Robinhood Chain account-abstraction support before depending on a specific bundler. Have a SIWE + delegated token fallback if 4337 is not available on 4663 at launch.

### 18. spruceid/siwe

- **URL:** https://github.com/spruceid/siwe
- **License:** Apache-2.0
- **Gives Attesta:** Sign-In with Ethereum, the human and agent login primitive for the API without passwords.
- **How to use:** SIWE sessions for console and API; bind the resulting session to a spend policy.

### 19. wevm/viem

- **URL:** https://github.com/wevm/viem
- **License:** GitHub SPDX **NOASSERTION**. Confirm the LICENSE file at pin time (historically MIT-style). Do not declare a SPDX identifier in Attesta’s NOTICE until you have read it.
- **Gives Attesta:** Standard TypeScript Ethereum client for chain 4663 (balances, sends, logs).
- **How to use:** All Attesta-side chain I/O that is not done by the vendored Bull SDK. Safe-send checks still apply to Bull transactions.

### 20. foundry-rs/foundry

- **URL:** https://github.com/foundry-rs/foundry
- **License:** Apache-2.0 (upstream is commonly dual Apache-2.0 / MIT; GitHub SPDX reported Apache-2.0)
- **Gives Attesta:** Fork testing and any future Attesta contracts (receipt registry, token if confirmed).
- **How to use:** Simulate Bull interactions on a fork of Robinhood Chain when RPC allows; otherwise ABI fixtures.

### 21. OpenZeppelin/openzeppelin-contracts

- **URL:** https://github.com/OpenZeppelin/openzeppelin-contracts
- **License:** MIT
- **Gives Attesta:** Standard token and access-control contracts if the user later confirms the Attesta token or a reputation/receipt registry.
- **How to use:** Only after confirmation and an audit plan. Not in MVP.

## Supply and supporting tools (use with care)

### 22. runpod/runpodctl

- **URL:** https://github.com/runpod/runpodctl
- **License:** **GPL-3.0**
- **Gives Attesta:** Official CLI. Useful for humans in ops; **do not import or vendor into Attesta API, workers, or SDKs** (copyleft).
- **How to use:** Optional operator laptop tool. Runtime integration is `runpod-python` only.

### 23. eth-infinitism/account-abstraction

- **URL:** https://github.com/eth-infinitism/account-abstraction
- **License:** **GPL-3.0**
- **Gives Attesta:** Reference ERC-4337 contracts.
- **How to use:** Read as specification. Prefer permissionless.js and audited, permissively licensed contract deployments. Do not copy this repo into Attesta core.

## Looked at, not a default dependency

### oasisprotocol/sapphire-paratime

- **URL:** https://github.com/oasisprotocol/sapphire-paratime
- **License:** Apache-2.0
- **Why not default:** Confidential EVM chain, not a GPU attestation stack for H100/H200 on Robinhood Chain. Interesting for private compute research; not required to ship Attesta.

### tinfoilsh/verifier, containerd/nydus, cncf/confidential-containers, akash-network/akash, akash-network/provider-services

- **Status on 30 Nov 2026:** GitHub API returned 404 or the repo was not used. Do not cite them as dependencies.

## How this list should change Attesta’s build

1. Attestation is assembled from **nvtrust + dstack + go-tdx-guest / virtee**, not a custom quote parser.
1. Metering is **DCGM-backed and signed**, not a provider-supplied integer.
1. Agent access is **official MCP SDKs + official x402**, which is the gap vs older crypto GPU markets and the table-stakes vs Prism.
1. Settlement truth is a **Ponder indexer** of Bull contracts, not a database flag.
1. Akash and RunPod are official SDKs, with **RunPod consent still a legal gate**.
1. Sanctions are a real list stack (**yente**), not a regex.
1. Session keys prefer **permissionless.js + SIWE**, not a home-grown “API secret is the wallet.”
1. GPL tools stay outside the compiled services.
If a better-licensed or more official repo appears (especially NVIDIA CC and Robinhood 4337 support), add it here and in the brief’s §15 rather than silently switching.
