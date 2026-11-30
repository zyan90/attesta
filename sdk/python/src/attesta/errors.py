from __future__ import annotations

from typing import Any


class AttestaError(Exception):
    """An error response from the Attesta API: `{error: {code, message, details?}}`."""

    def __init__(self, status: int, code: str, message: str, details: Any = None) -> None:
        super().__init__(f"{status} {code}: {message}")
        self.status = status
        self.code = code
        self.message = message
        self.details = details
