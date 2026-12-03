# License decision (open: needs the owner)

`LICENSE` is unchanged by this note. It says the code is proprietary ("All rights reserved … no license
… is granted"), and `package.json` says `"license": "UNLICENSED"`. But the GitHub repository
`zyan90/attesta` is **public**, and the Python SDK is published to PyPI with `license = "Proprietary"`.
Anyone can read the code, but nobody is allowed to use it. That mismatch should be settled before the
real-money launch.

This is not legal advice. Pick one, and have counsel confirm it if outside contributions or a
company entity are involved.

## Options

| Option | What it means | Fits if | What to change |
|---|---|---|---|
| **Keep proprietary, make the repo private** | Code stays closed; only collaborators see it | the marketplace code is the business and you don't want forks | Repo settings → Change visibility → Private. Keep `LICENSE`. Republish the SDK under a permissive license, or keep it proprietary knowingly (users must accept that) |
| **BUSL-1.1** (Business Source License) | Source available; non-production use free; production use needs a commercial license until a change date (max 4 years), then it converts to an open license (often Apache-2.0) | you want the code visible for trust and audits but want to stop a competitor hosting a copy | Replace `LICENSE` with BUSL-1.1 text with your Licensor, Licensed Work, Additional Use Grant, Change Date and Change License; `package.json` `"license": "BUSL-1.1"` |
| **Apache-2.0** | Permissive open source with an explicit patent grant and a NOTICE file | you want adoption (agents, SDK users, independent verifier operators) and are fine with forks | Replace `LICENSE`; add `NOTICE`; `package.json` `"license": "Apache-2.0"`; SDK the same |
| **MIT** | Shortest permissive license; no patent grant | same as Apache-2.0 when patents don't matter to you | Replace `LICENSE`; `package.json` `"license": "MIT"`; SDK the same |

## Things that affect the choice

- **Trust story.** Attesta asks buyers to trust its verifier panel and receipts. Readable code, as with
  BUSL, Apache-2.0 or MIT, supports that. A private repo means you rely on published docs and receipts alone.
- **Independent verifier seats.** Outside operators run `daemons/verifier.ts`. Under the current
  license they have no right to run it without written permission. Any open option fixes that, or you
  can grant permission per operator in writing.
- **SDKs can differ from the server.** A common split is a permissive SDK (MIT/Apache-2.0) with a
  proprietary or BUSL server. The Python SDK on PyPI currently says "Proprietary", which keeps people
  from integrating it.
- **The frontend repo** (`zyan90/attesta8`) needs the same decision.

## Decision

- [ ] Option chosen: ______
- [ ] Applies to: server ☐ SDKs ☐ frontend ☐
- [ ] Done by: ______ on ______
