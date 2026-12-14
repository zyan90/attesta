"""Typed views of Attesta API responses. Unknown fields are kept (extra="allow") so a newer
server never breaks an older SDK; amounts are decimal strings in whole USDG, never floats."""
from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict

TrustClass = Literal["aggregated", "bonded_attested", "confidential"]
# RTX4090 is a test GPU the server accepts only when it runs with ENABLE_TEST_SKU=1.
Sku = Literal["H100", "H200", "RTX4090"]


class _M(BaseModel):
    model_config = ConfigDict(extra="allow")


class SkuInfo(_M):
    id: Sku
    vram_gb: int
    gpus_min: int
    gpus_max: int
    # offers listed for this SKU right now (servers before 2026-12-14 omit it)
    available: Optional[int] = None


class Offer(_M):
    id: str
    provider_id: str
    sku: Sku
    gpus: int
    trust_class: TrustClass
    source: str
    region: str
    price_net_usdg_per_gpu_hour: str
    attesta_fee_bps: int
    price_usdg_per_gpu_hour: str


class LineItems(_M):
    providerNetUsdg: str
    attestaFeeUsdg: str
    attestaFeeBps: int
    totalUsdg: str
    bullFeeEstimateUsd: str
    bullStreams: int


class Quote(_M):
    quote_id: str
    expires_at: str
    offer_id: str
    sku: Sku
    gpus: int
    trust_class: TrustClass
    interval_minutes: float
    planned_intervals: int
    line_items: LineItems
    max_exposure_usdg: str
    paid_by: Optional[str] = None


class Preview(_M):
    preview_id: str
    action: Literal["reserve", "launch", "extend", "close"]
    allowed: bool
    denials: list[str]
    summary: str
    line_items: Optional[LineItems] = None
    max_exposure_usdg: str
    policy_hash: str
    expires_at: str


class Reservation(_M):
    reserve_id: str
    quote_id: str
    expires_at: str
    held_for: Optional[str] = None


class NextAction(_M):
    kind: Literal["fund", "cancel"]
    stream_key: str
    stream_id: Optional[str] = None
    amount_usdg: Optional[str] = None
    deadline: Optional[str] = None
    steps: Optional[list[dict[str, Any]]] = None
    transaction: Optional[dict[str, Any]] = None
    why: str


class Job(_M):
    id: str
    state: str
    sku: Sku
    gpus: int
    trust_class: TrustClass
    provider_id: str
    buyer: str
    interval_seconds: int
    planned_intervals: int
    verified_intervals: int
    authorized_usdg: str
    credits_usdg: str
    policy_hash: str
    next_actions: list[NextAction] = []
    access: Optional[dict[str, Any]] = None
    close_reason: Optional[str] = None
    receipt_url: Optional[str] = None


class Policy(_M):
    hourlyCapUsdg: str
    sessionCapUsdg: str
    dailyCapUsdg: str
    maxHoursPerJob: float
    maxUsdgPerJob: str
    allowTrustClasses: list[TrustClass]
    allowSkus: list[Sku]
    maxMutationsPerHour: int
    requirePreview: bool


class Credits(_M):
    wallet: str
    balance_usdg: str
    credits: list[dict[str, Any]]


class PaymentResponse(_M):
    """Decoded x402 PAYMENT-RESPONSE header (settlement result)."""

    success: bool
    transaction: str
    network: str
    payer: Optional[str] = None
    errorReason: Optional[str] = None
