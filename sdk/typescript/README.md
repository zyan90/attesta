# @attesta/sdk

TypeScript client for the Attesta API: attested H100/H200 GPU time, paid in USDG on Robinhood Chain (chain 4663). Typed, no dependencies, ESM. Runs on Node 20+, browsers and edge runtimes. It never sends a blockchain transaction: launch, extend and close return unsigned Timotheia transactions for your wallet to sign.

## Install

```sh
npm install @attesta/sdk
```

Before the first npm release, build it from the repository:

```sh
git clone https://github.com/zyan90/attesta && cd attesta && npm ci
cd sdk/typescript && npm run build && npm pack   # then npm install ./attesta-sdk-<version>.tgz in your project
```

## Usage

```ts
import { createClient, AttestaError } from '@attesta/sdk';

const attesta = createClient({ baseUrl: 'https://api.attestagpu.xyz' });

const config = await attesta.config.get();          // chain id, contracts, caps, verifier panel
const { skus } = await attesta.skus.list();          // each with `available` offers right now
const { offers } = await attesta.offers.search({ sku: 'H100' });

// sign in with any EIP-191 signer (a viem account works)
const ch = await attesta.auth.challenge(account.address);
await attesta.auth.login(ch.nonce, await account.signMessage({ message: ch.message }));

const quote = await attesta.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'aggregated', hours: 6 });
const preview = await attesta.spend.preview({ action: 'launch', quote_id: quote.quote_id }); // mandatory
const job = await attesta.jobs.launch({ preview_id: preview.preview_id, quote_id: quote.quote_id });
// job.next_actions: unsigned Timotheia transactions; sign and send them, then attesta.jobs.funded(...)
```

Pay per call with x402 (no account; USDG via Permit2, approved once). `maxUsdg` refuses to pay more than you expect:

```ts
const paid = await attesta.x402.quote({ sku: 'H100', gpus: 1, trust_class: 'aggregated', hours: 6 }, account, '0.01');
```

Errors throw `AttestaError` with `status`, `code` and `message`. The public endpoints are described in [docs/api.md](https://github.com/zyan90/attesta/blob/main/docs/api.md).

## Releasing

The source is `src/sdk/` in the repository. `SDK_VERSION` in `src/sdk/client.ts` and `version` here must match; pushing a tag `sdk-v<version>` runs `.github/workflows/sdk-release.yml`, which builds, tests and publishes this package and the Python SDK.
