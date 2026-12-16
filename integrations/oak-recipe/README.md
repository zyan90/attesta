# @attesta/oak-recipe

[Oak](https://github.com/OakAgentKit/oak) recipes (`oak-recipe/v1`) for the Attesta verifier. Each recipe calls **AttestaRegistry** (`0xB2c9002fC057d5A7499b7402dB18DB44440b73C0`, Robinhood Chain 4663) directly. Every recipe is a read: none sends a transaction, approves a token or moves value.

```
oak recipes add @attesta/oak-recipe
```

Oak labels installed recipes `as-is, not reviewed by Oak`. They appear as `attesta.<name>`:

| Tool | Registry call | What it reads |
|---|---|---|
| `attesta.verdict` | `verdictOf(jobKey)` | A rental's finalized verdict: state (0 Match, 1 Insufficient Evidence, 2 Mismatch), deciding field, per-field results, flags. Reverts `NotFinalized` until finalized. |
| `attesta.job-status` | `jobMeta(jobKey)` | Marketplace, node, buyer, close time, status (0 none, 1 open, 2 closed, 3 finalized). |
| `attesta.job-terms` | `jobTerms(jobKey)` | Policy version, GPU product and count, listed price, VRAM, throughput floor. |
| `attesta.report-commits` | `commitsOf(jobKey)` | Provider and buyer commits, and which have revealed. |
| `attesta.job-key` | `jobKeyOf(marketId, jobId, segment)` | The job key for a marketplace job. |
| `attesta.marketplace` | `marketInfo(marketId)` | A registered marketplace. |
| `attesta.node` | `nodeOf(nodeIdx)` | A registered GPU node. |
| `attesta.market-count` | `marketCount()` | Marketplaces registered. |
| `attesta.node-count` | `nodeCount()` | Nodes registered. |
| `attesta.policy` | `policy()` | The verification policy in force. |

Get a rental's job key and a decoded verdict from the Attesta MCP server (`get_verdict`, `https://api.attestagpu.xyz/mcp`) or `GET https://api.attestagpu.xyz/v1/verdicts/:id`.

The recipes are generated from the deployed ABI: `node scripts/oak-recipes.ts` (in the [attesta](https://github.com/zyan90/attesta) repository). `recipe.schema.json` is Oak's MIT-licensed recipe schema, used by the tests.
