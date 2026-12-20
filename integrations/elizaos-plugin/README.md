# @attesta/plugin-elizaos

elizaOS plugin for [Attesta](https://www.attestagpu.xyz): verified GPU compute on Robinhood Chain.

Every Attesta rental is judged by the onchain **AttestaRegistry** (`0xB2c9002fC057d5A7499b7402dB18DB44440b73C0`, chain 4663): the provider and the buyer commit usage reports, reveal them, and the registry finalizes a verdict (Match, Mismatch or Insufficient Evidence) anyone can recompute. This plugin lets an agent read those verdicts, and quote and rent verified H100/H200 time paid in USDG.

```ts
import { attestaPlugin } from '@attesta/plugin-elizaos';
// character.plugins = [attestaPlugin]
```

## Actions

| Action | Key | What it does |
|---|---|---|
| `ATTESTA_GET_VERDICT` | no | One rental's verdict, from an Attesta job id (`job_…`) or a `0x` job key, with the provider's and buyer's report status and the finalizing transaction. |
| `ATTESTA_LIST_VERDICTS` | no | Recent finalized verdicts, optionally for one GPU (`H100`, `H200`) or one provider node agent address. |
| `ATTESTA_QUOTE` | no | A 60-second quote: GPU, count (1-8), hours, and optionally the trust class (`aggregated` by default). |
| `ATTESTA_RENT` | yes | Two steps. `rent qt_…` returns a spend preview. `confirm pv_… qt_…` launches the job and returns the unsigned Timotheia transactions (a USDG approval and a stream) for the buyer's wallet to sign. The plugin never signs or moves funds. |

Agents can pass structured fields in `message.content` (`sku`, `gpus`, `hours`, `trust_class`, `quote_id`, `preview_id`, `confirm`, `id`, `gpu`, `provider`, `limit`) instead of text.

## Settings

| Setting | Required | |
|---|---|---|
| `ATTESTA_API_KEY` | for `ATTESTA_RENT` | API key (`atk_…`) from a wallet sign-in: `POST /v1/auth/challenge`, sign the message with the buyer wallet, `POST /v1/auth/login`. |
| `ATTESTA_API_URL` | no | Default `https://api.attestagpu.xyz`. |

## Develop

```
npm install
npm run typecheck && npm test && npm run build
```

Source: [zyan90/attesta](https://github.com/zyan90/attesta/tree/main/integrations/elizaos-plugin). MIT licensed.
