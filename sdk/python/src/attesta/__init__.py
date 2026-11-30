"""Attesta Python SDK: attested H100/H200 GPU time, paid in USDG on Robinhood Chain."""
from .client import AsyncClient, Client, X402Result, __version__
from .errors import AttestaError
from . import models

try:  # wallet features need the optional eth-account dependency
    from .wallet import Wallet, canonical, create_payment_payload, permit2_typed_data
except ImportError:  # pragma: no cover
    Wallet = None  # type: ignore[assignment,misc]

__all__ = ["AsyncClient", "AttestaError", "Client", "Wallet", "X402Result", "__version__", "models", "canonical", "create_payment_payload", "permit2_typed_data"]
