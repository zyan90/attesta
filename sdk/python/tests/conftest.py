"""Starts the real Attesta server (Node, simulated Bull + x402 chain) for the SDK tests."""
from __future__ import annotations

import os
import socket
import subprocess
import tempfile
import time
from pathlib import Path

import httpx
import pytest

REPO = Path(__file__).resolve().parents[3]


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="session")
def server():
    port = _free_port()
    tmp = tempfile.mkdtemp(prefix="attesta-py-")
    env = {
        **os.environ,
        "PORT": str(port),
        "DB_PATH": os.path.join(tmp, "t.db"),
        "BULL_MODE": "fake",
        "X402_MODE": "fake",
        "FLOPX_MODE": "off",  # tests never call the real FLOPX price index
        "INTERVAL_SECONDS": "30",
        "MIN_JOB_USDG": "0.01",
        "PUBLIC_BASE_URL": f"http://127.0.0.1:{port}",
    }
    proc = subprocess.Popen(["node", "src/main.ts"], cwd=REPO, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    deadline = time.time() + 30
    while time.time() < deadline:
        try:
            if httpx.get(base + "/v1/health", timeout=1).status_code == 200:
                break
        except httpx.HTTPError:
            time.sleep(0.3)
    else:
        proc.kill()
        raise RuntimeError("server did not start: " + (proc.stdout.read().decode() if proc.stdout else ""))
    yield base
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
