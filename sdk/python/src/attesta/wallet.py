"""Wallet signing: sign-in (EIP-191), Attesta attestation/meter signatures, and x402 Permit2
payments (EIP-712). Needs the `wallet` extra: pip install "attesta[wallet]".

A private key never leaves this process: the SDK only sends signatures."""
from __future__ import annotations

import hashlib
import json
import secrets
from dataclasses import dataclass
from typing import Any

# x402 "exact" on Robinhood Chain via Permit2 (USDG has no EIP-3009). Mirrors src/x402/protocol.ts.
CHAIN_ID = 4663
NETWORK = f"eip155:{CHAIN_ID}"
PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3"
X402_PROXY = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001"


def _require_eth_account():
    try:
        from eth_account import Account
        from eth_account.messages import encode_defunct, encode_typed_data
    except ImportError as e:  # pragma: no cover
        raise ImportError('wallet features need eth-account: pip install "attesta[wallet]"') from e
    return Account, encode_defunct, encode_typed_data


def canonical(value: Any) -> str:
    """Same canonical JSON as the server's `canonical()`: sorted keys, no spaces, None -> null.
    (The server drops only JS `undefined`, which Python does not have: leave such keys out.)"""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


@dataclass
class Wallet:
    """A local EOA. `Wallet.create()` for a fresh key, `Wallet(private_key)` for an existing one."""

    private_key: str

    def __post_init__(self) -> None:
        Account, _, _ = _require_eth_account()
        self._acct = Account.from_key(self.private_key)

    @classmethod
    def create(cls) -> "Wallet":
        return cls("0x" + secrets.token_hex(32))

    @property
    def address(self) -> str:
        return self._acct.address

    def sign_text(self, text: str) -> str:
        """EIP-191 personal_sign (used for sign-in and policy re-auth)."""
        _, encode_defunct, _ = _require_eth_account()
        return "0x" + self._acct.sign_message(encode_defunct(text=text)).signature.hex().removeprefix("0x")

    def sign_attesta(self, domain: str, body: Any) -> str:
        """Attesta's signed records: personal_sign of `attesta:<domain>:<sha256(canonical(body))>`."""
        digest = hashlib.sha256(canonical(body).encode("utf-8")).hexdigest()
        return self.sign_text(f"attesta:{domain}:{digest}")

    def sign_typed_data(self, typed: dict[str, Any]) -> str:
        """EIP-712 (used for x402 Permit2 payments)."""
        _, _, encode_typed_data = _require_eth_account()
        signable = encode_typed_data(full_message=typed)
        return "0x" + self._acct.sign_message(signable).signature.hex().removeprefix("0x")


def permit2_typed_data(auth: dict[str, Any], chain_id: int = CHAIN_ID) -> dict[str, Any]:
    """The EIP-712 message Permit2.permitWitnessTransferFrom checks (witness = x402 proxy Witness)."""
    lo = str.lower
    return {
        "types": {
            "EIP712Domain": [
                {"name": "name", "type": "string"},
                {"name": "chainId", "type": "uint256"},
                {"name": "verifyingContract", "type": "address"},
            ],
            "PermitWitnessTransferFrom": [
                {"name": "permitted", "type": "TokenPermissions"},
                {"name": "spender", "type": "address"},
                {"name": "nonce", "type": "uint256"},
                {"name": "deadline", "type": "uint256"},
                {"name": "witness", "type": "Witness"},
            ],
            "TokenPermissions": [{"name": "token", "type": "address"}, {"name": "amount", "type": "uint256"}],
            "Witness": [{"name": "to", "type": "address"}, {"name": "validAfter", "type": "uint256"}],
        },
        "primaryType": "PermitWitnessTransferFrom",
        "domain": {"name": "Permit2", "chainId": chain_id, "verifyingContract": lo(PERMIT2)},
        "message": {
            "permitted": {"token": lo(auth["permitted"]["token"]), "amount": int(auth["permitted"]["amount"])},
            "spender": lo(auth["spender"]),
            "nonce": int(auth["nonce"]),
            "deadline": int(auth["deadline"]),
            "witness": {"to": lo(auth["witness"]["to"]), "validAfter": int(auth["witness"]["validAfter"])},
        },
    }


def create_payment_payload(wallet: Wallet, required: dict[str, Any], accepted: dict[str, Any], now_s: int) -> dict[str, Any]:
    """Build and sign an x402 v2 PAYMENT-SIGNATURE payload (exact scheme, Permit2 method)."""
    auth = {
        "permitted": {"token": accepted["asset"], "amount": str(accepted["amount"])},
        "from": wallet.address,
        "spender": X402_PROXY,
        "nonce": str(int.from_bytes(secrets.token_bytes(31), "big")),  # Permit2 unordered nonce
        "deadline": str(now_s + int(accepted["maxTimeoutSeconds"])),
        "witness": {"to": accepted["payTo"], "validAfter": str(now_s - 60)},
    }
    # the chain comes from the server's requirements ("eip155:<id>"), e.g. 4663 mainnet, 46630 testnet
    network = str(accepted.get("network", ""))
    if not network.startswith("eip155:") or not network[7:].isdigit():
        raise ValueError(f"unsupported x402 network {network!r}")
    signature = wallet.sign_typed_data(permit2_typed_data(auth, int(network[7:])))
    acc = dict(accepted)
    acc["extra"] = {**(accepted.get("extra") or {}), "assetTransferMethod": "permit2"}
    return {"x402Version": 2, "resource": required.get("resource"), "accepted": acc, "payload": {"signature": signature, "permit2Authorization": auth}}
