"""Attesta Python SDK — same objects as the TypeScript SDK (@attesta/sdk).

    from attesta import Client, Wallet
    wallet = Wallet.create()
    client = Client("https://api.attesta.example")
    client.sign_in(wallet)                       # API key bound to the wallet
    quote = client.quotes.create(sku="H100", gpus=1, trust_class="bonded_attested", hours=6)
    preview = client.spend.preview(action="launch", quote_id=quote.quote_id)
    job = client.jobs.launch(preview_id=preview.preview_id, quote_id=quote.quote_id)
    # job.next_actions holds the unsigned Timotheia transactions to sign and send from the wallet

The SDK never sends a blockchain transaction. `AsyncClient` has the same methods as coroutines.
"""
from __future__ import annotations

import base64
import json
import uuid
from dataclasses import dataclass, field
from email.utils import parsedate_to_datetime
from typing import Any, Callable, Generic, Optional, TypeVar

import httpx
from pydantic import BaseModel

from . import models as m
from .errors import AttestaError

__version__ = "0.1.0"
T = TypeVar("T")
UA = f"attesta-sdk/py/{__version__}"


@dataclass
class Request:
    method: str
    path: str
    body: Any = None
    params: Optional[dict[str, Any]] = None
    idempotent: bool = False
    model: Any = None  # pydantic model, list[...] marker via `many`, or None for raw JSON
    many: Optional[str] = None  # response key holding a list of `model`


@dataclass
class X402Result(Generic[T]):
    data: T
    payment: Optional[m.PaymentResponse] = None


def _clean(d: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in d.items() if v is not None}


def _parse(req: Request, status: int, payload: Any) -> Any:
    if status >= 400:
        err = payload.get("error") if isinstance(payload, dict) else None
        if isinstance(err, dict):
            raise AttestaError(status, str(err.get("code", "http_error")), str(err.get("message", "")), err.get("details"))
        raise AttestaError(status, "http_error", str(payload)[:300])
    if req.model is None:
        return payload
    if req.many:
        return [req.model.model_validate(x) for x in payload[req.many]]
    return req.model.model_validate(payload)


class _Namespace:
    def __init__(self, send: Callable[[Request], Any]) -> None:
        self._send = send


class Auth(_Namespace):
    def challenge(self, wallet: str, role: str = "buyer"):
        return self._send(Request("POST", "/v1/auth/challenge", {"wallet": wallet, "role": role}))

    def policy_challenge(self, wallet: str, **changes: Any):
        """To loosen a spend policy: a challenge naming exactly these changes (camelCase keys). Sign its
        message and pass reauth={nonce, signature} to policy.set with the same changes."""
        return self._send(Request("POST", "/v1/auth/challenge", {"wallet": wallet, "purpose": "loosen_policy", "changes": changes}))


class Config(_Namespace):
    def get(self):
        """GET /v1/config: chain id, contract addresses, caps and the verifier panel (a plain dict)."""
        return self._send(Request("GET", "/v1/config"))


class Skus(_Namespace):
    def list(self):
        return self._send(Request("GET", "/v1/skus", model=m.SkuInfo, many="skus"))


class Offers(_Namespace):
    def search(self, sku: Optional[str] = None, gpus: Optional[int] = None, region: Optional[str] = None, trust_class: Optional[str] = None, max_usd_per_hour: Optional[str] = None, limit: Optional[int] = None):
        q = _clean({"sku": sku, "gpus": gpus, "region": region, "trust_class": trust_class, "max_usd_per_hour": max_usd_per_hour, "limit": limit})
        return self._send(Request("GET", "/v1/offers", params=q, model=m.Offer, many="offers"))


class Quotes(_Namespace):
    def create(self, sku: str, gpus: int, trust_class: str, hours: Optional[float] = None, cap_usdg: Optional[str] = None, region: Optional[str] = None, offer_id: Optional[str] = None):
        body = _clean({"sku": sku, "gpus": gpus, "trust_class": trust_class, "hours": hours, "cap_usdg": cap_usdg, "region": region, "offer_id": offer_id})
        return self._send(Request("POST", "/v1/quotes", body, model=m.Quote))


class Spend(_Namespace):
    def preview(self, action: str, quote_id: Optional[str] = None, job_id: Optional[str] = None, extra_hours: Optional[float] = None):
        body = _clean({"action": action, "quote_id": quote_id, "job_id": job_id, "extra_hours": extra_hours})
        return self._send(Request("POST", "/v1/spend/preview", body, idempotent=True, model=m.Preview))


class Jobs(_Namespace):
    def reserve(self, preview_id: str, quote_id: str):
        return self._send(Request("POST", "/v1/jobs/reserve", {"preview_id": preview_id, "quote_id": quote_id}, idempotent=True, model=m.Reservation))

    def launch(self, preview_id: str, quote_id: Optional[str] = None, reserve_id: Optional[str] = None, image: Optional[str] = None, command: Optional[str] = None, ports: Optional[list[int]] = None):
        workload = _clean({"image": image, "command": command, "ports": ports})
        body = _clean({"preview_id": preview_id, "quote_id": quote_id, "reserve_id": reserve_id, "workload": workload or None})
        return self._send(Request("POST", "/v1/jobs", body, idempotent=True, model=m.Job))

    def funded(self, job_id: str, stream_key: str, stream_id: str, tx_hashes: Optional[list[str]] = None):
        body = _clean({"stream_key": stream_key, "stream_id": stream_id, "tx_hashes": tx_hashes})
        return self._send(Request("POST", f"/v1/jobs/{job_id}/funded", body, idempotent=True, model=m.Job))

    def get(self, job_id: str):
        return self._send(Request("GET", f"/v1/jobs/{job_id}", model=m.Job))

    def list(self):
        return self._send(Request("GET", "/v1/jobs", model=m.Job, many="jobs"))

    def close(self, job_id: str, preview_id: str, reason: Optional[str] = None):
        return self._send(Request("POST", f"/v1/jobs/{job_id}/close", _clean({"preview_id": preview_id, "reason": reason}), idempotent=True, model=m.Job))

    def extend(self, job_id: str, preview_id: str, extra_hours: float):
        return self._send(Request("POST", f"/v1/jobs/{job_id}/extend", {"preview_id": preview_id, "extra_hours": extra_hours}, idempotent=True, model=m.Job))


class Receipts(_Namespace):
    def get(self, job_id: str):
        return self._send(Request("GET", f"/v1/receipts/{job_id}"))


class PolicyApi(_Namespace):
    def get(self):
        return self._send(Request("GET", "/v1/policy", model=m.Policy))

    def set(self, **changes: Any):
        """Tighten caps (camelCase keys, e.g. hourlyCapUsdg="50"). Loosening needs reauth={nonce, signature}
        from auth.policy_challenge(wallet, **the_same_changes)."""
        return self._send(Request("PUT", "/v1/policy", changes, model=m.Policy))


class CreditsApi(_Namespace):
    def list(self, wallet: Optional[str] = None):
        """Your own credits (needs sign-in); a wallet argument must be your own wallet."""
        return self._send(Request("GET", f"/v1/credits/{wallet}" if wallet else "/v1/credits", model=m.Credits))


class Providers(_Namespace):
    def register(self, payout_wallet: str, agent_key: str, trust_class: str, region: str, nodes: list[dict[str, Any]]):
        body = {"payout_wallet": payout_wallet, "agent_key": agent_key, "trust_class": trust_class, "region": region, "nodes": nodes}
        return self._send(Request("POST", "/v1/providers/register", body, idempotent=True))

    def confirm_bond(self, agreement_id: str):
        return self._send(Request("POST", "/v1/providers/me/bond", {"agreement_id": agreement_id}, idempotent=True))

    def attest_node(self, report: dict[str, Any], signature: str):
        return self._send(Request("POST", "/v1/providers/me/attestation", {"report": report, "signature": signature}))

    def heartbeat(self, nodes: Optional[list[dict[str, Any]]] = None):
        return self._send(Request("POST", "/v1/providers/me/heartbeat", {"nodes": nodes or []}))

    def attest_job(self, job_id: str, report: dict[str, Any], signature: str):
        return self._send(Request("POST", f"/v1/jobs/{job_id}/attestation", {"report": report, "signature": signature}, model=m.Job))

    def push_meter(self, job_id: str, meter: dict[str, Any], signature: str):
        return self._send(Request("POST", f"/v1/jobs/{job_id}/meters", {"meter": meter, "signature": signature}))

    def get(self, provider_id: str):
        return self._send(Request("GET", f"/v1/providers/{provider_id}"))


class _Base:
    def __init__(self, base_url: str, api_key: Optional[str]) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        send = self._send
        self.auth = Auth(send)
        self.config = Config(send)
        self.skus = Skus(send)
        self.offers = Offers(send)
        self.quotes = Quotes(send)
        self.spend = Spend(send)
        self.jobs = Jobs(send)
        self.receipts = Receipts(send)
        self.policy = PolicyApi(send)
        self.credits = CreditsApi(send)
        self.providers = Providers(send)

    def _headers(self, req: Request) -> dict[str, str]:
        h = {"user-agent": UA, "content-type": "application/json"}
        if self.api_key:
            h["authorization"] = f"Bearer {self.api_key}"
        if req.idempotent:
            h["idempotency-key"] = str(uuid.uuid4())
        return h

    def _send(self, req: Request) -> Any:  # overridden
        raise NotImplementedError

    @staticmethod
    def _decode_header(v: Optional[str]) -> Optional[dict[str, Any]]:
        return json.loads(base64.b64decode(v)) if v else None

    @staticmethod
    def _server_now(resp: httpx.Response) -> int:
        """Sign x402 payments against the server's clock (Attesta sends chain time in `Date`)."""
        import time

        d = resp.headers.get("date")
        try:
            return int(parsedate_to_datetime(d).timestamp()) if d else int(time.time())
        except (TypeError, ValueError):
            return int(time.time())

    @staticmethod
    def _pick_accept(resp: httpx.Response, max_usdg: str) -> tuple[dict[str, Any], dict[str, Any]]:
        hdr = resp.headers.get("payment-required")
        if not hdr:
            raise AttestaError(402, "invalid_payment_requirements", "402 without a PAYMENT-REQUIRED header")
        required = json.loads(base64.b64decode(hdr))
        accepted = next((a for a in required.get("accepts", []) if a.get("scheme") == "exact" and (a.get("extra") or {}).get("assetTransferMethod") == "permit2"), None)
        if accepted is None:
            raise AttestaError(402, "invalid_scheme", "no supported payment option offered")
        from decimal import Decimal

        if int(accepted["amount"]) > int(Decimal(max_usdg) * 1_000_000):
            raise AttestaError(402, "price_too_high", f"server asks {int(accepted['amount']) / 1e6} USDG, above your max {max_usdg}")
        return required, accepted

    def _x402_error(self, resp: httpx.Response) -> AttestaError:
        try:
            j = resp.json()
        except ValueError:
            j = {}
        payment = self._decode_header(resp.headers.get("payment-response"))
        pr = self._decode_header(resp.headers.get("payment-required"))
        err = j.get("error") if isinstance(j, dict) else None
        if isinstance(err, dict):
            return AttestaError(resp.status_code, str(err.get("code")), str(err.get("message", "")), {"payment": payment})
        return AttestaError(resp.status_code, (pr or {}).get("error") or "payment_failed", "x402 payment was not accepted", {"payment": payment})


class Client(_Base):
    """Synchronous client."""

    def __init__(self, base_url: str, api_key: Optional[str] = None, timeout: float = 30.0, http: Optional[httpx.Client] = None) -> None:
        super().__init__(base_url, api_key)
        self._http = http or httpx.Client(timeout=timeout)
        self.x402 = _X402Sync(self)

    def _send(self, req: Request) -> Any:
        r = self._http.request(req.method, self.base_url + req.path, json=req.body if req.method != "GET" else None, params=req.params, headers=self._headers(req))
        try:
            payload = r.json()
        except ValueError:
            payload = {"error": {"code": "http_error", "message": r.text[:300]}}
        return _parse(req, r.status_code, payload)

    def sign_in(self, wallet: Any, role: str = "buyer", label: str = "python-sdk") -> str:
        """Sign-in with wallet; stores and returns the API key."""
        ch = self.auth.challenge(wallet.address, role)
        out = self._send(Request("POST", "/v1/auth/login", {"nonce": ch["nonce"], "signature": wallet.sign_text(ch["message"]), "label": label}))
        self.api_key = out["api_key"]
        return self.api_key

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "Client":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()


class _X402Sync:
    def __init__(self, c: Client) -> None:
        self._c = c

    def _post(self, path: str, body: Any, wallet: Any, max_usdg: str, model: type[BaseModel]) -> X402Result[Any]:
        from .wallet import create_payment_payload

        c = self._c
        url = c.base_url + path
        h = {"user-agent": UA, "content-type": "application/json"}
        first = c._http.post(url, json=body, headers=h)
        if first.status_code != 402:
            if first.status_code >= 400:
                raise c._x402_error(first)
            return X402Result(model.model_validate(first.json()))
        required, accepted = c._pick_accept(first, max_usdg)
        payload = create_payment_payload(wallet, required, accepted, c._server_now(first))
        paid = c._http.post(url, json=body, headers={**h, "payment-signature": base64.b64encode(json.dumps(payload).encode()).decode()})
        if paid.status_code >= 400:
            raise c._x402_error(paid)
        pay = c._decode_header(paid.headers.get("payment-response"))
        return X402Result(model.model_validate(paid.json()), m.PaymentResponse.model_validate(pay) if pay else None)

    def quote(self, wallet: Any, sku: str, gpus: int, trust_class: str, hours: Optional[float] = None, cap_usdg: Optional[str] = None, max_usdg: str = "1") -> X402Result[m.Quote]:
        """Paid quote (x402, no account, not rate-limited)."""
        return self._post("/x402/v1/quotes", _clean({"sku": sku, "gpus": gpus, "trust_class": trust_class, "hours": hours, "cap_usdg": cap_usdg}), wallet, max_usdg, m.Quote)

    def hold(self, wallet: Any, quote_id: str, max_usdg: str = "1") -> X402Result[m.Reservation]:
        """Paid 5-minute hold of a quote's GPUs for this wallet; launch later with reserve_id."""
        return self._post("/x402/v1/holds", {"quote_id": quote_id}, wallet, max_usdg, m.Reservation)

    def discovery(self) -> dict[str, Any]:
        return self._c._send(Request("GET", "/x402/discovery/resources"))


class AsyncClient(_Base):
    """Asynchronous client: same methods as `Client`, as coroutines."""

    def __init__(self, base_url: str, api_key: Optional[str] = None, timeout: float = 30.0, http: Optional[httpx.AsyncClient] = None) -> None:
        super().__init__(base_url, api_key)
        self._http = http or httpx.AsyncClient(timeout=timeout)
        self.x402 = _X402Async(self)

    async def _send(self, req: Request) -> Any:  # type: ignore[override]
        r = await self._http.request(req.method, self.base_url + req.path, json=req.body if req.method != "GET" else None, params=req.params, headers=self._headers(req))
        try:
            payload = r.json()
        except ValueError:
            payload = {"error": {"code": "http_error", "message": r.text[:300]}}
        return _parse(req, r.status_code, payload)

    async def sign_in(self, wallet: Any, role: str = "buyer", label: str = "python-sdk") -> str:
        ch = await self.auth.challenge(wallet.address, role)
        out = await self._send(Request("POST", "/v1/auth/login", {"nonce": ch["nonce"], "signature": wallet.sign_text(ch["message"]), "label": label}))
        self.api_key = out["api_key"]
        return self.api_key

    async def aclose(self) -> None:
        await self._http.aclose()

    async def __aenter__(self) -> "AsyncClient":
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.aclose()


class _X402Async:
    def __init__(self, c: AsyncClient) -> None:
        self._c = c

    async def _post(self, path: str, body: Any, wallet: Any, max_usdg: str, model: type[BaseModel]) -> X402Result[Any]:
        from .wallet import create_payment_payload

        c = self._c
        url = c.base_url + path
        h = {"user-agent": UA, "content-type": "application/json"}
        first = await c._http.post(url, json=body, headers=h)
        if first.status_code != 402:
            if first.status_code >= 400:
                raise c._x402_error(first)
            return X402Result(model.model_validate(first.json()))
        required, accepted = c._pick_accept(first, max_usdg)
        payload = create_payment_payload(wallet, required, accepted, c._server_now(first))
        paid = await c._http.post(url, json=body, headers={**h, "payment-signature": base64.b64encode(json.dumps(payload).encode()).decode()})
        if paid.status_code >= 400:
            raise c._x402_error(paid)
        pay = c._decode_header(paid.headers.get("payment-response"))
        return X402Result(model.model_validate(paid.json()), m.PaymentResponse.model_validate(pay) if pay else None)

    async def quote(self, wallet: Any, sku: str, gpus: int, trust_class: str, hours: Optional[float] = None, cap_usdg: Optional[str] = None, max_usdg: str = "1") -> X402Result[m.Quote]:
        return await self._post("/x402/v1/quotes", _clean({"sku": sku, "gpus": gpus, "trust_class": trust_class, "hours": hours, "cap_usdg": cap_usdg}), wallet, max_usdg, m.Quote)

    async def hold(self, wallet: Any, quote_id: str, max_usdg: str = "1") -> X402Result[m.Reservation]:
        return await self._post("/x402/v1/holds", {"quote_id": quote_id}, wallet, max_usdg, m.Reservation)

    async def discovery(self) -> dict[str, Any]:
        return await self._c._send(Request("GET", "/x402/discovery/resources"))
