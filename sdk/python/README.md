# attestagpu (Python SDK)

Python client for Attesta: attested H100/H200 GPU time, paid in USDG on Robinhood Chain. Same objects as the TypeScript SDK; sync `Client` and async `AsyncClient`. Responses are typed pydantic models; amounts are decimal strings.

## Install

The package is published on PyPI as `attestagpu`; you import it as `attesta`.

```sh
# wallet extra = sign-in + x402 payments (eth-account)
pip install "attestagpu[wallet]"
```

Before the first PyPI release, install it from this repository:

```sh
pip install "attestagpu[wallet] @ git+https://github.com/zyan90/attesta#subdirectory=sdk/python"
```

The name `attesta` on PyPI belongs to someone else: never `pip install attesta`.

## Usage

```python
from attesta import Client, Wallet

wallet = Wallet("0x...")                       # your key never leaves this process
with Client("https://api.attestagpu.xyz") as c:
    cfg = c.config.get()                       # chain id, contracts, caps, verifier panel
    skus = c.skus.list()                       # each with .available offers right now
    c.sign_in(wallet)
    quote = c.quotes.create(sku="H100", gpus=1, trust_class="bonded_attested", hours=6)
    preview = c.spend.preview(action="launch", quote_id=quote.quote_id)   # mandatory
    job = c.jobs.launch(preview_id=preview.preview_id, quote_id=quote.quote_id, image="pytorch/pytorch:latest")
    for action in job.next_actions:            # unsigned Timotheia transactions: sign + send with your wallet,
        ...                                    # then c.jobs.funded(job.id, action.stream_key, stream_id)
```

Pay-per-call with x402 (no account; USDG via Permit2 — approve Permit2 for USDG once):

```python
paid = c.x402.quote(wallet, sku="H100", gpus=1, trust_class="bonded_attested", hours=6, max_usdg="0.01")
hold = c.x402.hold(wallet, paid.data.quote_id)   # 5-minute hold bound to this wallet
```

The SDK never sends a blockchain transaction. Errors raise `AttestaError(status, code, message)`.

Typed (`py.typed`); the public endpoints are described in [docs/api.md](https://github.com/zyan90/attesta/blob/main/docs/api.md).

## Development

Tests (start the real server; need Node 24+ at the repo root):

```sh
pip install -e ".[dev]" && pytest
```

Releases: `__version__` in `src/attesta/client.py` and `version` in `pyproject.toml` must match; pushing a tag `sdk-v<version>` runs `.github/workflows/sdk-release.yml`, which tests, builds and publishes this package and the TypeScript SDK.
