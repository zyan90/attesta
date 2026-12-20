# Attesta working rules

Attesta (zyan90/attesta) is an onchain-first H100/H200 marketplace on Robinhood Chain (id 4663). Payments are USDG via Timotheia. Attesta never holds funds.

## Locked (do not change without an explicit owner decision)

- Chain 4663, USDG 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168
- Timotheia contract pins and SDK hash live in `LOCKED.bull` in `src/config.ts` (previous pins in `LOCKED.bull.previous`); CI checks them daily (a contract drift blocks; an SDK-only drift is a warning, since Attesta never runs the SDK)
- Take 5% default, 3% for bonded_attested direct hosts; $1,000 USDG job cap until Timotheia is audited
- Trust classes: aggregated, bonded_attested, confidential
- 2-of-3 verifier panel, one seat openly held by Attesta
- Token: used only in the verifier protocol (fees, deposits, validator pay); never a payment coin for GPU rentals
- H100/H200 only. Supply is direct hosts and Akash only
- Pending defaults (configurable, don't silently change): bonds $500 / $2,000 / $5,000 confidential, INTERVAL_SECONDS=900, MIN_JOB_USDG=10, proprietary license

## Hard rules

- Never commit secrets, private keys, .env files or Railway variable values. .env.example has names only
- Don't change fees, the job cap or contract pins
- Keep the existing tests green; add tests for every new behaviour
- Before every commit: npm test && npx tsc --noEmit; for config/boot steps also run preflight where possible
- One commit per step with the given message. No unrelated refactors, new chains, token work or Vercel frontend
- Prefer small interfaces over rewrites. If a Timotheia field is unclear, mark it unverified and re-read https://api.timotheia.com/api/v1/trust; never invent ABI/event names
- Hosting target is Railway only for now
- All times are UTC
- Never add "Co-Authored-By: Claude", "Generated with Claude Code", robot emoji or any AI attribution to commit messages, PR titles/bodies, code comments, docs or changelogs.
