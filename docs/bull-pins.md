# Bull pins

Snapshot of what Attesta pins from Bull. **Re-fetch `https://www.bull.family/api/v1/trust` and `https://www.bull.family/sdk/versions.json` before every release and before merging settlement code.** If anything below drifts, stop, record the new value here with a date, and get a review — CI will enforce this once the pin check lands (build-order step 3).

## 2026-11-30 (from Build Brief v1.1 — not yet re-fetched by tooling)

| Item | Value |
| --- | --- |
| Chain | Robinhood Chain, id `4663`, gas in ETH |
| Explorer | https://robinhoodchain.blockscout.com |
| USDG | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` (6 decimals) — confirm at https://docs.robinhood.com/chain/contracts/ |
| Bull escrow | `0xd961cA37e339E14e0D3478383a252E218fe7aa4a` |
| Bull agreement | `0x7AB58fAAe65eFCF0037635382cAA546EaC233DA6` |
| Bull stream | `0xF02aD48D7Ae63F17941E78AAF228C1450Db13891` |
| BULL token (partner payouts) | `0x30768B5482e5dd8a2487cE0BE61E01fA03Af37ff` |
| SDK path | `/sdk/v/2026-11-28-6b43c5be/bull.mjs` |
| SDK sha256 | `6b43c5be3cce4a1f0ac3206f51488731744ba973ebf9d40d2ebcac19340638bf` |
| Audit status | **none** |
| Explorer-verified on Robinhood | **not recorded** |
| Protocol fee | 0.5% of value, min $0.05, max $250, paid by payer in ETH on top of the amount |

## Discrepancies with live docs

None recorded yet. When live docs disagree with the brief, the live docs win — log the difference here.
