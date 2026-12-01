# attesta (Python SDK)

Python client for Attesta: attested H100/H200 GPU time, paid in USDG on Robinhood Chain. Same objects as the TypeScript SDK; sync `Client` and async `AsyncClient`. Responses are typed pydantic models; amounts are decimal strings.

```sh
# wallet extra = sign-in + x402 payments (eth-account)
pip install "attesta[wallet] @ git+https://github.com/zyan90/attesta#subdirectory=sdk/python"
```

Install from this repository, as above. The name `attesta` on PyPI belongs to someone else: never `pip install attesta` from PyPI.

```python
from attesta import Client, Wallet

wallet = Wallet("0x...")                       # your key never leaves this process
with Client("https://api.attesta.example") as c:
    c.sign_in(wallet)
    quote = c.quotes.create(sku="H100", gpus=1, trust_class="bonded_attested", hours=6)
    preview = c.spend.preview(action="launch", quote_id=quote.quote_id)   # mandatory
    job = c.jobs.launch(preview_id=preview.preview_id, quote_id=quote.quote_id, image="pytorch/pytorch:latest")
    for action in job.next_actions:            # unsigned Bull transactions: sign + send with your wallet,
        ...                                    # then c.jobs.funded(job.id, action.stream_key, stream_id)
```

Pay-per-call with x402 (no account; USDG via Permit2 — approve Permit2 for USDG once):

```python
paid = c.x402.quote(wallet, sku="H100", gpus=1, trust_class="bonded_attested", hours=6, max_usdg="0.01")
hold = c.x402.hold(wallet, paid.data.quote_id)   # 5-minute hold bound to this wallet
```

The SDK never sends a blockchain transaction. Errors raise `AttestaError(status, code, message)`.

Tests (start the real server; need Node 24+ at the repo root):

```sh
pip install -e ".[dev]" && pytest
```
