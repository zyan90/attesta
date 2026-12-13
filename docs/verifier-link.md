# Link to the onchain Attesta verifier (log-only)

The onchain verifier ([zyan90/attesta-verifier](https://github.com/zyan90/attesta-verifier), live on Robinhood Chain 4663 since 2026-12-12) is a separate, public protocol: any marketplace registers its rentals there and gets a verdict anyone can recompute. Attesta is its first marketplace.

This link is **log-only**. The 2-of-3 panel in `src/trust` still decides every pause, refund and payout. The link mirrors each rental onto the verifier and records the verdict next to the job; nothing reads a verdict back into billing, and no USDG moves through it. The verifier charges its fee in ATTESTA from the marketplace's prepaid credit on chain.

## What it does

The worker runs it after each engine tick (`src/verifierLink/link.ts`), from the job store, without changing the engine:

| Job | Link |
|---|---|
| has run (its attestation passed) and its node is in `ATTESTA_VERIFIER_NODES` | `registerJob` (not validated; refuses to pay more than the subsidised fee) |
| ended (closing, settled, refunded, credit issued) | `closeJob` |
| closed on the verifier | relays the queued usage-report commits; reveals them after the commit window; every 2 minutes `verdictOf`, and `finalize` once the reveal window is over |
| node not mapped, SKU not on the verifier, buyer not a wallet | `skipped`, with the reason |
| verifier or RPC failing | `error`, retried every minute, at most 5 times; the rental is never touched |

`GET /v1/jobs/:id/verifier` (the job's own buyer only; `client.jobs.verifier(id)` in the TS SDK) answers with the status, the verifier job key and the verdict (`match`, `insufficient_evidence`, `mismatch`), and `mode: "log_only"`.

## Usage reports

The verifier judges a job by comparing two usage reports, the provider's and the buyer's, field by field (GPU set, GPU model, billed seconds, price, uptime are required). Each side commits a hidden digest of its report within **10 minutes of the job closing on the verifier**, then the reports are revealed in the next 10 minutes. With only one report, the fields the other side would have reported stay `insufficient_evidence`; a `match` needs both.

Neither party needs gas or a Robinhood Chain balance. Each signs an EIP-712 commit; the API checks the signature and queues it; the **worker** (the only process that sends with the marketplace key) relays it with `commitBySig` and reveals both reports after the window. Reveals need no signature.

| Who | How | Code |
|---|---|---|
| Provider, once per node | `node daemons/verifier-node.ts` on the GPU host: the agent key signs the node record, the worker relays it (`registerNodeBySig`) and keeps the node's index. `ATTESTA_VERIFIER_NODES` is then not needed for that node. | `POST /v1/providers/me/verifier-node/prepare`, `POST /v1/providers/me/verifier-node`, `GET /v1/providers/me/verifier-node/:nodeId` |
| Provider, every job | the provider agent with `VERIFIER_REPORTS=1 VERIFIER_GPU_NAME=... VERIFIER_VRAM_MIB=...`: when a job stops and is closed on the verifier, it builds its report from its own healthy metered intervals and signs it with the agent key | `GET /v1/providers/me/jobs/:id/verifier`, `POST /v1/providers/me/jobs/:id/verifier/commit` |
| Buyer, during the rental | `node daemons/buyer-observer.ts` inside the rental (needs only the buyer's API key): reads the GPUs every minute and sends the readings | `POST /v1/jobs/:id/verifier/observation` |
| Buyer, after the rental | the report built from the buyer's own readings and its invoice is shown on the job page ("Sign your usage report", the booking wallet) or signed by `daemons/buyer-sign.ts` (buyers that are programs with a wallet key) | `GET /v1/jobs/:id/verifier` (`buyer_report.typed_data`), `POST /v1/jobs/:id/verifier/commit` |

**Throughput must be measured.** Each report states the party's own measured dense FP16 throughput; below the SKU floor (501.3 TFLOPS for H100 and H200 in policy v1) the verifier fails that field for that side, and any failed field makes the verdict `mismatch`. The verifier repository ships the benchmark (`bench/`: cuBLAS FP16 for 20 s per GPU, results checked exactly, the lowest GPU reported). Providers set `VERIFIER_BENCH` (the agent runs it before each job's `RUN_HOOK`), buyers `BUYER_BENCH` (the observer runs it first); a fixed `VERIFIER_TFLOPS_MILLI` / `BUYER_TFLOPS_MILLI` is the fallback. Attesta never fills in a number.

Both reports state the same window (the job's first `running` to its end on Attesta) and the listed price, as the verifier requires. GPU names are stated as the alias the registry knows (`h100`, `h200` at deployment) using the verifier's own offchain rule (`resolveSkuId`); once real nvidia-smi names are added as aliases (`setAlias`, through the timelock), they pass through unchanged.

**Trust note.** The buyer's readings pass through Attesta before the buyer signs: the job page shows the report being signed. A buyer that wants no marketplace in the path can run `@attesta/buyer` from the verifier repository itself and commit directly.

## Switching it on

1. **Marketplace (once, from the treasury Safe).** `registerMarketplace(key)` on the verifier registry `0xB2c9002fC057d5A7499b7402dB18DB44440b73C0` locks a refundable deposit of 3,000,000 ATTESTA; approve AttestaFees `0x3F46c7Ab4bf94312e0b6223a1764c36078AcDE6A` for it first. `key` is the address of the marketplace key below. The returned id is `ATTESTA_VERIFIER_MARKET_ID`.
2. **Prepaid credit.** `AttestaFees.topUp(marketId, amount)`. Each job costs the marketplace the subsidised share of the base fee (600 ATTESTA at deployment, measured on a mainnet fork; the subsidy pays the other 1,400) while the subsidy lasts.
   **The subsidy vault (`0x52DB7bC46a2963FcD9D175EE4d285AcaF21cE766`) held 0 ATTESTA on 2026-12-13.** The link never pays more than the subsidised share, so while the vault is empty every registration is refused (recorded as `error`, the rental unaffected). Fund the vault (`AttestaSubsidy.fund`, from the treasury) before switching the link on.
3. **Marketplace key.** A new Turnkey or AWS KMS key (never one of the executor, treasury, facilitator or panel wallets: the app refuses a shared address). It needs a little ETH for gas. The link can only sign calls to the verifier registry, never with ETH value.
4. **Node records.** Providers run `daemons/verifier-node.ts` once per node (above). A node registered some other way (`registerNode` by its agent) is listed as `ATTESTA_VERIFIER_NODES={"<node id>": <index>}`.
5. **Railway variables** on **both** the API and the worker service (the API checks signatures and queues; only the worker sends): `ATTESTA_VERIFIER_MODE=log`, `ATTESTA_VERIFIER_MARKET_ID`, `ATTESTA_VERIFIER_SIGNER` (turnkey:... or aws-kms:...), `ATTESTA_VERIFIER_NODES`, optionally `ATTESTA_VERIFIER_SINCE`. Names and notes are in `.env.example`.

Turning it off again is `ATTESTA_VERIFIER_MODE=off`; the stored link records stay and the endpoint keeps showing them.
