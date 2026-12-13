# Link to the onchain Attesta verifier (log-only)

The onchain verifier ([zyan90/attesta-verifier](https://github.com/zyan90/attesta-verifier), live on Robinhood Chain 4663 since 2026-12-12) is a separate, public protocol: any marketplace registers its rentals there and gets a verdict anyone can recompute. Attesta is its first marketplace.

This link is **log-only**. The 2-of-3 panel in `src/trust` still decides every pause, refund and payout. The link mirrors each rental onto the verifier and records the verdict next to the job; nothing reads a verdict back into billing, and no USDG moves through it. The verifier charges its fee in ATTESTA from the marketplace's prepaid credit on chain.

## What it does

The worker runs it after each engine tick (`src/verifierLink/link.ts`), from the job store, without changing the engine:

| Job | Link |
|---|---|
| has run (its attestation passed) and its node is in `ATTESTA_VERIFIER_NODES` | `registerJob` (not validated; refuses to pay more than the subsidised fee) |
| ended (closing, settled, refunded, credit issued) | `closeJob` |
| closed on the verifier | every 2 minutes: `verdictOf`, and `finalize` once the reveal window is over |
| node not mapped, SKU not on the verifier, buyer not a wallet | `skipped`, with the reason |
| verifier or RPC failing | `error`, retried every minute, at most 5 times; the rental is never touched |

`GET /v1/jobs/:id/verifier` (the job's own buyer only; `client.jobs.verifier(id)` in the TS SDK) answers with the status, the verifier job key and the verdict (`match`, `insufficient_evidence`, `mismatch`), and `mode: "log_only"`.

**Verdicts need reports.** The verifier judges a job from the usage reports its provider and buyer commit and reveal on chain (`@attesta/provider`, `@attesta/buyer`). Until those are wired into the provider agent and the buyer flow, linked jobs stay `closed` with no verdict. That is the next stage.

## Switching it on

1. **Marketplace (once, from the treasury Safe).** `registerMarketplace(key)` on the verifier registry `0xB2c9002fC057d5A7499b7402dB18DB44440b73C0` locks a refundable deposit of 3,000,000 ATTESTA; approve AttestaFees `0x3F46c7Ab4bf94312e0b6223a1764c36078AcDE6A` for it first. `key` is the address of the marketplace key below. The returned id is `ATTESTA_VERIFIER_MARKET_ID`.
2. **Prepaid credit.** `AttestaFees.topUp(marketId, amount)`. Each job costs the marketplace the subsidised share of the base fee (600 ATTESTA at deployment, measured on a mainnet fork; the subsidy pays the other 1,400) while the subsidy lasts.
   **The subsidy vault (`0x52DB7bC46a2963FcD9D175EE4d285AcaF21cE766`) held 0 ATTESTA on 2026-12-13.** The link never pays more than the subsidised share, so while the vault is empty every registration is refused (recorded as `error`, the rental unaffected). Fund the vault (`AttestaSubsidy.fund`, from the treasury) before switching the link on.
3. **Marketplace key.** A new Turnkey or AWS KMS key (never one of the executor, treasury, facilitator or panel wallets: the app refuses a shared address). It needs a little ETH for gas. The link can only sign calls to the verifier registry, never with ETH value.
4. **Node records.** Each provider node is registered once on the verifier (`registerNode` by its agent, or `registerNodeBySig`), giving a node index. List them as `ATTESTA_VERIFIER_NODES={"<node id>": <index>}`.
5. **Railway variables** on the worker service: `ATTESTA_VERIFIER_MODE=log`, `ATTESTA_VERIFIER_MARKET_ID`, `ATTESTA_VERIFIER_SIGNER` (turnkey:... or aws-kms:...), `ATTESTA_VERIFIER_NODES`, optionally `ATTESTA_VERIFIER_SINCE`. Names and notes are in `.env.example`.

Turning it off again is `ATTESTA_VERIFIER_MODE=off`; the stored link records stay and the endpoint keeps showing them.
