# Vendored: the Attesta verifier SDK

These tarballs are the MIT-licensed packages of [zyan90/attesta-verifier](https://github.com/zyan90/attesta-verifier), built and packed with `npm pack` at verifier commit `7e3ebb0` (the mainnet deployment record, plus the throughput benchmark parser in `@attesta/core/collectors`). `package.json` installs them as `file:` dependencies, so Railway builds need no GitHub or npm token while the verifier repository is private and the packages are not on npm yet.

| Package | Used for |
|---|---|
| @attesta/market | registerJob, closeJob, verdictOf, finalize (src/verifierLink/port.ts) |
| @attesta/contracts | ABIs and the deployment record (contract addresses for chain 4663) |
| @attesta/client, @attesta/verify, @attesta/core | dependencies of @attesta/market |

To update: in attesta-verifier run `npm run build`, then `npm pack --workspace @attesta/<name> --pack-destination <this folder>` for each of the five, run `sha256sum *.tgz > SHA256SUMS` here, then `npm install` at the repo root and commit the lockfile. Once the packages are on npm, replace the `file:` entries with exact versions and delete this folder.
